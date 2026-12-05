'use strict';

// Game detection (G1 of docs/plans/2026-12-01-gaming-mode.md). One long-running PowerShell child
// (games.ps1, fixed arguments) prints the process list whenever it changes; matching happens here.
// On the first game start every model Ollama holds is unloaded so the game gets the GPU memory.
// Nothing here is given a name or path by the model.

const { spawn } = require('node:child_process');
const path = require('node:path');
const { BATTLENET_GAMES } = require('./apps');

const OLLAMA_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const SCRIPT = path.join(__dirname, 'games.ps1');
const POWERSHELL_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT];
const UNLOAD_TIMEOUT_MS = 3000;
const RESTART_AFTER_MS = 60_000;
const EXE_NAME = /^[\w .()-]{1,80}\.exe$/;
const GB = 1024 ** 3;

const LIBRARY_ROOTS = [
  '\\steamapps\\common\\', '\\xboxgames\\', '\\epic games\\', '\\riot games\\',
  ...Object.keys(BATTLENET_GAMES).map((name) => `\\${name.toLowerCase()}\\`),
];
// Launchers and helpers that live in game folders but are not the game. * matches anything.
const NOT_GAMES = ['steam.exe', 'steamwebhelper.exe', 'epicgameslauncher.exe', 'battle.net.exe', 'agent.exe',
  'riotclientservices.exe', 'crashreport*.exe', 'unitycrashhandler*.exe', '*launcher*.exe', 'vc_redist*.exe'];

const wildcard = (pattern) => new RegExp(`^${pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
const NOT_GAME_RULES = NOT_GAMES.map(wildcard);

/** True when the executable at filePath is a game: in a library folder or listed in settings.games. */
function isGamePath(filePath, settings = {}) {
  const full = String(filePath || '').replace(/\//g, '\\').toLowerCase();
  const exe = full.slice(full.lastIndexOf('\\') + 1);
  if (!EXE_NAME.test(exe)) return false;
  const lower = (list) => (Array.isArray(list) ? list : []).map((n) => String(n).toLowerCase());
  if (lower(settings.notGames).includes(exe) || NOT_GAME_RULES.some((r) => r.test(exe))) return false;
  return lower(settings.games).includes(exe) || LIBRARY_ROOTS.some((root) => full.includes(root));
}

/** One snapshot line from games.ps1 ('["name.exe|C:\\path.exe", …]') → Map exe name → path of the games in it. */
function gamesIn(line, settings) {
  let list;
  try {
    list = JSON.parse(line);
  } catch {
    return null; // a partial or foreign line: keep the previous state
  }
  if (!Array.isArray(list)) return null;
  const found = new Map();
  for (const entry of list) {
    const filePath = String(entry).slice(String(entry).indexOf('|') + 1);
    if (!isGamePath(filePath, settings)) continue;
    found.set(filePath.slice(filePath.lastIndexOf('\\') + 1), filePath);
  }
  return found;
}

/** Unloads every model Ollama holds, or only `only` (a model name) when given. Resolves { freedBytes, unloaded, failed }; never throws. */
async function unloadModels({ fetchImpl = fetch, baseUrl = OLLAMA_URL, only } = {}) {
  const result = { freedBytes: 0, unloaded: [], failed: [] };
  let models;
  try {
    const res = await fetchImpl(`${baseUrl}/api/ps`, { signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    models = ((await res.json()).models || []).filter((m) => only === undefined || m.name === only || m.model === only);
  } catch (err) {
    result.failed.push(`list: ${err.message}`);
    return result;
  }
  await Promise.all(models.map(async (m) => {
    try {
      const res = await fetchImpl(`${baseUrl}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: m.name, keep_alive: 0 }),
        signal: AbortSignal.timeout(UNLOAD_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      result.unloaded.push(m.name);
      result.freedBytes += Number(m.size_vram) || 0;
    } catch (err) {
      result.failed.push(`${m.name}: ${err.message}`);
    }
  }));
  return result;
}

/** Frees the GPU memory of one model (the title-bar Unload button) and says what happened in one line. */
async function unloadOne(name, deps = {}) {
  const { freedBytes, unloaded, failed } = await unloadModels({ ...deps, only: name });
  if (failed.length) return `Could not unload ${name}: ${failed.join('; ').slice(0, 200)}.`;
  if (!unloaded.length) return `${name} is not loaded in Ollama, so there is nothing to free.`;
  return `Unloaded ${name}. Freed ${(freedBytes / GB).toFixed(1)} GB of GPU memory. It reloads on the next request.`;
}

/**
 * @param {{ readSettings: () => object, onNotice?: (text: string) => void, spawnImpl?: Function,
 *   unload?: () => Promise<{freedBytes:number,unloaded:string[],failed:string[]}>, restartMs?: number }} deps
 */
function createGames({ readSettings, onNotice = () => {}, spawnImpl = spawn, unload = unloadModels, restartMs = RESTART_AFTER_MS, platform = process.platform }) {
  let child = null;
  let stopped = true;
  let retry = null;
  let buffer = '';
  let current = new Map();
  const listeners = { start: [], stop: [] };
  const emit = (event, game) => listeners[event].forEach((fn) => fn(game));

  async function freeModels(game) {
    const { freedBytes, unloaded, failed } = await unload();
    if (failed.length) onNotice(`Game detected (${game}). Could not free every model: ${failed.join('; ').slice(0, 200)}.`);
    else if (unloaded.length) onNotice(`Game detected (${game}). Freed ${(freedBytes / GB).toFixed(1)} GB of GPU memory.`);
  }

  function update(next) {
    const before = current;
    current = next;
    for (const [name] of before) if (!next.has(name)) emit('stop', name);
    let first = before.size === 0; // several games appearing together unload once
    for (const [name] of next) {
      if (before.has(name)) continue;
      emit('start', name);
      if (first) freeModels(name).catch((err) => onNotice(`Game detected (${name}). Freeing GPU memory failed: ${err.message}.`));
      first = false;
    }
  }

  function onLine(line) {
    const settings = readSettings();
    if (settings.gamingMode === false) return; // switched off: nothing is unloaded, nothing reported
    const games = gamesIn(line, settings);
    if (games) update(games);
  }

  function spawnChild() {
    try {
      child = spawnImpl('powershell.exe', POWERSHELL_ARGS, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      child = null;
      return;
    }
    const mine = child;
    mine.stdout.on('data', (chunk) => {
      buffer += chunk;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) onLine(line);
      }
    });
    const gone = () => {
      if (child === mine) child = null;
      buffer = '';
      if (!stopped && !retry) retry = setTimeout(() => { retry = null; if (!stopped && !child) spawnChild(); }, restartMs);
    };
    mine.on('error', gone);
    mine.on('exit', gone);
  }

  return {
    start() {
      if (!stopped || readSettings().gamingMode === false || platform !== 'win32') return; // game detection is Windows only
      stopped = false;
      spawnChild();
    },
    /** Kills the PowerShell child (Jarvis quitting). */
    stop() {
      stopped = true;
      clearTimeout(retry);
      retry = null;
      child?.kill();
      child = null;
      current = new Map();
    },
    running: () => [...current.keys()],
    on(event, fn) { listeners[event]?.push(fn); },
  };
}

module.exports = { EXE_NAME, createGames, isGamePath, gamesIn, unloadModels, unloadOne, LIBRARY_ROOTS, NOT_GAMES, POWERSHELL_ARGS };
