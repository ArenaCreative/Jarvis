'use strict';

// Voice-note replies for the Telegram phone link: the reply text is spoken by the local VoiceBox
// (one sentence chunk at a time), the WAV clips are joined into one OGG/Opus voice note by ffmpeg,
// and telegram.js uploads it. Nothing leaves the PC except the finished note, and only to the paired
// owner. ffmpeg gets fixed arguments and file names Jarvis made itself, never reply text.

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MODES = ['auto', 'on', 'off'];
const MAX_CHUNK_CHARS = 400;
const MAX_VOICE_BYTES = 50 * 1024 * 1024; // the Bot API's upload limit
const FFMPEG_TIMEOUT_MS = 5 * 60_000;

/** "auto" = voice reply only when the request was a voice note. */
const normalizeMode = (value) => (MODES.includes(value) ? value : 'auto');
const voiceWanted = (mode, viaVoice) => mode === 'on' || (mode === 'auto' && Boolean(viaVoice));

/** Cuts one over-long sentence at word breaks (a word longer than max is cut hard). */
function cutLong(sentence, max) {
  const out = [];
  let rest = sentence.trim();
  while (rest.length > max) {
    let at = rest.lastIndexOf(' ', max);
    if (at < max / 2) at = max;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out;
}

/**
 * The reply as spoken sentence chunks of at most `max` characters, in order. The same chunker and
 * markdown clean-up the PC voice uses (links, URLs, code dropped, "59°" read as degrees).
 * @param {{ createSentenceChunker: Function }} speech  renderer/speech-utils.mjs
 */
function speechChunks(reply, speech, max = MAX_CHUNK_CHARS) {
  const chunker = speech.createSentenceChunker();
  return [...chunker.push(`${reply}\n`), ...chunker.flush()].flatMap((s) => cutLong(s, max));
}

/** Seconds of audio in a PCM WAV, from its headers (a streamed WAV may carry a bogus data size). */
function wavSeconds(bytes) {
  const buf = Buffer.from(bytes);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return 0;
  let rate = 0;
  let frameBytes = 0;
  for (let at = 12; at + 8 <= buf.length;) {
    const id = buf.toString('ascii', at, at + 4);
    const size = buf.readUInt32LE(at + 4);
    if (id === 'fmt ' && at + 24 <= buf.length) {
      frameBytes = buf.readUInt16LE(at + 10) * (buf.readUInt16LE(at + 22) / 8);
      rate = buf.readUInt32LE(at + 12);
    } else if (id === 'data') {
      const room = buf.length - (at + 8);
      const dataBytes = size === 0 || size > room ? room : size;
      return rate && frameBytes ? dataBytes / frameBytes / rate : 0;
    }
    at += 8 + size + (size % 2);
  }
  return 0;
}

/** The fixed ffmpeg command line: only paths inside the private job folder go in. */
function ffmpegArgs(list, out) {
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list,
    '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-application', 'voip', out];
}

function runFfmpeg(spawnImpl, ffmpeg, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpeg, args, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => child.kill(), FFMPEG_TIMEOUT_MS);
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`ffmpeg could not start: ${err.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(new Error('stopped'));
      else if (code === 0) resolve();
      else reject(new Error(`ffmpeg failed: ${stderr.trim().split(/\r?\n/).pop() || `exit ${code}`}`));
    });
  });
}

/**
 * @param {object} deps
 * @param {(text: string, signal?: AbortSignal) => Promise<Uint8Array>} deps.synthesize  VoiceBox, one WAV per call
 * @param {() => Promise<string>} deps.findFfmpeg
 * @param {() => Promise<{ createSentenceChunker: Function }>} [deps.loadSpeech]
 * @param {Function} [deps.spawnImpl]
 * @param {string} [deps.root]  parent of the per-job temp folders
 */
function createVoiceMaker({
  synthesize, findFfmpeg, spawnImpl = spawn, root = path.join(os.tmpdir(), 'jarvis-voice'),
  loadSpeech = () => import('../renderer/speech-utils.mjs'),
}) {
  /**
   * @returns {Promise<{ bytes: Buffer, duration: number } | null>}  null = nothing worth speaking (code only)
   * Throws when VoiceBox or ffmpeg fail; the job folder is deleted in every case.
   */
  async function make({ text, signal }) {
    const chunks = speechChunks(text, await loadSpeech());
    if (!chunks.length) return null;
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const dir = fs.mkdtempSync(path.join(root, `job-${randomUUID().slice(0, 8)}-`));
    try {
      const names = [];
      let seconds = 0;
      for (const [i, chunk] of chunks.entries()) {
        if (signal?.aborted) throw new Error('stopped');
        const wav = await synthesize(chunk, signal);
        const name = `chunk${String(i).padStart(4, '0')}.wav`;
        fs.writeFileSync(path.join(dir, name), wav, { mode: 0o600 });
        names.push(name);
        seconds += wavSeconds(wav);
      }
      // Relative names: the concat demuxer resolves them against the list file's folder.
      const list = path.join(dir, 'list.txt');
      fs.writeFileSync(list, names.map((n) => `file '${n}'`).join('\n'), { mode: 0o600 });
      const out = path.join(dir, 'voice.ogg');
      await runFfmpeg(spawnImpl, await findFfmpeg(), ffmpegArgs(list, out), signal);
      const bytes = fs.readFileSync(out);
      if (bytes.length > MAX_VOICE_BYTES) throw new Error('The voice note would be over Telegram\'s 50 MB limit.');
      return { bytes, duration: Math.max(1, Math.round(seconds)) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { make };
}

module.exports = { createVoiceMaker, speechChunks, wavSeconds, ffmpegArgs, normalizeMode, voiceWanted, MODES, MAX_CHUNK_CHARS, MAX_VOICE_BYTES };
