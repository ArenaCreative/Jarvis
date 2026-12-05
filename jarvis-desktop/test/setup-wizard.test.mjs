import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSetup } = require('../src/main/setup.js');
const voicebox = require('../src/main/voicebox.js');
const { recommended, hasModel } = await import('../src/renderer/setup-wizard.js');

function make({ settings = {}, existing = false, ollama = { up: true, version: '0.12' }, profiles = [{ id: '1', name: 'Jarvis' }], ffmpeg = '/usr/bin/ffmpeg', brain = true, port = true, platform = 'win32' } = {}) {
  let stored = { setupComplete: false, ...settings };
  const setup = createSetup({
    readSettings: () => stored,
    writeSettings: (p) => { stored = { ...stored, ...p }; return stored; },
    hasExistingData: () => existing,
    ollama: { status: async () => ollama, hardware: async () => ({ kind: 'gpu', ramGb: 32, memoryGb: 16, maxBillion: 19 }) },
    voiceProfiles: async () => { if (!profiles) throw new Error('down'); return profiles; },
    findFfmpeg: async () => { if (!ffmpeg) throw new Error('none'); return ffmpeg; },
    brainUp: async () => brain,
    check: async () => port,
    platform,
  });
  return { setup, get stored() { return stored; } };
}

test('a fresh install needs setup; an install already in use is marked done and left alone', () => {
  assert.equal(make().setup.state().needed, true);
  const used = make({ existing: true });
  assert.equal(used.setup.state().needed, false);
  assert.equal(used.stored.setupComplete, true);
  assert.equal(make({ settings: { setupComplete: true } }).setup.state().needed, false);
});

test('complete() stops the wizard from appearing again', () => {
  const m = make();
  m.setup.complete();
  assert.equal(m.setup.state().needed, false);
});

test('check() reports what is missing in plain words, and marks required items', async () => {
  const bad = await make({ ollama: { up: false }, profiles: null, ffmpeg: null, brain: false, port: false }).setup.check();
  const by = Object.fromEntries(bad.items.map((i) => [i.id, i]));
  assert.equal(by.ollama.ok, false);
  assert.ok(by.ollama.url.startsWith('https://ollama.com'));
  assert.match(by.voicebox.detail, /Windows build/);
  assert.equal(by.voicebox.required, true);
  assert.equal(by.neo4j.required, false);
  assert.match(by.neo4j.detail, /works fine without/);
  const good = await make().setup.check();
  assert.ok(good.items.filter((i) => i.required).every((i) => i.ok));
  assert.match(good.items.find((i) => i.id === 'voicebox').detail, /1 voice available/);
  const mac = await make({ profiles: null, platform: 'darwin' }).setup.check();
  assert.match(mac.items.find((i) => i.id === 'voicebox').detail, /macOS/);
});

test('VoiceBox with no voice says what to do', async () => {
  const r = await make({ profiles: [] }).setup.check();
  assert.match(r.items.find((i) => i.id === 'voicebox').detail, /no voice yet/);
});

test('voice choice: the chosen one, else Jarvis, else the first, else none', () => {
  const p = [{ id: 'a', name: 'Warm' }, { id: 'b', name: 'Jarvis' }];
  assert.equal(voicebox.chooseProfile(p, 'warm').id, 'a');
  assert.equal(voicebox.chooseProfile(p, '').id, 'b');
  assert.equal(voicebox.chooseProfile([{ id: 'a', name: 'Warm' }], 'Missing').id, 'a');
  assert.equal(voicebox.chooseProfile([], ''), null);
});

test('model recommendations adapt to the computer', () => {
  const big = recommended('qwen3-embedding:0.6b', { maxBillion: 19 });
  assert.deepEqual(big.map((r) => r.name), ['qwen3.5:latest', 'gemma4:12b', 'qwen3-embedding:0.6b']);
  assert.equal(big[0].note, '');
  assert.match(recommended('x', { maxBillion: 3 })[0].note, /slowly/);
  assert.ok(hasModel([{ name: 'qwen3.5:latest' }], 'qwen3.5:latest'));
  assert.ok(hasModel([{ name: 'qwen3-embedding:0.6b' }], 'qwen3-embedding:0.6b'));
  assert.ok(!hasModel([], 'x'));
});
