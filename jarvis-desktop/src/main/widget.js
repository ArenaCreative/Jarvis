'use strict';

// The "Jarvis Tracking" desktop widget: a small frameless window, separate from the main one,
// always on top of everything. It shows the clock timer and the tasks (tracked + open) and is
// see-through until the mouse is over it (CSS in widget.html). Shown/hidden from the title bar's
// Widget toggle or by voice (overlay_toggle); visibility and position are remembered in
// jarvis-desktop/.jarvis/widget.json. Its preload exposes only tasks and the timer.

const fs = require('node:fs');
const path = require('node:path');

const { statePath } = require('./paths');
const STATE_PATH = statePath('widget.json');
const SIZE = { width: 440, height: 130 }; // timer + tasks, and one line for the next reminder
const MARGIN = 16;

/**
 * @param {{ BrowserWindow: typeof Electron.BrowserWindow, screen: Electron.Screen, onChange?: (visible: boolean) => void,
 *   stateFile?: string }} deps
 */
function createWidget({ BrowserWindow, screen, onChange = () => {}, stateFile = STATE_PATH }) {
  let win = null;

  function readState() {
    try {
      const s = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      return { visible: s.visible === true, x: Number.isInteger(s.x) ? s.x : null, y: Number.isInteger(s.y) ? s.y : null };
    } catch {
      return { visible: false, x: null, y: null };
    }
  }

  function writeState(patch) {
    const next = { ...readState(), ...patch };
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify(next, null, 2), 'utf8');
    return next;
  }

  /** Saved position if it is still on a screen, else the bottom-right corner of the main screen. */
  function position() {
    const { x, y } = readState();
    if (x !== null && y !== null) {
      const visible = screen.getAllDisplays().some(({ workArea: a }) => x >= a.x && y >= a.y
        && x + SIZE.width <= a.x + a.width && y + SIZE.height <= a.y + a.height);
      if (visible) return { x, y };
    }
    const area = screen.getPrimaryDisplay().workArea;
    return { x: area.x + area.width - SIZE.width - MARGIN, y: area.y + area.height - SIZE.height - MARGIN };
  }

  function create() {
    win = new BrowserWindow({
      ...SIZE,
      ...position(),
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      title: 'Jarvis Tracking',
      webPreferences: {
        preload: path.join(__dirname, 'widget-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.setAlwaysOnTop(true, 'screen-saver'); // above ordinary always-on-top windows too
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event) => event.preventDefault());
    win.on('moved', () => {
      const [x, y] = win.getPosition();
      writeState({ x, y });
    });
    win.on('closed', () => { win = null; });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'widget.html'));
    return win;
  }

  function show() {
    if (!win) create();
    // Never takes focus from what the user is doing (a game, a document).
    if (win.webContents.isLoading()) win.once('ready-to-show', () => win?.showInactive());
    else win.showInactive();
    writeState({ visible: true });
    onChange(true);
  }

  function hide() {
    if (win) win.hide();
    writeState({ visible: false });
    onChange(false);
  }

  return {
    show,
    hide,
    set: (visible) => (visible ? show() : hide()),
    isVisible: () => Boolean(win && win.isVisible()),
    /** Shows it again on start if it was open when Jarvis last quit. */
    restore: () => { if (readState().visible) show(); },
    send(channel, payload) {
      if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
    },
    destroy: () => { if (win && !win.isDestroyed()) win.destroy(); },
  };
}

module.exports = { createWidget, SIZE };
