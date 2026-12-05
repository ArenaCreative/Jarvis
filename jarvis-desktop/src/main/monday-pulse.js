'use strict';

// Monday Pulse (kg/monday_pulse.py): one read-only scan of the "Creative Requests - Jeff Managing"
// group on the "Creative Projects" board at weekday startup, shown as a card in the chat. The
// Python script owns the filtering and prioritisation (tested in kg/test_monday_pulse.py); this
// module only decides when to run it (once per weekday, not on every restart) and hands its JSON
// to the window. Nothing is written to monday.com.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'kg', 'monday_pulse.py');
const PYTHON = require('./platform').venvPython(path.join(ROOT, 'jarvis-test'));
const { statePath } = require('./paths');
const STATE_PATH = statePath('monday-pulse.json');
const TIMEOUT_MS = 90_000;

const pad = (n) => String(n).padStart(2, '0');

/** Local calendar day, e.g. 2026-11-25. */
function localDay(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** Monday to Friday. */
const isWeekday = (now = new Date()) => now.getDay() >= 1 && now.getDay() <= 5;

/** True when this weekday's pulse still has to run (a restart later the same day does not re-run it). */
function shouldRun(state, now = new Date()) {
  if (!isWeekday(now)) return false;
  return !state || state.lastRun !== localDay(now);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function writeState(state) {
  try {
    fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
    fs.writeFileSync(STATE_PATH, `${JSON.stringify(state)}\n`);
  } catch {
    // A missing state file only means the pulse may run again on the next start.
  }
}

function lastLine(text) {
  return String(text).trim().split(/\r?\n/).pop() || '';
}

/** Runs the script once and resolves to its JSON summary. */
function runPulse() {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(PYTHON)) {
      reject(new Error('the knowledge-graph Python environment (jarvis-desktop/jarvis-test) is missing'));
      return;
    }
    const child = spawn(PYTHON, [SCRIPT, '--json'], {
      cwd: path.dirname(SCRIPT),
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`Could not start monday_pulse.py: ${e.message}`)); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) {
        try {
          resolve(JSON.parse(lastLine(out)));
          return;
        } catch {
          // fall through to the error below
        }
      }
      reject(new Error(lastLine(err) || `monday_pulse.py stopped (exit ${code ?? 'killed'})`));
    });
  });
}

// ---------- the tool: ask for the summary again on demand ----------

const mondayPulseTools = {
  monday_pulse: {
    label: () => 'Checking the Monday Pulse for Creative Requests',
    spec: {
      description: 'Monday Pulse: a prioritized, read-only scan of the "Creative Requests - Jeff Managing" group on the '
        + '"Creative Projects" board - what is overdue, due today, due this week and what has not been updated in over '
        + '3 days, with Critical and High first. It also runs by itself at weekday startup; use this tool to show it '
        + 'again ("Monday Pulse", "run the pulse", "what needs attention on Creative Requests"). It changes nothing on monday.com.',
      parameters: { type: 'object', properties: {} },
    },
    run: async () => {
      const pulse = await runPulse();
      return `Monday Pulse, scanned now (read-only; nothing was changed):\n${pulse.text}`;
    },
  },
};

let running = null;

/**
 * Starts the weekday pulse unless it already ran today. Never throws: failures go to onError as a
 * chat line. Returns the promise (or null when there is nothing to do today).
 */
function start({ onSummary, onError } = {}) {
  if (running) return running;
  if (!shouldRun(readState())) return null;
  running = runPulse()
    .then((pulse) => {
      writeState({ lastRun: localDay() });
      if (onSummary) onSummary(pulse);
      return pulse;
    })
    .catch((err) => {
      if (onError) onError(`Monday Pulse: ${err.message}`);
      return null;
    })
    .finally(() => { running = null; });
  return running;
}

module.exports = { localDay, isWeekday, shouldRun, runPulse, start, mondayPulseTools };
