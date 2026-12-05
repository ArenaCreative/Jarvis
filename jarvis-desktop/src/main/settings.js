'use strict';

// App settings from jarvis-desktop/settings.json. Read on every use so edits
// apply without a restart; a missing or broken file means defaults.

const fs = require('node:fs');
const path = require('node:path');

const SETTINGS_PATH = path.join(__dirname, '..', '..', 'settings.json');
const VOICE_ENGINES = ['luxtts', 'qwen', 'qwen_custom_voice', 'chatterbox', 'chatterbox_turbo', 'tada', 'kokoro'];
// clockifyLinkTracking: Track/Stop in the task panel or widget also starts/stops a Clockify timer.
// ffmpegPath: full path to ffmpeg.exe when it is not on the PATH or in WinGet's folders (media.js).
// gamingMode: false turns off game detection and the model unload; games / notGames: extra exe names (games.js).
// perfWidget: { corner: top-left|top-right|bottom-left|bottom-right, display: primary|cursor } for the performance overlay (perf-widget.js).
// presentMonPath: full path to presentmon.exe when it is not on the PATH or in WinGet's folders (presentmon.js).
// micWhisper: the Whisper size tried first for the live mic and wake word (tiny|base|small|medium|large|turbo; default small,
//   lighter on the GPU than turbo; falls back to the next downloaded size). Files and meeting notes keep turbo (voicebox.js).
// focusMode: true starts Jarvis in focus mode (focus.js); the tray and "focus mode on/off" change it at runtime.
// keepMeetingAudio: true keeps the audio of meeting notes in the temp folder after the transcript exists (meeting-notes.js).
// meetingPrepMinutes: how long before an Outlook meeting its prep card appears; 0 turns it off (meeting-prep.js).
// telegram: { enabled (default true; inert without TELEGRAM_BOT_TOKEN), notify: reminders|outlook|meetings|bills|notices (default all),
//   quietHours: "HH:MM-HH:MM" (default "23:00-08:00"; "" turns it off; only reminders get through) } (telegram.js).
// contextTokens: the model's context window, one of CONTEXT_STOPS (Settings > Models; jarvis.js; env JARVIS_NUM_CTX wins).
const WHISPER_SIZES = ['tiny', 'base', 'small', 'medium', 'large', 'turbo'];
const CONTEXT_STOPS = [8192, 16384, 24576, 32768, 40960, 49152, 65536, 81920, 131072];
const DEFAULT_CONTEXT = 40960;
/** The nearest allowed stop; anything that is not a positive number gives the default. */
const snapContext = (v) => (Number.isFinite(v) && v > 0
  ? CONTEXT_STOPS.reduce((best, stop) => (Math.abs(stop - v) < Math.abs(best - v) ? stop : best))
  : DEFAULT_CONTEXT);
const MODEL_RE = /^[A-Za-z0-9][\w.\-]*(?:\/[\w.\-]+)*(?::[\w.\-]+)?$/;
const modelName = (v) => (typeof v === 'string' && v.length <= 100 && MODEL_RE.test(v.trim()) ? v.trim() : '');
const DEFAULTS = { contextTokens: DEFAULT_CONTEXT, setupComplete: false,voiceProfile: '', backupModels: [], visionModel: '', telegram: { enabled: true, notify: ['reminders', 'outlook', 'meetings', 'bills', 'notices'], quietHours: '23:00-08:00' }, homeLocation: '', voiceEngine: 'luxtts', apps: {}, clockifyLinkTracking: true, keepMeetingAudio: false, ffmpegPath: '', meetingPrepMinutes: 10, presentMonPath: '', gamingMode: true, micWhisper: 'small', focusMode: false, games: [], notGames: [], perfWidget: { corner: 'top-left', display: 'primary' } };

/**
 * Extra launchable apps: { "Display name": "C:\\path\\program.exe" } or
 * { "Display name": { "path": "C:\\path\\program.exe", "args": ["--flag"] } }. apps.js validates further.
 */
function readApps(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const valid = (v) => typeof v === 'string' || (v && typeof v === 'object' && typeof v.path === 'string');
  return Object.fromEntries(Object.entries(raw).filter(([name, value]) => name.trim() && valid(value)));
}

const exeList = (v) => (Array.isArray(v) ? v.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()) : []);

function readTelegram(raw) {
  const all = DEFAULTS.telegram.notify;
  return {
    enabled: raw?.enabled !== false,
    notify: Array.isArray(raw?.notify) ? raw.notify.filter((k) => all.includes(k)) : [...all],
    voice: ['auto', 'on', 'off'].includes(raw?.voice) ? raw.voice : 'auto', // voice-note replies (telegram-voice.js); /voice on the phone wins
    quietHours: raw?.quietHours === '' ? '' : /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(raw?.quietHours) ? raw.quietHours : DEFAULTS.telegram.quietHours,
  };
}

/** HUD colours picked in Settings > Profile (renderer/theme.mjs). */
const THEME_DEFAULTS = { primary: '#22c4ce', accent: '#ff6b2c', listening: '#2ed680', thinking: '#ffb020', responding: '#ffb020', error: '#ff4d5e' };
function readTheme(raw) {
  const hex = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);
  return Object.fromEntries(Object.entries(THEME_DEFAULTS).map(([key, fallback]) => [key, hex(raw?.[key], fallback)]));
}

function readPerfWidget(raw) {
  const corner = ['top-left', 'top-right', 'bottom-left', 'bottom-right'].includes(raw?.corner) ? raw.corner : DEFAULTS.perfWidget.corner;
  return { corner, display: raw?.display === 'cursor' ? 'cursor' : 'primary' };
}

/** @returns {{ homeLocation: string, voiceEngine: string, apps: Record<string, string> }} */
function readSettings(file = SETTINGS_PATH) {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      setupComplete: raw.setupComplete === true,
      voiceProfile: typeof raw.voiceProfile === 'string' ? raw.voiceProfile.trim().slice(0, 100) : '',
      backupModels: Array.isArray(raw.backupModels) ? [...new Set(raw.backupModels.map(modelName).filter(Boolean))].slice(0, 5) : [],
      visionModel: modelName(raw.visionModel),
      contextTokens: snapContext(raw.contextTokens),
      homeLocation: typeof raw.homeLocation === 'string' ? raw.homeLocation.trim() : DEFAULTS.homeLocation,
      voiceEngine: VOICE_ENGINES.includes(raw.voiceEngine) ? raw.voiceEngine : DEFAULTS.voiceEngine,
      apps: readApps(raw.apps),
      clockifyLinkTracking: raw.clockifyLinkTracking !== false,
      ffmpegPath: typeof raw.ffmpegPath === 'string' ? raw.ffmpegPath.trim() : DEFAULTS.ffmpegPath,
      meetingPrepMinutes: Number.isInteger(raw.meetingPrepMinutes) && raw.meetingPrepMinutes >= 0 && raw.meetingPrepMinutes <= 120
        ? raw.meetingPrepMinutes : DEFAULTS.meetingPrepMinutes,
      presentMonPath: typeof raw.presentMonPath === 'string' ? raw.presentMonPath.trim() : DEFAULTS.presentMonPath,
      gamingMode: raw.gamingMode !== false,
      micWhisper: WHISPER_SIZES.includes(raw.micWhisper) ? raw.micWhisper : DEFAULTS.micWhisper,
      focusMode: raw.focusMode === true,
      keepMeetingAudio: raw.keepMeetingAudio === true,
      games: exeList(raw.games),
      notGames: exeList(raw.notGames),
      perfWidget: readPerfWidget(raw.perfWidget),
      telegram: readTelegram(raw.telegram),
      theme: readTheme(raw.theme),
    };
  } catch {
    return { ...DEFAULTS, apps: {}, games: [], notGames: [], perfWidget: { ...DEFAULTS.perfWidget }, telegram: readTelegram(), theme: readTheme() };
  }
}

/** Merges a patch into settings.json (keys it does not know are kept) and returns the new settings. */
function writeSettings(patch, file = SETTINGS_PATH) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { raw = {}; }
  const next = { ...raw, ...patch };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return readSettings(file);
}

/** What the Settings window is sent (settings:get). A key missing here shows as its default there. */
function settingsView(s) {
  return {
    location: s.homeLocation,
    voice: { engine: s.voiceEngine, profile: s.voiceProfile, micWhisper: s.micWhisper, engines: VOICE_ENGINES, whisperSizes: WHISPER_SIZES },
    theme: s.theme,
  };
}

module.exports = { readSettings, writeSettings, settingsView, modelName, readTelegram, readTheme, SETTINGS_PATH, VOICE_ENGINES, WHISPER_SIZES, CONTEXT_STOPS, snapContext };
