// The card for a dictation or brain dump: the text appears live while you talk, with Finish and
// Cancel; afterwards it shows the full text (Copy for dictation). Text is set with textContent only.

const LABEL = { dictation: 'Dictation', braindump: 'Brain dump' };

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, onClick, className = 'mini') {
  const b = el('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

export const wordCount = (text) => (String(text).trim().match(/\S+/g) || []).length;

/**
 * @param {{ append(node: HTMLElement): void, onFinish(): void, onCancel(): void }} handlers
 * @param {'dictation' | 'braindump'} mode
 */
export function createCaptureCard(mode, { append, onFinish, onCancel }) {
  const card = el('div', 'msg assistant card capture listening');
  const title = el('div', 'card-title');
  const status = el('span', 'capture-dot');
  const heading = el('span', '', `${LABEL[mode]} · listening`);
  title.append(status, heading);
  const hint = el('div', 'brief-meta', 'Talk as long as you like. Say "got that?" or "end dictation" when you\'re done.');
  const body = el('div', 'card-body capture-text', '');
  const actions = el('div', 'card-actions');
  actions.append(button('Finish', onFinish, 'mini primary'), button('Cancel', onCancel));
  card.append(title, hint, body, actions);
  append(card);

  return {
    update(text) {
      body.textContent = text;
      body.scrollTop = body.scrollHeight;
    },
    /** Finished: the full text; Copy for dictation, a note for a brain dump being summarized. */
    done(text) {
      card.classList.remove('listening');
      hint.remove();
      heading.textContent = `✓ ${LABEL[mode]} · ${wordCount(text)} words`;
      body.textContent = text;
      const buttons = [];
      if (mode === 'dictation') {
        const copy = button('Copy', async () => {
          const res = await window.jarvis.copyText(text);
          copy.textContent = res.ok ? 'Copied' : 'Copy failed';
        }, 'mini primary');
        buttons.push(copy);
      } else {
        buttons.push(el('span', 'brief-meta', 'Summary below.'));
      }
      actions.replaceChildren(...buttons);
    },
    cancelled(reason) {
      card.classList.remove('listening');
      card.classList.add('cancelled');
      hint.remove();
      heading.textContent = `${LABEL[mode]} · ${reason}`;
      actions.replaceChildren();
    },
  };
}
