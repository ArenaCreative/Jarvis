import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A throwaway home, so the OpenJarvis config of the real user is never touched.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-home-'));
process.env.HOME = home;
process.env.USERPROFILE = home;

const require = createRequire(import.meta.url);
const memory = require('../src/main/memory.js');
const ollama = require('../src/main/ollama.js');
const jarvis = require('../src/main/jarvis.js');
const { move } = await import('../src/renderer/settings-models.js').catch(() => ({ move: null }));

const empty = () => ({ personality: '', rules: [], facts: [] });

test('editItem changes the text, refuses empty, secrets and duplicates', () => {
  let m = memory.addItem(empty(), 'rule', 'Short answers.').memory;
  m = memory.addItem(m, 'rule', 'Use oxford commas.').memory;
  const id = m.rules[0].id;
  const r = memory.editItem(m, 'rule', id, 'Short answers please.');
  assert.equal(r.item.text, 'Short answers please.');
  assert.equal(r.memory.rules[0].text, 'Short answers please.');
  assert.throws(() => memory.editItem(m, 'rule', id, '   '), /nothing to remember/);
  assert.throws(() => memory.editItem(m, 'rule', id, 'my password is hunter2'), /secrets/);
  assert.throws(() => memory.editItem(m, 'rule', id, 'use oxford commas.'), /already remember/);
  assert.throws(() => memory.editItem(m, 'rule', 'nope', 'x y z'), /already gone/);
});

test('importMemory merges, skips duplicates and secrets, takes plain strings', () => {
  const base = memory.addItem(empty(), 'fact', 'Has a dog named Biscuit.').memory;
  const r = memory.importMemory(base, {
    personality: 'Dry wit.',
    rules: [{ text: 'Never use exclamation points.' }, 'Short answers.'],
    facts: [{ text: 'Has a dog named Biscuit.' }, { text: 'api key is abc123' }, { text: 'Likes tea.' }],
  });
  assert.equal(r.memory.rules.length, 2);
  assert.deepEqual(r.memory.facts.map((f) => f.text), ['Has a dog named Biscuit.', 'Likes tea.']);
  assert.equal(r.memory.personality, 'Dry wit.');
  assert.equal(r.added, 4);
  assert.equal(r.skipped, 2);
  assert.deepEqual(memory.importMemory(empty(), 'garbage').memory, empty());
});

test('the store can edit, import and clear', () => {
  const store = memory.createMemoryStore(path.join(home, 'mem.json'));
  const item = store.add('rule', 'Be brief.');
  assert.equal(store.edit('rule', item.id, 'Be very brief.').text, 'Be very brief.');
  assert.deepEqual(store.importData({ facts: ['Likes tea.'] }), { added: 1, skipped: 0 });
  store.clear();
  assert.deepEqual(store.read(), empty());
});

test('model names are validated', () => {
  for (const ok of ['qwen3.5:latest', 'gemma4:12b', 'hf.co/user/model:Q4_K_M', 'llama3.2']) assert.ok(ollama.validName(ok), ok);
  for (const bad of ['', 'a b', 'x;rm -rf /', '-x', '../x', 'a'.repeat(101), 5, null]) assert.ok(!ollama.validName(bad), String(bad));
});

test('ollama.list sorts biggest first and status handles a closed port', async () => {
  const fakeFetch = async () => ({ ok: true, json: async () => ({ models: [{ name: 'a', size: 1 }, { name: 'b', size: 9 }] }) });
  assert.deepEqual((await ollama.list(fakeFetch)).map((m) => m.name), ['b', 'a']);
  assert.equal((await ollama.status(async () => { throw new Error('refused'); })).up, false);
});

test('ollama.pull streams progress and reports errors', async () => {
  const enc = new TextEncoder();
  const body = (lines) => (async function* () { for (const l of lines) yield enc.encode(`${l}\n`); })();
  const seen = [];
  await ollama.pull('x:1', (p) => seen.push(p), { fetchImpl: async () => ({ ok: true, body: body(['{"status":"pulling","completed":5,"total":10}', '{"status":"success"}']) }) });
  assert.deepEqual(seen[0], { status: 'pulling', completed: 5, total: 10 });
  await assert.rejects(ollama.pull('x:1', () => {}, { fetchImpl: async () => ({ ok: true, body: body(['{"error":"not found"}']) }) }), /not found/);
  await assert.rejects(ollama.pull('bad name'), /valid model name/);
});

test('hardware guidance for Apple Silicon, GPU and CPU only', async () => {
  const gb = 1024 ** 3;
  assert.equal((await ollama.hardware({ platform: 'darwin', arch: 'arm64', totalMem: 36 * gb })).kind, 'apple');
  const gpu = await ollama.hardware({ platform: 'win32', arch: 'x64', totalMem: 32 * gb, vram: async () => 16 });
  assert.equal(gpu.kind, 'gpu');
  assert.equal(gpu.memoryGb, 16);
  assert.equal((await ollama.hardware({ platform: 'linux', arch: 'x64', totalMem: 8 * gb, vram: async () => null })).kind, 'cpu');
});

test('context size snaps to an allowed stop and bad values give the default', () => {
  const { snapContext, readSettings, CONTEXT_STOPS } = require('../src/main/settings.js');
  for (const stop of CONTEXT_STOPS) assert.equal(snapContext(stop), stop);
  assert.equal(snapContext(1), 8192);
  assert.equal(snapContext(30000), 32768);
  assert.equal(snapContext(10 ** 9), 131072);
  for (const bad of [undefined, null, '65536', NaN, Infinity, 0, -5]) assert.equal(snapContext(bad), 40960, String(bad));
  const file = path.join(home, 'settings.json');
  fs.writeFileSync(file, '{"contextTokens": 66000}');
  assert.equal(readSettings(file).contextTokens, 65536);
  assert.equal(readSettings(path.join(home, 'missing.json')).contextTokens, 40960);
});

test('recommended context size follows the memory found', () => {
  const rec = (kind, memoryGb) => ollama.recommendedContext({ kind, memoryGb });
  assert.deepEqual([6, 8, 12, 16, 24, 32, 48].map((n) => rec('gpu', n)), [16384, 16384, 24576, 40960, 65536, 81920, 81920]);
  assert.deepEqual([8, 16, 32, 64].map((n) => rec('apple', n)), [16384, 24576, 40960, 40960]);
  assert.equal(rec('cpu', 64), 40960);
});

test('JARVIS_NUM_CTX overrides the saved context size', () => {
  const before = process.env.JARVIS_NUM_CTX;
  process.env.JARVIS_NUM_CTX = '12345';
  try {
    assert.equal(jarvis.contextTokens(), 12345);
  } finally {
    if (before === undefined) delete process.env.JARVIS_NUM_CTX; else process.env.JARVIS_NUM_CTX = before;
  }
});

test('writeDefaultModel edits or creates the [intelligence] default and keeps a backup', () => {
  const cfg = path.join(home, '.openjarvis', 'config.toml');
  jarvis.writeDefaultModel('qwen3.5:latest');
  assert.match(fs.readFileSync(cfg, 'utf8'), /\[intelligence\]\r?\ndefault_model = "qwen3.5:latest"/);
  fs.writeFileSync(cfg, '[engine]\nname = "ollama"\n\n[intelligence]\ndefault_model = "old"\ntemperature = 0.2\n\n[server]\nport = 8770\n');
  jarvis.writeDefaultModel('gemma4:12b');
  const text = fs.readFileSync(cfg, 'utf8');
  assert.match(text, /default_model = "gemma4:12b"/);
  assert.match(text, /temperature = 0\.2/);
  assert.match(text, /\[server\]\nport = 8770/);
  assert.equal(jarvis.readDefaultModel(), 'gemma4:12b');
  assert.ok(fs.existsSync(`${cfg}.jarvis-backup`));
  fs.writeFileSync(cfg, '[intelligence]\ntemperature = 1\n');
  jarvis.writeDefaultModel('x:1');
  assert.equal(jarvis.readDefaultModel(), 'x:1');
});

test('move reorders a list without mutating it', { skip: !move }, () => {
  const list = ['a', 'b', 'c'];
  assert.deepEqual(move(list, 1, -1), ['b', 'a', 'c']);
  assert.deepEqual(move(list, 0, -1), list);
  assert.deepEqual(list, ['a', 'b', 'c']);
});
