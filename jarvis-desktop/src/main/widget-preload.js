'use strict';

// Bridge for the desktop widget (widget.html): only tasks, the timer and reminders, nothing else.
const { contextBridge, ipcRenderer } = require('electron');

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('jarvisWidget', {
  tasks: {
    visible: () => ipcRenderer.invoke('tasks:visible'),
    update: (id, action) => ipcRenderer.invoke('tasks:update', id, action),
  },
  timer: {
    state: () => ipcRenderer.invoke('timer:state'),
    control: (action) => ipcRenderer.invoke('timer:control', action),
  },
  reminders: {
    visible: () => ipcRenderer.invoke('reminders:visible'),
    update: (id, action) => ipcRenderer.invoke('reminders:update', id, action),
  },
  onReminders: (cb) => subscribe('jarvis:reminders', cb),
  onNotes: (cb) => subscribe('jarvis:notes-state', cb), // the recording indicator
  notesState: () => ipcRenderer.invoke('notes:state'),
  notesStop: () => ipcRenderer.invoke('notes:stop'), // the Stop button next to ● REC
  onTasks: (cb) => subscribe('jarvis:tasks', cb),
  onClockTimer: (cb) => subscribe('jarvis:clock-timer', cb),
});
