import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTimeSync, NAMELESS } = require('../src/main/time-sync.js');
const { createClockTimer } = require('../src/main/clock-timer.js');
const { createTaskStore } = require('../src/main/tasks.js');

/** The real timer and task store, wired the way main.js wires them, with a fake Clockify. */
function setup({ linked = true, configured = true } = {}) {
  const calls = [];
  const clockify = {
    isConfigured: () => configured,
    stop: async () => { calls.push('stop'); return null; },
    start: async ({ description }) => { calls.push(`start:${description}`); return { id: 'x' }; },
  };
  let t = 0;
  let timer;
  let tasks;
  const sync = createTimeSync({ clockify, getTimer: () => timer, getTasks: () => tasks, linkClockify: () => linked });
  let last = null;
  timer = createClockTimer({
    now: () => t,
    setTimer: () => null,
    clearTimer: () => {},
    onChange: (s) => { sync.onTimerChange(last, s); last = s; },
  });
  tasks = createTaskStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sync-')), 'tasks.json'), { onTrack: (e) => sync.onTrack(e) });
  return { calls, timer, tasks, sync, advance: (ms) => { t += ms; } };
}

test('Track starts the stopwatch and a Clockify timer for the task; Stop ends both', async () => {
  const { calls, timer, tasks, sync, advance } = setup();
  const report = tasks.add({ title: 'Write report' });
  tasks.track(report.id);
  assert.equal(timer.state().status, 'running');
  assert.equal(timer.state().mode, 'stopwatch');
  advance(60_000);
  tasks.stop(report.id);
  assert.equal(timer.state().status, 'paused');
  await sync.settled();
  assert.deepEqual(calls, ['stop', 'start:Write report', 'stop'], 'no duplicate start from the timer');
});

test('the timer buttons drive Clockify; Pause also stops task tracking', async () => {
  const { calls, timer, tasks, sync } = setup();
  timer.start(); // Start Timer with no task
  await sync.settled();
  assert.deepEqual(calls, ['stop', `start:${NAMELESS}`]);
  const email = tasks.add({ title: 'Email' });
  tasks.track(email.id); // switching to a task restarts the stopwatch for it
  timer.pause();
  await sync.settled();
  assert.equal(tasks.all().find((t) => t.id === email.id).tracking, false, 'Pause ends tracking too');
  timer.resume();
  timer.reset();
  await sync.settled();
  assert.deepEqual(calls, ['stop', `start:${NAMELESS}`, 'stop', 'start:Email', 'stop', 'stop', `start:${NAMELESS}`, 'stop']);
});

test('completing the tracked task ends the session', async () => {
  const { calls, timer, tasks, sync } = setup();
  const t = tasks.add({ title: 'Call vet' });
  tasks.track(t.id);
  tasks.complete(t.id);
  await sync.settled();
  assert.equal(timer.state().status, 'paused');
  assert.deepEqual(calls, ['stop', 'start:Call vet', 'stop']);
});

test('countdowns stay local; with Clockify off the timer and tasks still link', async () => {
  const { calls, timer, tasks, sync } = setup();
  timer.start({ minutes: 10, label: 'pizza' });
  const t = tasks.add({ title: 'Read' });
  tasks.track(t.id);
  assert.equal(timer.state().mode, 'countdown', 'a running countdown is left alone');
  await sync.settled();
  assert.deepEqual(calls, ['stop', 'start:Read'], 'the countdown never reached Clockify');

  const off = setup({ linked: false });
  const u = off.tasks.add({ title: 'Read' });
  off.tasks.track(u.id);
  await off.sync.settled();
  assert.equal(off.timer.state().status, 'running', 'the built-in timer still follows Track');
  assert.deepEqual(off.calls, [], 'Clockify untouched when the link is off');
});
