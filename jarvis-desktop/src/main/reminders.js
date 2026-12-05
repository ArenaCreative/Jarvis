'use strict';

// Reminders: "remind me …". Separate from the clock timer (clock-timer.js, countdowns and the
// stopwatch) and from Clockify (time-sync.js): a reminder never starts or shows a timer.
//
// A reminder has text and, optionally, a time. Timed ones ring when due (main.js checks every
// 15 s, so a sleeping PC or a closed app catches up on the next check: a missed reminder rings
// then). A ringing reminder stays until Done or snoozed (10 minutes unless told otherwise).
// Untimed ones are just a list. Stored in .jarvis/reminders.json.
//
// parseWhen turns the user's words into a time:
//   later → in 1 hour · tomorrow → tomorrow 10:00 · tomorrow at 3 → 15:00 · in 20 minutes ·
//   tonight → 20:00 · Friday → next Friday 10:00 · next week → next Monday 10:00 ·
//   at 5pm → today, or tomorrow if that has passed · 2026-11-28 / 2026-11-28T15:30 (ISO) ·
//   end of day / EOD → 17:00 (tomorrow if past) · end of the week → Friday 17:00

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { statePath } = require('./paths');
const rep = require('./repeat');
const REMINDERS_PATH = statePath('reminders.json');
const DEFAULT_HOUR = 10; // "tomorrow", "Friday", "next week" without a time
const END_OF_DAY_HOUR = 17; // "end of day", "EOD", "end of the week"
const LATER_MS = 60 * 60_000; // "remind me later"
const SNOOZE_MINUTES = 10;
const MAX_TEXT = 200;
const MAX_REMINDERS = 100;
const MAX_REPEATING = 50;
const KEEP_DONE_MS = 24 * 3600_000; // done reminders disappear after a day
const LATE_MS = 5 * 60_000; // rang this much after its time: it was missed (PC asleep, app closed)
const VISIBLE = 5;
const PANEL_AHEAD_MS = 2 * 86_400_000; // the panel shows reminders (repeating ones too) due within 48 hours

const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const PARTS = { morning: 9, noon: 12, afternoon: 14, evening: 18, tonight: 20, night: 20 };
const UNITS = { minute: 60_000, min: 60_000, hour: 3_600_000, hr: 3_600_000, day: 86_400_000, week: 604_800_000 };
const NUMBER_WORDS = {
  a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, ten: 10, fifteen: 15, twenty: 20, thirty: 30,
  'forty-five': 45, 'a couple of': 2, 'a few': 3,
};

// ---------- time words ----------

/** "at 3", "3pm", "3:30 pm", "15:00", "noon", "midnight" → { h, m } or null. A bare "at 1"–"at 6" means PM. */
function parseClock(text) {
  if (/\bnoon\b/.test(text)) return { h: 12, m: 0 };
  if (/\bmidnight\b/.test(text)) return { h: 0, m: 0 };
  const match = /(?:^|\s)(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?=\s|$|[,.!?])/.exec(text);
  if (!match) return null;
  const hasAt = /\bat\s+\d/.test(text);
  if (!match[2] && !match[3] && !hasAt) return null; // a bare number ("2 things") is not a time
  let h = Number(match[1]);
  const m = Number(match[2] || 0);
  const ampm = match[3]?.[0];
  if (h > 23 || m > 59) return null;
  if (ampm === 'p' && h < 12) h += 12;
  else if (ampm === 'a' && h === 12) h = 0;
  else if (!ampm && h >= 1 && h <= 6) h += 12; // "at 3" means 3 PM
  return { h, m };
}

function atTime(date, h, m = 0) {
  const d = new Date(date);
  d.setHours(h, m, 0, 0);
  return d;
}

function addDays(date, n) {
  const d = new Date(date);
  d.setDate(d.getDate() + n);
  return d;
}

/**
 * The user's words → a Date, or null when they gave no time ("remind me to buy milk").
 * Throws when there are time words it cannot read, so Jarvis asks instead of guessing.
 */
function parseWhen(words, now = new Date()) {
  const text = String(words ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!text || /^(no time|none|whenever|sometime|someday)$/.test(text)) return null;

  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{2}):(\d{2}))?$/.exec(text);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]), iso[4] ? Number(iso[4]) : DEFAULT_HOUR, Number(iso[5] || 0));
    if (Number.isNaN(d.getTime())) throw new Error(`I couldn't read the date "${words}".`);
    return d;
  }

  if (/^(later|in a bit|in a while|later today|later on)$/.test(text)) return new Date(now.getTime() + LATER_MS);
  if (/\bin half an hour\b/.test(text)) return new Date(now.getTime() + 30 * 60_000);
  const relative = /\bin\s+(\d+(?:\.\d+)?|a couple of|a few|an?|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty-five)\s*(minutes?|mins?|hours?|hrs?|days?|weeks?)\b/.exec(text);
  if (relative) {
    const n = NUMBER_WORDS[relative[1]] ?? Number(relative[1]);
    return new Date(now.getTime() + n * UNITS[relative[2].replace(/s$/, '')]);
  }

  // "end of the week" = this Friday 17:00 (next Friday once that has passed); "end of day" / EOD = 17:00.
  if (/\b(end of (the )?week|eow)\b/.test(text)) {
    const friday = atTime(addDays(now, (5 - now.getDay() + 7) % 7), END_OF_DAY_HOUR);
    return friday > now ? friday : addDays(friday, 7);
  }
  const endOfDay = /\b(end of (the )?day|eod)\b/.test(text);

  const clock = parseClock(text) || (endOfDay ? { h: END_OF_DAY_HOUR, m: 0 } : null);
  const part = Object.keys(PARTS).find((p) => new RegExp(`\\b${p}\\b`).test(text));
  const time = clock || (part ? { h: PARTS[part], m: 0 } : null);

  let day = null;
  if (/\bday after tomorrow\b/.test(text)) day = addDays(now, 2);
  else if (/\btomorrow\b/.test(text)) day = addDays(now, 1);
  else if (/\bnext week\b/.test(text)) day = addDays(now, ((8 - now.getDay()) % 7) || 7); // next Monday
  else if (/\b(today|tonight|this (morning|afternoon|evening))\b/.test(text)) day = new Date(now);
  else {
    const name = DAYS.find((d) => new RegExp(`\\b${d}\\b`).test(text));
    if (name) day = addDays(now, ((DAYS.indexOf(name) - now.getDay() + 7) % 7) || 7); // the coming one, never today
  }

  if (day) return time ? atTime(day, time.h, time.m) : atTime(day, DEFAULT_HOUR);
  if (time) {
    const today = atTime(now, time.h, time.m);
    return today > now ? today : atTime(addDays(now, 1), time.h, time.m); // "at 5pm" after 5pm means tomorrow
  }
  throw new Error(`I couldn't tell when "${words}" is. Say a time like "tomorrow at 3pm" or "in 20 minutes".`);
}

/** "Today 3:00 PM", "Tomorrow 10:00 AM", "Fri 10:00 AM", "Nov 28 10:00 AM", or "No time". */
function describeWhen(iso, now = new Date()) {
  if (!iso) return 'No time';
  const d = new Date(iso);
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  const days = Math.round((atTime(d, 0) - atTime(now, 0)) / 86_400_000);
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Tomorrow ${time}`;
  if (days > 1 && days < 7) return `${d.toLocaleDateString('en-US', { weekday: 'short' })} ${time}`;
  return `${d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} ${time}`;
}

// ---------- store ----------

const isRinging = (r) => !r.done && Boolean(r.firedAt);
/** The reminder's repeat rule when it has a well-formed one (a hand-edited file never breaks the store). */
const ruleOf = (r) => (rep.isValidRule(r.repeat) ? r.repeat : null);
const iso = (ms) => new Date(ms).toISOString();

/** Open reminders: ringing first, then by time, then untimed ones (oldest first). */
function sortOpen(reminders) {
  const rank = (r) => (isRinging(r) ? 0 : r.at ? 1 : 2);
  return reminders.filter((r) => !r.done).sort((a, b) => rank(a) - rank(b)
    || String(a.at || a.createdAt).localeCompare(String(b.at || b.createdAt)));
}

/**
 * @param {string} file
 * @param {{ now?: () => Date, onChange?: (visible: object[]) => void, onDue?: (reminder: object) => void }} options
 */
function createReminderStore(file = REMINDERS_PATH, { now = () => new Date(), onChange = () => {}, onDue = () => {} } = {}) {
  function read() {
    try {
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function visible(list) {
    const horizon = now().getTime() + PANEL_AHEAD_MS;
    const shown = (r) => !r.at || Date.parse(r.at) <= horizon; // untimed ones have no date to hide by
    return sortOpen(list.filter(shown)).slice(0, VISIBLE).map((r) => ({ ...r, ringing: isRinging(r), when: describeWhen(r.at, now()) }));
  }

  function write(list) {
    const cutoff = now().getTime() - KEEP_DONE_MS;
    const kept = list.filter((r) => !r.done || Date.parse(r.doneAt) > cutoff);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(kept, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    onChange(visible(kept));
  }

  /** The open reminder meant by an id or words from its text; "it"/empty = the ringing (else next) one. */
  function find(list, ref) {
    const open = sortOpen(list);
    const byId = open.find((r) => r.id === ref);
    if (byId) return byId;
    const q = String(ref ?? '').trim().toLowerCase();
    if (!q || ['it', 'that', 'this', 'the reminder'].includes(q)) {
      if (open[0]) return open[0];
      throw new Error('There are no open reminders.');
    }
    const hits = open.filter((r) => r.text.toLowerCase().includes(q));
    if (hits.length === 1) return hits[0];
    if (!hits.length) throw new Error(`No open reminder matches "${ref}".`);
    throw new Error(`Several reminders match "${ref}": ${hits.map((r) => `"${r.text}"`).join(', ')}. Which one?`);
  }

  function change(ref, fn) {
    const list = read();
    const target = find(list, ref);
    const updated = { ...target, ...fn(target) };
    write(list.map((r) => (r.id === target.id ? updated : r)));
    return { ...updated, when: describeWhen(updated.at, now()) };
  }

  const needRule = (r) => {
    if (!ruleOf(r)) throw new Error(`"${r.text}" doesn't repeat.`);
    return r;
  };

  /** The next occurrence after the current one (and after now): what Done and Skip do to a series. */
  function advance(r, markDone) {
    const at = iso(rep.nextOccurrence(r.repeat, Math.max(now().getTime(), Date.parse(r.occurrence || r.at)), r.anchor));
    return { at, occurrence: at, firedAt: null, snoozes: 0, ...(markDone && { lastDoneAt: now().toISOString() }) };
  }

  /** "Repeats …; next after this: Tue Dec 8." for a ringing card (and the phone message). */
  function repeatNote(r, unanswered) {
    const rule = ruleOf(r);
    if (!rule) return '';
    const next = rep.nextOccurrence(rule, Math.max(now().getTime(), Date.parse(r.occurrence || r.at)), r.anchor);
    return `Repeats ${rep.describeRepeat(rule)}; next after this: ${rep.fmtDay(next)}.${unanswered ? ' (The last one was not marked done.)' : ''}`;
  }

  /** Repeating reminders that missed occurrences (PC asleep, or one left ringing) jump to the NEWEST due one: no pile of cards. */
  function catchUp(r, t, unanswered) {
    const rule = ruleOf(r);
    if (!rule || r.done || r.paused || !r.at) return r;
    let next = rep.nextOccurrence(rule, Date.parse(r.occurrence || r.at), r.anchor);
    if (next > t) return r;
    for (let after = rep.nextOccurrence(rule, next, r.anchor); after <= t; after = rep.nextOccurrence(rule, next, r.anchor)) next = after;
    if (r.firedAt) unanswered.add(r.id);
    return { ...r, at: iso(next), occurrence: iso(next), firedAt: null, snoozes: 0 };
  }

  return {
    nowMs: () => now().getTime(),
    visible: () => visible(read()),
    all: () => sortOpen(read()).map((r) => ({ ...r, ringing: isRinging(r), when: describeWhen(r.at, now()) })),
    /** Adds a reminder; `when` is the user's words (see parseWhen), empty for none. `repeat` = the user's repeat words (repeat.js); `when` is then ignored. */
    add({ text, when, repeat }) {
      const clean = String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
      if (!clean) throw new Error('What should I remind you about?');
      const rule = repeat ? rep.parseRepeat(repeat) : null;
      const series = rule ? rep.startSeries(rule, now().getTime()) : null;
      const due = series ? new Date(series.at) : parseWhen(when, now());
      if (due && due <= now()) throw new Error('That time has already passed.');
      const list = read();
      if (list.filter((r) => !r.done).length >= MAX_REMINDERS) throw new Error('You have too many open reminders. Clear some first.');
      if (rule && list.filter((r) => !r.done && r.repeat).length >= MAX_REPEATING) throw new Error(`You already have ${MAX_REPEATING} repeating reminders. Remove some first.`);
      const reminder = {
        id: randomUUID(), text: clean, at: due ? due.toISOString() : null, createdAt: now().toISOString(),
        firedAt: null, done: false, doneAt: null, snoozes: 0,
        ...(rule && { repeat: rule, anchor: iso(series.anchor), occurrence: iso(series.at) }),
      };
      write([...list, reminder]);
      return { ...reminder, when: describeWhen(reminder.at, now()) };
    },
    /** Done: a one-off is finished; a repeating one moves to its next occurrence, computed from the rule (never from a snoozed time). */
    done: (ref) => change(ref, (r) => (ruleOf(r) ? advance(r, true) : { done: true, doneAt: now().toISOString() })),
    /** Skips the next occurrence of a repeating reminder. */
    skip: (ref) => change(ref, (r) => advance(needRule(r), false)),
    pause: (ref) => change(ref, (r) => (needRule(r), { paused: true, firedAt: null })),
    resume: (ref) => change(ref, (r) => {
      needRule(r);
      const at = iso(rep.nextOccurrence(r.repeat, now().getTime(), r.anchor));
      return { paused: false, at, occurrence: at, firedAt: null, snoozes: 0 };
    }),
    /** Snooze: `minutes` from now (default 10), or until `when` (the user's words, to extend). */
    snooze(ref, { minutes, when } = {}) {
      const mins = Number(minutes) > 0 ? Number(minutes) : SNOOZE_MINUTES;
      const due = when ? parseWhen(when, now()) : new Date(now().getTime() + mins * 60_000);
      if (!due || due <= now()) throw new Error('Snooze needs a time in the future.');
      return change(ref, (r) => ({ at: due.toISOString(), firedAt: null, snoozes: (r.snoozes || 0) + 1 }));
    },
    /** A new time for this occurrence, or (with `repeatWords`) a new repeat rule for the whole series. */
    reschedule(ref, when, repeatWords) {
      if (repeatWords) {
        const rule = rep.parseRepeat(repeatWords);
        const series = rep.startSeries(rule, now().getTime());
        return change(ref, (r) => {
          if (!r.repeat && read().filter((x) => !x.done && x.repeat).length >= MAX_REPEATING) throw new Error(`You already have ${MAX_REPEATING} repeating reminders.`);
          return { repeat: rule, anchor: iso(series.anchor), occurrence: iso(series.at), at: iso(series.at), firedAt: null, snoozes: 0, paused: false };
        });
      }
      const due = parseWhen(when, now());
      if (due && due <= now()) throw new Error('That time has already passed.');
      return change(ref, () => ({ at: due ? due.toISOString() : null, firedAt: null }));
    },
    remove(ref) {
      const list = read();
      const target = find(list, ref);
      write(list.filter((r) => r.id !== target.id));
      return target;
    },
    /** Rings every timed reminder that is due and has not rung yet. Returns the ones it rang. */
    check() {
      const t = now().getTime();
      const unanswered = new Set();
      const list = read().map((r) => catchUp(r, t, unanswered));
      const due = list.filter((r) => !r.done && !r.paused && !r.firedAt && r.at && Date.parse(r.at) <= t);
      if (!due.length) return [];
      const firedAt = new Date(t).toISOString();
      const ids = new Set(due.map((r) => r.id));
      write(list.map((r) => (ids.has(r.id) ? { ...r, firedAt } : r)));
      for (const r of due) onDue({ ...r, firedAt, late: t - Date.parse(r.at) > LATE_MS, note: repeatNote(r, unanswered.has(r.id)) });
      return due;
    },
  };
}

module.exports = { createReminderStore, parseWhen, parseClock, describeWhen, SNOOZE_MINUTES, LATER_MS, DEFAULT_HOUR };
