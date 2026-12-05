'use strict';

// Local desktop actions for recipes (recipes.js): open a link, folder or document,
// clipboard, timers, media keys and the Windows volume. Every input was already checked
// against the recipe schema; these functions check again at the edge (http(s) only,
// existing folder/file, numeric key codes) and never run a shell command built from text.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const FIREFOX = process.env.FIREFOX_EXE || 'C:\\Program Files\\Mozilla Firefox\\firefox.exe';
const MAX_TIMERS = 10;
// Windows virtual-key codes.
const VK = { play_pause: 179, next: 176, previous: 177, mute: 173, volume_down: 174, volume_up: 175 };
const VOLUME_STEP_PERCENT = 2; // one volume key press
const VOLUME_KEY_PRESSES_TO_ZERO = 50;
const OPENABLE_FILES = new Set(['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.csv', '.ppt', '.pptx', '.txt', '.md',
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp3', '.mp4', '.mkv', '.wav']);

/** PowerShell that presses virtual keys; built only from integers. */
function keyScript(presses) {
  const parts = presses
    .filter(([vk, times]) => Number.isInteger(vk) && Number.isInteger(times) && times > 0)
    .map(([vk, times]) => `1..${times} | ForEach-Object { $s.SendKeys([char]${vk}) }`);
  return `$s = New-Object -ComObject WScript.Shell; ${parts.join('; ')}`;
}

/** Key presses that set the volume: all the way down, then up to the nearest 2%. */
function volumePresses(percent) {
  const p = Math.max(0, Math.min(100, Math.round(Number(percent))));
  return [[VK.volume_down, VOLUME_KEY_PRESSES_TO_ZERO], [VK.volume_up, Math.round(p / VOLUME_STEP_PERCENT)]];
}

/**
 * @param {{ shell: Electron.Shell, clipboard: Electron.Clipboard, notify: (title: string, body: string) => void,
 *   send: (channel: string, payload: object) => void, run?: (script: string) => void }} deps
 */
function createDesktopActions({ shell, clipboard, notify, send, run = runPowerShell }) {
  const timers = new Set();

  async function openUrl(url, browser = 'default') {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('only web addresses can be opened');
    if (browser === 'firefox' && fs.existsSync(FIREFOX)) {
      const child = spawn(FIREFOX, ['-new-tab', parsed.href], { detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
      return;
    }
    await shell.openExternal(parsed.href);
  }

  async function openPath(target, kind) {
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      throw new Error(`${target} does not exist`);
    }
    if (kind === 'folder' && !stat.isDirectory()) throw new Error(`${target} is not a folder`);
    if (kind === 'file' && (!stat.isFile() || !OPENABLE_FILES.has(path.extname(target).toLowerCase()))) {
      throw new Error(`${target} is not a document, picture or media file`);
    }
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
  }

  function startTimer(minutes, label) {
    if (timers.size >= MAX_TIMERS) throw new Error(`${MAX_TIMERS} timers are already running`);
    const timer = setTimeout(() => {
      timers.delete(timer);
      const name = label || `${minutes}-minute timer`;
      notify('Jarvis timer', `${name} is done.`);
      send('jarvis:timer', { label: name });
    }, minutes * 60_000);
    timers.add(timer);
  }

  return {
    openUrl,
    openPath,
    startTimer,
    copyText: (text) => clipboard.writeText(String(text)),
    readClipboard: () => clipboard.readText(),
    mediaKey: (key) => {
      if (!(key in VK) || key.startsWith('volume')) throw new Error(`unknown media key ${key}`);
      run(keyScript([[VK[key], 1]]));
    },
    setVolume: (percent) => run(keyScript(volumePresses(percent))),
    /** Timers live in memory: they are lost when Jarvis quits. */
    stopAll: () => { timers.forEach(clearTimeout); timers.clear(); },
  };
}

function runPowerShell(script) {
  const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: 'ignore' });
  child.on('error', () => {});
}

module.exports = { createDesktopActions, keyScript, volumePresses, VK, OPENABLE_FILES };
