'use strict';

// Talks to the local Ollama app: is it running, which models are installed, download one, how big
// a model this computer can run. Local only (127.0.0.1); OLLAMA_URL overrides the address.

const os = require('node:os');
const { execFile } = require('node:child_process');

const BASE = () => (process.env.OLLAMA_URL || 'http://127.0.0.1:11434').replace(/\/+$/, '');
// Same pattern Ollama uses for names: library/name:tag, no spaces or shell characters.
const NAME_RE = /^[A-Za-z0-9][\w.\-]*(?:\/[\w.\-]+)*(?::[\w.\-]+)?$/;

const validName = (name) => typeof name === 'string' && name.length <= 100 && NAME_RE.test(name);

async function status(fetchImpl = fetch) {
  try {
    const res = await fetchImpl(`${BASE()}/api/version`, { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return { up: false, url: BASE() };
    const body = await res.json().catch(() => ({}));
    return { up: true, url: BASE(), version: String(body.version || '') };
  } catch {
    return { up: false, url: BASE() };
  }
}

/** Installed models, biggest first: [{ name, bytes }]. Throws when Ollama is not running. */
async function list(fetchImpl = fetch) {
  const res = await fetchImpl(`${BASE()}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new Error(`Ollama answered HTTP ${res.status}.`);
  const body = await res.json();
  return (body.models || [])
    .map((m) => ({ name: String(m.name || m.model || ''), bytes: Number(m.size) || 0 }))
    .filter((m) => m.name)
    .sort((a, b) => b.bytes - a.bytes);
}

/**
 * Downloads a model. onProgress({ status, completed, total }) is called as Ollama streams updates.
 * Resolves when the download is finished; rejects with a plain message otherwise.
 */
async function pull(name, onProgress = () => {}, { signal, fetchImpl = fetch } = {}) {
  if (!validName(name)) throw new Error('That is not a valid model name.');
  const res = await fetchImpl(`${BASE()}/api/pull`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: name, stream: true }),
    signal,
  });
  if (!res.ok || !res.body) throw new Error(`Ollama could not start the download (HTTP ${res.status}).`);
  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.error) throw new Error(String(msg.error));
    onProgress({ status: String(msg.status || ''), completed: Number(msg.completed) || 0, total: Number(msg.total) || 0 });
  };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    lines.forEach(handle);
  }
  handle(buffer);
}

/** GPU memory in GB through nvidia-smi when there is one (Windows, Linux). null when unknown. */
function nvidiaVramGb(execImpl = execFile) {
  return new Promise((resolve) => {
    try {
      execImpl('nvidia-smi', ['--query-gpu=memory.total', '--format=csv,noheader,nounits'], { timeout: 3000, windowsHide: true }, (err, out) => {
        const mb = err ? 0 : Math.max(0, ...String(out).split('\n').map((l) => Number(l.trim()) || 0));
        resolve(mb ? Math.round(mb / 1024) : null);
      });
    } catch { resolve(null); }
  });
}

/**
 * What this computer can run. Apple Silicon shares one memory pool; otherwise the GPU's own memory
 * decides. maxBillion is a rough "runs comfortably" size for a typical 4-bit model, for guidance only.
 */
async function hardware({ platform = process.platform, arch = process.arch, totalMem = os.totalmem(), vram = nvidiaVramGb } = {}) {
  const ramGb = Math.round(totalMem / 1024 ** 3);
  if (platform === 'darwin' && arch === 'arm64') {
    return { kind: 'apple', ramGb, memoryGb: ramGb, maxBillion: Math.max(3, Math.floor((ramGb * 0.65) / 0.7)) };
  }
  const vramGb = await vram();
  if (vramGb) return { kind: 'gpu', ramGb, memoryGb: vramGb, maxBillion: Math.max(3, Math.floor((vramGb * 0.85) / 0.7)) };
  return { kind: 'cpu', ramGb, memoryGb: ramGb, maxBillion: Math.max(1, Math.min(8, Math.floor(ramGb / 4))) };
}

/** The context size to suggest for what hardware() found. Unknown GPU memory gives the default. */
function recommendedContext({ kind, memoryGb }) {
  if (kind === 'apple') return memoryGb >= 32 ? 40960 : memoryGb >= 16 ? 24576 : 16384;
  if (kind !== 'gpu') return 40960;
  if (memoryGb >= 32) return 81920;
  if (memoryGb >= 24) return 65536;
  if (memoryGb >= 16) return 40960;
  return memoryGb >= 12 ? 24576 : 16384;
}

module.exports = { status, list, pull, hardware, recommendedContext,nvidiaVramGb, validName, NAME_RE };
