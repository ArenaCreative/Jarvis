'use strict';

// Meeting prep: about ten minutes before an Outlook meeting, one card in the chat shows what Jarvis
// already knows about it. Deterministic, no model call, and no Graph call here: outlook-watch.js
// already fetches today's events (every 10 min) and keeps them in memory; this module only checks
// the clock once a minute.
//   related   the knowledge graph, searched with the meeting title (emails, tasks, files, earlier meetings)
//   mail      the latest synced Outlook mail from the attendees (outlook-watch.js recent())
//   links     the Teams join link and the Outlook link, only when they are on the known hosts
// Everything shown here came from Outlook or the graph, so the window draws it as text only.
// The card is sent once per meeting and start time (.jarvis/meeting-prep.json, pruned after 2 days).

const fs = require('node:fs');
const path = require('node:path');

const { statePath } = require('./paths');
const STATE_PATH = statePath('meeting-prep.json');
const CHECK_EVERY_MS = 60_000;
const KEEP_MS = 2 * 24 * 3600_000;
const MAX_CARDS_PER_CHECK = 3;
const MAX_RELATED = 5;
const MAX_MAIL = 3;
const MAX_PEOPLE = 8;
const JOIN_PREFIXES = ['https://teams.microsoft.com/l/meetup-join/', 'https://teams.live.com/meet/'];
const OUTLOOK_PREFIXES = ['https://outlook.office.com/', 'https://outlook.office365.com/'];

const clip = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const safeLink = (url, prefixes) => (typeof url === 'string' && prefixes.some((p) => url.startsWith(p)) && url.length < 2000 ? url : '');
const pad = (n) => String(n).padStart(2, '0');

/** Graph (asked for UTC) → epoch ms: "2026-11-23T14:00:00.0000000" has no zone, so it is read as UTC. */
const startMs = (event) => Date.parse(`${String(event?.start?.dateTime || '').replace(/(\.\d{3})\d*$/, '$1')}Z`);

/** Local "YYYY-MM-DDTHH:MM", the form the graph stores meeting starts in. */
function localMinute(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** "2 pm", "2:30 pm": how the time is spoken. */
function spokenTime(ms) {
  const d = new Date(ms);
  return `${d.getHours() % 12 || 12}${d.getMinutes() ? `:${pad(d.getMinutes())}` : ''} ${d.getHours() < 12 ? 'am' : 'pm'}`;
}

const clockTime = (ms) => new Date(ms).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const dayAndTime = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });

/**
 * Meetings starting between (minutes - 1) and (minutes + 1) from now: the window is two minutes wide
 * and the clock is checked every minute, so none is skipped. All-day, cancelled and declined ones never count.
 */
function dueMeetings(events, nowMs, minutes) {
  const lo = nowMs + (minutes - 1) * 60_000;
  const hi = nowMs + (minutes + 1) * 60_000;
  return (events || []).filter((e) => {
    const at = startMs(e);
    return e && e.id && !e.isAllDay && !e.isCancelled && e.responseStatus?.response !== 'declined' && at >= lo && at <= hi;
  });
}

const prepKey = (event) => `${event.id}|${startMs(event)}`;

/** Everyone but the user: { names, addresses } from the organizer and the attendees. */
function peopleOf(event, me) {
  const mine = String(me?.mail || '').toLowerCase();
  const names = [];
  const addresses = new Set();
  for (const p of [event.organizer, ...(event.attendees || [])]) {
    const address = String(p?.emailAddress?.address || '').toLowerCase();
    if (!address || address === mine || addresses.has(address)) continue;
    addresses.add(address);
    names.push(clip(p.emailAddress.name || address, 80));
  }
  return { names: names.slice(0, MAX_PEOPLE), addresses };
}

/** The sentence spoken with the card. */
function spokenLine({ title, startsAt, minutes, names, found }) {
  const first = names.length === 1 ? names[0].split(/\s+/)[0] : '';
  return `Your ${spokenTime(startsAt)}${first ? ` with ${first}` : `, ${title},`} starts in ${minutes} minute${minutes === 1 ? '' : 's'}.`
    + `${found ? ' I\'ve put what I found below.' : ''}`;
}

/** The card for one meeting. Never throws: a search that fails is reported on the card. */
async function buildPrep(event, { me, search, recentMail, now }) {
  const startsAt = startMs(event);
  const title = clip(event.subject || 'Meeting', 160);
  const { names, addresses } = peopleOf(event, me);
  const thisMinute = localMinute(startsAt);

  let related = [];
  let relatedError = '';
  try {
    related = (await search(title))
      .filter((r) => !((r.labels || []).includes('Meeting') && String(r.start || '').slice(0, 16) === thisMinute)) // the meeting itself
      .slice(0, MAX_RELATED)
      .map((r) => ({
        kind: clip((r.labels || [])[0] || 'Item', 30),
        name: clip(r.name, 120),
        when: clip(r.sent || r.start || r.due || r.modified || '', 10),
      }));
  } catch (err) {
    relatedError = clip(err.message, 120);
  }

  const mail = (recentMail(48) || [])
    .filter((m) => addresses.has(String(m.fromAddress || '').toLowerCase()))
    .slice(0, MAX_MAIL)
    .map((m) => ({ from: clip(m.from, 80), subject: clip(m.subject, 120), when: dayAndTime(m.received) }));

  const minutes = Math.max(0, Math.round((startsAt - now) / 60_000));
  const card = {
    id: prepKey(event),
    title,
    startsAt,
    minutes,
    time: clockTime(startsAt),
    location: clip(event.location?.displayName, 120),
    people: names,
    joinUrl: safeLink(event.onlineMeeting?.joinUrl, JOIN_PREFIXES),
    webLink: safeLink(event.webLink, OUTLOOK_PREFIXES),
    related,
    relatedError,
    mail,
  };
  return { ...card, spoken: spokenLine({ title, startsAt, minutes, names, found: related.length > 0 || mail.length > 0 }) };
}

/**
 * @param {{ meetings(): object[], me(): object|null, recentMail(hours: number): object[], search(query: string): Promise<object[]>,
 *   onPrep(card: object): void, minutes(): number, now?: () => number, stateFile?: string,
 *   setTimer?: typeof setInterval, clearTimer?: typeof clearInterval, onError?(err: Error): void }} deps
 */
function createMeetingPrep({ meetings, me, recentMail, search, onPrep, minutes, now = Date.now, stateFile = STATE_PATH, setTimer = setInterval, clearTimer = clearInterval, onError = () => {} }) {
  let timer = null;
  let busy = false;

  const readSent = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).sent || {};
    } catch {
      return {}; // no file yet, or a broken one: nothing was sent
    }
  };
  const writeSent = (sent) => {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ sent })}\n`, { mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  };

  /** One look at the clock. Returns the cards sent. */
  async function check() {
    const ahead = minutes();
    if (busy || !(ahead > 0)) return [];
    busy = true;
    const cards = [];
    try {
      const at = now();
      const stored = readSent();
      const sent = Object.fromEntries(Object.entries(stored).filter(([, when]) => at - when < KEEP_MS));
      const due = dueMeetings(meetings(), at, ahead).filter((e) => !sent[prepKey(e)]).slice(0, MAX_CARDS_PER_CHECK);
      for (const event of due) {
        sent[prepKey(event)] = at; // first: a card is never sent twice, even if building it is slow
        writeSent(sent);
        const card = await buildPrep(event, { me: me(), search, recentMail, now: at });
        cards.push(card);
        onPrep(card);
      }
      if (!due.length && Object.keys(sent).length !== Object.keys(stored).length) writeSent(sent); // pruning only
    } catch (err) {
      onError(err);
    } finally {
      busy = false;
    }
    return cards;
  }

  return {
    check,
    start() {
      this.stop();
      timer = setTimer(() => { check(); }, CHECK_EVERY_MS);
    },
    stop() {
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { createMeetingPrep, dueMeetings, buildPrep, peopleOf, spokenLine, spokenTime, startMs, prepKey, JOIN_PREFIXES, OUTLOOK_PREFIXES, CHECK_EVERY_MS };
