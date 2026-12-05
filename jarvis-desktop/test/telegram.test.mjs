import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTelegram, splitText, inQuietHours, METHODS } = require('../src/main/telegram.js');
const { createActionRegistry } = require('../src/main/actions.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { telegramTools } = require('../src/main/telegram-tools.js');
const { MEDIA_EXTS } = require('../src/main/media.js');

const TOKEN = '123456:SECRET-token';
const OWNER = 7;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const yesNo = (t) => (/^yes$/i.test(t) ? 'yes' : /^no$/i.test(t) ? 'no' : null);

/** A Telegram with every network call faked. `updates` are served by getUpdates, then it waits for stop(). */
function make({ paired = true, settings = {}, busy = () => false, onRequest, transcribe, fileBytes = Buffer.from('ogg'), suggestion } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-telegram-'));
  const storeFile = path.join(dir, 'telegram.json');
  if (paired) fs.writeFileSync(storeFile, JSON.stringify({ owner: { userId: OWNER, chatId: OWNER }, offset: 0 }));
  const calls = []; // { method, body }
  const updates = [];
  let messageId = 100;
  const fetchImpl = async (url, init = {}) => {
    const file = /\/file\/bot[^/]+\/(.+)$/.exec(url);
    if (file) return { ok: true, status: 200, arrayBuffer: async () => fileBytes };
    const method = /\/bot[^/]+\/(\w+)$/.exec(url)[1];
    const body = JSON.parse(init.body || '{}');
    calls.push({ method, body });
    if (method === 'getUpdates') {
      if (updates.length) return { ok: true, status: 200, json: async () => ({ ok: true, result: updates.splice(0) }) };
      await new Promise((resolve) => init.signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('aborted');
    }
    const result = method === 'sendMessage' ? { message_id: (messageId += 1) } : method === 'getFile' ? { file_path: 'voice/file_1.oga' } : true;
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  const sent = [];
  const reminders = { done: [], snooze: [], bills: [] };
  let actions;
  const telegram = createTelegram({
    fetchImpl,
    token: () => TOKEN,
    settings: () => ({ enabled: true, notify: ['reminders', 'outlook', 'meetings', 'bills', 'notices'], quietHours: '', ...settings }),
    storeFile,
    actions: { confirm: (id) => actions.confirm(id), cancel: (id) => actions.cancel(id), undo: (id) => actions.undo(id) },
    reminders: { done: (id) => reminders.done.push(id), snooze: (id, o) => reminders.snooze.push([id, o.minutes]) },
    billRemind: (id) => { reminders.bills.push(id); return 'Reminder card shown.'; },
    suggestion,
    parseYesNo: yesNo,
    isBusy: busy,
    stopCurrent: () => sent.push('stopCurrent'),
    stopNotes: async () => { sent.push('stopNotes'); return 'Stopped. Notes are being written.'; },
    transcribe: transcribe ||(async () => 'hello from the phone'),
    onRequest: onRequest || (async ({ text }) => ({ reply: `echo: ${text}` })),
    random: () => 123456,
    notice: (text) => sent.push(`notice:${text}`),
    sleep: () => flush(), // a real event-loop turn, so a waiting drain never starves the test
  });
  actions = createActionRegistry((channel, payload) => telegram.onChannel(channel, payload));
  const texts = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.body.text);
  const msg = (text, { from = OWNER, chat = { id: OWNER, type: 'private' }, ...rest } = {}) => ({ message: { from: { id: from }, chat, text, ...rest } });
  const cb = (data, { from = OWNER, chat = { id: OWNER, type: 'private' } } = {}) => ({
    callback_query: { id: 'q1', from: { id: from }, data, message: { message_id: 55, chat, text: 'orig' } },
  });
  return { telegram, actions, calls, texts, updates, msg, cb, storeFile, sent, reminders };
}

const proposeOne = (ctx, execute) => ctx.actions.propose({ heading: 'Create task?', title: 'Call Ana', details: ['Due: Friday'], execute });

test('Bot API methods are an allowlist', () => {
  assert.deepEqual([...METHODS].sort(), ['answerCallbackQuery', 'editMessageReplyMarkup', 'editMessageText', 'getFile', 'getUpdates', 'sendChatAction', 'sendMessage', 'sendVoice']);
});

test('the right code pairs the sender and saves only the numeric ids', async () => {
  const ctx = make({ paired: false });
  const { code } = ctx.telegram.createPairingCode();
  ctx.telegram.stop();
  assert.equal(code, '123456');
  await ctx.telegram.handleUpdate(ctx.msg(`/start ${code}`, { from: 42, chat: { id: 42, type: 'private' } }));
  assert.equal(ctx.telegram.isPaired(), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(ctx.storeFile, 'utf8')).owner, { userId: 42, chatId: 42 });
  assert.match(ctx.texts()[0], /^Paired/);
});

test('a wrong code is ignored without a reply, and five wrong ones lock pairing', async () => {
  const ctx = make({ paired: false });
  ctx.telegram.createPairingCode();
  ctx.telegram.stop();
  for (let i = 0; i < 5; i += 1) await ctx.telegram.handleUpdate(ctx.msg('/start 000000', { from: 9, chat: { id: 9, type: 'private' } }));
  await ctx.telegram.handleUpdate(ctx.msg('/start 123456', { from: 9, chat: { id: 9, type: 'private' } })); // right code, but locked
  assert.equal(ctx.telegram.isPaired(), false);
  assert.deepEqual(ctx.texts(), []);
});

test('an expired code is ignored', async () => {
  let clock = 1_000_000;
  const ctx = make({ paired: false });
  const t = createTelegram({
    fetchImpl: async (url, init) => {
      await new Promise((resolve) => init.signal.addEventListener('abort', resolve, { once: true }));
      throw new Error('aborted');
    },
    token: () => TOKEN, settings: () => ({ enabled: true, notify: [], quietHours: '' }), storeFile: ctx.storeFile,
    actions: {}, reminders: {}, parseYesNo: yesNo, isBusy: () => false, stopCurrent() {}, transcribe: async () => '', onRequest: async () => ({}),
    random: () => 123456, now: () => clock, sleep: async () => {},
  });
  t.createPairingCode();
  t.stop();
  clock += 10 * 60_000 + 1;
  await t.handleUpdate(ctx.msg('/start 123456'));
  assert.equal(t.isPaired(), false);
});

test('pairing from a group chat or without a code never works', async () => {
  const ctx = make({ paired: false });
  ctx.telegram.createPairingCode();
  ctx.telegram.stop();
  await ctx.telegram.handleUpdate(ctx.msg('/start 123456', { from: 9, chat: { id: -100, type: 'group' } }));
  await ctx.telegram.handleUpdate(ctx.msg('hello'));
  assert.equal(ctx.telegram.isPaired(), false);
});

test('after pairing, strangers and group chats are ignored silently', async () => {
  let asked = 0;
  const ctx = make({ onRequest: async () => { asked += 1; return { reply: 'x' }; } });
  await ctx.telegram.handleUpdate(ctx.msg('hello', { from: 99, chat: { id: 99, type: 'private' } }));
  await ctx.telegram.handleUpdate(ctx.msg('hello', { from: OWNER, chat: { id: -5, type: 'group' } }));
  await ctx.telegram.handleUpdate(ctx.msg('/unpair', { from: 99, chat: { id: 99, type: 'private' } }));
  await ctx.telegram.handleUpdate(ctx.cb('ap:abc', { from: 99 }));
  assert.equal(asked, 0);
  assert.equal(ctx.telegram.isPaired(), true);
  assert.deepEqual(ctx.calls, []);
});

test('pairing refuses when already paired or switched off', () => {
  const ctx = make();
  assert.throws(() => ctx.telegram.createPairingCode(), /already paired/);
  const off = make({ paired: false, settings: { enabled: false } });
  assert.throws(() => off.telegram.createPairingCode(), /switched off/);
});

test('a text message runs the request and the answer comes back with plain-text links', async () => {
  const ctx = make({ onRequest: async ({ text }) => ({ reply: `answer to ${text}`, links: [{ title: 'Site', url: 'https://a.example/x' }] }) });
  await ctx.telegram.handleUpdate(ctx.msg('what is up'));
  const sent = ctx.calls.filter((c) => c.method === 'sendMessage');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.text, 'answer to what is up\n\nLinks:\n1. Site — https://a.example/x');
  assert.equal('parse_mode' in sent[0].body, false, 'plain text only');
  assert.ok(ctx.calls.some((c) => c.method === 'sendChatAction' && c.body.action === 'typing'));
});

test('long answers are split at 4000 characters', () => {
  const parts = splitText(`${'a'.repeat(3000)}\n${'b'.repeat(3000)}`);
  assert.equal(parts.length, 2);
  assert.ok(parts.every((p) => p.length <= 4000));
});

test('requests queue one at a time: max 3 waiting, "Busy" while another runs', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const order = [];
  const ctx = make({ onRequest: async ({ text }) => { order.push(text); if (text === 'one') await gate; return { reply: `done ${text}` }; } });
  const first = ctx.telegram.handleUpdate(ctx.msg('one'));
  await flush();
  const rest = ['two', 'three', 'four', 'five'].map((t) => ctx.telegram.handleUpdate(ctx.msg(t)));
  await flush();
  assert.ok(ctx.texts().filter((t) => t.startsWith('Busy')).length >= 3);
  assert.ok(ctx.texts().some((t) => t.startsWith('Too many')), 'the 4th waiting request is refused');
  release();
  await Promise.all([first, ...rest]);
  assert.deepEqual(order, ['one', 'two', 'three', 'four']);
});

test('a request waits while the PC is busy', async () => {
  let busy = true;
  const ctx = make({ busy: () => busy, onRequest: async () => ({ reply: 'ok' }) });
  const run = ctx.telegram.handleUpdate(ctx.msg('hi'));
  await flush();
  assert.ok(ctx.texts().some((t) => t.startsWith('Busy')));
  assert.ok(!ctx.texts().includes('ok'));
  busy = false;
  await run;
  assert.ok(ctx.texts().includes('ok'));
});

test('/stop aborts the request and clears the queue; /status and /unpair work', async () => {
  const ctx = make({ onRequest: ({ signal }) => new Promise((resolve) => signal.addEventListener('abort', () => resolve({ aborted: true }))) });
  const job = ctx.telegram.handleUpdate(ctx.msg('long job'));
  await flush();
  await ctx.telegram.handleUpdate(ctx.msg('/status'));
  assert.match(ctx.texts().at(-1), /^Working/);
  await ctx.telegram.handleUpdate(ctx.msg('/stop'));
  await job;
  assert.ok(ctx.sent.includes('stopCurrent'));
  assert.ok(ctx.texts().includes('Stopped.'));
  assert.ok(!ctx.texts().some((t) => /interrupted/.test(t)), 'a user stop is not reported as an interruption');
  await ctx.telegram.handleUpdate(ctx.msg('/unpair'));
  assert.equal(ctx.telegram.isPaired(), false);
  assert.equal(JSON.parse(fs.readFileSync(ctx.storeFile, 'utf8')).owner, null);
});

test('/stopnotes ends the meeting recording and replies with what main says; a stranger cannot', async () => {
  const ctx = make();
  await ctx.telegram.handleUpdate(ctx.msg('/stopnotes'));
  assert.ok(ctx.sent.includes('stopNotes'));
  assert.equal(ctx.texts().at(-1), 'Stopped. Notes are being written.');
  await ctx.telegram.handleUpdate(ctx.msg('/stopnotes', { from: 99, chat: { id: 99, type: 'private' } }));
  assert.equal(ctx.sent.filter((s) => s === 'stopNotes').length, 1);
});

test('a voice note is transcribed, echoed as Heard, then answered', async () => {
  let got;
  const ctx = make({ transcribe: async (o) => { got = o; return 'remind me to call Ana'; }, onRequest: async ({ text }) => ({ reply: `ok: ${text}` }) });
  await ctx.telegram.handleUpdate(ctx.msg(undefined, { voice: { file_id: 'F1', file_size: 1000 } }));
  assert.equal(got.ext, 'oga');
  assert.ok(MEDIA_EXTS.has('oga'));
  assert.deepEqual(ctx.texts(), ['Heard: "remind me to call Ana"', 'ok: remind me to call Ana']);
});

test('a too-large voice note is refused before any download', async () => {
  const ctx = make();
  await ctx.telegram.handleUpdate(ctx.msg(undefined, { voice: { file_id: 'F1', file_size: 30 * 1024 * 1024 } }));
  assert.ok(!ctx.calls.some((c) => c.method === 'getFile'));
  assert.match(ctx.texts()[0], /too large/);
});

test('an approval card is mirrored with Approve and Cancel; the phone approves and execute runs once', async () => {
  const ctx = make();
  let ran = 0;
  const id = proposeOne(ctx, async () => { ran += 1; return { doneTitle: 'Created: Call Ana', undo: async () => {}, undoneTitle: 'Removed' }; });
  await flush();
  const card = ctx.calls.find((c) => c.method === 'sendMessage');
  assert.match(card.body.text, /Create task\?\nCall Ana\n\nDue: Friday/);
  assert.deepEqual(card.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), [`ap:${id}`, `cx:${id}`]);
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`));
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`)); // double tap
  assert.equal(ran, 1);
  const edit = ctx.calls.find((c) => c.method === 'editMessageText');
  assert.match(edit.body.text, /Done: Created: Call Ana/);
  assert.deepEqual(edit.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), [`un:${id}`]);
  assert.equal(ctx.calls.filter((c) => c.method === 'answerCallbackQuery').at(-1).body.text, 'Already answered or expired.');
});

test('approving on the PC then tapping on the phone runs execute once', async () => {
  const ctx = make();
  let ran = 0;
  const id = proposeOne(ctx, async () => { ran += 1; return { doneTitle: 'x' }; });
  await flush();
  await ctx.actions.confirm(id); // the PC window
  await ctx.telegram.answeredOnPc(id, { line: 'Done on the PC: x' });
  assert.match(ctx.calls.find((c) => c.method === 'editMessageText').body.text, /Done on the PC/);
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`));
  assert.equal(ran, 1);
});

test('Cancel on the phone cancels the same card; nothing runs', async () => {
  const ctx = make();
  let ran = 0;
  const id = proposeOne(ctx, async () => { ran += 1; return { doneTitle: 'x' }; });
  await flush();
  await ctx.telegram.handleUpdate(ctx.cb(`cx:${id}`));
  await assert.rejects(ctx.actions.confirm(id), /no longer pending/);
  assert.equal(ran, 0);
  assert.match(ctx.calls.find((c) => c.method === 'editMessageText').body.text, /Cancelled\./);
});

test('a stranger\'s button press is ignored and an invalid callback_data does nothing', async () => {
  const ctx = make();
  let ran = 0;
  const id = proposeOne(ctx, async () => { ran += 1; return { doneTitle: 'x' }; });
  await flush();
  const before = ctx.calls.length;
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`, { from: 99 }));
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`, { chat: { id: -1, type: 'group' } }));
  await ctx.telegram.handleUpdate(ctx.cb('ap:../../etc'));
  assert.equal(ran, 0);
  const after = ctx.calls.slice(before);
  assert.equal(after.length, 1, 'only the owner\'s malformed press is answered');
  assert.equal(after[0].body.text, 'Not recognised');
});

test('an expired card does nothing and is edited to Expired', async () => {
  let clock = 1_000;
  const ctx = make();
  const actions = createActionRegistry((c, p) => ctx.telegram.onChannel(c, p), { now: () => clock, ttlMs: 60_000 });
  const t = createTelegram({
    fetchImpl: async (url, init) => {
      const method = /\/bot[^/]+\/(\w+)$/.exec(url)[1];
      ctx.calls.push({ method, body: JSON.parse(init.body || '{}') });
      return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 1 } }) };
    },
    token: () => TOKEN, settings: () => ({ enabled: true, notify: [], quietHours: '' }), storeFile: ctx.storeFile,
    actions, reminders: {}, parseYesNo: yesNo, isBusy: () => false, stopCurrent() {}, transcribe: async () => '', onRequest: async () => ({}), sleep: async () => {},
  });
  let ran = 0;
  const id = actions.propose({ heading: 'h', title: 't', details: [], execute: async () => { ran += 1; return { doneTitle: 'x' }; } });
  await t.mirrorConfirm({ id, heading: 'h', title: 't', details: [], ttlMs: 60_000 });
  clock += 60_001;
  await t.handleUpdate(ctx.cb(`ap:${id}`));
  assert.equal(ran, 0);
  assert.match(ctx.calls.find((c) => c.method === 'editMessageText').body.text, /Expired/);
  t.stop();
});

test('Undo on the phone runs the undo once', async () => {
  const ctx = make();
  let undone = 0;
  const id = proposeOne(ctx, async () => ({ doneTitle: 'Created', undo: async () => { undone += 1; }, undoneTitle: 'Removed it' }));
  await flush();
  await ctx.telegram.handleUpdate(ctx.cb(`ap:${id}`));
  await ctx.telegram.handleUpdate(ctx.cb(`un:${id}`));
  await ctx.telegram.handleUpdate(ctx.cb(`un:${id}`));
  assert.equal(undone, 1);
  assert.match(ctx.calls.filter((c) => c.method === 'editMessageText').at(-1).body.text, /Removed it/);
});

test('a typed yes or no on the phone answers the newest pending card', async () => {
  const ctx = make();
  const ran = [];
  const first = proposeOne(ctx, async () => { ran.push('first'); return { doneTitle: 'a' }; });
  proposeOne(ctx, async () => { ran.push('second'); return { doneTitle: 'b' }; });
  await flush();
  await ctx.telegram.handleUpdate(ctx.msg('yes'));
  assert.deepEqual(ran, ['second']);
  await ctx.telegram.handleUpdate(ctx.msg('no'));
  await assert.rejects(ctx.actions.confirm(first), /no longer pending/);
  assert.deepEqual(ran, ['second']);
});

test('reminders carry Done and Snooze buttons that use the reminder handlers', async () => {
  const ctx = make();
  await ctx.telegram.onChannel('jarvis:reminder-due', { id: 'r-1', text: 'Call Ana', late: false });
  const m = ctx.calls.find((c) => c.method === 'sendMessage');
  assert.equal(m.body.text, 'Reminder: Call Ana');
  assert.deepEqual(m.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['rd:r-1', 'rs:r-1']);
  await ctx.telegram.handleUpdate(ctx.cb('rs:r-1'));
  await ctx.telegram.handleUpdate(ctx.cb('rd:r-1'));
  assert.deepEqual(ctx.reminders.snooze, [['r-1', 10]]);
  assert.deepEqual(ctx.reminders.done, ['r-1']);
});

test('a repeating reminder adds its "Repeats …" line and keeps the same Done and Snooze buttons', async () => {
  const ctx = make();
  const note = 'Repeats every Tuesday at 9:00 AM; next after this: Tue Dec 8.';
  await ctx.telegram.onChannel('jarvis:reminder-due', { id: 'r-2', text: 'Take out the trash', late: false, note });
  const m = ctx.calls.find((c) => c.method === 'sendMessage');
  assert.equal(m.body.text, `Reminder: Take out the trash\n${note}`);
  assert.deepEqual(m.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['rd:r-2', 'rs:r-2']);
  await ctx.telegram.handleUpdate(ctx.cb('rd:r-2'));
  assert.deepEqual(ctx.reminders.done, ['r-2'], 'Done goes to the store, which advances the series');
});

test('a bill message carries Remind me 3 days before; only the owner can use it and it goes to the reminder card path', async () => {
  const ctx = make();
  await ctx.telegram.onChannel('jarvis:bill', { text: 'New bill: Power, due Dec 5.', keyboard: [[{ text: 'Remind me 3 days before', callback_data: 'br:b1' }]] });
  const m = ctx.calls.find((c) => c.method === 'sendMessage');
  assert.deepEqual(m.body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['br:b1']);
  await ctx.telegram.handleUpdate(ctx.cb('br:b1', { from: 999 }));
  assert.deepEqual(ctx.reminders.bills, [], 'a stranger does nothing');
  await ctx.telegram.handleUpdate(ctx.cb('br:b1'));
  assert.deepEqual(ctx.reminders.bills, ['b1']);
  assert.equal(ctx.calls.find((c) => c.method === 'answerCallbackQuery').body.text, 'Reminder card shown.');
});

test('Outlook alerts, meeting prep, notices and bills go out; the pairing code never does', async () => {
  const ctx = make();
  await ctx.telegram.onChannel('jarvis:alert', [{ from: 'Dana', subject: 'Contract', preview: 'please sign' }]);
  await ctx.telegram.onChannel('jarvis:meeting-prep', { title: 'Sync', minutes: 10, time: '2:00 PM', people: ['Dana'], related: [{ kind: 'Email', name: 'Contract', when: '' }], mail: [] });
  await ctx.telegram.onChannel('jarvis:notice', { text: 'Dropbox scan finished' });
  await ctx.telegram.onChannel('jarvis:notice', { text: 'Telegram pairing code 123456', local: true });
  await ctx.telegram.onChannel('jarvis:bill', { text: 'New bill: Power, due Dec 5' });
  assert.deepEqual(ctx.texts(), [
    'Important email\nFrom Dana: Contract\nplease sign',
    'Sync in 10 min (2:00 PM)\nWith: Dana\n- Email: Contract',
    'Dropbox scan finished',
    'New bill: Power, due Dec 5',
  ]);
});

test('settings.notify picks which notifications go; quiet hours let only reminders through', async () => {
  const some = make({ settings: { notify: ['reminders'] } });
  await some.telegram.onChannel('jarvis:notice', { text: 'x' });
  await some.telegram.onChannel('jarvis:reminder-due', { id: 'r', text: 'y' });
  assert.deepEqual(some.texts(), ['Reminder: y']);

  const now = new Date();
  const hh = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const quiet = make({ settings: { quietHours: `${hh(new Date(now.getTime() - 60_000))}-${hh(new Date(now.getTime() + 3_600_000))}` } });
  await quiet.telegram.onChannel('jarvis:notice', { text: 'quiet' });
  await quiet.telegram.onChannel('jarvis:reminder-due', { id: 'r', text: 'loud' });
  assert.deepEqual(quiet.texts(), ['Reminder: loud']);
});

test('inQuietHours handles ranges across midnight and a missing range', () => {
  const at = (h, m = 0) => new Date(2026, 11, 1, h, m);
  assert.equal(inQuietHours('22:00-07:00', at(23)), true);
  assert.equal(inQuietHours('22:00-07:00', at(6, 59)), true);
  assert.equal(inQuietHours('22:00-07:00', at(7)), false);
  assert.equal(inQuietHours('22:00-07:00', at(12)), false);
  assert.equal(inQuietHours('13:00-14:00', at(13, 30)), true);
  assert.equal(inQuietHours('', at(3)), false);
});

test('nothing is sent when unpaired or switched off', async () => {
  const unpaired = make({ paired: false });
  await unpaired.telegram.onChannel('jarvis:notice', { text: 'x' });
  const off = make({ settings: { enabled: false } });
  await off.telegram.onChannel('jarvis:notice', { text: 'x' });
  assert.deepEqual([...unpaired.calls, ...off.calls], []);
});

test('the polling loop saves the offset before handling and stops on stop()', async () => {
  const ctx = make();
  ctx.updates.push({ update_id: 40, ...ctx.msg('/status') });
  ctx.telegram.start();
  for (let i = 0; i < 20 && !ctx.texts().length; i += 1) await flush();
  assert.equal(JSON.parse(fs.readFileSync(ctx.storeFile, 'utf8')).offset, 41);
  const polls = ctx.calls.filter((c) => c.method === 'getUpdates');
  assert.deepEqual(polls[0].body, { timeout: 50, offset: 0, allowed_updates: ['message', 'callback_query'] });
  assert.equal(polls[1].body.offset, 41);
  ctx.telegram.stop();
  assert.equal(ctx.telegram.isPolling(), false);
});

test('errors never leak the bot token', async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-telegram-'));
    const storeFile = path.join(dir, 'telegram.json');
    fs.writeFileSync(storeFile, JSON.stringify({ owner: { userId: OWNER, chatId: OWNER }, offset: 0 }));
    const t = createTelegram({
      fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, description: `boom ${TOKEN}` }) }),
      token: () => TOKEN, settings: () => ({ enabled: true, notify: ['notices'], quietHours: '' }), storeFile,
      actions: {}, reminders: {}, parseYesNo: yesNo, isBusy: () => false, stopCurrent() {}, transcribe: async () => '', onRequest: async () => ({}), sleep: async () => {},
    });
    await t.onChannel('jarvis:notice', { text: 'x' });
    assert.ok(warnings.length > 0);
    assert.ok(warnings.every((w) => !w.includes(TOKEN)));
  } finally {
    console.warn = original;
  }
});

test('telegram_pair and telegram_unpair are registered tools', () => {
  const names = TOOL_SPECS.map((s) => s.function.name);
  for (const name of Object.keys(telegramTools)) assert.ok(names.includes(name), name);
});

test('quiet hours 23:00-08:00 cross midnight, tested with fixed clocks', () => {
  const at = (h, m = 0) => new Date(2026, 11, 1, h, m);
  for (const [h, m] of [[23, 30], [2, 0], [7, 59]]) assert.equal(inQuietHours('23:00-08:00', at(h, m)), true, `${h}:${m}`);
  for (const [h, m] of [[8, 0], [22, 59]]) assert.equal(inQuietHours('23:00-08:00', at(h, m)), false, `${h}:${m}`);
});

test('quietHours defaults to 23:00-08:00, can be changed, and "" turns it off', () => {
  const { readTelegram } = require('../src/main/settings.js');
  assert.equal(readTelegram().quietHours, '23:00-08:00');
  assert.equal(readTelegram({}).quietHours, '23:00-08:00');
  assert.equal(readTelegram({ quietHours: '22:00-07:00' }).quietHours, '22:00-07:00');
  assert.equal(readTelegram({ quietHours: '' }).quietHours, '');
  assert.equal(readTelegram({ quietHours: 'late' }).quietHours, '23:00-08:00');
});

test('a batched knowledge card is mirrored as ONE phone message with the same lines', async () => {
  const { createAttachmentStore, ocrText } = require('../src/main/vision.js');
  const { runTool } = require('../src/main/tools.js');
  const { createRunState } = require('../src/main/egress.js');
  const ctx = make();
  const attachments = createAttachmentStore();
  ['A.pdf', 'B.pdf'].forEach((name, i) => attachments.add({ name, type: 'application/pdf', bytes: Buffer.from(`%PDF-${i}`) }));
  const toolCtx = {
    run: createRunState('add these [Attached: "A.pdf" (pdf, att-1)] [Attached: "B.pdf" (pdf, att-2)]'),
    proposeAction: ctx.actions.propose,
    actionPending: ctx.actions.isPending,
    vision: { attachments, ocrText, ocrBytes: async () => ({ pages: [{ page: 1, lines: ['some words here'] }], pageCount: 1 }) },
  };
  await runTool('knowledge_add_document', {}, toolCtx);
  await flush();
  const messages = ctx.texts();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^Add to your knowledge\?\nAdd 2 documents \(2 pages, ~\d+ words\) to your knowledge base\?\n\n• A\.pdf — 1 page, ~\d+ words — attached\n• B\.pdf — 1 page, ~\d+ words — attached$/);
  ctx.telegram.stop();
});

test('a caught commitment is sent after the reply with Remind me / No thanks; only the owner can tap, and the message becomes the result', async () => {
  const taps = [];
  const ctx = make({
    onRequest: async () => ({ reply: 'Noted.', suggestions: [{ id: 'abc-123', line: 'Remind you Fri 10:00 AM: "Send Dana the proposal"?' }] }),
    suggestion: (kind, id) => { taps.push([kind, id]); return { ok: true, line: kind === 'sg' ? '✓ Reminder set: Fri 10:00 AM' : 'Okay, no reminder.' }; },
  });
  await ctx.telegram.handleUpdate(ctx.msg("I'll send Dana the proposal Friday"));
  await flush();
  const sends = ctx.calls.filter((c) => c.method === 'sendMessage');
  assert.deepEqual(sends.map((c) => c.body.text), ['Noted.', 'Remind you Fri 10:00 AM: "Send Dana the proposal"?'], 'the reply first, the offer after it');
  assert.deepEqual(sends[1].body.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['sg:abc-123', 'sx:abc-123']);
  await ctx.telegram.handleUpdate(ctx.cb('sg:abc-123', { from: 999 }));
  assert.deepEqual(taps, [], 'a stranger does nothing');
  await ctx.telegram.handleUpdate(ctx.cb('sg:abc-123'));
  await ctx.telegram.handleUpdate(ctx.cb('sx:abc-123'));
  assert.deepEqual(taps, [['sg', 'abc-123'], ['sx', 'abc-123']]);
  const edits = ctx.calls.filter((c) => c.method === 'editMessageText').map((c) => c.body.text);
  assert.ok(edits[0].startsWith('orig') && edits[0].endsWith('✓ Reminder set: Fri 10:00 AM'));
  assert.deepEqual(ctx.calls.filter((c) => c.method === 'editMessageText')[0].body.reply_markup.inline_keyboard, [], 'buttons are removed');
});

test('suggestion callback data is validated like the others', async () => {
  const taps = [];
  const ctx = make({ suggestion: (kind, id) => { taps.push([kind, id]); return { ok: true, line: 'x' }; } });
  for (const bad of ['sg:', 'sg:a b', 'sg:' + 'a'.repeat(65), 'sy:abc', 'sg:abc;drop', 'SG:abc']) await ctx.telegram.handleUpdate(ctx.cb(bad));
  assert.deepEqual(taps, []);
  await ctx.telegram.handleUpdate(ctx.cb('sx:' + 'a'.repeat(64)));
  assert.equal(taps.length, 1);
});
