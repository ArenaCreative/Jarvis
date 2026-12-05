'use strict';

// Health watchdog (H of docs/plans/2026-12-02-commitments-health.md). Every 60 s the model server,
// Ollama, VoiceBox and Neo4j are checked in parallel (3 s each). A service goes "down" after 2 failed
// checks in a row and "up" again after 1 good one; notices go out only on a change, silently (PC notice
// + phone `notices` category). Only the model server (jarvis.ensureServer) and Ollama (its own tray app,
// only when no Ollama process runs) are ever restarted, 3 times an hour at most, never while a game
// runs. VoiceBox and Neo4j are never restarted: their notices carry a button that only opens the app.
// Everything that starts a process uses fixed arguments; nothing from the model reaches one.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CHECK_EVERY_MS = 60_000;
const CHECK_TIMEOUT_MS = 3000;
const FAILS_TO_GO_DOWN = 2;
const QUIET_MS = 3 * 60_000; // after app start and after the PC wakes
const MAX_RESTARTS_PER_HOUR = 3;
const HOUR_MS = 3_600_000;
const RESTART_WAIT_MS = 60_000; // a request waits at most this long for a restart
const RESTART_COOLDOWN_MS = 2 * 60_000; // between automatic attempts at one service
const OLLAMA_POLL_MS = 2000;
const LOG_LINES = 500;
const OLLAMA_URL = 'http://127.0.0.1:11434';
const NEO4J = { host: '127.0.0.1', port: 7687 };

const SERVICES = ['model server', 'ollama', 'voicebox', 'neo4j'];
const RESTARTABLE = new Set(['model server', 'ollama']);
const NAMES = { 'model server': 'The model server', ollama: 'Ollama', voicebox: 'VoiceBox', neo4j: 'The knowledge graph (Neo4j)' };
const PLAIN = { 'model server': 'model server', ollama: 'Ollama', voicebox: 'VoiceBox', neo4j: 'Neo4j' };

// The Start-menu names the notice buttons open (apps.js launch + pickByName), fixed here.
const START_BUTTONS = { voicebox: 'VoiceBox', neo4j: 'Neo4j Desktop' };

const DOWN_TEXT = {
  voicebox: "VoiceBox stopped, so I can't speak right now. Text replies still work.",
  neo4j: "The knowledge graph (Neo4j) is off; I can't search your files or email history until it's started.",
};
const UP_TEXT = {
  'model server': 'The model server is back.', ollama: 'Ollama is back.', voicebox: 'VoiceBox is back.', neo4j: 'The knowledge graph (Neo4j) is back.',
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const oneLine = (text) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);

function span(ms) {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** Which service a failed chat request points at, or null (a plain model error is none of these). */
function serviceForError(message) {
  const text = String(message || '');
  if (/ollama|11434/i.test(text)) return 'ollama';
  if (/Server returned 5\d\d/i.test(text) && /refused|connect/i.test(text)) return 'ollama';
  if (/fetch failed|ECONNREFUSED|ECONNRESET|socket hang up|terminated/i.test(text)) return 'model server';
  return null;
}

/** Runs one fixed command and resolves to its stdout, or null when it fails, is missing or times out. */
function capture(spawnImpl, command, args, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(command, args, { windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => { child.kill?.(); resolve(null); }, timeoutMs);
    child.stdout?.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); });
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? out : null); });
  });
}

/** A TCP connect, closed at once; true when something accepts it. No credentials involved. */
function tcpOpen(connect, { host, port }, timeoutMs = CHECK_TIMEOUT_MS) {
  return new Promise((resolve) => {
    let socket;
    let finished = false;
    let timer;
    const end = (ok) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try { socket?.destroy(); } catch { /* already closed */ }
      resolve(ok);
    };
    try {
      socket = connect({ host, port });
    } catch {
      end(false);
      return;
    }
    timer = setTimeout(() => end(false), timeoutMs);
    socket.once('connect', () => end(true));
    socket.once('error', () => end(false));
  });
}

/**
 * @param {object} deps  everything outside this file, so tests fake the clock, network and processes
 * @param {string} deps.baseUrl  the model server (jarvis.BASE_URL)
 * @param {string} deps.voiceboxUrl
 * @param {() => object} deps.readSettings
 * @param {{ running(): string[] }} deps.games
 * @param {(onLog: Function) => Promise<void>} deps.ensureServer
 * @param {() => void} deps.stopServer  stops the server Jarvis itself started (a hung one), never anyone else's
 * @param {(text: string, extra?: object) => void} deps.notify  one silent notice (PC + phone)
 * @param {(name: string) => Promise<unknown>} deps.launchApp  opens a Start-menu app by fixed name
 * @param {string} [deps.logFile]
 */
function createHealth(deps) {
  const {
    baseUrl, voiceboxUrl, readSettings, games, ensureServer, stopServer, notify, launchApp, logFile,
    fetchImpl = fetch, connect = net.connect, spawnImpl = spawn, now = Date.now,
    exists = fs.existsSync, readFile = (f) => fs.readFileSync(f, 'utf8'), writeFile = (f, t) => fs.writeFileSync(f, t),
    wait = sleep, setTimer = setInterval, clearTimer = clearInterval, onLog = () => {},
  } = deps;

  const born = now();
  let quietUntil = born + QUIET_MS;
  const state = Object.fromEntries(SERVICES.map((name) => [name, {
    state: 'unknown', fails: 0, since: born, announced: false, capNoticed: false, lastAttempt: 0, restarts: [],
  }]));
  const inflight = new Map();
  let timer = null;
  let ticking = false;

  const quiet = () => now() < quietUntil;
  const gaming = () => games.running().length > 0;

  function log(service, event) {
    if (!logFile) return;
    try {
      const line = `${new Date(now()).toISOString()} ${service} ${event}`;
      let lines = [];
      try { lines = readFile(logFile).split('\n').filter(Boolean); } catch { /* first line */ }
      writeFile(logFile, `${[...lines, line].slice(-LOG_LINES).join('\n')}\n`);
    } catch { /* the log is a convenience, never a failure */ }
  }

  function say(text, extra) {
    if (quiet()) return;
    try { notify(text, extra); } catch { /* a broken notice path must not stop checks */ }
  }

  // ---------- checks ----------

  async function httpOk(url) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(CHECK_TIMEOUT_MS) });
      res.body?.cancel?.().catch?.(() => {});
      return Boolean(res.ok);
    } catch {
      return false;
    }
  }

  const probes = {
    'model server': () => httpOk(`${baseUrl}/v1/models`),
    ollama: () => httpOk(`${OLLAMA_URL}/api/version`),
    voicebox: () => httpOk(`${voiceboxUrl}/models/status`),
    neo4j: () => tcpOpen(connect, NEO4J),
  };
  const check = (name) => probes[name]().catch(() => false);

  // ---------- Ollama (the user's own app) ----------

  async function ollamaAppPath() {
    const set = readSettings().ollamaAppPath;
    if (set !== undefined && set !== '') {
      return typeof set === 'string' && /\.exe$/i.test(set) && exists(set) ? set : null;
    }
    const found = await capture(spawnImpl, 'where.exe', ['ollama']);
    const first = (found || '').split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (!first) return null;
    const app = path.join(path.dirname(first), 'ollama app.exe');
    return exists(app) ? app : null;
  }

  /** @returns {Promise<'unknown'|'running'|'none'>} whether any Ollama process exists */
  async function ollamaProcesses() {
    const list = await capture(spawnImpl, 'tasklist', ['/NH', '/FO', 'CSV']);
    if (list === null) return 'unknown';
    return /"ollama app\.exe"|"ollama\.exe"/i.test(list) ? 'running' : 'none';
  }

  // ---------- what to do about a service that is down ----------

  function restartsThisHour(name) {
    const cutoff = now() - HOUR_MS;
    state[name].restarts = state[name].restarts.filter((t) => t > cutoff);
    return state[name].restarts.length;
  }

  /** @returns {Promise<{ action: 'restart'|'wait', text: string, appPath?: string }>} */
  async function plan(name) {
    if (!RESTARTABLE.has(name)) return { action: 'wait', text: DOWN_TEXT[name] };
    if (gaming()) return { action: 'wait', text: `${NAMES[name]} stopped. A game is running, so I am leaving it alone for now.` };
    if (restartsThisHour(name) >= MAX_RESTARTS_PER_HOUR) return { action: 'wait', text: `${NAMES[name]} keeps stopping. Check the Jarvis log.` };
    if (name === 'model server') return { action: 'restart', text: 'The model server stopped; I am restarting it.' };
    return ollamaDecision();
  }

  /** Ollama may be started only when none of its processes runs and its app can be found. */
  async function ollamaDecision() {
    const processes = await ollamaProcesses();
    if (processes === 'unknown') return { action: 'wait', text: 'Ollama stopped answering. I could not check whether it is running, so I did not restart it.' };
    if (processes === 'running') return { action: 'wait', text: 'Ollama is running but not answering. Quit it from the tray and start it again.' };
    const appPath = await ollamaAppPath();
    if (!appPath) return { action: 'wait', text: "Ollama stopped and I can't find its app to start it. Start it yourself." };
    return { action: 'restart', text: 'Ollama stopped; I am restarting it.', appPath };
  }

  async function startModelServer() {
    stopServer(); // a hung server of ours would keep the port; a server someone else started is not touched
    await Promise.race([
      ensureServer((line) => onLog(line)),
      wait(RESTART_WAIT_MS).then(() => { throw new Error('it did not answer within a minute'); }),
    ]);
  }

  async function startOllama() {
    const p = await ollamaDecision(); // looked at again right before launching
    if (p.action !== 'restart') throw new Error(p.text);
    const child = spawnImpl(p.appPath, [], { detached: true, stdio: 'ignore', windowsHide: false });
    child.on?.('error', () => {});
    child.unref?.();
    for (let waited = 0; waited < RESTART_WAIT_MS; waited += OLLAMA_POLL_MS) {
      await wait(OLLAMA_POLL_MS);
      if (await check('ollama')) return;
    }
    throw new Error('it did not answer within a minute');
  }

  async function doRestart(name, force) {
    const s = state[name];
    if (gaming()) { log(name, 'restart skipped game running'); return { ok: false, attempted: false, reason: 'a game is running' }; }
    if (!force && restartsThisHour(name) >= MAX_RESTARTS_PER_HOUR) return { ok: false, attempted: false, reason: 'cap' };
    s.restarts.push(now());
    s.lastAttempt = now();
    try {
      await (name === 'model server' ? startModelServer() : startOllama());
    } catch (err) {
      log(name, `restart failed ${oneLine(err.message)}`);
      return { ok: false, attempted: true, reason: oneLine(err.message) };
    }
    log(name, 'restart ok');
    await apply(name, await check(name));
    return { ok: true, attempted: true, reason: '' };
  }

  /** One restart per service at a time; callers share it. Only the two allowed services. */
  function restart(name, { force = false } = {}) {
    if (!RESTARTABLE.has(name)) return Promise.resolve({ ok: false, attempted: false, reason: 'not allowed' });
    if (!inflight.has(name)) inflight.set(name, doRestart(name, force).finally(() => inflight.delete(name)));
    return inflight.get(name);
  }

  async function handleDown(name) {
    const s = state[name];
    const p = await plan(name);
    if (!s.announced) {
      s.announced = true;
      say(p.text, START_BUTTONS[name] ? { action: name } : undefined);
    }
    if (p.action !== 'restart' || inflight.has(name) || now() - s.lastAttempt < RESTART_COOLDOWN_MS) {
      if (p.action === 'wait' && !s.capNoticed && /keeps stopping/.test(p.text)) { s.capNoticed = true; say(p.text); }
      return;
    }
    restart(name).then((r) => {
      if (!r.ok && r.attempted) say(`I could not restart ${PLAIN[name]}: ${r.reason}.`);
    }).catch(() => {});
  }

  // ---------- state machine ----------

  async function apply(name, ok) {
    const s = state[name];
    if (ok) {
      s.fails = 0;
      if (s.state === 'down') {
        log(name, 'up');
        s.capNoticed = false;
        if (s.announced) { s.announced = false; say(UP_TEXT[name]); }
      }
      if (s.state !== 'up') { s.state = 'up'; s.since = now(); }
      return;
    }
    s.fails += 1;
    if (s.state !== 'down' && s.fails >= FAILS_TO_GO_DOWN) {
      s.state = 'down';
      s.since = now();
      log(name, 'down');
    }
    if (s.state === 'down' && !quiet()) await handleDown(name);
  }

  /** One round: all checks in parallel, then the state changes. */
  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const results = await Promise.all(SERVICES.map((name) => check(name)));
      for (let i = 0; i < SERVICES.length; i += 1) await apply(SERVICES[i], results[i]);
    } finally {
      ticking = false;
    }
  }

  return {
    SERVICES,
    tick,
    idle: () => Promise.all([...inflight.values()]),
    start() {
      if (timer) return;
      quietUntil = now() + QUIET_MS;
      tick().catch(() => {});
      timer = setTimer(() => tick().catch(() => {}), CHECK_EVERY_MS);
      timer.unref?.();
    },
    stop() {
      if (timer) clearTimer(timer);
      timer = null;
    },
    /** The PC woke up: services take a while to come back, so stay quiet again. */
    resume() {
      quietUntil = now() + QUIET_MS;
      for (const s of Object.values(state)) s.fails = 0;
    },
    restart,
    serviceForError,

    /**
     * A chat request failed because this service could not be reached: look now, and restart it if it
     * is down (the 2-failure wait does not apply, someone is waiting).
     * @returns {Promise<{ up: boolean, restarted: boolean, message: string }>}
     */
    async checkNow(name) {
      if (!RESTARTABLE.has(name)) return { up: await check(name), restarted: false, message: '' };
      if (await check(name)) {
        await apply(name, true);
        return { up: true, restarted: false, message: '' };
      }
      const s = state[name];
      if (s.state !== 'down') { s.state = 'down'; s.since = now(); s.fails = FAILS_TO_GO_DOWN; log(name, 'down'); }
      const label = PLAIN[name];
      const r = await restart(name);
      if (r.ok) return { up: true, restarted: true, message: '' };
      if (!r.attempted) {
        const why = r.reason === 'cap' ? `The ${label} keeps stopping. Check the Jarvis log.` : `The ${label} is not answering, and ${r.reason}, so I did not restart it.`;
        return { up: false, restarted: false, message: why };
      }
      return { up: false, restarted: true, message: `The ${label} had stopped. I restarted it, but it isn't answering yet. Try again in a minute.` };
    },

    /** The restart_service tool: only the two allowed services; the user's own request lifts the hourly cap. */
    async restartByRequest(name) {
      const r = await restart(name, { force: true });
      if (r.ok) return `Restarted the ${PLAIN[name]}; it is answering.`;
      if (!r.attempted) return `Did not restart the ${PLAIN[name]}: ${r.reason}.`;
      return `Tried to restart the ${PLAIN[name]}, but it failed: ${r.reason}.`;
    },

    /** A notice button: opens the app by its fixed name, nothing else. */
    async launchButton(key) {
      if (!Object.hasOwn(START_BUTTONS, key)) throw new Error('Unknown service.');
      await launchApp(START_BUTTONS[key]);
      return { message: `Opened ${START_BUTTONS[key]}.` };
    },

    /** The "Services" section of system_status. */
    describe() {
      const lines = SERVICES.map((name) => {
        const s = state[name];
        const where = s.state === 'unknown' ? 'not checked yet' : `${s.state} for ${span(now() - s.since)}`;
        return `${PLAIN[name]}: ${where}, restarts this hour: ${restartsThisHour(name)}`;
      });
      return ['Services:', ...lines].join('\n');
    },
  };
}

const healthTools = {
  restart_service: {
    label: (a) => `Restarting the ${String(a.service || 'service')}`,
    spec: {
      description: 'Restart the model server (Jarvis\'s own local AI server) or Ollama when the user asks ("restart the model server", '
        + '"restart Ollama"). No other service can be restarted. Refused while a game is running, and Ollama only when none of its '
        + 'processes runs. For "are you OK", "status check" or "is everything running" use system_status instead.',
      parameters: {
        type: 'object',
        properties: { service: { type: 'string', enum: ['model server', 'ollama'] } },
        required: ['service'],
      },
    },
    run: async (a, ctx) => {
      const name = String(a.service || '').toLowerCase();
      if (!RESTARTABLE.has(name)) return 'Only the model server and Ollama can be restarted.';
      if (!ctx.health) return 'The health watchdog is not running.';
      return ctx.health.restartByRequest(name);
    },
  },
};

module.exports = { createHealth, healthTools, serviceForError, tcpOpen, START_BUTTONS, RESTARTABLE, MAX_RESTARTS_PER_HOUR, QUIET_MS };
