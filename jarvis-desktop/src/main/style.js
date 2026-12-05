'use strict';

// How the user wants Jarvis to talk. The local model often ignores such requests: it never called
// `remember` for "stop using exclamation points" (asked five times over two days), and even a saved
// rule in the prompt does not stop it every time. So:
//  - standingPreference: a message that states a lasting "how you talk" rule gets a Remember card
//    from code (agent.js), in the user's own words, instead of hoping the model calls remember.
//  - replyFilter: rules that can be enforced mechanically are, on the reply text itself (shown,
//    spoken and kept in history). Only exclamation points so far.

// Words that are about Jarvis's style on their own.
const STYLE_WORDS = /\b(exclamations?|exclamation (?:points?|marks?)|emojis?|emoticons?|punctuation|tone|sarcas\w*|formal|casual|swear\w*|curs(?:e|es|ing)|jokes?|funny|humou?r|call me|address me|refer to me|nicknames?)\b/i;
// Talking words: only about style when the message is aimed at Jarvis ("your answers", "you say").
const TALK_WORDS = /\b(say|saying|talk|talking|speak|speaking|answers?|replies|reply|responses?|words?|phrases?|sentences?|short|shorter|long|longer|concise|brief|verbose|wordy|ramble|rambling)\b/i;
const AT_JARVIS = /\b(you|your|yourself|jarvis)\b/i;
const STANDING = /\b(stop|quit|don'?t|do not|never|no more|less|fewer|avoid|always|from now on|going forward|anymore|any more|keep it)\b/i;
const NOT_STANDING = /\b(never ?mind|don'?t forget|do not forget)\b/i;
const WAKE = /^\s*(?:hey\s+)?jarvis[\s,]+/i;
const MIN_WORDS = 3; // "stop talking" is a barge-in, not a rule
const MAX_CHARS = 300; // memory.js rule limit

/** The rule to propose, in the user's words, when the message states a lasting style preference; else null. */
function standingPreference(text) {
  const said = String(text || '').replace(WAKE, '').trim();
  if (!said || said.length > MAX_CHARS || /\?\s*$/.test(said)) return null;
  if (said.split(/\s+/).length < MIN_WORDS || NOT_STANDING.test(said) || !STANDING.test(said)) return null;
  const aboutStyle = STYLE_WORDS.test(said) || (TALK_WORDS.test(said) && AT_JARVIS.test(said));
  if (!aboutStyle) return null;
  return said.charAt(0).toUpperCase() + said.slice(1);
}

const NO_EXCLAMATION = /\b(stop|quit|don'?t|do not|never|no more|less|fewer|avoid|without)\b[^.]*\bexclamation/i;

/**
 * A function applied to every piece of reply text, from the saved rules.
 * shortcut: one stateless pass per streamed chunk; a "?" and "!" split across chunks gives "?.", rare and harmless.
 */
function replyFilter(memory) {
  const rules = (memory?.rules || []).map((r) => String(r.text || ''));
  if (!rules.some((r) => NO_EXCLAMATION.test(r))) return (text) => text;
  return (text) => String(text).replace(/\?!+/g, '?').replace(/!+/g, '.');
}

module.exports = { standingPreference, replyFilter };
