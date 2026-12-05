'use strict';

// Keeps Jarvis's built-in timer (clock-timer.js), task tracking (tasks.js) and Clockify in step,
// as one "work session":
//   Track a task      → stopwatch restarts from 0, Clockify timer for that task
//   Start/Resume      → Clockify timer (the tracked task's name, else "Jarvis timer")
//   Pause/Reset       → Clockify stops (it has no pause), and task tracking stops
//   Stop/complete task→ stopwatch pauses, Clockify stops
// Countdowns ("10-minute pizza timer") are not work and stay local. Changes made here are
// "ours", so the events they cause are ignored instead of looping back.

const NAMELESS = 'Jarvis timer';

/**
 * @param {{ clockify: object, getTimer(): object, getTasks(): object, linkClockify(): boolean,
 *   onError?(message: string): void }} deps
 *   getTimer/getTasks: late-bound, since the timer and the task store are built with our hooks.
 */
function createTimeSync({ clockify, getTimer, getTasks, linkClockify, onError = () => {} }) {
  let ours = 0; // > 0 while we are changing the timer or tasks ourselves
  let queue = Promise.resolve();

  function ourselves(fn) {
    ours += 1;
    try {
      return fn();
    } finally {
      ours -= 1;
    }
  }

  /** One Clockify change at a time, in order; stop first so two timers never overlap. */
  function clockifyDo(type, description) {
    if (!clockify.isConfigured() || !linkClockify()) return;
    queue = queue.then(async () => {
      await clockify.stop();
      if (type === 'start') await clockify.start({ description });
    }).catch((err) => onError(`Clockify: ${err.message}`));
  }

  const trackedTask = () => getTasks().all().find((t) => t.tracking && !t.done);

  return {
    /** From tasks.js onTrack. */
    onTrack({ type, task }) {
      if (ours) return;
      const timer = getTimer();
      const state = timer.state();
      ourselves(() => {
        if (state.mode === 'countdown' && state.status !== 'idle') return; // leave a running countdown alone
        if (type === 'start') timer.start();
        else if (state.status === 'running') timer.pause();
      });
      clockifyDo(type, task.title);
    },

    /** From clock-timer.js onChange (every change, with the previous state). */
    onTimerChange(prev, next) {
      if (ours) return;
      if (prev?.mode === 'countdown' || next.mode === 'countdown') return;
      const wasRunning = prev?.status === 'running';
      const isRunning = next.status === 'running';
      if (!wasRunning && isRunning) {
        clockifyDo('start', trackedTask()?.title || NAMELESS);
      } else if (wasRunning && !isRunning) {
        const tracked = trackedTask();
        if (tracked) ourselves(() => getTasks().stop(tracked.id));
        clockifyDo('stop');
      }
    },

    /** For tests: resolves when queued Clockify calls are done. */
    settled: () => queue,
  };
}

module.exports = { createTimeSync, NAMELESS };
