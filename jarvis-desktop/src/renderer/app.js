// UI controller: conversation state, transcript rendering, and mapping
// server/stream events onto HUD states.

import { createHud } from './hud.js';
import { createConfirmations } from './confirm.js';
import { createInbox } from './inbox.js';
import { parseYesNo, detectCaptureStart, isPersonalInboxCheck } from './speech-utils.mjs';
import { createCaptureCard, wordCount } from './capture-card.js';
import { createSuggestionCard } from './suggestion-card.js';
import { createMealPlanCard } from './meal-plan-card.js';
import { createVoice } from './voice.js';
import { startInfoBar } from './infobar.js';
import { startStartup } from './startup.js';
import { startDeck } from './deck.js';
import { startSpellMenu } from './spell-menu.js';
import { startHermesPanel } from './hermes-panel.js';
import { startPlanner } from './planner.js';
import { startRemindersPanel } from './reminders-panel.js';
import { createAttachments } from './attachments.js';
import { startNotes } from './notes-ui.js';
import { describe, startTitlebarTips } from './titlebar-tips.js';
import { addressSuffix, loadAddress } from './address.js';
import { startSettings } from './settings-panel.js';
import { startSetup } from './setup-wizard.js';

document.body.classList.add(`platform-${window.jarvis.platform || 'win32'}`); // lets the CSS make room for the macOS window buttons
const hud = createHud(document.getElementById('hud'));
startStartup(); // the start-up screen; ends when the server, Ollama, VoiceBox and the voice warm-up are done
startInfoBar();
startDeck();
startSpellMenu();
startHermesPanel();
startPlanner();
startRemindersPanel();
const attachments = createAttachments({ onError: (text) => addBubble('error', text) });
const inboxBtn = document.getElementById('inbox-btn');
const statusText = document.getElementById('status-text');
const statusSub = document.getElementById('status-sub');
const retryBtn = document.getElementById('retry');
const transcript = document.getElementById('transcript');
const form = document.getElementById('composer');
const input = document.getElementById('input');
const sendBtn = document.getElementById('send');
const modelSelect = document.getElementById('model');

// Once there is conversation, the rings step back a little behind it.
new MutationObserver(() => document.body.classList.toggle('has-chat', transcript.childElementCount > 0))
  .observe(transcript, { childList: true });

const THINKING_SNIPPET_CHARS = 110;
const TOKEN_KICK = 0.12;
const THOUGHT_KICK = 0.03;
const MODEL_STORAGE_KEY = 'jarvis.model';
const VOICE_STYLE_MESSAGE = {
  role: 'system',
  content: 'The user is talking to you by voice and will hear your reply spoken aloud. '
    + 'Answer in one to three short, natural sentences. '
    + 'If the answer is naturally a list (several results, options or steps), open with one short sentence that introduces it, '
    + 'then give a numbered list, one item per line ("1. Name: one short description"). '
    + 'Only the intro and the first three items are read aloud; the full list is shown on screen, so do not add a summary of the rest. '
    + 'No headings, code or links.',
};

let history = []; // [{ role, content }]
let ready = false;
let busy = false;
let turn = null; // { bubble, content, thoughts, startedAt, timer }

function setStatus(text, sub = '') {
  statusText.textContent = text;
  statusSub.textContent = sub;
}

let meetingMode = false; // a meeting recording is running: Jarvis neither listens nor speaks (voice.js)

function idleStatus() {
  if (meetingMode) {
    setStatus('Meeting mode', 'Not listening until you stop the recording');
    return;
  }
  setStatus('Online', modelSelect.value ? `model · ${modelSelect.value}` : '');
}

// ---------- model picker ----------

function storedModel() {
  try {
    return localStorage.getItem(MODEL_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function rememberModel(id) {
  try {
    localStorage.setItem(MODEL_STORAGE_KEY, id);
  } catch {
    // storage unavailable: the choice just won't survive a restart
  }
}

/** Fills the dropdown from the server; keeps the current/stored choice if still installed. */
async function loadModels() {
  const result = await window.jarvis.listModels();
  if (!result.ok) {
    statusSub.textContent = `Could not list models: ${result.error}`;
    return;
  }
  const { models, defaultModel } = result;
  const wanted = [modelSelect.value, storedModel(), defaultModel].find((id) => models.includes(id));

  modelSelect.replaceChildren(
    ...(models.length ? models : ['No models installed']).map((id) => {
      const option = document.createElement('option');
      option.value = models.length ? id : '';
      option.textContent = id;
      return option;
    }),
  );
  modelSelect.value = wanted || models[0] || '';
  modelSelect.disabled = busy || !models.length;
  if (ready && !busy) idleStatus();
}

modelSelect.addEventListener('change', () => {
  rememberModel(modelSelect.value);
  if (!busy) idleStatus();
  hud.pulse(0.7); // a little nod to acknowledge the switch
});

// Re-read the list each time the picker gets focus so newly pulled models show up.
modelSelect.addEventListener('focus', () => {
  if (!busy) loadModels();
});

function addBubble(role, text = '') {
  const bubble = document.createElement('div');
  bubble.className = `msg ${role}`;
  bubble.textContent = text;
  transcript.appendChild(bubble);
  transcript.scrollTop = transcript.scrollHeight;
  return bubble;
}

function setInputEnabled(enabled) {
  input.disabled = !enabled;
  sendBtn.disabled = !enabled;
  modelSelect.disabled = !enabled || !modelSelect.value;
  inboxBtn.disabled = !enabled;
  if (enabled) input.focus();
}

/** Claims the UI for one task (chat turn or inbox brief). @returns {boolean} false if busy */
function lock() {
  if (busy || !ready) return false;
  busy = true;
  setInputEnabled(false);
  return true;
}

function unlock() {
  busy = false;
  setInputEnabled(ready);
}

function goIdle() {
  hud.setState('idle');
  idleStatus();
}

const INPUT_MAX_HEIGHT = 160;

function autosize() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, INPUT_MAX_HEIGHT)}px`;
  input.style.overflowY = input.scrollHeight > INPUT_MAX_HEIGHT ? 'auto' : 'hidden';
}

// ---------- server status ----------

window.jarvis.onStatus(({ state, error }) => {
  if (state === 'booting') {
    hud.setState('booting');
    setStatus('Initializing…', 'starting the Jarvis server');
    retryBtn.hidden = true;
  } else if (state === 'ready') {
    ready = true;
    hud.setState('idle');
    idleStatus();
    setInputEnabled(true);
    loadModels();
    voice.start();
  } else if (state === 'offline') {
    ready = false;
    hud.setState('error');
    setStatus('Offline', error || 'Could not reach the Jarvis server');
    retryBtn.hidden = false;
    setInputEnabled(false);
  }
});

window.jarvis.onLog((line) => {
  if (!ready) statusSub.textContent = line;
});

retryBtn.addEventListener('click', () => window.jarvis.boot());

// ---------- streaming ----------

window.jarvis.onToken(({ kind, text }) => {
  if (!turn) return;
  if (kind === 'thinking') {
    turn.thoughts = (turn.thoughts + text).slice(-400);
    hud.kick(THOUGHT_KICK);
    const snippet = turn.thoughts.replace(/\s+/g, ' ').trim().slice(-THINKING_SNIPPET_CHARS);
    statusSub.textContent = snippet ? `…${snippet}` : '';
    return;
  }
  if (!turn.bubble) {
    if (!text.trim()) return; // spacing between agent steps
    hud.setState('responding');
    setStatus('Responding');
    turn.bubble = addBubble('assistant streaming');
    turn.bubbleText = '';
  }
  turn.content += text;
  turn.bubbleText += text;
  turn.bubble.textContent = turn.bubbleText;
  turn.speech.push(text); // speaks each sentence as soon as it is complete
  hud.kick(TOKEN_KICK);
  transcript.scrollTop = transcript.scrollHeight;
});

// Agent steps: each tool call shows as an activity line; text written after it
// starts a fresh bubble below, so the conversation reads in order.
window.jarvis.onTool(({ label, status }) => {
  if (!turn) return;
  if (status === 'start') {
    turn.bubble?.classList.remove('streaming');
    turn.bubble = null;
    turn.activity = addBubble('activity', `${label}…`);
    turn.activityLabel = label;
    hud.setState('thinking');
    hud.pulse(0.6);
    setStatus('Working', label);
  } else if (turn.activity) {
    turn.activity.textContent = `✓ ${label}`;
    turn.activity.classList.add('done');
    turn.activityLabel = '';
  }
});

function startThinkingClock() {
  const tick = () => {
    if (!turn || turn.bubble) return;
    const secs = Math.floor((Date.now() - turn.startedAt) / 1000);
    statusText.textContent = `${turn.activityLabel ? 'Working' : 'Thinking'}${'.'.repeat((secs % 3) + 1)}`;
    if (!turn.thoughts) statusSub.textContent = turn.activityLabel || `${secs}s`;
  };
  tick();
  return setInterval(tick, 1000);
}

/**
 * @param {string} text
 * @param {{ spoken?: boolean }} [options] spoken: the request came by voice, so ask for a short answer
 */
/** display: what the user bubble shows when it differs from what the model gets (a brain dump). */
async function send(text, { spoken = false, display } = {}) {
  voice.stopSpeaking();
  if (!lock()) return;
  const attached = attachments.take(); // files dropped/pasted since the last message go with this one
  history = [...history, { role: 'user', content: text + attached.note }];
  addBubble('user', (display ?? text) + attached.label);

  hud.setState('thinking');
  turn = {
    bubble: null,
    bubbleText: '',
    activity: null,
    activityLabel: '',
    content: '',
    thoughts: '',
    startedAt: Date.now(),
    timer: null,
    speech: voice.startReply(),
  };
  turn.timer = startThinkingClock();

  // The voice-style instruction is sent with this request only, not kept in history.
  const messages = spoken ? [VOICE_STYLE_MESSAGE, ...history] : history;
  const result = await window.jarvis.chat(messages, modelSelect.value);
  const finished = turn;
  clearInterval(finished.timer);
  turn = null;
  finished.bubble?.classList.remove('streaming');

  if (finished.content) {
    history = [...history, { role: 'assistant', content: finished.content }];
  }

  if (result.ok) finished.speech.end();
  else finished.speech.cancel();

  if (result.ok || result.aborted) {
    if (result.aborted) addBubble('error', 'Stopped.');
    // While Jarvis is still talking, the voice loop returns the HUD to idle when it finishes.
    if (!voice.speaking) goIdle();
  } else {
    hud.setState('error');
    setStatus('Something went wrong', result.error);
    addBubble('error', result.error);
    setTimeout(() => {
      if (!busy) goIdle();
    }, 3500);
  }

  unlock();
}

// ---------- input ----------

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text || busy || !ready) return;
  input.value = '';
  autosize();
  if (answerPendingConfirmation(text)) return;
  const capture = detectCaptureStart(text);
  if (capture) startCapture(capture);
  else send(text);
});

// ---------- dictation / brain dump ----------

const BRAIN_DUMP_PROMPT = (text) => [
  'Here is my brain dump, spoken and unedited:',
  '"""',
  text,
  '"""',
  'Summarize it. Start with a one or two sentence summary, then bullet points ("- ") of the key information:',
  'tasks and to-dos, dates and deadlines, people, decisions, ideas and open questions.',
  'Only include a heading that has items. Things I said "maybe" or "I was thinking" about are ideas, not decisions.',
  'Use only what I said: do not add anything, do not invent questions, and do not call any tools.',
].join('\n');

/** "brain dump" / "dictation": everything said until "got that?" goes into a card. */
function startCapture({ mode, rest }) {
  // The card exists before capture starts: a phrase that already ends it ("dictate: … got that?")
  // finishes immediately and needs somewhere to go.
  const card = createCaptureCard(mode, {
    append: (node) => {
      transcript.appendChild(node);
      transcript.scrollTop = transcript.scrollHeight;
    },
    onFinish: () => voice.finishCapture(false),
    onCancel: () => voice.finishCapture(true),
  });
  const started = voice.startCapture(mode, rest, {
    onUpdate: (text) => card.update(text),
    onEnd: ({ text, cancelled }) => finishCapture(mode, card, text, cancelled),
  });
  if (!started) {
    card.cancelled('the Mic is off');
    addBubble('error', 'Turn on the Mic to dictate or brain dump.');
    return;
  }
  hud.pulse(1.1);
}

function finishCapture(mode, card, text, cancelled) {
  goIdle();
  if (cancelled) {
    card.cancelled('discarded');
    voice.say('Discarded.');
    return;
  }
  if (!text) {
    card.cancelled('nothing heard');
    voice.say('I didn\'t catch anything.');
    return;
  }
  card.done(text);
  if (mode === 'dictation') {
    // Kept in the conversation so "email that to Sam" or "summarize it" can refer to it.
    history = [...history, { role: 'user', content: `(My dictation)\n${text}` }, { role: 'assistant', content: '(Dictation saved on screen.)' }];
    voice.say(`Got it${addressSuffix()}. ${wordCount(text)} words, on screen.`);
    // Promises in what was said ("I'll send that Friday") become reminder suggestions under the card.
    window.jarvis.scanCommitments(text).then((res) => res.ok && showSuggestions(res.suggestions)).catch(() => {});
    return;
  }
  send(BRAIN_DUMP_PROMPT(text), { display: `Brain dump · ${wordCount(text)} words`, spoken: false });
}

/** Reminder suggestion cards (main/suggestions.js): from a reply, or from a dictation. */
function showSuggestions(list) {
  for (const suggestion of list || []) {
    createSuggestionCard(suggestion, {
      append: (node) => {
        transcript.appendChild(node);
        transcript.scrollTop = transcript.scrollHeight;
      },
      remember: (text) => { history = [...history, { role: 'assistant', content: text }]; },
    });
  }
}
window.jarvis.onSuggestion(showSuggestions);

/** A "yes"/"no" while an appointment card is waiting answers the card instead of going to chat. */
function answerPendingConfirmation(text) {
  if (!confirmations.pending) return false;
  const answer = parseYesNo(text);
  if (!answer) return false;
  addBubble('user', text);
  confirmations.answer(answer);
  return true;
}

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
});

input.addEventListener('input', () => {
  autosize();
  if (!busy && ready) {
    hud.setState(input.value ? 'listening' : 'idle');
    // Each keystroke nudges the rings, like it's paying attention.
    if (input.value) hud.kick(0.04);
  }
});

window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (busy) window.jarvis.stop();
  voice.stopSpeaking();
});

// ---------- inbox ----------

const inbox = createInbox({
  hud,
  setStatus,
  // Never reset the HUD while another task owns it.
  idle: () => {
    if (!busy) goIdle();
  },
  lock,
  unlock,
  append: (node) => {
    transcript.appendChild(node);
    transcript.scrollTop = transcript.scrollHeight;
  },
  remember: (text) => {
    history = [...history, { role: 'assistant', content: text }];
  },
  model: () => modelSelect.value,
  say: (text) => voice.say(text),
});

inboxBtn.addEventListener('click', () => inbox.run());

// ---------- approvals (calendar, Monday) ----------

const confirmations = createConfirmations({
  hud,
  append: (node) => {
    transcript.appendChild(node);
    transcript.scrollTop = transcript.scrollHeight;
  },
  remember: (text) => {
    history = [...history, { role: 'assistant', content: text }];
  },
  say: (text) => voice.say(text),
});

// ---------- voice ----------

// "Jarvis, check my personal email / Gmail" runs the Gmail brief straight away. Anything else,
// including work / Outlook mail or plain "check my email", goes to the model, which picks the
// mailbox (it used to run the Gmail brief whenever "mail" was said, even "check my Outlook email").

const voice = createVoice({
  hud,
  setStatus,
  idle: () => {
    if (!busy) goIdle();
  },
  isBusy: () => busy,
  // While an approval card waits, "stop" / "never mind" answer the card rather than stopping listening.
  hasPendingCard: () => confirmations.pending,
  // Voice interruption: abandon the reply being written (same as pressing Esc).
  cancelWork: () => {
    if (busy) window.jarvis.stop();
  },
  onCommand: (text) => {
    if (answerPendingConfirmation(text)) return;
    const capture = detectCaptureStart(text);
    if (capture) startCapture(capture);
    else if (isPersonalInboxCheck(text)) inbox.run();
    else send(text, { spoken: true });
  },
  listenButton: document.getElementById('mic-btn'),
  speakButton: document.getElementById('voice-btn'),
});

// Links: every page Jarvis found for the reply, in a collapsed "Links" list under it (not read
// aloud). The pages the answer cites come first and are marked. Opening one goes through main,
// which only opens links it sent itself.
window.jarvis.onSources((sources) => {
  if (!Array.isArray(sources) || !sources.length) return;
  const box = document.createElement('details');
  box.className = 'msg sources';
  const summary = document.createElement('summary');
  summary.textContent = `Links (${sources.length})`;
  const list = document.createElement('ol');
  list.className = 'source-list';
  for (const { title, url, site, cited } of sources) {
    const item = document.createElement('li');
    if (cited) item.classList.add('cited');
    const link = document.createElement('button');
    link.type = 'button';
    link.className = 'source-link';
    const name = document.createElement('span');
    name.className = 'source-name';
    name.textContent = String(title || site);
    const address = document.createElement('span');
    address.className = 'source-url';
    address.textContent = String(url); // the direct link, in full
    link.append(name, address);
    link.addEventListener('click', () => window.jarvis.openSource(String(url)));
    item.append(link);
    list.append(item);
  }
  box.append(summary, list);
  box.addEventListener('toggle', () => { if (box.open) box.scrollIntoView({ block: 'nearest' }); });
  transcript.appendChild(box);
  transcript.scrollTop = transcript.scrollHeight;
});

// Outlook alerts (outlook-watch.js): important new mail, pulled in the background. A card per
// email; spoken unless Jarvis is on standby or busy dictating. Email text is shown, never run.
window.jarvis.onAlert((alerts) => {
  if (!Array.isArray(alerts) || !alerts.length) return;
  for (const a of alerts.slice(0, 5)) {
    const card = document.createElement('div');
    card.className = 'msg assistant card alert';
    const title = document.createElement('div');
    title.className = 'card-title';
    title.textContent = `⚑ ${String(a.from)}`;
    const subject = document.createElement('div');
    subject.className = 'confirm-event';
    subject.textContent = String(a.subject);
    const why = document.createElement('div');
    why.className = 'brief-meta';
    why.textContent = `Outlook · ${(a.reasons || []).join(' · ')}`;
    const preview = document.createElement('div');
    preview.className = 'brief-meta alert-preview';
    preview.textContent = String(a.preview || '');
    card.append(title, subject, why, preview);
    if (a.webLink) {
      const actions = document.createElement('div');
      actions.className = 'card-actions';
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'mini';
      open.textContent = 'Open in Outlook';
      open.addEventListener('click', () => window.jarvis.openExternal(String(a.webLink)));
      actions.append(open);
      card.append(actions);
    }
    transcript.appendChild(card);
  }
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(1.0);
  if (voice.standingBy || voice.capturing || busy) return;
  const first = alerts[0];
  voice.say(alerts.length === 1
    ? `Sir, an important email from ${first.from}: ${first.subject}.`
    : `Sir, ${alerts.length} important emails, from ${[...new Set(alerts.map((a) => a.from))].slice(0, 3).join(', ')}.`);
});

// Meeting prep (main/meeting-prep.js): about ten minutes before an Outlook meeting, what Jarvis knows about it.
// Everything shown came from Outlook or the knowledge graph, so it is set as text only; spoken like an
// alert (not on standby, while dictating or while busy).
window.jarvis.onMeetingPrep((prep) => {
  if (!prep?.title) return;
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  const card = document.createElement('div');
  card.className = 'msg assistant card prep';
  card.append(el('div', 'card-title', `📅 In ${Number(prep.minutes) || 0} min: ${String(prep.title)}`),
    el('div', 'confirm-event', [prep.time, prep.location].filter(Boolean).join(' · ')));
  if (prep.people?.length) card.append(el('div', 'brief-meta', `With ${prep.people.join(', ')}`));
  const section = (heading, lines) => {
    if (lines.length) card.append(el('div', 'brief-meta prep-heading', heading), ...lines.map((line) => el('div', 'brief-meta prep-line', line)));
  };
  const related = (prep.related || []).map((r) => `${r.kind}: ${r.name}${r.when ? ` (${r.when})` : ''}`);
  const mail = (prep.mail || []).map((m) => `${m.from}: ${m.subject} (${m.when})`);
  section('From your knowledge', related);
  section('Recent mail from them', mail);
  if (prep.relatedError) card.append(el('div', 'brief-meta', `Knowledge graph unavailable (${prep.relatedError})`));
  else if (!related.length && !mail.length) card.append(el('div', 'brief-meta', 'Nothing else found on this one.'));
  const links = [['Join Teams meeting', prep.joinUrl], ['Open in Outlook', prep.webLink]].filter(([, url]) => url);
  if (links.length) {
    const actions = el('div', 'card-actions', '');
    for (const [label, url] of links) {
      const button = el('button', 'mini', label);
      button.type = 'button';
      button.addEventListener('click', () => window.jarvis.openExternal(String(url)));
      actions.append(button);
    }
    card.append(actions);
  }
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(0.9);
  if (!voice.standingBy && !voice.capturing && !busy && prep.spoken) voice.say(String(prep.spoken));
});

// Email reply draft (main/draft-tools.js): the whole draft is shown as text with two buttons the user
// presses. Jarvis never sends mail; Open in mail app only fills in a new message in their own mail app.
window.jarvis.onDraft((draft) => {
  if (typeof draft?.body !== 'string') return;
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  };
  const card = document.createElement('div');
  card.className = 'msg assistant card draft';
  card.append(el('div', 'card-title', '✉ Draft reply (not sent)'));
  if (draft.to?.length) card.append(el('div', 'brief-meta', `To: ${draft.to.join(', ')}`));
  if (draft.subject) card.append(el('div', 'brief-meta', `Subject: ${draft.subject}`));
  card.append(el('div', 'draft-body', draft.body));
  const actions = el('div', 'card-actions', '');
  const copy = el('button', 'mini primary', 'Copy');
  copy.type = 'button';
  copy.addEventListener('click', async () => {
    const res = await window.jarvis.copyText(draft.body);
    copy.textContent = res.ok ? 'Copied' : 'Copy failed';
  });
  actions.append(copy);
  if (draft.canOpen) {
    const open = el('button', 'mini', 'Open in mail app');
    open.type = 'button';
    open.addEventListener('click', async () => {
      const res = await window.jarvis.openDraft(draft.id);
      if (!res.ok) open.textContent = res.error;
    });
    actions.append(open);
  } else {
    actions.append(el('span', 'brief-meta', 'Too long for a mail link: use Copy.'));
  }
  card.append(actions);
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(0.7);
});

// Meal plan (main/meal-plan.js): recipe names are web text, drawn with textContent only (renderer/meal-plan-card.js).
window.jarvis.onMealPlan((plan) => {
  const card = createMealPlanCard(plan, { openSource: (url) => window.jarvis.openSource(url) });
  if (!card) return;
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(0.7);
});

// Monday Pulse (main/monday-pulse.js): the weekday startup scan of the "Creative Requests - Jeff
// Managing" group on the Creative Projects board. monday.com text is shown, never interpreted.
window.jarvis.onMondayPulse((pulse) => {
  if (!pulse?.counts) return;
  const counts = pulse.counts;
  const card = document.createElement('div');
  card.className = 'msg assistant card pulse';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = counts.need_attention
    ? `📋 Monday Pulse — ${counts.need_attention} need${counts.need_attention === 1 ? 's' : ''} attention`
    : '📋 Monday Pulse — nothing urgent';
  const where = document.createElement('div');
  where.className = 'brief-meta';
  where.textContent = [
    `${pulse.board?.name || 'Board'} › ${pulse.group?.title || 'group'}`,
    `${counts.open} open`,
    `${counts.overdue} overdue`,
    `${counts.today} due today`,
    `${counts.stagnant} stale`,
  ].join(' · ');
  card.append(title, where);

  const attention = (pulse.tasks || [])
    .filter((t) => t.priority === 'critical' || t.priority === 'high')
    .slice(0, 6);
  for (const task of attention) {
    const tone = task.priority === 'critical' ? 'now' : 'soon';
    const row = document.createElement('div');
    row.className = `brief-item p-${tone}`;
    const top = document.createElement('div');
    top.className = 'brief-top';
    const chip = document.createElement('span');
    chip.className = `chip p-${tone}`;
    chip.textContent = String(task.priority);
    const name = document.createElement('span');
    name.className = 'brief-title';
    name.textContent = String(task.name);
    top.append(chip, name);
    const meta = document.createElement('div');
    meta.className = 'brief-meta';
    meta.textContent = [task.due_label, task.age_label, (task.assignees || []).join(', ')].filter(Boolean).join(' · ');
    row.append(top, meta);
    card.append(row);
  }
  if (counts.need_attention > attention.length) {
    const more = document.createElement('div');
    more.className = 'brief-meta';
    more.textContent = `and ${counts.need_attention - attention.length} more in the full summary`;
    card.append(more);
  }

  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Full summary';
  const body = document.createElement('div');
  body.className = 'card-body';
  body.textContent = String(pulse.text || '');
  details.append(summary, body);
  card.append(details);

  if (pulse.board?.url) {
    const actions = document.createElement('div');
    actions.className = 'card-actions';
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'mini';
    open.textContent = 'Open board';
    open.addEventListener('click', () => window.jarvis.openExternal(String(pulse.board.url)));
    actions.append(open);
    card.append(actions);
  }
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(0.7);
});

// Background problems from integrations (e.g. a Clockify timer that could not start) as a chat line.
// A reminder came due (main/reminders.js): a card with Done / Snooze, and Jarvis says it.
// "Snooze" is 10 minutes; for longer, say "snooze it an hour" / "remind me again tonight".
const SNOOZE_CHOICES = [['Snooze 10 min', 10], ['1 hour', 60]];

// Daily spoken update (daily-update.js): a card with the lines, spoken, then an offer of the full brief.
window.jarvis.onDailyUpdate((update) => {
  if (!update?.spoken) return;
  const card = document.createElement('div');
  card.className = 'msg assistant card';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = '☀ Daily update';
  card.append(title);
  for (const { label, text } of update.lines || []) {
    const row = document.createElement('div');
    row.className = 'brief-meta';
    row.textContent = `${label}: ${text}`;
    card.append(row);
  }
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const brief = document.createElement('button');
  brief.textContent = 'Full brief';
  brief.addEventListener('click', () => { brief.disabled = true; send('brief me'); });
  actions.append(brief);
  card.append(actions);
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  history = [...history, { role: 'assistant', content: `${update.spoken} (If the user says yes, run the daily_brief tool.)` }];
  hud.pulse(0.9);
  voice.say(update.spoken);
});

window.jarvis.onReminderDue(({ id, text, late, note } = {}) => {
  if (typeof id !== 'string') return;
  const card = document.createElement('div');
  card.className = 'msg assistant card alert';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = late ? '⏰ Missed reminder' : '⏰ Reminder';
  const body = document.createElement('div');
  body.className = 'confirm-event';
  body.textContent = String(text);
  if (note) { // a repeating reminder: "Repeats …; next after this: …"
    const line = document.createElement('div');
    line.className = 'card-note';
    line.textContent = String(note);
    body.append(line);
  }
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const settle = async (action, minutes, label) => {
    actions.remove();
    const res = await window.jarvis.reminders.update(id, action, minutes);
    title.textContent = res.ok ? label : `⏰ Reminder: ${res.error}`;
  };
  const make = (label, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'mini';
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  };
  actions.append(make('Done', () => settle('done', undefined, '✓ Done')));
  for (const [label, minutes] of SNOOZE_CHOICES) {
    actions.append(make(label, () => settle('snooze', minutes, `Snoozed ${minutes >= 60 ? `${minutes / 60} h` : `${minutes} min`}`)));
  }
  card.append(title, body, actions);
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
  hud.pulse(1.0);
  if (voice.capturing || busy) return; // dictation or a reply in progress: the card and notification are enough
  voice.say(`${late ? 'You missed a reminder' : 'Reminder'}${addressSuffix()}: ${String(text)}.`);
});

// Daily reflection: suggestions from recent conversations wait for the user. "Review" shows the
// approval card (main/reflection.js); nothing is remembered without approving that card.
window.jarvis.onReflection(({ count } = {}) => {
  const n = Number(count) || 0;
  if (!n) return;
  const card = document.createElement('div');
  card.className = 'msg assistant card';
  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = `I picked up ${n} thing${n === 1 ? '' : 's'} about you from our recent conversations.`;
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  const review = document.createElement('button');
  review.type = 'button';
  review.className = 'mini';
  review.textContent = 'Review';
  const later = document.createElement('button');
  later.type = 'button';
  later.className = 'mini';
  later.textContent = 'Not now';
  const discard = document.createElement('button');
  discard.type = 'button';
  discard.className = 'mini';
  discard.textContent = 'Discard';
  const close = (text) => {
    actions.remove();
    if (text) title.textContent = text;
  };
  review.addEventListener('click', () => {
    close();
    window.jarvis.reviewReflection().catch((err) => addBubble('error', err.message));
  });
  later.addEventListener('click', () => close('Okay. Ask "what did you learn?" whenever you want to review them.'));
  discard.addEventListener('click', () => {
    close('Discarded those suggestions.');
    window.jarvis.dismissReflection().catch(() => {});
  });
  actions.append(review, later, discard);
  card.append(title, actions);
  transcript.appendChild(card);
  transcript.scrollTop = transcript.scrollHeight;
});

// A request that came from the paired phone (telegram.js): shown with a "phone" tag and kept in the chat history.
window.jarvis.onPhoneTurn(({ user, reply }) => {
  const tag = document.createElement('span');
  tag.className = 'phone-tag';
  tag.textContent = 'phone';
  addBubble('user', user).prepend(tag);
  addBubble('assistant', reply);
  history = [...history, { role: 'user', content: user }, { role: 'assistant', content: reply }];
});

const SERVICE_BUTTONS = { voicebox: 'Start VoiceBox', neo4j: 'Start Neo4j Desktop' }; // health.js START_BUTTONS keys
window.jarvis.onNotice((notice) => {
  if (!notice?.text) return;
  const bubble = addBubble('error', String(notice.text));
  const label = SERVICE_BUTTONS[notice.action];
  if (!label || !bubble) return;
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.addEventListener('click', async () => {
    button.disabled = true;
    const res = await window.jarvis.startService(notice.action).catch((err) => ({ ok: false, error: err.message }));
    button.textContent = res.ok ? 'Opened' : `Could not open: ${res.error}`;
  });
  bubble.append(button);
});

// Outlook connection problems (expired sign-in, setup missing) are shown once each.
window.jarvis.onOutlookStatus((status) => {
  if (status && status.ok === false && status.code !== 'THROTTLED') addBubble('error', `Outlook: ${String(status.error)}`);
});

// Desktop widget toggle (title bar). Voice ("show the overlay") goes through the overlay_toggle tool;
// either way main reports the new state back here.
const widgetBtn = document.getElementById('widget-btn');
const drawWidgetBtn = (visible) => {
  widgetBtn.setAttribute('aria-pressed', String(Boolean(visible)));
  describe(widgetBtn, visible ? 'Widget on' : 'Widget off', visible ? 'The always-on-top tracking widget is showing. Click to hide it.' : 'Show the always-on-top tracking widget.', 'Widget');
};
widgetBtn.addEventListener('click', async () => {
  const res = await window.jarvis.widget.set(widgetBtn.getAttribute('aria-pressed') !== 'true');
  if (res.ok) drawWidgetBtn(res.visible);
});
window.jarvis.onWidget(({ visible }) => drawWidgetBtn(visible));
window.jarvis.widget.state().then((res) => res.ok && drawWidgetBtn(res.visible));

// Unload: frees the GPU memory of the model selected in the picker; main answers with one line.
const unloadBtn = document.getElementById('unload-btn');
unloadBtn.addEventListener('click', async () => {
  unloadBtn.disabled = true;
  const res = await window.jarvis.unloadModel(modelSelect.value);
  addBubble(res.ok ? 'assistant' : 'error', res.ok ? res.message : res.error);
  unloadBtn.disabled = false;
});

// Focus mode toggle (title bar). The HUD stops drawing in focus mode and while the window can't be seen.
const focusBtn = document.getElementById('focus-btn');
const drawFocusBtn = (on) => {
  focusBtn.setAttribute('aria-pressed', String(Boolean(on)));
  describe(focusBtn, on ? 'Focus mode on' : 'Focus mode off', on ? 'GPU freed and rings paused. Click to resume.' : 'Free the GPU and pause the rings and background work.', 'Focus');
  hud.setPaused('focus', Boolean(on));
};
focusBtn.addEventListener('click', async () => {
  const res = await window.jarvis.focus.set(focusBtn.getAttribute('aria-pressed') !== 'true');
  if (res.ok) drawFocusBtn(res.on);
});
window.jarvis.onFocus(({ on }) => drawFocusBtn(on));
window.jarvis.focus.state().then((res) => res.ok && drawFocusBtn(res.on));
window.jarvis.onWindowVisible(({ visible }) => hud.setPaused('hidden', !visible));
document.addEventListener('visibilitychange', () => hud.setPaused('page', document.hidden));

// Performance overlay toggle (title bar); the tray item and voice report back through the same event.
const perfBtn = document.getElementById('perf-btn');
const drawPerfBtn = (visible) => {
  perfBtn.setAttribute('aria-pressed', String(Boolean(visible)));
  describe(perfBtn, visible ? 'Stats on' : 'Stats off', visible ? 'The FPS, CPU, GPU and RAM overlay is showing. Click to hide it.' : 'Show the FPS, CPU, GPU and RAM overlay.', 'Stats');
};
perfBtn.addEventListener('click', async () => {
  const res = await window.jarvis.perfWidget.set(perfBtn.getAttribute('aria-pressed') !== 'true');
  if (res.ok) drawPerfBtn(res.visible);
});
window.jarvis.onPerfWidget(({ visible }) => drawPerfBtn(visible));
window.jarvis.perfWidget.state().then((res) => res.ok && drawPerfBtn(res.visible));

startTitlebarTips();
loadAddress();
const settingsUi = startSettings({ button: document.getElementById('settings-btn'), speak: (text) => voice.say(text), onRunSetup: () => setupWizard.show() });
const setupWizard = startSetup({ openSettings: (section, id) => settingsUi.openSection(section, id) });
setupWizard.startIfNeeded(); // only on a fresh install

// Meeting notes: recorders for main, plus the Notes button / red-dot indicator in the title bar.
startNotes();
window.jarvis.onMeetingMode(({ on } = {}) => {
  meetingMode = Boolean(on);
  voice.setMeetingMode(meetingMode);
  if (!meetingMode) voice.say('Meeting mode off. Processing your notes.'); // main also wrote the chat line; spoken only if the voice is on
});

// Recipe timers (desktop.js) ring here: a chat line, a HUD pulse and speech.
window.jarvis.onTimer(({ label }) => {
  addBubble('assistant', `⏰ ${label} is done.`);
  hud.pulse(0.9);
  voice.say(`Sir, your ${label} is done.`);
});

window.jarvis.boot();
