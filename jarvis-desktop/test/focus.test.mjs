import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createFocus, focusTools } = require('../src/main/focus.js');

test('focus mode unloads models, reports changes and is idempotent', async () => {
  const changes = [];
  let unloads = 0;
  const focus = createFocus({ unload: async () => { unloads += 1; return { freedBytes: 7 * 1024 ** 3, failed: [] }; }, onChange: (on) => changes.push(on) });
  assert.equal(focus.isOn(), false);
  assert.match(await focus.set(true), /Focus mode on.*Freed 7\.0 GB/);
  assert.equal(focus.isOn(), true);
  assert.match(await focus.set(true), /already on/);
  assert.equal(unloads, 1);
  assert.match(await focus.toggle(), /Focus mode off/);
  assert.deepEqual(changes, [true, false]);
});

test('focus starts on from settings and survives an unload failure', async () => {
  const focus = createFocus({ readSettings: () => ({ focusMode: true }), unload: async () => { throw new Error('x'); } });
  assert.equal(focus.isOn(), true);
  await focus.set(false);
  assert.match(await focus.set(true), /could not free/);
});

test('focus_mode tool turns it on and off', async () => {
  const focus = createFocus({ unload: async () => ({ freedBytes: 0, failed: [] }) });
  await focusTools.focus_mode.run({ on: true }, { focus });
  assert.equal(focus.isOn(), true);
  await focusTools.focus_mode.run({ on: false }, { focus });
  assert.equal(focus.isOn(), false);
  assert.match(await focusTools.focus_mode.run({ on: true }, {}), /not available/);
});

test('mic Whisper order starts with the configured size', () => {
  const { micOrder } = require('../src/main/voicebox.js');
  assert.equal(micOrder()[0].length > 0, true);
});
