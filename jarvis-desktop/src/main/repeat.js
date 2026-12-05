'use strict';

// Repeat rules for reminders (reminders.js stores ONE next occurrence; code computes the following
// one when it is answered). Pure and local-time: dates are built with `new Date(y, m, d, h, min)`
// so 09:00 stays 09:00 across daylight-saving changes. The model only passes the user's own words.
//
// rule = { kind: daily|weekdays|weekly|monthly, days[0=Sun..6], interval (weekly: 2 = every other week),
//          dates[1..31 | 'last'] (monthly), lead (days earlier), time 'HH:MM', shift before|after|none
//          (what a weekend, or a US federal holiday when `holidays`, does to a date), holidays, words }

const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const DAY_LABEL = DAY_NAMES.map((d) => d[0].toUpperCase() + d.slice(1));
const DAY_ALT = DAY_NAMES.join('|');
const KINDS = ['daily', 'weekdays', 'weekly', 'monthly'];
const SHIFTS = ['before', 'after', 'none'];
const DEFAULT_TIME = '09:00'; // "Friday morning"
const PART_HOURS = { morning: 9, noon: 12, afternoon: 14, evening: 18, night: 20, tonight: 20 };
const MAX_LEAD = 60;
const NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, 'a couple of': 2 };

const UNSUPPORTED = new RegExp(
  `\\b(?:first|second|third|fourth|fifth|last)\\s+(?:${DAY_ALT})s?\\b|\\b\\d{1,2}(?:st|nd|rd|th)\\s+(?:${DAY_ALT}|day|week)s?\\b`
  + '|\\b(?:year|yearly|annual\\w*|birthdays?|anniversar\\w*|quarter\\w*)\\b'
  + '|\\bevery\\s+(?:\\d+|two|three|four|five|six)\\s+(?:days?|weeks?|months?)\\b|\\b(?:bi|semi)-?(?:weekly|monthly)\\b',
);
const HOLIDAYS = /\b(?:also |and )?(?:skip|skipping|avoid|except|excluding|not on|no)\s+(?:bank |federal |us |public )?holidays?\b/;
const NO_SHIFT = /\beven (?:on weekends?|if it(?:'s| is) (?:on )?a weekend)\b|\bregardless of (?:the )?weekend\b/;
const AFTER = /\b(?:move (?:it )?to (?:the )?(?:next )?monday|(?:the )?next (?:business|working) day|(?:the )?(?:business|working) day after|(?:the )?monday after)\b/;
const BEFORE = /\b(?:the )?(?:business|working) day before\b|\b(?:the )?friday before\b|\bmove (?:it )?to (?:the )?friday\b/;
const LEAD = /\b(\d{1,2}|one|two|three|four|five|a couple of)\s+(?:calendar\s+)?days?\s+(?:before|prior to|ahead of)\b/;
const TIME = /\bat\s+\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?(?!\w)|\b\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)(?!\w)|\b(?:noon|midnight)\b/;

// ---------- reading the user's words ----------

/** The user's repeat words → a rule, or throws a readable error so Jarvis asks. */
function parseRepeat(words) {
  const { parseClock } = require('./reminders'); // lazy: reminders.js requires this file
  const raw = String(words ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!raw) throw new Error('How often should it repeat? For example "every Tuesday" or "on the 15th of every month".');
  let t = ` ${raw.toLowerCase()} `;
  if (UNSUPPORTED.test(t)) {
    throw new Error(`I can't repeat that yet: "${raw}". I can do every day, weekdays, chosen weekdays, every other week, and dates of the month.`);
  }
  const take = (re) => { const m = re.exec(t); if (m) t = t.replace(re, ' '); return m; };

  const holidays = Boolean(take(HOLIDAYS));
  let shift = null;
  if (take(NO_SHIFT)) shift = 'none';
  else if (take(AFTER)) shift = 'after';
  else if (take(BEFORE)) shift = 'before';

  let lead = 0;
  const l = take(LEAD);
  if (l) lead = NUMBERS[l[1]] ?? Number(l[1]);
  if (lead > MAX_LEAD) throw new Error(`I can only remind up to ${MAX_LEAD} days early.`);

  let time = DEFAULT_TIME;
  const clock = take(TIME);
  const part = Object.keys(PART_HOURS).find((p) => new RegExp(`\\b${p}\\b`).test(t));
  const c = clock ? parseClock(clock[0].trim()) : part ? { h: PART_HOURS[part], m: 0 } : null;
  if (c) time = `${String(c.h).padStart(2, '0')}:${String(c.m).padStart(2, '0')}`;

  const dates = [...t.matchAll(/\b(\d{1,2})(?:st|nd|rd|th)\b/g)].map((m) => Number(m[1]));
  if (dates.some((d) => d < 1 || d > 31)) throw new Error(`There is no day ${dates.find((d) => d < 1 || d > 31)} in a month.`);
  const days = [...new Set([...t.matchAll(new RegExp(`\\b(${DAY_ALT})s?\\b`, 'g'))].map((m) => DAY_NAMES.indexOf(m[1])))].sort();
  const monthly = dates.length > 0 || /\blast day\b/.test(t);

  let kind;
  if (monthly) kind = 'monthly';
  else if (/\bmonth(?:ly)?\b/.test(t)) throw new Error(`Which day of the month should "${raw}" be?`);
  else if (days.length) kind = 'weekly';
  else if (/\b(?:week ?days?|business days?)\b/.test(t)) kind = 'weekdays';
  else if (/\bevery ?day\b|\bdaily\b|\beach day\b/.test(t)) kind = 'daily';
  else throw new Error(`I couldn't tell how often "${raw}" repeats. Try "every Tuesday" or "on the 15th of every month".`);

  const set = monthly ? [...new Set(dates)].sort((a, b) => a - b) : [];
  if (/\blast day\b/.test(t)) set.push('last');
  return {
    kind,
    days: kind === 'weekly' ? days : [],
    interval: kind === 'weekly' && /\bevery other\b|\balternate\b/.test(t) ? 2 : 1,
    dates: set,
    lead: monthly ? lead : 0,
    time,
    shift: shift ?? (kind === 'monthly' ? 'before' : kind === 'weekdays' || holidays ? 'after' : 'none'),
    holidays,
    words: raw,
  };
}

/** A stored rule can be edited by hand or corrupted: only a well-formed one is used. */
function isValidRule(r) {
  return Boolean(r) && KINDS.includes(r.kind) && SHIFTS.includes(r.shift) && /^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)
    && Array.isArray(r.days) && r.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)
    && Array.isArray(r.dates) && r.dates.every((d) => d === 'last' || (Number.isInteger(d) && d >= 1 && d <= 31))
    && (r.kind !== 'weekly' || r.days.length > 0) && (r.kind !== 'monthly' || r.dates.length > 0)
    && (r.interval === 1 || r.interval === 2) && Number.isInteger(r.lead) && r.lead >= 0 && r.lead <= MAX_LEAD;
}

// ---------- US federal holidays (computed, no network) ----------

const dayKey = (d) => d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();

/** Day of the month of the nth `dow` (n > 0) or the last one (n < 0). */
function nthWeekday(y, m, dow, n) {
  if (n > 0) return 1 + ((dow - new Date(y, m, 1).getDay() + 7) % 7) + (n - 1) * 7;
  const last = new Date(y, m + 1, 0);
  return last.getDate() - ((last.getDay() - dow + 7) % 7);
}

const holidayCache = new Map();
/** Keys of the days off in year y, with the observed rule: Saturday → Friday, Sunday → Monday. */
function holidayKeys(y) {
  if (!holidayCache.has(y)) {
    const fixed = [[0, 1], [5, 19], [6, 4], [10, 11], [11, 25]].map(([m, d]) => {
      const w = new Date(y, m, d).getDay();
      return new Date(y, m, w === 6 ? d - 1 : w === 0 ? d + 1 : d);
    });
    // MLK, Presidents, Memorial, Labor, Columbus, Thanksgiving: [month, weekday, nth]
    const floating = [[0, 1, 3], [1, 1, 3], [4, 1, -1], [8, 1, 1], [9, 1, 2], [10, 4, 4]]
      .map(([m, dow, n]) => new Date(y, m, nthWeekday(y, m, dow, n)));
    holidayCache.set(y, new Set([...fixed, ...floating].map(dayKey)));
  }
  return holidayCache.get(y);
}
const isHoliday = (d) => holidayKeys(d.getFullYear()).has(dayKey(d)) || holidayKeys(d.getFullYear() + 1).has(dayKey(d)); // Jan 1 on a Saturday is observed Dec 31

// ---------- computing dates ----------

/** The ring time for calendar day (y, m, d), moved off weekends (and holidays) in the rule's direction. */
function place(y, m, d, rule, h, min) {
  const step = rule.shift === 'after' ? 1 : -1;
  for (let i = 0; i < 30 && rule.shift !== 'none'; i++, d += step) {
    const c = new Date(y, m, d, h, min);
    const w = c.getDay();
    if (!(w === 0 || w === 6 || (rule.holidays && isHoliday(c)))) return c;
  }
  return new Date(y, m, d, h, min);
}

const dayNumber = (d) => Math.round(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000);

/**
 * The first ring time strictly after `afterMs` (ms since epoch), local time. `anchor` is the series'
 * first date, which every other week counts from; without one the week of `afterMs` counts.
 */
function nextOccurrence(rule, afterMs, anchor) {
  if (!isValidRule(rule)) throw new Error('That repeat rule is not valid.');
  const [h, min] = rule.time.split(':').map(Number);
  const after = new Date(afterMs);
  const bases = [];
  if (rule.kind === 'monthly') {
    for (let k = -3; k <= 4; k++) {
      const y = after.getFullYear();
      const m = after.getMonth() + k;
      const size = new Date(y, m + 1, 0).getDate();
      for (const date of rule.dates) bases.push([y, m, (date === 'last' ? size : Math.min(date, size)) - rule.lead]);
    }
  } else {
    const start = new Date(anchor ?? afterMs);
    const week = (d) => Math.floor((dayNumber(d) - (dayNumber(start) - start.getDay())) / 7);
    for (let k = -8; k <= 60; k++) {
      const d = new Date(after.getFullYear(), after.getMonth(), after.getDate() + k);
      const w = d.getDay();
      if (rule.kind === 'weekdays' && (w === 0 || w === 6)) continue;
      if (rule.kind === 'weekly' && (!rule.days.includes(w) || (((week(d) % rule.interval) + rule.interval) % rule.interval))) continue;
      bases.push([d.getFullYear(), d.getMonth(), d.getDate()]);
    }
  }
  let best = null;
  for (const [y, m, d] of bases) {
    const c = place(y, m, d, rule, h, min);
    if (c.getTime() > afterMs && (!best || c < best)) best = c;
  }
  return best.getTime();
}

/** First ring of a new series: every other week counts from the first date, however the week falls. */
function startSeries(rule, afterMs) {
  const at = nextOccurrence({ ...rule, interval: 1 }, afterMs);
  return { at, anchor: at };
}

/** The next `n` ring times (ms) after `fromMs`. */
function upcoming(rule, fromMs, n = 3, anchor) {
  const out = [];
  for (let t = fromMs; out.length < n; ) { t = nextOccurrence(rule, t, anchor); out.push(t); }
  return out;
}

// ---------- saying it back ----------

const SUFFIX = ['th', 'st', 'nd', 'rd'];
const ordinal = (n) => { const v = n % 100; return n + (SUFFIX[(v - 20) % 10] || SUFFIX[v] || 'th'); };
const join = (a) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a.at(-1)}`);
const clockText = (time) => { const [h, m] = time.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`; };

/** "Tue Dec 8" */
function fmtDay(ms) {
  const d = new Date(ms);
  return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;
}

/** "every Tuesday at 9:00 AM" · "on the 15th and 30th (last day in short months) at 9:00 AM; on a weekend, the Friday before" */
function describeRepeat(rule) {
  let s;
  if (rule.kind === 'daily') s = 'every day';
  else if (rule.kind === 'weekdays') s = 'every weekday';
  else if (rule.kind === 'weekly') s = `every ${rule.interval > 1 ? 'other ' : ''}${join(rule.days.map((d) => DAY_LABEL[d]))}`;
  else {
    const dates = join(rule.dates.map((d) => (d === 'last' ? 'last day' : ordinal(d))));
    s = `${rule.lead ? `${rule.lead} day${rule.lead > 1 ? 's' : ''} before ` : 'on '}the ${dates}`;
    if (rule.dates.some((d) => d > 28 && d !== 'last')) s += ' (last day in short months)';
  }
  s += ` at ${clockText(rule.time)}`;
  const off = [];
  if (rule.shift !== 'none' && rule.kind !== 'weekdays') off.push('a weekend');
  if (rule.shift !== 'none' && rule.holidays) off.push('a US holiday');
  if (off.length) s += `; on ${off.join(' or ')}, the ${rule.holidays ? 'business day' : rule.shift === 'before' ? 'Friday' : 'Monday'} ${rule.shift}`;
  return s;
}

module.exports = { parseRepeat, nextOccurrence, startSeries, upcoming, describeRepeat, isValidRule, fmtDay, isHoliday };
