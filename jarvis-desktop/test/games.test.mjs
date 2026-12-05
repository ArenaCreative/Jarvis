import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createGames, isGamePath, gamesIn, unloadModels, POWERSHELL_ARGS } = require('../src/main/games.js');
const { reflect } = require('../src/main/reflection.js');

const WOW = 'C:\\Program Files (x86)\\World of Warcraft\\_retail_\\Wow.exe';
const STEAM_GAME = 'D:\\SteamLibrary\\steamapps\\common\\Hades\\Hades.exe';

test('isGamePath: each library root counts, case-insensitively', () => {
  for (const p of [
    STEAM_GAME.toUpperCase(), 'E:\\XboxGames\\Forza\\Content\\Forza.exe', 'C:\\Program Files\\Epic Games\\Fortnite\\Fortnite.exe',
    'C:\\Riot Games\\VALORANT\\live\\Valorant.exe', WOW,
  ]) assert.equal(isGamePath(p), true, p);
  assert.equal(isGamePath('C:\\Windows\\explorer.exe'), false);
  assert.equal(isGamePath('C:\\Users\\me\\AppData\\Local\\Programs\\Slack\\slack.exe'), false);
});

test('isGamePath: launchers and helpers are excluded even inside library folders', () => {
  const inSteam = (exe) => `C:\\Program Files (x86)\\Steam\\steamapps\\common\\Game\\${exe}`;
  for (const exe of ['steam.exe', 'steamwebhelper.exe', 'EpicGamesLauncher.exe', 'Battle.net.exe', 'Agent.exe', 'RiotClientServices.exe',
    'CrashReportClient.exe', 'UnityCrashHandler64.exe', 'MyLauncher.exe', 'vc_redist.x64.exe']) {
    assert.equal(isGamePath(inSteam(exe)), false, exe);
  }
});

test('isGamePath: settings add games anywhere and remove false positives', () => {
  assert.equal(isGamePath('C:\\Tools\\Emu\\Cool Game.exe', {}), false);
  assert.equal(isGamePath('C:\\Tools\\Emu\\Cool Game.exe', { games: ['cool game.EXE'] }), true);
  assert.equal(isGamePath(STEAM_GAME, { notGames: ['HADES.exe'] }), false);
  assert.equal(isGamePath('C:\\Tools\\x.exe', { games: ['x.exe'], notGames: ['x.exe'] }), false, 'notGames wins');
});

test('isGamePath: an exe name that fails the validation is never a game', () => {
  assert.equal(isGamePath('C:\\SteamLibrary\\steamapps\\common\\G\\bad;name.exe'), false);
  assert.equal(isGamePath('C:\\SteamLibrary\\steamapps\\common\\G\\readme.txt'), false);
  assert.equal(isGamePath(`C:\\SteamLibrary\\steamapps\\common\\G\\${'a'.repeat(90)}.exe`), false);
});

test('gamesIn parses a snapshot line, ignores junk, and keeps only games', () => {
  const line = JSON.stringify(['explorer.exe|C:\\Windows\\explorer.exe', `Wow.exe|${WOW}`, `Hades.exe|${STEAM_GAME}`]);
  assert.deepEqual([...gamesIn(line, {}).keys()].sort(), ['Hades.exe', 'Wow.exe']);
  assert.equal(gamesIn('not json', {}), null);
  assert.equal(gamesIn('{"a":1}', {}), null);
});

function fakeSpawn() {
  const children = [];
  const impl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    children.push({ cmd, args, opts, child });
    return child;
  };
  return { impl, children };
}
const snap = (...paths) => `${JSON.stringify(paths.map((p) => `${p.slice(p.lastIndexOf('\\') + 1)}|${p}`))}\n`;

function setup(settings = {}, unload) {
  const spawn = fakeSpawn();
  const notices = [];
  const unloads = [];
  const games = createGames({
    platform: 'win32',
    readSettings: () => settings,
    onNotice: (t) => notices.push(t),
    spawnImpl: spawn.impl,
    unload: unload || (async () => { unloads.push(1); return { freedBytes: 7.0 * 1024 ** 3, unloaded: ['qwen3.5:latest'], failed: [] }; }),
    restartMs: 5,
  });
  const events = [];
  games.on('start', (g) => events.push(`start ${g}`));
  games.on('stop', (g) => events.push(`stop ${g}`));
  return { games, spawn, notices, unloads, events };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

test('the child is started once with fixed arguments and killed on stop', () => {
  const { games, spawn } = setup();
  games.start();
  games.start();
  assert.equal(spawn.children.length, 1);
  assert.equal(spawn.children[0].cmd, 'powershell.exe');
  assert.deepEqual(spawn.children[0].args, POWERSHELL_ARGS);
  assert.match(POWERSHELL_ARGS.at(-1), /games\.ps1$/);
  games.stop();
  assert.equal(spawn.children[0].child.killed, true);
});

test('start and stop events follow the game set; several games at once are tracked', async () => {
  const { games, spawn, events, unloads } = setup();
  games.start();
  const out = spawn.children[0].child.stdout;
  out.emit('data', snap('C:\\Windows\\explorer.exe'));
  assert.deepEqual(games.running(), []);
  out.emit('data', snap(WOW).slice(0, 20)); // a line split across chunks
  out.emit('data', snap(WOW).slice(20));
  out.emit('data', snap(WOW, STEAM_GAME));
  assert.deepEqual(games.running().sort(), ['Hades.exe', 'Wow.exe']);
  out.emit('data', snap(STEAM_GAME));
  out.emit('data', snap());
  await tick();
  assert.deepEqual(events, ['start Wow.exe', 'start Hades.exe', 'stop Wow.exe', 'stop Hades.exe']);
  assert.equal(unloads.length, 1, 'models are unloaded on the first game only');
  assert.deepEqual(games.running(), []);
});

test('one notice says what was freed; nothing loaded means no notice', async () => {
  const a = setup();
  a.games.start();
  a.spawn.children[0].child.stdout.emit('data', snap(WOW));
  await tick();
  assert.deepEqual(a.notices, ['Game detected (Wow.exe). Freed 7.0 GB of GPU memory.']);
  assert.ok(!a.notices[0].includes('!'));

  const b = setup({}, async () => ({ freedBytes: 0, unloaded: [], failed: [] }));
  b.games.start();
  b.spawn.children[0].child.stdout.emit('data', snap(WOW));
  await tick();
  assert.deepEqual(b.notices, []);
});

test('a failed unload is a notice, not a throw; a throwing unload too', async () => {
  const a = setup({}, async () => ({ freedBytes: 0, unloaded: [], failed: ['qwen3.5:latest: HTTP 500'] }));
  a.games.start();
  a.spawn.children[0].child.stdout.emit('data', snap(WOW));
  await tick();
  assert.match(a.notices[0], /Could not free every model: qwen3\.5:latest: HTTP 500/);

  const b = setup({}, async () => { throw new Error('boom'); });
  b.games.start();
  b.spawn.children[0].child.stdout.emit('data', snap(WOW));
  await tick();
  assert.match(b.notices[0], /failed: boom/);
});

test('gamingMode false: the child never starts, and a running one reports nothing', async () => {
  const off = setup({ gamingMode: false });
  off.games.start();
  assert.equal(off.spawn.children.length, 0);

  const settings = {};
  const live = setup(settings);
  live.games.start();
  settings.gamingMode = false;
  live.spawn.children[0].child.stdout.emit('data', snap(WOW));
  await tick();
  assert.deepEqual(live.games.running(), []);
  assert.equal(live.unloads.length, 0);
});

test('a child that exits is restarted later, but not after stop', async () => {
  const a = setup();
  a.games.start();
  a.spawn.children[0].child.emit('exit', 1);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(a.spawn.children.length, 2);
  a.games.stop();
  a.spawn.children[1].child.emit('exit', 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(a.spawn.children.length, 2, 'stopped for good');
});

test('unloadModels unloads EVERY model listed by /api/ps and sums size_vram', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push([url, init?.body]);
    if (url.endsWith('/api/ps')) {
      return { ok: true, json: async () => ({ models: [{ name: 'chat:1', size_vram: 7e9 }, { name: 'embed:1', size_vram: 1e9 }, { name: 'vision:1', size_vram: 2e9 }] }) };
    }
    return { ok: true };
  };
  const r = await unloadModels({ fetchImpl, baseUrl: 'http://x' });
  assert.equal(r.freedBytes, 10e9);
  assert.deepEqual(r.unloaded.sort(), ['chat:1', 'embed:1', 'vision:1']);
  const posts = calls.filter(([u]) => u.endsWith('/api/generate')).map(([, b]) => JSON.parse(b));
  assert.equal(posts.length, 3);
  assert.ok(posts.every((p) => p.keep_alive === 0 && p.model));
});

test('unloadModels records failures instead of throwing', async () => {
  const down = await unloadModels({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  assert.match(down.failed[0], /list: ECONNREFUSED/);
  const partial = await unloadModels({
    fetchImpl: async (url) => (url.endsWith('/api/ps')
      ? { ok: true, json: async () => ({ models: [{ name: 'a', size_vram: 1 }, { name: 'b', size_vram: 2 }] }) }
      : { ok: false, status: 500 }),
  });
  assert.equal(partial.failed.length, 2);
  assert.equal(partial.freedBytes, 0);
});

test('reflection is skipped while a game runs', async () => {
  let asked = false;
  const state = { read: () => ({ reflected: [], pending: [{ text: 'x' }] }) };
  const log = { prune: () => { throw new Error('must not touch the log'); } };
  const r = await reflect({ log, state, memory: {}, ask: async () => { asked = true; return ''; }, paused: () => true });
  assert.equal(r.skipped, true);
  assert.equal(asked, false);
});

test('unloadOne frees only the named model and says so in one line', async () => {
  const { unloadOne } = require('../src/main/games.js');
  const posted = [];
  const fetchImpl = async (url, init) => {
    if (url.endsWith('/api/ps')) return { ok: true, json: async () => ({ models: [{ name: 'chat:1', size_vram: 7 * 1024 ** 3 }, { name: 'embed:1', size_vram: 1e9 }] }) };
    posted.push(JSON.parse(init.body));
    return { ok: true };
  };
  assert.equal(await unloadOne('chat:1', { fetchImpl }), 'Unloaded chat:1. Freed 7.0 GB of GPU memory. It reloads on the next request.');
  assert.deepEqual(posted, [{ model: 'chat:1', keep_alive: 0 }]);
  assert.match(await unloadOne('other:2', { fetchImpl }), /not loaded in Ollama/);
  assert.match(await unloadOne('chat:1', { fetchImpl: async () => { throw new Error('down'); } }), /Could not unload chat:1: list: down/);
});
