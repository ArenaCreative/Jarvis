'use strict';

// System-tray icon. Closing the window only hides Jarvis; he keeps listening
// in the background. Click the icon to show or hide the window; right-click
// for Show / Quit.

const path = require('node:path');
const { Menu, Tray, nativeImage } = require('electron');

const ICON_PATH = path.join(__dirname, 'assets', 'tray.png'); // tray@2x.png is picked up for high-DPI screens
const TOOLTIP = 'J.A.R.V.I.S. (listening in the background)';

/**
 * @param {{ getWindow: () => Electron.BrowserWindow | null, quit: () => void }} deps
 * @returns {{ show(): void, notifyHidden(): void, destroy(): void }}
 */
function createTray({ getWindow, quit, perfOverlay, stopNotes, focus }) {
  const tray = new Tray(nativeImage.createFromPath(ICON_PATH));
  let toldAboutTray = false;

  function show() {
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function toggle() {
    const win = getWindow();
    if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) win.hide();
    else show();
  }

  tray.setToolTip(TOOLTIP);
  const buildMenu = () => Menu.buildFromTemplate([
    { label: 'Show Jarvis', click: show },
    ...(focus
      ? [{ label: 'Focus mode (free the GPU)', type: 'checkbox', checked: focus.isOn(), click: (item) => { focus.set(item.checked).catch(() => {}); } }]
      : []),
    ...(perfOverlay
      ? [{ label: 'Performance overlay', type: 'checkbox', checked: perfOverlay.isVisible(), click: (item) => perfOverlay.set(item.checked) }]
      : []),
    // Meeting mode has no voice control, so the tray is one of the ways out (a no-op when nothing records).
    ...(stopNotes ? [{ label: 'Stop meeting notes', click: () => { Promise.resolve(stopNotes()).catch(() => {}); } }] : []),
    { type: 'separator' },
    { label: 'Quit Jarvis', click: quit },
  ]);
  tray.setContextMenu(buildMenu());
  tray.on('click', toggle);

  return {
    show,
    /** The first time the window is closed to the tray, say where Jarvis went. */
    notifyHidden() {
      if (toldAboutTray) return;
      toldAboutTray = true;
      tray.displayBalloon({
        title: 'Jarvis is still running',
        content: 'He keeps listening in the background. Click the tray icon to open him, or right-click to quit.',
        iconType: 'info',
      });
    },
    /** Rebuilds the menu so the Performance overlay checkbox shows the current state. */
    refreshMenu: () => tray.setContextMenu(buildMenu()),
    destroy: () => tray.destroy(),
  };
}

module.exports = { createTray };
