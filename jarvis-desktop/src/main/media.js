'use strict';

// Speech to text for audio and video the user attached or keeps in Dropbox, all on this PC:
// ffmpeg turns the file into 16 kHz mono WAV parts of five minutes, VoiceBox's local Whisper
// transcribes each part (voicebox.js transcribeFile), and the parts are joined. ffmpeg gets fixed
// arguments plus paths Jarvis made itself (a private temp folder and a validated extension);
// nothing the user or the model typed ever reaches a command line.

const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readSettings } = require('./settings');
const { silenceArgs, parseDuration, parseSilence, mergeIntervals, wavSlice, cleanSegment } = require('./speech-segments');

const MEDIA_EXTS = new Set(['mp3', 'm4a', 'wav', 'mp4', 'mov', 'mkv', 'webm', 'ogg', 'oga']); // ogg/oga: Telegram voice notes
const MAX_MEDIA_BYTES = 300 * 1024 * 1024;
const PART_SECONDS = 300;
const FFMPEG_TIMEOUT_MS = 10 * 60_000;
const INSTALL_HINT = 'ffmpeg is not installed, so Jarvis cannot read audio or video. Install it with `winget install Gyan.FFmpeg` '
  + '(then restart Jarvis), or put the full path to ffmpeg.exe in settings.json as "ffmpegPath".';

const MAC_INSTALL_HINT = 'ffmpeg is not installed, so Jarvis cannot read audio or video. Install it with `brew install ffmpeg` (then restart Jarvis), '
  + 'or put the full path to ffmpeg in settings.json as "ffmpegPath".';
const isWin = () => process.platform === 'win32';
const installHint = () => (isWin() ? INSTALL_HINT : MAC_INSTALL_HINT);
const isFfmpeg = (file) => typeof file === 'string' && (isWin() ? path.basename(file).toLowerCase() === 'ffmpeg.exe' : path.basename(file) === 'ffmpeg');

/** The first ffmpeg.exe found by `where`, or ''. */
function whereFfmpeg(spawnImpl = spawn) {
  if (!isWin()) return require('./platform').whichCommand('ffmpeg');
  return new Promise((resolve) => {
    const child = spawnImpl('where.exe', ['ffmpeg'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.split(/\r?\n/).find((line) => isFfmpeg(line.trim()))?.trim() || ''));
  });
}

/** WinGet's own folders: the Links shortcut, then the newest Gyan.FFmpeg package. */
function wingetCandidates({ env = process.env, readdir = fs.readdirSync } = {}) {
  const base = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'WinGet');
  const list = (dir, prefix) => { try { return readdir(dir).filter((n) => n.startsWith(prefix)).sort().reverse(); } catch { return []; } };
  const found = [path.join(base, 'Links', 'ffmpeg.exe')];
  for (const pkg of list(path.join(base, 'Packages'), 'Gyan.FFmpeg')) {
    for (const build of list(path.join(base, 'Packages', pkg), 'ffmpeg-')) found.push(path.join(base, 'Packages', pkg, build, 'bin', 'ffmpeg.exe'));
  }
  return found;
}

/** settings.json ffmpegPath (user-written), then the PATH, then WinGet's folders. Throws the install hint. */
async function findFfmpeg({ configured = readSettings().ffmpegPath, which = whereFfmpeg, exists = fs.existsSync, env, readdir } = {}) {
  if (configured) {
    if (isFfmpeg(configured) && exists(configured)) return configured;
    throw new Error(`settings.json ffmpegPath ("${String(configured).slice(0, 120)}") is not an existing ${isWin() ? 'ffmpeg.exe' : 'ffmpeg'}.`);
  }
  const onPath = await which();
  if (onPath && exists(onPath)) return onPath;
  const winget = isWin() ? wingetCandidates({ env, readdir }).find((file) => exists(file)) : require('./platform').unixCandidates('ffmpeg').find((file) => exists(file));
  if (winget) return winget;
  throw new Error(installHint());
}

/** The fixed ffmpeg command line: only paths made by Jarvis go in. */
function ffmpegArgs(input, dir) {
  return ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', input, '-vn', '-ac', '1', '-ar', '16000',
    '-f', 'segment', '-segment_time', String(PART_SECONDS), path.join(dir, 'part%03d.wav')];
}

/** Runs ffmpeg with fixed arguments; resolves with its stderr (silencedetect logs there). */
function runFfmpeg(spawnImpl, ffmpeg, args, signal) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(ffmpeg, args, { windowsHide: true });
    let stderr = '';
    const timer = setTimeout(() => child.kill(), FFMPEG_TIMEOUT_MS);
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); reject(new Error(`ffmpeg could not start: ${err.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) reject(new Error('stopped'));
      else if (code === 0) resolve(stderr);
      else reject(new Error(`ffmpeg could not read that file: ${stderr.trim().split(/\r?\n/).pop() || `exit ${code}`}`));
    });
  });
}

/** A private temp folder holding the input bytes. cleanup() deletes everything. */
function makeJob(bytes, ext, root) {
  if (!MEDIA_EXTS.has(ext)) throw new Error(`.${ext} is not an audio or video type Jarvis reads.`);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, `job-${randomUUID().slice(0, 8)}-`));
  const input = path.join(dir, `input.${ext}`);
  fs.writeFileSync(input, bytes, { mode: 0o600 });
  return { dir, input, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

/**
 * Speech only: one ffmpeg pass makes a WAV and logs the silences, speech stretches become clips cut
 * in code, each clip is transcribed and cleaned. Silence never reaches Whisper, so it cannot loop.
 * @returns {Promise<{ text: string, segments: { start: number, end: number, text: string }[], dropped: number, parts: number }>}
 */
async function speechSegments(bytes, ext, { ffmpeg, spawnImpl = spawn, signal, root = path.join(os.tmpdir(), 'jarvis-media'), transcribeFile, progress = () => {} }) {
  const job = makeJob(bytes, ext, root);
  try {
    const full = path.join(job.dir, 'full.wav');
    const stderr = await runFfmpeg(spawnImpl, ffmpeg, silenceArgs(job.input, full), signal);
    fs.rmSync(job.input, { force: true });
    const wav = fs.readFileSync(full);
    const duration = parseDuration(stderr);
    const clips = mergeIntervals(parseSilence(stderr, duration), { duration: duration || Infinity });
    const segments = [];
    let dropped = 0;
    for (const [i, clip] of clips.entries()) {
      if (signal?.aborted) throw new Error('stopped');
      progress(i + 1, clips.length);
      const file = path.join(job.dir, `clip${String(i).padStart(4, '0')}.wav`);
      fs.writeFileSync(file, wavSlice(wav, clip.start, clip.end), { mode: 0o600 });
      const raw = await transcribeFile(file, signal);
      fs.rmSync(file, { force: true });
      const text = cleanSegment(raw, clip.end - clip.start);
      if (text) segments.push({ ...clip, text });
      else if (String(raw).trim()) dropped += 1;
    }
    return { text: segments.map((s) => s.text).join(' '), segments, dropped, parts: clips.length };
  } finally {
    job.cleanup();
  }
}

/** Writes the bytes to a private temp folder and cuts them into WAV parts. cleanup() deletes everything. */
async function toWavParts(bytes, ext, { ffmpeg, spawnImpl = spawn, signal, root = path.join(os.tmpdir(), 'jarvis-media') }) {
  const { dir, input, cleanup } = makeJob(bytes, ext, root);
  try {
    await runFfmpeg(spawnImpl, ffmpeg, ffmpegArgs(input, dir), signal);
    fs.rmSync(input, { force: true });
    const parts = fs.readdirSync(dir).filter((n) => /^part\d{3}\.wav$/.test(n)).sort().map((n) => path.join(dir, n));
    if (!parts.length) throw new Error('That file has no audio to transcribe.');
    return { parts, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/** Parts are cut mid-sentence: continue the line unless the earlier part ended a sentence. */
function joinParts(texts) {
  return texts.map((t) => t.trim()).filter(Boolean).reduce((out, t) => (out ? `${out}${/[.!?]["')\]]?$/.test(out) ? '\n\n' : ' '}${t}` : t), '');
}

/**
 * @param {{ transcribeFile(file: string, signal?: AbortSignal): Promise<string>, find?: Function, spawnImpl?: Function, root?: string }} deps
 */
function createMedia({ transcribeFile, find = findFfmpeg, spawnImpl = spawn, root }) {
  let busy = false; // one transcription at a time: Whisper and ffmpeg each want the whole machine
  return {
    isBusy: () => busy,
    /** @returns {Promise<{ text: string, parts: number }>} progress(i, n) is called before each part */
    async transcribe({ bytes, ext, signal, progress = () => {}, segmented = false }) {
      if (busy) throw new Error('Another transcription is still running. Wait for it to finish.');
      busy = true;
      try {
        const ffmpeg = await find();
        if (segmented) return await speechSegments(bytes, ext, { ffmpeg, spawnImpl, signal, root, transcribeFile, progress });
        const { parts, cleanup } = await toWavParts(bytes, ext, { ffmpeg, spawnImpl, signal, root });
        try {
          const texts = [];
          for (const [i, file] of parts.entries()) {
            if (signal?.aborted) throw new Error('stopped');
            progress(i + 1, parts.length);
            texts.push(await transcribeFile(file, signal));
          }
          return { text: joinParts(texts), parts: parts.length };
        } finally {
          cleanup();
        }
      } finally {
        busy = false;
      }
    },
  };
}

module.exports = { createMedia, speechSegments, findFfmpeg, ffmpegArgs, joinParts, wingetCandidates, MEDIA_EXTS, MAX_MEDIA_BYTES, PART_SECONDS, INSTALL_HINT };
