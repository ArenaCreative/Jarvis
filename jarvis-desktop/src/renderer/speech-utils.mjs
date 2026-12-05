// Pure speech helpers (no DOM, no Electron) so they can be unit-tested in Node.

// Whisper often hears the name slightly wrong; accept the close misses.
const WAKE_NAME = '(?:jarvis|jarvas|jervis|javis|jarviss|jar vis|travis|java)';
const WAKE_RE = new RegExp(`^\\W*(?:(?:hey|hi|ok|okay|yo)\\W+)?${WAKE_NAME}\\b\\W*(.*)$`, 'is');
const NOISE_TRANSCRIPT = /^\W*(?:\[.*\]|\(.*\)|thank you\.?|thanks for watching\.?|you)?\W*$/i;

// ---------- dictation and brain dump (capture mode) ----------

const DUMP = 'brain\\s*-?\\s*dump';
// "brain dump", "let's do a brain dump", "start dictation", "take dictation", "dictate: …"
const CAPTURE_START = new RegExp(
  `^\\W*(?:(?:let'?s|i want to|i'd like to|can we|can you|please)\\s+)?(?:(?:do|start|begin|take|open)\\s+)?(?:a\\s+|some\\s+)?(${DUMP}|dictation|dictating|dictate)\\b[\\s,.:;!-]*(.*)$`,
  'is',
);
// Said at the end of a phrase: "…got that?", "end dictation", "that's the end of the brain dump."
const CAPTURE_END = new RegExp(
  `(?:^|[\\s,.;!?-])(?:(?:did you |you )?got (?:all )?that|end (?:of )?(?:the |my )?(?:dictation|${DUMP})|`
  + `(?:stop|finish) (?:the |my )?(?:dictation|dictating|${DUMP})|done dictating|that(?:'?s| is) the end(?: of (?:the |my )?(?:dictation|${DUMP}))?)`
  + '(?:[\\s,]+(?:please|now|thanks|thank you))?(?:[\\s,]+(?:hey\\s+)?jarvis)?\\W*$',
  'i',
);
// Filler left in front of the closing words ("okay, end dictation") is not part of the text.
const TRAILING_FILLER = /[\s,;:-]*\b(?:ok(?:ay)?|alright|all right|so|and|um|uh)\W*$/i;
const CAPTURE_CANCEL = new RegExp(`(?:^|\\W)(?:cancel|scrap|discard|delete) (?:the |that |my )?(?:dictation|${DUMP})\\W*$`, 'i');

/**
 * A request to start capturing: "brain dump" or "dictation", plus anything said after it in
 * the same phrase ("brain dump: first, the car needs…").
 * @returns {{ mode: 'braindump' | 'dictation', rest: string } | null}
 */
export function detectCaptureStart(text) {
  const match = CAPTURE_START.exec(String(text ?? ''));
  if (!match) return null;
  return { mode: /brain/i.test(match[1]) ? 'braindump' : 'dictation', rest: match[2].trim() };
}

/**
 * One captured phrase: its text without a closing "got that?" / "end dictation", and whether
 * it ended (or cancelled) the capture.
 * @returns {{ text: string, ended: boolean, cancelled: boolean }}
 */
export function splitCaptureEnd(text) {
  const raw = String(text ?? '').trim();
  const cancel = CAPTURE_CANCEL.exec(raw);
  if (cancel) return { text: raw.slice(0, cancel.index).trim(), ended: true, cancelled: true };
  const end = CAPTURE_END.exec(raw);
  if (!end) return { text: raw, ended: false, cancelled: false };
  return { text: raw.slice(0, end.index).replace(TRAILING_FILLER, '').replace(/[\s,;:-]+$/, '').trim(), ended: true, cancelled: false };
}

// The name at the END of a phrase: "Run an inbox summary, Jarvis." Only the close spellings
// count here (not "Travis"/"Java", which are real words that end ordinary sentences).
const TRAILING_WAKE_RE = /^(.*?)[\s,]+(?:hey\s+)?(?:jarvis|jarvas|jervis|javis|jarviss)\b[\s,]*(?:please|thanks|thank you)?\W*$/is;

/**
 * The wake word opens the phrase ("Jarvis, what's on my calendar?", "Hey Jarvis") or closes it
 * ("Run an inbox summary, Jarvis").
 * @returns {{ wake: boolean, command: string }}
 */
export function parseWake(transcript) {
  const text = String(transcript ?? '').trim();
  const match = WAKE_RE.exec(text);
  if (match) return { wake: true, command: match[1].trim().replace(/^[,.!?\s]+/, '') };
  const trailing = TRAILING_WAKE_RE.exec(text);
  if (trailing && /\w/.test(trailing[1])) return { wake: true, command: trailing[1].trim().replace(/[,;:\s]+$/, '') };
  return { wake: false, command: '' };
}

/**
 * "Jarvis" said on its own just after a phrase he ignored: that phrase was the command
 * ("Run an inbox summary." … "Jarvis?"). Only if his name started within `windowMs` of the
 * end of that phrase.
 * @param {{ text: string, endedAt: number } | null} lastHeard
 * @returns {string} the command, or '' when there is none
 */
export function preRollCommand(lastHeard, wakeStartedAt, windowMs) {
  if (!lastHeard?.text) return '';
  const gap = wakeStartedAt - lastHeard.endedAt;
  return gap >= -500 && gap <= windowMs ? lastHeard.text : '';
}

// Phrases that cut Jarvis off while he is talking or working.
const STOP_PHRASES = ['stop', 'wait', 'hold on', 'cancel', 'never mind', 'nevermind', 'be quiet', 'quiet', 'shut up', 'pause', 'enough'];
const WAKE_ANYWHERE = new RegExp(`\\b${WAKE_NAME}\\b[\\s,.!?]*(.*)$`, 'is');

function normalizeWords(text) {
  return ` ${String(text ?? '').toLowerCase().replace(/[^a-z0-9'\s]+/g, ' ').replace(/\s+/g, ' ').trim()} `;
}

const hasPhrase = (normalized, phrase) => normalized.includes(` ${phrase} `);

/**
 * Decides whether something heard while Jarvis is talking or working is the
 * user cutting in. `spokenText` is what Jarvis is currently saying: the mic
 * picks that up too, so a stop word or his name that also appears in his own
 * words is treated as echo, not an interruption.
 * @returns {{ interrupt: boolean, command: string }} command = new request after "Jarvis, ..." ('' to just stop)
 */
export function detectInterruption(transcript, spokenText = '') {
  const heard = normalizeWords(transcript);
  const spoken = normalizeWords(spokenText);
  const wake = WAKE_ANYWHERE.exec(String(transcript ?? ''));
  const wakeName = wake ? normalizeWords(wake[0].split(/[\s,.!?]/)[0]).trim() : '';

  if (wake && !hasPhrase(spoken, wakeName)) {
    const command = wake[1].trim();
    const justStop = STOP_PHRASES.some((p) => normalizeWords(command).trim() === p);
    return { interrupt: true, command: justStop ? '' : command };
  }
  const stopped = STOP_PHRASES.some((p) => hasPhrase(heard, p) && !hasPhrase(spoken, p));
  return { interrupt: stopped, command: '' };
}

// "Stop listening": the whole phrase (after the name, "please", "for now" are dropped) must be one
// of these, so "stop the music" or "never stop learning" are not it.
const STOP_LISTENING = new Set([
  'stop', 'stop it', 'stop listening', 'that s all', "that's all", 'thats all', "that'll be all", 'that will be all',
  'go to sleep', 'sleep', 'be quiet', 'quiet', 'shut up', 'dismissed', 'stand by', 'standby', 'you can stop listening',
]);
// Said with no "Jarvis" and no open window, only these unmistakable ones count.
// ---------- which mailbox ----------
// Personal mail is Gmail; work mail is Outlook (Microsoft 365). "Email" on its own names neither.

const MAIL_WORD = /\b(inbox|e-?mails?|mail)\b/i;
const WORK_MAIL = /\b(outlook|work|office|business|company|corporate|job|microsoft|365)\b/i;
const PERSONAL_MAIL = /\b(g-?mail|personal|private|home)\b/i;
const INBOX_CHECK = /^(?:(?:hey|ok(?:ay)?|so|please|can you|could you|would you)[,\s]+)*(?:check|brief(?: me on)?|summari[sz]e|scan|go through|review|run|give me|what'?s (?:new )?in|anything (?:new |important )?in)\b/i;

/** 'gmail' | 'outlook' | 'any' for a request about mail (both or neither named = 'any'); null if it is not about mail. */
export function mailAccount(text) {
  const t = String(text ?? '');
  if (!MAIL_WORD.test(t) && !/\b(outlook|g-?mail)\b/i.test(t)) return null;
  const work = WORK_MAIL.test(t);
  const personal = PERSONAL_MAIL.test(t);
  if (work === personal) return 'any';
  return work ? 'outlook' : 'gmail';
}

/** A plain "check my personal email / Gmail" that can run the Gmail brief without the model. */
export function isPersonalInboxCheck(text) {
  const t = String(text ?? '').trim();
  return mailAccount(t) === 'gmail' && INBOX_CHECK.test(t) && !/\b(from|about|read|reply|sent|send)\b/i.test(t);
}

const STOP_LISTENING_EXPLICIT = new Set(['stop listening', 'you can stop listening', 'go to sleep', 'stand by', 'standby']);

/**
 * A request for Jarvis to stop taking commands until his name is said again.
 * explicitOnly: only phrases that cannot be meant for someone else ("stop listening").
 */
export function detectStopListening(text, { explicitOnly = false } = {}) {
  const words = normalizeWords(text).trim()
    .replace(/^(?:(?:hey|ok|okay)\s+)?(?:jarvis|jarvas|jervis|javis|java)\s+/, '')
    .replace(/\s+(?:jarvis|jarvas|jervis|javis)$/, '')
    .replace(/^(?:ok|okay|alright|all right|please)\s+/, '')
    .replace(/\s+(?:please|now|for now|thanks|thank you)$/, '')
    .trim();
  return (explicitOnly ? STOP_LISTENING_EXPLICIT : STOP_LISTENING).has(words);
}

// A yes must be ONLY agreement words ("yes", "sure, go ahead", "yes please"): anything
// else in the phrase ("ok, make it 4pm instead") is a change, not an approval.
const YES_ONLY_RE = /^(?:(?:yes|yeah|yep|yup|sure|confirm|confirmed|correct|ok|okay|do it|go ahead|add it|sounds good|please do|please|that's right|perfect|thanks|thank you|jarvis)\s*)+$/;
// A refusal word anywhere wins: "perfect, cancel that" and "ok never mind" are a no.
const NO_PHRASES = ['no', 'nope', 'nah', 'cancel', "don't", 'do not', 'never mind', 'nevermind', 'wrong', 'not that', 'stop'];

/** An answer to "Shall I add this?": 'yes', 'no', or null when it is something else (e.g. a change). */
export function parseYesNo(text) {
  const words = normalizeWords(text);
  if (NO_PHRASES.some((p) => hasPhrase(words, p))) return 'no';
  if (YES_ONLY_RE.test(words.trim())) return 'yes';
  return null;
}

const ECHO_MIN_WORDS = 2;
const ECHO_SHARE = 0.9;

/** True when a transcript is (mostly) Jarvis's own recent words picked up by the mic. */
// Word order counts: a word is echo only when it is part of a run of ECHO_RUN words said in
// that order by Jarvis. Checking single words made a follow-up like "what about the second one"
// look like echo after a long reply (every common word was in it), so it was dropped silently.
// With headphones there is no echo at all, so a false hit only ever loses a real command.
const ECHO_RUN = 3;

export function isEcho(transcript, spokenText) {
  const words = normalizeWords(transcript).trim().split(' ').filter(Boolean);
  if (words.length < ECHO_MIN_WORDS || !spokenText) return false;
  const spoken = normalizeWords(spokenText);
  const run = Math.min(ECHO_RUN, words.length);
  const covered = new Array(words.length).fill(false);
  for (let i = 0; i + run <= words.length; i += 1) {
    if (spoken.includes(` ${words.slice(i, i + run).join(' ')} `)) covered.fill(true, i, i + run);
  }
  return covered.filter(Boolean).length / words.length >= ECHO_SHARE;
}

/**
 * Phrases that ended while another was being transcribed. Pieces heard while Jarvis talked or
 * worked (bargeIn) only matter while he still does (live); after that they are stale and dropped,
 * so they never delay or push out a command said after his reply.
 */
export function splitQueued(queued, live) {
  return {
    bargeIn: live ? queued.filter((q) => q.bargeIn) : [],
    speech: queued.filter((q) => !q.bargeIn),
  };
}

/** Adds a phrase to the wait queue, keeping at most `max` of each kind (barge-in pieces never evict speech). */
export function enqueuePhrase(queued, item, max) {
  const next = [...queued, item];
  const same = next.filter((q) => q.bargeIn === item.bargeIn);
  if (same.length <= max) return next;
  const drop = same[0];
  return next.filter((q) => q !== drop);
}

/** Whisper emits filler like "[BLANK_AUDIO]" or "Thank you." on near-silence. */
export function isNoise(transcript) {
  return NOISE_TRANSCRIPT.test(String(transcript ?? '').trim());
}

/**
 * Turns a markdown reply into something worth saying aloud: drops code,
 * links and formatting, and stops at a sentence boundary near maxChars.
 */
export function speakableText(markdown, maxChars = 600) {
  const plain = String(markdown ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/^\s*\d+\.\s+/gm, '')
    .replace(/[*_~>|#]+/g, '')
    // Temperatures: Fahrenheit is the app's unit, so "59°F" and "59°" are read as just "59 degrees".
    .replace(/(\d)\s*°\s*C(?![a-z])/gi, '$1 degrees Celsius')
    .replace(/(\d)\s*°(?:\s*F(?![a-z]))?/gi, '$1 degrees')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= maxChars) return plain;
  const cut = plain.slice(0, maxChars);
  const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  return lastStop > maxChars * 0.4 ? cut.slice(0, lastStop + 1) : `${cut.replace(/\s+\S*$/, '')}…`;
}

// Words that end in a period without ending the sentence.
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'mr', 'mrs', 'ms', 'dr', 'vs', 'a.m', 'p.m', 'st', 'jr', 'sr', 'no', 'approx', 'inc', 'co']);
// A sentence end: punctuation (plus closing quotes/brackets) followed by whitespace, or a line break.
const BOUNDARY = /[.!?]+["')\]]*(?=\s)|\n/g;
const MIN_SENTENCE_CHARS = 12;

function endsWithAbbreviation(text) {
  const word = (text.match(/(\S+)\.$/)?.[1] ?? '').toLowerCase().replace(/^[("'[]+/, '');
  return ABBREVIATIONS.has(word) || /^[a-z]$/i.test(word); // "J. Smith"
}

// "1." alone at a line start is a list number, not the end of a sentence.
const LIST_NUMBER_ONLY = /^\s*\d{1,2}\.$/;

/**
 * Splits a reply that is still streaming into speakable sentences, so speech
 * can start before the reply is finished. Code blocks are skipped, markdown is
 * stripped, very short fragments ("Yes.") are joined to the next sentence.
 * Everything is read in full, lists included, so a thought is never cut off.
 */
export function createSentenceChunker({ firstClauseChars = Infinity } = {}) {
  let buffer = '';
  let pending = ''; // a fragment too short to say on its own
  let spoken = 0;

  /** Where the opening clause ends (after a comma, semicolon or colon), if it is long enough. */
  function firstClauseEnd(text, sentenceEnd) {
    const clause = /[,;:](?=\s)/g;
    let match;
    while ((match = clause.exec(text)) !== null) {
      const end = match.index + 1;
      if (sentenceEnd !== -1 && end >= sentenceEnd) return -1;
      if (text.slice(0, end).trim().length >= firstClauseChars) return end;
    }
    return -1;
  }

  function stripCode(text) {
    // Drop finished code blocks; hold back an unfinished one until it closes.
    const withoutBlocks = text.replace(/```[\s\S]*?```/g, '\n');
    const open = withoutBlocks.indexOf('```');
    return open === -1 ? { ready: withoutBlocks, held: '' } : { ready: withoutBlocks.slice(0, open), held: withoutBlocks.slice(open) };
  }

  function emit(raw, out) {
    const clean = speakableText(raw, Infinity);
    if (!clean) return;
    const sentence = pending ? `${pending} ${clean}` : clean;
    if (sentence.length < MIN_SENTENCE_CHARS) {
      pending = sentence;
      return;
    }
    pending = '';
    spoken += sentence.length;
    out.push(sentence);
  }

  /** @returns {string[]} sentences completed by this chunk of text */
  function push(text) {
    const out = [];
    const { ready, held } = stripCode(buffer + text);
    let start = 0;
    BOUNDARY.lastIndex = 0;
    let match;
    // Before anything has been said, an opening clause may go out on its own
    // so speech starts while the rest of the sentence is still being written.
    if (spoken === 0 && !pending && Number.isFinite(firstClauseChars)) {
      const sentence = BOUNDARY.exec(ready);
      BOUNDARY.lastIndex = 0;
      const clauseEnd = firstClauseEnd(ready, sentence ? sentence.index : -1);
      if (clauseEnd !== -1) {
        emit(ready.slice(0, clauseEnd), out);
        start = clauseEnd;
        BOUNDARY.lastIndex = clauseEnd;
      }
    }
    while ((match = BOUNDARY.exec(ready)) !== null) {
      const end = match.index + match[0].length;
      const candidate = ready.slice(start, end);
      if (match[0] !== '\n' && (endsWithAbbreviation(candidate.trimEnd()) || LIST_NUMBER_ONLY.test(candidate))) continue;
      emit(candidate, out);
      start = end;
    }
    buffer = ready.slice(start) + held;
    return out;
  }

  /** Releases whatever is left once the reply has finished. */
  function flush() {
    const out = [];
    const { ready } = stripCode(buffer);
    buffer = '';
    emit(ready, out);
    if (pending) out.push(pending);
    pending = '';
    return out;
  }

  return { push, flush };
}

/** 16-bit PCM mono WAV from float samples in [-1, 1]. */
export function encodeWav(samples, sampleRate) {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset, s) => [...s].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
  ascii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  ascii(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return bytes;
}

export function rms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i];
  return Math.sqrt(sum / Math.max(1, frame.length));
}

/**
 * Energy-based utterance detector. Feed it fixed-size frames; it returns a
 * finished utterance (Float32Array) after speech followed by enough silence.
 * The noise floor adapts so a fan or hum doesn't count as speech.
 */
export function createSegmenter({
  sampleRate,
  startRatio = 3, // speech = this many times louder than the noise floor
  minLevel = 0.01, // ignore anything quieter than this outright
  silenceMs = 1200, // pause that ends an utterance (0.8 s cut people off mid-sentence)
  minSpeechMs = 300, // shorter blips are dropped
  maxMs = 30_000, // hard cap per utterance (long dictated commands run past 15 s)
  preRollMs = 300, // audio kept from just before speech started
  // Once talking, a frame must reach this share of the utterance's peak to
  // count as speech. The noise floor is frozen while talking, so without this
  // a room that gets louder (fan, TV, mic auto-gain) never reads as a pause.
  peakRatio = 0.15,
  // The peak is the loudest speech in this recent window, not in the whole utterance, so a loud
  // "Jarvis!" does not make the rest of a long command count as silence. Must be > silenceMs,
  // so a louder room still ends the utterance before the peak falls to the noise level.
  peakWindowMs = 2000,
} = {}) {
  let floor = 0.005;
  let peak = 0;
  let recentLoud = []; // { at: totalMs, level } of loud frames inside the peak window
  let speaking = false;
  let chunks = [];
  let preRoll = [];
  let speechMs = 0;
  let silentMs = 0;
  let totalMs = 0;

  const durationMs = (frame) => (frame.length / sampleRate) * 1000;

  function clear() {
    speaking = false;
    peak = 0;
    recentLoud = [];
    chunks = [];
    preRoll = [];
    speechMs = 0;
    silentMs = 0;
    totalMs = 0;
  }

  function finish() {
    const keep = speechMs >= minSpeechMs;
    const out = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.length;
    }
    clear();
    return keep ? out : null;
  }

  /** @returns {{ level: number, speaking: boolean, utterance: Float32Array | null }} */
  function push(frame) {
    const level = rms(frame);
    const ms = durationMs(frame);
    const threshold = Math.max(minLevel, floor * startRatio, speaking ? peak * peakRatio : 0);
    const loud = level > threshold;
    if (loud) {
      recentLoud = [...recentLoud.filter((p) => p.at > totalMs - peakWindowMs), { at: totalMs, level }];
      peak = Math.max(...recentLoud.map((p) => p.level));
    } else if (recentLoud.length && recentLoud[0].at <= totalMs - peakWindowMs) {
      recentLoud = recentLoud.filter((p) => p.at > totalMs - peakWindowMs);
      peak = recentLoud.length ? Math.max(...recentLoud.map((p) => p.level)) : peak; // keep it through a pause
    }

    if (!speaking) {
      // Track the room's background level only while nobody is talking, and never from the
      // frame that starts speech: one loud first syllable used to lift the (then frozen) floor
      // ~13x, so normal speech after a loud "Jarvis" read as silence and cut the command off.
      if (!loud) floor = floor * 0.95 + level * 0.05;
      preRoll = [...preRoll, frame];
      while (preRoll.reduce((n, f) => n + durationMs(f), 0) > preRollMs) preRoll = preRoll.slice(1);
      if (!loud) return { level, speaking: false, utterance: null };
      speaking = true;
      chunks = [...preRoll];
      preRoll = [];
    } else {
      chunks.push(frame);
    }

    totalMs += ms;
    if (loud) {
      speechMs += ms;
      silentMs = 0;
    } else {
      silentMs += ms;
    }
    if (silentMs >= silenceMs || totalMs >= maxMs) return { level, speaking: false, utterance: finish() };
    return { level, speaking: true, utterance: null };
  }

  /** Drops anything in progress (e.g. while Jarvis is talking). */
  return { push, reset: clear };
}
