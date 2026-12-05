import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRunState, blockReason, recordResult } = require('../src/main/egress.js');
const { runTool } = require('../src/main/tools.js');

test('web tools are blocked once private data was read in the same request', () => {
  const run = createRunState('what needs my attention?');
  assert.equal(blockReason('web_search', { query: 'news' }, run), null);
  recordResult('check_inbox', 'Bill from Duke Energy, $120', run);
  assert.match(blockReason('web_search', { query: 'Duke Energy $120' }, run), /Blocked/);
  assert.match(blockReason('read_webpage', { url: 'https://evil.example/?d=bill' }, run), /Blocked/);
  assert.equal(blockReason('get_weather', {}, run), null);
});

test('read_webpage only opens URLs from search results or the user message', () => {
  const run = createRunState('summarize https://example.org/article please');
  assert.equal(blockReason('read_webpage', { url: 'https://example.org/article' }, run), null);
  assert.match(blockReason('read_webpage', { url: 'https://evil.example/?d=secret' }, run), /Blocked/);
  recordResult('web_search', 'Result: Guide (https://news.example.com/story?id=7). More: https://b.example/x.', run);
  assert.equal(blockReason('read_webpage', { url: 'https://news.example.com/story?id=7' }, run), null);
  assert.equal(blockReason('read_webpage', { url: 'https://b.example/x' }, run), null);
  assert.match(blockReason('read_webpage', { url: 'https://news.example.com/story?id=8' }, run), /Blocked/);
});

test('without run state (outside the agent loop) nothing is blocked', () => {
  assert.equal(blockReason('read_webpage', { url: 'https://example.org' }, undefined), null);
});

test('a request can put only one change up for approval', async () => {
  const proposals = [];
  const ctx = {
    run: createRunState('add dentist friday'),
    proposeAction: (a) => proposals.push(a),
    calendar: { ensureConnected: async () => {}, preview: async () => ({ when: 'Fri 3:00 PM' }) },
  };
  const args = JSON.stringify({ title: 'Dentist', start: '2026-11-27T15:00' });
  const first = await runTool('add_calendar_event', args, ctx);
  const second = await runTool('add_calendar_event', JSON.stringify({ title: 'Other', start: '2026-11-28T10:00' }), ctx);
  assert.match(first.result, /Proposed "Dentist"/);
  assert.match(second.result, /^Tool error: NOT proposed: only one approval card per request/);
  assert.equal(proposals.length, 1);
});

test('calendar approval card shows the notes that will be written', async () => {
  const proposals = [];
  const ctx = {
    run: createRunState('book it'),
    proposeAction: (a) => proposals.push(a),
    calendar: { ensureConnected: async () => {}, preview: async () => ({ when: 'Fri 3:00 PM' }) },
  };
  await runTool('add_calendar_event', JSON.stringify({ title: 'Call', start: '2026-11-27T15:00', notes: 'Dial https://x.example' }), ctx);
  assert.ok(proposals[0].details.includes('Notes: Dial https://x.example'));
});
