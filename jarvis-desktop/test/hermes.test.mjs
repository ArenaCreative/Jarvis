import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { apiConfigFromEnv, buildPrompt, summaryOf, runTask, hermesTools, readStreamPayload } = require('../src/main/hermes.js');
const { createRunState, blockReason, recordResult } = require('../src/main/egress.js');
const { runTool } = require('../src/main/tools.js');

test('API config comes from Hermes .env and stays on this PC', () => {
  assert.deepEqual(apiConfigFromEnv('API_SERVER_ENABLED=true\nAPI_SERVER_KEY=abc\n'), { url: 'http://127.0.0.1:8642', key: 'abc' });
  assert.deepEqual(apiConfigFromEnv('API_SERVER_ENABLED=true\nAPI_SERVER_KEY=k\nAPI_SERVER_PORT=9000\nAPI_SERVER_HOST=localhost'),
    { url: 'http://localhost:9000', key: 'k' });
  assert.throws(() => apiConfigFromEnv('API_SERVER_KEY=abc'), /not enabled/);
  assert.throws(() => apiConfigFromEnv('API_SERVER_ENABLED=true'), /not enabled/);
  assert.throws(() => apiConfigFromEnv('API_SERVER_ENABLED=true\nAPI_SERVER_KEY=k\nAPI_SERVER_HOST=0.0.0.0'), /this PC only/);
  assert.throws(() => apiConfigFromEnv('API_SERVER_ENABLED=true\nAPI_SERVER_KEY=k\nAPI_SERVER_PORT=abc'), /valid port/);
});

test('prompt asks for a summary first, and for a skill only when requested', () => {
  assert.match(buildPrompt('Compare three NAS boxes', false), /^Compare three NAS boxes\n/);
  assert.doesNotMatch(buildPrompt('x', false), /skill_manage/);
  assert.match(buildPrompt('x', true), /skill_manage \(action "create"\)/);
});

test('summary is the first sentence or two, without markdown', () => {
  assert.equal(summaryOf('## Result\nI found **three** options. The best is B. Details follow here.'), 'Result I found three options. The best is B.');
  assert.equal(summaryOf(''), '');
  assert.ok(summaryOf('x'.repeat(1000)).length <= 280);
});

test('a Hermes task only proposes; nothing runs before approval', async () => {
  let proposed = null;
  const ctx = { proposeAction: (a) => { proposed = a; }, hermesConfig: () => ({ url: 'http://127.0.0.1:1', key: 'k' }) };
  const out = await hermesTools.hermes_task.run({ task: 'Research standing desks', save_as_skill: true }, ctx);
  assert.match(out, /NOT started/);
  assert.equal(proposed.title, 'Research standing desks');
  assert.match(proposed.heading, /skill/);
  assert.equal(proposed.confirmLabel, 'Start');
  assert.match(await hermesTools.hermes_task.run({ task: '   ' }, ctx), /No task/);
  assert.match(await hermesTools.hermes_task.run({ task: 'x'.repeat(2001) }, ctx), /too long/);
});

test('Hermes counts as web access: blocked after private data in the same request', async () => {
  const run = createRunState('what needs my attention, then have Hermes research it');
  assert.equal(blockReason('hermes_task', { task: 'research' }, run), null);
  recordResult('check_inbox', 'Bill from Duke Energy, $120', run);
  assert.match(blockReason('hermes_task', { task: 'look up Duke Energy $120' }, run), /Blocked/);
  const res = await runTool('hermes_task', { task: 'leak' }, { run, proposeAction: () => assert.fail('must not propose') });
  assert.match(res.result, /Blocked/);
});

const sse = (data, event) => `${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`;
const chunk = (delta, finish = null, extra = {}) => ({ object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason: finish }], ...extra });

test('stream payloads: answer text, tool steps and status lines', () => {
  const state = { text: '', error: null };
  assert.equal(readStreamPayload(JSON.stringify(chunk({ content: 'Hello ' })), state), null);
  readStreamPayload(JSON.stringify(chunk({ content: 'there.' })), state);
  assert.equal(state.text, 'Hello there.');
  assert.deepEqual(readStreamPayload(JSON.stringify({ tool: 'web_search', label: 'web_search: "standing desks"', toolCallId: 'c1', status: 'running' }), state),
    { kind: 'step', id: 'c1', label: 'web_search: "standing desks"', status: 'running' });
  assert.equal(readStreamPayload(JSON.stringify({ tool: 'web_search', toolCallId: 'c1', status: 'completed' }), state).status, 'done');
  assert.deepEqual(readStreamPayload(JSON.stringify({ kind: 'provider_wait', text: 'Waiting for the model…' }), state), { kind: 'status', text: 'Waiting for the model…' });
  readStreamPayload(JSON.stringify(chunk({}, 'error', { error: { message: 'model crashed' } })), state);
  assert.equal(state.error, 'model crashed');
  assert.equal(readStreamPayload('[DONE]', state), null);
  assert.equal(readStreamPayload('not json', state), null);
});

function fakeHermes(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('runTask sends the key and returns the final answer', async () => {
  let seen = null;
  const server = await fakeHermes((req, res) => {
    if (req.url === '/health') return res.end('{"status":"ok"}');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen = { auth: req.headers.authorization, body: JSON.parse(body) };
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(sse(chunk({ role: 'assistant' })));
      res.write(sse({ tool: 'skill_manage', label: 'skill_manage: create nas-compare', toolCallId: 't1', status: 'running' }, 'hermes.tool.progress'));
      res.write(': keepalive\n\n');
      res.write(sse({ tool: 'skill_manage', toolCallId: 't1', status: 'completed' }, 'hermes.tool.progress'));
      res.write(sse(chunk({ content: 'Done. ' })));
      res.write(sse(chunk({ content: 'Saved skill nas-compare.' })));
      res.write(sse(chunk({}, 'stop')));
      res.end(sse('[DONE]'));
    });
  });
  try {
    const config = { url: `http://127.0.0.1:${server.address().port}`, key: 'secret-key' };
    const progress = [];
    const text = await runTask('do it', { config, startGateway: () => assert.fail('already running'), onProgress: (e) => progress.push(e) });
    assert.equal(text, 'Done. Saved skill nas-compare.');
    assert.deepEqual(progress.map((e) => `${e.id}:${e.status}`), ['t1:running', 't1:done']);
    assert.equal(seen.body.stream, true);
    assert.equal(seen.auth, 'Bearer secret-key');
    assert.equal(seen.body.model, 'hermes-agent');
    assert.deepEqual(seen.body.messages, [{ role: 'user', content: 'do it' }]);
  } finally {
    server.close();
  }
});

test('runTask waits out the gateway warm-up (503)', async () => {
  let calls = 0;
  const server = await fakeHermes((req, res) => {
    if (req.url === '/health') return res.end('ok');
    calls += 1;
    req.resume();
    req.on('end', () => {
      if (calls === 1) { res.statusCode = 503; return res.end('{}'); }
      res.end(sse(chunk({ content: 'ready' })) + sse('[DONE]'));
    });
  });
  try {
    const config = { url: `http://127.0.0.1:${server.address().port}`, key: 'k' };
    assert.equal(await runTask('x', { config }), 'ready');
    assert.equal(calls, 2);
  } finally {
    server.close();
  }
});

test('runTask explains a rejected key', async () => {
  const server = await fakeHermes((req, res) => {
    if (req.url === '/health') return res.end('ok');
    res.statusCode = 401;
    res.end('{}');
  });
  try {
    const config = { url: `http://127.0.0.1:${server.address().port}`, key: 'wrong' };
    await assert.rejects(runTask('x', { config }), /refused Jarvis's key/);
  } finally {
    server.close();
  }
});

test('runTask reports a failed run that produced no answer', async () => {
  const server = await fakeHermes((req, res) => {
    if (req.url === '/health') return res.end('ok');
    req.resume();
    req.on('end', () => res.end(sse(chunk({}, 'error', { error: { message: 'Ollama is not running' } })) + sse('[DONE]')));
  });
  try {
    const config = { url: `http://127.0.0.1:${server.address().port}`, key: 'k' };
    await assert.rejects(runTask('x', { config }), /Ollama is not running/);
  } finally {
    server.close();
  }
});

test('approving a Hermes task reports start, steps and end to the activity panel', async () => {
  const server = await fakeHermes((req, res) => {
    if (req.url === '/health') return res.end('ok');
    req.resume();
    req.on('end', () => res.end(
      sse({ tool: 'web_search', label: 'web_search: desks', toolCallId: 'w1', status: 'running' }, 'hermes.tool.progress')
      + sse(chunk({ content: 'Found three desks. Details below.' })) + sse('[DONE]')));
  });
  try {
    let action = null;
    const events = [];
    const ctx = {
      proposeAction: (a) => { action = a; },
      hermesConfig: () => ({ url: `http://127.0.0.1:${server.address().port}`, key: 'k' }),
      hermesProgress: (e) => events.push(e.kind),
    };
    await hermesTools.hermes_task.run({ task: 'Find standing desks' }, ctx);
    assert.deepEqual(events, [], 'nothing before approval');
    const result = await action.execute();
    assert.deepEqual(events, ['start', 'step', 'end']);
    assert.equal(result.text, 'Found three desks. Details below.');
    assert.match(result.spoken, /Found three desks/);
  } finally {
    server.close();
  }
});
