'use strict';

// The saved food profile: allergies, a standing diet, dislikes, likes and temporary rules for a
// date range ("celiac while my friend is here"). Stored in statePath('food-profile.json').
//   allergies  strict, always applied, never switched off by a period
//   diet       the standing diet (a DIETS key) or ""
//   dislikes   excluded like allergies, but labelled as taste
//   likes      ranking only (cooking.js rankRecipes), never a filter
//   periods    { id, label, from, to, diets[], exclude[], include[], note, at } with local ISO dates
// Words go through cooking.js ALIASES/GROUPS, so "nuts" means tree nuts; unknown words stay plain
// ingredient words. Changes happen only through approval cards (food-tools.js). Updates are
// immutable and the file is written atomically, like memory.js.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { statePath } = require('./paths');
const { ALIASES, DIETS, DIET_NOTES } = require('./cooking');

const FOOD_PATH = statePath('food-profile.json');
const MAX_ITEMS = 30;
const MAX_CHARS = 40;
const MAX_PERIODS = 10;
const MAX_RANGE_DAYS = 60;
const KEEP_ENDED_DAYS = 30;
const LIST_KEY = { allergy: 'allergies', dislike: 'dislikes', like: 'likes' };
const MUSHROOM_NOTE = 'Check labels: mushroom extract or powder can hide in stocks, sauces and seasoning blends.';
const PLURAL = { egg: 'eggs', peanut: 'peanuts', mushroom: 'mushrooms' };

const EMPTY = Object.freeze({ allergies: [], diet: '', dislikes: [], likes: [], periods: [] });

// ---------- dates (local, "YYYY-MM-DD") ----------

const pad = (n) => String(n).padStart(2, '0');
const isoOf = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const midnight = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const plusDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayDiff = (a, b) => Math.round((midnight(b) - midnight(a)) / 86_400_000);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const NUMBER_WORDS = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, fourteen: 14 };

/** A real calendar date or null ("2026-02-31" is not one). */
function realDate(y, m, d) {
  const date = new Date(y, m, d);
  return date.getFullYear() === y && date.getMonth() === m && date.getDate() === d ? date : null;
}

const parseIso = (s) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s));
  return m ? realDate(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};

/** "Dec 10", "Dec 10–14", "Dec 28–Jan 3" for ISO dates. */
function describeRange(from, to) {
  const [a, b] = [parseIso(from), parseIso(to)];
  const name = (d) => `${MONTHS[d.getMonth()][0].toUpperCase()}${MONTHS[d.getMonth()].slice(1)} ${d.getDate()}`;
  if (!a || !b || from === to) return a ? name(a) : String(from);
  return a.getMonth() === b.getMonth() && a.getFullYear() === b.getFullYear() ? `${name(a)}–${b.getDate()}` : `${name(a)}–${name(b)}`;
}

const nextYear = (d) => new Date(d.getFullYear() + 1, d.getMonth(), d.getDate()); // "Jan 3-5" said in late December

/**
 * One day in the user's words: today, tomorrow, a weekday (the coming one, "next Friday" = that day
 * of next week), an ISO date, 12/10, "Dec 10", "10 Dec"; a bare day number only with a month hint.
 * → { date, explicitYear, weekday } or null.
 */
function parseDay(text, today, hint) {
  const t = String(text).trim().replace(/(\d)(?:st|nd|rd|th)\b/g, '$1').replace(/[,.]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^(?:on|the)\s+/, '');
  const found = (date, extra = {}) => (date ? { date, explicitYear: false, weekday: false, ...extra } : null);
  if (/^(today|tonight)$/.test(t)) return found(today);
  if (t === 'tomorrow') return found(plusDays(today, 1));
  if (t === 'day after tomorrow') return found(plusDays(today, 2));
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (m) return found(realDate(Number(m[1]), Number(m[2]) - 1, Number(m[3])), { explicitYear: true });
  m = /^(?:(next|this)\s+)?([a-z]{3,9})$/.exec(t);
  const dayIndex = m ? WEEKDAYS.findIndex((w) => w.startsWith(m[2])) : -1;
  if (dayIndex >= 0) {
    if (m[1] === 'next') {
      const nextMonday = plusDays(today, ((8 - today.getDay()) % 7) || 7);
      return found(plusDays(nextMonday, (dayIndex + 6) % 7), { weekday: true });
    }
    return found(plusDays(today, (dayIndex - today.getDay() + 7) % 7), { weekday: true });
  }
  m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?$/.exec(t);
  if (m) {
    const year = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : today.getFullYear();
    return found(realDate(year, Number(m[1]) - 1, Number(m[2])), { explicitYear: Boolean(m[3]) });
  }
  const monthOf = (w) => (w.length >= 3 ? MONTHS.findIndex((x) => w.startsWith(x)) : -1);
  m = /^([a-z]+) (\d{1,2})(?: (\d{4}))?$/.exec(t);
  if (m && monthOf(m[1]) >= 0) return found(realDate(Number(m[3] || today.getFullYear()), monthOf(m[1]), Number(m[2])), { explicitYear: Boolean(m[3]) });
  m = /^(\d{1,2}) ([a-z]+)(?: (\d{4}))?$/.exec(t);
  if (m && monthOf(m[2]) >= 0) return found(realDate(Number(m[3] || today.getFullYear()), monthOf(m[2]), Number(m[1])), { explicitYear: Boolean(m[3]) });
  m = /^(\d{1,2})$/.exec(t);
  if (m && hint) return found(realDate(hint.getFullYear(), hint.getMonth(), Number(m[1])));
  return null;
}

/**
 * The user's words → { from, to } (ISO dates, inclusive). Supports "this week" (today to Sunday),
 * "next week" (Mon to Sun), "this weekend", "until|through <day or date>", "<date> to|through|-
 * <date>" ("Dec 10 to 14", "12/10-12/14", ISO), "for N days", "tomorrow" and a single date.
 * At most 60 days; words it cannot read throw, so Jarvis asks.
 */
function parseRange(words, now = new Date()) {
  const text = String(words ?? '').toLowerCase().replace(/[!?]/g, '').replace(/\s+/g, ' ').trim().replace(/\s*,?\s*please$/, '');
  const today = midnight(now);
  const unreadable = () => new Error(`I couldn't read the dates "${words}". Say something like "Dec 10 to 14", "this weekend" or "next week".`);
  if (!text) throw unreadable();
  const dow = today.getDay();
  let result = null; // { a, b, yearless }
  let m;

  if (/^this week$/.test(text)) result = { a: today, b: plusDays(today, (7 - dow) % 7) };
  else if (/^next week$/.test(text)) {
    const monday = plusDays(today, ((8 - dow) % 7) || 7);
    result = { a: monday, b: plusDays(monday, 6) };
  } else if (/^this weekend$/.test(text)) {
    const saturday = plusDays(today, (6 - dow + 7) % 7);
    result = dow === 0 ? { a: today, b: today } : dow === 6 ? { a: today, b: plusDays(today, 1) } : { a: saturday, b: plusDays(saturday, 1) };
  } else if ((m = /^(?:for )?(?:the )?(?:next )?(\d+|[a-z]+) days?$/.exec(text)) && (NUMBER_WORDS[m[1]] || /^\d+$/.test(m[1]))) {
    const n = NUMBER_WORDS[m[1]] || Number(m[1]);
    if (n < 1) throw unreadable();
    result = { a: today, b: plusDays(today, n - 1) };
  } else if ((m = /^(?:until|through|thru|till)\s+(.+)$/.exec(text))) {
    const end = parseDay(m[1], today);
    if (!end) throw unreadable();
    result = { a: today, b: end.date, yearless: !end.explicitYear };
  } else {
    const body = text.replace(/^from\s+/, '');
    let parts = null;
    const isoPair = /^(\d{4}-\d{2}-\d{2})\s*(?:to|through|thru|-|–|—)\s*(\d{4}-\d{2}-\d{2})$/.exec(body);
    if (isoPair) parts = [isoPair[1], isoPair[2]];
    else if (/\s(?:to|through|thru|until|till)\s/.test(body)) parts = body.split(/\s+(?:to|through|thru|until|till)\s+/);
    else if (/\s[-–—]\s/.test(body)) parts = body.split(/\s+[-–—]\s+/);
    else if (!/\d{4}-\d{2}-\d{2}/.test(body) && /[-–—]/.test(body)) parts = body.split(/\s*[-–—]\s*/);
    if (parts) {
      if (parts.length !== 2) throw unreadable();
      const start = parseDay(parts[0], today);
      const end = start && parseDay(parts[1], today, start.date);
      if (!start || !end) throw unreadable();
      result = { a: start.date, b: end.date, yearless: !start.explicitYear && !end.explicitYear };
      if (end.weekday && result.b < result.a) result.b = plusDays(result.b, 7); // "Friday to Monday"
      if (result.yearless && result.b < result.a) result.b = nextYear(result.b); // "Dec 28 to Jan 3"
    } else {
      const one = parseDay(body, today);
      if (!one) throw unreadable();
      result = { a: one.date, b: one.date, yearless: !one.explicitYear };
    }
  }

  if (result.b < result.a) throw new Error(`"${words}" ends before it starts.`);
  if (result.b < today) {
    if (!result.yearless || dayDiff(result.b, today) <= 31) throw new Error(`"${words}" is already in the past.`);
    result = { a: nextYear(result.a), b: nextYear(result.b) };
  }
  const days = dayDiff(result.a, result.b) + 1;
  if (days > MAX_RANGE_DAYS) throw new Error(`That is ${days} days. I keep temporary rules to ${MAX_RANGE_DAYS} days at most.`);
  return { from: isoOf(result.a), to: isoOf(result.b) };
}

// ---------- words ----------

const cleanText = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

/** An ingredient word as the user said it, minus "no / without / -free": same stripping as avoidRules. */
const cleanTerm = (raw) => cleanText(raw).replace(/^(no|without|free of)\s+/, '').replace(/[-\s]?free$/, '').trim().slice(0, MAX_CHARS);

/** Group names stand for themselves ("nuts" → "tree nuts"); other words stay as they are. */
function canon(term) {
  const group = ALIASES[term];
  return group ? group.replace('_', ' ') : term;
}

const keyOf = (term) => canon(term).replace(/s$/, '');
const ruleName = (term) => PLURAL[term] || term;
const dietKey = (raw) => cleanText(raw).replace(/\s+/g, '-');

function checkDiet(raw) {
  const key = dietKey(raw);
  if (!Object.hasOwn(DIETS, key)) throw new Error(`"${raw}" is not a diet I check. I know: ${Object.keys(DIETS).join(', ')}.`);
  return key;
}

/** "no gluten", or the diet's own name when it covers several groups ("vegan"). */
function dietText(diet) {
  const groups = DIETS[diet] || [];
  const base = groups.length === 1 ? `no ${ruleName(canon(groups[0]))}` : diet;
  return diet === 'celiac' ? `${base}, celiac` : base;
}

// ---------- normalize (what is on disk) ----------

function cleanList(list, clean) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const word = clean(raw);
    if (!word || seen.has(keyOf(word))) continue;
    seen.add(keyOf(word));
    out.push(word);
  }
  return out.slice(0, MAX_ITEMS);
}

const termList = (list) => cleanList(list, (w) => canon(cleanTerm(w)));
const plainList = (list) => cleanList(list, (w) => cleanText(w).slice(0, MAX_CHARS));

function cleanPeriod(p) {
  if (!p || typeof p !== 'object' || !parseIso(p.from) || !parseIso(p.to) || p.to < p.from) return null;
  const diets = (Array.isArray(p.diets) ? p.diets : []).map(dietKey).filter((d) => Object.hasOwn(DIETS, d));
  return {
    id: String(p.id || randomUUID()).slice(0, 64),
    label: String(p.label ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Temporary rules',
    from: p.from,
    to: p.to,
    diets: [...new Set(diets)],
    exclude: termList(p.exclude),
    include: plainList(p.include).slice(0, 5),
    note: String(p.note ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 80),
    at: String(p.at || ''),
  };
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') return { ...EMPTY };
  const diet = dietKey(raw.diet);
  return {
    allergies: termList(raw.allergies),
    diet: Object.hasOwn(DIETS, diet) ? diet : '',
    dislikes: termList(raw.dislikes),
    likes: plainList(raw.likes),
    periods: (Array.isArray(raw.periods) ? raw.periods : []).map(cleanPeriod).filter(Boolean).slice(0, MAX_PERIODS),
  };
}

// ---------- pure updates (return new objects) ----------

/**
 * Add or remove words in one list, or set / clear the standing diet.
 * @returns {{ profile, changed: string[], previous?: string }} changed = what actually changed
 * (words already saved are skipped on add; a word that is not saved is an error on remove unless lenient).
 */
function updateProfile(profile, { op, kind, values, lenient = false }) {
  const list = (Array.isArray(values) ? values : [values]).filter((v) => v !== undefined && v !== null && String(v).trim() !== '');
  if (kind === 'diet') {
    if (op === 'remove') {
      if (!profile.diet && !lenient) throw new Error('There is no standing diet saved.');
      return { profile: { ...profile, diet: '' }, changed: profile.diet ? [profile.diet] : [], previous: profile.diet };
    }
    if (list.length !== 1) throw new Error('Name one diet.');
    const diet = checkDiet(list[0]);
    return { profile: { ...profile, diet }, changed: diet === profile.diet ? [] : [diet], previous: profile.diet };
  }
  const key = LIST_KEY[kind];
  if (!key) throw new Error(`Unknown kind "${kind}". Use allergy, diet, dislike or like.`);
  if (!list.length) throw new Error('Name what to add or remove.');
  const clean = kind === 'like' ? (w) => cleanText(w).slice(0, MAX_CHARS) : (w) => canon(cleanTerm(w));
  const words = list.map(clean);
  if (words.some((w) => !w)) throw new Error('One of those words was empty after cleaning.');
  const current = profile[key];
  if (op === 'add') {
    const added = [];
    for (const w of words) if (![...current, ...added].some((c) => keyOf(c) === keyOf(w))) added.push(w);
    if (current.length + added.length > MAX_ITEMS) throw new Error(`The ${key} list is full (${MAX_ITEMS}). Remove one first.`);
    return { profile: { ...profile, [key]: [...current, ...added] }, changed: added };
  }
  if (op !== 'remove') throw new Error(`Unknown op "${op}". Use add or remove.`);
  const wanted = new Set(words.map(keyOf));
  const missing = words.filter((w) => !current.some((c) => keyOf(c) === keyOf(w)));
  if (missing.length && !lenient) throw new Error(`${missing.map((w) => `"${w}"`).join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not in your ${key}.`);
  const removed = current.filter((c) => wanted.has(keyOf(c)));
  return { profile: { ...profile, [key]: current.filter((c) => !wanted.has(keyOf(c))) }, changed: removed };
}

const overlaps = (a, b) => a.from <= b.to && b.from <= a.to;

/** A new period from the user's words. Needs at least one rule. */
function makePeriod({ label, when, diets = [], exclude = [], include = [], note = '' }, now = new Date()) {
  const { from, to } = parseRange(when, now);
  const many = (v) => (Array.isArray(v) ? v : [v]).filter(Boolean);
  const period = cleanPeriod({
    id: randomUUID(), label, from, to, at: now.toISOString(), note,
    diets: many(diets).map(checkDiet), exclude: many(exclude), include: many(include),
  });
  if (!period.diets.length && !period.exclude.length && !period.include.length) throw new Error('A temporary period needs a diet, something to avoid or something to include.');
  return period;
}

/** Adds a period; an overlapping one with the same label is replaced. → { profile, replaced } */
function addPeriod(profile, period) {
  const replaced = profile.periods.find((p) => p.label.toLowerCase() === period.label.toLowerCase() && overlaps(p, period)) || null;
  const rest = profile.periods.filter((p) => p !== replaced);
  if (rest.length >= MAX_PERIODS) throw new Error(`There are already ${MAX_PERIODS} temporary periods. End one first.`);
  return { profile: { ...profile, periods: [...rest, period] }, replaced };
}

const removePeriod = (profile, id) => ({ ...profile, periods: profile.periods.filter((p) => p.id !== id) });
const restorePeriod = (profile, period) => ({ ...profile, periods: [...removePeriod(profile, period.id).periods, period] });

/** Which period "end" means: by label (contains), else the newest one in force, else the newest coming. */
function findPeriodToEnd(profile, label, today) {
  const day = isoOf(today);
  const open = profile.periods.filter((p) => p.to >= day);
  const byLabel = String(label ?? '').trim().toLowerCase();
  const pool = byLabel ? open.filter((p) => p.label.toLowerCase().includes(byLabel)) : open;
  const newest = (list) => [...list].sort((a, b) => b.at.localeCompare(a.at))[0];
  return newest(pool.filter((p) => p.from <= day)) || newest(pool) || null;
}

/** Ends a period today: gone when it had not started, else it stops yesterday. */
function endPeriod(profile, period, today) {
  const yesterday = isoOf(plusDays(today, -1));
  if (period.from > yesterday) return removePeriod(profile, period.id);
  return { ...profile, periods: profile.periods.map((p) => (p.id === period.id ? { ...p, to: yesterday } : p)) };
}

function prune(profile, today) {
  const cutoff = isoOf(plusDays(today, -KEEP_ENDED_DAYS));
  return { ...profile, periods: profile.periods.filter((p) => p.to >= cutoff) };
}

// ---------- the rules in force ----------

/**
 * What applies on one local date: allergies, the standing diet, dislikes and every period whose
 * dates include it. `sources` says where each rule came from (for card and result lines); `notes`
 * are the label warnings (checkIngredients only sees listed ingredients).
 * @returns {{ diets: string[], exclude: string[], include: string[], likes: string[], sources: {label: string, kind: string}[], notes: string[] }}
 */
function effectiveRules(profile, date = new Date()) {
  const day = typeof date === 'string' ? date : isoOf(date);
  const sources = [];
  const diets = [];
  const exclude = [];
  const include = [];
  for (const a of profile.allergies) {
    exclude.push(a);
    sources.push({ label: `no ${ruleName(a)} (allergy)`, kind: 'allergy' });
  }
  if (profile.diet) {
    diets.push(profile.diet);
    sources.push({ label: `${dietText(profile.diet)} (diet)`, kind: 'diet' });
  }
  for (const d of profile.dislikes) {
    exclude.push(d);
    sources.push({ label: `no ${ruleName(d)} (you don't like it)`, kind: 'dislike' });
  }
  for (const p of profile.periods.filter((x) => x.from <= day && day <= x.to)) {
    const why = `${p.label}, ${describeRange(p.from, p.to)}`;
    for (const d of p.diets) {
      diets.push(d);
      sources.push({ label: `${dietText(d)} (${why})`, kind: 'period' });
    }
    for (const e of p.exclude) {
      exclude.push(e);
      sources.push({ label: `no ${ruleName(e)} (${why})`, kind: 'period' });
    }
    for (const w of p.include) {
      include.push(w);
      sources.push({ label: `with ${w} (${why})`, kind: 'period' });
    }
  }
  const unique = (list, key = (x) => x) => [...new Map(list.map((x) => [key(x), x])).values()];
  const rules = { diets: unique(diets), exclude: unique(exclude, keyOf), include: unique(include), likes: profile.likes, sources };
  return { ...rules, notes: labelNotes({ ...rules, allergy: sources.some((s) => s.kind === 'allergy') }) };
}

/** The warnings that go with the checks: product labels for allergies and celiac, plus the specific hidden sources. */
function labelNotes({ diets = [], exclude = [], allergy = false }) {
  const celiac = diets.some((d) => String(d).toLowerCase() === 'celiac');
  const mushroom = exclude.some((e) => ALIASES[cleanTerm(e)] === 'mushroom');
  return [
    ...(allergy || celiac || mushroom ? ['Check product labels.'] : []),
    ...(celiac ? [DIET_NOTES.celiac] : []),
    ...(mushroom ? [MUSHROOM_NOTE] : []),
  ];
}

/** Plain text of the profile and what applies today, for the food_profile tool. */
function describeProfile(profile, today = new Date()) {
  const day = isoOf(today);
  const list = (items) => (items.length ? items.join(', ') : 'none');
  const rules = effectiveRules(profile, today);
  const periods = profile.periods.filter((p) => p.to >= day).sort((a, b) => a.from.localeCompare(b.from));
  const periodRules = (p) => [...p.diets.map(dietText), ...p.exclude.map((e) => `no ${ruleName(e)}`), ...p.include.map((w) => `with ${w}`)].join(', ');
  return [
    `Allergies: ${list(profile.allergies)}`,
    `Standing diet: ${profile.diet || 'none'}`,
    `Dislikes: ${list(profile.dislikes)}`,
    `Likes (ranking only): ${list(profile.likes)}`,
    `Temporary periods: ${periods.length ? '' : 'none'}`.trim(),
    ...periods.map((p) => `- "${p.label}", ${describeRange(p.from, p.to)}${p.from <= day ? ' (in force today)' : ''}: ${periodRules(p)}${p.note ? ` (${p.note})` : ''}`),
    `In force today: ${rules.sources.length ? rules.sources.map((s) => s.label).join('; ') : 'nothing'}`,
    ...rules.notes,
  ].join('\n');
}

// ---------- file store ----------

function createFoodStore(file = FOOD_PATH, { now = () => new Date() } = {}) {
  function read() {
    try {
      return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`food profile: could not read ${file}: ${err.message}`);
      return { ...EMPTY };
    }
  }

  function write(profile) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(prune(profile, now()), null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** change(profile) → { profile, ...rest }; the new profile is saved, the rest returned. */
  function update(change) {
    const result = change(read());
    write(result.profile);
    return result;
  }

  return { read, update };
}

module.exports = {
  createFoodStore, effectiveRules, labelNotes, describeProfile, describeRange, parseRange, updateProfile, makePeriod, addPeriod, removePeriod,
  restorePeriod, findPeriodToEnd, endPeriod, normalize, dietText, ruleName, isoOf, FOOD_PATH, MAX_ITEMS, MAX_PERIODS, MAX_RANGE_DAYS,
};
