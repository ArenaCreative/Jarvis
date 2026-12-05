import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { freebuffTools, buildBrief } = require('../src/main/freebuff-tools.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { createRunState, blockReason, recordResult } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');

test('buildBrief labels the kind of work, adds the folder and Premiere hints, refuses an empty brief', () => {
  assert.equal(buildBrief({ task: 'Write a script that renames my photos by date.', kind: 'coding', folder: 'D:\\Photos' }),
    'Coding (from Jarvis):\n\nWrite a script that renames my photos by date.\n\nWork in: D:\\Photos');
  assert.match(buildBrief({ task: 'Tighten the pauses.', kind: 'premiere' }), /^Premiere Pro editing \(from Jarvis\):[\s\S]*premiere-pro MCP tools/);
  assert.throws(() => buildBrief({ task: '  ', kind: 'coding' }), /Write the task brief first/);
  assert.equal(buildBrief({ task: 'x'.repeat(5000), kind: 'other' }).length, 'Complex task (from Jarvis):\n\n'.length + 4000);
});

test('the hand-off only proposes; approving copies the exact brief and opens the Freebuff app', async () => {
  const cards = [];
  const copied = [];
  const launched = [];
  const ctx = {
    proposeAction: (c) => cards.push(c),
    clipboard: { writeText: (t) => copied.push(t) },
    apps: { launch: async (name, matcher) => { launched.push([name, typeof matcher]); return name; } },
  };
  const out = await freebuffTools.freebuff_handoff.run({ task: 'Build a small app that tracks invoices.', kind: 'coding' }, ctx);
  assert.match(out, /Nothing is copied or opened until the user approves/);
  assert.deepEqual([copied, launched], [[], []], 'nothing happens before approval');
  const card = cards[0];
  assert.equal(card.confirmLabel, 'Copy & open Freebuff');
  assert.equal(card.details[0], 'Coding (from Jarvis):\n\nBuild a small app that tracks invoices.', 'the card shows the exact text');
  assert.match(card.details[1], /runs its AI in the cloud: this text, and any files it reads, leave your PC/);
  const done = await card.execute();
  assert.deepEqual(copied, [card.details[0]]);
  assert.deepEqual(launched, [['Freebuff', 'function']], 'the desktop app is opened through the normal app launcher');
  assert.match(done.spoken, /Control V and Enter/);
});

test('the hand-off still works after private data (it is card-gated and shows the exact text)', () => {
  // A Premiere hand-off reads the (private) project status first; blocking it like web search
  // silently refused every Premiere hand-off. Nothing leaves without the card.
  const run = createRunState('In Premiere, tighten all the pauses in this sequence');
  recordResult('premiere_status', 'project info', run);
  assert.equal(blockReason('freebuff_handoff', { task: 'x' }, run), null);
  assert.match(blockReason('web_search', { query: 'x' }, run), /Blocked/, 'web search stays blocked');
});

test('routing: tools and prompt send coding/Premiere to Freebuff, other multi-step jobs to Hermes', () => {
  const spec = (name) => TOOL_SPECS.find((t) => t.function.name === name)?.function.description || '';
  assert.match(spec('freebuff_handoff'), /^THE tool for ANY request to write, build, fix or change code/);
  assert.match(spec('hermes_task'), /^NOT for writing or fixing code/);
  assert.match(spec('hermes_task'), /Coding and Premiere Pro editing go to freebuff_handoff instead/);
  assert.doesNotMatch(spec('hermes_task'), /writing or editing files, coding,/);
  const prompt = systemPrompt();
  assert.match(prompt, /ROUTING: do simple things yourself/);
  assert.match(prompt, /→ freebuff_handoff/);
  assert.match(prompt, /→ hermes_task/);
});
