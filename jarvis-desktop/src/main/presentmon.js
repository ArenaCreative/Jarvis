'use strict';

// FPS from PresentMon (G3 of docs/plans/2026-12-01-gaming-mode.md). PresentMon reads Windows' ETW
// present events, so nothing is injected into the game (safe with anti-cheat). One child, fixed
// arguments, only while the performance overlay is visible AND a game is running; the game's exe
// name comes from games.js and must pass EXE_NAME. Jarvis never runs elevated: if the user is not in
// the "Performance Log Users" group, PresentMon says "access denied" and the overlay shows FPS —.
// Version checked: PresentMon 2.6.0 (winget Intel.PresentMon.Console).

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { readSettings } = require('./settings');
const { EXE_NAME } = require('./games');

const SESSION = 'JarvisPerf';
const FRAME_COLUMNS = ['FrameTime', 'MsBetweenPresents']; // 2.x metrics, 1.x metrics
const FPS_WINDOW_MS = 1000;
const LOW_WINDOW_MS = 5000;
const INSTALL_HINT = 'FPS needs PresentMon. Install it with `winget install Intel.PresentMon.Console` (then restart Jarvis), '
  + 'or put the full path to presentmon.exe in settings.json as "presentMonPath".';
const ACCESS_HINT = 'PresentMon is installed but this account may not trace frames yet. In an admin terminal run '
  + '`net localgroup "Performance Log Users" <your Windows user name> /add`, then sign out and back in.';

const isPresentMon = (file) => typeof file === 'string' && path.basename(file).toLowerCase() === 'presentmon.exe';

function wherePresentMon(spawnImpl = spawn) {
  return new Promise((resolve) => {
    const child = spawnImpl('where.exe', ['presentmon'], { windowsHide: true });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(''));
    child.on('close', () => resolve(out.split(/\r?\n/).find((line) => isPresentMon(line.trim()))?.trim() || ''));
  });
}

/** WinGet's packages folder: Intel.PresentMon.Console_*\presentmon.exe. */
function wingetCandidates({ env = process.env, readdir = fs.readdirSync } = {}) {
  const packages = path.join(env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages');
  let names = [];
  try { names = readdir(packages).filter((n) => n.startsWith('Intel.PresentMon')).sort().reverse(); } catch { /* none */ }
  return names.map((n) => path.join(packages, n, 'presentmon.exe'));
}

/** settings.json presentMonPath (user-written), then the PATH, then WinGet's folder. Throws the install hint. */
async function findPresentMon({ configured = readSettings().presentMonPath, which = wherePresentMon, exists = fs.existsSync, env, readdir } = {}) {
  if (process.platform !== 'win32') throw new Error('The FPS overlay needs PresentMon, which is Windows only.');
  if (configured) {
    if (isPresentMon(configured) && exists(configured)) return configured;
    throw new Error(`settings.json presentMonPath ("${String(configured).slice(0, 120)}") is not an existing presentmon.exe.`);
  }
  const onPath = await which();
  if (onPath && exists(onPath)) return onPath;
  const winget = wingetCandidates({ env, readdir }).find((file) => exists(file));
  if (winget) return winget;
  throw new Error(INSTALL_HINT);
}

/** The fixed command line; only a validated exe name goes in. */
function presentMonArgs(game) {
  if (!EXE_NAME.test(String(game))) throw new Error('Not a valid game exe name');
  return ['--process_name', game, '--output_stdout', '--no_console_stats', '--stop_existing_session',
    '--session_name', SESSION, '--terminate_on_proc_exit'];
}

/**
 * Reads PresentMon's CSV: the header line names the columns (never fixed positions), later lines are frames.
 * onFrame(ms) gets each frame time in milliseconds. A line split across chunks is completed by the next chunk.
 */
function createCsvReader(onFrame) {
  let rest = '';
  let column = -1;
  const handle = (line) => {
    const cells = line.split(',');
    if (column < 0) {
      for (const name of FRAME_COLUMNS) {
        const i = cells.indexOf(name);
        if (i >= 0) { column = i; return; }
      }
      return; // not the header yet (or a column set without frame times)
    }
    const ms = Number(cells[column]);
    if (Number.isFinite(ms) && ms > 0) onFrame(ms);
  };
  return (chunk) => {
    rest += chunk;
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i).trim();
      rest = rest.slice(i + 1);
      if (line) handle(line);
    }
  };
}

/**
 * FPS of the last second and the 1% low of the last 5 s, from frames [{ at, ms }].
 * FPS = frames / sum of frame times * 1000; 1% low = FPS at the 99th percentile frame time.
 */
function fpsStats(frames, now) {
  const recent = frames.filter((f) => now - f.at <= FPS_WINDOW_MS);
  const total = recent.reduce((sum, f) => sum + f.ms, 0);
  const fps = recent.length && total > 0 ? (recent.length / total) * 1000 : 0;
  const window = frames.filter((f) => now - f.at <= LOW_WINDOW_MS).map((f) => f.ms).sort((a, b) => a - b);
  const worst = window.length ? window[Math.min(window.length - 1, Math.ceil(window.length * 0.99) - 1)] : 0;
  return { fps, fpsLow: worst > 0 ? 1000 / worst : 0 };
}

/**
 * @param {{ onNotice?: (text: string) => void, find?: Function, spawnImpl?: Function, now?: () => number }} deps
 */
function createPresentMon({ onNotice = () => {}, find = findPresentMon, spawnImpl = spawn, now = Date.now } = {}) {
  let active = false; // the overlay is visible
  let game = null; // the most recently started game
  let child = null;
  let runningFor = null;
  let blocked = false; // missing or access denied: say so once, then stop trying
  let frames = [];
  let token = 0; // ignores a find() that finished after stop() or a game change

  function kill() {
    token += 1;
    const c = child;
    child = null;
    runningFor = null;
    frames = [];
    c?.kill();
  }

  async function launch(wanted) {
    const mine = ++token;
    let exe;
    try {
      exe = await find();
    } catch (err) {
      blocked = true;
      onNotice(String(err.message).slice(0, 300));
      return;
    }
    if (mine !== token || !active || game !== wanted) return;
    let proc;
    try {
      proc = spawnImpl(exe, presentMonArgs(wanted), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      blocked = true;
      onNotice(`FPS could not start PresentMon: ${err.message}`.slice(0, 300));
      return;
    }
    child = proc;
    runningFor = wanted;
    let stderr = '';
    proc.stdout.on('data', createCsvReader((ms) => {
      const at = now();
      frames.push({ at, ms });
      if (frames.length > 20_000) frames = frames.filter((f) => at - f.at <= LOW_WINDOW_MS);
    }));
    proc.stderr?.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    proc.on('error', (err) => {
      if (child !== proc) return;
      child = null;
      runningFor = null;
      blocked = true;
      onNotice(`FPS could not start PresentMon: ${err.message}`.slice(0, 300));
    });
    proc.on('exit', (code) => {
      if (child !== proc) return; // we killed it ourselves
      child = null;
      runningFor = null;
      frames = [];
      if (code !== 0 && /access denied/i.test(stderr)) {
        blocked = true;
        onNotice(ACCESS_HINT);
      }
    });
  }

  function reconcile() {
    if (!active || !game || blocked) {
      if (child) kill();
      return;
    }
    if (runningFor === game && child) return;
    if (child) kill();
    launch(game);
  }

  return {
    /** The overlay was shown. */
    start() { active = true; reconcile(); },
    /** The overlay was hidden, or Jarvis is quitting: kills PresentMon. */
    stop() { active = false; kill(); },
    /** The tracked game (most recently started), or null when none runs. */
    setGame(name) { game = name && EXE_NAME.test(name) ? name : null; reconcile(); },
    /** { fps, fpsLow } now, or nulls when PresentMon is not measuring. */
    read() {
      if (!child || !runningFor) return { fps: null, fpsLow: null };
      return fpsStats(frames, now());
    },
    isRunning: () => Boolean(child),
  };
}

module.exports = { createPresentMon, createCsvReader, fpsStats, presentMonArgs, findPresentMon, wingetCandidates, INSTALL_HINT, ACCESS_HINT, SESSION };
