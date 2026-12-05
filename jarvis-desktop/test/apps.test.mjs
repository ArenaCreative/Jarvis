import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createAppLauncher, checkLaunchable, checkPackaged } = require('../src/main/apps.js');
const { pickByName } = require('../src/main/monday.js');
const { runTool } = require('../src/main/tools.js');

const COD_ID = '38985CA0.COREBase_5bkah9njm3e9g!codShip';

// A fake Start menu: shortcut files plus the program each one "runs".
function fakeStartMenu() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-apps-'));
  const targets = {
    'Excel.lnk': 'C:\\Program Files\\Microsoft Office\\EXCEL.EXE',
    'OBS Studio.lnk': 'C:\\Program Files\\obs-studio\\bin\\64bit\\obs64.exe',
    'Command Prompt.lnk': 'C:\\Windows\\System32\\cmd.exe',
    'Handy Tool.lnk': 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', // innocent name, shell target
    'Daily Script.lnk': 'C:\\Users\\me\\run.bat',
    'Uninstall Zoom.lnk': 'C:\\Program Files\\Zoom\\uninstall.exe',
    'Registry Editor.lnk': 'C:\\Windows\\regedit.exe',
    'World of Warcraft.lnk': 'C:\\Program Files (x86)\\World of Warcraft\\World of Warcraft Launcher.exe',
    'World of Warcraft Classic.lnk': 'C:\\Program Files (x86)\\World of Warcraft\\World of Warcraft Launcher.exe',
  };
  fs.mkdirSync(path.join(dir, 'Games'));
  for (const name of Object.keys(targets)) fs.writeFileSync(path.join(dir, name.startsWith('World') ? `Games/${name}` : name), '');
  fs.writeFileSync(path.join(dir, 'Steam Game.url'), '[InternetShortcut]\nURL=steam://rungameid/123\n');
  fs.writeFileSync(path.join(dir, 'Sneaky.url'), '[InternetShortcut]\nURL=file:///C:/Users/me/evil.vbs\n');
  const readShortcut = (file) => ({ target: targets[path.basename(file)] });
  return { dir, readShortcut };
}

const PACKAGED = [
  { name: 'Call of Duty®', appId: COD_ID },
  { name: 'Terminal', appId: 'Microsoft.WindowsTerminal_8wekyb3d8bbwe!App' },
  { name: 'Quick Assist', appId: 'MicrosoftCorporationII.QuickAssist_8wekyb3d8bbwe!App' },
  { name: 'Settings', appId: 'windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel' },
  { name: 'Friendly Name', appId: 'Microsoft.PowerShell_8wekyb3d8bbwe!Microsoft.PowerShell' }, // innocent name, blocked package
  { name: 'Weird', appId: 'not an app id' },
];

function launcher({ extraApps = () => ({}), battleNetExe = '' } = {}) {
  const { dir, readShortcut } = fakeStartMenu();
  const opened = [];
  const spawned = [];
  const apps = createAppLauncher({
    dirs: [dir], readShortcut, extraApps, battleNetExe,
    openPath: async (f) => { opened.push(f); return ''; },
    listPackagedApps: async () => PACKAGED,
    spawnDetached: async (file, args) => { spawned.push({ file, args }); },
  });
  return { apps, opened, spawned };
}

test('only safe programs are on the list (by name, real target and package)', async () => {
  const names = (await launcher().apps.list()).map((a) => a.name);
  assert.deepEqual(names, ['Call of Duty®', 'Excel', 'OBS Studio', 'Steam Game', 'World of Warcraft', 'World of Warcraft Classic']);
});

test('a shortcut opens like a double-click', async () => {
  const { apps, opened } = launcher();
  assert.equal(await apps.launch('obs', pickByName), 'OBS Studio');
  assert.equal(path.basename(opened[0]), 'OBS Studio.lnk');
});

test('an Xbox / Store game starts through shell:AppsFolder with its app id', async () => {
  const { apps, spawned, opened } = launcher();
  assert.equal(await apps.launch('call of duty', pickByName), 'Call of Duty®');
  assert.deepEqual(spawned, [{ file: 'explorer.exe', args: [`shell:AppsFolder\\${COD_ID}`] }]);
  assert.equal(opened.length, 0);
});

test('World of Warcraft starts through Battle.net when Battle.net is installed', async () => {
  const fakeBnet = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bnet-')), 'Battle.net.exe');
  fs.writeFileSync(fakeBnet, '');
  const { apps, spawned } = launcher({ battleNetExe: fakeBnet });
  assert.equal(await apps.launch('World of Warcraft', pickByName), 'World of Warcraft (through Battle.net)');
  assert.deepEqual(spawned, [{ file: fakeBnet, args: ['--exec=launch WoW'] }]);
  // Classic keeps its own Start-menu shortcut.
  assert.equal(await apps.launch('World of Warcraft Classic', pickByName), 'World of Warcraft Classic');
});

test('without Battle.net, World of Warcraft falls back to its shortcut', async () => {
  const { apps, opened, spawned } = launcher({ battleNetExe: path.join(os.tmpdir(), 'no-such', 'Battle.net.exe') });
  await apps.launch('World of Warcraft', pickByName);
  assert.equal(spawned.length, 0);
  assert.equal(path.basename(opened[0]), 'World of Warcraft.lnk');
});

test('blocked or unknown apps cannot be opened, and ambiguous names ask which', async () => {
  const { apps, opened, spawned } = launcher();
  for (const name of ['command prompt', 'handy tool', 'terminal', 'quick assist', 'settings', 'friendly name']) {
    await assert.rejects(apps.launch(name, pickByName), /No app called/, name);
  }
  await assert.rejects(apps.launch('world', pickByName), /matches several apps/);
  assert.equal(opened.length + spawned.length, 0);
});

test('extra apps from settings: real absolute paths, same checks, args only for programs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-extra-'));
  const game = path.join(tmp, 'MyGame.exe');
  const shell = path.join(tmp, 'pwsh.exe');
  const link = path.join(tmp, 'Thing.lnk');
  for (const f of [game, shell, link]) fs.writeFileSync(f, '');
  const extraApps = () => ({
    'My Game': game,
    'My Game Windowed': { path: game, args: ['-windowed'] },
    'Shell Helper': shell,
    'Link With Args': { path: link, args: ['-x'] },
    Missing: path.join(tmp, 'nope.exe'),
    Relative: 'game.exe',
    'Too Many Args': { path: game, args: Array(9).fill('-a') },
  });
  const { apps, spawned } = launcher({ extraApps });
  const names = (await apps.list()).map((a) => a.name);
  assert.ok(names.includes('My Game') && names.includes('My Game Windowed'));
  for (const bad of ['Shell Helper', 'Link With Args', 'Missing', 'Relative', 'Too Many Args']) assert.ok(!names.includes(bad), bad);
  await apps.launch('my game windowed', pickByName);
  assert.deepEqual(spawned, [{ file: game, args: ['-windowed'] }]);
});

test('checkLaunchable and checkPackaged explain why something is refused', () => {
  const read = () => ({ target: 'C:\\Windows\\System32\\mmc.exe' });
  assert.equal(checkLaunchable('Computer Management', 'x.lnk', read), 'blocked name');
  assert.equal(checkLaunchable('Disk Thing', 'x.lnk', read), 'blocked program');
  assert.equal(checkLaunchable('Notes', 'notes.txt', read), 'not a program or shortcut');
  const game = () => ({ target: 'C:\\Games\\RevolutionIdle.exe' });
  assert.equal(checkLaunchable('Revolution Idle', 'x.lnk', game), null, 'a game with "Idle" in its name is fine');
  assert.equal(checkLaunchable('IDLE (Python 3.14)', 'x.lnk', game), 'blocked name');
  assert.equal(checkLaunchable('Control Panel', 'x.lnk', () => ({})), 'blocked name');
  assert.equal(checkPackaged('Call of Duty®', COD_ID), null);
  assert.equal(checkPackaged('Windows Security', 'Microsoft.SecHealthUI_8wekyb3d8bbwe!SecHealthUI'), 'blocked name');
  assert.equal(checkPackaged('Nice', 'Microsoft.DesktopAppInstaller_8wekyb3d8bbwe!winget'), 'blocked package');
});

test('the launch_app tool reports what it opened, or a readable error', async () => {
  const { apps } = launcher();
  assert.deepEqual(await runTool('launch_app', JSON.stringify({ name: 'excel' }), { apps }), { label: 'Opening excel', result: 'Opened Excel.' });
  const refused = await runTool('launch_app', JSON.stringify({ name: 'powershell' }), { apps });
  assert.match(refused.result, /Tool error: No app called "powershell"/);
});
