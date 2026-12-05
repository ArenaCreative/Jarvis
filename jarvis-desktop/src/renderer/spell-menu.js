// Right-click menu for text fields, in the HUD's look: spelling suggestions for the word under the
// cursor, "Add to dictionary", and the usual Cut / Copy / Paste / Select all. The main process
// (main.js, 'context-menu') sends where the click was and what the spellchecker offered; the choice
// goes back through window.jarvis.spell. Items never take focus (mousedown is cancelled), so the
// text field keeps its caret and the replacement lands in the right word.

let menu = null;

function close() {
  if (!menu) return;
  menu.remove();
  menu = null;
}

function item(label, className, onPick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.tabIndex = -1;
  b.className = `ctx-item${className ? ` ${className}` : ''}`;
  b.textContent = label;
  if (onPick) b.addEventListener('click', () => { close(); onPick(); });
  else b.disabled = true;
  return b;
}

const rule = () => Object.assign(document.createElement('div'), { className: 'ctx-rule' });

function open({ x, y, word, suggestions, flags }) {
  close();
  const act = (action, value) => window.jarvis.spell.act(action, value);
  const m = document.createElement('div');
  m.className = 'ctx-menu';
  m.setAttribute('role', 'menu');
  m.addEventListener('mousedown', (e) => e.preventDefault()); // keep the focus in the text field

  if (word) {
    if (suggestions.length) for (const s of suggestions) m.append(item(s, 'ctx-suggest', () => act('replace', s)));
    else m.append(item('No suggestions', 'ctx-none'));
    m.append(item('Add to dictionary', '', () => act('add')), rule());
  }
  m.append(
    item('Cut', '', flags.canCut ? () => act('cut') : null),
    item('Copy', '', flags.canCopy ? () => act('copy') : null),
    item('Paste', '', flags.canPaste ? () => act('paste') : null),
    item('Select all', '', flags.canSelectAll ? () => act('selectAll') : null),
  );
  document.body.append(m);
  menu = m;
  // Keep it inside the window.
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 4))}px`;
}

export function startSpellMenu() {
  window.jarvis.onSpell(open);
  window.addEventListener('mousedown', (e) => { if (menu && !menu.contains(e.target)) close(); }, true);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); }, true);
  window.addEventListener('blur', close);
  window.addEventListener('resize', close);
}
