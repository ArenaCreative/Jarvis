import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_THEME, PRESETS, normalizeTheme, themeVars, stateColors, rgbOf } from '../src/renderer/theme.mjs';

const { readTheme, readSettings, writeSettings, settingsView } = createRequire(import.meta.url)('../src/main/settings.js');

test('the default theme overrides nothing', () => {
  assert.deepEqual(Object.values(themeVars(DEFAULT_THEME)), [null, null, null]);
});

test('a chosen primary derives the rgb and a lighter bright tone', () => {
  const vars = themeVars({ primary: '#000000', accent: '#112233' });
  assert.deepEqual(vars, { '--hud-rgb': '0, 0, 0', '--bright-rgb': '115, 115, 115', '--accent': '#112233' });
});

test('anything but a #rrggbb colour falls back to the default, in both processes', () => {
  const bad = { primary: 'red; } body {', accent: '#fff' };
  assert.deepEqual(normalizeTheme(bad), DEFAULT_THEME);
  assert.deepEqual(readTheme(bad), DEFAULT_THEME);
  assert.deepEqual(readTheme(undefined), DEFAULT_THEME);
  assert.deepEqual(readTheme({ primary: '#ABCDEF' }), { ...DEFAULT_THEME, primary: '#abcdef' });
});

test('every preset is a valid theme', () => {
  for (const { name, ...colors } of PRESETS) assert.deepEqual(normalizeTheme(colors), { ...DEFAULT_THEME, ...colors }, name);
});

test('each state takes its own colour; the defaults are the old fixed ones', () => {
  const t = { ...DEFAULT_THEME, listening: '#010203', thinking: '#040506', responding: '#070809', error: '#0a0b0c' };
  for (const state of ['listening', 'thinking', 'responding', 'error']) assert.deepEqual(stateColors(t, state).rgb, rgbOf(t[state]), state);
  for (const state of ['booting', 'idle', 'speaking']) assert.deepEqual(stateColors(t, state).rgb, rgbOf(t.primary), state);
  assert.deepEqual(stateColors(DEFAULT_THEME, 'listening').rgb, [46, 214, 128]);
  assert.deepEqual(stateColors(DEFAULT_THEME, 'responding').rgb, [255, 176, 32]);
  assert.deepEqual(stateColors(DEFAULT_THEME, 'error').rgb, [255, 77, 94]);
});

// Just enough DOM to build the real Settings window and click it.
function fakeNode(made) {
  const node = {
    on: {}, hidden: false, value: '', attrs: {},
    classList: { add() {}, remove() {}, toggle() {} },
    style: { setProperty() {}, removeProperty() {} },
    setAttribute(k, v) { this.attrs[k] = v; },
    addEventListener(type, fn) { this.on[type] = fn; },
    append() {}, replaceChildren() {}, focus() {},
  };
  made.push(node);
  return node;
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('opening Settings shows the saved colours and writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-theme-'));
  const file = path.join(dir, 'settings.json');
  const old = { primary: '#35c46a', accent: '#112233' }; // saved before the state colours existed
  const saved = { ...DEFAULT_THEME, ...old };
  writeSettings({ theme: old }, file);
  writeSettings({ homeLocation: 'Boston' }, file); // another save keeps the theme
  assert.deepEqual(readSettings(file).theme, saved);

  const made = [];
  const saves = [];
  globalThis.document = {
    createElement: () => fakeNode(made), createElementNS: () => fakeNode(made),
    documentElement: fakeNode(made), body: fakeNode(made), addEventListener() {},
  };
  globalThis.window = { jarvis: {
    settings: {
      get: async () => ({ ok: true, profile: { name: '', nicknames: [], rules: '' }, ...settingsView(readSettings(file)) }),
      save: async (data) => { saves.push(data); writeSettings({ theme: readTheme(data.theme) }, file); return { ok: true }; },
    },
    models: { onPull() {} },
    voice: { profiles: async () => ({ ok: false }) },
  } };
  try {
    const { startSettings } = await import('../src/renderer/settings-panel.js');
    const panel = startSettings({ button: fakeNode(made) });
    const inputs = made.filter((n) => n.attrs.type === 'color');
    const shown = () => inputs.map((n) => n.value);
    for (let i = 0; i < 2; i += 1) {
      panel.open();
      await tick();
      assert.deepEqual(shown(), Object.values(saved));
      panel.close();
    }
    assert.deepEqual(saves, []);

    inputs[2].value = '#abcdef'; // Listening
    inputs[2].on.change();
    await tick();
    panel.open();
    await tick();
    assert.deepEqual(readSettings(file).theme, { ...saved, listening: '#abcdef' });
    assert.equal(shown()[2], '#abcdef');
    panel.close();
  } finally {
    delete globalThis.document;
    delete globalThis.window;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
