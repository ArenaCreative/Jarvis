'use strict';

const { app, BrowserWindow, dialog, safeStorage, ipcMain, powerMonitor, session, shell, clipboard, Notification, screen, desktopCapturer, nativeImage, webContents } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const util = require('node:util');
const jarvis = require('./jarvis');
const inbox = require('./inbox');
const calendar = require('./calendar');
const monday = require('./monday');
const mondayPulse = require('./monday-pulse');
const voicebox = require('./voicebox');
const { runAgent, askOnce } = require('./agent');
const { createActionRegistry } = require('./actions');
const knowledge = require('./knowledge');
const paths = require('./paths');
// Keys the user entered in Settings > Connections: encrypted on disk, copied into process.env for the integrations.
const { createSecretStore, injectEnv } = require('./secrets');
const secrets = createSecretStore({ file: paths.statePath('secrets.json'), safeStorage });
injectEnv(secrets);
const { createMemoryStore } = require('./memory');
const { createAppLauncher } = require('./apps');
const { readSettings, writeSettings, settingsView, readTheme, VOICE_ENGINES, WHISPER_SIZES } = require('./settings');
const userProfile = require('./user-profile');
const { createConnections } = require('./connections');
const { createSetup } = require('./setup');
const ollama = require('./ollama');
// Start-up screen feed (startup.js): which of the model server, Ollama, VoiceBox and the voice warm-up are up.
const startup = require('./startup').createStartup({
  send: (channel, payload) => send(channel, payload),
  ollamaUp: async () => (await ollama.status()).up,
  voiceboxUp: async () => { await fetch(voicebox.BASE_URL, { signal: AbortSignal.timeout(1500) }); return true; }, // any answer means it is running
});
const { modelName, snapContext, CONTEXT_STOPS } = require('./settings');
const { EMBED_MODEL } = require('./recall');
const { createTray } = require('./tray');
const { fetchWeather } = require('./weather');

// Game detection (games.js): frees the GPU memory of Ollama's models when a game starts.
const games = require('./games').createGames({
  readSettings,
  onNotice: (text) => send('jarvis:notice', { text }),
});
// Health watchdog (health.js): says in plain words when the model server, Ollama, VoiceBox or Neo4j stops and
// restarts only the model server and Ollama. The notice buttons open VoiceBox / Neo4j Desktop by fixed name.
// Focus mode (focus.js): unloads the models, pauses the HUD and the hourly reflection until switched off.
const focus = require('./focus').createFocus({
  readSettings,
  unload: () => require('./games').unloadModels(),
  onChange: (on) => {
    send('jarvis:focus', { on });
    if (!on) setTimeout(runDailyUpdate, 2000); // an update held back by focus mode runs now
    tray?.refreshMenu();
  },
});
const health = require('./health').createHealth({
  baseUrl: jarvis.BASE_URL,
  voiceboxUrl: voicebox.BASE_URL,
  readSettings,
  games,
  ensureServer: (onLog) => jarvis.ensureServer(onLog),
  stopServer: () => jarvis.stopServer(),
  notify: (text, extra) => send('jarvis:notice', { text, ...extra }),
  launchApp: (name) => appLauncher.launch(name, monday.pickByName),
  logFile: paths.statePath('health.log'),
  onLog: (line) => send('jarvis:log', line),
});
const memoryStore = createMemoryStore();
// Daily reflection (reflection.js): turns are logged locally, the model suggests memories once a day,
// and they reach memory only through an approval card.
const reflection = require('./reflection');
const conversationLog = reflection.createConversationLog();
// Recall (recall.js): relevant earlier turns from this chat and the last two weeks' log, per request.
const recall = require('./recall').createRecall(conversationLog);
const reflectionState = reflection.createReflectionState();
const REFLECT_EVERY_MS = 60 * 60_000; // only days before today are reflected on, so most checks do nothing
const REFLECT_FIRST_AFTER_MS = 90_000; // let start-up (voice warm-up, Outlook sync) finish first
const REFLECTION_MAX_TOKENS = 3000;
let reflecting = false;

async function runReflection() {
  if (reflecting || activeChat || focus.isOn()) return; // never compete with the user for the model
  reflecting = true;
  try {
    const { pending } = await reflection.reflect({
      log: conversationLog,
      state: reflectionState,
      memory: memoryStore,
      paused: () => games.running().length > 0 || focus.isOn(), // never load the model while a game runs
      ask: (prompt) => askOnce({
        baseUrl: jarvis.BASE_URL, model: jarvis.readDefaultModel(), prompt, maxTokens: REFLECTION_MAX_TOKENS, maxChars: 8000,
      }),
    });
    const today = reflection.localDay();
    if (pending.length && reflectionState.read().notifiedDay !== today) {
      reflectionState.markNotified(today); // one nudge a day; "what did you learn?" works any time
      send('jarvis:reflection', { count: pending.length });
    }
  } catch (err) {
    console.warn(`reflection: ${err.message}`);
  } finally {
    reflecting = false;
  }
}

const proposeReflection = () => reflection.proposeLearnings({ state: reflectionState, memory: memoryStore, proposeAction: actions.propose });
const recipeStore = require('./recipes').createRecipeStore();
const sourceLinks = require('./sources').createSourceRegistry();
// Panels: today's tasks (date panel) and the clock timer; both push their state to the window.
// Clockify (clockify.js): only on user actions (Free plan: 30 requests/hour).
// time-sync.js keeps the built-in timer, task tracking and Clockify in step as one work session
// (Clockify part off when settings.json says clockifyLinkTracking: false).
const clockify = require('./clockify').createClockify();
const timeSync = require('./time-sync').createTimeSync({
  clockify,
  getTimer: () => clockTimer,
  getTasks: () => taskStore,
  linkClockify: () => readSettings().clockifyLinkTracking,
  onError: (text) => send('jarvis:notice', { text }),
});
// Seeing (vision.js): the screen when asked, dropped/pasted images and PDFs; Windows OCR + the local vision model.
const visionLib = require('./vision');
const googleTasks = require('./google-tasks');
const cooking = require('./cooking');
const cookbook = cooking.createCookbook(); // the recipes offered by find_recipes (1 hour)
const foodProfile = require('./food-profile').createFoodStore(); // allergies, diet, dislikes, likes, temporary periods
const mealPlan = require('./meal-plan').createPlanStore(); // current + previous meal plan (food-tools.js)
let lastVisionText = '';
const vision = {
  attachments: visionLib.createAttachmentStore(),
  models: visionLib.createVisionModels(),
  screen: visionLib.createScreenTools({ desktopCapturer, screen, nativeImage }),
  ocrBytes: visionLib.ocrBytes,
  ocrText: visionLib.ocrText,
  lastText: () => lastVisionText,
  setLastText: (text) => { lastVisionText = text; },
  lastTranscript: () => lastTranscript,
  setLastTranscript: (value) => { lastTranscript = value; },
};
const briefDay = require('./daily-brief').createBriefDay();
// Email reply drafts (draft-tools.js): the card's buttons act only on drafts kept here; the window
// can open nothing but the mailto: links this process built.
const drafts = require('./draft-tools').createDraftRegistry();
// Downloads cleanup (downloads-tools.js): remembers the latest review, so only files from it can be moved.
const downloads = require('./downloads-tools').createDownloads({ dir: () => app.getPath('downloads') });
// The email outlook_read_email read last: its sender address and subject stay in code, because
// OpenJarvis hides email addresses from the model; draft_reply (reply_to_email) uses them.
let lastEmailRead = null;
const lastEmail = { get: () => lastEmailRead, set: (value) => { lastEmailRead = value; } };
// Speech to text for attached audio and video (media.js): ffmpeg parts + VoiceBox's local Whisper.
let lastTranscript = null; // { name, text } from transcribe_media, kept for knowledge_add_document
const media = require('./media').createMedia({ transcribeFile: voicebox.transcribeFile });

// Adobe Premiere Pro through the user's premiere-pro-mcp server, limited to premiere.js's tool list.
const premiere = require('./premiere').createPremiere();

// Reminders (reminders.js): separate from the timer and Clockify; due ones ring here.
const REMINDER_CHECK_MS = 15_000;
const reminderStore = require('./reminders').createReminderStore(undefined, {
  onChange: (visible) => send('jarvis:reminders', visible),
  onDue: (r) => {
    if (Notification.isSupported()) new Notification({ title: r.late ? 'Missed reminder' : 'Reminder', body: r.text }).show();
    send('jarvis:reminder-due', { id: r.id, text: r.text, late: r.late, note: r.note });
  },
});
// "I'll send that Friday" → a reminder suggestion under the reply (commitments.js, suggestions.js).
// The rewording is one plain local-model call; readSettings().commitments === false turns it all off.
const suggestions = require('./suggestions').createSuggestions({
  reminders: reminderStore,
  settings: () => readSettings(),
  ask: (prompt) => askOnce({ baseUrl: jarvis.BASE_URL, model: jarvis.readDefaultModel(), prompt, maxTokens: 400, maxChars: 400 }),
});
const taskStore = require('./tasks').createTaskStore(undefined, {
  onChange: (tasks) => send('jarvis:tasks', tasks),
  onTrack: (event) => timeSync.onTrack(event),
});
let lastTimerState = null;
const clockTimer = require('./clock-timer').createClockTimer({
  onChange: (state) => {
    timeSync.onTimerChange(lastTimerState, state);
    lastTimerState = state;
    send('jarvis:clock-timer', state);
  },
  onDone: (label) => {
    if (Notification.isSupported()) new Notification({ title: 'Jarvis timer', body: `${label} is done.` }).show();
    send('jarvis:timer', { label }); // the window says it and shows a chat line
  },
});
// Outlook (read-only, outlook.js): synced in the background by outlook-watch.js; meetings go to the
// task list, and important new mail raises an alert (notification + card + speech in the window).
const outlook = require('./outlook').createOutlook({ openUrl: (url) => shell.openExternal(url) });
const notifyOutlook = (status) => send('jarvis:outlook-status', status);
// Dropbox (read-only, dropbox.js): searched and read only when asked; nothing polls.
const dropbox = require('./dropbox').createDropbox({ openUrl: (url) => shell.openExternal(url) });
const outlookWatch = require('./outlook-watch').createOutlookWatch({
  outlook,
  tasks: taskStore,
  onStatus: notifyOutlook,
  onAlert: (alerts) => {
    const first = alerts[0].message;
    const title = alerts.length === 1 ? `Email from ${first.from}` : `${alerts.length} important emails`;
    if (Notification.isSupported()) new Notification({ title, body: alerts.length === 1 ? first.subject : alerts.map((a) => a.message.from).join(', ') }).show();
    send('jarvis:alert', alerts.map(({ message, reasons }) => ({
      from: message.from, subject: message.subject, preview: message.preview, reasons, webLink: message.webLink,
    })));
  },
});
// Meeting prep (meeting-prep.js): ~10 minutes before an Outlook meeting, one card with what Jarvis knows.
// Reads the events the watcher already holds (no Graph call); the graph is searched locally.
const meetingPrep = require('./meeting-prep').createMeetingPrep({
  meetings: () => outlookWatch.meetings(),
  me: () => outlookWatch.me(),
  recentMail: (hours) => outlookWatch.recent(hours),
  search: (query) => knowledge.searchGraph(query, AbortSignal.timeout(25_000)),
  minutes: () => readSettings().meetingPrepMinutes,
  onPrep: (card) => {
    if (Notification.isSupported()) new Notification({ title: `${card.title} in ${card.minutes} min`, body: card.people.join(', ') || card.time }).show();
    send('jarvis:meeting-prep', card);
  },
  onError: (err) => console.warn(`meeting prep: ${err.message}`),
});
const TASK_ACTIONS = { done: 'complete', reopen: 'reopen', track: 'track', stop: 'stop', remove: 'remove' };
const TIMER_ACTIONS = new Set(['start', 'pause', 'resume', 'reset']);
// Local actions for recipe steps (links, folders, files, clipboard, timers, media keys, volume).
const desktop = require('./desktop').createDesktopActions({
  shell,
  clipboard,
  notify: (title, body) => { if (Notification.isSupported()) new Notification({ title, body }).show(); },
  send: (channel, payload) => send(channel, payload),
});
// Start-menu apps (plus settings.json "apps") that Jarvis may open by name; see apps.js.
const appLauncher = createAppLauncher({
  readShortcut: (file) => shell.readShortcutLink(file),
  openPath: (file) => shell.openPath(file),
  extraApps: () => readSettings().apps,
});
const { createSpotify } = require('./spotify');

const spotify = createSpotify({
  openUrl: (url) => shell.openExternal(url),
  // The desktop app if installed, otherwise the web player.
  launchApp: () => shell.openExternal('spotify:').catch(() => shell.openExternal('https://open.spotify.com')),
});

// Every change Jarvis makes for the user (calendar, Monday) waits for approval here.
const actions = createActionRegistry((channel, payload) => send(channel, payload));

// Bills and deliveries from Gmail (money.js): checked on server ready and every 6 h, read-only.
// A new bill or a parcel out for delivery is announced (PC notice + phone message `jarvis:bill`).
const money = require('./money').createMoney({
  run: () => inbox.money(),
  send: (channel, payload) => send(channel, payload),
  proposeAction: actions.propose,
  reminders: reminderStore,
  onError: (err) => send('jarvis:notice', { text: `Bills and deliveries check failed: ${err.message}` }),
});

// Meeting notes (meeting-notes.js): the window records mic + computer sound, main saves the chunks,
// transcribes locally after "stop", and shows one approval card. capture.* run in the window with a
// user gesture (getDisplayMedia needs one, and a spoken or phone approval has none).
let notesLine = null; // the open activity line ("Transcribing …"), closed when the next starts
const meetingNotes = require('./meeting-notes');
const notesStore = meetingNotes.createRecordingStore({
  onLimit: () => notes.stop('Meeting recording stopped: the 3-hour limit was reached. I am finishing the notes.'),
});
const notes = meetingNotes.createMeetingNotes({
  store: notesStore,
  capture: {
    start: async (id) => (await win?.webContents.executeJavaScript(`window.__jarvisNotes.start(${JSON.stringify(id)})`, true)) ?? { ok: false, error: 'The Jarvis window is not available.' },
    stop: async () => win?.webContents.executeJavaScript('window.__jarvisNotes.stop()', true),
  },
  send: (channel, payload) => send(channel, payload),
  propose: actions.propose,
  media,
  ask: (prompt, signal) => askOnce({ baseUrl: jarvis.BASE_URL, model: jarvis.readDefaultModel(), prompt, signal, maxTokens: 3000, maxChars: 8000 }),
  meetings: () => outlookWatch.meetings(),
  tasks: taskStore,
  reminders: reminderStore,
  parseWhen: require('./reminders').parseWhen,
  knowledge,
  documentsDir: () => path.join(app.getPath('documents'), 'Jarvis'),
  trashItem: (file) => shell.trashItem(file),
  settings: () => readSettings(),
  notice: (text) => send('jarvis:notice', { text }),
  whisperModel: () => voicebox.pickWhisperModel({ purpose: 'file' }),
  progress: (label) => {
    if (notesLine) send('jarvis:tool', { kind: 'tool', name: 'meeting_notes', label: notesLine, status: 'done' });
    notesLine = label;
    if (label) send('jarvis:tool', { kind: 'tool', name: 'meeting_notes', label, status: 'start' });
  },
});

// Telegram phone link (telegram.js): the paired phone can send requests and answer approval cards.
// History: the renderer owns the PC chat history, so main keeps a short history for the phone
// (phoneHistory) and tells the renderer about each phone turn (jarvis:phone-turn), which shows it
// tagged "phone" and adds it to the PC history. The phone does not see PC-only turns.
const MAX_PHONE_HISTORY = 12;
const phoneHistory = [];
let parseYesNo = () => null; // speech-utils.mjs is an ES module; loaded once, used by typed "yes"/"no" on the phone
import('../renderer/speech-utils.mjs').then((m) => { parseYesNo = m.parseYesNo; }).catch(() => {});

function telegramToken() {
  if (process.env.TELEGRAM_BOT_TOKEN) return process.env.TELEGRAM_BOT_TOKEN.trim();
  try {
    return (util.parseEnv(fs.readFileSync(paths.ENV_PATH, 'utf8')).TELEGRAM_BOT_TOKEN || '').trim();
  } catch {
    return '';
  }
}

// Voice-note replies on the phone: local VoiceBox (background lane, PC speech goes first) + ffmpeg.
const telegramVoice = require('./telegram-voice').createVoiceMaker({
  synthesize: (text, signal) => voicebox.synthesize(text, signal, { background: true }),
  findFfmpeg: () => require('./media').findFfmpeg(),
});

const telegram = require('./telegram').createTelegram({
  makeVoice: (o) => telegramVoice.make(o),
  token: telegramToken,
  settings: () => readSettings().telegram,
  storeFile: paths.statePath('telegram.json'),
  actions,
  reminders: { done: (id) => reminderStore.done(id), snooze: (id, o) => reminderStore.snooze(id, o) },
  billRemind: (id) => money.proposeReminder(id),
  parseYesNo: (text) => parseYesNo(text),
  isBusy: () => activeChat !== null,
  stopCurrent: () => activeChat?.abort(),
  stopNotes: () => notes.stop(), // /stopnotes
  notice: (text) => send('jarvis:notice', { text }),
  transcribe: async ({ bytes, ext, signal }) => (await media.transcribe({ bytes, ext, signal })).text,
  onAnswered: (id, outcome) => send('jarvis:confirm-done', {
    id, kind: outcome.kind, doneTitle: outcome.doneTitle, memory: outcome.memory,
  }),
  onRequest: async ({ text, signal }) => {
    const collect = { reply: '', sources: [], suggestions: [] };
    const result = await runChat([...phoneHistory, { role: 'user', content: text }], undefined, { origin: 'phone', signal, collect });
    if (result.aborted) return { aborted: true };
    if (!result.ok) throw new Error(result.error);
    const reply = collect.reply.trim();
    phoneHistory.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
    phoneHistory.splice(0, Math.max(0, phoneHistory.length - MAX_PHONE_HISTORY));
    send('jarvis:phone-turn', { user: text, reply });
    return { reply, links: collect.sources.map(({ title, url }) => ({ title, url })), suggestions: collect.suggestions };
  },
  // Remind me / No thanks on a suggestion message (sg: / sx:): same store and rules as the PC card.
  suggestion: (kind, id) => {
    const result = suggestions.act(id, kind === 'sg' ? 'remind' : 'dismiss');
    return { ok: result.ok, line: result.ok ? result.line : result.error };
  },
});
// What the model's telegram_pair / telegram_unpair tools use. The code goes to the PC screen only.
const phoneLink = {
  pair: () => {
    const { code, minutes } = telegram.createPairingCode();
    send('jarvis:notice', { text: `Telegram pairing code ${code}. In Telegram, send /start ${code} to your Jarvis bot within ${minutes} minutes.`, local: true });
    return `A one-time pairing code is on the PC screen, valid ${minutes} minutes. Tell the user to read it there and send "/start" plus that code to their bot. Do not repeat the code.`;
  },
  unpair: () => telegram.unpair(),
};

// ~15 s of 16 kHz 16-bit audio is ~640 KB as base64; anything far larger is not an utterance.
const MAX_AUDIO_BASE64_CHARS = 2_000_000;
const MAX_SPOKEN_CHARS = 1000; // one sentence (or short reply) per synth call
const activeSpeech = new Set(); // AbortControllers for clips being generated

// Only these sites may be opened from the UI, in the user's browser.
const EXTERNAL_URL_ALLOWLIST = [
  'https://mail.google.com/',
  'https://console.cloud.google.com/',
  'https://www.google.com/calendar/',
  'https://calendar.google.com/',
  'https://outlook.office.com/', // "Open in Outlook" on an email alert
  'https://outlook.office365.com/',
  'https://teams.microsoft.com/l/meetup-join/', // "Join" on a meeting prep card (meeting-prep.js JOIN_PREFIXES)
  'https://teams.live.com/meet/',
  // Setup pages opened from Settings > Connections
  'https://developer.spotify.com/',
  'https://portal.azure.com/',
  'https://www.dropbox.com/developers/',
  'https://app.clockify.me/',
  'https://monday.com/',
  'https://neo4j.com/download/',
  'https://ollama.com/download',
  'https://github.com/jamiepine/voicebox/releases',
];

/** Wraps an async handler so the renderer always gets { ok, ...data } or { ok: false, error }. */
function safe(fn) {
  return async (...args) => {
    try {
      return { ok: true, ...(await fn(...args)) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  };
}

let win = null;
let tray = null;
let quitting = false; // closing the window hides it unless the user chose Quit
let activeChat = null; // AbortController for the in-flight request

// The desktop widget (widget.js) mirrors the timer and the tasks; it gets those updates too.
// Daily spoken update (daily-update.js): weather, headlines, new Outlook mail and monday tasks, once a day.
// Held back during focus mode, a meeting recording or a game; retried when the window is next used.
const dailyUpdate = require('./daily-update').createDailyUpdate({
  readSettings, monday, outlook, outlookWatch,
  blocked: () => focus.isOn() || notes.state().recording || games.running().length > 0,
  deliver: (update) => send('jarvis:daily-update', update),
});
const runDailyUpdate = () => dailyUpdate.maybeRun().catch((err) => console.warn(`daily update: ${err.message}`));
const WIDGET_CHANNELS = new Set(['jarvis:tasks', 'jarvis:clock-timer', 'jarvis:reminders', 'jarvis:notes-state']);
const widget = require('./widget').createWidget({
  BrowserWindow,
  screen,
  onChange: (visible) => send('jarvis:widget', { visible }),
});

// FPS (presentmon.js): runs only while the overlay is visible and a game runs; tracks the newest game.
const presentMon = require('./presentmon').createPresentMon({ onNotice: (text) => send('jarvis:notice', { text }) });
games.on('start', (name) => presentMon.setGame(name));
games.on('stop', () => presentMon.setGame(games.running().at(-1) || null));

// The performance overlay (perf-widget.js): FPS / CPU / GPU / RAM, sampled only while it is visible.
const perfWidget = require('./perf-widget').createPerfWidget({
  BrowserWindow,
  screen,
  readSettings,
  stats: require('./perf-stats').createPerfStats({ push: (stats) => perfWidget.send('jarvis:perf', stats), presentMon }),
  onChange: (visible) => {
    send('jarvis:perf-widget', { visible });
    tray?.refreshMenu();
  },
});

function send(channel, payload) {
  if (WIDGET_CHANNELS.has(channel)) widget.send(channel, payload);
  try {
    telegram.onChannel(channel, payload); // notices, reminders, alerts, prep cards, approval cards → the paired phone
  } catch (err) {
    console.warn(`telegram: ${err.message}`);
  }
  if (!win || win.isDestroyed()) return;
  // An approval card needs the user's eyes: bring a hidden Jarvis up without stealing focus (e.g. from a game).
  if (channel === 'jarvis:confirm' && !win.isVisible()) win.showInactive();
  win.webContents.send(channel, payload);
}

function quitJarvis() {
  quitting = true;
  app.quit();
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100,
    height: 820,
    minWidth: 720,
    minHeight: 600,
    backgroundColor: '#020809',
    title: 'J.A.R.V.I.S.',
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#020809', symbolColor: '#6ee8ec', height: 32 },
    ...(process.platform === 'darwin' ? { trafficLightPosition: { x: 12, y: 9 } } : {}), // macOS draws its own window buttons at the left
    icon: path.join(__dirname, 'assets', 'jarvis.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Keep the mic, wake word and speech running at full speed while the window is hidden.
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  // The HUD stops drawing while the window can't be seen (hidden in the tray or minimized); the mic keeps running.
  const tellVisible = () => { if (!win.isDestroyed()) win.webContents.send('jarvis:window-visible', { visible: win.isVisible() && !win.isMinimized() }); };
  for (const event of ['show', 'hide', 'minimize', 'restore']) win.on(event, tellVisible);
  win.on('focus', runDailyUpdate); // the first use of the window after 6 AM
  // The close button sends Jarvis to the tray; only Quit (tray menu) ends him.
  win.on('close', (event) => {
    if (quitting) return;
    event.preventDefault();
    win.hide();
    tray?.notifyHidden();
  });
  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  // Keep all navigation inside the app; links never open in this window.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  // Right-click in a text field: spelling suggestions and edit commands, drawn by the HUD (renderer/spell-menu.js).
  win.webContents.on('context-menu', (_event, params) => {
    if (!params.isEditable) return;
    lastSpell = { word: params.misspelledWord || '', suggestions: (params.dictionarySuggestions || []).slice(0, 6) };
    win.webContents.send('jarvis:spell', { x: params.x, y: params.y, word: lastSpell.word, suggestions: lastSpell.suggestions, flags: params.editFlags });
  });
}

// What the last right-click offered; the menu may only pick from it.
let lastSpell = { word: '', suggestions: [] };

let reflectionTimer = null;
let reminderTimer = null;
let telegramTimer = null;

async function boot() {
  send('jarvis:status', { state: 'booting', model: jarvis.readDefaultModel() });
  startup.begin();
  // Monday Pulse: the weekday startup scan of the Creative Requests group (read-only). It talks to
  // monday.com, not the local model, so it runs even when the model server does not come up.
  mondayPulse.start({
    onSummary: (pulse) => send('jarvis:monday-pulse', pulse),
    onError: (text) => send('jarvis:notice', { text }),
  });
  try {
    await jarvis.ensureServer((line) => send('jarvis:log', line));
    startup.server(true);
    send('jarvis:status', { state: 'ready', model: jarvis.readDefaultModel() });
    setTimeout(runDailyUpdate, 5000); // first launch of the day
    health.start(); // watches the four local services from now on (quiet for the first 3 minutes)
    if (paths.LEGACY) send('jarvis:notice', { text: 'Your private Jarvis files are still in OneDrive. Run npm run move-data in the jarvis-desktop folder (with Jarvis closed).' });
    try {
      const problem = knowledge.takeUpdateNotice();
      if (problem) send('jarvis:notice', { text: problem });
    } catch (err) {
      console.warn(`knowledge notice: ${err.message}`); // never turns a ready server into "offline"
    }
    if (!reminderTimer) {
      reminderStore.check(); // anything that came due while Jarvis was closed rings now
      reminderTimer = setInterval(() => reminderStore.check(), REMINDER_CHECK_MS);
    }
    money.start(); // first bills and deliveries check now, then every 6 h (does nothing without Gmail)
    try { notes.offerRecovery(); } catch (err) { console.warn(`meeting notes recovery: ${err.message}`); } // a recording cut off by a crash or quit
    if (!reflectionTimer) {
      setTimeout(runReflection, REFLECT_FIRST_AFTER_MS);
      reflectionTimer = setInterval(runReflection, REFLECT_EVERY_MS);
    }
    // Load the voice model and look up the profile now, so the first reply isn't the slow one.
    startup.warmup(voicebox.synthesize('Ready.'));
  } catch (err) {
    startup.server(false);
    startup.skipWarmup();
    send('jarvis:status', { state: 'offline', error: err.message });
  }
}

// Settings window (renderer/settings-panel.js). Values are validated here; the UI is only a form.
ipcMain.handle('settings:get', safe(async () => {
  return { profile: userProfile.read(), ...settingsView(readSettings()), platform: process.platform };
}));
ipcMain.handle('settings:save', safe(async (_event, data) => {
  const d = data && typeof data === 'object' ? data : {};
  const patch = {};
  if (typeof d.location === 'string') patch.homeLocation = d.location.trim().slice(0, 80);
  if (d.theme && typeof d.theme === 'object') patch.theme = readTheme(d.theme);
  if (d.voice && typeof d.voice === 'object') {
    if (VOICE_ENGINES.includes(d.voice.engine)) patch.voiceEngine = d.voice.engine;
    if (WHISPER_SIZES.includes(d.voice.micWhisper)) patch.micWhisper = d.voice.micWhisper;
    if (typeof d.voice.profile === 'string') { patch.voiceProfile = d.voice.profile.trim().slice(0, 100); voicebox.resetVoiceProfile(); }
  }
  const profile = d.profile && typeof d.profile === 'object'
    ? userProfile.write({ name: d.profile.name, nicknames: d.profile.nicknames, rules: d.profile.rules })
    : userProfile.read();
  const s = Object.keys(patch).length ? writeSettings(patch) : readSettings();
  return { profile, location: s.homeLocation };
}));

// ---- Settings > Models: Ollama status, primary and backup models, vision model, downloads.
let pulling = null;
ipcMain.handle('models:get', safe(async () => {
  const [state, hardware] = await Promise.all([ollama.status(), ollama.hardware()]);
  let installed = [];
  if (state.up) { try { installed = await ollama.list(); } catch { /* shown as not running */ } }
  const s = readSettings();
  return {
    ollama: state,
    installed,
    primary: jarvis.readDefaultModel(),
    backups: s.backupModels,
    vision: s.visionModel,
    embed: EMBED_MODEL,
    hardware,
    context: {
      stops: CONTEXT_STOPS,
      value: s.contextTokens,
      recommended: ollama.recommendedContext(hardware),
      env: Number(process.env.JARVIS_NUM_CTX) || 0,
    },
    pulling: pulling?.name || '',
  };
}));
ipcMain.handle('models:restart', safe(async () => {
  if (activeChat) throw new Error('Jarvis is answering. Try again when the reply is done.');
  await jarvis.restartServer((line) => send('jarvis:log', line));
  return {};
}));
ipcMain.handle('models:save', safe(async (_event, data) => {
  const d = data && typeof data === 'object' ? data : {};
  const patch = {};
  const primary = modelName(d.primary);
  if (primary) jarvis.writeDefaultModel(primary);
  if (Array.isArray(d.backups)) patch.backupModels = [...new Set(d.backups.map(modelName).filter((n) => n && n !== primary))].slice(0, 5);
  if (typeof d.vision === 'string') patch.visionModel = modelName(d.vision);
  if (typeof d.contextTokens === 'number') patch.contextTokens = snapContext(d.contextTokens);
  if (Object.keys(patch).length) writeSettings(patch);
  return {};
}));
ipcMain.handle('models:pull', safe(async (_event, name) => {
  if (!ollama.validName(name)) throw new Error('That is not a valid model name.');
  if (pulling) throw new Error(`Already downloading ${pulling.name}.`);
  pulling = { name };
  const tell = (payload) => send('settings:pull', { name, ...payload });
  ollama.pull(name, (p) => tell({ status: p.status, completed: p.completed, total: p.total }))
    .then(() => tell({ done: true }), (err) => tell({ error: err.message }))
    .finally(() => { pulling = null; });
  return {};
}));

// ---- Settings > Memory. These run only from the user's clicks in the settings window.
const memoryView = () => ({ memory: memoryStore.read() });
ipcMain.handle('memory:get', safe(async () => memoryView()));
ipcMain.handle('memory:add', safe(async (_event, kind, text) => { memoryStore.add(String(kind), String(text ?? '')); return memoryView(); }));
ipcMain.handle('memory:edit', safe(async (_event, kind, id, text) => { memoryStore.edit(String(kind), String(id), String(text ?? '')); return memoryView(); }));
ipcMain.handle('memory:remove', safe(async (_event, kind, id) => { memoryStore.remove(String(kind), String(id)); return memoryView(); }));
ipcMain.handle('memory:personality', safe(async (_event, text) => { memoryStore.setPersonality(String(text ?? '')); return memoryView(); }));
ipcMain.handle('memory:clear', safe(async () => { memoryStore.clear(); return memoryView(); }));
ipcMain.handle('memory:export', safe(async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const m = memoryStore.read();
  const stamp = new Date().toISOString().slice(0, 10);
  const { canceled, filePath } = await dialog.showSaveDialog(win, { title: 'Export memory', defaultPath: path.join(app.getPath('documents'), `jarvis-memory-${stamp}.json`), filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (canceled || !filePath) return { saved: false };
  const body = { format: 'jarvis-memory', version: 1, exportedAt: new Date().toISOString(), personality: m.personality, rules: m.rules.map((r) => ({ text: r.text })), facts: m.facts.map((f) => ({ text: f.text })) };
  fs.writeFileSync(filePath, JSON.stringify(body, null, 2));
  return { saved: true, file: path.basename(filePath) };
}));
ipcMain.handle('memory:import', safe(async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const { canceled, filePaths } = await dialog.showOpenDialog(win, { title: 'Import memory', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] });
  if (canceled || !filePaths?.length) return { imported: false };
  if (fs.statSync(filePaths[0]).size > 1_000_000) throw new Error('That file is too big to be a memory export.');
  let data;
  try { data = JSON.parse(fs.readFileSync(filePaths[0], 'utf8')); } catch { throw new Error('That file is not a Jarvis memory export.'); }
  const { added, skipped } = memoryStore.importData(data);
  return { imported: true, added, skipped, ...memoryView() };
}));


// ---- Settings > Connections. Keys are the user's own; the window never receives a secret value back.
const connections = createConnections({
  secrets,
  envPath: paths.ENV_PATH,
  inboxStateDir: paths.INBOX_STATE_DIR,
  services: { inbox, calendar, googleTasks, spotify, outlook, dropbox, telegram, clockify, monday },
  redirects: { spotify: require('./spotify').REDIRECT_URI, outlook: require('./outlook').REDIRECT_URI, dropbox: `http://127.0.0.1:${require('./dropbox').AUTH_PORT}/callback` },
});
const connId = (id) => String(id || '');
ipcMain.handle('connections:list', safe(async () => ({ items: await connections.list(), encrypted: connections.encrypted() })));
ipcMain.handle('connections:save', safe(async (_event, id, values) => { connections.save(connId(id), values && typeof values === 'object' ? values : {}); return {}; }));
ipcMain.handle('connections:connect', safe(async (_event, id) => connections.connect(connId(id))));
ipcMain.handle('connections:disconnect', safe(async (_event, id) => connections.disconnect(connId(id))));
ipcMain.handle('connections:forget', safe(async (_event, id) => connections.forget(connId(id))));
ipcMain.handle('connections:test', safe(async (_event, id) => connections.test(connId(id))));


// ---- First-run setup (renderer/setup-wizard.js) and the voice list for Settings.
const setup = createSetup({
  readSettings,
  writeSettings,
  hasExistingData: () => fs.existsSync(paths.ENV_PATH) || fs.existsSync(paths.statePath('memory.json')) || fs.existsSync(userProfile.profilePath()),
  ollama,
  voiceProfiles: () => voicebox.listProfiles(),
  findFfmpeg: () => require('./media').findFfmpeg(),
  brainUp: () => jarvis.listModels().then(() => true, () => false),
});
ipcMain.handle('setup:state', safe(async () => setup.state()));
ipcMain.handle('setup:check', safe(async () => setup.check()));
ipcMain.handle('setup:complete', safe(async () => { setup.complete(); return {}; }));
ipcMain.handle('voice:profiles', safe(async () => ({ profiles: await voicebox.listProfiles() })));


ipcMain.handle('jarvis:boot', () => boot());
ipcMain.handle('startup:get', () => startup.get());

// "Review" / "Not now" on the reflection notice.
ipcMain.handle('reflection:review', () => ({ message: proposeReflection() }));
// "Start VoiceBox" / "Start Neo4j Desktop" on a health notice: opens that app by its fixed name and nothing else.
ipcMain.handle('health:start-app', safe(async (_event, key) => health.launchButton(String(key))));
ipcMain.handle('reflection:dismiss', () => reflectionState.clearPending());

// Weather for the HUD panel: home location only (no input from the renderer), cached.
const WEATHER_CACHE_MS = 10 * 60_000;
let weatherCache = { at: 0, where: '', data: null };
// ---------- panels: tasks and timer (the buttons in the date and clock panels) ----------

ipcMain.handle('tasks:visible', safe(async () => ({ tasks: taskStore.visible() })));

ipcMain.handle('tasks:add', safe(async (_event, title) => {
  if (typeof title !== 'string' || title.length > 200) throw new Error('Invalid task');
  taskStore.add({ title });
  return { tasks: taskStore.visible() };
}));

ipcMain.handle('tasks:update', safe(async (_event, id, action) => {
  if (typeof id !== 'string' || id.length > 64 || !Object.hasOwn(TASK_ACTIONS, action)) throw new Error('Invalid task change');
  taskStore[TASK_ACTIONS[action]](id);
  return { tasks: taskStore.visible() };
}));

ipcMain.handle('timer:state', safe(async () => ({ timer: clockTimer.state() })));

// Reminder buttons (dashboard panel, widget, due card): Done or Snooze (default 10 minutes).
// Files dropped or pasted into the chat: images and PDFs, kept in memory for the vision tools.
ipcMain.handle('attachments:add', safe(async (_event, file) => {
  if (!file || typeof file.name !== 'string' || typeof file.type !== 'string' || !(file.bytes instanceof Uint8Array)) throw new Error('Invalid file');
  return { attachment: vision.attachments.add(file) };
}));

// Suggestion card buttons (renderer/suggestion-card.js): remind | dismiss | undo, by the id main sent.
ipcMain.handle('suggestion:act', safe(async (_event, id, action) => {
  if (typeof id !== 'string' || id.length > 64 || !['remind', 'dismiss', 'undo'].includes(action)) throw new Error('Invalid suggestion');
  const result = suggestions.act(id, action);
  if (!result.ok) throw new Error(result.error);
  return result;
}));
// A finished dictation: up to 3 commitments in it become suggestion cards under the dictation card.
ipcMain.handle('commitments:scan', safe(async (_event, text) => {
  if (typeof text !== 'string' || text.length > 200_000) throw new Error('Invalid text');
  return { suggestions: await suggestions.start({ text, turns: [{ role: 'user', content: text.slice(0, 1200) }], max: 3 }).finish() };
}));
ipcMain.handle('reminders:visible',safe(async () => ({ reminders: reminderStore.visible() })));
ipcMain.handle('reminders:update', safe(async (_event, id, action, minutes) => {
  if (typeof id !== 'string' || id.length > 64) throw new Error('Invalid reminder');
  if (action === 'done') reminderStore.done(id);
  else if (action === 'snooze') {
    if (minutes !== undefined && !(Number.isFinite(minutes) && minutes > 0 && minutes <= 24 * 60)) throw new Error('Invalid snooze');
    reminderStore.snooze(id, { minutes });
  } else throw new Error('Invalid reminder action');
  return { reminders: reminderStore.visible() };
}));

// The "Widget" toggle in the title bar.
ipcMain.handle('widget:set', safe(async (_event, visible) => {
  if (typeof visible !== 'boolean') throw new Error('Invalid widget state');
  widget.set(visible);
  return { visible };
}));
ipcMain.handle('widget:state', safe(async () => ({ visible: widget.isVisible() })));

// The "Stats" toggle in the title bar (performance overlay).
ipcMain.handle('perf-widget:set', safe(async (_event, visible) => {
  if (typeof visible !== 'boolean') throw new Error('Invalid overlay state');
  perfWidget.set(visible);
  return { visible };
}));
// The "Focus" toggle in the title bar.
ipcMain.handle('focus:set', safe(async (_event, on) => {
  if (typeof on !== 'boolean') throw new Error('Invalid focus state');
  return { on, message: await focus.set(on) };
}));
ipcMain.handle('focus:state', safe(async () => ({ on: focus.isOn() })));

ipcMain.handle('perf-widget:state', safe(async () => ({ visible: perfWidget.isVisible() })));

ipcMain.handle('timer:control', safe(async (_event, action) => {
  if (!TIMER_ACTIONS.has(action)) throw new Error('Invalid timer action');
  return { timer: clockTimer[action]() }; // the buttons only start a stopwatch; countdowns come from Jarvis
}));

// The title bar's Unload button: frees the GPU memory of the model picked in the model list (local Ollama only).
ipcMain.handle('model:unload', safe(async (_event, name) => {
  if (typeof name !== 'string' || !/^[\w.:/-]{1,100}$/.test(name)) throw new Error('Pick a model first');
  return { message: await require('./games').unloadOne(name) };
}));

ipcMain.handle('weather:now', safe(async () => {
  const where = readSettings().homeLocation;
  if (!where) throw new Error('No home location set in settings.json');
  if (weatherCache.data && weatherCache.where === where && Date.now() - weatherCache.at < WEATHER_CACHE_MS) {
    return weatherCache.data;
  }
  const data = await fetchWeather(where);
  weatherCache = { at: Date.now(), where, data };
  return data;
}));

// The Clockify card's hours for today and this week. ONE request (this week's entries), made when the window
// opens and after a timer change, never on a schedule: the Free plan allows 30 requests an hour (clockify.js).
const CLOCKIFY_SUMMARY_MIN_MS = 15_000;
let clockifySummary = { at: 0, data: null };
ipcMain.handle('clockify:summary', safe(async (_event, force) => {
  if (!clockify.isConfigured() || readSettings().clockifyLinkTracking === false) return { configured: false };
  if (clockifySummary.data && (!force || Date.now() - clockifySummary.at < CLOCKIFY_SUMMARY_MIN_MS)) return clockifySummary.data;
  const now = new Date();
  const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - ((now.getDay() + 6) % 7));
  const { entryMs } = require('./clockify');
  const entries = await clockify.entries(weekStart, now);
  let todayMs = 0;
  let weekMs = 0;
  let live = null;
  for (const e of entries) {
    if (!e.timeInterval?.end) { live = e; continue; } // the running entry is drawn live from the timer
    const ms = entryMs(e);
    weekMs += ms;
    if (Date.parse(e.timeInterval.start) >= dayStart.getTime()) todayMs += ms;
  }
  const data = { configured: true, todayMs, weekMs, project: live?.project?.name || '' };
  clockifySummary = { at: Date.now(), data };
  return data;
}));

ipcMain.handle('jarvis:models', async () => {
  try {
    return { ok: true, models: await jarvis.listModels(), defaultModel: jarvis.readDefaultModel() };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

/** Makes sure Google Calendar is signed in, opening the browser sign-in the first time. */
async function ensureCalendar() {
  const state = await calendar.status();
  if (!state.googleConfigured) {
    throw new Error('Google is not set up yet. Use Inbox brief → Connect Gmail first; the same setup covers Calendar.');
  }
  if (state.connected) return;
  const label = 'Connecting Google Calendar — finish signing in in your browser';
  send('jarvis:tool', { kind: 'tool', name: 'calendar_connect', label, status: 'start' });
  await calendar.connect();
  send('jarvis:tool', { kind: 'tool', name: 'calendar_connect', label: 'Connected Google Calendar', status: 'done' });
}

const isId = (id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id);

// Files Jarvis saved this session (document-tools.js): the card's Open button may open these, nothing else.
const savedFiles = new Set();

// The text-field menu's choices (renderer/spell-menu.js). A replacement must be one of the suggestions just offered.
ipcMain.handle('spell:act', safe(async (event, action, value) => {
  if (!fromMainWindow(event)) throw new Error('Not allowed');
  const contents = win.webContents;
  if (action === 'replace') {
    if (typeof value !== 'string' || !lastSpell.suggestions.includes(value)) throw new Error('Not a suggestion');
    contents.replaceMisspelling(value);
  } else if (action === 'add') {
    if (!lastSpell.word) throw new Error('No misspelled word');
    contents.session.addWordToSpellCheckerDictionary(lastSpell.word);
  } else if (['cut', 'copy', 'paste', 'selectAll'].includes(action)) {
    contents[action]();
  } else {
    throw new Error('Invalid action');
  }
  return {};
}));

// Meeting notes (meeting-notes.js). Only the main window may send audio or errors; the widget has no bridge to these.
const fromMainWindow = (event) => Boolean(win && !win.isDestroyed() && event.sender === win.webContents);
ipcMain.handle('notes:request', safe(async () => ({ message: notes.requestStart() })));
ipcMain.handle('notes:stop', safe(async () => ({ message: await notes.stop() })));
ipcMain.handle('notes:state', safe(async () => notes.state()));
ipcMain.handle('notes:chunk', safe(async (event, id, track, bytes) => {
  if (!fromMainWindow(event)) throw new Error('Not allowed');
  notesStore.append(id, track, bytes);
  return {};
}));
ipcMain.handle('notes:warn', safe(async (event, id) => {
  if (!fromMainWindow(event)) throw new Error('Not allowed');
  notes.warn(id);
  return {};
}));
ipcMain.handle('notes:failed', safe(async (event, id, message) => {
  if (!fromMainWindow(event)) throw new Error('Not allowed');
  await notes.captureFailed(id, typeof message === 'string' ? message : 'the recorder stopped');
  return {};
}));

ipcMain.handle('action:confirm', safe(async (_event, id, picked) => {
  if (!isId(id)) throw new Error('Invalid request');
  // Ticked checkboxes on a card (meeting notes); anything that is not a short list of short ids means "the defaults".
  const ticked = Array.isArray(picked) && picked.length <= 100 && picked.every((p) => typeof p === 'string' && p.length <= 40) ? picked : undefined;
  const result = await actions.confirm(id, ticked);
  if (result.savedFile) savedFiles.add(result.savedFile);
  telegram.answeredOnPc(id, { line: `Done on the PC: ${result.doneTitle || 'approved'}`, canUndo: result.canUndo });
  return result;
}));

// "Open in mail app" on a draft card: only a mailto: link built by draft-tools.js, found by its id.
ipcMain.handle('draft:open', safe(async (_event, id) => {
  const mailto = typeof id === 'string' ? drafts.get(id) : '';
  if (!mailto.startsWith('mailto:')) throw new Error('That draft is no longer available. Ask for it again.');
  await shell.openExternal(mailto);
  return {};
}));

ipcMain.handle('open-saved', safe(async (_event, file) => {
  if (!savedFiles.has(file)) throw new Error('Jarvis did not save that file.');
  const problem = await shell.openPath(file);
  if (problem) throw new Error(problem);
  return {};
}));

ipcMain.handle('action:cancel', (_event, id) => {
  if (isId(id)) {
    actions.cancel(id);
    telegram.answeredOnPc(id, { line: 'Cancelled on the PC.' });
  }
  return { ok: true };
});

ipcMain.handle('action:undo', safe((_event, id) => {
  if (!isId(id)) throw new Error('Invalid request');
  return actions.undo(id);
}));

ipcMain.handle('jarvis:chat', async (_event, messages, model) => {
  if (!Array.isArray(messages) || messages.some((m) => typeof m?.content !== 'string')) {
    throw new Error('Invalid message list');
  }
  if (model !== undefined && typeof model !== 'string') {
    throw new Error('Invalid model');
  }
  return runChat(messages, model);
});

/**
 * One request through runAgent, from the PC window (origin 'pc') or the paired phone (origin 'phone',
 * telegram.js). A phone request draws nothing on the PC screen: its answer and links land in `collect`.
 */
/** The model to chat with: the one asked for, or the first installed backup when it is not installed (Settings > Models). */
async function resolveModel(wanted, out) {
  const backups = readSettings().backupModels;
  if (!backups.length || !wanted) return wanted;
  try {
    const installed = await jarvis.listModels();
    if (installed.includes(wanted)) return wanted;
    const fallback = backups.find((b) => installed.includes(b));
    if (fallback) { out('jarvis:notice', { text: `${wanted} is not available, so I am using ${fallback}.` }); return fallback; }
  } catch { /* server down: the normal error path explains it */ }
  return wanted;
}

async function runChat(messages, model, { origin = 'pc', signal: outer, collect } = {}) {
  activeChat?.abort();
  const controller = new AbortController();
  activeChat = controller;
  outer?.addEventListener('abort', () => controller.abort(), { once: true });
  const phone = origin === 'phone';
  const out = phone ? () => {} : send;
  // One activity line per transcription part: close the line that is open, then start the next.
  let openLine = null;
  const progress = (label) => {
    if (openLine) out('jarvis:tool', { kind: 'tool', name: 'transcribe_media', label: openLine, status: 'done' });
    openLine = label;
    out('jarvis:tool', { kind: 'tool', name: 'transcribe_media', label, status: 'start' });
  };
  let replyText = ''; // the answer as written (not tool results), for the conversation log
  try {
    const chosenModel = await resolveModel(model || jarvis.readDefaultModel(), out);
    await runAgent({
      baseUrl: jarvis.BASE_URL,
      model: chosenModel,
      messages: messages.map(({ role, content }) => ({ role, content })),
      onEvent: (event) => {
        if (event.kind === 'sources') {
          if (phone) {
            collect.sources = event.sources; // sent under the reply as plain lines
            return;
          }
          sourceLinks.add(event.sources); // these, and only these, may be opened from the Sources list
          send('jarvis:sources', event.sources);
          return;
        }
        if (event.kind === 'suggestion') {
          // Phone: sent as Telegram messages with buttons right after the reply (telegram.js); PC: a card.
          if (phone) collect.suggestions = event.suggestions;
          else send('jarvis:suggestion', event.suggestions);
          return;
        }
        if (event.kind === 'content') replyText += event.text;
        out(event.kind === 'tool' ? 'jarvis:tool' : 'jarvis:token', event);
      },
      signal: controller.signal,
      toolContext: {
        origin,
        health,
        telegram: phoneLink,
        inboxBrief: () => inbox.brief({ model: chosenModel, baseUrl: jarvis.BASE_URL }),
        calendar: { ensureConnected: ensureCalendar, status: calendar.status, list: calendar.list, preview: calendar.preview, add: calendar.add, remove: calendar.remove },
        monday,
        spotify,
        proposeAction: actions.propose,
        actionPending: actions.isPending,
        memory: memoryStore,
        apps: appLauncher,
        hermesProgress: (event) => send('jarvis:hermes', event),
        // Recipes (recipes.js): the approved list, their desktop actions and a plain model call.
        recipes: recipeStore,
        tasks: taskStore,
        reminders: reminderStore,
        suggestions,
        money,
        premiere,
        vision,
        media,
        notes,
        progress,
        lastEmail,
        downloads,
        showDraft: ({ to, subject, body, mailto }) => send('jarvis:draft', { id: mailto ? drafts.add(mailto) : '', to, subject, body, canOpen: Boolean(mailto) }),
        briefDay, // the first "good morning" of the day runs the daily brief (daily-brief.js)
        googleTasks,
        cookbook,
        foodProfile,
        mealPlan,
        showMealPlan: (card) => out('jarvis:meal-plan', card), // PC window only; the phone gets the text and Links
        fetchPage: (url) => cooking.fetchPage(url),
        model: chosenModel,
        clipboard,
        // After a daily brief: write what was pulled into Neo4j in the background (never blocks the reply).
        syncBrief: (payload) => {
          knowledge.syncBrief(payload).then((summary) => {
            const errors = Object.entries(summary?.errors || {});
            if (errors.length) {
              const detail = errors.map(([part, message]) => `${part}: ${message}`).join('; ').slice(0, 300);
              send('jarvis:notice', { text: `Knowledge graph sync after the brief: ${detail}` });
            }
          }, (err) => send('jarvis:notice', { text: `Knowledge graph sync after the brief failed: ${err.message}` }));
        },
        clockTimer,
        outlook,
        outlookWatch,
        notifyOutlook,
        // Saved documents (document-tools.js). getPath follows a Documents folder moved into OneDrive.
        documentsDir: path.join(app.getPath('documents'), 'Jarvis'),
        trashItem: (file) => shell.trashItem(file),
        conversationLog,
        dropbox,
        notifyDropbox: (text) => send('jarvis:notice', { text }),
        widget,
        perfWidget,
        focus,
        clockify,
        desktop,
        askModel: (prompt) => askOnce({ baseUrl: jarvis.BASE_URL, model: chosenModel, prompt, signal: controller.signal }),
        // A second card after an approved long task (Hermes's recipe draft); never used within a request.
        proposeAfterApproval: actions.propose,
        reviewLearnings: proposeReflection,
        recall,
      },
    });
    const last = messages.at(-1);
    if (last?.role === 'user') {
      try {
        conversationLog.append({ user: last.content, reply: replyText });
      } catch (err) {
        console.warn(`conversation log: ${err.message}`);
      }
    }
    if (collect) collect.reply = replyText;
    return { ok: true };
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, aborted: true };
    return { ok: false, error: err.message };
  } finally {
    if (activeChat === controller) activeChat = null;
  }
}

ipcMain.handle('jarvis:stop', () => activeChat?.abort());

ipcMain.handle('inbox:status', safe(() => inbox.status()));

ipcMain.handle('inbox:connect', safe(async () => ({ account: await inbox.connect() })));

ipcMain.handle(
  'inbox:brief',
  safe(async (_event, options) => {
    const model = typeof options?.model === 'string' ? options.model : '';
    return {
      briefing: await inbox.brief({
        model: model || jarvis.readDefaultModel(),
        baseUrl: jarvis.BASE_URL,
        demo: options?.demo === true,
      }),
    };
  }),
);

ipcMain.handle(
  'inbox:prefs',
  safe(async (_event, op) => {
    if (!op || typeof op !== 'object' || (op.kind !== 'sender' && op.kind !== 'email')) {
      throw new Error('Invalid preference');
    }
    return { undo: await inbox.setPreference(op) };
  }),
);

ipcMain.handle(
  'inbox:open-settings',
  safe(async () => {
    const error = await shell.openPath(inbox.ensureEnvFile());
    if (error) throw new Error(error);
    return {};
  }),
);

ipcMain.handle(
  'voice:synthesize',
  safe(async (_event, text) => {
    if (typeof text !== 'string' || !text.trim()) throw new Error('Nothing to say');
    const controller = new AbortController();
    activeSpeech.add(controller);
    try {
      return { audio: await voicebox.synthesize(text.slice(0, MAX_SPOKEN_CHARS), controller.signal) };
    } finally {
      activeSpeech.delete(controller);
    }
  }),
);

ipcMain.handle('voice:stop', () => {
  activeSpeech.forEach((c) => c.abort());
  activeSpeech.clear();
  return { ok: true };
});

ipcMain.handle(
  'voice:transcribe',
  safe(async (_event, wavBase64) => {
    if (typeof wavBase64 !== 'string' || !wavBase64 || wavBase64.length > MAX_AUDIO_BASE64_CHARS) {
      throw new Error('Invalid audio clip');
    }
    return { text: await voicebox.transcribe(wavBase64) };
  }),
);

/** Allowlisted prefixes, plus https links on the user's monday.com account (<slug>.monday.com). */
function isAllowedExternal(url) {
  if (typeof url !== 'string') return false;
  if (EXTERNAL_URL_ALLOWLIST.some((prefix) => url.startsWith(prefix))) return true;
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === 'https:' && hostname.endsWith('.monday.com');
  } catch {
    return false;
  }
}

ipcMain.handle('open-external', (_event, url) => {
  if (!isAllowedExternal(url)) return { ok: false, error: 'Blocked link' };
  shell.openExternal(url);
  return { ok: true };
});

// The dictation card's Copy button (the renderer's own clipboard API is blocked by the permission rules).
ipcMain.handle('clipboard:write', (_event, text) => {
  if (typeof text !== 'string' || text.length > 200_000) return { ok: false, error: 'Nothing to copy' };
  clipboard.writeText(text);
  return { ok: true };
});

// A link from a reply's Sources list: only URLs Jarvis actually showed as sources (sources.js).
ipcMain.handle('open-source', (_event, url) => {
  if (typeof url !== 'string' || url.length > 2048 || !sourceLinks.has(url)) return { ok: false, error: 'Blocked link' };
  shell.openExternal(url);
  return { ok: true };
});

/**
 * Microphone access for this app's own window only; every other permission is denied. The one
 * exception is screen/computer-sound capture (display-capture) while a meeting recording is starting
 * (meeting-notes.js), answered by the display-media handler for the same window.
 */
function allowMicrophoneOnly() {
  const isOurWindow = (contents) => Boolean(win && !win.isDestroyed() && contents === win.webContents);
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(meetingNotes.decidePermission({ permission, mediaTypes: details.mediaTypes, ours: isOurWindow(contents), starting: notes.isStarting() }));
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission) =>
    meetingNotes.decidePermission({ permission, ours: isOurWindow(contents), starting: notes.isStarting() }));
  // getDisplayMedia: the primary screen + system loopback audio; the renderer drops the video track at once.
  session.defaultSession.setDisplayMediaRequestHandler(meetingNotes.createDisplayMediaHandler({
    isStarting: () => notes.isStarting(),
    isOurFrame: (request) => Boolean(request.frame && win && !win.isDestroyed() && webContents.fromFrame(request.frame) === win.webContents),
    pickScreen: async () => {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const primary = String(screen.getPrimaryDisplay().id);
      return sources.find((s) => s.display_id === primary) || sources[0] || null;
    },
  }));
}

// One Jarvis at a time: starting him again just brings the running one forward.
// monday.com tasks (due today or newly assigned) mirrored into the task list with their board links.
const mondayTasks = require('./monday-tasks').createMondayTasks({
  monday, tasks: taskStore, pick: require('./daily-brief').pickBriefTasks,
  onError: (err) => console.warn(`monday tasks: ${err.message}`),
});
if (!app.requestSingleInstanceLock()) {
  quitting = true;
  app.quit();
} else {
  app.on('second-instance', () => tray?.show());
  app.whenReady().then(() => {
    injectEnv(secrets); // again: secure storage is only certain to be ready now
    allowMicrophoneOnly();
    createWindow();
    tray = createTray({ getWindow: () => win, quit: quitJarvis, perfOverlay: perfWidget, focus, stopNotes: () => notes.stop() });
    if (outlook.isConnected()) outlookWatch.start(); // background Outlook sync once signed in
    mondayTasks.start(); // does nothing without MONDAY_API_TOKEN
    telegram.start(); // outbound long polling; does nothing without a token or when settings.json turns it off
    telegramTimer = setInterval(() => telegram.start(), 60_000); // picks up a token or setting added later
    meetingPrep.start(); // only reads what the watcher holds, so it is harmless until Outlook is connected
    games.start();
    powerMonitor.on('resume', () => health.resume()); // services come back slowly after sleep: no notices for 3 minutes
    widget.restore(); // the desktop widget comes back if it was open last time
    perfWidget.restore();
  });
}
// Windows shutdown / sign-out, or Quit from the tray: really close.
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  health.stop();
  games.stop();
  perfWidget.destroy(); // stops the sampler and kills its nvidia-smi child
  meetingPrep.stop();
  mondayTasks.stop();
  money.stop();
  clearInterval(telegramTimer);
  telegram.stop();
  activeChat?.abort();
  activeSpeech.forEach((c) => c.abort());
  jarvis.stopServer();
  premiere.close(); // Jarvis's own copy of the Premiere MCP server; Claude's is not affected
});
