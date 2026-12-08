'use strict';

// Where Windows and macOS differ for Jarvis: virtual-environment programs, stopping a process tree, finding
// ffmpeg. Everything takes the platform as a parameter so it can be tested on any computer. Windows results
// are exactly what Jarvis used before this existed.

const path = require('node:path');
const { execFile } = require('node:child_process');

const isWindows = (platform = process.platform) => platform === 'win32';
const isMac = (platform = process.platform) => platform === 'darwin';

/** A program inside a Python virtual environment: Scripts\\name.exe on Windows, bin/name elsewhere. */
function venvBin(venvDir, name, platform = process.platform) {
  return isWindows(platform) ? path.join(venvDir, 'Scripts', `${name}.exe`) : path.join(venvDir, 'bin', name);
}

/** The venv's python: Scripts\\python.exe on Windows, bin/python3 elsewhere. */
function venvPython(venvDir, platform = process.platform) {
  return isWindows(platform) ? path.join(venvDir, 'Scripts', 'python.exe') : path.join(venvDir, 'bin', 'python3');
}

/** Stops a child process and everything it started. */
function killTree(child, { platform = process.platform, spawnImpl = require('node:child_process').spawn } = {}) {
  if (!child || child.pid === undefined) return;
  if (isWindows(platform)) {
    spawnImpl('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* already gone */ }
}

/** Where Homebrew puts things on Apple Silicon and on Intel Macs. */
const MAC_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin'];

/** Absolute paths to try for a command-line tool on macOS or Linux when it is not on the app's PATH. */
function unixCandidates(name) {
  return MAC_BIN_DIRS.map((dir) => path.posix.join(dir, name));
}

/** The first line of `which name`, or '' (macOS and Linux). */
function whichCommand(name, execImpl = execFile) {
  return new Promise((resolve) => {
    execImpl('which', [name], { timeout: 4000 }, (err, out) => resolve(err ? '' : String(out).split(/\r?\n/).find((l) => l.trim())?.trim() || ''));
  });
}

module.exports = { isWindows, isMac, venvBin, venvPython, killTree, unixCandidates, whichCommand, MAC_BIN_DIRS };
