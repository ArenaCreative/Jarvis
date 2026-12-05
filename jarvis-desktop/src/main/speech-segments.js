'use strict';

// Pure helpers for transcribing a long recording in speech-sized clips instead of 5-minute parts:
// ffmpeg's silencedetect output → speech intervals → padded, merged, capped clips cut from one WAV,
// and a filter for what Whisper invents on silence. No I/O here; media.js runs ffmpeg.

const SILENCE_DB = '-40dB';
const SILENCE_MIN_S = 0.8;
const PAD_S = 0.3;
const MERGE_GAP_S = 1.5; // raise (with MAX_CLIP_S) if clips make a 30-minute call much slower than 5-minute parts
const MAX_CLIP_S = 30;
const MIN_SPEECH_S = 0.2; // a shorter blip is a click, not speech
const SHORT_CLIP_S = 1.5; // "Thank you." / "you" alone on a clip this short is filler
const SAMPLE_RATE = 16000;

const r3 = (x) => Math.round(x * 1000) / 1000;
const clock = (h, m, s) => Number(h) * 3600 + Number(m) * 60 + Number(s);

/** The fixed ffmpeg command: one pass converts to 16 kHz mono WAV and logs the silences. Paths are Jarvis-made. */
function silenceArgs(input, output) {
  return ['-nostdin', '-hide_banner', '-i', input, '-vn', '-ac', '1', '-ar', String(SAMPLE_RATE),
    '-af', `silencedetect=noise=${SILENCE_DB}:d=${SILENCE_MIN_S}`, output];
}

/** Seconds from ffmpeg's "Duration:" line, else its last "time=" progress; 0 when neither is readable. */
function parseDuration(stderr) {
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderr);
  if (d) return clock(d[1], d[2], d[3]);
  const times = [...String(stderr).matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g)];
  return times.length ? clock(...times.at(-1).slice(1)) : 0;
}

/** silencedetect's silence_start / silence_end lines → the stretches between them (speech). */
function parseSilence(stderr, duration = parseDuration(stderr)) {
  const silences = [];
  for (const m of String(stderr).matchAll(/silence_(start|end):\s*(-?\d+(?:\.\d+)?)/g)) {
    const t = Math.max(0, Number(m[2]));
    if (m[1] === 'start') silences.push({ start: t, end: duration || t });
    else if (silences.length) silences.at(-1).end = t;
  }
  const speech = [];
  let cursor = 0;
  for (const s of silences) {
    if (s.start > cursor) speech.push({ start: r3(cursor), end: r3(s.start) });
    cursor = Math.max(cursor, s.end);
  }
  if (duration > cursor) speech.push({ start: r3(cursor), end: r3(duration) });
  return speech;
}

/**
 * Pads each interval, merges those closer than `gap` while the result stays within `max`, and splits
 * anything longer. shortcut: a long unbroken stretch is cut at `max`, not at its quietest point; the
 * silence log has no energy envelope, upgrade if cuts land mid-word often.
 */
function mergeIntervals(intervals, { duration = Infinity, pad = PAD_S, gap = MERGE_GAP_S, max = MAX_CLIP_S, min = MIN_SPEECH_S } = {}) {
  const padded = intervals
    .filter((i) => i.end - i.start >= min)
    .map((i) => ({ start: Math.max(0, i.start - pad), end: Math.min(duration, i.end + pad) }))
    .sort((a, b) => a.start - b.start);
  const merged = [];
  for (const iv of padded) {
    const last = merged.at(-1);
    if (last && iv.start - last.end < gap && iv.end - last.start <= max) last.end = Math.max(last.end, iv.end);
    else merged.push({ start: last ? Math.max(iv.start, last.end) : iv.start, end: iv.end });
  }
  return merged.flatMap((iv) => {
    const parts = [];
    for (let s = iv.start; s < iv.end - 1e-9; s += max) parts.push({ start: r3(s), end: r3(Math.min(iv.end, s + max)) });
    return parts;
  });
}

/** Cuts [start, end) seconds out of a 16-bit PCM WAV and gives it a fresh 44-byte header. */
function wavSlice(wav, start, end) {
  let at = 12;
  let fmt = null;
  while (at + 8 <= wav.length) {
    const id = wav.toString('latin1', at, at + 4);
    const size = wav.readUInt32LE(at + 4);
    if (id === 'fmt ') fmt = { channels: wav.readUInt16LE(at + 10), rate: wav.readUInt32LE(at + 12), bits: wav.readUInt16LE(at + 22) };
    if (id === 'data') {
      if (!fmt) break;
      const frame = fmt.channels * (fmt.bits / 8);
      const total = Math.min(size, wav.length - at - 8);
      const from = Math.min(total, Math.floor(start * fmt.rate) * frame);
      const to = Math.min(total, Math.floor(end * fmt.rate) * frame);
      const pcm = wav.subarray(at + 8 + from, at + 8 + Math.max(from, to));
      const head = Buffer.alloc(44);
      head.write('RIFF', 0); head.writeUInt32LE(36 + pcm.length, 4); head.write('WAVEfmt ', 8);
      head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(fmt.channels, 22);
      head.writeUInt32LE(fmt.rate, 24); head.writeUInt32LE(fmt.rate * frame, 28); head.writeUInt16LE(frame, 32); head.writeUInt16LE(fmt.bits, 34);
      head.write('data', 36); head.writeUInt32LE(pcm.length, 40);
      return Buffer.concat([head, pcm]);
    }
    at += 8 + size + (size % 2);
  }
  throw new Error('That audio is not a PCM WAV.');
}

// ---------- what Whisper invents on silence ----------

const LATIN = /[A-Za-zÀ-ɏ]/g;
const LETTER = /\p{L}/gu;
const KEEP = /[^\p{L}\p{N}\p{P}\p{S}\p{Zs}\n]/gu; // controls, unassigned and the like
const norm = (word) => word.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/** A word said 4+ times in a row (a Whisper loop) is kept once; shorter repeats are real speech. */
function collapseRuns(words) {
  const out = [];
  for (let i = 0; i < words.length;) {
    let j = i;
    while (j < words.length && norm(words[j]) === norm(words[i])) j += 1;
    out.push(...(j - i >= 4 ? [words[i]] : words.slice(i, j)));
    i = j;
  }
  return out;
}

/**
 * Cleans one clip's text; '' means drop it (the caller counts those). Drops text that is mostly not
 * Latin letters, one token repeated, and bare "Thank you." / "you" on a clip under 1.5 s; collapses a
 * repeated sentence or a run of the same word to one; strips odd characters.
 */
function cleanSegment(text, seconds = Infinity) {
  let t = String(text || '').replace(KEEP, '').replace(/[ \t]+/g, ' ').trim();
  if (!t) return '';
  const letters = t.match(LETTER)?.length || 0;
  if (!letters || (t.match(LATIN)?.length || 0) / letters < 0.5) return '';
  const words = t.split(/\s+/);
  if (words.length >= 3 && new Set(words.map(norm)).size === 1) return '';
  // runs of one word ("and and and and") → once
  t = collapseRuns(words).join(' ');
  // a repeated sentence → once
  const sentences = t.match(/[^.!?]+[.!?]*\s*/g)?.map((s) => s.trim()).filter(Boolean) || [t];
  t = sentences.filter((s, i) => !(i > 0 && norm(s) === norm(sentences[i - 1]))).join(' ');
  if (seconds < SHORT_CLIP_S && /^(thank you|thanks|you)[.!]?$/i.test(t)) return '';
  return t;
}

module.exports = { silenceArgs, parseDuration, parseSilence, mergeIntervals, wavSlice, cleanSegment, SAMPLE_RATE, MAX_CLIP_S, MERGE_GAP_S };
