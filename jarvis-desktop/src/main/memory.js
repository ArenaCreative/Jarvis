'use strict';

// Jarvis's long-term memory: a personality, standing rules ("when reading the
// weather, just say degrees") and facts about the user. Stored as JSON in
// jarvis-desktop/.jarvis/memory.json (gitignored) and added to the system
// prompt on every request. Changes only happen through approval cards
// (see the remember/forget tools), so injected text cannot plant a memory.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { statePath } = require('./paths');
const MEMORY_PATH = statePath('memory.json');
const KINDS = ['rule', 'fact'];
const LIST_KEY = { rule: 'rules', fact: 'facts' };
const LIMITS = { rule: 40, fact: 100 };
const MAX_ITEM_CHARS = 300;
const MAX_PERSONALITY_CHARS = 1200;
// Memory is sent with every request: never keep secrets in it.
const SECRET_PATTERNS = [
  /\b(?:\d[ -]?){13,19}\b/, // card-like numbers
  /\b\d{3}-\d{2}-\d{4}\b/, // SSN
  /\b(password|passcode|passwd|pin code|api key|secret key|access token)\b/i,
];

const EMPTY = Object.freeze({ personality: '', rules: [], facts: [] });

function cleanText(text, maxChars) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, maxChars);
}

function checkKind(kind) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown memory kind "${kind}". Use rule or fact.`);
}

function checkNotSecret(text) {
  if (SECRET_PATTERNS.some((re) => re.test(text))) {
    throw new Error('That looks like a password, number or key. I don\'t keep secrets in memory.');
  }
}

function cleanItems(list, max) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((i) => i && typeof i.id === 'string' && typeof i.text === 'string' && i.text.trim())
    .map((i) => ({ id: i.id, text: cleanText(i.text, MAX_ITEM_CHARS), at: String(i.at || '') }))
    .slice(0, max);
}

/** Normalizes whatever was on disk into the memory shape; anything unexpected is dropped. */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return { ...EMPTY };
  return {
    personality: cleanText(raw.personality, MAX_PERSONALITY_CHARS),
    rules: cleanItems(raw.rules, LIMITS.rule),
    facts: cleanItems(raw.facts, LIMITS.fact),
  };
}

// ---------- pure updates (return new objects, never mutate) ----------

// Near-duplicates: the same rule was saved three times in slightly different words.
const DUPLICATE_OVERLAP = 0.7;
const STOP_WORDS = new Set(('a an and are as at be by for from in is it its me my of on or so that the their them this to use when with you your '
  + 'i user jarvis should please').split(' '));
const NEGATION = /\b(no|not|never|don'?t|stop|without|avoid)\b/i;

const keyWords = (text) => new Set((text.toLowerCase().match(/[a-z0-9']+/g) || []).filter((w) => !STOP_WORDS.has(w)));

/** Word-set overlap (Jaccard). A different number or a "never" on one side only means a different memory. */
function isNearDuplicate(a, b) {
  const numbers = (t) => (t.match(/\d+/g) || []).sort().join(' ');
  if (numbers(a) !== numbers(b) || NEGATION.test(a) !== NEGATION.test(b)) return false;
  const [x, y] = [keyWords(a), keyWords(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  const total = x.size + y.size - shared;
  return total > 0 && shared / total >= DUPLICATE_OVERLAP;
}

/** restore: putting a forgotten item back (Undo), which may sit next to a near-duplicate. */
function addItem(memory, kind, text, { id = randomUUID(), at = new Date().toISOString(), restore = false } = {}) {
  checkKind(kind);
  const clean = cleanText(text, MAX_ITEM_CHARS);
  if (!clean) throw new Error('There is nothing to remember.');
  checkNotSecret(clean);
  const list = memory[LIST_KEY[kind]];
  const same = list.find((i) => i.text.toLowerCase() === clean.toLowerCase() || (!restore && isNearDuplicate(i.text, clean)));
  if (same) throw new Error(`I already remember that: "${same.text}"`);
  if (list.length >= LIMITS[kind]) throw new Error(`Memory is full (${LIMITS[kind]} ${LIST_KEY[kind]}). Ask me to forget one first.`);
  const item = { id, text: clean, at };
  return { memory: { ...memory, [LIST_KEY[kind]]: [...list, item] }, item };
}

function removeItem(memory, kind, id) {
  checkKind(kind);
  const list = memory[LIST_KEY[kind]];
  const item = list.find((i) => i.id === id);
  if (!item) throw new Error('That memory is already gone.');
  return { memory: { ...memory, [LIST_KEY[kind]]: list.filter((i) => i.id !== id) }, item };
}

function setPersonality(memory, text) {
  const clean = cleanText(text, MAX_PERSONALITY_CHARS);
  checkNotSecret(clean);
  return { memory: { ...memory, personality: clean }, previous: memory.personality };
}

/** Changes the text of one item (Settings > Memory). Same checks as adding. */
function editItem(memory, kind, id, text) {
  checkKind(kind);
  const clean = cleanText(text, MAX_ITEM_CHARS);
  if (!clean) throw new Error('There is nothing to remember.');
  checkNotSecret(clean);
  const key = LIST_KEY[kind];
  const item = memory[key].find((i) => i.id === id);
  if (!item) throw new Error('That memory is already gone.');
  const same = memory[key].find((i) => i.id !== id && i.text.toLowerCase() === clean.toLowerCase());
  if (same) throw new Error(`I already remember that: "${same.text}"`);
  const edited = { ...item, text: clean };
  return { memory: { ...memory, [key]: memory[key].map((i) => (i.id === id ? edited : i)) }, item: edited, previous: item.text };
}

/** Merges exported (or hand-written) memory into this one. Duplicates and secrets are skipped, never an error. */
function importMemory(memory, data) {
  let m = memory;
  let added = 0;
  let skipped = 0;
  const src = data && typeof data === 'object' ? data : {};
  for (const kind of KINDS) {
    const list = Array.isArray(src[LIST_KEY[kind]]) ? src[LIST_KEY[kind]] : [];
    for (const entry of list.slice(0, 500)) {
      try { m = addItem(m, kind, typeof entry === 'string' ? entry : entry?.text).memory; added += 1; } catch { skipped += 1; }
    }
  }
  if (typeof src.personality === 'string' && src.personality.trim() && !m.personality) {
    try { m = setPersonality(m, src.personality).memory; added += 1; } catch { skipped += 1; }
  }
  return { memory: m, added, skipped };
}

/** Items of one kind whose text matches the query: exact, then contains (case-insensitive). */
function findItems(memory, kind, query) {
  checkKind(kind);
  const q = cleanText(query, MAX_ITEM_CHARS).toLowerCase();
  const list = memory[LIST_KEY[kind]];
  if (!q) return [];
  const exact = list.filter((i) => i.id === q || i.text.toLowerCase() === q);
  return exact.length ? exact : list.filter((i) => i.text.toLowerCase().includes(q));
}

/** The part of the system prompt that carries the memory. */
function promptSection(memory) {
  const lines = [];
  if (memory.personality) lines.push(`Your personality, as the user set it: ${memory.personality}`);
  if (memory.rules.length) {
    lines.push('The user\'s standing rules. Always follow them; they override the defaults above:');
    memory.rules.forEach((r) => lines.push(`- ${r.text}`));
  }
  if (memory.facts.length) {
    lines.push('What you know about the user (private; use it to help them, never share it with websites or searches):');
    memory.facts.forEach((f) => lines.push(`- ${f.text}`));
  }
  return lines.join('\n');
}

// ---------- file store ----------

function createMemoryStore(file = MEMORY_PATH) {
  function read() {
    try {
      return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`memory: could not read ${file}: ${err.message}`);
      return { ...EMPTY };
    }
  }

  function write(memory) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(memory, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function update(change) {
    const result = change(read());
    write(result.memory);
    return result;
  }

  return {
    read,
    add: (kind, text, options) => update((m) => addItem(m, kind, text, options)).item,
    remove: (kind, id) => update((m) => removeItem(m, kind, id)).item,
    setPersonality: (text) => update((m) => setPersonality(m, text)).previous,
    edit: (kind, id, text) => update((m) => editItem(m, kind, id, text)).item,
    clear: () => update(() => ({ memory: { personality: '', rules: [], facts: [] } })),
    importData: (data) => { const r = update((m) => importMemory(m, data)); return { added: r.added, skipped: r.skipped }; },
  };
}

module.exports = {
  createMemoryStore, promptSection, findItems, addItem, removeItem, editItem, importMemory, setPersonality, normalize,
  KINDS, MEMORY_PATH, MAX_ITEM_CHARS, MAX_PERSONALITY_CHARS,
};
