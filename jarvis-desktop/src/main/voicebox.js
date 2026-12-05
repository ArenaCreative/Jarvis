'use strict';

// Client for the local VoiceBox app. Speech out: /generate/stream returns a
// WAV for one sentence, which the app plays itself (so it can start talking
// before the reply is finished and knows exactly when it stops). Speech in:
// voicebox_transcribe (local Whisper) over VoiceBox's MCP endpoint.
// Audio never leaves the machine.

const { readSettings } = require('./settings');

const BASE_URL = process.env.VOICEBOX_URL || 'http://127.0.0.1:17493';
const MCP_URL = `${BASE_URL}/mcp/`; // /mcp redirects here
const CLIENT_ID = 'jarvis-desktop';
const PROFILE = process.env.VOICEBOX_PROFILE || 'Jarvis';
const REQUEST_TIMEOUT_MS = 30_000;
const SYNTH_TIMEOUT_MS = 120_000;
// Best first. VoiceBox model names are "whisper-<size>"; the tool takes "<size>".
// Files (meeting notes, attachments) want accuracy: best first. The live wake-word mic keeps the old
// faster order (small before medium and large), so its latency does not change.
const WHISPER_PREFERENCE = ['turbo', 'large', 'medium', 'small', 'base'];
// The mic hears every phrase in the room (the wake-word check), so it starts with settings.micWhisper
// (default small, much lighter than turbo) and falls back to this order when that size isn't downloaded.
const MIC_PREFERENCE = ['turbo', 'small', 'medium', 'large', 'base'];

function micOrder() {
  let first = 'small';
  try { first = readSettings().micWhisper || first; } catch { /* defaults */ }
  return [first, ...MIC_PREFERENCE.filter((size) => size !== first)];
}
const MODEL_CACHE_MS = 60_000;

let sessionId = null;
let nextId = 1;
const whisperCache = { mic: { model: null, at: 0 }, file: { model: null, at: 0 } };
let profileCache = null; // { id }

/** Parses a JSON-RPC reply that may arrive as plain JSON or as SSE "data:" lines. */
function parseRpcBody(text, id) {
  const chunks = text.includes('data:')
    ? text.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim())
    : [text];
  for (const chunk of chunks) {
    try {
      const msg = JSON.parse(chunk);
      if (msg.id === id) return msg;
    } catch {
      // keep looking
    }
  }
  throw new Error('VoiceBox sent an unreadable reply.');
}

async function post(body, { timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'X-Voicebox-Client-Id': CLIENT_ID,
  };
  if (sessionId) headers['Mcp-Session-Id'] = sessionId;
  try {
    return await fetch(MCP_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('stopped');
    throw new Error(`VoiceBox is not reachable at ${BASE_URL}. Is the VoiceBox app running? (${err.message})`);
  }
}

async function openSession() {
  sessionId = null;
  const id = nextId++;
  const res = await post({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: CLIENT_ID, version: '0.1.0' } },
  });
  if (!res.ok) throw new Error(`VoiceBox refused the connection (${res.status}).`);
  parseRpcBody(await res.text(), id);
  sessionId = res.headers.get('mcp-session-id');
  await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
}

async function rpc(method, params, options, retried = false) {
  if (!sessionId) await openSession();
  const id = nextId++;
  const res = await post({ jsonrpc: '2.0', id, method, params }, options);
  // VoiceBox restarted or the session expired: reconnect once.
  if ((res.status === 404 || res.status === 400) && !retried) {
    sessionId = null;
    return rpc(method, params, options, true);
  }
  if (!res.ok) throw new Error(`VoiceBox error ${res.status}.`);
  const msg = parseRpcBody(await res.text(), id);
  if (msg.error) throw new Error(msg.error.message || 'VoiceBox error');
  return msg.result;
}

async function callTool(name, args, options) {
  const result = await rpc('tools/call', { name, arguments: args }, options);
  const text = result?.content?.find((c) => c.type === 'text')?.text ?? '';
  if (result?.isError) throw new Error(text.replace(/^Error calling tool '[^']+':\s*/, '') || `${name} failed`);
  if (result?.structuredContent) return result.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}

/** Every voice profile VoiceBox has: [{ id, name }]. Throws when VoiceBox is not reachable. */
async function listProfiles() {
  const res = await fetch(`${BASE_URL}/profiles`, {
    headers: { 'X-Voicebox-Client-Id': CLIENT_ID },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`VoiceBox profiles unavailable (${res.status}).`);
  const body = await res.json();
  return (Array.isArray(body) ? body : body.profiles || []).map((p) => ({ id: p.id, name: String(p.name || '') })).filter((p) => p.id);
}

/** Picks the voice: the one chosen in Settings, else a profile named "Jarvis", else the first one VoiceBox has. */
function chooseProfile(profiles, wanted, fallbackName = PROFILE) {
  const named = (n) => n && profiles.find((p) => p.name.toLowerCase() === String(n).toLowerCase());
  return named(wanted) || named(fallbackName) || profiles[0] || null;
}

/** The voice profile to speak with (looked up once, then cached until the setting changes). */
async function voiceProfile() {
  const wanted = readSettings().voiceProfile;
  if (profileCache && profileCache.wanted === wanted) return profileCache;
  const profiles = await listProfiles();
  const match = chooseProfile(profiles, wanted);
  if (!match) throw new Error('VoiceBox has no voice yet. Open VoiceBox, add a voice, then pick it in Jarvis under Settings, Profile.');
  profileCache = { id: match.id, wanted };
  return profileCache;
}

function resetVoiceProfile() { profileCache = null; }

/**
 * Generates one clip of speech in the Jarvis voice and returns it as WAV bytes.
 * Nothing is played by VoiceBox; the app plays it, sentence by sentence.
 * @param {string} text
 * @param {AbortSignal} [signal]
 * @param {{ background?: boolean }} [options]  background: waits behind any PC speech
 * @returns {Promise<Uint8Array>}
 */
function synthesize(text, signal, { background = false } = {}) {
  return schedule(background, signal, () => synthesizeNow(text, signal));
}

// One synthesis at a time (not verified that VoiceBox copes with two at once): PC speech
// always goes before queued background work (phone voice notes, telegram-voice.js).
const lanes = { pc: [], background: [] };
let synthRunning = false;

function pump() {
  if (synthRunning) return;
  const next = lanes.pc.shift() || lanes.background.shift();
  if (!next) return;
  synthRunning = true;
  next.run().finally(() => { synthRunning = false; pump(); });
}

function schedule(background, signal, job) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('stopped')); return; }
    const lane = lanes[background ? 'background' : 'pc'];
    const entry = { run: () => job().then(resolve, reject) };
    signal?.addEventListener('abort', () => {
      const at = lane.indexOf(entry);
      if (at >= 0) { lane.splice(at, 1); reject(new Error('stopped')); }
    }, { once: true });
    lane.push(entry);
    pump();
  });
}

async function synthesizeNow(text, signal) {
  const profile = await voiceProfile();
  const timeout = AbortSignal.timeout(SYNTH_TIMEOUT_MS);
  let res;
  try {
    res = await fetch(`${BASE_URL}/generate/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Voicebox-Client-Id': CLIENT_ID },
      body: JSON.stringify({
        profile_id: profile.id,
        text,
        language: 'en',
        // LuxTTS by default: it clones the Jarvis voice ~20x faster than Qwen TTS.
        engine: readSettings().voiceEngine,
      }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch (err) {
    if (signal?.aborted) throw new Error('stopped');
    if (timeout.aborted) throw new Error('VoiceBox took too long to generate speech.');
    throw new Error(`VoiceBox is not reachable at ${BASE_URL}. Is the VoiceBox app running? (${err.message})`);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    if (res.status === 404) profileCache = null; // profile was deleted or renamed
    throw new Error(`VoiceBox could not speak (${res.status}) ${detail.slice(0, 200)}`.trim());
  }
  return new Uint8Array(await res.arrayBuffer());
}

/** The best Whisper model already downloaded in VoiceBox for the purpose ('mic' default, or 'file'), or null. */
async function pickWhisperModel({ purpose = 'mic', fresh = false } = {}) {
  const cache = whisperCache[purpose === 'file' ? 'file' : 'mic'];
  if (!fresh && cache.model && Date.now() - cache.at < MODEL_CACHE_MS) return cache.model;
  const res = await fetch(`${BASE_URL}/models/status`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const body = await res.json();
  const models = Array.isArray(body) ? body : body.models || [];
  const downloaded = new Set(models.filter((m) => m.downloaded).map((m) => m.model_name));
  const order = purpose === 'file' ? WHISPER_PREFERENCE : micOrder();
  cache.model = order.find((size) => downloaded.has(`whisper-${size}`)) || null;
  cache.at = Date.now();
  return cache.model;
}

/** Transcribes a base64 WAV clip with VoiceBox's local Whisper. @returns {Promise<string>} */
async function transcribe(wavBase64) {
  const model = await pickWhisperModel();
  if (!model) {
    throw new Error('No Whisper model in VoiceBox yet. Open VoiceBox → Settings → Models and download Whisper Small.');
  }
  const result = await callTool('voicebox_transcribe', { audio_base64: wavBase64, model });
  return String(result.text ?? result.transcript ?? '').trim();
}

const FILE_TRANSCRIBE_TIMEOUT_MS = 10 * 60_000; // one 5-minute part; a CPU-only Whisper can be slow

/**
 * Transcribes an audio file Jarvis wrote itself (absolute path in its own temp folder); VoiceBox
 * reads it from disk, so a long clip is not sent as base64. Stopping cancels the wait.
 * @returns {Promise<string>}
 */
async function transcribeFile(audioPath, signal) {
  const model = await pickWhisperModel({ purpose: 'file' });
  if (!model) {
    throw new Error('No Whisper model in VoiceBox yet. Open VoiceBox → Settings → Models and download Whisper Turbo.');
  }
  // language is set: with no language Whisper guesses one on silence and loops (garbage runs).
  const result = await callTool('voicebox_transcribe', { audio_path: audioPath, model, language: 'en' }, { timeoutMs: FILE_TRANSCRIBE_TIMEOUT_MS, signal });
  return String(result.text ?? result.transcript ?? '').trim();
}

module.exports = { BASE_URL, listProfiles, chooseProfile, resetVoiceProfile, synthesize, transcribe, transcribeFile, pickWhisperModel, WHISPER_PREFERENCE, micOrder };
