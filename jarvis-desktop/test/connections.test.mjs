import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { createSecretStore, injectEnv } = require('../src/main/secrets.js');
const { createConnections, DEFINITIONS } = require('../src/main/connections.js');
const { claudeCodePrompt } = await import('../src/renderer/settings-connections.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-conn-'));
// A stand-in for Electron's safeStorage: reversible, but NOT plain text.
const fakeSafe = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(`ENC:${Buffer.from(s).reverse().toString('hex')}`),
  decryptString: (b) => { const t = b.toString(); if (!t.startsWith('ENC:')) throw new Error('bad'); return Buffer.from(t.slice(4), 'hex').reverse().toString(); },
});

test('secrets are stored encrypted, never as plain text', () => {
  const file = path.join(tmp(), 's.json');
  const store = createSecretStore({ file, safeStorage: fakeSafe() });
  store.set('MONDAY_API_TOKEN', 'super-secret-token');
  assert.equal(store.get('MONDAY_API_TOKEN'), 'super-secret-token');
  assert.ok(store.encrypted());
  assert.ok(!fs.readFileSync(file, 'utf8').includes('super-secret-token'));
  assert.ok(!Buffer.from(JSON.parse(fs.readFileSync(file, 'utf8')).items.MONDAY_API_TOKEN.v, 'base64').toString().includes('super-secret-token'));
  store.delete('MONDAY_API_TOKEN');
  assert.equal(store.get('MONDAY_API_TOKEN'), '');
  assert.equal(store.has('MONDAY_API_TOKEN'), false);
});

test('without secure storage the value is kept but flagged unencrypted; bad key names are refused', () => {
  const store = createSecretStore({ file: path.join(tmp(), 's.json'), safeStorage: fakeSafe(false) });
  store.set('CLOCKIFY_API_KEY', 'abc');
  assert.equal(store.get('CLOCKIFY_API_KEY'), 'abc');
  assert.equal(store.encrypted(), false);
  assert.throws(() => store.set('bad key', 'x'), /valid key/);
  assert.throws(() => store.set('lower', 'x'), /valid key/);
  store.set('CLOCKIFY_API_KEY', '   '); // empty removes
  assert.equal(store.has('CLOCKIFY_API_KEY'), false);
});

test('a value copied from another computer cannot be read', () => {
  const file = path.join(tmp(), 's.json');
  createSecretStore({ file, safeStorage: fakeSafe() }).set('SPOTIFY_CLIENT_ID', 'id123');
  const other = { ...fakeSafe(), decryptString: () => { throw new Error('wrong user'); } };
  assert.equal(createSecretStore({ file, safeStorage: other }).get('SPOTIFY_CLIENT_ID'), '');
});

test('injectEnv fills the environment but never overrides a real variable', () => {
  const store = createSecretStore({ file: path.join(tmp(), 's.json'), safeStorage: fakeSafe() });
  store.set('MONDAY_API_TOKEN', 'stored');
  store.set('CLOCKIFY_API_KEY', 'stored2');
  const env = { CLOCKIFY_API_KEY: 'real' };
  injectEnv(store, env);
  assert.deepEqual(env, { CLOCKIFY_API_KEY: 'real', MONDAY_API_TOKEN: 'stored' });
});

function makeConnections(overrides = {}) {
  const dir = tmp();
  const env = {};
  const store = createSecretStore({ file: path.join(dir, 's.json'), safeStorage: fakeSafe() });
  const calls = [];
  const ok = (name) => async () => { calls.push(name); return { connected: true }; };
  const services = {
    inbox: { status: ok('gmail'), connect: async () => calls.push('gmail-auth') },
    calendar: { status: ok('cal'), connect: async () => calls.push('cal-auth') },
    googleTasks: { status: ok('tasks'), connect: async () => calls.push('tasks-auth') },
    spotify: { isConnected: () => false, connect: async () => calls.push('spotify-auth'), disconnect: () => calls.push('spotify-out') },
    outlook: { isConnected: () => false, signIn: async () => {}, disconnect: () => {} },
    dropbox: { isConnected: () => false, signIn: async () => {}, disconnect: () => {} },
    telegram: { isPaired: () => false, createPairingCode: () => ({ code: '123456', minutes: 10 }), unpair: async () => {} },
    clockify: { user: async () => ({ name: 'Sam' }) },
    monday: { me: async () => ({ name: 'Sam' }) },
    ...overrides,
  };
  const c = createConnections({ secrets: store, envPath: path.join(dir, 'none.env'), inboxStateDir: dir, services, redirects: { spotify: 'http://127.0.0.1:8766/callback', outlook: 'http://127.0.0.1:8767', dropbox: 'http://127.0.0.1:8768/callback' }, env, tcpCheck: async () => true });
  return { c, env, store, calls, dir };
}

test('every service has steps, fields and no hard-coded key', () => {
  for (const d of DEFINITIONS) {
    assert.ok(d.steps.length >= 2, d.id);
    assert.ok(d.fields.length >= 1, d.id);
    assert.ok(['launch', 'optional'].includes(d.group), d.id);
  }
  assert.deepEqual(DEFINITIONS.filter((d) => d.group === 'launch').map((d) => d.id), ['google', 'spotify']);
  const source = fs.readFileSync(new URL('../src/main/connections.js', import.meta.url), 'utf8');
  assert.ok(!/\d{10,}-[a-z0-9]{20,}\.apps\.googleusercontent|GOCSPX-[A-Za-z0-9_-]{10,}/.test(source), 'no shipped credentials');
});

test('saving keeps secrets out of what the window gets back', async () => {
  const { c, env } = makeConnections();
  c.save('monday', { MONDAY_API_TOKEN: 'tok-123' });
  c.save('clockify', { CLOCKIFY_API_KEY: 'ck-9', CLOCKIFY_REGION: 'eu', MONDAY_API_TOKEN: 'ignored' });
  assert.equal(env.MONDAY_API_TOKEN, 'tok-123');
  assert.equal(env.CLOCKIFY_REGION, 'eu');
  const list = await c.list();
  const monday = list.find((i) => i.id === 'monday');
  assert.equal(monday.configured, true);
  assert.equal(monday.fields[0].set, true);
  assert.equal(monday.fields[0].value, '');
  assert.ok(!JSON.stringify(list).includes('tok-123'));
  assert.ok(!JSON.stringify(list).includes('ck-9'));
  assert.equal(list.find((i) => i.id === 'clockify').fields.find((f) => f.key === 'CLOCKIFY_REGION').value, 'eu');
});

test('an empty box leaves a saved key alone; null removes it', () => {
  const { c, env } = makeConnections();
  c.save('monday', { MONDAY_API_TOKEN: 'tok' });
  c.save('monday', { MONDAY_API_TOKEN: '' });
  assert.equal(env.MONDAY_API_TOKEN, 'tok');
  c.save('monday', { MONDAY_API_TOKEN: null });
  assert.equal(env.MONDAY_API_TOKEN, undefined);
});

test('google connects Gmail, Calendar and Tasks in turn; status needs all three', async () => {
  const { c, calls } = makeConnections();
  const res = await c.connect('google');
  assert.deepEqual(calls, ['gmail-auth', 'cal-auth', 'tasks-auth']);
  assert.match(res.message, /Gmail, Calendar, Tasks/);
  c.save('google', { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'sec' });
  const g = (await c.list()).find((i) => i.id === 'google');
  assert.equal(g.connected, true);
  assert.deepEqual(g.parts.map((p) => p.name), ['Gmail', 'Calendar', 'Tasks']);
});

test('test() reports real errors in plain words', async () => {
  const { c } = makeConnections({ monday: { me: async () => { throw new Error('monday.com rejected the API token.'); } } });
  await assert.rejects(c.test('monday'), /rejected/);
  assert.match((await c.test('clockify')).message, /Sam/);
  await assert.rejects(c.test('neo4j'), /no password/i);
  await assert.rejects(c.connect('monday'), /needs no sign-in/);
  assert.throws(() => c.save('nope', {}), /Unknown/);
});

test('forget removes the saved details and signs out', async () => {
  const { c, env, calls } = makeConnections();
  c.save('spotify', { SPOTIFY_CLIENT_ID: 'sid' });
  await c.forget('spotify');
  assert.equal(env.SPOTIFY_CLIENT_ID, undefined);
  assert.ok(calls.includes('spotify-out'));
});

test('the Claude Code prompt asks for no secrets in chat and lists the steps', () => {
  const g = DEFINITIONS.find((d) => d.id === 'google');
  const text = claudeCodePrompt({ name: g.name, steps: g.steps });
  assert.match(text, /MY OWN account/);
  assert.match(text, /Do not ask me for any secret/);
  assert.match(text, /1\. Open Google Cloud Console/);
});
