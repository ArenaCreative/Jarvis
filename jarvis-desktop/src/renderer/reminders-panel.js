// The Reminders panel under the weather panel: shown only while there are open reminders
// (main/reminders.js). Ringing ones are highlighted with Done / Snooze; others show their time
// and a Done button. Text is set with textContent only.

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick, extra = '') {
  const b = el('button', `pill tiny ${extra}`.trim(), text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

export function startRemindersPanel() {
  const panel = $('reminders-panel');
  const list = $('reminders-list');

  async function act(id, action) {
    const res = await window.jarvis.reminders.update(id, action);
    if (res.ok) draw(res.reminders);
  }

  function row(r) {
    const li = el('li', `reminder${r.ringing ? ' ringing' : ''}`);
    const text = el('span', 'reminder-text', r.repeat ? `↻ ${r.text}` : r.text);
    text.title = r.text;
    const when = el('span', 'reminder-when', r.ringing ? 'Now' : r.when);
    const actions = el('span', 'reminder-actions');
    if (r.ringing) actions.append(button('Snooze', () => act(r.id, 'snooze')));
    actions.append(button('Done', () => act(r.id, 'done'), r.ringing ? 'accent' : ''));
    li.append(text, when, actions);
    return li;
  }

  function draw(reminders) {
    if (!Array.isArray(reminders)) return;
    panel.hidden = reminders.length === 0;
    list.replaceChildren(...reminders.map(row));
  }

  window.jarvis.onReminders(draw);
  window.jarvis.reminders.visible().then((res) => res.ok && draw(res.reminders));
}
