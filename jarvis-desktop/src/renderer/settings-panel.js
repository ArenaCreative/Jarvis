// Settings window: a HUD-styled window inside the main window, opened by the cog at the top right.
// Profile (with voice), Models, Connections and Memory.

import { setAddress } from './address.js';
import { el, svg, row, makeStatus } from './settings-dom.js';
import { buildModels } from './settings-models.js';
import { buildMemory } from './settings-memory.js';
import { buildConnections } from './settings-connections.js';
import { DEFAULT_THEME, PRESETS, theme, setTheme, stateColors } from './theme.mjs';

const SECTIONS = [
  { id: 'profile', label: 'Profile', icon: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>' },
  { id: 'models', label: 'Models', icon: '<rect x="6" y="6" width="12" height="12" rx="1.5"/><path d="M9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>' },
  { id: 'connections', label: 'Connections', icon: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"/><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/>' },
  { id: 'memory', label: 'Memory', icon: '<ellipse cx="12" cy="6" rx="8" ry="3"/><path d="M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6"/><path d="M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6"/>' },
];

const ENGINE_LABELS = {
  luxtts: 'LuxTTS (cloned Jarvis voice)',
  qwen: 'Qwen',
  qwen_custom_voice: 'Qwen custom voice',
  chatterbox: 'Chatterbox',
  chatterbox_turbo: 'Chatterbox Turbo',
  tada: 'Tada',
  kokoro: 'Kokoro',
};
const WHISPER_LABELS = {
  tiny: 'tiny (fastest)', base: 'base', small: 'small (balanced)', medium: 'medium (more accurate)', large: 'large (slow)', turbo: 'turbo (accurate, uses more GPU)',
};

/**
 * @param {{ button: HTMLElement, speak?: (text: string) => void }} opts
 */
export function startSettings({ button, speak = () => {}, onRunSetup = () => {} }) {
  const scrim = el('div', { class: 'set-scrim', hidden: '' });
  const win = el('div', { class: 'set-window', role: 'dialog', 'aria-label': 'Settings', 'aria-modal': 'true' });
  const closeBtn = el('button', { class: 'set-x', type: 'button', 'aria-label': 'Close settings', text: '✕' });
  win.append(el('div', { class: 'set-label' }, el('span', { text: 'Settings' }), closeBtn));
  const body = el('div', { class: 'set-body' });
  const nav = el('nav', { class: 'set-nav' });
  const content = el('div', { class: 'set-content' });
  body.append(nav, content);
  win.append(body);
  scrim.append(win);
  document.body.append(scrim);

  const panes = {};
  const navButtons = {};
  for (const s of SECTIONS) {
    const b = el('button', { type: 'button', 'data-s': s.id }, svg(s.icon), s.label);
    b.addEventListener('click', () => show(s.id));
    nav.append(b);
    navButtons[s.id] = b;
    panes[s.id] = el('section', { class: 'set-pane' });
    content.append(panes[s.id]);
  }
  // After the tabs, so they stack from the top and this sits at the bottom.
  const runSetup = el('button', { class: 'set-nav-foot', type: 'button', text: 'Run setup again' });
  nav.append(el('span', { class: 'set-grow' }), runSetup);
  runSetup.addEventListener('click', () => { close(); onRunSetup(); });

  function show(id) {
    for (const s of SECTIONS) {
      navButtons[s.id].classList.toggle('on', s.id === id);
      panes[s.id].classList.toggle('on', s.id === id);
    }
    if (id === 'models') models.load();
    if (id === 'memory') memory.load();
    if (id === 'connections') connections.load();
  }

  // ---------- Profile ----------
  const f = {
    name: el('input', { type: 'text', placeholder: 'What Jarvis will call you.', maxlength: '60', autocomplete: 'off', spellcheck: 'false' }),
    nick: el('input', { type: 'text', placeholder: 'Like sir, or boss. Separate with commas.', maxlength: '200', autocomplete: 'off', spellcheck: 'false' }),
    place: el('input', { type: 'text', placeholder: 'City or Zip Code for weather and news.', maxlength: '80', autocomplete: 'off', spellcheck: 'false' }),
    rules: el('textarea', { class: 'set-textarea', placeholder: 'Rules for Jarvis, like "Short answers only and always use oxford commas."', maxlength: '1500' }),
    engine: el('select'),
    profile: el('select'),
    whisper: el('select'),
  };
  const { node: status, flash } = makeStatus();
  const saveBtn = el('button', { class: 'set-save', type: 'button', text: 'Save' });
  const previewBtn = el('button', { class: 'set-btn ghost', type: 'button', text: '▶ Preview' });

  panes.profile.append(
    el('h2', { text: 'Profile' }),
    el('p', { class: 'set-lede', text: 'How Jarvis addresses you. This stays on this computer.' }),
    row('Name', f.name),
    row('Nicknames', f.nick, 'Jarvis uses one now and then, in short spoken lines.'),
    row('Location', f.place),
    row('Rules', f.rules, 'Standing rules Jarvis always follows.'),
    el('h2', { class: 'set-h2', text: 'Voice' }),
    row('Voice', el('div', { class: 'set-inline' }, f.profile, previewBtn), 'Which voice VoiceBox uses. Automatic picks a voice named Jarvis, else the first one it has.'),
    row('Engine', f.engine, 'The speech engine in VoiceBox. Takes effect on the next thing Jarvis says.'),
    row('Listening', f.whisper, 'The speech-recognition size for the mic and wake word. Bigger is more accurate but uses more of the GPU.'),
    el('div', { class: 'set-savebar' }, status, saveBtn),
  );

  // ---------- Colours: applied as you drag, saved when you let go (no Save button) ----------
  const COLOR_ROWS = [
    ['primary', 'Main', 'Rings, panels and highlights.'],
    ['accent', 'Accent', 'The small accent arcs and markers.'],
    ['listening', 'Listening'],
    ['thinking', 'Thinking'],
    ['responding', 'Responding'],
    ['error', 'Error'],
  ];
  // A small copy of the HUD ring, drawn in the colours of the chosen state.
  const PREVIEW_STATES = ['idle', 'listening', 'thinking', 'responding', 'error'];
  const title = (word) => word[0].toUpperCase() + word.slice(1);
  const ringSvg = svg('<circle class="pv-ticks" cx="60" cy="60" r="54"/><circle class="pv-arc" cx="60" cy="60" r="44"/>'
    + '<circle class="pv-accent" cx="60" cy="60" r="35"/><circle class="pv-ring" cx="60" cy="60" r="22"/><circle class="pv-core" cx="60" cy="60" r="7"/>');
  ringSvg.setAttribute('viewBox', '0 0 120 120');
  ringSvg.setAttribute('class', 'set-pv-ring');
  const pvLabel = el('div', { class: 'set-pv-label', role: 'status' });
  let pvState = 'idle';
  const pvButtons = PREVIEW_STATES.map((state) => {
    const b = el('button', { class: 'set-btn ghost tiny', type: 'button', text: title(state) });
    b.addEventListener('click', () => preview(state));
    return b;
  });
  const pvBox = el('div', { class: 'set-pv' }, ringSvg, el('div', { class: 'set-pv-side' }, pvLabel, el('div', { class: 'set-pv-states' }, ...pvButtons)));
  function preview(state = pvState) {
    pvState = state;
    const { rgb, accent } = stateColors(theme, state);
    pvBox.style.setProperty('--pv', `rgb(${rgb})`); // set from script, which the CSP allows
    pvBox.style.setProperty('--pv-accent', `rgb(${accent})`);
    pvLabel.textContent = title(state);
    pvButtons.forEach((b, i) => b.setAttribute('aria-pressed', String(PREVIEW_STATES[i] === state)));
  }

  const colors = Object.fromEntries(COLOR_ROWS.map(([key, label]) => [key, el('input', { type: 'color', class: 'set-color', 'aria-label': `${label} colour` })]));
  const showTheme = (t) => {
    const next = setTheme(t);
    for (const [key, input] of Object.entries(colors)) input.value = next[key];
    preview();
    return next;
  };
  const saveTheme = async (t) => {
    const res = await window.jarvis.settings.save({ theme: showTheme(t) }).catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) flash(res?.error || 'Could not save the colours.', true);
  };
  const picked = () => Object.fromEntries(Object.entries(colors).map(([key, input]) => [key, input.value]));
  const previewFor = (key) => (PREVIEW_STATES.includes(key) ? key : 'idle');
  const colorRows = COLOR_ROWS.map(([key, label, hint]) => {
    const input = colors[key];
    input.addEventListener('input', () => { setTheme(picked()); preview(previewFor(key)); });
    input.addEventListener('change', () => saveTheme(picked()));
    const reset = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Reset', 'aria-label': `Reset the ${label} colour` });
    reset.addEventListener('click', () => { preview(previewFor(key)); saveTheme({ ...picked(), [key]: DEFAULT_THEME[key] }); });
    return row(label, el('div', { class: 'set-inline' }, input, reset), hint);
  });
  const swatches = PRESETS.map(({ name, ...preset }) => {
    const b = el('button', { class: 'set-swatch', type: 'button', title: name, 'aria-label': `${name} colours` });
    b.style.backgroundColor = preset.primary;
    b.addEventListener('click', () => saveTheme({ ...picked(), ...preset }));
    return b;
  });
  const resetBtn = el('button', { class: 'set-btn ghost', type: 'button', text: 'Reset all to default' });
  resetBtn.addEventListener('click', () => saveTheme(DEFAULT_THEME));
  showTheme(theme);
  // The saved colours, at app start (theme.mjs has already applied its cached copy).
  window.jarvis.settings.get().then((res) => res?.ok && showTheme(res.theme)).catch(() => {});
  panes.profile.append(el('div', {},
    el('h2', { class: 'set-h2', text: 'Colours' }),
    pvBox,
    row('Presets', el('div', { class: 'set-inline' }, ...swatches), 'Sets Main and Accent.'),
    ...colorRows,
    el('div', { class: 'set-savebar' }, resetBtn),
  ));

  function fillSelect(select, values, labels, current) {
    select.replaceChildren(...values.map((v) => el('option', { value: v, text: labels[v] || v })));
    select.value = values.includes(current) ? current : values[0];
  }

  async function load() {
    try {
      const res = await window.jarvis.settings.get();
      if (!res?.ok) throw new Error(res?.error || 'Could not load settings.');
      f.name.value = res.profile.name;
      f.nick.value = res.profile.nicknames.join(', ');
      f.place.value = res.location || '';
      f.rules.value = res.profile.rules;
      fillSelect(f.engine, res.voice.engines, ENGINE_LABELS, res.voice.engine);
      fillSelect(f.whisper, res.voice.whisperSizes, WHISPER_LABELS, res.voice.micWhisper);
      f.profile.replaceChildren(el('option', { value: '', text: 'Automatic' }));
      f.profile.value = '';
      window.jarvis.voice.profiles().then((v) => {
        if (!v?.ok) return;
        const names = v.profiles.map((p) => p.name);
        if (res.voice.profile && !names.includes(res.voice.profile)) names.push(res.voice.profile);
        f.profile.replaceChildren(el('option', { value: '', text: 'Automatic' }), ...names.map((n) => el('option', { value: n, text: n })));
        f.profile.value = res.voice.profile || '';
      }).catch(() => {});
      setAddress(res.profile);
      showTheme(res.theme);
    } catch (err) {
      flash(err.message, true);
    }
  }

  async function save() {
    saveBtn.disabled = true;
    try {
      const res = await window.jarvis.settings.save({
        profile: { name: f.name.value, nicknames: f.nick.value, rules: f.rules.value },
        location: f.place.value,
        voice: { engine: f.engine.value, micWhisper: f.whisper.value, profile: f.profile.value },
      });
      if (!res?.ok) throw new Error(res?.error || 'Could not save.');
      f.nick.value = res.profile.nicknames.join(', ');
      setAddress(res.profile);
      flash('Saved');
    } catch (err) {
      flash(err.message, true);
    } finally {
      saveBtn.disabled = false;
    }
  }
  saveBtn.addEventListener('click', save);
  previewBtn.addEventListener('click', async () => {
    // Preview with the engine as chosen, even before Save.
    await window.jarvis.settings.save({ voice: { engine: f.engine.value, profile: f.profile.value } }).catch(() => {});
    speak('This is how I sound.');
  });

  // ---------- the other sections ----------
  const models = buildModels(panes.models);
  const connections = buildConnections(panes.connections);
  const memory = buildMemory(panes.memory);

  // ---------- open and close ----------
  let lastFocus = null;
  function open() {
    lastFocus = document.activeElement;
    scrim.hidden = false;
    button.classList.add('on');
    button.setAttribute('aria-expanded', 'true');
    show('profile');
    load();
    f.name.focus();
  }
  function close() {
    if (scrim.hidden) return;
    scrim.hidden = true;
    button.classList.remove('on');
    button.setAttribute('aria-expanded', 'false');
    lastFocus?.focus?.();
  }
  /** Opens straight to a section (and, in Connections, expands one service). */
  function openSection(id, connectionId) {
    if (scrim.hidden) open();
    show(id);
    if (id === 'connections' && connectionId) connections.expand(connectionId);
  }
  button.addEventListener('click', () => (scrim.hidden ? open() : close()));
  closeBtn.addEventListener('click', close);
  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) close(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !scrim.hidden) { e.preventDefault(); e.stopPropagation(); close(); }
  }, true);

  show('profile');
  return { open, close, openSection, isOpen: () => !scrim.hidden };
}
