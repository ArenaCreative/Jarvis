'use strict';

// The timer in the clock panel. The panel's button starts a stopwatch; Jarvis can also set a
// countdown ("timer for 10 minutes"). One timer, shared by the buttons and the tools, so the
// state lives here in main and the panel only draws it (it ticks the seconds itself).
// When a countdown ends it rings (notification + speech, like recipe timers) and resets.

const MAX_MINUTES = 24 * 60;

/**
 * @param {{ now?: () => number, onChange?: (state: object) => void, onDone?: (label: string) => void,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [options]
 */
function createClockTimer({ now = Date.now, onChange = () => {}, onDone = () => {}, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  // idle | running | paused. elapsedMs counts time already run before startedAt.
  let state = { status: 'idle', mode: 'stopwatch', durationMs: 0, elapsedMs: 0, startedAt: null, label: '' };
  let alarm = null;

  const elapsed = (s = state, at = now()) => s.elapsedMs + (s.status === 'running' ? at - s.startedAt : 0);

  /** What the panel needs: status, mode, and how far along it is at `at`. */
  function snapshot() {
    const at = now();
    return { ...state, elapsedMs: elapsed(state, at), at };
  }

  function set(next) {
    state = next;
    clearTimer(alarm);
    alarm = null;
    if (state.status === 'running' && state.mode === 'countdown') {
      const left = state.durationMs - elapsed();
      alarm = setTimer(ring, Math.max(0, left));
    }
    onChange(snapshot());
    return snapshot();
  }

  function ring() {
    const label = state.label || `${Math.round(state.durationMs / 60_000)}-minute timer`;
    set({ status: 'idle', mode: 'stopwatch', durationMs: 0, elapsedMs: 0, startedAt: null, label: '' });
    onDone(label);
  }

  return {
    state: snapshot,

    /** No minutes: a stopwatch. With minutes: a countdown. Replaces whatever was running. */
    start({ minutes, label = '' } = {}) {
      if (minutes !== undefined && minutes !== null) {
        const m = Number(minutes);
        if (!Number.isFinite(m) || m <= 0 || m > MAX_MINUTES) throw new Error(`A countdown must be between 1 second and ${MAX_MINUTES / 60} hours.`);
        return set({ status: 'running', mode: 'countdown', durationMs: Math.round(m * 60_000), elapsedMs: 0, startedAt: now(), label: String(label).slice(0, 60) });
      }
      return set({ status: 'running', mode: 'stopwatch', durationMs: 0, elapsedMs: 0, startedAt: now(), label: String(label).slice(0, 60) });
    },

    pause() {
      if (state.status !== 'running') return snapshot();
      return set({ ...state, status: 'paused', elapsedMs: elapsed(), startedAt: null });
    },

    resume() {
      if (state.status !== 'paused') return snapshot();
      return set({ ...state, status: 'running', startedAt: now() });
    },

    reset() {
      return set({ status: 'idle', mode: 'stopwatch', durationMs: 0, elapsedMs: 0, startedAt: null, label: '' });
    },
  };
}

/** "2:38" / "1:02:38" for the panel and for Jarvis. */
function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

module.exports = { createClockTimer, formatDuration };
