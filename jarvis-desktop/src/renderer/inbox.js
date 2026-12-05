// Inbox briefing: connects Gmail (via the jarvis-inbox CLI in the main
// process), runs a triage on the selected local model, and renders the
// result as action cards in the transcript.

const PRIORITY_LABEL = { now: 'Critical', soon: 'Medium', later: 'Low', fyi: 'FYI' };
const CARD_STAGGER_MS = 140;
const UNDO_WINDOW_MS = 10_000;

// Per-card "Actions" menu. Each entry becomes a preference op the CLI saves;
// `describe` is the undo prompt text.
const ACTIONS = [
  { value: 'ignore-sender', label: 'Ignore sender', op: (it) => ({ kind: 'sender', email: it.fromEmail, value: 'ignore' }), describe: (it) => `Ignoring all mail from ${it.fromEmail}.` },
  { value: 'ignore-email', label: 'Ignore email', op: (it) => ({ kind: 'email', id: it.emailId, ignored: true }), describe: () => 'This email won\'t appear again.' },
  { value: 'now', label: 'Critical', op: (it) => ({ kind: 'sender', email: it.fromEmail, value: 'now' }), describe: (it) => `Mail from ${it.fromEmail} is now Critical.` },
  { value: 'soon', label: 'Medium', op: (it) => ({ kind: 'sender', email: it.fromEmail, value: 'soon' }), describe: (it) => `Mail from ${it.fromEmail} is now Medium.` },
  { value: 'later', label: 'Low', op: (it) => ({ kind: 'sender', email: it.fromEmail, value: 'later' }), describe: (it) => `Mail from ${it.fromEmail} is now Low.` },
];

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

function formatDue(iso) {
  const due = new Date(`${iso}T00:00:00`);
  if (Number.isNaN(due.getTime())) return iso;
  const days = Math.round((due - new Date(new Date().toDateString())) / 86_400_000);
  const date = due.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  if (days < 0) return `overdue · ${date}`;
  if (days === 0) return 'due today';
  if (days === 1) return 'due tomorrow';
  return `due in ${days}d · ${date}`;
}

/** Plain-text version for chat history, so follow-up questions have context. */
function briefingAsText(briefing) {
  if (!briefing.items.length) {
    return `Inbox brief: nothing needs attention (${briefing.scanned} emails scanned).`;
  }
  const lines = briefing.items.map((item, i) => {
    const extras = [item.amount, item.dueDate && `due ${item.dueDate}`].filter(Boolean).join(', ');
    return `${i + 1}. [${item.priority.toUpperCase()} · ${item.category}] ${item.title}` +
      `${extras ? ` (${extras})` : ''} — from ${item.from}. ${item.why} Action: ${item.action}`;
  });
  return [`Inbox brief (${briefing.scanned} emails scanned):`, briefing.headline, ...lines]
    .filter(Boolean)
    .join('\n');
}

/** A short spoken version: the count, then the most pressing items. */
function briefingSummary(briefing) {
  const items = briefing.items;
  if (!items.length) return 'Your inbox is clear. Nothing needs you.';
  const critical = items.filter((i) => i.priority === 'now');
  const top = (critical.length ? critical : items).slice(0, 3).map((i) => i.title.replace(/[.!?]+$/, ''));
  const count = `${items.length} thing${items.length === 1 ? '' : 's'} need${items.length === 1 ? 's' : ''} your attention`;
  const urgent = critical.length ? `, ${critical.length} critical` : '';
  return `${count}${urgent}. ${critical.length ? 'Most urgent' : 'Top of the list'}: ${top.join('; ')}.`;
}

function briefingTitle(items) {
  if (!items.length) return 'Inbox clear — nothing needs you';
  const urgent = items.filter((i) => i.priority === 'now').length;
  const one = items.length === 1;
  return `${items.length} thing${one ? '' : 's'} need${one ? 's' : ''} you${urgent ? ` · ${urgent} critical` : ''}`;
}

function setCardPriority(card, priority) {
  card.className = card.className.replace(/\bp-\w+/, `p-${priority}`);
  const chip = card.querySelector('.chip.prio');
  chip.className = `chip prio p-${priority}`;
  chip.textContent = PRIORITY_LABEL[priority] || priority;
  card.dataset.priority = priority;
}

/** Cards an action touches: one card, or every card from the same sender. */
function cardsFor(card, bySender) {
  if (!bySender) return [card];
  return [...document.querySelectorAll('.brief-item')].filter((c) => c.dataset.sender === card.dataset.sender);
}

/** Applies an action's visual effect; returns a function that reverts it. */
function showAction(card, action) {
  const targets = cardsFor(card, action.value !== 'ignore-email');
  if (action.value.startsWith('ignore')) {
    targets.forEach((c) => c.classList.add('dismissed'));
    return () => targets.forEach((c) => c.classList.remove('dismissed'));
  }
  const previous = targets.map((c) => c.dataset.priority);
  targets.forEach((c) => setCardPriority(c, action.value));
  return () => targets.forEach((c, i) => setCardPriority(c, previous[i]));
}

/** A single undo prompt; a new action replaces (and commits) the previous one. */
function createUndoToast() {
  const toast = h('div', 'undo-toast');
  toast.setAttribute('role', 'status');
  toast.hidden = true;
  const text = h('span', 'undo-text');
  const undoBtn = button('Undo', () => {}, 'mini undo-btn');
  toast.append(text, undoBtn);
  document.body.append(toast);
  let timer = null;

  function hide() {
    clearTimeout(timer);
    toast.hidden = true;
    undoBtn.onclick = null;
  }

  /** @param {string} message @param {(() => Promise<string|null>) | null} onUndo resolves to an error or null */
  function show(message, onUndo) {
    hide();
    text.textContent = message;
    undoBtn.hidden = !onUndo;
    undoBtn.disabled = false;
    if (!onUndo) {
      toast.hidden = false;
      timer = setTimeout(hide, UNDO_WINDOW_MS);
      return;
    }
    undoBtn.onclick = async () => {
      undoBtn.disabled = true;
      const error = await onUndo();
      if (error) {
        text.textContent = `Undo failed: ${error}`;
        timer = setTimeout(hide, UNDO_WINDOW_MS);
      } else {
        hide();
      }
    };
    toast.hidden = false;
    timer = setTimeout(hide, UNDO_WINDOW_MS);
  }

  return { show, hide };
}

/**
 * @param {{
 *   hud: { setState(s: string): void, kick(n?: number): void },
 *   setStatus(text: string, sub?: string): void,
 *   idle(): void,
 *   lock(): boolean,
 *   unlock(): void,
 *   append(node: HTMLElement): void,
 *   remember(text: string): void,
 *   model(): string,
 *   say(text: string): void,
 * }} app
 */
export function createInbox(app) {
  const undoToast = createUndoToast();

  /** Saves the preference, updates the cards, and offers an undo. */
  async function runAction(card, item, action, menu) {
    menu.disabled = true;
    const revert = showAction(card, action);
    const res = await window.jarvis.inbox.setPreference(action.op(item));
    menu.disabled = false;
    menu.value = '';
    if (!res.ok) {
      revert();
      undoToast.show(`Couldn't save: ${res.error}`, null);
      return;
    }
    app.hud.kick(0.25);
    undoToast.show(action.describe(item), async () => {
      const undone = await window.jarvis.inbox.setPreference(res.undo);
      if (!undone.ok) return undone.error;
      revert();
      return null;
    });
  }

  function actionsMenu(card, item, demo) {
    const menu = h('select', 'card-menu');
    menu.setAttribute('aria-label', `Actions for ${item.title}`);
    const placeholder = h('option', null, 'Actions');
    placeholder.value = '';
    placeholder.hidden = true;
    menu.append(placeholder, ...ACTIONS.map((a) => Object.assign(h('option', null, a.label), { value: a.value })));
    menu.value = '';
    if (demo) {
      // Sample emails use real company addresses; don't teach the brief from them.
      menu.disabled = true;
      menu.title = 'Not available for sample emails';
      return menu;
    }
    menu.addEventListener('change', () => {
      const action = ACTIONS.find((a) => a.value === menu.value);
      if (action) runAction(card, item, action, menu);
    });
    return menu;
  }

  function setupCard() {
    const card = h('div', 'msg assistant card');
    card.append(
      h('div', 'card-title', 'Connect Gmail'),
      h('p', null, 'Jarvis reads your inbox with read-only access: it can never send, delete or change mail. One-time setup:'),
    );
    const steps = h('ol', 'steps');
    [
      'In Google Cloud Console, create a project and enable the Gmail API.',
      'OAuth consent screen: choose External, then add your own address under Test users.',
      'Credentials → Create credentials → OAuth client ID → type "Desktop app".',
      'Paste the client ID and secret into GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in the settings file, and save.',
      'Click Inbox again. Your browser will ask you to sign in to Google.',
    ].forEach((text) => steps.append(h('li', null, text)));
    const actions = h('div', 'card-actions');
    actions.append(
      button('Open Google Cloud Console', () =>
        window.jarvis.openExternal('https://console.cloud.google.com/apis/credentials')),
      button('Open settings file', async () => {
        const res = await window.jarvis.inbox.openSettings();
        if (!res.ok) app.setStatus('Could not open settings', res.error);
      }),
      button('Try with sample emails', () => run({ demo: true })),
    );
    card.append(steps, actions);
    app.append(card);
  }

  function itemCard(item, demo) {
    const card = h('article', `brief-item p-${item.priority}`);
    card.dataset.sender = (item.fromEmail || '').toLowerCase();
    card.dataset.priority = item.priority;
    const top = h('div', 'brief-top');
    top.append(
      h('span', `chip prio p-${item.priority}`, PRIORITY_LABEL[item.priority] || item.priority),
      h('span', 'chip cat', item.category),
      h('span', 'brief-title', item.title),
      actionsMenu(card, item, demo),
    );
    const meta = [item.from, item.amount, item.dueDate && formatDue(item.dueDate)].filter(Boolean).join('  ·  ');
    card.append(top, h('div', 'brief-meta', meta));
    if (item.why) card.append(h('p', 'brief-why', item.why));
    card.append(h('p', 'brief-action', `→ ${item.action}`));
    if (item.link && !demo) { // sample emails have no real Gmail thread
      const actions = h('div', 'card-actions');
      actions.append(button('Open in Gmail', () => window.jarvis.openExternal(item.link)));
      card.append(actions);
    }
    return card;
  }

  async function renderBriefing(briefing, demo) {
    const card = h('div', 'msg assistant card brief');
    const source = demo ? 'sample emails' : 'Gmail';
    const engine = briefing.mode === 'ai' ? `AI · ${app.model()}` : 'built-in rules';
    card.append(
      h('div', 'card-title', briefingTitle(briefing.items)),
      h('div', 'brief-meta', `${source} · ${briefing.scanned} scanned · ${engine}`),
    );
    if (briefing.headline) card.append(h('p', 'brief-headline', briefing.headline));
    if (briefing.note) card.append(h('p', 'brief-note', briefing.note));
    app.append(card);

    // Deal the cards out one at a time; each one gives the rings a nudge.
    app.hud.setState('responding');
    app.setStatus('Briefing');
    for (const item of briefing.items) {
      card.append(itemCard(item, demo));
      app.hud.kick(item.priority === 'now' ? 0.35 : 0.18);
      card.scrollIntoView({ block: 'end' });
      await new Promise((r) => setTimeout(r, CARD_STAGGER_MS));
    }
  }

  /** @returns {Promise<boolean>} true when Gmail is ready to read */
  async function ensureConnected() {
    const status = await window.jarvis.inbox.status();
    if (!status.ok) throw new Error(status.error);
    if (!status.googleConfigured) {
      setupCard();
      return false;
    }
    if (!status.connected) {
      app.hud.setState('listening');
      app.setStatus('Connecting Gmail', 'Finish signing in to Google in your browser');
      const res = await window.jarvis.inbox.connect();
      if (!res.ok) throw new Error(res.error);
      app.append(h('div', 'msg system', `Connected ${res.account} (read-only).`));
    }
    return true;
  }

  async function run({ demo = false } = {}) {
    if (!app.lock()) return; // another task is in progress
    let failed = false;
    let spokenSummary = null;
    try {
      if (demo || (await ensureConnected())) {
        app.hud.setState('thinking');
        app.setStatus('Reading your inbox', demo ? 'sample emails' : `triaging with ${app.model()}`);
        const res = await window.jarvis.inbox.brief({ model: app.model(), demo });
        if (!res.ok) throw new Error(res.error);
        await renderBriefing(res.briefing, demo);
        app.remember(briefingAsText(res.briefing));
        spokenSummary = briefingSummary(res.briefing);
      }
    } catch (err) {
      failed = true;
      app.hud.setState('error');
      app.setStatus('Inbox failed', err.message);
      app.append(h('div', 'msg error', err.message));
    } finally {
      app.unlock();
    }
    if (failed) setTimeout(() => app.idle(), 3500);
    else app.idle();
    if (spokenSummary) app.say(spokenSummary);
  }

  return { run };
}
