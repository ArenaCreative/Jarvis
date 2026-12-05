// `npm run move-data` (jarvis-desktop): moves Jarvis's private files out of OneDrive into
// ~/.jarvis-data (both projects: jarvis-inbox at the repo root and this one).
// Copy -> verify every file by SHA-256 -> only then delete the originals. Any failure stops
// before anything is deleted. It never prints file contents. Run it with Jarvis closed.

import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** What moves where: a file or a folder per entry. */
export function sources({ projectDir, repoRoot, dataRoot }) {
  return [
    { label: 'inbox .env', from: path.join(repoRoot, '.env'), to: path.join(dataRoot, 'inbox', '.env') },
    { label: 'inbox state', from: path.join(repoRoot, '.jarvis'), to: path.join(dataRoot, 'inbox', 'state') },
    { label: 'desktop .env', from: path.join(projectDir, '.env'), to: path.join(dataRoot, 'desktop', '.env') },
    { label: 'desktop state', from: path.join(projectDir, '.jarvis'), to: path.join(dataRoot, 'desktop', 'state') },
    { label: 'kg-drop', from: path.join(projectDir, 'kg-drop'), to: path.join(dataRoot, 'desktop', 'kg-drop') },
  ];
}

function listFiles(p) {
  if (!fs.existsSync(p)) return [];
  if (!fs.statSync(p).isDirectory()) return [p];
  return fs.readdirSync(p, { withFileTypes: true }).flatMap((e) => listFiles(path.join(p, e.name)));
}

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** Every file to copy: { label, from, to }. Throws if a destination holds DIFFERENT content. */
export function buildPlan(srcs) {
  const files = [];
  const conflicts = [];
  for (const s of srcs) {
    const isDir = fs.existsSync(s.from) && fs.statSync(s.from).isDirectory();
    for (const from of listFiles(s.from)) {
      const to = isDir ? path.join(s.to, path.relative(s.from, from)) : s.to;
      if (fs.existsSync(to) && sha256(to) !== sha256(from)) conflicts.push(to);
      files.push({ label: s.label, from, to });
    }
  }
  if (conflicts.length) {
    throw new Error(`Refusing: ${conflicts.length} file(s) already exist in the new folder with different content:\n  ${conflicts.join('\n  ')}`);
  }
  return files;
}

/** Locks the data root to the current user, SYSTEM and Administrators (no inheritance). */
export async function lockDown(root, user = os.userInfo().username) {
  await execFileAsync('icacls', [root, '/inheritance:r', '/grant:r',
    `${user}:(OI)(CI)F`, 'SYSTEM:(OI)(CI)F', 'Administrators:(OI)(CI)F'], { windowsHide: true });
}

/** PIDs of a running Jarvis app or nightly update. Returns null when the check itself fails. */
export async function runningJarvis() {
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'update_all\\.py' -or "
    + "($_.Name -eq 'electron.exe' -and $_.ExecutablePath -like '*jarvis-desktop*node_modules*electron*') } "
    + '| Select-Object -ExpandProperty ProcessId';
  try {
    const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true });
    return stdout.split(/\s+/).filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Does the whole move. `lock` and `isRunning` are injectable for tests.
 * @returns {Promise<{ moved: Record<string, number>, total: number }>}
 */
export async function moveData({ projectDir, repoRoot, dataRoot, lock = lockDown, isRunning = runningJarvis, copy = fs.copyFileSync, log = () => {} }) {
  const pids = await isRunning();
  if (pids === null) log('Warning: could not check whether Jarvis is running. Make sure it is closed.');
  else if (pids.length) throw new Error('Jarvis (or the nightly update) is running. Close it and run this again.');

  const srcs = sources({ projectDir, repoRoot, dataRoot });
  const plan = buildPlan(srcs);
  if (!plan.length) return { moved: {}, total: 0 };

  fs.mkdirSync(dataRoot, { recursive: true });
  await lock(dataRoot); // before copying, so every new file inherits the lock

  for (const f of plan) {
    fs.mkdirSync(path.dirname(f.to), { recursive: true });
    copy(f.from, f.to);
  }
  const bad = plan.filter((f) => sha256(f.from) !== sha256(f.to));
  if (bad.length) {
    throw new Error(`Copy check failed for ${bad.length} file(s); the originals were left untouched:\n  ${bad.map((f) => f.from).join('\n  ')}`);
  }

  for (const f of plan) fs.unlinkSync(f.from);
  for (const s of srcs) {
    if (fs.existsSync(s.from) && fs.statSync(s.from).isDirectory()) fs.rmSync(s.from, { recursive: true, force: true });
  }
  const moved = {};
  for (const f of plan) moved[f.label] = (moved[f.label] || 0) + 1;
  return { moved, total: plan.length };
}

const CLEANUP = `
Moving the files does not remove copies OneDrive already holds. Please do these yourself:
 1. Empty the OneDrive recycle bin on onedrive.com (deleted files stay there 30 days) and the local Recycle Bin.
 2. Check on onedrive.com that the deleted items (and their version history) are gone.
 3. Rotate what sat in the cloud (it was stored there, not proven leaked):
    - monday.com API token and Clockify API key: regenerate them.
    - Neo4j password: change it in Neo4j Desktop.
    - Google OAuth client secret: reset it in Google Cloud, then run npm run auth,
      npm run jarvis -- calendar-auth and npm run jarvis -- gtasks-auth again.
    - Outlook, Dropbox and Spotify: revoke the old sign-ins (Microsoft account > Apps, Dropbox >
      Connected apps, Spotify > Apps), then ask Jarvis to connect each again.
    Put the new values only in the .env files under the new folder.`;

async function main() {
  const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const dataRoot = process.env.JARVIS_DATA_DIR || path.join(os.homedir(), '.jarvis-data');
  const { moved, total } = await moveData({ projectDir, repoRoot: path.dirname(projectDir), dataRoot, log: console.log });
  if (!total) return console.log('Nothing to move: the old folders are already gone.');
  console.log(`Moved ${total} file(s) to ${dataRoot}:`);
  for (const [label, n] of Object.entries(moved)) console.log(`  ${label}: ${n}`);
  console.log(CLEANUP);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
}
