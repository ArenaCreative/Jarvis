'use strict';

// Commitment catcher: spots a first-person promise with a time in the user's own words ("I'll send
// that Friday", "I need to call Dana tomorrow at 3") so Jarvis can offer a reminder. Deterministic
// code decides IF there is a commitment (the local model never does, it is unreliable at it, like the
// exclamation-point rule in style.js); the model may only reword one the code found (suggestions.js).
// Pure: no I/O, the clock is a parameter.

const { parseWhen } = require('./reminders');

const MAX_ACTION_CHARS = 120;
const MIN_ACTION_WORDS = 2;

// Openers, matched on text with curly apostrophes already straightened and lower-cased.
const OPENER = /\b(?:i'll|i will|i'm going to|i am going to|i'm gonna|i am gonna|i need to|i have to|i've got to|i have got to|i gotta|i should|i must|i promised to|i promise to|let me)\b/;
// Anywhere in the sentence: negatives and conditionals ("I won't", "I'd", "if I", "I might").
const NOT_A_PROMISE = /\b(?:i won't|i can't|i cannot|i'll never|i will never|i never|i don't need to|i do not need to|i'm not going to|i am not going to|i shouldn't|i'd|i would|i might|i may|i could|if i|maybe i|perhaps i|unless i|what if i)\b/;
// Words just before the opener that make it someone else's sentence or a hypothetical.
const REPORTED_OR_HYPOTHETICAL = /\b(?:said|says|say|told|tells|asked|asks|replied|wrote|texted|claims?|thinks?|thought|if|maybe|perhaps|unless|whether|what if)\b[^.,;]*$/;
// A message that is itself a reminder request: the model handles those with reminder_add.
const REMINDER_REQUEST = /\b(?:remind me|set (?:a |an )?(?:reminder|alarm)|don't let me forget|do not let me forget|make (?:a )?reminder)\b/;

const WEEKDAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)';
const NUMBER = '(?:\\d+(?:\\.\\d+)?|an?|one|two|three|four|five|six|ten|fifteen|twenty|thirty|forty-five|a couple of|a few)';
const AMPM = '\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)(?![\\w])';
const AT_CLOCK = 'at\\s+\\d{1,2}(?::\\d{2})?(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?(?![\\w:])';
const ANY_CLOCK = `(?:${AT_CLOCK}|${AMPM})`;
// One time phrase: [by|before|on] <day word, relative time or date> [at <clock>], or a bare clock
// time. Each hit is then checked with parseWhen, so only words reminders.js can read ever count.
const DAY_WORD = `(?:(?:next\\s+|this\\s+)?${WEEKDAY}\\b|tomorrow|tonight|today|day after tomorrow|next week|this (?:morning|afternoon|evening)|end of (?:the )?(?:day|week)|eod|eow|in half an hour|in ${NUMBER}\\s*(?:minutes?|mins?|hours?|hrs?|days?|weeks?)|\\d{4}-\\d{2}-\\d{2}(?:t\\d{2}:\\d{2})?)`;
const TIME_PHRASE = new RegExp(
  `(?:(?:by|before|on|until)\\s+(?:the\\s+)?)?(?:${ANY_CLOCK}\\s+(?=${DAY_WORD}))?${DAY_WORD}(?:\\s+${ANY_CLOCK})?(?:\\s+(?:morning|afternoon|evening|night))?`
  + `|(?:(?:by|before)\\s+)?${AMPM}`
  + `|(?:by|before|at)\\s+(?:noon|midnight)\\b(?:\\s+${DAY_WORD})?`
  + `|${AT_CLOCK}`,
  'gi',
);

const straighten = (text) => String(text ?? '').replace(/[‘’ʼ]/g, "'").replace(/[“”]/g, '"');

function sentencesOf(text) {
  return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
}

/** The first time phrase in `sentence` that parseWhen reads and that is still ahead: { words, at } or null. */
function findTime(sentence, now) {
  for (const match of sentence.matchAll(TIME_PHRASE)) {
    const words = match[0].trim();
    // "by"/"before"/"on"/"until" are not time words for parseWhen; "at 3" is.
    const readable = words.replace(/^(?:by|before|on|until)\s+/i, '');
    let at;
    try { at = parseWhen(readable, now); } catch { continue; }
    if (at && at.getTime() > now.getTime()) return { words, at };
  }
  return null;
}

function tidyAction(raw) {
  return raw
    .replace(/^[\s,;:-]+|[\s,;:.!-]+$/g, '')
    .replace(/\s+(?:and|but|so|then|or|at|on|by|before|until|in)$/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * First-person commitments with a time in `text`.
 * @param {string} text
 * @param {{ now?: Date, max?: number }} [options]
 * @returns {{ sentence: string, action: string, when: string, whenWords: string }[]}
 */
function findCommitments(text, { now = new Date(), max = 1 } = {}) {
  // Quoted text is someone else's words (or an example), so it never counts.
  const plain = straighten(text).replace(/"[^"]*"/g, ' ');
  if (REMINDER_REQUEST.test(plain.toLowerCase())) return [];
  const found = [];
  for (const sentence of sentencesOf(plain)) {
    if (found.length >= max) break;
    const lower = sentence.toLowerCase();
    if (/\?\s*$/.test(lower) || NOT_A_PROMISE.test(lower)) continue;
    const opener = OPENER.exec(lower);
    if (!opener) continue;
    if (REPORTED_OR_HYPOTHETICAL.test(lower.slice(0, opener.index))) continue;
    const rest = sentence.slice(opener.index + opener[0].length);
    if (opener[0] === 'let me' && !/\bby\b/i.test(rest)) continue;
    const time = findTime(sentence, now);
    if (!time) continue;
    const action = tidyAction(rest.replace(time.words, ' ')).slice(0, MAX_ACTION_CHARS).trim();
    if (action.split(/\s+/).length < MIN_ACTION_WORDS) continue;
    found.push({ sentence, action, when: time.at.toISOString(), whenWords: time.words });
  }
  return found;
}

module.exports = { findCommitments, MAX_ACTION_CHARS };
