'use strict';

// The one place that decides where Jarvis's private files live (.env, tokens, memory, state).
// They live OUTSIDE OneDrive, in ~/.jarvis-data (override: JARVIS_DATA_DIR, used by tests).
// Before `npm run move-data` has run, the old in-project folders are used so the app keeps
// working ("legacy"). Mirrored by kg/neo4j_conn.py and the jarvis-inbox src/config.ts.

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const PROJECT_DIR = path.resolve(__dirname, '..', '..'); // jarvis-desktop/
const REPO_ROOT = path.resolve(PROJECT_DIR, '..'); // jarvis-inbox (repo root)

const OVERRIDE = process.env.JARVIS_DATA_DIR;
const DATA_ROOT = OVERRIDE || path.join(os.homedir(), '.jarvis-data');

// Legacy only when nothing has moved yet and the old folder is really there. An override
// (tests) never falls back to the real project folders.
const LEGACY = !OVERRIDE
  && !fs.existsSync(path.join(DATA_ROOT, 'desktop'))
  && (fs.existsSync(path.join(PROJECT_DIR, '.jarvis')) || fs.existsSync(path.join(PROJECT_DIR, '.env')));

const DESKTOP_DIR = LEGACY ? PROJECT_DIR : path.join(DATA_ROOT, 'desktop');
const STATE_DIR = LEGACY ? path.join(PROJECT_DIR, '.jarvis') : path.join(DESKTOP_DIR, 'state');
const ENV_PATH = path.join(DESKTOP_DIR, '.env');
const KG_DROP_DIR = path.join(DESKTOP_DIR, 'kg-drop');
// jarvis-inbox's own files (Gmail/Calendar/Tasks tokens, its .env), also read by kg/gmail_sync.py.
const INBOX_DIR = LEGACY ? REPO_ROOT : path.join(DATA_ROOT, 'inbox'); // holds .env
const INBOX_STATE_DIR = LEGACY ? path.join(REPO_ROOT, '.jarvis') : path.join(INBOX_DIR, 'state');

/** Full path of a state file, e.g. statePath('tasks.json'). */
function statePath(...parts) {
  return path.join(STATE_DIR, ...parts);
}

module.exports = {
  DATA_ROOT, DESKTOP_DIR, STATE_DIR, ENV_PATH, KG_DROP_DIR, INBOX_DIR, INBOX_STATE_DIR, PROJECT_DIR, REPO_ROOT, LEGACY, statePath,
};
