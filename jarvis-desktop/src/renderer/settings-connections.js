// Settings > Connections: every service Jarvis can use, each set up with the user's OWN account or key.
// Secret values are never sent back to this window; a saved secret only shows as "saved".

import { el, svg, makeStatus } from './settings-dom.js';

const ICONS = {
  mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  music: '<circle cx="12" cy="12" r="9"/><path d="M7 9.5c3.5-1 7.5-.6 10 1M7.5 12.5c3-.8 6.3-.5 8.5.9M8 15.3c2.4-.6 4.7-.3 6.4.7"/>',
  send: '<path d="M21 4 3 11l6 2 2 6 3-4 5 3z"/>',
  graph: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="12" cy="18" r="2.5"/><path d="M8 7l8 .8M7.3 8l3.5 8M16.7 10l-3.5 6.2"/>',
  box: '<path d="M12 3 6 7l6 4-6 4 6 4 6-4-6-4 6-4z"/>',
  clock: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/>',
  board: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M8 4v5M16 4v5"/>',
};

const GROUPS = [{ id: 'launch', label: 'Launch set' }, { id: 'optional', label: 'Optional' }];

/** The text Claude Code gets when the user asks it to walk them through a setup. */
export function claudeCodePrompt(item) {
  const steps = item.steps.map((s, i) => `${i + 1}. ${s.text}${s.code ? ` ${s.code}` : ''}${s.after ? ` ${s.after}` : ''}`).join('\n');
  return `Help me connect ${item.name} to my Jarvis assistant using MY OWN account. Walk me through these steps one at a time, and tell me exactly what to paste into Jarvis under Settings, Connections, ${item.name}. Do not ask me for any secret in this chat; I will paste secrets only into the Jarvis window.\n\n${steps}`;
}

export function buildConnections(pane) {
  const { node: status, flash } = makeStatus();
  const banner = el('div', { class: 'set-callout' });
  const holder = el('div');
  const open = new Set(['google']);
  const lastMsg = new Map(); // survives the redraw after an action

  pane.append(
    el('h2', { text: 'Connections' }),
    el('p', { class: 'set-lede', text: 'Every connection uses your own sign-in or key. Nothing is shared with anyone, and keys are stored encrypted on this computer.' }),
    banner, holder, el('div', { class: 'set-savebar' }, status),
  );

  function stateText(it) {
    if (it.connected === true) return { dot: 'ok', text: 'Connected' };
    if (it.parts?.some((p) => p.connected)) return { dot: 'warn', text: it.parts.map((p) => `${p.name} ${p.connected ? '✓' : '✗'}`).join('  ') };
    if (it.configured && it.connected === null) return { dot: 'ok', text: 'Saved' };
    if (it.configured) return { dot: 'warn', text: it.detail || 'Saved, not connected' };
    return { dot: '', text: 'Off' };
  }

  function stepList(it) {
    const ol = el('ol', { class: 'set-steps' });
    for (const s of it.steps) {
      const li = el('li', {}, s.text);
      if (s.code) li.append(' ', el('code', { text: s.code }));
      if (s.after) li.append(' ', s.after);
      if (s.link) {
        const b = el('button', { class: 'set-link', type: 'button', text: s.link.label });
        b.addEventListener('click', () => window.jarvis.openExternal(s.link.url));
        li.append(el('div', {}, b));
      }
      ol.append(li);
    }
    return ol;
  }

  function card(it) {
    const st = stateText(it);
    const head = el('div', { class: 'set-conn-head', role: 'button', tabindex: '0', 'aria-expanded': String(open.has(it.id)) },
      el('span', { class: 'set-conn-ico' }, svg(ICONS[it.icon] || ICONS.box)),
      el('div', {}, el('div', { class: 'set-conn-name', text: it.name }), el('div', { class: 'set-conn-sub', text: it.sub })),
      el('span', { class: 'set-conn-state' }, el('span', { class: `set-dot ${st.dot}` }), st.text, el('span', { class: 'set-chev', text: '▸' })),
    );
    const wrap = el('div', { class: `set-conn${open.has(it.id) ? ' open' : ''}` }, head);
    const toggle = () => { open.has(it.id) ? open.delete(it.id) : open.add(it.id); wrap.classList.toggle('open'); head.setAttribute('aria-expanded', String(open.has(it.id))); };
    head.addEventListener('click', toggle);
    head.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });

    const detail = el('div', { class: 'set-conn-detail' });
    const msg = el('div', { class: 'set-hint set-conn-msg', role: 'status' });
    const inputs = {};
    detail.append(el('div', { class: 'set-hint', text: it.can }), stepList(it));
    if (it.note) detail.append(el('div', { class: 'set-hint', text: it.note }));
    for (const f of it.fields) {
      const input = el('input', {
        type: f.secret ? 'password' : 'text', placeholder: f.set && f.secret ? '•••••••• saved (type to replace)' : f.placeholder,
        autocomplete: 'off', spellcheck: 'false', maxlength: '400',
      });
      if (!f.secret && f.value) input.value = f.value;
      inputs[f.key] = input;
      const row = el('div', { class: 'set-row set-conn-row' }, el('label', { text: f.label }), el('div', { class: 'set-field' }, input));
      if (f.source === 'env file' || f.source === 'environment') row.querySelector('.set-field').append(el('div', { class: 'set-hint', text: `Currently using the value from your ${f.source === 'env file' ? '.env file' : 'environment'}. Type here to replace it.` }));
      detail.append(row);
    }

    const say = (text, bad = false) => { msg.textContent = text; msg.classList.toggle('bad', bad); lastMsg.set(it.id, { text, bad }); };
    if (lastMsg.has(it.id)) { msg.textContent = lastMsg.get(it.id).text; msg.classList.toggle('bad', lastMsg.get(it.id).bad); }
    const run = async (button, working, call, done) => {
      const buttons = [...detail.querySelectorAll('button.set-btn')];
      buttons.forEach((b) => { b.disabled = true; });
      say(working);
      try {
        const res = await call();
        if (!res?.ok) throw new Error(res?.error || 'Something went wrong.');
        say(res.message || done || '');
        return res;
      } catch (err) { say(err.message, true); return null; } finally { buttons.forEach((b) => { b.disabled = false; }); }
    };
    const values = () => Object.fromEntries(Object.entries(inputs).filter(([, i]) => i.value.trim()).map(([k, i]) => [k, i.value.trim()]));
    const saveAll = async () => {
      const v = values();
      if (!Object.keys(v).length) return { ok: true, message: 'Nothing new to save.' };
      return window.jarvis.connections.save(it.id, v);
    };

    const actions = el('div', { class: 'set-conn-actions' });
    const save = el('button', { class: 'set-btn', type: 'button', text: 'Save' });
    save.addEventListener('click', async () => { if (await run(save, 'Saving…', saveAll, 'Saved.')) refresh(); });
    actions.append(save);
    if (it.action) {
      const go = el('button', { class: 'set-btn', type: 'button', text: it.action });
      go.addEventListener('click', async () => {
        const saved = await run(go, 'Saving…', saveAll);
        if (!saved) return;
        const wait = it.id === 'telegram' ? 'Making a pairing code…' : 'Finish signing in in your browser…';
        if (await run(go, wait, () => window.jarvis.connections.connect(it.id))) refresh();
      });
      actions.append(go);
    }
    const test = el('button', { class: 'set-btn ghost', type: 'button', text: 'Test' });
    test.addEventListener('click', async () => { if (await run(test, 'Testing…', async () => { const s = await saveAll(); return s.ok ? window.jarvis.connections.test(it.id) : s; })) refresh(); });
    actions.append(test);
    if (it.connected === true || it.parts?.some((p) => p.connected)) {
      const out = el('button', { class: 'set-btn danger', type: 'button', text: 'Disconnect' });
      out.addEventListener('click', async () => { if (await run(out, 'Disconnecting…', () => window.jarvis.connections.disconnect(it.id))) refresh(); });
      actions.append(out);
    }
    if (it.configured) {
      const del = el('button', { class: 'set-btn danger', type: 'button', text: 'Remove my details' });
      del.addEventListener('click', async () => { if (await run(del, 'Removing…', () => window.jarvis.connections.forget(it.id))) refresh(); });
      actions.append(del);
    }
    const ask = el('button', { class: 'set-btn ghost', type: 'button', text: 'Ask Claude Code to walk me through it' });
    ask.addEventListener('click', async () => { await window.jarvis.copyText(claudeCodePrompt(it)); say('Copied. Paste it into Claude Code and it will guide you step by step.'); });
    actions.append(ask);
    detail.append(actions, msg, el('div', { class: 'set-privacy', text: 'Stored encrypted on this computer only. Never uploaded.' }));
    wrap.append(detail);
    return wrap;
  }

  /** Expands one service (used by the setup wizard's "Set up" buttons). */
  function expand(id) { open.add(id); refresh(); }

  async function refresh() {
    const res = await window.jarvis.connections.list().catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not read the connections.', true); return; }
    banner.textContent = res.encrypted
      ? 'Keys are encrypted with this computer\'s secure storage.'
      : 'Secure storage is not available on this computer, so keys are saved in a file only your account can read.';
    const kids = [];
    for (const g of GROUPS) {
      kids.push(el('div', { class: 'set-group', text: g.label }));
      for (const it of res.items.filter((i) => i.group === g.id)) kids.push(card(it));
    }
    holder.replaceChildren(...kids);
  }

  return { load: refresh, expand };
}
