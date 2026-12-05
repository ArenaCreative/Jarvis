// The user's HUD colours. main/settings.js is the saved copy; localStorage is a cache so they
// apply before the first paint. Only CSS variables are set, which the CSP allows.

const BASE = { primary: '#22c4ce', accent: '#ff6b2c' };
// Same values as THEME_DEFAULTS in main/settings.js (a test compares them).
export const DEFAULT_THEME = Object.freeze({ ...BASE, listening: '#2ed680', thinking: '#ffb020', responding: '#ffb020', error: '#ff4d5e' });
// Presets change the two base colours only; the state colours stay as picked.
export const PRESETS = [
  { name: 'Cyan', ...BASE },
  { name: 'Amber', primary: '#e8a21c', accent: '#22c4ce' },
  { name: 'Green', primary: '#35c46a', accent: '#ff6b2c' },
  { name: 'Violet', primary: '#9d7bff', accent: '#ff6b2c' },
  { name: 'Red', primary: '#e8485a', accent: '#ffb020' },
  { name: 'Ice', primary: '#8fc7ee', accent: '#ff6b2c' },
];
const KEY = 'jarvis-theme';
const BRIGHT_MIX = 0.45; // same as the rings: the bright tone is the colour mixed toward white

const hex = (v, fallback) => (/^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fallback);
export const rgbOf = (color) => [1, 3, 5].map((i) => parseInt(color.slice(i, i + 2), 16));
export const normalizeTheme = (t) => Object.fromEntries(Object.entries(DEFAULT_THEME).map(([key, fallback]) => [key, hex(t?.[key], fallback)]));

/** Ring and accent RGB for a HUD state; used by the HUD (hud.js) and the Settings preview. */
export function stateColors(t, state) {
  const primary = rgbOf(t.primary);
  const accent = rgbOf(t.accent);
  if (state === 'listening') return { rgb: rgbOf(t.listening), accent };
  // The accent arcs turn the main colour while he works, so they stay visible on an amber ring.
  if (state === 'thinking' || state === 'responding') return { rgb: rgbOf(t[state]), accent: primary };
  if (state === 'error') return { rgb: rgbOf(t.error), accent: rgbOf(t.error) };
  return { rgb: primary, accent }; // booting, idle, speaking
}

/** CSS variables to override; null means "use the stylesheet's own value". */
export function themeVars(t) {
  const { primary, accent } = normalizeTheme(t);
  const stock = primary === DEFAULT_THEME.primary;
  const rgb = rgbOf(primary);
  return {
    '--hud-rgb': stock ? null : rgb.join(', '),
    '--bright-rgb': stock ? null : rgb.map((v) => Math.round(v + (255 - v) * BRIGHT_MIX)).join(', '),
    '--accent': accent === DEFAULT_THEME.accent ? null : accent,
  };
}

/** The theme in use; hud.js reads it every frame. */
export let theme = { ...DEFAULT_THEME };

export function setTheme(next) {
  theme = normalizeTheme(next);
  const root = globalThis.document?.documentElement.style;
  if (root) {
    for (const [name, value] of Object.entries(themeVars(theme))) {
      if (value === null) root.removeProperty(name);
      else root.setProperty(name, value);
    }
  }
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(theme)); } catch { /* cache only */ }
  return theme;
}

try {
  const cached = globalThis.localStorage?.getItem(KEY);
  if (cached) setTheme(JSON.parse(cached));
} catch { /* a bad cache means the default colours until settings load */ }
