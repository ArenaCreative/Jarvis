'use strict';

// Opening programs for the user ("Jarvis, open Excel", "launch WoW", "start Call
// of Duty"). Jarvis can only pick an app by name from a list built here:
//  - Start-menu shortcuts (.lnk / .url), opened like a double-click;
//  - Store / Xbox app games (packaged apps), started via shell:AppsFolder\<AppID>;
//  - Battle.net games, started through Battle.net (--exec="launch <code>");
//  - extras the user adds to settings.json "apps".
// No paths, arguments or commands come from the model. Shells, script hosts,
// system consoles, security and remote-control tools, installers and
// uninstallers are never on the list, judged by name and by what actually runs.

const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const START_MENU_DIRS = [
  path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
  path.join(process.env.ProgramData || 'C:\\ProgramData', 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
];
const BATTLENET_EXE = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Battle.net', 'Battle.net.exe');
// Battle.net games Jarvis starts through Battle.net (its own "Play" command).
const BATTLENET_GAMES = { 'World of Warcraft': 'WoW' };
const MAX_DEPTH = 4;
const CACHE_MS = 60_000;
const MAX_ARGS = 8;
const MAX_ARG_CHARS = 200;

// Names that are never launchable: shells, admin and security consoles, remote control, installers, docs.
const BLOCKED_NAME = new RegExp([
  'uninst', 'setup', 'install', 'repair', 'reset', 'recovery', 'updater', 'backup',
  'command prompt', 'commandline', '\\bcmd\\b', 'powershell', 'terminal', 'bash', '\\bwsl\\b', 'ubuntu', 'console',
  'python', '^idle\\b', 'pydoc', 'node\\.js', 'registry', '^run$', '^services$', 'task scheduler', 'management', 'control panel',
  '^settings$', 'security', 'defender', 'quick assist', 'remote assistance', 'power automate', 'dev home', '^family$',
  'configuration', 'firewall', 'kernel', 'odbc', 'iscsi', 'administrative', 'component services', 'event viewer',
  'debug', 'readme', 'release notes', 'documentation', 'manual', 'help', 'faq', 'website', 'support', 'reference', 'tutorial',
].join('|'), 'i');

// Programs a shortcut may never run.
const BLOCKED_TARGETS = new Set([
  'cmd.exe', 'powershell.exe', 'powershell_ise.exe', 'pwsh.exe', 'wt.exe', 'windowsterminal.exe', 'conhost.exe',
  'wsl.exe', 'wslg.exe', 'bash.exe', 'sh.exe', 'git-bash.exe', 'mintty.exe',
  'wscript.exe', 'cscript.exe', 'mshta.exe', 'rundll32.exe', 'regsvr32.exe', 'regedit.exe', 'reg.exe',
  'mmc.exe', 'control.exe', 'msconfig.exe', 'schtasks.exe', 'sc.exe', 'msiexec.exe', 'certutil.exe', 'bitsadmin.exe',
  'node.exe', 'python.exe', 'pythonw.exe', 'py.exe', 'pyw.exe', 'quickassist.exe', 'msra.exe', 'mstsc.exe',
]);
// Packaged apps that are never launchable, by package family (in the AppID).
const BLOCKED_PACKAGE = /WindowsTerminal|PowerShell|CanonicalGroup|WSL|DesktopAppInstaller|Python|SecHealthUI|QuickAssist|PowerAutomate|DevHome|immersivecontrolpanel|WindowsBackup/i;
// A packaged app's AppID: PackageFamilyName!AppId.
const PACKAGED_APP_ID = /^[\w.-]+_[a-z0-9]{13}![\w.-]+$/i;
const RUNNABLE_EXT = new Set(['.exe', '.lnk', '.url']);
// .url shortcuts may only open web pages or game launchers.
const ALLOWED_URL_SCHEMES = /^(https?|steam|battlenet|com\.epicgames\.launcher|uplay|origin2?|ea|discord):/i;

function isBlockedTarget(target) {
  if (!target) return false; // advertised shortcut with no plain target: judged by name
  const base = path.basename(target).toLowerCase();
  if (BLOCKED_TARGETS.has(base) || /^python\d|^pythonw\d|^unins|setup|install/i.test(base)) return true;
  return path.extname(base) !== '.exe';
}

function displayName(file) {
  return path.basename(file, path.extname(file)).replace(/\s+/g, ' ').trim();
}

function findShortcuts(dir, depth = 0) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return depth < MAX_DEPTH ? findShortcuts(full, depth + 1) : [];
    return /\.(lnk|url)$/i.test(e.name) ? [full] : [];
  });
}

function urlOfShortcut(file) {
  try {
    return (fs.readFileSync(file, 'utf8').match(/^URL=(.+)$/m)?.[1] ?? '').trim();
  } catch {
    return '';
  }
}

/** Whether a shortcut or program file may be opened: null when it may, else the reason. */
function checkLaunchable(name, file, readShortcut) {
  if (BLOCKED_NAME.test(name)) return 'blocked name';
  const ext = path.extname(file).toLowerCase();
  if (!RUNNABLE_EXT.has(ext)) return 'not a program or shortcut';
  if (ext === '.url') return ALLOWED_URL_SCHEMES.test(urlOfShortcut(file)) ? null : 'link type not allowed';
  if (ext === '.exe') return isBlockedTarget(file) ? 'blocked program' : null;
  let target = '';
  try {
    target = readShortcut(file)?.target || '';
  } catch {
    target = '';
  }
  return isBlockedTarget(target) ? 'blocked program' : null;
}

/** Whether a packaged (Store / Xbox) app may be started: null when it may, else the reason. */
function checkPackaged(name, appId) {
  if (BLOCKED_NAME.test(name)) return 'blocked name';
  if (!PACKAGED_APP_ID.test(appId)) return 'not a packaged app id';
  if (BLOCKED_PACKAGE.test(appId)) return 'blocked package';
  return null;
}

/** A settings.json "apps" value: "C:\\path.exe" or { "path": "...", "args": ["..."] }. Null when invalid. */
function settingsEntry(name, value, readShortcut) {
  const file = typeof value === 'string' ? value : value?.path;
  const args = typeof value === 'string' ? [] : value?.args ?? [];
  if (typeof file !== 'string' || !path.isAbsolute(file) || !fs.existsSync(file)) return null;
  if (!Array.isArray(args) || args.length > MAX_ARGS || args.some((a) => typeof a !== 'string' || a.length > MAX_ARG_CHARS)) return null;
  if (args.length && path.extname(file).toLowerCase() !== '.exe') return null; // arguments only for programs
  if (checkLaunchable(name, file, readShortcut)) return null;
  return args.length ? { name, kind: 'program', file, args } : { name, kind: 'shortcut', file };
}

/** Packaged apps from the Start menu (Get-StartApps), as [{ name, appId }]. */
function listPackagedAppsWithPowerShell() {
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; '
      + 'Get-StartApps | Where-Object { $_.AppID -like "*!*" } | Select-Object Name, AppID | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 15_000, encoding: 'utf8' }, (err, stdout) => {
      if (err) return resolve([]);
      try {
        const parsed = JSON.parse(stdout || '[]');
        resolve((Array.isArray(parsed) ? parsed : [parsed]).map((a) => ({ name: String(a.Name || ''), appId: String(a.AppID || '') })));
      } catch {
        resolve([]);
      }
    });
  });
}

/** Starts a program without waiting for it or tying it to Jarvis. */
function spawnDetachedProcess(file, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

/**
 * @param {{
 *   readShortcut: (file: string) => { target?: string },   // Electron shell.readShortcutLink
 *   openPath: (file: string) => Promise<string>,           // Electron shell.openPath ('' = ok)
 *   extraApps?: () => Record<string, string | { path: string, args?: string[] }>,  // settings.json "apps"
 *   listPackagedApps?: () => Promise<{ name: string, appId: string }[]>,
 *   spawnDetached?: (file: string, args: string[]) => Promise<void>,
 *   battleNetExe?: string, dirs?: string[], now?: () => number,
 * }} deps
 */
function createAppLauncher({
  readShortcut, openPath, extraApps = () => ({}),
  listPackagedApps = listPackagedAppsWithPowerShell, spawnDetached = spawnDetachedProcess,
  battleNetExe = BATTLENET_EXE, dirs = START_MENU_DIRS, now = Date.now,
}) {
  let cache = { at: -Infinity, apps: [] };

  async function scan() {
    const byName = new Map();
    const add = (app, { override = false } = {}) => {
      const key = app.name.toLowerCase();
      if (override || !byName.has(key)) byName.set(key, app);
    };
    for (const file of dirs.flatMap((d) => findShortcuts(d))) {
      const name = displayName(file);
      if (!checkLaunchable(name, file, readShortcut)) add({ name, kind: 'shortcut', file });
    }
    for (const { name, appId } of await listPackagedApps().catch(() => [])) {
      if (name.trim() && !checkPackaged(name, appId)) add({ name: name.trim(), kind: 'packaged', appId });
    }
    if (battleNetExe && fs.existsSync(battleNetExe)) {
      for (const [name, code] of Object.entries(BATTLENET_GAMES)) {
        add({ name, kind: 'program', file: battleNetExe, args: [`--exec=launch ${code}`], via: 'Battle.net' }, { override: true });
      }
    }
    for (const [name, value] of Object.entries(extraApps() || {})) {
      const entry = settingsEntry(name, value, readShortcut);
      if (entry) add(entry, { override: true }); // the user's own entry wins
    }
    return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Launchable apps, rescanned at most once a minute. */
  async function list() {
    if (now() - cache.at > CACHE_MS) cache = { at: now(), apps: await scan() };
    return cache.apps;
  }

  async function start(app) {
    if (app.kind === 'packaged') return spawnDetached('explorer.exe', [`shell:AppsFolder\\${app.appId}`]);
    if (app.kind === 'program') return spawnDetached(app.file, app.args);
    const error = await openPath(app.file);
    if (error) throw new Error(error);
    return undefined;
  }

  /** Opens the app whose name matches; throws a readable error when none or several match. */
  async function launch(query, pickByName) {
    const app = pickByName(await list(), query, 'app');
    try {
      await start(app);
    } catch (err) {
      throw new Error(`Windows could not open ${app.name}: ${err.message}`);
    }
    return app.via ? `${app.name} (through ${app.via})` : app.name;
  }

  return { list, launch };
}

module.exports = { BATTLENET_GAMES, createAppLauncher, checkLaunchable, checkPackaged, isBlockedTarget, START_MENU_DIRS };
