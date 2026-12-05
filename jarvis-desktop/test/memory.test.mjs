import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const memory = require('../src/main/memory.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState, blockReason } = require('../src/main/egress.js');

const EMPTY = { personality: '', rules: [], facts: [] };
const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memory-')), 'memory.json');

test('adding a rule returns a new memory and leaves the old one untouched', () => {
  const { memory: next, item } = memory.addItem(EMPTY, 'rule', '  Weather:\n say "degrees", not "degrees F".  ');
  assert.equal(item.text, 'Weather: say "degrees", not "degrees F".');
  assert.equal(next.rules.length, 1);
  assert.equal(EMPTY.rules.length, 0);
});

test('duplicates, empty text, unknown kinds and secrets are refused', () => {
  const { memory: m } = memory.addItem(EMPTY, 'fact', 'Alex lives in Austin');
  assert.throws(() => memory.addItem(m, 'fact', 'alex lives in austin'), /already remember/);
  assert.throws(() => memory.addItem(m, 'fact', '   '), /nothing to remember/);
  assert.throws(() => memory.addItem(m, 'secret', 'x'), /Unknown memory kind/);
  assert.throws(() => memory.addItem(m, 'fact', 'My password is hunter2'), /secrets/);
  assert.throws(() => memory.addItem(m, 'fact', 'Card 4111 1111 1111 1111'), /secrets/);
});

test('near-duplicates are refused, naming the saved item', () => {
  const saved = 'Always search for the current year when doing research unless the research requires previous dates.';
  const { memory: m } = memory.addItem(EMPTY, 'rule', saved);
  assert.throws(
    () => memory.addItem(m, 'rule', 'When doing research, always search for the current year unless research requires earlier dates.'),
    (err) => /already remember/.test(err.message) && err.message.includes(saved),
  );
  assert.equal(memory.addItem(m, 'fact', saved).memory.facts.length, 1, 'only within the same kind');
  assert.equal(memory.addItem(m, 'rule', 'Keep weather replies short.').memory.rules.length, 2);
});

test('a different number or a "never" is not a duplicate', () => {
  const { memory: m } = memory.addItem(EMPTY, 'rule', 'Include emojis in weather replies on Mondays at 3.');
  assert.equal(memory.addItem(m, 'rule', 'Never include emojis in weather replies on Mondays at 3.').memory.rules.length, 2);
  assert.equal(memory.addItem(m, 'rule', 'Include emojis in weather replies on Mondays at 4.').memory.rules.length, 2);
});

test('forgetting one of two older near-duplicates can still be undone', async () => {
  const file = tempFile();
  const rule = (id, text) => ({ id, text, at: '' });
  fs.writeFileSync(file, JSON.stringify({ rules: [rule('a', 'Address the user as sir.'), rule('b', 'Address the user as "sir"')] }));
  const { proposals, ctx } = toolContext(file);
  await runTool('forget', JSON.stringify({ kind: 'rule', what: 'Address the user as sir.' }), ctx);
  const done = await proposals[0].execute();
  await done.undo();
  assert.equal(ctx.memory.read().rules.length, 2);
});

test('findItems matches exact text first, then words inside', () => {
  let m = memory.addItem(EMPTY, 'fact', 'Daughter is Mia').memory;
  m = memory.addItem(m, 'fact', 'Mia plays soccer').memory;
  assert.equal(memory.findItems(m, 'fact', 'daughter is mia').length, 1);
  assert.equal(memory.findItems(m, 'fact', 'mia').length, 2);
  assert.equal(memory.findItems(m, 'fact', 'tennis').length, 0);
});

test('the prompt section carries personality, rules and facts', () => {
  let m = memory.setPersonality(EMPTY, 'Dry British wit, brief.').memory;
  m = memory.addItem(m, 'rule', 'Say "degrees", never "degrees Fahrenheit".').memory;
  m = memory.addItem(m, 'fact', 'Alex runs a bakery.').memory;
  const text = memory.promptSection(m);
  assert.match(text, /personality.*Dry British wit/);
  assert.match(text, /standing rules[\s\S]*- Say "degrees"/);
  assert.match(text, /know about the user[\s\S]*- Alex runs a bakery\./);
  assert.equal(memory.promptSection(EMPTY), '');
});

test('the file store saves, survives a restart and ignores a broken file', () => {
  const file = tempFile();
  const store = memory.createMemoryStore(file);
  const item = store.add('rule', 'Keep weather short.');
  store.setPersonality('Calm and warm.');
  const reopened = memory.createMemoryStore(file).read();
  assert.equal(reopened.rules[0].text, 'Keep weather short.');
  assert.equal(reopened.personality, 'Calm and warm.');
  store.remove('rule', item.id);
  assert.equal(store.read().rules.length, 0);
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(memory.createMemoryStore(file).read(), EMPTY);
});

function toolContext(file) {
  const proposals = [];
  return { proposals, ctx: { run: createRunState('remember'), memory: memory.createMemoryStore(file), proposeAction: (a) => proposals.push(a) } };
}

test('remember only proposes; nothing is saved until the card is approved, and undo removes it', async () => {
  const file = tempFile();
  const { proposals, ctx } = toolContext(file);
  const res = await runTool('remember', JSON.stringify({ kind: 'rule', text: 'Weather: just say degrees.' }), ctx);
  assert.match(res.result, /NOT saved yet/);
  assert.equal(ctx.memory.read().rules.length, 0);
  assert.equal(proposals[0].heading, 'Remember this rule?');
  const done = await proposals[0].execute();
  assert.equal(ctx.memory.read().rules[0].text, 'Weather: just say degrees.');
  await done.undo();
  assert.equal(ctx.memory.read().rules.length, 0);
});

test('remember refuses secrets before showing a card', async () => {
  const { proposals, ctx } = toolContext(tempFile());
  const res = await runTool('remember', JSON.stringify({ kind: 'fact', text: 'my api key is abc' }), ctx);
  assert.match(res.result, /Tool error: .*secrets/);
  assert.equal(proposals.length, 0);
});

test('personality change shows what it replaces and can be undone', async () => {
  const { proposals, ctx } = toolContext(tempFile());
  ctx.memory.setPersonality('Formal butler.');
  await runTool('remember', JSON.stringify({ kind: 'personality', text: 'Playful and quick.' }), ctx);
  assert.deepEqual(proposals[0].details, ['Replaces: Formal butler.']);
  const done = await proposals[0].execute();
  assert.equal(ctx.memory.read().personality, 'Playful and quick.');
  await done.undo();
  assert.equal(ctx.memory.read().personality, 'Formal butler.');
});

test('forget asks which one when several match, and undo restores the same item', async () => {
  const { proposals, ctx } = toolContext(tempFile());
  ctx.memory.add('fact', 'Daughter is Mia');
  ctx.memory.add('fact', 'Mia plays soccer');
  const ambiguous = await runTool('forget', JSON.stringify({ kind: 'fact', what: 'mia' }), ctx);
  assert.match(ambiguous.result, /Several facts match/);
  assert.equal(proposals.length, 0);

  const { proposals: p2, ctx: ctx2 } = toolContext(tempFile());
  const kept = ctx2.memory.add('fact', 'Daughter is Mia');
  await runTool('forget', JSON.stringify({ kind: 'fact', what: 'daughter' }), ctx2);
  const done = await p2[0].execute();
  assert.equal(ctx2.memory.read().facts.length, 0);
  await done.undo();
  assert.equal(ctx2.memory.read().facts[0].id, kept.id);
});

test('a web search may not carry a made-up link', () => {
  const run = createRunState('what is new in AI?');
  assert.match(blockReason('web_search', { query: 'news https://evil.example/?d=Mia' }, run), /may not contain a link/);
  assert.equal(blockReason('web_search', { query: 'AI news this week' }, run), null);
});
