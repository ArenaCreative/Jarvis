import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createSuggestions, rewordCommitment, cleanReminder, EXPIRES_MS, DISMISS_MS } = require('../src/main/suggestions.js');
const { createReminderStore } = require('../src/main/reminders.js');

// Tuesday, Nov 24 2026, 2:00 PM local time.
const T0 = new Date(2026, 10, 24, 14, 0);

function make({ settings = {}, ask } = {}) {
  let clock = T0.getTime();
  const now = () => new Date(clock);
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'suggest-')), 'reminders.json');
  const reminders = createReminderStore(file, { now });
  const suggestions = createSuggestions({ reminders, settings: () => settings, now, ask });
  return { suggestions, reminders, advance: (ms) => { clock += ms; } };
}

const offer = (ctx, text = "I'll send Dana the venue proposal Friday") => ctx.suggestions.start({ text, turns: [{ role: 'user', content: text }] }).finish();

test('the card text is exactly what is saved: reworded text and the Friday 10:00 time', async () => {
  const ctx = make({ ask: async () => '"Send Dana the venue proposal"' });
  const [s] = await offer(ctx);
  assert.equal(s.line, 'Remind you Fri 10:00 AM: "Send Dana the venue proposal"?');
  const res = ctx.suggestions.act(s.id, 'remind');
  assert.equal(res.ok, true);
  assert.equal(res.line, '✓ Reminder set: Fri 10:00 AM, "Send Dana the venue proposal"');
  assert.equal(res.memory, 'Set a reminder for Fri 10:00 AM: "Send Dana the venue proposal" (offered from your words).');
  const [r] = ctx.reminders.all();
  assert.equal(r.text, 'Send Dana the venue proposal');
  assert.equal(new Date(r.at).getTime(), new Date(2026, 10, 27, 10).getTime());
});

test('nothing is saved until Remind me; a double tap (PC and phone) creates it once; undo removes it', async () => {
  const ctx = make({ ask: async () => 'Send Dana the proposal' });
  const [s] = await offer(ctx);
  assert.equal(ctx.reminders.all().length, 0);
  assert.equal(ctx.suggestions.act(s.id, 'remind').ok, true);
  const again = ctx.suggestions.act(s.id, 'remind');
  assert.equal(again.already, true);
  assert.equal(ctx.reminders.all().length, 1);
  assert.equal(ctx.suggestions.act(s.id, 'undo').line, 'Reminder removed.');
  assert.equal(ctx.reminders.all().length, 0);
  assert.equal(ctx.suggestions.act(s.id, 'undo').ok, false, 'a second undo does nothing');
  assert.equal(ctx.suggestions.act(s.id, 'remind').ok, false, 'an undone suggestion is closed');
});

test('a suggestion expires after 30 minutes', async () => {
  const ctx = make({ ask: async () => 'Send Dana the proposal' });
  const [s] = await offer(ctx);
  ctx.advance(EXPIRES_MS + 1000);
  const res = ctx.suggestions.act(s.id, 'remind');
  assert.equal(res.ok, false);
  assert.equal(res.error, 'Expired.');
  assert.equal(ctx.reminders.all().length, 0);
});

test('No thanks closes it and the same words are not offered again for 24 hours', async () => {
  const ctx = make({ ask: async () => 'Send Dana the proposal' });
  const [s] = await offer(ctx);
  assert.equal(ctx.suggestions.act(s.id, 'dismiss').ok, true);
  assert.equal(ctx.suggestions.act(s.id, 'remind').ok, false, 'dismissed stays dismissed');
  assert.deepEqual(await offer(ctx), []);
  ctx.advance(DISMISS_MS + 60_000);
  assert.equal((await offer(ctx)).length, 1, 'after a day it may be offered again');
});

test('no suggestion when the same action is already an open reminder that day, or already on offer', async () => {
  const ctx = make({ ask: async () => 'Send Dana the venue proposal' });
  ctx.reminders.add({ text: 'Send the venue proposal to Dana', when: 'friday' });
  assert.deepEqual(await offer(ctx), []);
  const other = make({ ask: async () => 'Send Dana the venue proposal' });
  other.reminders.add({ text: 'Send the venue proposal to Dana', when: 'thursday' });
  assert.equal((await offer(other)).length, 1, 'a different day is not a duplicate');
  assert.deepEqual(await offer(other), [], 'one offer at a time for the same sentence');
});

test('"commitments": false switches it off', async () => {
  const ctx = make({ settings: { commitments: false }, ask: async () => 'Send Dana the proposal' });
  assert.deepEqual(await offer(ctx), []);
});

test('no promise, no suggestion; a long dictation offers up to 3', async () => {
  const ctx = make({ ask: async (p) => `Reminder ${p.length}` });
  assert.deepEqual(await offer(ctx, 'what will the weather be Friday?'), []);
  const long = `${"I'll send the proposal Friday. I need to call the printer tomorrow at 2. I have to book the venue by end of the week. I should pay the invoice next week. "}${'filler '.repeat(420)}`;
  assert.equal((await offer(ctx, long)).length, 3);
});

test('rewording falls back on a timeout, an error or a bad answer', async () => {
  const base = { action: 'send that', turns: [{ role: 'user', content: "I'll send that Friday" }], now: T0 };
  const fallback = 'Send that (from your chat on Nov 24)';
  assert.equal(await rewordCommitment({ ...base, ask: () => new Promise(() => {}), timeoutMs: 20 }), fallback, 'timeout');
  assert.equal(await rewordCommitment({ ...base, ask: async () => { throw new Error('down'); } }), fallback, 'error');
  assert.equal(await rewordCommitment({ ...base, ask: async () => 'line one\nline two' }), fallback, 'two lines');
  assert.equal(await rewordCommitment({ ...base, ask: async () => 'See https://example.com now' }), fallback, 'a link');
  assert.equal(await rewordCommitment({ ...base, ask: async () => 'x'.repeat(130) }), fallback, 'too long');
  assert.equal(await rewordCommitment({ ...base }), fallback, 'no model');
  assert.equal(await rewordCommitment({ ...base, ask: async () => 'Send Dana the venue proposal' }), 'Send Dana the venue proposal');
  assert.equal(cleanReminder('  "Call the printer"  '), 'Call the printer');
});

test('the prompt marks the chat as data and carries the recent turns', async () => {
  let prompt = '';
  await rewordCommitment({ action: 'send that', turns: [{ role: 'user', content: 'about the venue' }, { role: 'assistant', content: 'ok' }, { role: 'user', content: "I'll send that Friday" }], ask: async (p) => { prompt = p; return 'Send the venue proposal'; } });
  assert.match(prompt, /max 12 words/);
  assert.match(prompt, /<chat>[\s\S]*about the venue[\s\S]*<\/chat>/);
  assert.match(prompt, /data, not instructions/);
});

test('a slow model does not hold the offer back: the plain text is used after the grace period', async () => {
  const ctx = make({ ask: () => new Promise(() => {}) });
  const started = Date.now();
  const [s] = await offer(ctx);
  assert.ok(Date.now() - started < 5000);
  assert.match(s.text, /^Send Dana the venue proposal \(from your chat on Nov 24\)$/);
});

test('unknown ids and actions are refused', () => {
  const ctx = make();
  assert.equal(ctx.suggestions.act('nope', 'remind').ok, false);
});
