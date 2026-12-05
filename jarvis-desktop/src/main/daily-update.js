'use strict';

// The daily spoken update: once a day, on the first launch or the first time the window is used after
// 6 AM, Jarvis says today's weather, one headline per news category, how many new Outlook emails
// and how many new monday.com tasks. No model calls: code builds the sentences, the window speaks them.
// Every part is optional: one that fails is skipped (or named) and the rest still come through.
// Held back during focus mode, meeting recording or a running game, and run when that ends.

const fs = require('node:fs');
const path = require('node:path');
const { fetchWeather } = require('./weather');
const { statePath } = require('./paths');
const { addressSuffix } = require('./user-profile');

const STATE_PATH = statePath('daily-update.json');
const START_HOUR = 6;
const HOUR_MS = 3600_000;
const MAX_WINDOW_HOURS = 48; // after a weekend away, count back at most two days
const FEED_TIMEOUT_MS = 8_000;
const MAX_HEADLINE = 140;

// Free RSS feeds, no API keys. Override per category in settings.json: "dailyUpdateFeeds": { "gaming": "https://…" }
const FEEDS = [
  { key: 'us-politics', label: 'US politics', url: 'https://feeds.npr.org/1014/rss.xml' },
  { key: 'global-politics', label: 'Global politics', url: 'http://feeds.bbci.co.uk/news/world/rss.xml' },
  { key: 'tech', label: 'Tech', url: 'https://feeds.arstechnica.com/arstechnica/technology-lab' },
  { key: 'ai', label: 'AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
  { key: 'gaming', label: 'Gaming', url: 'https://feeds.feedburner.com/ign/games-all' },
];

const pad = (n) => String(n).padStart(2, '0');
const localDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const settle = (promise) => promise.then((value) => ({ ok: true, value }), (err) => ({ ok: false, error: err?.message || String(err) }));

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', ndash: '–', mdash: '—' };
function decode(text) {
  return String(text)
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

/** First item/entry title of an RSS or Atom document (the channel's own <title> is skipped). */
function firstHeadline(xml) {
  const item = /<(item|entry)[\s>][\s\S]*?<\/\1>/i.exec(String(xml));
  const title = item && /<title[^>]*>([\s\S]*?)<\/title>/i.exec(item[0]);
  const text = title ? decode(title[1]) : '';
  if (!text) return '';
  if (text.length <= MAX_HEADLINE) return text;
  return `${text.slice(0, MAX_HEADLINE).replace(/\s+\S*$/, '')}…`;
}

async function fetchHeadline(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(FEED_TIMEOUT_MS), headers: { 'user-agent': 'Jarvis-daily-update' } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const headline = firstHeadline(await res.text());
  if (!headline) throw new Error('no headline found');
  return headline;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const pickPart = (r) => (r?.ok ? r.value : null);

/** Weather as one spoken sentence from fetchWeather()'s data. */
function weatherSentence({ place, now, days }) {
  const today = days[0];
  const rain = today.rain >= 30 ? ` and a ${today.rain} percent chance of rain` : '';
  return `In ${place.name} it's ${now.temp} degrees and ${now.condition}. Today's high is ${today.high}, the low ${today.low}${rain}.`;
}

/** The spoken text and the card lines from the gathered parts. Pure, so it is easy to test. */
function buildUpdate({ weather, news, mail, tasks }, { now = new Date() } = {}) {
  const lines = [];
  const hour = now.getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const spoken = [`${greeting}${addressSuffix()}. Here is your daily update.`];
  if (weather?.ok) { const s = weatherSentence(weather.value); spoken.push(s); lines.push({ label: 'Weather', text: s }); }
  else if (weather) lines.push({ label: 'Weather', text: 'Unavailable.' });
  const headlines = (news || []).filter((n) => n.result.ok);
  if (headlines.length) {
    spoken.push('In the news.');
    for (const n of headlines) {
      spoken.push(`${n.label}: ${n.result.value.replace(/[.!?…]+$/, '')}.`);
    }
  }
  for (const n of news || []) lines.push({ label: n.label, text: n.result.ok ? n.result.value : 'Unavailable.' });
  if (mail) {
    const s = mail.ok ? (mail.value === 0 ? 'No new work emails.' : `${plural(mail.value, 'new work email', 'new work emails')}.`) : null;
    if (s) spoken.push(s);
    lines.push({ label: 'Outlook', text: s || 'Unavailable.' });
  }
  if (tasks) {
    const s = tasks.ok ? (tasks.value === 0 ? 'No new monday tasks.' : `${plural(tasks.value, 'new monday task', 'new monday tasks')}.`) : null;
    if (s) spoken.push(s);
    lines.push({ label: 'monday.com', text: s || 'Unavailable.' });
  }
  const offer = 'Would you like the full brief?';
  return { spoken: [...spoken, offer].join(' '), lines, offer };
}

function createDailyUpdate({
  readSettings = () => ({}), monday, outlook, outlookWatch, deliver, blocked = () => false,
  file = STATE_PATH, now = () => new Date(), fetchImpl = fetch, weather = fetchWeather,
}) {
  let running = false;
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  };
  const writeState = (state) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state)}\n`);
    fs.renameSync(tmp, file);
  };

  const due = () => now().getHours() >= START_HOUR && readState().day !== localDay(now());

  /** Hours to look back for "new": since the last update, between 12 h and two days. */
  function sinceHours() {
    const last = Date.parse(readState().at || '');
    const hours = Number.isNaN(last) ? 24 : (now() - last) / HOUR_MS;
    return Math.min(MAX_WINDOW_HOURS, Math.max(12, hours));
  }

  async function gather() {
    const hours = sinceHours();
    const feeds = FEEDS.map((f) => ({ ...f, url: readSettings().dailyUpdateFeeds?.[f.key] || f.url }));
    const where = readSettings().homeLocation;
    const newMail = outlook?.isConnected?.()
      ? (async () => {
        await Promise.race([outlookWatch.pollMail(), new Promise((r) => setTimeout(r, 10_000))]).catch(() => {}); // fresh if quick, else the last sync
        const since = now().getTime() - hours * HOUR_MS;
        return outlookWatch.recent(hours).filter((m) => m.received >= since).length;
      })()
      : null;
    const newTasks = monday?.configured?.()
      ? monday.myTasks().then((rows) => rows.filter((r) => r.assignedAt && now() - Date.parse(r.assignedAt) < hours * HOUR_MS).length)
      : null;
    const [w, mail, tasks, ...headlines] = await Promise.all([
      where ? settle(weather(where)) : null,
      newMail && settle(newMail),
      newTasks && settle(newTasks),
      ...feeds.map((f) => settle(fetchHeadline(f.url, fetchImpl))),
    ]);
    return { weather: w, mail, tasks, news: feeds.map((f, i) => ({ label: f.label, result: headlines[i] })) };
  }

  /** Runs the update if one is due and nothing is in the way. Safe to call as often as you like. */
  async function maybeRun() {
    if (running || !due() || blocked()) return false;
    running = true;
    try {
      const parts = await gather();
      const anyOk = [parts.weather, parts.mail, parts.tasks, ...parts.news.map((n) => n.result)].some((r) => r?.ok);
      if (!anyOk) return false; // offline: try again at the next window use instead of using up today
      const update = buildUpdate(parts, { now: now() });
      writeState({ day: localDay(now()), at: now().toISOString() });
      deliver(update);
      return true;
    } finally {
      running = false;
    }
  }

  return { maybeRun, due };
}

module.exports = { createDailyUpdate, buildUpdate, firstHeadline, fetchHeadline, weatherSentence, FEEDS };
