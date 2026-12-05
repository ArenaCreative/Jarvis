'use strict';

// The performance overlay (G2 of docs/plans/2026-12-01-gaming-mode.md): a small frameless,
// always-on-top, click-through window showing FPS, CPU, GPU and RAM. Separate from the
// "Jarvis Tracking" widget (widget.js). Shown or hidden ONLY by the user (title-bar button,
// tray item, voice); never by a game starting. The sampler (perf-stats.js) runs only while it is
// visible. Visibility is remembered in .jarvis/perf-widget.json.

const fs = require('node:fs');
const path = require('node:path');

const { statePath } = require('./paths');
const STATE_PATH = statePath('perf-widget.json');
const SIZE = { width: 220, height: 110 };
const MARGIN = 16;
const CORNERS = ['top-left', 'top-right', 'bottom-left', 'bottom-right'];

/** Top-left x/y of a window of `size` in a corner of `area` (a display's workArea; x may be negative). */
function cornerPosition(area, size, corner = 'top-left', margin = MARGIN) {
  const left = !String(corner).endsWith('right');
  const top = !String(corner).startsWith('bottom');
  return {
    x: left ? area.x + margin : area.x + area.width - size.width - margin,
    y: top ? area.y + margin : area.y + area.height - size.height - margin,
  };
}

/** The display the overlay goes on: the one under the mouse ("cursor") or the primary one. */
function pickArea(screen, display) {
  if (display === 'cursor') return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  return screen.getPrimaryDisplay().workArea;
}

/**
 * @param {{ BrowserWindow: typeof Electron.BrowserWindow, screen: Electron.Screen, stats: { start(): void, stop(): void },
 *   readSettings: () => { perfWidget: { corner: string, display: string } }, onChange?: (visible: boolean) => void, stateFile?: string }} deps
 */
function createPerfWidget({ BrowserWindow, screen, stats, readSettings, onChange = () => {}, stateFile = STATE_PATH }) {
  let win = null;

  const wasVisible = () => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).visible === true;
    } catch {
      return false;
    }
  };

  function remember(visible) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ visible }, null, 2), 'utf8');
  }

  function create() {
    const { corner, display } = readSettings().perfWidget;
    win = new BrowserWindow({
      ...SIZE,
      ...cornerPosition(pickArea(screen, display), SIZE, corner),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      title: 'Jarvis Performance',
      webPreferences: {
        preload: path.join(__dirname, 'perf-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setIgnoreMouseEvents(true); // clicks go to whatever is underneath
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.on('closed', () => { win = null; stats.stop(); });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'perf-widget.html'));
    return win;
  }

  function show() {
    if (!win) create();
    if (win.webContents.isLoading()) win.once('ready-to-show', () => win?.showInactive());
    else win.showInactive();
    stats.start();
    remember(true);
    onChange(true);
  }

  function hide() {
    stats.stop();
    if (win) win.hide();
    remember(false);
    onChange(false);
  }

  return {
    show,
    hide,
    set: (visible) => (visible ? show() : hide()),
    isVisible: () => Boolean(win && win.isVisible()),
    /** Shows it again on start if it was open when Jarvis last quit. */
    restore: () => { if (wasVisible()) show(); },
    send(channel, payload) {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    },
    /** Jarvis quitting: stops the sampler (kills nvidia-smi) and closes the window, keeping the remembered state. */
    destroy() {
      stats.stop();
      if (win && !win.isDestroyed()) win.destroy();
    },
  };
}

module.exports = { createPerfWidget, cornerPosition, pickArea, SIZE, CORNERS };
