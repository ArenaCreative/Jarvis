'use strict';

// Bridge to the jarvis-inbox CLI (the repo root one level above this app).
// The CLI owns Gmail access (read-only scope), the OAuth token and triage
// rules; this module only runs it and points its AI step at the local
// OpenJarvis server, so mail content never leaves the machine.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const INBOX_ROOT = process.env.JARVIS_INBOX_DIR || path.resolve(__dirname, '..', '..', '..');
const CLI_ENTRY = path.join(INBOX_ROOT, 'src', 'index.ts');
const { INBOX_DIR } = require('./paths');
const ENV_PATH = path.join(INBOX_DIR, '.env');
const ENV_EXAMPLE_PATH = path.join(INBOX_ROOT, '.env.example');

const STATUS_TIMEOUT_MS = 20_000;
const AUTH_TIMEOUT_MS = 5 * 60_000;
const BRIEF_TIMEOUT_MS = 15 * 60_000;
const AI_REQUEST_TIMEOUT_MS = 5 * 60_000;

/**
 * Runs the CLI with system Node (it needs Node >= 22.18 to run .ts files,
 * which Electron's bundled Node is not).
 * @param {string[]} args
 * @param {{ env?: Record<string, string>, timeoutMs: number }} options
 * @returns {Promise<string>} stdout
 */
function runCli(args, { env = {}, timeoutMs }) {
  if (!fs.existsSync(CLI_ENTRY)) {
    return Promise.reject(new Error(`jarvis-inbox not found at ${INBOX_ROOT} (set JARVIS_INBOX_DIR)`));
  }
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI_ENTRY, ...args], {
      cwd: INBOX_ROOT,
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Timed out waiting for the inbox tool.'));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ENOENT' ? 'Node.js was not found on PATH.' : err.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error((stderr || stdout).trim() || `inbox tool exited with code ${code}`));
    });
  });
}

function parseJson(text, what) {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Unexpected ${what} output from the inbox tool.`);
  }
}

/** @returns {Promise<{ googleConfigured: boolean, connected: boolean }>} */
async function status() {
  return parseJson(await runCli(['status', '--json'], { timeoutMs: STATUS_TIMEOUT_MS }), 'status');
}

/** Opens Google sign-in in the browser and waits for it. @returns {Promise<string>} account line */
async function connect() {
  const out = await runCli(['auth'], { timeoutMs: AUTH_TIMEOUT_MS });
  const match = out.match(/Connected (\S+)/);
  return match ? match[1] : 'Gmail';
}

/**
 * Reads and triages the inbox. AI triage runs on the given local model via
 * the OpenJarvis server; the CLI falls back to its built-in rules if that fails.
 * @param {{ model: string, baseUrl: string, demo?: boolean, days?: number }} options
 */
async function brief({ model, baseUrl, demo = false, days }) {
  const args = ['brief', '--json'];
  if (demo) args.push('--demo');
  if (Number.isInteger(days) && days > 0) args.push(`--days=${days}`);
  const out = await runCli(args, {
    timeoutMs: BRIEF_TIMEOUT_MS,
    env: {
      // Real environment variables win over .env, so these force local AI.
      OPENAI_API_KEY: 'local',
      JARVIS_AI_BASE_URL: `${baseUrl}/v1`,
      JARVIS_AI_MODEL: model,
      JARVIS_AI_TIMEOUT_MS: String(AI_REQUEST_TIMEOUT_MS),
    },
  });
  return parseJson(out, 'briefing');
}

/**
 * Bills and deliveries of the last 30 days (read-only; the CLI classifies with triage.ts's rules).
 * @returns {Promise<{ generatedAt: string, bills: object[], deliveries: object[] } | null>} null when Gmail is not connected
 */
async function money() {
  if (!(await status()).connected) return null;
  return parseJson(await runCli(['money', '--json'], { timeoutMs: BRIEF_TIMEOUT_MS }), 'bills');
}

/**
 * Records what the person taught the brief (the CLI validates the op and owns
 * the inbox state folder). @returns {Promise<object>} the op that undoes it
 */
async function setPreference(op) {
  const out = await runCli(['prefs', `--op=${JSON.stringify(op)}`], { timeoutMs: STATUS_TIMEOUT_MS });
  return parseJson(out, 'preference').undo;
}

/** Creates .env from .env.example if needed and returns its path, for the user to fill in. */
function ensureEnvFile() {
  if (!fs.existsSync(ENV_PATH) && fs.existsSync(ENV_EXAMPLE_PATH)) {
    fs.mkdirSync(INBOX_DIR, { recursive: true });
    fs.copyFileSync(ENV_EXAMPLE_PATH, ENV_PATH);
  }
  return ENV_PATH;
}

module.exports = { status, connect, brief, money, setPreference, ensureEnvFile, runCli, parseJson };
