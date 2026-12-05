// Settings > Models: the local model app (Ollama), the primary model, backups, the vision model and downloads.

import { el, row, gb, makeStatus } from './settings-dom.js';

/** Moves item i of list by delta, returning a new list. */
export function move(list, i, delta) {
  const j = i + delta;
  if (j < 0 || j >= list.length) return list;
  const next = [...list];
  [next[i], next[j]] = [next[j], next[i]];
  return next;
}

const sizeLabel = (tokens) => `${Math.round(tokens / 1024)}k`;
// The system prompt and tool list alone take about 13k tokens (agent.js).
const TIGHT_CONTEXT = 32768;

/** The Context size slider: one position per allowed stop, the recommended one marked. */
function contextSlider() {
  const slider = el('input', { type: 'range', class: 'set-range', min: '0', step: '1', 'aria-label': 'Context size' });
  const marks = el('div', { class: 'set-stops', 'aria-hidden': 'true' });
  const current = el('div', { class: 'set-ctx-now' });
  const warn = el('div', { class: 'set-hint warn', role: 'status' });
  const applyBtn = el('button', { class: 'set-btn ghost', type: 'button', text: 'Apply now' });
  const note = el('span', { class: 'set-hint', role: 'status' });
  const node = el('div', {}, current, slider, marks, warn, el('div', { class: 'set-inline gap-top' }, applyBtn, note));
  let ctx = { stops: [], recommended: 0, env: 0 };

  const value = () => ctx.stops[Number(slider.value)];
  function draw() {
    const v = ctx.env || value();
    const text = `${sizeLabel(v)} (${v.toLocaleString('en-US')} tokens)`;
    current.textContent = `${text}${v === ctx.recommended ? ', recommended' : ''}`;
    slider.setAttribute('aria-valuetext', text);
    warn.textContent = v > ctx.recommended
      ? `Above the ${sizeLabel(ctx.recommended)} recommended for this computer: big models may slow down or crash.`
      : v < TIGHT_CONTEXT ? 'Small: Jarvis\'s tools alone take about 13k tokens, so replies may be cut short.' : '';
  }
  function load(next) {
    ctx = next;
    slider.setAttribute('max', String(ctx.stops.length - 1));
    slider.value = String(ctx.stops.indexOf(ctx.value));
    marks.replaceChildren(...ctx.stops.map((stop) => {
      const rec = stop === ctx.recommended;
      return el('span', { class: rec ? 'rec' : '' }, el('b', { text: sizeLabel(stop) }), rec ? el('em', { text: 'Recommended' }) : null);
    }));
    slider.disabled = applyBtn.disabled = Boolean(ctx.env);
    note.textContent = ctx.env ? 'Set by the JARVIS_NUM_CTX environment variable, which overrides this slider.'
      : 'Applies after Jarvis restarts the model server.';
    draw();
  }
  slider.addEventListener('input', draw);
  /** What to save: nothing before load() or while the environment variable decides. */
  const patch = () => (ctx.stops.length && !ctx.env ? { contextTokens: value() } : {});
  return { node, load, patch, applyBtn, note };
}

export function buildModels(pane) {
  const context = contextSlider();
  const state = { installed: [], backups: [], ollamaUp: false, pulling: '' };
  const { node: status, flash } = makeStatus();

  const dot = el('span', { class: 'set-dot' });
  const dotText = el('span', { class: 'set-dot-text' });
  const refresh = el('button', { class: 'set-btn ghost', type: 'button', text: 'Re-check' });
  const source = el('select', {}, el('option', { text: 'Ollama' }));
  const primary = el('select');
  const backupList = el('div', { class: 'set-models' });
  const backupAdd = el('select');
  const addBtn = el('button', { class: 'set-btn ghost', type: 'button', text: '+ Add backup' });
  const vision = el('select');
  const embedName = el('span', { class: 'set-dot-text' });
  const embedBtn = el('button', { class: 'set-btn ghost', type: 'button', text: 'Download' });
  const pullName = el('input', { type: 'text', placeholder: 'Model name, like qwen3.5:latest', maxlength: '100', autocomplete: 'off', spellcheck: 'false' });
  const pullBtn = el('button', { class: 'set-btn ghost', type: 'button', text: 'Download' });
  const barFill = el('i');
  const bar = el('div', { class: 'set-progress', hidden: '' }, barFill);
  const barText = el('div', { class: 'set-hint' });
  const hw = el('div', { class: 'set-callout' });
  const saveBtn = el('button', { class: 'set-save', type: 'button', text: 'Save' });
  let embed = '';

  pane.append(
    el('h2', { text: 'Models' }),
    el('p', { class: 'set-lede', text: 'Jarvis thinks on your own computer, through a local model app.' }),
    row('Source', el('div', { class: 'set-inline' }, source, el('span', { class: 'set-state' }, dot, dotText), refresh), 'Select your local model app, like Ollama.'),
    row('Primary', primary, 'The model Jarvis uses for chat.'),
    row('Backups', el('div', {}, backupList, el('div', { class: 'set-inline gap-top' }, backupAdd, addBtn)), 'Tried in this order if the primary is not installed.'),
    row('Vision', vision, 'Reads images, screenshots and PDFs. Automatic uses the chat model when it can see.'),
    row('Context size', context.node, 'How much of the conversation, tools and memory Jarvis can hold at once. Bigger uses more graphics memory and can slow down or crash big models.'),
    row('Memory', el('div', { class: 'set-inline' }, embedName, embedBtn), 'The small model that lets Jarvis recall earlier chats.'),
    row('Get more', el('div', { class: 'set-inline' }, pullName, pullBtn), 'Any model from the Ollama library. Large ones take a while.'),
    el('div', { class: 'set-row' }, el('span'), el('div', { class: 'set-field' }, bar, barText)),
    hw,
    el('div', { class: 'set-savebar' }, status, saveBtn),
  );

  const option = (value, text) => el('option', { value, text });
  const label = (m) => `${m.name} (${gb(m.bytes)})`;
  const names = () => state.installed.map((m) => m.name);

  function fill(select, items, current, { auto = '' } = {}) {
    const opts = [];
    if (auto) opts.push(option('', auto));
    for (const m of items) opts.push(option(m.name, label(m)));
    if (current && !items.some((m) => m.name === current)) opts.push(option(current, `${current} (not installed)`));
    select.replaceChildren(...opts);
    select.value = current ?? '';
  }

  function drawBackups() {
    backupList.replaceChildren(...state.backups.map((name, i) => {
      const item = el('div', { class: 'set-model' });
      const rank = el('span', { class: 'set-rank', text: `${i + 1}${['st', 'nd', 'rd'][i] || 'th'} backup` });
      const up = el('button', { class: 'set-icon', type: 'button', 'aria-label': `Move ${name} up`, text: '▲' });
      const down = el('button', { class: 'set-icon', type: 'button', 'aria-label': `Move ${name} down`, text: '▼' });
      const del = el('button', { class: 'set-icon del', type: 'button', 'aria-label': `Remove ${name}`, text: '×' });
      const note = names().includes(name) ? '' : ' (not installed)';
      up.addEventListener('click', () => { state.backups = move(state.backups, i, -1); drawBackups(); });
      down.addEventListener('click', () => { state.backups = move(state.backups, i, 1); drawBackups(); });
      del.addEventListener('click', () => { state.backups = state.backups.filter((_, k) => k !== i); drawBackups(); });
      item.append(rank, el('span', { class: 'set-model-name', text: name + note }), up, down, del);
      return item;
    }));
    const free = state.installed.filter((m) => !state.backups.includes(m.name) && m.name !== primary.value);
    backupAdd.replaceChildren(...free.map((m) => option(m.name, label(m))));
    addBtn.disabled = backupAdd.disabled = !free.length;
  }

  function drawEmbed() {
    const have = names().some((n) => n === embed || n === `${embed}:latest`);
    embedName.textContent = `${embed}${have ? '' : ' (not installed)'}`;
    embedBtn.hidden = have;
    embedBtn.disabled = !state.ollamaUp || Boolean(state.pulling);
  }

  function drawPulling() {
    const busy = Boolean(state.pulling);
    pullBtn.disabled = busy || !state.ollamaUp;
    embedBtn.disabled = busy || !state.ollamaUp;
  }

  async function load() {
    const res = await window.jarvis.models.get().catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not read the models.', true); return; }
    state.installed = res.installed;
    state.ollamaUp = res.ollama.up;
    state.pulling = res.pulling;
    state.backups = res.backups;
    embed = res.embed;
    dot.className = `set-dot ${res.ollama.up ? 'ok' : 'bad'}`;
    dotText.textContent = res.ollama.up ? `Running at ${res.ollama.url.replace(/^https?:\/\//, '')}` : 'Not running. Start Ollama, then Re-check.';
    fill(primary, state.installed, res.primary);
    fill(vision, state.installed, res.vision, { auto: 'Automatic' });
    drawBackups();
    drawEmbed();
    drawPulling();
    context.load(res.context);
    const h = res.hardware;
    const what = h.kind === 'apple' ? `Apple Silicon, ${h.ramGb} GB shared memory` : h.kind === 'gpu' ? `GPU with ${h.memoryGb} GB of memory` : `No GPU found, ${h.ramGb} GB of RAM`;
    hw.textContent = `This computer: ${what}. Models up to about ${h.maxBillion}B run comfortably${h.kind === 'cpu' ? ', slowly' : ''}. Bigger ones will be slow.`;
  }

  async function save() {
    saveBtn.disabled = true;
    try {
      const res = await window.jarvis.models.save({ primary: primary.value, backups: state.backups, vision: vision.value, ...context.patch() });
      if (!res?.ok) throw new Error(res?.error || 'Could not save.');
      flash('Saved. The model picker at the top updates after a restart.');
    } catch (err) { flash(err.message, true); } finally { saveBtn.disabled = false; }
  }

  async function applyContext() {
    context.applyBtn.disabled = true;
    context.note.textContent = 'Restarting the model server…';
    try {
      const saved = await window.jarvis.models.save(context.patch());
      if (!saved?.ok) throw new Error(saved?.error || 'Could not save.');
      const res = await window.jarvis.models.restart();
      if (!res?.ok) throw new Error(res?.error || 'Could not restart the model server.');
      context.note.textContent = 'Applied. The model server restarted.';
    } catch (err) { context.note.textContent = err.message; } finally { context.applyBtn.disabled = false; }
  }

  async function startPull(name) {
    const res = await window.jarvis.models.pull(name).catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not start the download.', true); return; }
    state.pulling = name;
    drawPulling();
    bar.hidden = false;
    barFill.style.width = '2%';
    barText.textContent = `Starting ${name}…`;
  }

  window.jarvis.models.onPull((p) => {
    if (p.error) { state.pulling = ''; bar.hidden = true; barText.textContent = ''; flash(`Download failed: ${p.error}`, true); drawPulling(); return; }
    if (p.done) { state.pulling = ''; bar.hidden = true; barText.textContent = ''; flash(`${p.name} is ready.`); load(); return; }
    const pct = p.total ? Math.round((p.completed / p.total) * 100) : 0;
    barFill.style.width = `${Math.max(2, pct)}%`;
    barText.textContent = `${p.name}: ${p.status}${p.total ? ` ${pct}% of ${gb(p.total)}` : ''}`;
    bar.hidden = false;
  });

  addBtn.addEventListener('click', () => { if (backupAdd.value) { state.backups = [...state.backups, backupAdd.value]; drawBackups(); } });
  primary.addEventListener('change', drawBackups);
  refresh.addEventListener('click', load);
  saveBtn.addEventListener('click', save);
  context.applyBtn.addEventListener('click', applyContext);
  pullBtn.addEventListener('click', () => { const n = pullName.value.trim(); if (n) startPull(n); });
  embedBtn.addEventListener('click', () => startPull(embed));

  return { load };
}
