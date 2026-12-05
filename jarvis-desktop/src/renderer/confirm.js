// Approval cards for changes Jarvis wants to make (calendar events, Monday
// tasks, ...). Nothing happens until the user clicks the confirm button or
// answers "yes"; a completed change may offer Undo.

function h(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, onClick, className = 'mini') {
  const b = h('button', className, label);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

/**
 * @param {{
 *   append(node: HTMLElement): void,
 *   say(text: string): void,
 *   remember(text: string): void,
 *   hud: { pulse(n: number): void },
 * }} app
 */
export function createConfirmations(app) {
  let pending = null; // { id, heading, title, card }

  const setActions = (card, ...nodes) => card.querySelector('.card-actions').replaceChildren(...nodes);
  const setTitle = (card, text) => { card.querySelector('.card-title').textContent = text; };

  async function approve(current) {
    if (pending !== current) return;
    pending = null;
    // Checkboxes (meeting notes): only the ticked ones are sent; without any, main uses the card's defaults.
    const boxes = [...current.card.querySelectorAll('input.card-choice')];
    const picked = boxes.length ? boxes.filter((b) => b.checked).map((b) => b.value) : undefined;
    boxes.forEach((b) => { b.disabled = true; });
    setActions(current.card, h('span', 'brief-meta', 'Working…'));
    const res = await window.jarvis.actions.confirm(current.id, picked);
    if (!res.ok) {
      setTitle(current.card, 'That didn\'t work');
      setActions(current.card, h('span', 'brief-note', res.error));
      app.say(`Sorry, that didn't work. ${res.error}`);
      return;
    }
    current.card.classList.add('confirmed');
    setTitle(current.card, res.doneTitle);
    // A long result (e.g. a Hermes report) is shown in full; speech only gets the summary.
    if (res.text) current.card.insertBefore(h('div', 'card-body', res.text), current.card.querySelector('.card-actions'));
    const buttons = [];
    if (res.link) buttons.push(button(res.linkLabel || 'Open', () => window.jarvis.openExternal(res.link)));
    if (res.savedFile) {
      buttons.push(button('Open', async () => {
        const opened = await window.jarvis.openSaved(res.savedFile);
        if (!opened.ok) setTitle(current.card, `Open failed: ${opened.error}`);
      }));
    }
    if (res.canUndo) {
      const undo = button('Undo', async () => {
        undo.disabled = true;
        const undone = await window.jarvis.actions.undo(current.id);
        if (!undone.ok) {
          setTitle(current.card, `Undo failed: ${undone.error}`);
          undo.disabled = false;
          return;
        }
        current.card.classList.remove('confirmed');
        setTitle(current.card, undone.undoneTitle);
        setActions(current.card);
        app.remember(`(The user undid: ${res.doneTitle})`);
      });
      buttons.push(undo);
    }
    setActions(current.card, ...buttons);
    app.hud.pulse(0.9);
    if (res.memory) app.remember(res.memory);
    if (res.spoken) app.say(res.spoken);
  }

  function close(current, title) {
    window.jarvis.actions.cancel(current.id);
    current.card.classList.add('cancelled');
    setTitle(current.card, title);
    setActions(current.card);
    if (pending === current) pending = null;
  }

  function decline(current) {
    if (pending !== current) return;
    close(current, `Not done: ${current.title}`);
    app.remember(`The user declined: ${current.heading} ${current.title}`);
    app.say('Okay, I won\'t do that.');
  }

  window.jarvis.onConfirm(({ id, heading, title, details, choices = [], confirmLabel, ttlMs }) => {
    // A newer proposal (e.g. "make it 4pm instead") replaces an unanswered one.
    if (pending) close(pending, `Replaced: ${pending.title}`);
    const card = h('div', 'msg assistant card confirm');
    card.append(h('div', 'card-title', heading), h('div', 'confirm-event', title));
    for (const line of details) card.append(h('div', 'brief-meta', line));
    for (const choice of choices) {
      const label = h('label', 'card-choice-row');
      const box = h('input', 'card-choice');
      box.type = 'checkbox';
      box.value = choice.id;
      box.checked = Boolean(choice.checked);
      label.append(box, h('span', undefined, choice.label)); // textContent only: the label comes from a transcript
      card.append(label);
    }
    card.append(h('div', 'card-actions'));
    const current = { id, heading, title, card };
    setActions(card, button(confirmLabel, () => approve(current), 'mini primary'), button('Cancel', () => decline(current)));
    pending = current;
    app.append(card);
    // The main process refuses it after ttlMs anyway; close the card so it stops listening for "yes".
    if (ttlMs > 0) setTimeout(() => { if (pending === current) close(current, `Expired: ${title}`); }, ttlMs);
  });

  // The card was answered from the paired phone (telegram.js): show the outcome here too.
  window.jarvis.onConfirmDone(({ id, kind, doneTitle, memory }) => {
    if (!pending || pending.id !== id) return;
    const current = pending;
    pending = null;
    current.card.classList.add(kind === 'done' ? 'confirmed' : 'cancelled');
    setTitle(current.card, kind === 'done' ? `${doneTitle || 'Done'} (from your phone)` : kind === 'cancelled' ? `Not done: ${current.title} (from your phone)` : `Closed: ${current.title}`);
    setActions(current.card);
    if (memory) app.remember(memory);
  });

  return {
    /** True while a change is waiting for a yes or no. */
    get pending() {
      return pending !== null;
    },
    /** @param {'yes'|'no'} answer */
    answer(answer) {
      if (!pending) return;
      if (answer === 'yes') approve(pending);
      else decline(pending);
    },
  };
}
