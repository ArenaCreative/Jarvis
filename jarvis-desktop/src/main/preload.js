'use strict';

// The only bridge between the sandboxed UI and the main process.
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('jarvis', {
  platform: process.platform,
  boot: () => ipcRenderer.invoke('jarvis:boot'),
  chat: (messages, model) => ipcRenderer.invoke('jarvis:chat', messages, model),
  listModels: () => ipcRenderer.invoke('jarvis:models'),
  unloadModel: (name) => ipcRenderer.invoke('model:unload', name),
  inbox: {
    status: () => ipcRenderer.invoke('inbox:status'),
    connect: () => ipcRenderer.invoke('inbox:connect'),
    brief: (options) => ipcRenderer.invoke('inbox:brief', options),
    openSettings: () => ipcRenderer.invoke('inbox:open-settings'),
    setPreference: (op) => ipcRenderer.invoke('inbox:prefs', op),
  },
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    save: (data) => ipcRenderer.invoke('settings:save', data),
  },
  setup: {
    state: () => ipcRenderer.invoke('setup:state'),
    check: () => ipcRenderer.invoke('setup:check'),
    complete: () => ipcRenderer.invoke('setup:complete'),
  },
  connections: {
    list: () => ipcRenderer.invoke('connections:list'),
    save: (id, values) => ipcRenderer.invoke('connections:save', id, values),
    connect: (id) => ipcRenderer.invoke('connections:connect', id),
    disconnect: (id) => ipcRenderer.invoke('connections:disconnect', id),
    forget: (id) => ipcRenderer.invoke('connections:forget', id),
    test: (id) => ipcRenderer.invoke('connections:test', id),
  },
  models: {
    get: () => ipcRenderer.invoke('models:get'),
    save: (data) => ipcRenderer.invoke('models:save', data),
    pull: (name) => ipcRenderer.invoke('models:pull', name),
    restart: () => ipcRenderer.invoke('models:restart'),
    onPull: (cb) => subscribe('settings:pull', cb),
  },
  memory: {
    get: () => ipcRenderer.invoke('memory:get'),
    add: (kind, text) => ipcRenderer.invoke('memory:add', kind, text),
    edit: (kind, id, text) => ipcRenderer.invoke('memory:edit', kind, id, text),
    remove: (kind, id) => ipcRenderer.invoke('memory:remove', kind, id),
    personality: (text) => ipcRenderer.invoke('memory:personality', text),
    export: () => ipcRenderer.invoke('memory:export'),
    import: () => ipcRenderer.invoke('memory:import'),
    clear: () => ipcRenderer.invoke('memory:clear'),
  },
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openSource: (url) => ipcRenderer.invoke('open-source', url),
  openSaved: (file) => ipcRenderer.invoke('open-saved', file),
  onDraft: (cb) => subscribe('jarvis:draft', cb),
  onMealPlan: (cb) => subscribe('jarvis:meal-plan', cb),
  openDraft: (id) => ipcRenderer.invoke('draft:open', id),
  copyText: (text) => ipcRenderer.invoke('clipboard:write', text),
  weather: () => ipcRenderer.invoke('weather:now'),
  spell: { act: (action, value) => ipcRenderer.invoke('spell:act', action, value) },
  onSpell: (cb) => subscribe('jarvis:spell', cb),
  clockify: {
    summary: (force) => ipcRenderer.invoke('clockify:summary', force === true),
  },
  voice: {
    synthesize: (text) => ipcRenderer.invoke('voice:synthesize', text),
    stop: () => ipcRenderer.invoke('voice:stop'),
    transcribe: (wavBase64) => ipcRenderer.invoke('voice:transcribe', wavBase64),
    profiles: () => ipcRenderer.invoke('voice:profiles'),
  },
  stop: () => ipcRenderer.invoke('jarvis:stop'),
  onStatus: (cb) => subscribe('jarvis:status', cb),
  onStartup: (cb) => subscribe('jarvis:startup', cb),
  startupState: () => ipcRenderer.invoke('startup:get'),
  onToken: (cb) => subscribe('jarvis:token', cb),
  onTool: (cb) => subscribe('jarvis:tool', cb),
  onConfirm: (cb) => subscribe('jarvis:confirm', cb),
  onConfirmDone: (cb) => subscribe('jarvis:confirm-done', cb),
  onPhoneTurn: (cb) => subscribe('jarvis:phone-turn', cb),
  onHermes: (cb) => subscribe('jarvis:hermes', cb),
  onTimer: (cb) => subscribe('jarvis:timer', cb),
  onSources: (cb) => subscribe('jarvis:sources', cb),
  tasks: {
    visible: () => ipcRenderer.invoke('tasks:visible'),
    add: (title) => ipcRenderer.invoke('tasks:add', title),
    update: (id, action) => ipcRenderer.invoke('tasks:update', id, action),
  },
  timer: {
    state: () => ipcRenderer.invoke('timer:state'),
    control: (action) => ipcRenderer.invoke('timer:control', action),
  },
  onTasks: (cb) => subscribe('jarvis:tasks', cb),
  onClockTimer: (cb) => subscribe('jarvis:clock-timer', cb),
  onAlert: (cb) => subscribe('jarvis:alert', cb),
  onMeetingPrep: (cb) => subscribe('jarvis:meeting-prep', cb),
  onMondayPulse: (cb) => subscribe('jarvis:monday-pulse', cb),
  widget: {
    set: (visible) => ipcRenderer.invoke('widget:set', visible),
    state: () => ipcRenderer.invoke('widget:state'),
  },
  onWidget: (cb) => subscribe('jarvis:widget', cb),
  perfWidget: {
    set: (visible) => ipcRenderer.invoke('perf-widget:set', visible),
    state: () => ipcRenderer.invoke('perf-widget:state'),
  },
  focus: {
    set: (on) => ipcRenderer.invoke('focus:set', on),
    state: () => ipcRenderer.invoke('focus:state'),
  },
  onFocus: (cb) => subscribe('jarvis:focus', cb),
  onWindowVisible: (cb) => subscribe('jarvis:window-visible', cb),
  onPerfWidget: (cb) => subscribe('jarvis:perf-widget', cb),
  onNotice: (cb) => subscribe('jarvis:notice', cb),
  startService: (key) => ipcRenderer.invoke('health:start-app', key), // the button on a VoiceBox / Neo4j notice
  // Meeting notes: the recorders (renderer/notes.js) send audio chunks; the title-bar button starts and stops.
  notes: {
    request: () => ipcRenderer.invoke('notes:request'),
    stop: () => ipcRenderer.invoke('notes:stop'),
    state: () => ipcRenderer.invoke('notes:state'),
    chunk: (id, track, bytes) => ipcRenderer.invoke('notes:chunk', id, track, bytes),
    failed: (id, message) => ipcRenderer.invoke('notes:failed', id, message),
    warn: (id) => ipcRenderer.invoke('notes:warn', id), // the meeting audio is silent
  },
  onNotesState: (cb) => subscribe('jarvis:notes-state', cb),
  onMeetingMode: (cb) => subscribe('jarvis:meeting-mode', cb), // { on }: Jarvis stops listening and speaking
  onReflection: (cb) => subscribe('jarvis:reflection', cb),
  reminders: {
    visible: () => ipcRenderer.invoke('reminders:visible'),
    update: (id, action, minutes) => ipcRenderer.invoke('reminders:update', id, action, minutes),
  },
  onReminders: (cb) => subscribe('jarvis:reminders', cb),
  attachments: {
    add: (file) => ipcRenderer.invoke('attachments:add', file),
  },
  onDailyUpdate: (cb) => subscribe('jarvis:daily-update', cb),
  onReminderDue: (cb) => subscribe('jarvis:reminder-due', cb),
  // Reminder suggestions for commitments the code caught (main/commitments.js, suggestions.js).
  onSuggestion: (cb) => subscribe('jarvis:suggestion', cb),
  suggestion: (id, action) => ipcRenderer.invoke('suggestion:act', id, action),
  scanCommitments: (text) => ipcRenderer.invoke('commitments:scan', text),
  reviewReflection: () => ipcRenderer.invoke('reflection:review'),
  dismissReflection: () => ipcRenderer.invoke('reflection:dismiss'),
  onOutlookStatus: (cb) => subscribe('jarvis:outlook-status', cb),
  actions: {
    confirm: (id, picked) => ipcRenderer.invoke('action:confirm', id, picked),
    cancel: (id) => ipcRenderer.invoke('action:cancel', id),
    undo: (id) => ipcRenderer.invoke('action:undo', id),
  },
  onLog: (cb) => subscribe('jarvis:log', cb),
});
