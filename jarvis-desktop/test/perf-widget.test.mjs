import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createPerfWidget, cornerPosition, pickArea, SIZE } = require('../src/main/perf-widget.js');
const { createPerfStats, parseGpuLine, createLineBuffer, GPU_ARGS } = require('../src/main/perf-stats.js');
const { cpuPercent } = require('../src/main/system-tools.js');
const { directOverlayRequest } = require('../src/main/agent.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'perf-')), 'perf-widget.json');

test('corner positions use the display work area, including a negative-x secondary display', () => {
  const primary = { x: 0, y: 0, width: 7680, height: 2120 };
  const left = { x: -1920, y: 100, width: 1920, height: 1040 };
  assert.deepEqual(cornerPosition(primary, SIZE, 'top-left'), { x: 16, y: 16 });
  assert.deepEqual(cornerPosition(primary, SIZE, 'top-right'), { x: 7680 - SIZE.width - 16, y: 16 });
  assert.deepEqual(cornerPosition(primary, SIZE, 'bottom-left'), { x: 16, y: 2120 - SIZE.height - 16 });
  assert.deepEqual(cornerPosition(primary, SIZE, 'bottom-right'), { x: 7680 - SIZE.width - 16, y: 2120 - SIZE.height - 16 });
  assert.deepEqual(cornerPosition(left, SIZE, 'top-left'), { x: -1920 + 16, y: 116 });
  assert.deepEqual(cornerPosition(left, SIZE, 'bottom-right'), { x: -SIZE.width - 16, y: 100 + 1040 - SIZE.height - 16 });
  assert.deepEqual(cornerPosition(primary, SIZE, 'nonsense'), { x: 16, y: 16 }, 'unknown corner falls back to top-left');
});

test('pickArea: primary by default, the display under the cursor on request', () => {
  const a = { workArea: { x: 0, y: 0, width: 100, height: 100 } };
  const b = { workArea: { x: -100, y: 0, width: 100, height: 100 } };
  const screen = { getPrimaryDisplay: () => a, getCursorScreenPoint: () => ({ x: -5, y: 5 }), getDisplayNearestPoint: () => b };
  assert.equal(pickArea(screen, 'primary'), a.workArea);
  assert.equal(pickArea(screen, 'cursor'), b.workArea);
});

function fakeElectron() {
  const windows = [];
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.visible = false;
      this.handlers = {};
      this.sent = [];
      this.ignoreMouse = null;
      this.webContents = { isLoading: () => false, setWindowOpenHandler: () => {}, on: () => {}, send: (c, p) => this.sent.push([c, p]) };
      windows.push(this);
    }
    setAlwaysOnTop(on, level) { this.alwaysOnTop = [on, level]; }
    setIgnoreMouseEvents(v) { this.ignoreMouse = v; }
    on(event, fn) { this.handlers[event] = fn; }
    once(event, fn) { this.handlers[event] = fn; }
    loadFile(file) { this.file = file; }
    showInactive() { this.visible = true; }
    show() { throw new Error('the overlay must never take focus'); }
    focus() { throw new Error('the overlay must never take focus'); }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    isDestroyed() { return this.destroyed === true; }
    destroy() { this.destroyed = true; }
  }
  return { BrowserWindow, windows };
}
const DISPLAY = { workArea: { x: 0, y: 0, width: 7680, height: 2120 } };
const screen = { getPrimaryDisplay: () => DISPLAY, getCursorScreenPoint: () => ({ x: 0, y: 0 }), getDisplayNearestPoint: () => DISPLAY };
const settings = (corner = 'top-left') => () => ({ perfWidget: { corner, display: 'primary' } });

test('the overlay is a click-through, non-focusable, always-on-top window; the sampler follows it', () => {
  const { BrowserWindow, windows } = fakeElectron();
  const calls = [];
  const changes = [];
  const w = createPerfWidget({
    BrowserWindow, screen, readSettings: settings('top-right'), stateFile: tmp(), onChange: (v) => changes.push(v),
    stats: { start: () => calls.push('start'), stop: () => calls.push('stop') },
  });
  w.show();
  const win = windows[0];
  assert.equal(win.opts.frame, false);
  assert.equal(win.opts.transparent, true);
  assert.equal(win.opts.focusable, false);
  assert.equal(win.opts.skipTaskbar, true);
  assert.equal(win.opts.webPreferences.sandbox, true);
  assert.match(win.opts.webPreferences.preload, /perf-preload\.js$/);
  assert.match(win.file, /perf-widget\.html$/);
  assert.deepEqual(win.alwaysOnTop, [true, 'screen-saver']);
  assert.equal(win.ignoreMouse, true);
  assert.equal(win.opts.x, 7680 - SIZE.width - 16);
  assert.equal(win.opts.y, 16);
  assert.equal(win.visible, true);
  w.hide();
  assert.deepEqual(calls, ['start', 'stop']);
  assert.deepEqual(changes, [true, false]);
  w.show();
  w.destroy();
  assert.deepEqual(calls, ['start', 'stop', 'start', 'stop'], 'quitting stops the sampler');
});

test('visibility is remembered and restored; nothing shows automatically', () => {
  const stateFile = tmp();
  const a = fakeElectron();
  const first = createPerfWidget({ BrowserWindow: a.BrowserWindow, screen, readSettings: settings(), stateFile, stats: { start() {}, stop() {} } });
  first.restore();
  assert.equal(a.windows.length, 0, 'first run: stays hidden');
  first.show();
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { visible: true });
  const b = fakeElectron();
  createPerfWidget({ BrowserWindow: b.BrowserWindow, screen, readSettings: settings(), stateFile, stats: { start() {}, stop() {} } }).restore();
  assert.equal(b.windows.length, 1);
  first.hide();
  const c = fakeElectron();
  createPerfWidget({ BrowserWindow: c.BrowserWindow, screen, readSettings: settings(), stateFile, stats: { start() {}, stop() {} } }).restore();
  assert.equal(c.windows.length, 0);
});

test('the preload exposes only onStats on the jarvis:perf channel', () => {
  const src = fs.readFileSync(new URL('../src/main/perf-preload.js', import.meta.url), 'utf8');
  assert.deepEqual([...src.matchAll(/^\s{2}(\w+): /gm)].map((m) => m[1]), ['onStats']);
  assert.deepEqual([...src.matchAll(/'(jarvis:[\w-]+)'/g)].map((m) => m[1]), ['jarvis:perf', 'jarvis:perf']);
  assert.ok(!/invoke|\.send\(/.test(src));
  assert.equal([...src.matchAll(/exposeInMainWorld\('(\w+)'/g)].length, 1);
});

const cpus = (busy, idle) => [{ times: { user: busy, sys: 0, idle } }, { times: { user: busy, sys: 0, idle } }];

test('CPU percent is the busy share between two samples', () => {
  assert.equal(cpuPercent(cpus(0, 0), cpus(25, 75)), 25);
  assert.equal(cpuPercent(cpus(100, 100), cpus(100, 100)), 0);
  assert.equal(cpuPercent(cpus(0, 0), cpus(100, 0)), 100);
});

test('the -lms line parser handles N/A, junk and rounding', () => {
  assert.deepEqual(parseGpuLine('45, 210.35, 58, 7372, 16303'), { util: 45, watts: 210, tempC: 58, vramGb: 7.2, vramTotalGb: 15.9 });
  assert.deepEqual(parseGpuLine('[N/A], [N/A], 40, 1024, 16303'), { util: null, watts: null, tempC: 40, vramGb: 1, vramTotalGb: 15.9 });
  assert.equal(parseGpuLine('garbage'), null);
  assert.equal(parseGpuLine('1, 2, 3'), null);
});

test('a CSV line split across chunks is parsed once, whole', () => {
  const lines = [];
  const feed = createLineBuffer((l) => lines.push(l));
  feed('45, 210.3');
  assert.deepEqual(lines, []);
  feed('5, 58, 7372, 16303\n50, 1');
  feed('0, 60, 1, 2\r\n');
  assert.deepEqual(lines, ['45, 210.35, 58, 7372, 16303', '50, 10, 60, 1, 2']);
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
const fakeOs = (state = { busy: 0 }) => ({
  cpus: () => cpus(state.busy, 100),
  totalmem: () => 32 * 1024 ** 3,
  freemem: () => 12 * 1024 ** 3,
});

test('the sampler starts one nvidia-smi child, pushes once per tick, and kills the child on stop', async () => {
  const spawn = fakeSpawn();
  const pushed = [];
  const stats = createPerfStats({ push: (s) => pushed.push(s), spawnImpl: spawn.impl, osImpl: fakeOs(), tickMs: 5 });
  stats.start();
  stats.start();
  assert.equal(spawn.children.length, 1);
  assert.equal(spawn.children[0].cmd, 'nvidia-smi');
  assert.deepEqual(spawn.children[0].args, GPU_ARGS);
  assert.ok(GPU_ARGS.includes('-lms') && GPU_ARGS.includes('1000'));
  spawn.children[0].child.stdout.emit('data', '45, 210, 58, 7372, 16303\n');
  await new Promise((r) => setTimeout(r, 20));
  const last = pushed.at(-1);
  assert.deepEqual(Object.keys(last).sort(), ['cpu', 'fps', 'fpsLow', 'gpu', 'ramGb']);
  assert.equal(last.fps, null);
  assert.equal(last.fpsLow, null);
  assert.equal(last.ramGb, 20);
  assert.equal(last.gpu.util, 45);
  stats.stop();
  assert.equal(spawn.children[0].child.killed, true);
  const count = pushed.length;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pushed.length, count, 'no pushes after stop');
});

test('a missing nvidia-smi shows no GPU and retries at most once per retry period', async () => {
  const spawn = fakeSpawn();
  const pushed = [];
  const stats = createPerfStats({ push: (s) => pushed.push(s), spawnImpl: spawn.impl, osImpl: fakeOs(), tickMs: 5, retryMs: 40 });
  stats.start();
  spawn.children[0].child.emit('error', new Error('ENOENT'));
  spawn.children[0].child.emit('exit', null);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(pushed.at(-1).gpu, null);
  assert.equal(spawn.children.length, 1, 'not retried yet');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(spawn.children.length, 2);
  stats.stop();
  spawn.children[1].child.emit('exit', 1);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(spawn.children.length, 2, 'no restart after stop');
});

test('"show the stats overlay" and friends target the performance overlay; the old phrases still work', () => {
  assert.deepEqual(directOverlayRequest('show the stats overlay'), { show: true, which: 'performance' });
  assert.deepEqual(directOverlayRequest('Jarvis, hide the performance widget.'), { show: false, which: 'performance' });
  assert.deepEqual(directOverlayRequest('turn off the perf overlay'), { show: false, which: 'performance' });
  assert.deepEqual(directOverlayRequest('show the overlay'), { show: true });
});

test('overlay_toggle with which=performance drives the performance overlay only', async () => {
  const calls = [];
  const ctx = {
    run: createRunState('show the stats overlay'),
    widget: { set: (v) => calls.push(['tracking', v]) },
    perfWidget: { set: (v) => calls.push(['performance', v]) },
  };
  assert.match((await runTool('overlay_toggle', { show: true, which: 'performance' }, ctx)).result, /performance overlay is on screen/);
  assert.match((await runTool('overlay_toggle', { show: false, which: 'performance' }, ctx)).result, /hidden/);
  await runTool('overlay_toggle', { show: true }, ctx);
  assert.deepEqual(calls, [['performance', true], ['performance', false], ['tracking', true]]);
});
