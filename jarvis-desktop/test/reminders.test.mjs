import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createReminderStore, parseWhen, describeWhen } = require('../src/main/reminders.js');
const { reminderTools } = require('../src/main/reminder-tools.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');

// Tuesday, Nov 24 2026, 2:00 PM local time.
const NOW = new Date(2026, 10, 24, 14, 0);
const local = (y, mo, d, h, mi = 0) => new Date(y, mo, d, h, mi).getTime();
const when = (words, now = NOW) => parseWhen(words, now)?.getTime() ?? null;

test('time words: tomorrow = 10 AM, later = 1 hour, a given time wins', () => {
  assert.equal(when('tomorrow'), local(2026, 10, 25, 10));
  assert.equal(when('later'), NOW.getTime() + 3_600_000);
  assert.equal(when('tomorrow at 3'), local(2026, 10, 25, 15), '"at 3" means 3 PM');
  assert.equal(when('tomorrow at 9:30am'), local(2026, 10, 25, 9, 30));
  assert.equal(when('tomorrow morning'), local(2026, 10, 25, 9));
  assert.equal(when('in 20 minutes'), NOW.getTime() + 20 * 60_000);
  assert.equal(when('in an hour'), NOW.getTime() + 3_600_000);
  assert.equal(when('in half an hour'), NOW.getTime() + 30 * 60_000);
  assert.equal(when('in 2 days'), NOW.getTime() + 2 * 86_400_000);
  assert.equal(when('tonight'), local(2026, 10, 24, 20));
  assert.equal(when('at 5pm'), local(2026, 10, 24, 17));
  assert.equal(when('at 1pm'), local(2026, 10, 25, 13), 'a time already passed today means tomorrow');
  assert.equal(when('friday'), local(2026, 10, 27, 10));
  assert.equal(when('tuesday'), local(2026, 11, 1, 10), 'a weekday is the coming one, never today');
  assert.equal(when('next week'), local(2026, 10, 30, 10), 'next Monday');
  assert.equal(when('2026-12-03'), local(2026, 11, 3, 10));
  assert.equal(when('2026-12-03T15:45'), local(2026, 11, 3, 15, 45));
  assert.equal(when(''), null, 'no time given: an untimed reminder');
  assert.throws(() => parseWhen('when the moon is blue', NOW), /couldn't tell when/);
});

test('end of day, EOD, end of the week and this afternoon/evening', () => {
  assert.equal(when('end of day'), local(2026, 10, 24, 17));
  assert.equal(when('by the end of the day'), local(2026, 10, 24, 17));
  assert.equal(when('EOD'), local(2026, 10, 24, 17));
  assert.equal(when('eod', new Date(2026, 10, 24, 18)), local(2026, 10, 25, 17), 'past 17:00 means tomorrow');
  assert.equal(when('end of day tomorrow'), local(2026, 10, 25, 17));
  assert.equal(when('end of the week'), local(2026, 10, 27, 17), 'Friday 17:00');
  assert.equal(when('end of week', new Date(2026, 10, 27, 18)), local(2026, 11, 4, 17), 'Friday evening: next Friday');
  assert.equal(when('end of the week', new Date(2026, 10, 28, 9)), local(2026, 11, 4, 17), 'Saturday: next Friday');
  assert.equal(when('this afternoon', new Date(2026, 10, 24, 9)), local(2026, 10, 24, 14));
  assert.equal(when('this evening'), local(2026, 10, 24, 18));
});

test('describeWhen reads like the panel', () => {
  assert.equal(describeWhen(new Date(local(2026, 10, 25, 10)).toISOString(), NOW), 'Tomorrow 10:00 AM');
  assert.equal(describeWhen(new Date(local(2026, 10, 24, 17)).toISOString(), NOW), 'Today 5:00 PM');
  assert.equal(describeWhen(null, NOW), 'No time');
});

function setup() {
  let now = new Date(NOW);
  const due = [];
  const changes = [];
  const store = createReminderStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'remind-')), 'reminders.json'), {
    now: () => now, onDue: (r) => due.push(r), onChange: (v) => changes.push(v),
  });
  return { store, due, changes, advance: (ms) => { now = new Date(now.getTime() + ms); } };
}

test('a timed reminder rings once when due and stays until Done', () => {
  const { store, due, changes, advance } = setup();
  const r = store.add({ text: 'Call Ana', when: 'in 20 minutes' });
  assert.equal(r.when, 'Today 2:20 PM');
  assert.equal(changes.at(-1).length, 1, 'the panel and widget get the new list');
  advance(19 * 60_000);
  assert.deepEqual(store.check(), []);
  advance(60_000);
  assert.equal(store.check().length, 1);
  assert.equal(due[0].text, 'Call Ana');
  assert.equal(due[0].late, false);
  assert.equal(store.check().length, 0, 'rings once');
  assert.equal(store.visible()[0].ringing, true);
  store.done('');
  assert.deepEqual(store.visible(), []);
});

test('snooze is 10 minutes unless told to extend', () => {
  const { store, due, advance } = setup();
  store.add({ text: 'Stretch', when: 'later' });
  advance(3_600_000);
  store.check();
  const snoozed = store.snooze('stretch');
  assert.equal(Date.parse(snoozed.at), NOW.getTime() + 3_600_000 + 10 * 60_000);
  assert.equal(store.visible()[0].ringing, false);
  advance(10 * 60_000);
  assert.equal(store.check().length, 1, 'rings again after the snooze');
  const extended = store.snooze('it', { minutes: 45 });
  assert.equal(Date.parse(extended.at), NOW.getTime() + 3_600_000 + 10 * 60_000 + 45 * 60_000);
  const tonight = store.snooze('stretch', { when: 'tonight' });
  assert.equal(Date.parse(tonight.at), local(2026, 10, 24, 20));
  assert.equal(tonight.snoozes, 3);
  assert.equal(due.length, 2);
});

test('the panel shows reminders due within 48 hours, repeating ones too, plus untimed ones', () => {
  const { store, advance } = setup();
  store.add({ text: 'Dentist', when: 'in 3 days' });
  store.add({ text: 'Call Dana', when: 'tomorrow' });
  store.add({ text: 'Payroll', repeat: 'on the 15th of every month' }); // weeks away
  store.add({ text: 'Buy milk' });
  const shown = () => store.visible().map((r) => r.text).sort();
  assert.deepEqual(shown(), ['Buy milk', 'Call Dana']);
  advance(2 * 86_400_000);
  assert.ok(shown().includes('Dentist'), 'appears once it is within 48 hours');
  assert.ok(!shown().includes('Payroll'));
  assert.equal(store.all().length, 4, 'reminder_list still sees all of them');
});

test('missed reminders ring late; untimed ones never ring; ambiguous names ask', () => {
  const { store, due, advance } = setup();
  store.add({ text: 'Buy milk' });
  store.add({ text: 'Send report', when: 'in 10 minutes' });
  store.add({ text: 'Send invoice', when: 'tomorrow' });
  advance(3 * 3_600_000); // the PC slept through it
  store.check();
  assert.deepEqual(due.map((r) => [r.text, r.late]), [['Send report', true]]);
  assert.deepEqual(store.visible().map((r) => r.text), ['Send report', 'Send invoice', 'Buy milk'], 'ringing, then by time, then untimed');
  assert.throws(() => store.done('send'), /Several reminders match/);
  assert.throws(() => store.add({ text: 'Too late', when: '2026-11-01' }), /already passed/);
  assert.throws(() => store.add({ text: ' ', when: 'later' }), /What should I remind you about/);
});

test('reminder tools are separate from the timer and Clockify', async () => {
  const names = TOOL_SPECS.map((t) => t.function.name);
  for (const n of ['reminder_add', 'reminder_list', 'reminder_update']) assert.ok(names.includes(n), n);
  assert.ok(PRIVATE_TOOLS.has('reminder_list'));
  const timer = TOOL_SPECS.find((t) => t.function.name === 'timer_control').function.description;
  assert.match(timer, /Never for "remind me/);
  const task = TOOL_SPECS.find((t) => t.function.name === 'task_add').function.description;
  assert.match(task, /use reminder_add/);

  const { store } = setup();
  const ctx = { reminders: store, clockTimer: { start: () => assert.fail('no timer for a reminder') } };
  assert.match(await reminderTools.reminder_add.run({ text: 'Call Ana', when: 'tomorrow' }, ctx), /Tomorrow 10:00 AM/);
  assert.match(await reminderTools.reminder_add.run({ text: 'Buy milk' }, ctx), /without a time/);
  assert.match(await reminderTools.reminder_list.run({}, ctx), /Open reminders \(2\)/);
  assert.match(await reminderTools.reminder_update.run({ action: 'snooze', reminder: 'ana', minutes: 30 }, ctx), /Snoozed "Call Ana"/);
  assert.match(await reminderTools.reminder_update.run({ action: 'done', reminder: 'milk' }, ctx), /Done: "Buy milk"/);
});

// ---------- repeating reminders (repeat.js): NOW is Tue Nov 24 2026 14:00 ----------
const at1 = (y, mo, d, h = 9, mi = 0) => local(y, mo - 1, d, h, mi); // one-based month, like the dates in the plan

const msTo = (from, y, mo, d, h = 9, mi = 0) => at1(y, mo, d, h, mi) - from.getTime();
const trash = (store) => store.add({ text: 'Take out the trash', repeat: 'every tuesday' });

test('a repeating reminder stores only the next occurrence; Done moves it to the next one', () => {
  const { store, due, advance } = setup();
  const r = trash(store);
  assert.equal(r.at, new Date(2026, 11, 1, 9).toISOString(), 'Tuesday Dec 1, 9:00');
  assert.equal(r.anchor, r.at);
  advance(msTo(NOW, 2026, 12, 1));
  store.check();
  assert.equal(due.length, 1);
  assert.match(due[0].note, /^Repeats every Tuesday at 9:00 AM; next after this: Tue Dec 8\.$/);
  assert.equal(store.visible()[0].ringing, true);
  const done = store.done('trash');
  assert.equal(done.at, new Date(2026, 11, 8, 9).toISOString());
  assert.equal(done.done, false, 'the series is not finished');
  assert.equal(done.firedAt, null);
  assert.ok(done.lastDoneAt);
  assert.deepEqual(store.visible(), [], 'next week is past the 48-hour panel window');
  assert.ok(store.all()[0].repeat, 'the rule is kept for the ↻');
});

test('snooze moves only this occurrence; Done then uses the rule, not the snoozed time', () => {
  const { store, due, advance } = setup();
  trash(store);
  advance(msTo(NOW, 2026, 12, 1));
  store.check();
  const snoozed = store.snooze('trash', { minutes: 30 });
  assert.equal(Date.parse(snoozed.at), at1(2026, 12, 1, 9, 30));
  assert.equal(snoozed.occurrence, new Date(2026, 11, 1, 9).toISOString());
  advance(30 * 60_000);
  store.check();
  assert.equal(due.length, 2, 'rings again after the snooze');
  assert.equal(Date.parse(store.done('trash').at), at1(2026, 12, 8), 'next Tuesday 9:00');
});

test('three missed Tuesdays ring once, late, and never as a pile', () => {
  const { store, due, advance } = setup();
  trash(store);
  advance(msTo(NOW, 2026, 12, 24, 10)); // the PC was off through Dec 1, 8, 15 and 22
  store.check();
  assert.equal(due.length, 1);
  assert.equal(due[0].late, true);
  assert.equal(due[0].at, new Date(2026, 11, 22, 9).toISOString(), 'the newest missed one');
  assert.match(due[0].note, /next after this: Tue Dec 29/);
  assert.equal(store.check().length, 0);
  assert.equal(Date.parse(store.done('trash').at), at1(2026, 12, 29), 'next is computed from now');
});

test('an unanswered ring is replaced by the next one, never two cards for one series', () => {
  const { store, due, advance } = setup();
  trash(store);
  advance(msTo(NOW, 2026, 12, 1));
  store.check();
  advance(7 * 86_400_000);
  store.check();
  assert.equal(due.length, 2);
  assert.match(due[1].note, /The last one was not marked done/);
  assert.equal(store.all().length, 1);
  assert.equal(store.visible()[0].ringing, true);
});

test('skip, pause, resume and remove work on the whole series', () => {
  const { store, due, advance } = setup();
  trash(store);
  store.add({ text: 'One-off', when: 'tomorrow' });
  assert.equal(Date.parse(store.skip('trash').at), at1(2026, 12, 8), 'skips this week');
  assert.throws(() => store.skip('one-off'), /doesn't repeat/);
  assert.throws(() => store.pause('one-off'), /doesn't repeat/);
  assert.equal(store.pause('trash').paused, true);
  advance(msTo(NOW, 2026, 12, 20));
  assert.deepEqual(store.check().map((r) => r.text), ['One-off'], 'a paused series never rings');
  assert.equal(due.length, 1);
  const resumed = store.resume('trash');
  assert.equal(resumed.paused, false);
  assert.equal(Date.parse(resumed.at), at1(2026, 12, 22), 'the next one from now');
  assert.equal(store.remove('trash').text, 'Take out the trash');
  assert.deepEqual(store.all().map((r) => r.text), ['One-off']);
});

test('a changed rule replaces the old one; every other Friday keeps its rhythm', () => {
  const { store, advance } = setup();
  trash(store);
  const moved = store.reschedule('trash', undefined, 'every friday');
  assert.deepEqual(moved.repeat.days, [5]);
  assert.equal(Date.parse(moved.at), at1(2026, 11, 27));
  store.remove('trash');
  store.add({ text: 'Report', repeat: 'every other friday' });
  advance(msTo(NOW, 2026, 11, 27));
  store.check();
  assert.equal(Date.parse(store.done('report').at), at1(2026, 12, 11), 'not Dec 4');
});

test('payroll before the 15th and 30th: the first date, and repeat words replace "when"', () => {
  const { store } = setup();
  const r = store.add({ text: 'Do payroll', when: 'tomorrow', repeat: 'before the 15th and 30th of every month' });
  assert.equal(Date.parse(r.at), at1(2026, 11, 30), 'Mon Nov 30; the "when" words are ignored');
});

test('old one-off records are unchanged, and a corrupt rule never breaks the store', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'remind-')), 'reminders.json');
  const record = (id, extra = {}) => ({ id, text: id, at: new Date(2026, 10, 25, 10).toISOString(), createdAt: NOW.toISOString(), firedAt: null, done: false, doneAt: null, snoozes: 0, ...extra });
  fs.writeFileSync(file, JSON.stringify([record('old'), record('bad', { repeat: { kind: 'bogus' } })]));
  const store = createReminderStore(file, { now: () => NOW });
  assert.equal(store.done('old').done, true);
  assert.equal(store.done('bad').done, true, 'an invalid rule is treated as a one-off');
});

test('at most 50 repeating reminders', () => {
  const { store } = setup();
  for (let i = 0; i < 50; i++) store.add({ text: `Series ${i}`, repeat: 'every tuesday' });
  assert.throws(() => store.add({ text: 'One too many', repeat: 'every friday' }), /50 repeating/);
  store.add({ text: 'A one-off is still fine', when: 'tomorrow' });
});

test('tools: the result shows the rule in words and the next 3 dates; a bad rule asks', async () => {
  const { store } = setup();
  const ctx = { reminders: store };
  const run = (name, args) => reminderTools[name].run(args, ctx);
  assert.equal(await run('reminder_add', { text: 'Do payroll', repeat: 'before the 15th and 30th of every month' }),
    'Repeating reminder set: "Do payroll", on the 15th and 30th (last day in short months) at 9:00 AM; on a weekend, the Friday before. Next: Mon Nov 30, Tue Dec 15, Wed Dec 30.');
  await run('reminder_add', { text: 'Take out the trash', repeat: 'every tuesday' });
  assert.match(await run('reminder_list', {}), /- ↻ "Take out the trash": every Tuesday at 9:00 AM, next Tue Dec 1/);
  await assert.rejects(run('reminder_add', { text: 'Floss', repeat: 'the first monday of every month' }), /I can't repeat that yet/);
  assert.equal(await run('reminder_update', { action: 'skip', reminder: 'trash' }), 'Skipped. Next: Tue Dec 8.');
  assert.match(await run('reminder_update', { action: 'pause', reminder: 'trash' }), /Paused "Take out the trash"/);
  assert.match(await run('reminder_list', {}), /\(paused\)/);
  assert.match(await run('reminder_update', { action: 'resume', reminder: 'trash' }), /Resumed "Take out the trash", every Tuesday.*Next: Tue Dec 1, Tue Dec 8, Tue Dec 15/);
  assert.match(await run('reminder_update', { action: 'reschedule', reminder: 'trash', repeat: 'every friday at 5pm' }),
    /Now repeating: "Take out the trash", every Friday at 5:00 PM\. Next: Fri Nov 27, Fri Dec 4, Fri Dec 11/);
  assert.match(await run('reminder_update', { action: 'done', reminder: 'trash' }), /Done: "Take out the trash"\. Next: Fri Dec 4\./);
  assert.match(await run('reminder_update', { action: 'remove', reminder: 'trash' }), /Removed the repeating reminder/);
  const specs = Object.fromEntries(TOOL_SPECS.map((t) => [t.function.name, t.function]));
  assert.ok(specs.reminder_add.parameters.properties.repeat);
  assert.deepEqual(specs.reminder_update.parameters.properties.action.enum.slice(-3), ['skip', 'pause', 'resume']);
});
