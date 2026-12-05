import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createWidget, SIZE } = require('../src/main/widget.js');
const { directOverlayRequest } = require('../src/main/agent.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'widget-')), 'widget.json');
const AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const screen = { getPrimaryDisplay: () => ({ workArea: AREA }), getAllDisplays: () => [{ workArea: AREA }] };

function fakeElectron() {
  const windows = [];
  class BrowserWindow {
    constructor(opts) {
      this.opts = opts;
      this.visible = false;
      this.handlers = {};
      this.sent = [];
      this.alwaysOnTop = null;
      this.webContents = {
        isLoading: () => false,
        setWindowOpenHandler: () => {},
        on: () => {},
        send: (channel, payload) => this.sent.push([channel, payload]),
      };
      windows.push(this);
    }
    setAlwaysOnTop(on, level) { this.alwaysOnTop = [on, level]; }
    on(event, fn) { this.handlers[event] = fn; }
    once(event, fn) { this.handlers[event] = fn; }
    loadFile(file) { this.file = file; }
    showInactive() { this.visible = true; this.shownInactive = true; }
    show() { throw new Error('the widget must never steal focus'); }
    hide() { this.visible = false; }
    isVisible() { return this.visible; }
    isDestroyed() { return false; }
    getPosition() { return [100, 200]; }
  }
  return { BrowserWindow, windows };
}

test('the widget is a separate frameless, always-on-top window in the bottom-right corner', () => {
  const { BrowserWindow, windows } = fakeElectron();
  const changes = [];
  const widget = createWidget({ BrowserWindow, screen, stateFile: tmp(), onChange: (v) => changes.push(v) });
  widget.show();
  const w = windows[0];
  assert.equal(w.opts.frame, false);
  assert.equal(w.opts.transparent, true);
  assert.equal(w.opts.alwaysOnTop, true);
  assert.equal(w.opts.skipTaskbar, true);
  assert.deepEqual(w.alwaysOnTop, [true, 'screen-saver']);
  assert.equal(w.opts.webPreferences.sandbox, true);
  assert.match(w.opts.webPreferences.preload, /widget-preload\.js$/);
  assert.match(w.file, /widget\.html$/);
  assert.equal(w.opts.x, AREA.width - SIZE.width - 16);
  assert.equal(w.opts.y, AREA.height - SIZE.height - 16);
  assert.ok(w.shownInactive, 'shown without taking focus');
  widget.hide();
  assert.deepEqual(changes, [true, false]);
  assert.equal(widget.isVisible(), false);
});

test('position and visibility are remembered; an off-screen position falls back to the corner', () => {
  const stateFile = tmp();
  const first = fakeElectron();
  const widget = createWidget({ BrowserWindow: first.BrowserWindow, screen, stateFile });
  widget.show();
  first.windows[0].handlers.moved();
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')), { visible: true, x: 100, y: 200 });

  const second = fakeElectron();
  createWidget({ BrowserWindow: second.BrowserWindow, screen, stateFile }).restore();
  assert.equal(second.windows[0].opts.x, 100, 'reopens where it was left');

  fs.writeFileSync(stateFile, JSON.stringify({ visible: true, x: 5000, y: 5000 }));
  const third = fakeElectron();
  createWidget({ BrowserWindow: third.BrowserWindow, screen, stateFile }).restore();
  assert.equal(third.windows[0].opts.x, AREA.width - SIZE.width - 16, 'a monitor that is gone does not lose it');

  fs.writeFileSync(stateFile, JSON.stringify({ visible: false }));
  const fourth = fakeElectron();
  createWidget({ BrowserWindow: fourth.BrowserWindow, screen, stateFile }).restore();
  assert.equal(fourth.windows.length, 0, 'stays hidden if it was hidden');
});

test('task and timer updates reach the widget window', () => {
  const { BrowserWindow, windows } = fakeElectron();
  const widget = createWidget({ BrowserWindow, screen, stateFile: tmp() });
  widget.send('jarvis:tasks', []); // no window yet: ignored
  widget.show();
  widget.send('jarvis:clock-timer', { status: 'running' });
  assert.deepEqual(windows[0].sent, [['jarvis:clock-timer', { status: 'running' }]]);
});

test('"show the overlay" / "hide the widget" are recognized; other sentences are not', () => {
  assert.deepEqual(directOverlayRequest('Show the overlay'), { show: true });
  assert.deepEqual(directOverlayRequest('Jarvis, hide the widget.'), { show: false });
  assert.deepEqual(directOverlayRequest('bring up the tracking widget please'), { show: true });
  assert.deepEqual(directOverlayRequest('turn off the overlay, Jarvis'), { show: false });
  for (const other of ['how do I make a widget?', 'show me the weather', 'open the window']) assert.equal(directOverlayRequest(other), null, other);
});

test('overlay_toggle shows and hides the widget', async () => {
  const calls = [];
  const ctx = { run: createRunState('show the overlay'), widget: { set: (v) => calls.push(v) } };
  assert.match((await runTool('overlay_toggle', { show: true }, ctx)).result, /on screen/);
  assert.match((await runTool('overlay_toggle', { show: false }, ctx)).result, /hidden/);
  assert.deepEqual(calls, [true, false]);
});
