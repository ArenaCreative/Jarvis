'use strict';

// Hands bigger jobs to Hermes Agent (Nous Research), the user's local agent on this PC.
// Jarvis talks to Hermes's OpenAI-compatible API server (part of `hermes gateway`,
// loopback only, Bearer key from Hermes's own .env), so Hermes's model, tools, memory
// and skills stay configured in Hermes. Every task goes through an approval card:
// Hermes can browse, edit files and run commands, so nothing starts without a "yes".
// Hermes's own command approvals apply (approvals.unattended_mode, default "deny":
// risky commands are refused instead of waiting).

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { spawn } = require('node:child_process');
const { createSseParser } = require('./stream');
const { RECIPE_GUIDE, extractRecipeJson, proposeRecipe } = require('./recipe-tools');

const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const HERMES_HOME = process.env.HERMES_HOME || path.join(LOCAL_APPDATA, 'hermes');
// The Store/MSIX install exposes `hermes` as an app execution alias here.
const HERMES_EXE = process.env.HERMES_EXE || path.join(LOCAL_APPDATA, 'Microsoft', 'WindowsApps', 'hermes.exe');
const DEFAULT_PORT = 8642;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);
const HEALTH_TIMEOUT_MS = 3_000;
const START_TIMEOUT_MS = 90_000;
const START_POLL_MS = 2_000;
const WARMUP_RETRIES = 30; // × START_POLL_MS: about a minute of 503s while the gateway warms up
const TASK_TIMEOUT_MS = 15 * 60_000;
const MAX_TASK_CHARS = 2_000;
const SUMMARY_CHARS = 280;
const MAX_LABEL_CHARS = 160;

/**
 * API server settings from the text of Hermes's .env. Refuses a non-loopback host so
 * tasks (and the key) never leave this PC.
 * @returns {{ url: string, key: string }}
 */
function apiConfigFromEnv(text) {
  const env = util.parseEnv(String(text || ''));
  if (String(env.API_SERVER_ENABLED || '').toLowerCase() !== 'true' || !env.API_SERVER_KEY) {
    throw new Error('Hermes\'s API server is not enabled. Add API_SERVER_ENABLED=true and API_SERVER_KEY to Hermes\'s .env.');
  }
  const host = (env.API_SERVER_HOST || '127.0.0.1').trim();
  if (!LOOPBACK.has(host)) throw new Error(`Hermes's API server must listen on this PC only (API_SERVER_HOST is "${host}").`);
  const port = Number(env.API_SERVER_PORT || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('API_SERVER_PORT in Hermes\'s .env is not a valid port.');
  return { url: `http://${host === '::1' ? '[::1]' : host}:${port}`, key: env.API_SERVER_KEY.trim() };
}

function loadApiConfig() {
  let text;
  try {
    text = fs.readFileSync(path.join(HERMES_HOME, '.env'), 'utf8');
  } catch {
    throw new Error(`Hermes is not set up on this PC (no .env in ${HERMES_HOME}).`);
  }
  return apiConfigFromEnv(text);
}

/** The prompt Hermes gets. It does not see Jarvis's conversation, so the task must stand alone. */
function buildPrompt(task, saveAsSkill) {
  const parts = [
    String(task).trim(),
    '',
    'Begin your final answer with a one or two sentence summary of the result, then the details.',
  ];
  if (saveAsSkill) {
    parts.push('When you are done, save the procedure as a reusable skill with skill_manage (action "create"), '
      + 'and name the skill in your answer.');
  }
  return parts.join('\n');
}

/** Hermes only designs the recipe; Jarvis validates it and the user approves it. */
function buildRecipePrompt(task) {
  return [
    `Design a recipe for Jarvis, the user's desktop assistant, for this request: ${String(task).trim()}`,
    '',
    RECIPE_GUIDE,
    '',
    'Do not run anything or open anything yourself: Jarvis will run the recipe. You may look things up (for example the',
    'right web address) if needed. Answer with only the recipe JSON in one ```json code block.',
  ].join('\n');
}

/** After a make_recipe run: shows the "Add this recipe?" card, or explains why the draft was rejected. */
function recipeResult(text, ctx) {
  const draft = extractRecipeJson(text);
  try {
    if (!draft) throw new Error('Hermes did not return any recipe JSON.');
    // The first card (starting Hermes) was approved minutes ago; this is a new, separate card.
    const recipe = proposeRecipe(draft, { propose: ctx.proposeAfterApproval, store: ctx.recipes });
    return {
      doneTitle: `✓ Hermes drafted "${recipe.name}". Approve it on the next card.`,
      spoken: `Hermes drafted a recipe called ${recipe.name}. Have a look and approve it if it's right.`,
      memory: `(Hermes drafted the recipe "${recipe.name}"; the user is being asked to approve it.)`,
    };
  } catch (err) {
    return {
      doneTitle: 'Hermes\'s recipe did not pass the checks',
      text: `${err.message}\n\nHermes's answer:\n${String(text).slice(0, 3000)}`,
      spoken: 'Hermes\'s recipe didn\'t pass my checks, so I didn\'t save it. The details are on screen.',
      memory: '(Hermes drafted a recipe but it failed validation; nothing was saved.)',
    };
  }
}

/** First sentence or two of Hermes's answer, for speech. */
function summaryOf(text) {
  const flat = String(text || '').replace(/[#*_`>]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const sentences = flat.match(/[^.!?]+[.!?]+(\s|$)/g) || [flat];
  let out = '';
  for (const s of sentences.slice(0, 2)) {
    if ((out + s).length > SUMMARY_CHARS) break;
    out += s;
  }
  return (out || flat.slice(0, SUMMARY_CHARS)).trim();
}

async function isHealthy(url) {
  try {
    const res = await fetch(`${url}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return res.ok;
  } catch {
    return false;
  }
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts `hermes gateway run` (fixed arguments) if the API server is not answering.
 * It keeps running after Jarvis exits: it is the user's Hermes gateway (messaging, cron).
 */
async function ensureRunning(config, { startGateway = defaultStartGateway, timeoutMs = START_TIMEOUT_MS } = {}) {
  if (await isHealthy(config.url)) return;
  startGateway();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await wait(Math.min(START_POLL_MS, timeoutMs));
    if (await isHealthy(config.url)) return;
  }
  throw new Error('Hermes did not start. Try running "hermes gateway run" in a terminal to see why.');
}

function defaultStartGateway() {
  // lstat, not existsSync: an app execution alias is a reparse point that access() reports as missing.
  try {
    fs.lstatSync(HERMES_EXE);
  } catch {
    throw new Error('Hermes is not installed (hermes.exe not found).');
  }
  const child = spawn(HERMES_EXE, ['gateway', 'run'], { cwd: HERMES_HOME, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {}); // reported by the health wait instead
  child.unref();
}

/**
 * Reads one SSE payload of Hermes's streamed chat completion. Answer text and errors go
 * into `state`; a tool step (`event: hermes.tool.progress`) or a status line
 * (`event: hermes.status`) comes back as a progress event for the UI.
 * @param {string} payload
 * @param {{ text: string, error: string | null }} state
 * @returns {{ kind: 'step', id: string, label: string, status: 'running' | 'done' } | { kind: 'status', text: string } | null}
 */
function readStreamPayload(payload, state) {
  if (payload === '[DONE]') return null;
  let data;
  try {
    data = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!data || typeof data !== 'object') return null;
  if (data.toolCallId && data.status) {
    return {
      kind: 'step',
      id: String(data.toolCallId),
      label: String(data.label || data.tool || 'Working').replace(/\s+/g, ' ').slice(0, MAX_LABEL_CHARS),
      status: data.status === 'running' ? 'running' : 'done',
    };
  }
  if (Array.isArray(data.choices)) {
    const choice = data.choices[0] || {};
    if (typeof choice.delta?.content === 'string') state.text += choice.delta.content;
    if (data.error) state.error = String(data.error.message || 'Hermes failed.');
    else if (choice.finish_reason && choice.finish_reason !== 'stop') state.error = `Hermes stopped early (${choice.finish_reason}).`;
    return null;
  }
  if (typeof data.text === 'string' && data.text.trim()) {
    return { kind: 'status', text: data.text.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_CHARS) };
  }
  return null;
}

/**
 * Streams a POST with node:http rather than fetch: fetch (undici) gives up on long silences,
 * and a Hermes task can run for many minutes. Resolves with the HTTP status once the
 * stream ends; every SSE payload of a 2xx response goes to onPayload.
 */
function postStream(url, key, payload, signal, onPayload) {
  const data = Buffer.from(JSON.stringify(payload));
  return new Promise((resolve, reject) => {
    const req = http.request(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Content-Length': data.length,
      },
      signal,
    }, (res) => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
        return;
      }
      const parse = createSseParser();
      res.setEncoding('utf8');
      res.on('data', (chunk) => parse(chunk).forEach(onPayload));
      res.on('end', () => resolve(res.statusCode));
      res.on('close', () => { if (!res.complete) reject(new Error('Lost the connection to Hermes.')); });
      res.on('error', reject);
    });
    req.on('error', (err) => reject(signal?.aborted ? new Error('Hermes took too long or was stopped.') : err));
    req.end(data);
  });
}

/**
 * Runs one task to completion and returns Hermes's final answer. Closing the connection
 * stops Hermes, so a task ends when Jarvis quits.
 * @param {string} prompt
 * @param {{ config?: { url: string, key: string }, signal?: AbortSignal, startGateway?: () => void,
 *   warmupRetries?: number, onProgress?: (event: object) => void }} [options]
 */
async function runTask(prompt, { config = loadApiConfig(), signal, startGateway, warmupRetries = WARMUP_RETRIES, onProgress } = {}) {
  await ensureRunning(config, { startGateway });
  const timeout = AbortSignal.timeout(TASK_TIMEOUT_MS);
  const state = { text: '', error: null };
  const onPayload = (payload) => {
    const event = readStreamPayload(payload, state);
    if (event) onProgress?.(event);
  };
  const send = () => postStream(`${config.url}/v1/chat/completions`, config.key,
    { model: 'hermes-agent', stream: true, messages: [{ role: 'user', content: prompt }] },
    signal ? AbortSignal.any([signal, timeout]) : timeout, onPayload);
  let status = await send();
  // A gateway that just started answers /health before its agent is ready (503).
  for (let i = 0; status === 503 && i < warmupRetries; i += 1) {
    await wait(START_POLL_MS);
    status = await send();
  }
  if (status === 401 || status === 403) throw new Error('Hermes refused Jarvis\'s key. Check API_SERVER_KEY in Hermes\'s .env.');
  if (status === 429) throw new Error('Hermes is busy with other tasks. Try again in a minute.');
  if (status < 200 || status >= 300) throw new Error(`Hermes returned HTTP ${status}.`);
  const text = state.text.trim();
  if (!text) throw new Error(state.error || 'Hermes finished without an answer.');
  return state.error ? `${text}\n\n(${state.error})` : text;
}

/** Tool table entries (merged into TOOLS in tools.js). */
const hermesTools = {
  hermes_task: {
    label: (a) => `Preparing a task for Hermes${a.make_recipe ? ' (new recipe)' : a.save_as_skill ? ' (new skill)' : ''}`,
    spec: {
      description: `NOT for writing or fixing code, scripts or apps, and NOT for Premiere editing: those go to freebuff_handoff. Hand a bigger multi-step job to Hermes, the user's local agent: research across many sources, organizing files, data work, building skills. Writing text is your own work (save_document). Coding and Premiere Pro editing go to freebuff_handoff instead. make_recipe: Hermes designs a Jarvis recipe you then run yourself. save_as_skill: only when the user asks for a Hermes skill. The user approves first; it can take minutes. Hermes does not see this chat: write the task complete and self-contained.`,
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The complete job for Hermes, with every detail it needs.' },
          make_recipe: { type: 'boolean', description: 'Hermes designs a recipe that Jarvis will run by itself (you approve it next).' },
          save_as_skill: { type: 'boolean', description: 'Also save the procedure as a reusable Hermes skill.' },
        },
        required: ['task'],
      },
    },
    run: async (a, ctx) => {
      const task = String(a.task || '').trim();
      if (!task) return 'No task given. Ask the user what Hermes should do.';
      if (task.length > MAX_TASK_CHARS) return `The task is too long (over ${MAX_TASK_CHARS} characters). Shorten it.`;
      const makeRecipe = a.make_recipe === true;
      const saveAsSkill = !makeRecipe && a.save_as_skill === true;
      const config = (ctx.hermesConfig || loadApiConfig)(); // fail now, not after approval, when Hermes is not set up
      let heading = 'Hand this to Hermes?';
      if (makeRecipe) heading = 'Have Hermes design a Jarvis recipe for this?';
      else if (saveAsSkill) heading = 'Have Hermes do this and save it as a skill?';
      ctx.proposeAction({
        heading,
        title: task,
        details: [makeRecipe
          ? 'Hermes only drafts the recipe. You will see every step and approve it before Jarvis can use it.'
          : 'Hermes runs on this PC and can use the web, your files and commands (it refuses risky commands). It may take a few minutes.'],
        confirmLabel: 'Start',
        execute: async () => {
          // The activity panel under the date shows Hermes's steps while it works.
          const progress = ctx.hermesProgress || (() => {});
          progress({ kind: 'start', task: task.slice(0, MAX_LABEL_CHARS) });
          let text;
          try {
            text = await runTask(makeRecipe ? buildRecipePrompt(task) : buildPrompt(task, saveAsSkill), { config, onProgress: progress });
          } catch (err) {
            progress({ kind: 'end', ok: false, text: err.message });
            throw err;
          }
          progress({ kind: 'end', ok: true });
          if (makeRecipe) return recipeResult(text, ctx);
          const summary = summaryOf(text);
          return {
            doneTitle: '✓ Hermes finished',
            text,
            spoken: `Hermes is done. ${summary}`,
            // Kept short: Hermes's answer may quote web pages, so it is not added to the history in full.
            memory: `(Hermes finished the task "${task.slice(0, 200)}". Its summary: ${summary})`,
          };
        },
      });
      return 'Proposed handing the task to Hermes. It has NOT started: the user must confirm (Start button or "yes"). '
        + 'Tell them in one sentence what Hermes will do and ask them to confirm.';
    },
  },
};

module.exports = {
  hermesTools, runTask, apiConfigFromEnv, buildPrompt, buildRecipePrompt, summaryOf, readStreamPayload, ensureRunning, MAX_TASK_CHARS,
};
