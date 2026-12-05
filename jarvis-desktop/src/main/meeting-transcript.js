'use strict';

// The two recorded tracks as ONE conversation: timestamped Me: / Others: lines in time order, the
// echo of the speakers on the mic track removed, and Jarvis's own recording phrases dropped. Pure.
// Whisper cannot tell other speakers apart, so the other side is always "Others".

const ECHO_WINDOW_S = 2;
const ECHO_WORD_MATCH = 0.8;
const MAX_LINE_CHARS = 600; // a long monologue becomes several lines

const SECTION_LABELS = { me: 'What I said', others: 'What others said' };

// Jarvis's own lines that may have slipped into the recording ("It's recording. Say stop notes ...").
const JARVIS_PHRASES = [/recording[.,]?\s+say\s+"?stop notes/i, /meeting mode off/i, /processing your notes/i];

const pad = (n) => String(n).padStart(2, '0');

/** 75 → "01:15"; an hour or more → "1:02:05". */
function formatClock(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  return h ? `${h}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}` : `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

const words = (text) => String(text).toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);

/**
 * Drops the "Me" clips that are the speakers' sound picked up by the mic (no headphones): a clip
 * starting within 2 s of an Others clip, with at least 80% of its words in the Others text there.
 */
function dedupeEcho(me, others, { windowS = ECHO_WINDOW_S, match = ECHO_WORD_MATCH } = {}) {
  return me.filter((clip) => {
    const mine = words(clip.text);
    if (!mine.length) return true;
    const near = new Set(others.filter((o) => Math.abs(o.start - clip.start) <= windowS).flatMap((o) => words(o.text)));
    return !near.size || mine.filter((w) => near.has(w)).length / mine.length < match;
  });
}

/** Removes clips that are Jarvis speaking his recording lines. */
function dropJarvisLines(clips) {
  return clips.filter((c) => !JARVIS_PHRASES.some((p) => p.test(String(c.text))));
}

/** Both tracks → [{ start, who, text }] in time order, neighbours from the same side joined. */
function transcriptLines({ me = [], others = [] }) {
  const clips = [...me.map((s) => ({ ...s, who: 'Me' })), ...others.map((s) => ({ ...s, who: 'Others' }))]
    .filter((s) => String(s.text).trim())
    .sort((a, b) => a.start - b.start);
  const lines = [];
  for (const clip of clips) {
    const text = String(clip.text).trim();
    const last = lines.at(-1);
    if (last && last.who === clip.who && last.text.length + text.length < MAX_LINE_CHARS) last.text += ` ${text}`;
    else lines.push({ start: clip.start, who: clip.who, text });
  }
  return lines;
}

const formatLines = (lines) => lines.map((l) => `[${formatClock(l.start)}] ${l.who}: ${l.text}`).join('\n');

/**
 * Timed segments on either side → interleaved lines. Plain text on both sides (no timestamps) stays
 * two sections.
 */
function mergeTranscripts({ me = '', others = '' }) {
  if (Array.isArray(me) || Array.isArray(others)) return formatLines(transcriptLines({ me: Array.isArray(me) ? me : [], others: Array.isArray(others) ? others : [] }));
  return [['me', me], ['others', others]]
    .map(([track, text]) => [SECTION_LABELS[track], String(text).trim()])
    .filter(([, text]) => text)
    .map(([label, text]) => `### ${label}\n\n${text}`)
    .join('\n\n');
}

module.exports = { mergeTranscripts, transcriptLines, formatLines, formatClock, dedupeEcho, dropJarvisLines };
