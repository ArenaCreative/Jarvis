'use strict';

// Owns the connection to the local OpenJarvis API server: finds or starts
// `jarvis serve`, resolves the default model and lists installed models.
// Chat itself runs through agent.js.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { venvBin, killTree } = require('./platform');
const { readSettings } = require('./settings');

const JARVIS_EXE =
  process.env.JARVIS_EXE ||
  venvBin(path.join(os.homedir(), 'OpenJarvis', '.venv'), 'jarvis');
// 8765 is jarvis-inbox's Gmail sign-in callback port, so stay clear of it.
const PORT = Number(process.env.JARVIS_PORT) || 8770;
const BASE_URL = `http://127.0.0.1:${PORT}`;
// The model's context window (tokens), passed to `jarvis serve` as JARVIS_NUM_CTX (OpenJarvis's
// own default is 16k). The system prompt plus 58 tool specs alone take ~13k tokens, so at 16k a
// few turns of history left almost no room and replies were cut off after a sentence or two.
// 40k leaves room for five web searches' results next to the chat (qwen3.5: 6.1 GB at 16k,
// 6.7 GB at 32k on the 16 GB GPU).
// The size is the user's setting (default 40960); the env variable wins over it.
const configuredContext = () => Number(process.env.JARVIS_NUM_CTX) || readSettings().contextTokens;
// What the running server was started with: a newly saved size counts only after a (re)start.
let appliedContext = null;
const contextTokens = () => appliedContext ?? configuredContext();
const CONFIG_PATH = path.join(os.homedir(), '.openjarvis', 'config.toml');
const STARTUP_TIMEOUT_MS = 120_000;
const HEALTH_POLL_MS = 750;

let serverProcess = null;

/** @returns {string} default_model from the [intelligence] table, or ''. */
function readDefaultModel() {
  try {
    const toml = fs.readFileSync(CONFIG_PATH, 'utf8');
    const section = toml.split(/^\[intelligence\]\s*$/m)[1] || '';
    const body = section.split(/^\[/m)[0];
    const match = body.match(/^\s*default_model\s*=\s*"([^"]*)"/m);
    return match ? match[1] : '';
  } catch {
    return '';
  }
}

/** Sets default_model in the [intelligence] table of the OpenJarvis config (a copy of the file is kept once). */
function writeDefaultModel(name) {
  const line = `default_model = "${String(name).replace(/["\\\r\n]/g, '')}"`;
  let text = '';
  try { text = fs.readFileSync(CONFIG_PATH, 'utf8'); } catch { text = ''; }
  const backup = `${CONFIG_PATH}.jarvis-backup`;
  if (text && !fs.existsSync(backup)) fs.writeFileSync(backup, text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text ? text.split(/\r?\n/) : [];
  const head = lines.findIndex((l) => /^\s*\[intelligence\]\s*$/.test(l));
  if (head < 0) {
    lines.push('[intelligence]', line, '');
  } else {
    let end = lines.findIndex((l, i) => i > head && /^\s*\[/.test(l));
    if (end < 0) end = lines.length;
    const at = lines.findIndex((l, i) => i > head && i < end && /^\s*default_model\s*=/.test(l));
    if (at >= 0) lines[at] = line; else lines.splice(head + 1, 0, line);
  }
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, lines.join(eol));
}

async function isServerUp() {
  try {
    const res = await fetch(`${BASE_URL}/v1/models`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Reuses a server already listening on PORT, otherwise spawns one and waits
 * until it answers. Rejects with a readable message on failure.
 * @param {(line: string) => void} onLog
 */
async function ensureServer(onLog) {
  if (await isServerUp()) { appliedContext ??= configuredContext(); return; }
  if (!fs.existsSync(JARVIS_EXE)) {
    throw new Error(`jarvis not found at ${JARVIS_EXE} (set JARVIS_EXE to override)`);
  }
  appliedContext = configuredContext();

  serverProcess = spawn(
    JARVIS_EXE,
    ['--quiet', 'serve', '--host', '127.0.0.1', '--port', String(PORT), '--agent', 'simple'],
    { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', JARVIS_NUM_CTX: String(appliedContext) } },
  );
  let exitInfo = null;
  const started = serverProcess;
  serverProcess.on('exit', (code) => {
    exitInfo = `jarvis serve exited with code ${code}`;
    if (serverProcess === started) serverProcess = null; // a restart (health.js) may already have replaced it
  });
  const forward = (buf) => buf.toString().split(/\r?\n/).filter(Boolean).forEach(onLog);
  serverProcess.stdout.on('data', forward);
  serverProcess.stderr.on('data', forward);

  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exitInfo) throw new Error(exitInfo);
    if (await isServerUp()) return;
    await new Promise((r) => setTimeout(r, HEALTH_POLL_MS));
  }
  throw new Error('jarvis serve did not become ready within 2 minutes');
}

// The server also advertises hosted models routed through NVIDIA NIM or
// LiteLLM; those are remote, not installed, so the picker leaves them out.
const REMOTE_MODEL_OWNERS = new Set(['nim', 'litellm']);

/**
 * Locally installed chat models, as listed by the server (default model
 * first, embedding-only models already filtered out by the server).
 * @returns {Promise<string[]>}
 */
async function listModels() {
  const res = await fetch(`${BASE_URL}/v1/models`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Model list failed: ${res.status}`);
  const body = await res.json();
  return (body.data || [])
    .filter((m) => !REMOTE_MODEL_OWNERS.has(m.owned_by))
    .map((m) => m.id)
    .filter((id) => typeof id === 'string' && id);
}

function stopServer() {
  if (!serverProcess) return;
  // jarvis.exe is a launcher that spawns python; kill the whole tree.
  killTree(serverProcess);
  serverProcess = null;
}

/** Stops the server Jarvis started and starts it again, so a new context size takes effect. */
async function restartServer(onLog) {
  const ours = serverProcess !== null;
  stopServer();
  // killTree returns before the old server is gone; ensureServer would then reuse the dying one.
  for (let i = 0; ours && i < 20 && await isServerUp(); i += 1) await new Promise((r) => setTimeout(r, 500));
  if (await isServerUp()) throw new Error('Jarvis could not stop the model server (he may not have started it). Restart it yourself.');
  await ensureServer(onLog);
}

module.exports = { BASE_URL, contextTokens, ensureServer, stopServer, restartServer,listModels, readDefaultModel, writeDefaultModel };
