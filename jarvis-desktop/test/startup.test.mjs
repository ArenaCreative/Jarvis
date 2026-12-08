import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStartup } = require('../src/main/startup.js');

const make = (opts = {}) => {
  const sent = [];
  const startup = createStartup({ send: (ch, p) => sent.push([ch, p]), ollamaUp: async () => true, voiceboxUp: async () => true, sleep: () => Promise.resolve(), ...opts });
  return { startup, sent };
};
const tick = () => new Promise((r) => setImmediate(r));

test('begin: everything waits, then running services report ok', async () => {
  const { startup, sent } = make();
  startup.begin();
  assert.deepEqual(sent[0][1].stages, { server: 'wait', ollama: 'wait', voicebox: 'wait', warmup: 'wait' });
  await tick();
  assert.equal(startup.get().stages.ollama, 'ok');
  assert.equal(startup.get().stages.voicebox, 'ok');
  assert.equal(sent.every(([ch]) => ch === 'jarvis:startup'), true);
});

test('a service that never comes up ends as fail after the give-up time, not forever', async () => {
  let clock = 0;
  const { startup } = make({ ollamaUp: async () => false, now: () => clock, sleep: async () => { clock += 10_000; }, probeGiveUpMs: 25_000 });
  startup.begin();
  await tick(); await tick(); await tick(); await tick();
  assert.equal(startup.get().stages.ollama, 'fail');
  assert.equal(startup.get().stages.voicebox, 'ok');
});

test('a probe that throws counts as not up', async () => {
  let clock = 0;
  const { startup } = make({ voiceboxUp: async () => { throw new Error('refused'); }, now: () => clock, sleep: async () => { clock += 30_000; } });
  startup.begin();
  await tick(); await tick(); await tick();
  assert.equal(startup.get().stages.voicebox, 'fail');
});

test('server and warm-up: ok, fail, and a stage only ends once', async () => {
  const { startup, sent } = make();
  startup.begin();
  startup.server(true);
  startup.server(false);
  assert.equal(startup.get().stages.server, 'ok');
  startup.warmup(Promise.reject(new Error('no voice')));
  await tick(); await tick();
  assert.equal(startup.get().stages.warmup, 'fail');
  const count = sent.length;
  startup.skipWarmup();
  assert.equal(sent.length, count);
});

test('warm-up that never answers ends as fail on the timeout', async () => {
  const { startup } = make({ warmupGiveUpMs: 5 });
  startup.begin();
  startup.warmup(new Promise(() => {}));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(startup.get().stages.warmup, 'fail');
});

test('a new begin (Retry) ignores late results of the old run', async () => {
  let release;
  const { startup } = make({ ollamaUp: () => new Promise((r) => { release = r; }) });
  startup.begin();
  startup.begin();
  release(true);
  await tick();
  assert.equal(startup.get().stages.server, 'wait');
});
