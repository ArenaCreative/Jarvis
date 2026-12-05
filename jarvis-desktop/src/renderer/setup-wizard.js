// First-run setup: a short guided tour for a new person on a new computer. It appears once, on a fresh
// install, and can be run again from Settings. Nothing here is personal: every field starts empty.

import { el, row, gb, makeStatus } from './settings-dom.js';

const STEPS = ['Welcome', 'This computer', 'About you', 'Models', 'Connections', 'Done'];
const CHAT_MODEL = 'qwen3.5:latest';
const VISION_MODEL = 'gemma4:12b';

/** The three models worth having, in order, with what each is for. */
export function recommended(embed, hardware) {
  const small = hardware && hardware.maxBillion < 7;
  return [
    { name: CHAT_MODEL, why: 'Chat', note: small ? 'Larger than this computer runs comfortably. It will work, slowly.' : '' },
    { name: VISION_MODEL, why: 'Vision (images and PDFs)', note: small ? 'Optional on this computer.' : '' },
    { name: embed, why: 'Memory recall', note: '' },
  ];
}

export const hasModel = (installed, name) => installed.some((m) => m.name === name || m.name === `${name}:latest`);

export function startSetup({ openSettings, onDone = () => {} }) {
  const scrim = el('div', { class: 'set-scrim', hidden: '' });
  const win = el('div', { class: 'set-window set-wizard', role: 'dialog', 'aria-label': 'First-time setup', 'aria-modal': 'true' });
  const count = el('span', { class: 'set-wiz-count' });
  win.append(el('div', { class: 'set-label' }, el('span', { text: 'First-time setup' }), count));
  const rail = el('div', { class: 'set-rail' });
  const main = el('div', { class: 'set-wiz-main' });
  const content = el('div', { class: 'set-wiz-content' });
  const back = el('button', { class: 'set-btn ghost', type: 'button', text: 'Back' });
  const skip = el('button', { class: 'set-link', type: 'button', text: 'Skip setup' });
  const next = el('button', { class: 'set-save', type: 'button', text: 'Next' });
  const { node: status, flash } = makeStatus();
  main.append(content, el('div', { class: 'set-wiz-foot' }, back, status, el('span', { class: 'set-grow' }), skip, next));
  win.append(el('div', { class: 'set-body' }, rail, main));
  scrim.append(win);
  document.body.append(scrim);

  const railItems = STEPS.map((name, i) => {
    const n = el('span', { class: 'set-rail-n', text: String(i + 1) });
    const item = el('div', { class: 'set-rail-step' }, n, name);
    rail.append(item);
    return { item, n };
  });

  const form = { name: '', nicknames: '', location: '', rules: '', voiceProfile: '' };
  let mode = 'guided';
  let step = 0;
  let pulling = '';
  let onPullUpdate = () => {};
  window.jarvis.models.onPull((p) => { if (p.done || p.error) pulling = ''; onPullUpdate(p); });

  // ---------- step bodies: each returns { node, ready?() } ----------
  const welcome = () => {
    const choice = (id, title, text) => {
      const input = el('input', { type: 'radio', name: 'setup-mode', value: id });
      input.checked = mode === id;
      input.addEventListener('change', () => { mode = id; draw(); });
      return el('label', { class: 'set-pick' }, input, el('b', { text: title }), el('span', { text }));
    };
    const box = [
      el('div', { class: 'set-big', text: 'WELCOME' }),
      el('p', { class: 'set-lede', text: 'Jarvis is an assistant that runs on your own computer. Your chats, memory and keys stay here. Setup takes about ten minutes, mostly downloads.' }),
      el('div', { class: 'set-picks' },
        choice('guided', 'Guided', 'Check this computer, then walk through each step here.'),
        choice('claude', 'With Claude Code', 'Let Claude Code do the installs and walk you through the accounts.'),
        choice('skip', 'Skip for now', 'Open Jarvis with defaults. Everything is in Settings later.')),
    ];
    if (mode === 'claude') {
      const copy = el('button', { class: 'set-btn ghost', type: 'button', text: 'Copy command' });
      copy.addEventListener('click', async () => { await window.jarvis.copyText('/setup-jarvis'); flash('Copied.'); });
      box.push(el('div', { class: 'set-callout' }, 'Open the Jarvis folder in Claude Code and type ', el('code', { text: '/setup-jarvis' }), '. It checks this computer, installs what is missing and guides you through your own sign-ins. ', copy));
    }
    box.push(el('div', { class: 'set-callout' }, el('b', { text: 'Privacy. ' }), 'Jarvis has no account and no cloud service of its own. Every connection uses sign-ins you create for yourself.'));
    return { node: el('div', {}, ...box) };
  };

  const computer = () => {
    const list = el('div', {}, el('div', { class: 'set-hint', text: 'Checking…' }));
    const recheck = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Re-check' });
    async function load() {
      list.replaceChildren(el('div', { class: 'set-hint', text: 'Checking…' }));
      const res = await window.jarvis.setup.check().catch((err) => ({ ok: false, error: err.message }));
      if (!res?.ok) { list.replaceChildren(el('div', { class: 'set-hint bad', text: res?.error || 'Could not check this computer.' })); return; }
      const rows = res.items.map((it) => {
        const dot = el('span', { class: `set-dot ${it.ok ? 'ok' : it.required ? 'warn' : ''}` });
        const open = it.url && !it.ok ? el('button', { class: 'set-btn tiny', type: 'button', text: 'Get it' }) : null;
        open?.addEventListener('click', () => window.jarvis.openExternal(it.url));
        return el('div', { class: 'set-check' }, dot,
          el('div', { class: 'set-grow' }, el('div', { class: 'set-check-name' }, it.name, el('span', { class: `set-tag${it.required ? ' req' : ''}`, text: it.required ? 'Required' : 'Optional' })), el('div', { class: 'set-hint', text: it.detail })), open);
      });
      const h = res.hardware;
      if (h) {
        const what = h.kind === 'apple' ? `Apple Silicon, ${h.ramGb} GB shared memory` : h.kind === 'gpu' ? `GPU with ${h.memoryGb} GB of memory` : `No GPU found, ${h.ramGb} GB of RAM`;
        rows.push(el('div', { class: 'set-callout', text: `This computer: ${what}. Models up to about ${h.maxBillion}B run comfortably.` }));
      }
      list.replaceChildren(...rows);
    }
    recheck.addEventListener('click', load);
    load();
    return { node: el('div', {}, el('h2', { text: 'This computer' }), el('p', { class: 'set-lede', text: 'Jarvis needs a few helper programs. Green is ready, orange needs attention.' }), list, el('div', {}, recheck)) };
  };

  const about = () => {
    const f = {
      name: el('input', { type: 'text', placeholder: 'What Jarvis will call you.', maxlength: '60', autocomplete: 'off', spellcheck: 'false', value: form.name }),
      nick: el('input', { type: 'text', placeholder: 'Like sir, or boss. Separate with commas.', maxlength: '200', autocomplete: 'off', spellcheck: 'false', value: form.nicknames }),
      place: el('input', { type: 'text', placeholder: 'City or Zip Code for weather and news.', maxlength: '80', autocomplete: 'off', spellcheck: 'false', value: form.location }),
      rules: el('textarea', { class: 'set-textarea', placeholder: 'Rules for Jarvis, like "Short answers only and always use oxford commas."', maxlength: '1500' }),
      voice: el('select'),
    };
    f.rules.value = form.rules;
    f.voice.append(el('option', { value: '', text: 'Automatic (first voice VoiceBox has)' }));
    f.voice.value = '';
    window.jarvis.voice.profiles().then((res) => {
      if (!res?.ok) return;
      f.voice.replaceChildren(el('option', { value: '', text: 'Automatic' }), ...res.profiles.map((p) => el('option', { value: p.name, text: p.name })));
      f.voice.value = form.voiceProfile;
    }).catch(() => {});
    const keep = () => { form.name = f.name.value; form.nicknames = f.nick.value; form.location = f.place.value; form.rules = f.rules.value; form.voiceProfile = f.voice.value; };
    for (const i of Object.values(f)) i.addEventListener('input', keep);
    const preview = el('button', { class: 'set-btn ghost', type: 'button', text: '▶ Preview' });
    preview.addEventListener('click', async () => { keep(); await window.jarvis.settings.save({ voice: { profile: form.voiceProfile } }).catch(() => {}); window.jarvis.voice.synthesize('This is how I sound.').catch(() => {}); });
    return {
      node: el('div', {}, el('h2', { text: 'About you' }), el('p', { class: 'set-lede', text: 'So Jarvis knows who he is talking to. You can change any of this later in Settings.' }),
        row('Name', f.name), row('Nicknames', f.nick), row('Location', f.place), row('Rules', f.rules), row('Voice', el('div', { class: 'set-inline' }, f.voice, preview))),
      leave: keep,
    };
  };

  const models = () => {
    const list = el('div', {}, el('div', { class: 'set-hint', text: 'Checking…' }));
    const bars = new Map();
    async function load() {
      const res = await window.jarvis.models.get().catch((err) => ({ ok: false, error: err.message }));
      if (!res?.ok) { list.replaceChildren(el('div', { class: 'set-hint bad', text: res?.error || 'Could not read the models.' })); return; }
      const recs = recommended(res.embed, res.hardware);
      const rows = recs.map((r) => {
        const have = hasModel(res.installed, r.name);
        const dl = el('button', { class: 'set-btn tiny', type: 'button', text: 'Download' });
        dl.disabled = have || !res.ollama.up || Boolean(pulling);
        dl.hidden = have;
        const fill = el('i');
        const bar = el('div', { class: 'set-progress', hidden: '' }, fill);
        const text = el('div', { class: 'set-hint', text: have ? 'Installed.' : res.ollama.up ? (r.note || 'Not downloaded yet.') : 'Start Ollama first (previous step).' });
        bars.set(r.name, { bar, fill, text });
        dl.addEventListener('click', async () => {
          const out = await window.jarvis.models.pull(r.name).catch((err) => ({ ok: false, error: err.message }));
          if (!out?.ok) { flash(out?.error || 'Could not start the download.', true); return; }
          pulling = r.name; bar.hidden = false; fill.style.width = '2%'; text.textContent = 'Starting…'; dl.disabled = true;
        });
        return el('div', { class: 'set-check' }, el('span', { class: `set-dot ${have ? 'ok' : 'warn'}` }),
          el('div', { class: 'set-grow' }, el('div', { class: 'set-check-name' }, r.name, el('span', { class: 'set-tag', text: r.why })), bar, text), dl);
      });
      list.replaceChildren(...rows);
      if (!res.primary && res.installed.length) {
        const pick = res.installed.find((m) => m.name === CHAT_MODEL) || res.installed[0];
        window.jarvis.models.save({ primary: pick.name }).catch(() => {});
      }
    }
    onPullUpdate = (p) => {
      const b = bars.get(p.name);
      if (p.done) { load(); return; }
      if (p.error) { flash(`Download failed: ${p.error}`, true); load(); return; }
      if (!b) return;
      const pct = p.total ? Math.round((p.completed / p.total) * 100) : 0;
      b.bar.hidden = false;
      b.fill.style.width = `${Math.max(2, pct)}%`;
      b.text.textContent = `${p.status}${p.total ? ` ${pct}% of ${gb(p.total)}` : ''}`;
    };
    load();
    return { node: el('div', {}, el('h2', { text: 'Models' }), el('p', { class: 'set-lede', text: 'These run on your computer. Downloads are large, so they can continue while you finish the next steps.' }), list) };
  };

  const connections = () => {
    const list = el('div', {}, el('div', { class: 'set-hint', text: 'Loading…' }));
    window.jarvis.connections.list().then((res) => {
      if (!res?.ok) { list.replaceChildren(el('div', { class: 'set-hint bad', text: res?.error || 'Could not read the connections.' })); return; }
      list.replaceChildren(...res.items.map((it) => {
        const go = el('button', { class: it.group === 'launch' ? 'set-btn' : 'set-btn ghost', type: 'button', text: it.connected ? 'Manage' : 'Set up' });
        go.addEventListener('click', () => { hide(); openSettings('connections', it.id); });
        return el('div', { class: 'set-check' }, el('span', { class: `set-dot ${it.connected ? 'ok' : ''}` }),
          el('div', { class: 'set-grow' }, el('div', { class: 'set-check-name' }, it.name, el('span', { class: `set-tag${it.group === 'launch' ? ' req' : ''}`, text: it.group === 'launch' ? 'Recommended' : 'Optional' })), el('div', { class: 'set-hint', text: it.sub })), go);
      }));
    }).catch(() => {});
    return { node: el('div', {}, el('h2', { text: 'Connections' }), el('p', { class: 'set-lede', text: 'Connect the accounts you want, each with your own sign-in. You can skip all of these and add them later in Settings.' }), list) };
  };

  const done = () => ({
    node: el('div', {}, el('div', { class: 'set-big', text: 'ALL SET' }),
      el('p', { class: 'set-lede', text: 'Jarvis is ready. Say "Jarvis" or type to begin.' }),
      el('div', { class: 'set-callout' }, el('b', { text: 'Tip. ' }), 'The cog at the top right opens Settings whenever you want to change anything, and you can run this setup again from there.')),
  });

  const builders = [welcome, computer, about, models, connections, done];
  let current = null;

  function draw() {
    onPullUpdate = () => {};
    current = builders[step]();
    content.replaceChildren(current.node);
    railItems.forEach((r, i) => {
      r.item.classList.toggle('on', i === step);
      r.item.classList.toggle('done', i < step);
      r.n.textContent = i < step ? '✓' : String(i + 1);
    });
    count.textContent = `Step ${step + 1} of ${STEPS.length}`;
    back.style.visibility = step ? 'visible' : 'hidden';
    const last = step === STEPS.length - 1;
    next.textContent = last ? 'Open Jarvis' : step === 0 && mode !== 'guided' ? (mode === 'claude' ? 'Close, I will use Claude Code' : 'Skip setup') : 'Next';
    skip.hidden = last;
  }

  async function saveProfile() {
    current?.leave?.();
    if (!form.name && !form.nicknames && !form.location && !form.rules && !form.voiceProfile) return;
    const res = await window.jarvis.settings.save({
      profile: { name: form.name, nicknames: form.nicknames, rules: form.rules },
      location: form.location,
      voice: { profile: form.voiceProfile },
    }).catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not save.', true); return; }
    const { setAddress } = await import('./address.js');
    setAddress(res.profile);
  }

  async function finish() {
    await saveProfile();
    await window.jarvis.setup.complete().catch(() => {});
    hide();
    onDone();
  }

  function hide() { scrim.hidden = true; }
  function show(from = 0) { step = from; mode = 'guided'; scrim.hidden = false; draw(); }

  next.addEventListener('click', async () => {
    if (step === 0 && mode !== 'guided') { await finish(); return; }
    if (step === STEPS.length - 1) { await finish(); return; }
    if (step === 2) await saveProfile();
    step += 1;
    draw();
  });
  back.addEventListener('click', () => { if (step) { current?.leave?.(); step -= 1; draw(); } });
  skip.addEventListener('click', finish);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !scrim.hidden) { e.preventDefault(); e.stopPropagation(); } }, true);

  /** Shows the wizard on a fresh install only. */
  async function startIfNeeded() {
    const res = await window.jarvis.setup.state().catch(() => null);
    if (res?.ok && res.needed) show();
  }

  return { show, startIfNeeded };
}
