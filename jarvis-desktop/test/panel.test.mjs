import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTaskStore, formatTime } = require('../src/main/tasks.js');
const { createClockTimer, formatDuration } = require('../src/main/clock-timer.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');

const DAY = Date.parse('2026-11-23T09:00:00');
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-')), 'tasks.json');

function store(clock = { t: DAY }) {
  const changes = [];
  const s = createTaskStore(tmpFile(), { now: () => clock.t, onChange: (v) => changes.push(v) });
  return { s, clock, changes };
}

test('the panel shows the last completed task on top, then the tracked one, then open tasks by time, with no 5-task limit (the panel scrolls)', () => {
  const { s, clock } = store();
  const ids = {};
  for (const [title, time] of [['Email Sam'], ['Meeting', '14:00'], ['Gym', '07:30'], ['Groceries'], ['Taxes'], ['Call mom'], ['Old done']]) {
    ids[title] = s.add({ title, time }).id;
    clock.t += 1000;
  }
  s.complete(ids['Old done']);
  clock.t += 1000;
  s.complete(ids['Email Sam']);
  s.track(ids.Taxes);
  const visible = s.visible();
  assert.equal(visible.length, 6);
  assert.deepEqual(visible.map((t) => t.title), ['Email Sam', 'Taxes', 'Gym', 'Meeting', 'Groceries', 'Call mom']);
  assert.equal(visible[0].done, true, 'only the most recent completed task is shown');
  assert.equal(visible[1].tracking, true);
  assert.equal(visible[3].label, 'Meeting @ 2:00PM');
});

test('tracking: one task at a time, time adds up, completing stops it', () => {
  const { s, clock, changes } = store();
  const a = s.add({ title: 'Write report' });
  const b = s.add({ title: 'Review PR' });
  s.track(a.id);
  clock.t += 10 * 60_000;
  s.track(b.id); // switches: a stops with 10 minutes
  assert.equal(s.all().find((t) => t.id === a.id).trackedMs, 600_000);
  assert.equal(s.visible()[0].title, 'Review PR', 'the tracked task moves to the top');
  clock.t += 5 * 60_000;
  assert.equal(s.visible()[0].trackedMs, 300_000, 'live total while tracking');
  s.complete(b.id);
  const done = s.all().find((t) => t.id === b.id);
  assert.equal(done.tracking, false);
  assert.equal(done.trackedMs, 300_000);
  assert.throws(() => s.track(b.id), /already done/);
  assert.ok(changes.length >= 5, 'every change is pushed to the panel');
});

test('open tasks carry over to the next day; old completed ones do not', () => {
  const { s, clock } = store();
  const keep = s.add({ title: 'Unfinished' });
  const gone = s.add({ title: 'Finished yesterday' });
  s.complete(gone.id);
  clock.t += 24 * 3600_000;
  assert.deepEqual(s.visible().map((t) => t.title), ['Unfinished']);
  s.remove(keep.id);
  assert.deepEqual(s.visible(), [], 'empty state');
  assert.throws(() => s.add({ title: '   ' }), /needs a name/);
});

test('timer: stopwatch with pause and resume, and a countdown that rings and resets', () => {
  let t = 0;
  let pending = null;
  const rang = [];
  const timer = createClockTimer({
    now: () => t,
    onDone: (label) => rang.push(label),
    setTimer: (fn, ms) => { pending = { fn, at: t + ms }; return pending; },
    clearTimer: (h) => { if (h && pending === h) pending = null; },
  });
  timer.start();
  t += 90_000;
  assert.equal(timer.state().elapsedMs, 90_000);
  timer.pause();
  t += 60_000;
  assert.equal(timer.state().elapsedMs, 90_000, 'paused time does not count');
  timer.resume();
  t += 8_000;
  assert.equal(formatDuration(timer.state().elapsedMs), '01:38');
  assert.equal(pending, null, 'a stopwatch never rings');

  timer.start({ minutes: 10, label: 'pizza' });
  assert.equal(timer.state().mode, 'countdown');
  assert.equal(pending.at, t + 600_000);
  t = pending.at;
  pending.fn();
  assert.deepEqual(rang, ['pizza']);
  assert.equal(timer.state().status, 'idle');
  assert.throws(() => timer.start({ minutes: -1 }), /between/);
  assert.equal(formatDuration(3_723_000), '1:02:03');
});

test('Jarvis manages tasks and the timer through tools; task_list counts as private data', async () => {
  const { s } = store();
  let t = 0;
  const clockTimer = createClockTimer({ now: () => t, setTimer: () => null, clearTimer: () => {} });
  const ctx = () => ({ run: createRunState('x'), tasks: s, clockTimer });
  assert.match((await runTool('task_add', { title: 'Call the vet', time: '15:30' }, ctx())).result, /Added "Call the vet" at 15:30/);
  assert.match((await runTool('task_update', { task: 'call the', action: 'track' }, ctx())).result, /Now tracking "Call the vet"/);
  const listCtx = ctx();
  assert.match((await runTool('task_list', {}, listCtx)).result, /Call the vet @ 3:30PM \(tracking now/);
  assert.equal(listCtx.run.privateDataRead, true);
  assert.match((await runTool('task_update', { task: 'vet', action: 'done' }, ctx())).result, /Marked "Call the vet" done/);
  assert.match((await runTool('task_update', { task: 'nothing like this', action: 'done' }, ctx())).result, /No task called/);
  assert.match((await runTool('timer_control', { action: 'start', minutes: 5, label: 'tea' }, ctx())).result, /Countdown "tea" running: 05:00 left/);
  t += 60_000;
  assert.match((await runTool('timer_control', { action: 'status' }, ctx())).result, /04:00 left/);
  assert.match((await runTool('timer_control', { action: 'reset' }, ctx())).result, /reset/);
  assert.equal(formatTime('09:05'), '9:05AM');
});
