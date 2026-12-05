'use strict';

// Bridge for the performance overlay (perf-widget.html): it can only listen for stats.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvisPerf', {
  onStats: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('jarvis:perf', listener);
    return () => ipcRenderer.removeListener('jarvis:perf', listener);
  },
});
