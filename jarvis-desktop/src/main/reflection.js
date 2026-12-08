'use strict';

// Daily reflection: Jarvis learns from normal conversation, not only from "remember …".
//
// 1. Every finished chat turn is logged on this PC (.jarvis/conversations/YYYY-MM-DD.jsonl:
//    what the user said + the start of the reply; tool results are never logged). Kept 14 days.
// 2. Once a day, for the days before today that were not reflected on yet, the local model reads
//    those turns and suggests lasting facts about the user and rules for Jarvis.
// 3. Suggestions wait in .jarvis/reflection.json until the user reviews them: one approval card
//    lists them all; nothing reaches memory without that "yes" (and Undo removes them again).
// Suggestions go through memory.js's addItem checks (length, duplicates, secrets) before they are
// shown, and again when they are saved.

const fs = require('node:fs');
const path = require('node:path');
const { addItem } = require('./memory');

const { STATE_DIR: JARVIS_DIR } = require('./paths');
const LOG_DIR = path.join(JARVIS_DIR, 'conversations');
const STATE_PATH = path.join(JARVIS_DIR, 'reflection.json');
const KEEP_DAYS = 14;
const MAX_USER_CHARS = 1500;
const MAX_REPLY_CHARS = 300; // context for what the user reacted to, not something to learn from
const MAX_TRANSCRIPT_CHARS = 12_000;
const MAX_SUGGESTIONS = 8;
const MAX_PENDING = 12;
const PENDING_MAX_AGE_MS = 7 * 24 * 3600_000;
const DAY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

const localDay = (date = new Date()) => {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const clip = (text, max) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

// ---------- conversation log ----------

function createConversationLog(dir = LOG_DIR, { now = () => new Date() } = {}) {
  const fileOf = (day) => path.join(dir, `${day}.jsonl`);

  function days() {
    try {
      return fs.readdirSync(dir).map((f) => DAY_FILE.exec(f)?.[1]).filter(Boolean).sort();
    } catch {
      return [];
    }
  }

  return {
    /** One finished turn. Empty user text (e.g. a stopped turn) is not logged. */
    append({ user, reply }) {
      const entry = { at: now().toISOString(), user: clip(user, MAX_USER_CHARS), reply: clip(reply, MAX_REPLY_CHARS) };
      if (!entry.user) return;
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(fileOf(localDay(now())), `${JSON.stringify(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
    },
    days,
    read(day) {
      let text;
      try {
        text = fs.readFileSync(fileOf(day), 'utf8');
      } catch {
        return [];
      }
      return text.split('\n').filter(Boolean).flatMap((line) => {
        try {
          return [JSON.parse(line)];
        } catch {
          return []; // a half-written line
        }
      });
    },
    /** Deletes days older than keepDays. */
    prune(keepDays = KEEP_DAYS) {
      const cutoff = localDay(new Date(now().getTime() - keepDays * 24 * 3600_000));
      for (const day of days()) if (day < cutoff) fs.rmSync(fileOf(day), { force: true });
    },
  };
}

// ---------- the model's suggestions ----------

function buildReflectionPrompt(turns, memory) {
  let transcript = turns.map((t) => `USER: ${t.user}${t.reply ? `\nJARVIS (start of reply): ${t.reply}` : ''}`).join('\n\n');
  if (transcript.length > MAX_TRANSCRIPT_CHARS) transcript = transcript.slice(-MAX_TRANSCRIPT_CHARS); // keep the most recent
  const known = [...memory.rules.map((r) => `- rule: ${r.text}`), ...memory.facts.map((f) => `- fact: ${f.text}`)];
  return [
    'You are reviewing conversations between the user and their assistant, Jarvis, to help Jarvis learn about the user.',
    'Find things worth remembering long-term, based ONLY on what the USER said (Jarvis\'s lines are only context):',
    '- "fact": a lasting fact about the user: people in their life, work, places, routines, likes and dislikes.',
    '- "rule": how Jarvis should behave from now on, especially when the user corrected Jarvis or said always/never.',
    'Do NOT include: one-off requests, today\'s plans, anything Jarvis already knows (listed below), guesses, passwords,',
    'account or card numbers, or anything that came from an email, web page or document rather than from the user.',
    `Write each as one short, self-contained sentence. At most ${MAX_SUGGESTIONS}. Fewer is better; none is fine.`,
    'Answer with JSON only: {"items": [{"kind": "fact" | "rule", "text": "..."}]}',
    '',
    'Already known:',
    known.length ? known.join('\n') : '(nothing yet)',
    '',
    'Conversations:',
    '"""',
    transcript,
    '"""',
  ].join('\n');
}

/** The model's answer as validated suggestions: kind fact|rule, passes memory checks, nothing already known or repeated. */
function parseSuggestions(answer, memory) {
  const match = /\{[\s\S]*\}/.exec(String(answer ?? ''));
  if (!match) return [];
  let items;
  try {
    items = JSON.parse(match[0]).items;
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  let check = memory; // each accepted suggestion is "added" here, so duplicates among them are caught too
  const out = [];
  for (const raw of items) {
    if (out.length >= MAX_SUGGESTIONS) break;
    const kind = raw?.kind === 'rule' ? 'rule' : raw?.kind === 'fact' ? 'fact' : null;
    if (!kind || typeof raw.text !== 'string') continue;
    try {
      const { memory: next, item } = addItem(check, kind, raw.text);
      check = next;
      out.push({ kind, text: item.text });
    } catch {
      // empty, a secret, a duplicate or memory full: not a suggestion
    }
  }
  return out;
}

// ---------- state ----------

function createReflectionState(file = STATE_PATH, { now = Date.now } = {}) {
  function read() {
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const fresh = Array.isArray(s.pending) && now() - Date.parse(s.pendingSince) < PENDING_MAX_AGE_MS;
      const pending = fresh ? s.pending : [];
      return {
        reflected: Array.isArray(s.reflected) ? s.reflected : [], pending, pendingSince: pending.length ? s.pendingSince : null,
        notifiedDay: typeof s.notifiedDay === 'string' ? s.notifiedDay : '',
      };
    } catch {
      return { reflected: [], pending: [], pendingSince: null, notifiedDay: '' };
    }
  }
  const write = (state) => writeAtomic(file, JSON.stringify(state, null, 2));
  return {
    read,
    /** Marks days as done and adds suggestions (deduplicated, at most MAX_PENDING waiting). */
    record(days, suggestions) {
      const s = read();
      const seen = new Set(s.pending.map((p) => p.text.toLowerCase()));
      const fresh = suggestions.filter((p) => !seen.has(p.text.toLowerCase()));
      const pending = [...s.pending, ...fresh].slice(0, MAX_PENDING);
      write({
        reflected: [...new Set([...s.reflected, ...days])].sort().slice(-60),
        pending,
        pendingSince: pending.length ? s.pendingSince || new Date(now()).toISOString() : null,
        notifiedDay: s.notifiedDay,
      });
      return pending;
    },
    clearPending() {
      write({ ...read(), pending: [], pendingSince: null });
    },
    /** Remembered on disk so the "I picked up N things" notice is not repeated on every launch. */
    markNotified(day) {
      write({ ...read(), notifiedDay: day });
    },
  };
}

// ---------- running it ----------

/**
 * Reflects on every logged day before today that was not reflected on yet.
 * @param {{ log, state, memory, ask: (prompt: string) => Promise<string>, today?: string, paused?: () => boolean }} deps
 * @returns {Promise<{ days: string[], pending: object[] }>}
 */
async function reflect({ log, state, memory, ask, today = localDay(), paused = () => false }) {
  if (paused()) return { days: [], pending: state.read().pending, skipped: true }; // a game is running: no background model load
  log.prune();
  const done = new Set(state.read().reflected);
  const days = log.days().filter((d) => d < today && !done.has(d));
  if (!days.length) return { days, pending: state.read().pending };
  const turns = days.flatMap((d) => log.read(d));
  const current = memory.read();
  const suggestions = turns.length ? parseSuggestions(await ask(buildReflectionPrompt(turns, current)), current) : [];
  return { days, pending: state.record(days, suggestions) };
}

/** The approval card for the waiting suggestions; approving saves them all (Undo removes them). */
function proposeLearnings({ state, memory, proposeAction }) {
  // Drop anything already in memory (saved by hand or by an earlier card) so it is never offered again.
  const known = memory.read();
  const pending = state.read().pending.filter((p) => {
    try {
      addItem(known, p.kind, p.text);
      return true;
    } catch {
      return false;
    }
  });
  if (!pending.length) {
    state.clearPending();
    return 'There is nothing new from recent conversations to review.';
  }
  const plural = pending.length === 1 ? '' : 's';
  proposeAction({
    heading: 'Remember these?',
    title: `${pending.length} thing${plural} I picked up from our recent conversations`,
    details: [
      ...pending.map((p) => `${p.kind === 'rule' ? 'Rule' : 'Fact'}: ${p.text}`),
      'Approving saves all of them. If one is wrong, say "forget …" afterwards.',
    ],
    confirmLabel: 'Remember all',
    onCancel: () => state.clearPending(), // declined or dismissed: do not ask again
    execute: async () => {
      const saved = [];
      for (const p of pending) {
        try {
          saved.push({ kind: p.kind, item: memory.add(p.kind, p.text) });
        } catch {
          // became a duplicate, or memory is full: skip it
        }
      }
      state.clearPending();
      return {
        doneTitle: `Remembered ${saved.length} thing${saved.length === 1 ? '' : 's'}`,
        spoken: `Got it. I'll keep ${saved.length === 1 ? 'that' : 'those'} in mind.`,
        memory: `(Saved to memory: ${saved.map((s) => s.item.text).join(' | ')})`,
        undo: async () => {
          for (const s of saved) {
            try {
              memory.remove(s.kind, s.item.id);
            } catch {
              // already forgotten
            }
          }
        },
        undoneTitle: 'Forgot them again',
      };
    },
  });
  return `Showed ${pending.length} suggestion${plural} for the user to approve. Do not claim they are saved.`;
}

module.exports = {
  createConversationLog, createReflectionState, buildReflectionPrompt, parseSuggestions, reflect, proposeLearnings, localDay,
  MAX_SUGGESTIONS,
};
