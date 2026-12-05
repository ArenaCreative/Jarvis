// A small card under a reply or a dictation: "Remind you Fri 10:00: "…"?" with Remind me / No thanks,
// then the result with Undo. The text and time are exactly what main will save (suggestions.js).
// Text is set with textContent only.

const EXPIRED = 'Expired. Say it again if you still want a reminder.';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, onClick) {
  const b = el('button', 'mini', label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * @param {{ id: string, line: string }} suggestion
 * @param {{ append(node: HTMLElement): void, remember(text: string): void }} app
 */
export function createSuggestionCard(suggestion, { append, remember }) {
  const card = el('div', 'msg assistant card suggestion');
  const title = el('div', 'card-title', suggestion.line);
  const actions = el('div', 'card-actions');
  card.append(title, actions);

  const run = async (action, onOk) => {
    actions.replaceChildren();
    const res = await window.jarvis.suggestion(suggestion.id, action);
    if (!res.ok) {
      title.textContent = /expired/i.test(res.error) ? EXPIRED : res.error;
      return;
    }
    onOk(res);
  };

  const showUndo = (res) => {
    title.textContent = res.line;
    if (res.memory) remember(res.memory);
    if (res.canUndo) {
      actions.replaceChildren(button('Undo', () => run('undo', (r) => {
        title.textContent = r.line;
        if (r.memory) remember(r.memory);
      })));
    }
  };

  actions.append(
    button('Remind me', () => run('remind', showUndo)),
    button('No thanks', () => run('dismiss', (res) => { title.textContent = res.line; })),
  );
  append(card);
  return card;
}
