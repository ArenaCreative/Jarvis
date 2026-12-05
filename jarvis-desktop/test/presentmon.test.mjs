import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createPresentMon, createCsvReader, fpsStats, presentMonArgs, findPresentMon, wingetCandidates, INSTALL_HINT, ACCESS_HINT, SESSION,
} = require('../src/main/presentmon.js');
const { createPerfStats } = require('../src/main/perf-stats.js');

const frames = (...mss) => mss.map((ms, i) => ({ at: 1000 - i, ms }));

test('CSV header detection works for both column names, wherever the column is', () => {
  for (const [header, row, want] of [
    ['Application,ProcessID,FrameTime,CPUStartTime', 'Wow.exe,12,16.7,5', 16.7],
    ['Application,MsBetweenPresents,ProcessID', 'Wow.exe,8.3,12', 8.3],
  ]) {
    const got = [];
    const feed = createCsvReader((ms) => got.push(ms));
    feed(`${header}\r\n${row}\r\n`);
    assert.deepEqual(got, [want], header);
  }
});

test('a header without a frame-time column yields no frames; junk rows are skipped', () => {
  const got = [];
  const feed = createCsvReader((ms) => got.push(ms));
  feed('Application,ProcessID\r\nWow.exe,12\r\n');
  assert.deepEqual(got, []);
  const again = [];
  const feed2 = createCsvReader((ms) => again.push(ms));
  feed2('Application,FrameTime\r\nWow.exe,abc\r\nWow.exe,0\r\nWow.exe,-3\r\nWow.exe,10\r\n');
  assert.deepEqual(again, [10]);
});

test('a CSV line split across chunks is read once, whole', () => {
  const got = [];
  const feed = createCsvReader((ms) => got.push(ms));
  feed('Application,FrameT');
  feed('ime\r\nWow.exe,16.');
  assert.deepEqual(got, []);
  feed('7\r\nWow.exe,8\r\nWow.exe,4');
  feed('\r\n');
  assert.deepEqual(got, [16.7, 8, 4]);
});

test('FPS is frames over summed frame time; the 1% low is the 99th percentile frame time', () => {
  const sixty = frames(...Array(60).fill(1000 / 60));
  assert.equal(Math.round(fpsStats(sixty, 1000).fps), 60);
  // 98 frames at 10 ms and two at 50 ms: the 99th percentile of 100 sorted frames is a 50 ms frame.
  const mixed = frames(...Array(98).fill(10), 50, 50);
  assert.equal(fpsStats(mixed, 1000).fpsLow, 20);
  assert.equal(fpsStats(frames(10, 10, 10, 10), 1000).fpsLow, 100);
  assert.equal(fpsStats([], 1000).fps, 0);
});

test('only the last second counts for FPS and the last 5 s for the 1% low', () => {
  const old = [{ at: 0, ms: 100 }, { at: 4500, ms: 100 }];
  const fresh = [{ at: 5400, ms: 10 }, { at: 5500, ms: 10 }];
  const s = fpsStats([...old, ...fresh], 5600);
  assert.equal(s.fps, 100, 'two 10 ms frames in the last second');
  assert.equal(s.fpsLow, 10, 'the 4500 ms frame is 1100 ms old (outside the second) but inside 5 s: worst is 100 ms');
});

test('the command line is fixed and takes only a validated exe name', () => {
  assert.deepEqual(presentMonArgs('Wow.exe'), ['--process_name', 'Wow.exe', '--output_stdout', '--no_console_stats',
    '--stop_existing_session', '--session_name', SESSION, '--terminate_on_proc_exit']);
  for (const bad of ['Wow.exe --evil', 'a;b.exe', '..\\x.exe', '', 'noext']) assert.throws(() => presentMonArgs(bad), /valid game exe/);
});

test('findPresentMon: settings first, then PATH, then WinGet; otherwise the install hint', async () => {
  const exists = (f) => f.endsWith('presentmon.exe');
  assert.equal(await findPresentMon({ configured: 'D:\\t\\presentmon.exe', exists }), 'D:\\t\\presentmon.exe');
  await assert.rejects(findPresentMon({ configured: 'D:\\t\\evil.exe', exists }), /presentMonPath/);
  assert.equal(await findPresentMon({ configured: '', which: async () => 'C:\\p\\PresentMon.exe', exists: () => true }), 'C:\\p\\PresentMon.exe');
  const env = { LOCALAPPDATA: 'C:\\L' };
  const readdir = () => ['Other', 'Intel.PresentMon.Console_x'];
  assert.match(await findPresentMon({ configured: '', which: async () => '', exists, env, readdir }), /Intel\.PresentMon\.Console_x.presentmon\.exe$/);
  assert.equal(wingetCandidates({ env, readdir: () => { throw new Error('none'); } }).length, 0);
  await assert.rejects(findPresentMon({ configured: '', which: async () => '', exists: () => false, env, readdir: () => [] }), (e) => e.message === INSTALL_HINT);
});

function fakeSpawn() {
  const children = [];
  const impl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    children.push({ cmd, args, opts, child });
    return child;
  };
  return { impl, children };
}
const tick = () => new Promise((r) => setTimeout(r, 5));

function setup(extra = {}) {
  const spawn = fakeSpawn();
  const notices = [];
  const pm = createPresentMon({
    onNotice: (t) => notices.push(t), find: async () => 'C:\\pm\\presentmon.exe', spawnImpl: spawn.impl, ...extra,
  });
  return { pm, spawn, notices };
}

test('PresentMon runs only when the overlay is visible AND a game is running; hide and quit kill it', async () => {
  const { pm, spawn } = setup();
  pm.setGame('Wow.exe');
  await tick();
  assert.equal(spawn.children.length, 0, 'overlay hidden: nothing starts');
  pm.start();
  await tick();
  assert.equal(spawn.children.length, 1);
  assert.equal(spawn.children[0].cmd, 'C:\\pm\\presentmon.exe');
  assert.equal(spawn.children[0].args[1], 'Wow.exe');
  pm.stop();
  assert.equal(spawn.children[0].child.killed, true);
  assert.deepEqual(pm.read(), { fps: null, fpsLow: null });
});

test('no game: nothing runs and read() is null; a game that stops kills the child', async () => {
  const { pm, spawn } = setup();
  pm.start();
  await tick();
  assert.equal(spawn.children.length, 0);
  pm.setGame('Wow.exe');
  await tick();
  pm.setGame(null);
  assert.equal(spawn.children[0].child.killed, true);
  assert.deepEqual(pm.read(), { fps: null, fpsLow: null });
});

test('the tracked game changes: the old child is killed and a new one starts for the new game', async () => {
  const { pm, spawn } = setup();
  pm.start();
  pm.setGame('Wow.exe');
  await tick();
  pm.setGame('Hades.exe');
  await tick();
  assert.equal(spawn.children.length, 2);
  assert.equal(spawn.children[0].child.killed, true);
  assert.equal(spawn.children[1].args[1], 'Hades.exe');
  pm.setGame('Hades.exe');
  await tick();
  assert.equal(spawn.children.length, 2, 'same game again: no restart');
});

test('frames read from stdout become FPS and 1% low', async () => {
  const { pm, spawn } = setup();
  pm.start();
  pm.setGame('Wow.exe');
  await tick();
  const out = spawn.children[0].child.stdout;
  out.emit('data', 'Application,FrameTime\r\n');
  out.emit('data', `${Array(50).fill('Wow.exe,20').join('\r\n')}\r\n`);
  const { fps, fpsLow } = pm.read();
  assert.equal(Math.round(fps), 50);
  assert.equal(Math.round(fpsLow), 50);
});

test('a game name that fails validation is ignored', async () => {
  const { pm, spawn } = setup();
  pm.start();
  pm.setGame('bad;name.exe');
  await tick();
  assert.equal(spawn.children.length, 0);
});

test('missing PresentMon: one notice with the install steps, no retry loop', async () => {
  const { pm, spawn, notices } = setup({ find: async () => { throw new Error(INSTALL_HINT); } });
  pm.start();
  pm.setGame('Wow.exe');
  await tick();
  pm.setGame('Hades.exe');
  await tick();
  assert.deepEqual(notices, [INSTALL_HINT]);
  assert.ok(!INSTALL_HINT.includes('!'));
  assert.equal(spawn.children.length, 0);
  assert.deepEqual(pm.read(), { fps: null, fpsLow: null });
});

test('access denied: one notice naming the Performance Log Users group, FPS stays empty', async () => {
  const { pm, spawn, notices } = setup();
  pm.start();
  pm.setGame('Wow.exe');
  await tick();
  const { child } = spawn.children[0];
  // The real stderr text captured from PresentMon 2.6.0 without the group (exit code 6).
  child.stderr.emit('data', 'error: failed to start trace session: access denied.\r\n       PresentMon requires either administrative privileges or to be run by a user in the\r\n       "Performance Log Users" user group.');
  child.emit('exit', 6);
  assert.deepEqual(notices, [ACCESS_HINT]);
  assert.match(ACCESS_HINT, /Performance Log Users/);
  assert.deepEqual(pm.read(), { fps: null, fpsLow: null });
  pm.setGame('Hades.exe');
  await tick();
  assert.equal(spawn.children.length, 1, 'not retried after a denial');
  assert.equal(notices.length, 1, 'said once per app run');
});

test('the game closing normally (exit 0) clears FPS without a notice', async () => {
  const { pm, spawn, notices } = setup();
  pm.start();
  pm.setGame('Wow.exe');
  await tick();
  spawn.children[0].child.emit('exit', 0);
  assert.deepEqual(notices, []);
  assert.deepEqual(pm.read(), { fps: null, fpsLow: null });
});

test('a find() that finishes after hide does not start a child', async () => {
  let release;
  const { pm, spawn } = setup({ find: () => new Promise((r) => { release = () => r('C:\\pm\\presentmon.exe'); }) });
  pm.start();
  pm.setGame('Wow.exe');
  pm.stop();
  release();
  await tick();
  assert.equal(spawn.children.length, 0);
});

test('the sampler pushes rounded fps and starts and stops PresentMon with the overlay', async () => {
  const calls = [];
  const pushed = [];
  const presentMon = { start: () => calls.push('start'), stop: () => calls.push('stop'), read: () => ({ fps: 143.6, fpsLow: 97.2 }) };
  const osImpl = { cpus: () => [{ times: { user: 1, sys: 0, idle: 9 } }], totalmem: () => 2 ** 33, freemem: () => 2 ** 32 };
  const stats = createPerfStats({
    push: (s) => pushed.push(s), presentMon, osImpl, tickMs: 5, spawnImpl: () => { throw new Error('no nvidia-smi in tests'); }, retryMs: 10_000,
  });
  stats.start();
  await new Promise((r) => setTimeout(r, 20));
  stats.stop();
  assert.deepEqual(calls, ['start', 'stop']);
  assert.equal(pushed.at(-1).fps, 144);
  assert.equal(pushed.at(-1).fpsLow, 97);
});
