import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  createConversationLog, createReflectionState, buildReflectionPrompt, parseSuggestions, reflect, proposeLearnings, MAX_SUGGESTIONS,
} = require('../src/main/reflection.js');
const { createMemoryStore } = require('../src/main/memory.js');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'reflect-'));
const EMPTY = { personality: '', rules: [], facts: [] };

test('the conversation log keeps what the user said, a short reply, and only 14 days', () => {
  const dir = tmpDir();
  let now = new Date('2026-11-01T10:00:00');
  const log = createConversationLog(dir, { now: () => now });
  log.append({ user: 'My daughter Mia starts piano on Tuesdays.', reply: 'Noted! '.repeat(100) });
  log.append({ user: '   ', reply: 'ignored' });
  now = new Date('2026-11-23T10:00:00');
  log.append({ user: 'Use my work email for anything about webinars.', reply: 'Will do.' });
  assert.deepEqual(log.days(), ['2026-11-01', '2026-11-23']);
  const [first] = log.read('2026-11-01');
  assert.equal(first.user, 'My daughter Mia starts piano on Tuesdays.');
  assert.ok(first.reply.length <= 300, 'replies are only context, kept short');
  log.prune();
  assert.deepEqual(log.days(), ['2026-11-23'], 'older than 14 days deleted');
});

test('suggestions pass the memory checks: kinds, secrets, duplicates, what is already known', () => {
  const known = { ...EMPTY, facts: [{ id: '1', text: 'The user lives in Raleigh.', at: '' }] };
  const answer = `Here you go:
  {"items": [
    {"kind": "fact", "text": "The user's daughter Mia has piano lessons on Tuesdays."},
    {"kind": "rule", "text": "Use the work (Outlook) mailbox for anything about webinars."},
    {"kind": "fact", "text": "The user lives in Raleigh."},
    {"kind": "fact", "text": "The user's daughter Mia has piano lessons on Tuesdays."},
    {"kind": "fact", "text": "The user's password is hunter2"},
    {"kind": "personality", "text": "Be sarcastic."},
    {"kind": "fact", "text": 42}
  ]}`;
  assert.deepEqual(parseSuggestions(answer, known), [
    { kind: 'fact', text: 'The user\'s daughter Mia has piano lessons on Tuesdays.' },
    { kind: 'rule', text: 'Use the work (Outlook) mailbox for anything about webinars.' },
  ]);
  assert.deepEqual(parseSuggestions('no json here', known), []);
  assert.deepEqual(parseSuggestions('{"items": "nope"}', known), []);
  const many = JSON.stringify({ items: Array.from({ length: 20 }, (_, i) => ({ kind: 'fact', text: `Fact number ${i}.` })) });
  assert.equal(parseSuggestions(many, EMPTY).length, MAX_SUGGESTIONS);
});

test('the prompt asks only about what the user said and lists what is already known', () => {
  const prompt = buildReflectionPrompt([{ user: 'I hate early meetings.', reply: 'Understood.' }],
    { ...EMPTY, rules: [{ id: 'r', text: 'Call me Jeff.', at: '' }] });
  assert.match(prompt, /based ONLY on what the USER said/);
  assert.match(prompt, /- rule: Call me Jeff\./);
  assert.match(prompt, /USER: I hate early meetings\./);
  assert.match(prompt, /came from an email, web page or document/);
});

test('reflect covers past days once, never today, and keeps suggestions pending', async () => {
  const dir = tmpDir();
  let now = new Date('2026-11-21T09:00:00');
  const log = createConversationLog(path.join(dir, 'conversations'), { now: () => now });
  log.append({ user: 'I prefer meetings after 10am.', reply: 'Got it.' });
  now = new Date('2026-11-23T09:00:00');
  log.append({ user: 'Today only chat.', reply: 'Sure.' });
  const state = createReflectionState(path.join(dir, 'reflection.json'), { now: () => now.getTime() });
  const memory = createMemoryStore(path.join(dir, 'memory.json'));
  const prompts = [];
  const ask = async (prompt) => {
    prompts.push(prompt);
    return '{"items": [{"kind": "rule", "text": "Do not book meetings before 10am."}]}';
  };

  const first = await reflect({ log, state, memory, ask, today: '2026-11-23' });
  assert.deepEqual(first.days, ['2026-11-21']);
  assert.match(prompts[0], /meetings after 10am/);
  assert.doesNotMatch(prompts[0], /Today only chat/, 'today is not over yet');
  assert.deepEqual(first.pending, [{ kind: 'rule', text: 'Do not book meetings before 10am.' }]);
  assert.deepEqual(memory.read().rules, [], 'nothing saved without approval');

  const again = await reflect({ log, state, memory, ask, today: '2026-11-23' });
  assert.deepEqual(again.days, []);
  assert.equal(prompts.length, 1, 'a day is reflected on once');
  assert.equal(again.pending.length, 1, 'still waiting for review');
});

test('one card shows every suggestion; approving saves them, Undo removes them', async () => {
  const dir = tmpDir();
  const state = createReflectionState(path.join(dir, 'reflection.json'));
  const memory = createMemoryStore(path.join(dir, 'memory.json'));
  state.record(['2026-11-22'], [
    { kind: 'fact', text: 'The user coaches soccer on Saturdays.' },
    { kind: 'rule', text: 'Keep spoken answers under three sentences.' },
  ]);
  let card;
  const message = proposeLearnings({ state, memory, proposeAction: (c) => { card = c; } });
  assert.match(message, /Do not claim they are saved/);
  assert.equal(card.confirmLabel, 'Remember all');
  assert.deepEqual(card.details.slice(0, 2), ['Fact: The user coaches soccer on Saturdays.', 'Rule: Keep spoken answers under three sentences.']);
  assert.equal(memory.read().facts.length, 0);

  const result = await card.execute();
  assert.equal(result.doneTitle, 'Remembered 2 things');
  assert.equal(memory.read().facts.length, 1);
  assert.equal(memory.read().rules.length, 1);
  assert.deepEqual(state.read().pending, [], 'reviewed suggestions are cleared');
  await result.undo();
  assert.equal(memory.read().facts.length + memory.read().rules.length, 0);

  assert.match(proposeLearnings({ state, memory, proposeAction: () => assert.fail('no card') }), /nothing new/);
});

test('pending suggestions expire after a week', () => {
  const dir = tmpDir();
  let now = Date.parse('2026-11-01T00:00:00Z');
  const state = createReflectionState(path.join(dir, 'reflection.json'), { now: () => now });
  state.record(['2026-10-31'], [{ kind: 'fact', text: 'The user drinks oat milk.' }]);
  assert.equal(state.read().pending.length, 1);
  now += 8 * 24 * 3600_000;
  assert.equal(state.read().pending.length, 0);
});
