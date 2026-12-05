'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createSseParser, createThinkSplitter } = require('../src/main/stream');

test('SSE parser returns payloads only once an event is complete', () => {
  const push = createSseParser();
  assert.deepEqual(push('data: {"a":1}\n'), []);
  assert.deepEqual(push('\ndata: [DONE]\n\n'), ['{"a":1}', '[DONE]']);
});

test('SSE parser handles CRLF line endings and ignores non-data lines', () => {
  const push = createSseParser();
  assert.deepEqual(push(': keepalive\r\n\r\ndata: x\r\n\r\n'), ['x']);
});

test('think splitter separates reasoning from content', () => {
  const s = createThinkSplitter();
  const events = [...s.push('<think>plan</think>Hello'), ...s.flush()];
  assert.deepEqual(events, [
    { kind: 'thinking', text: 'plan' },
    { kind: 'content', text: 'Hello' },
  ]);
});

test('think splitter handles tags split across chunks', () => {
  const s = createThinkSplitter();
  const events = [
    ...s.push('<thi'),
    ...s.push('nk>a</th'),
    ...s.push('ink>b'),
    ...s.flush(),
  ];
  assert.deepEqual(events, [
    { kind: 'thinking', text: 'a' },
    { kind: 'content', text: 'b' },
  ]);
});

test('think splitter flushes a trailing partial tag as text', () => {
  const s = createThinkSplitter();
  const events = [...s.push('a <'), ...s.flush()];
  assert.deepEqual(events, [
    { kind: 'content', text: 'a ' },
    { kind: 'content', text: '<' },
  ]);
});
