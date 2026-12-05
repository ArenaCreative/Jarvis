// Settings > Memory: view, search, add, edit, delete, import, export and clear what Jarvis remembers.
// These calls come only from clicks here; the model cannot reach them.

import { el, makeStatus } from './settings-dom.js';

const KINDS = [
  { id: 'rules', kind: 'rule', label: 'Rules', empty: 'No rules yet. Add one, or tell Jarvis "from now on…" in chat.', placeholder: 'A rule Jarvis always follows' },
  { id: 'facts', kind: 'fact', label: 'Facts', empty: 'No facts yet. Add one, or tell Jarvis something to remember.', placeholder: 'Something Jarvis should know about you' },
];

const dateText = (iso) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `Added ${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
};

/** Items whose text contains the search words (case-insensitive). Pure, so it is easy to test. */
export function filterItems(items, query) {
  const q = String(query || '').trim().toLowerCase();
  return q ? items.filter((i) => i.text.toLowerCase().includes(q)) : items;
}

export function buildMemory(pane) {
  let memory = { personality: '', rules: [], facts: [] };
  let tab = 'rules';
  let editing = '';
  const { node: status, flash } = makeStatus();

  const tabs = el('div', { class: 'set-tabs', role: 'tablist' });
  const tabButtons = {};
  for (const t of [...KINDS, { id: 'personality', label: 'Personality' }]) {
    const b = el('button', { type: 'button', role: 'tab' });
    b.addEventListener('click', () => { tab = t.id; editing = ''; draw(); });
    tabs.append(b);
    tabButtons[t.id] = b;
  }

  const search = el('input', { type: 'text', placeholder: 'Search memory…', autocomplete: 'off', spellcheck: 'false' });
  const addBtn = el('button', { class: 'set-btn ghost tiny', type: 'button', text: '+ Add' });
  const importBtn = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Import' });
  const exportBtn = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Export' });
  const tools = el('div', { class: 'set-memtools' }, search, addBtn, importBtn, exportBtn);
  const adder = el('div', { class: 'set-adder', hidden: '' });
  const list = el('div');
  const personality = el('textarea', { class: 'set-textarea', maxlength: '1200', placeholder: 'How Jarvis talks, like "Dry, understated wit. Never gushing."' });
  const saveP = el('button', { class: 'set-save', type: 'button', text: 'Save' });
  const personalityBox = el('div', {}, personality, el('div', { class: 'set-hint', text: 'Changes apply on the next message.' }), el('div', { class: 'set-savebar' }, saveP));
  const clearBtn = el('button', { class: 'set-btn danger', type: 'button', text: 'Clear…' });
  const confirmText = el('p');
  const confirmYes = el('button', { class: 'set-btn danger', type: 'button', text: 'Clear everything' });
  const confirmNo = el('button', { class: 'set-btn ghost', type: 'button', text: 'Cancel' });
  const confirm = el('div', { class: 'set-confirm', hidden: '' }, el('div', { class: 'set-confirm-card' }, el('div', { class: 'set-card-title', text: 'Clear all memory?' }), confirmText, el('div', { class: 'set-confirm-actions' }, confirmNo, confirmYes)));
  const zone = el('div', { class: 'set-danger' }, el('div', { class: 'set-grow' }, el('b', { text: 'Clear all memory' }), 'Deletes every rule, fact and the personality. Chat history is separate. This cannot be undone, so export first.'), clearBtn);

  pane.append(
    el('h2', { text: 'Memory' }),
    el('p', { class: 'set-lede', text: 'What Jarvis remembers about you. It all stays on this computer, and Jarvis asks before adding anything.' }),
    tabs, tools, adder, list, personalityBox, zone, el('div', { class: 'set-savebar' }, status), confirm,
  );

  const icon = (label, text, cls = '') => el('button', { class: `set-icon ${cls}`, type: 'button', 'aria-label': label, title: label, text });

  function itemRow(spec, item) {
    if (editing === item.id) {
      const input = el('input', { type: 'text', value: item.text, maxlength: '300', autocomplete: 'off', spellcheck: 'false' });
      const ok = el('button', { class: 'set-btn tiny', type: 'button', text: 'Save' });
      const no = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Cancel' });
      const commit = () => act(() => window.jarvis.memory.edit(spec.kind, item.id, input.value), () => { editing = ''; });
      ok.addEventListener('click', commit);
      no.addEventListener('click', () => { editing = ''; draw(); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.stopPropagation(); editing = ''; draw(); } });
      setTimeout(() => input.focus(), 0);
      return el('div', { class: 'set-mem' }, el('div', { class: 'set-mem-text' }, input), el('div', { class: 'set-mem-acts' }, ok, no));
    }
    const edit = icon('Edit', '✎');
    const del = icon('Delete', '×', 'del');
    edit.addEventListener('click', () => { editing = item.id; draw(); });
    del.addEventListener('click', () => act(() => window.jarvis.memory.remove(spec.kind, item.id)));
    return el('div', { class: 'set-mem' }, el('div', { class: 'set-mem-text' }, el('div', { text: item.text }), el('div', { class: 'set-mem-when', text: dateText(item.at) })), el('div', { class: 'set-mem-acts' }, edit, del));
  }

  function draw() {
    for (const t of KINDS) {
      tabButtons[t.id].replaceChildren(t.label, el('span', { class: 'set-count', text: String(memory[t.id].length) }));
    }
    tabButtons.personality.textContent = 'Personality';
    for (const id of Object.keys(tabButtons)) {
      tabButtons[id].classList.toggle('on', id === tab);
      tabButtons[id].setAttribute('aria-selected', String(id === tab));
    }
    const isP = tab === 'personality';
    tools.hidden = isP;
    list.hidden = isP;
    personalityBox.hidden = !isP;
    adder.hidden = adder.hidden || isP;
    if (isP) { if (document.activeElement !== personality) personality.value = memory.personality; return; }
    const spec = KINDS.find((k) => k.id === tab);
    const shown = filterItems(memory[tab], search.value);
    list.replaceChildren(...(shown.length ? shown.map((i) => itemRow(spec, i)) : [el('div', { class: 'set-soon', text: search.value.trim() ? 'Nothing matches.' : spec.empty })]));
  }

  /** Runs a change, then redraws from what the main process says is now stored. */
  async function act(call, before = () => {}) {
    try {
      const res = await call();
      if (!res?.ok) throw new Error(res?.error || 'Something went wrong.');
      before();
      memory = res.memory;
      draw();
      return res;
    } catch (err) { flash(err.message, true); return null; }
  }

  addBtn.addEventListener('click', () => {
    const spec = KINDS.find((k) => k.id === tab);
    const input = el('input', { type: 'text', placeholder: spec.placeholder, maxlength: '300', autocomplete: 'off', spellcheck: 'false' });
    const ok = el('button', { class: 'set-btn tiny', type: 'button', text: 'Add' });
    const no = el('button', { class: 'set-btn ghost tiny', type: 'button', text: 'Cancel' });
    const close = () => { adder.hidden = true; adder.replaceChildren(); };
    const commit = async () => { if (input.value.trim() && await act(() => window.jarvis.memory.add(spec.kind, input.value))) close(); };
    ok.addEventListener('click', commit);
    no.addEventListener('click', close);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') commit(); if (e.key === 'Escape') { e.stopPropagation(); close(); } });
    adder.replaceChildren(input, ok, no);
    adder.hidden = false;
    input.focus();
  });
  search.addEventListener('input', draw);
  saveP.addEventListener('click', () => act(() => window.jarvis.memory.personality(personality.value)).then((r) => r && flash('Saved')));
  exportBtn.addEventListener('click', async () => {
    const res = await window.jarvis.memory.export().catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) flash(res?.error || 'Could not export.', true);
    else if (res.saved) flash(`Exported to ${res.file}`);
  });
  importBtn.addEventListener('click', async () => {
    const res = await window.jarvis.memory.import().catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not import.', true); return; }
    if (!res.imported) return;
    memory = res.memory;
    draw();
    flash(`Imported ${res.added}${res.skipped ? `, skipped ${res.skipped} (duplicates or secrets)` : ''}.`);
  });
  clearBtn.addEventListener('click', () => {
    confirmText.textContent = `This removes ${memory.rules.length} rules, ${memory.facts.length} facts and the personality. It cannot be undone.`;
    confirm.hidden = false;
    confirmNo.focus();
  });
  confirmNo.addEventListener('click', () => { confirm.hidden = true; });
  confirmYes.addEventListener('click', async () => { confirm.hidden = true; if (await act(() => window.jarvis.memory.clear())) flash('Memory cleared.'); });

  async function load() {
    editing = '';
    const res = await window.jarvis.memory.get().catch((err) => ({ ok: false, error: err.message }));
    if (!res?.ok) { flash(res?.error || 'Could not read memory.', true); return; }
    memory = res.memory;
    draw();
  }

  draw();
  return { load };
}
