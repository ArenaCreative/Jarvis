'use strict';

// Telegram phone link: the user's own bot, long polling only (outbound HTTPS, no port, no webhook).
// Only the paired owner (numeric from.id + private chat id) is ever answered or written to; every
// other update is ignored silently. Text is sent as plain text (no parse_mode), so nothing in an
// email or web page can inject formatting or links. The bot token is never logged.
//
// Deliberately small: plain fetch, an allowlist of Bot API methods, no dependency.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { MODES, normalizeMode, voiceWanted } = require('./telegram-voice');

const API = 'https://api.telegram.org';
// Nothing else can be called, whatever the caller asks for (like READ_ENDPOINTS in dropbox.js).
const METHODS = new Set(['getUpdates', 'sendMessage', 'editMessageText', 'editMessageReplyMarkup', 'answerCallbackQuery', 'getFile', 'sendChatAction', 'sendVoice']);
// A voice reply whose full text fits a caption (Telegram's limit is 1024) is ONE bubble: the note with
// the text as caption, sent once the audio is ready. 0 = always text first, then the note.
const SINGLE_BUBBLE_MAX_CHARS = 1024;
const SINGLE_BUBBLE_WAIT_MS = 20_000; // past this the text goes out alone, so a slow VoiceBox never holds it back
const ALLOWED_UPDATES = ['message', 'callback_query'];
const POLL_TIMEOUT_S = 50;
const REQUEST_TIMEOUT_MS = (POLL_TIMEOUT_S + 15) * 1000;
const BACKOFF_FIRST_MS = 2000;
const BACKOFF_MAX_MS = 60_000;
const MAX_TEXT = 4000; // Telegram's limit is 4096
const MAX_QUEUE = 3;
const MAX_FILE_BYTES = 20 * 1024 * 1024; // the Bot API's own download limit
const CODE_TTL_MS = 10 * 60_000;
const MAX_BAD_ATTEMPTS = 5;
const BAD_WINDOW_MS = 10 * 60_000;
const SNOOZE_MINUTES = 10;
const TYPING_EVERY_MS = 4000;
const BUSY_RECHECK_MS = 1000;
const MAX_UNDOS = 20;
const NOTIFY_KINDS = ['reminders', 'outlook', 'meetings', 'bills', 'notices'];
const CALLBACK = /^(ap|cx|un|rd|rs|br|sg|sx):[\w-]{1,64}$/;
const FILE_PATH = /^[\w./-]{1,200}$/;

/** Splits at line breaks where possible, never over `max` characters. */
function splitText(text, max = MAX_TEXT) {
  const parts = [];
  let rest = String(text || '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  parts.push(rest);
  return parts.filter((p) => p.trim());
}

/** "22:00-07:00" → true while the local clock is inside it (the range may cross midnight). */
function inQuietHours(range, date = new Date()) {
  const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(String(range || ''));
  if (!m) return false;
  const from = Number(m[1]) * 60 + Number(m[2]);
  const to = Number(m[3]) * 60 + Number(m[4]);
  const now = date.getHours() * 60 + date.getMinutes();
  if (from === to) return false;
  return from < to ? now >= from && now < to : now >= from || now < to;
}

const approveKeys = (id) => [[{ text: 'Approve', callback_data: `ap:${id}` }, { text: 'Cancel', callback_data: `cx:${id}` }]];
const undoKeys = (id) => [[{ text: 'Undo', callback_data: `un:${id}` }]];
const sleepMs = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

/**
 * @param {object} deps
 * @param {() => string} deps.token            TELEGRAM_BOT_TOKEN
 * @param {() => { enabled: boolean, notify: string[], quietHours: string }} deps.settings
 * @param {string} deps.storeFile              telegram.json ({ owner, offset })
 * @param {{ confirm(id: string): Promise<object>, cancel(id: string): void, undo(id: string): Promise<object> }} deps.actions
 * @param {{ done(id: string): unknown, snooze(id: string, o: object): unknown }} deps.reminders
 * @param {(o: { text: string, signal: AbortSignal }) => Promise<{ reply: string, links?: {title: string, url: string}[], aborted?: boolean }>} deps.onRequest
 * @param {(o: { bytes: Buffer, ext: string, signal: AbortSignal }) => Promise<string>} deps.transcribe
 * @param {(text: string) => 'yes'|'no'|null} deps.parseYesNo
 * @param {() => boolean} deps.isBusy          the PC (or a phone request) is working
 * @param {() => void} deps.stopCurrent        aborts the request in flight
 * @param {(id: string, outcome: object) => void} [deps.onAnswered]  a card was answered from the phone
 * @param {(kind: 'sg'|'sx', id: string) => { ok: boolean, line: string }} [deps.suggestion]  Remind me / No thanks on a reminder suggestion (suggestions.js)
 * @param {(billId: string) => string} [deps.billRemind]  proposes the reminder card for a bill (money.js); returns the toast text
 * @param {(o: { text: string, signal: AbortSignal }) => Promise<{ bytes: Buffer, duration: number } | null>} [deps.makeVoice]  telegram-voice.js; null = nothing to say
 * @param {() => Promise<string>} [deps.stopNotes]  /stopnotes: ends a meeting recording (meeting-notes.js); returns the reply
 * @param {(text: string) => void} [deps.notice]
 */
function createTelegram(deps) {
  const {
    fetchImpl = fetch, sleep = sleepMs, now = Date.now, random = crypto.randomInt, notice = () => {},
  } = deps;
  const scrub = (text) => {
    const token = deps.token();
    return token ? String(text).split(token).join('[token]') : String(text);
  };
  const warn = (msg) => console.warn(`telegram: ${scrub(msg)}`);

  let state = readState();
  let controller = null;
  let pairing = null; // { code, expiresAt }
  let badAttempts = []; // times
  let lastNotice = '';
  let working = null; // AbortController of the phone request in flight
  let stoppedByUser = false;
  let draining = false;
  let authFailed = false;
  const queue = [];
  const cards = new Map(); // approval id → { messageId, text, timer }
  const undos = new Map(); // approval id → { messageId, text }

  function readState() {
    try {
      const raw = JSON.parse(fs.readFileSync(deps.storeFile, 'utf8'));
      const o = raw.owner;
      const owner = o && Number.isSafeInteger(o.userId) && Number.isSafeInteger(o.chatId) ? { userId: o.userId, chatId: o.chatId } : null;
      return { owner, offset: Number.isSafeInteger(raw.offset) ? raw.offset : 0, voice: MODES.includes(raw.voice) ? raw.voice : null };
    } catch {
      return { owner: null, offset: 0, voice: null };
    }
  }

  function saveState() {
    fs.mkdirSync(path.dirname(deps.storeFile), { recursive: true });
    const tmp = `${deps.storeFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, deps.storeFile);
  }

  const enabled = () => Boolean(deps.settings().enabled && deps.token());

  async function api(method, body, signal) {
    if (!METHODS.has(method)) throw new Error(`Telegram method not allowed: ${method}`);
    const isForm = body instanceof FormData; // sendVoice: multipart, fetch sets the boundary header itself
    const res = await fetchImpl(`${API}/bot${deps.token()}/${method}`, {
      method: 'POST',
      headers: isForm ? undefined : { 'Content-Type': 'application/json' },
      body: isForm ? body : JSON.stringify(body || {}),
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])]),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.ok) {
      const err = new Error(scrub(`Telegram ${method}: ${json.description || `HTTP ${res.status}`}`));
      err.code = json.error_code || res.status;
      throw err;
    }
    return json.result;
  }

  async function download(filePath, signal) {
    if (!FILE_PATH.test(filePath) || filePath.includes('..')) throw new Error('Unexpected file path from Telegram.');
    const res = await fetchImpl(`${API}/file/bot${deps.token()}/${filePath}`, {
      signal: AbortSignal.any([AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]),
    });
    if (!res.ok) throw new Error(`Telegram file download failed (HTTP ${res.status}).`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (bytes.length > MAX_FILE_BYTES) throw new Error('That file is too large.');
    return bytes;
  }

  /** Sends plain text to the owner (split at 4000); the keyboard goes on the last piece. Returns the last message. */
  async function say(text, keyboard, chatId = state.owner?.chatId) {
    if (!chatId) return null;
    const parts = splitText(text);
    let last = null;
    for (const [i, part] of parts.entries()) {
      const body = { chat_id: chatId, text: part };
      if (keyboard && i === parts.length - 1) body.reply_markup = { inline_keyboard: keyboard };
      last = { message: await api('sendMessage', body), text: part };
    }
    return last;
  }

  const sayQuiet = (text, keyboard) => say(text, keyboard).catch((err) => warn(err.message));

  /** The phone's /voice choice wins over settings.json "telegram.voice"; both default to "auto". */
  const voiceMode = () => normalizeMode(state.voice ?? deps.settings().voice);

  /** Uploads one voice note to the paired owner chat (never another chat). */
  function sendVoiceNote({ bytes, duration }, { caption, replyTo } = {}) {
    const form = new FormData();
    form.set('chat_id', String(state.owner.chatId));
    form.set('voice', new Blob([bytes], { type: 'audio/ogg' }), 'voice.ogg');
    form.set('duration', String(duration));
    if (caption) form.set('caption', caption);
    if (replyTo) form.set('reply_parameters', JSON.stringify({ message_id: replyTo, allow_sending_without_reply: true }));
    return api('sendVoice', form);
  }

  async function edit(messageId, text, keyboard = []) {
    const body = { chat_id: state.owner.chatId, message_id: messageId, text: text.slice(0, MAX_TEXT), reply_markup: { inline_keyboard: keyboard } };
    await api('editMessageText', body).catch((err) => warn(err.message));
  }

  // ---------- pairing ----------

  function createPairingCode() {
    if (!deps.token()) throw new Error('No Telegram bot token yet. Put TELEGRAM_BOT_TOKEN in the desktop .env first.');
    if (!deps.settings().enabled) throw new Error('Telegram is switched off in settings.json.');
    if (state.owner) throw new Error('A phone is already paired. Unpair it first.');
    pairing = { code: String(random(0, 1_000_000)).padStart(6, '0'), expiresAt: now() + CODE_TTL_MS };
    start();
    return { code: pairing.code, minutes: CODE_TTL_MS / 60_000 };
  }

  function locked() {
    badAttempts = badAttempts.filter((t) => now() - t < BAD_WINDOW_MS);
    return badAttempts.length >= MAX_BAD_ATTEMPTS;
  }

  async function tryPair(message, text) {
    if (message.chat?.type !== 'private' || !Number.isSafeInteger(message.from?.id)) return;
    const given = /^\/start(?:@\w+)?\s+(\d{6})$/.exec(text)?.[1];
    if (!given || locked()) return; // silent: the sender learns nothing
    const ok = pairing && now() < pairing.expiresAt
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(pairing.code));
    if (!ok) {
      badAttempts.push(now());
      return;
    }
    state = { ...state, owner: { userId: message.from.id, chatId: message.chat.id } };
    pairing = null;
    badAttempts = [];
    saveState();
    notice('Phone paired with Telegram.');
    await say('Paired. Send me a message, or say /status. /unpair removes this phone.').catch((err) => warn(err.message));
  }

  async function unpair() {
    if (!state.owner) return false;
    const chatId = state.owner.chatId;
    for (const entry of cards.values()) clearTimeout(entry.timer);
    cards.clear();
    undos.clear();
    queue.length = 0;
    state = { ...state, owner: null };
    saveState();
    await say('Unpaired. This bot will not answer you any more.', undefined, chatId).catch((err) => warn(err.message));
    return true;
  }

  // ---------- approval cards ----------

  /** Called with every `jarvis:confirm` payload: the same card, answerable from the phone. */
  function mirrorConfirm({ id, heading, title, details = [], choices = [], ttlMs }) {
    if (!state.owner || !enabled()) return Promise.resolve();
    return (async () => {
      // Checkboxes: approving from the phone uses the ticked defaults shown here.
      const boxes = choices.map((c) => `${c.checked ? '[x]' : '[ ]'} ${c.label}`);
      const text = [heading, title, '', ...details, ...boxes].join('\n');
      const sent = await say(text, approveKeys(id));
      if (!sent) return;
      const timer = setTimeout(() => resolveCard(id, 'Expired.'), (ttlMs || 120_000) + 1000);
      timer.unref?.();
      cards.set(id, { messageId: sent.message.message_id, text: sent.text, timer });
    })().catch((err) => warn(err.message));
  }

  /** Edits the phone message of a card to its outcome and drops its buttons (or shows Undo). */
  async function resolveCard(id, line, keyboard = []) {
    const card = cards.get(id);
    if (!card) return;
    cards.delete(id);
    clearTimeout(card.timer);
    const joined = `${card.text}\n\n${line}`;
    const text = joined.length <= MAX_TEXT ? joined : line;
    if (keyboard.length) {
      undos.set(id, { messageId: card.messageId, text });
      while (undos.size > MAX_UNDOS) undos.delete(undos.keys().next().value);
    }
    await edit(card.messageId, text, keyboard);
  }

  /** The card was answered on the PC: update the phone message too. */
  function answeredOnPc(id, { line, canUndo = false }) {
    return resolveCard(id, line, canUndo ? undoKeys(id) : []);
  }

  async function approve(id) {
    if (!cards.has(id)) return 'Already answered or expired.';
    try {
      const res = await deps.actions.confirm(id);
      const extra = res.text ? `\n${String(res.text).slice(0, 3000)}` : '';
      await resolveCard(id, `Done: ${res.doneTitle || 'approved'}${extra}`, res.canUndo ? undoKeys(id) : []);
      deps.onAnswered?.(id, { kind: 'done', ...res });
      return 'Done';
    } catch (err) {
      await resolveCard(id, /expired/i.test(err.message) ? 'Expired.' : `Failed: ${err.message}`);
      deps.onAnswered?.(id, { kind: 'closed' });
      return 'Not done';
    }
  }

  async function decline(id) {
    if (!cards.has(id)) return 'Already answered or expired.';
    deps.actions.cancel(id);
    await resolveCard(id, 'Cancelled.');
    deps.onAnswered?.(id, { kind: 'cancelled' });
    return 'Cancelled';
  }

  async function undo(id) {
    const entry = undos.get(id);
    if (!entry) return 'Nothing to undo.';
    undos.delete(id);
    try {
      const res = await deps.actions.undo(id);
      await edit(entry.messageId, `${entry.text}\n\n${res.undoneTitle || 'Undone'}`);
      return 'Undone';
    } catch (err) {
      await edit(entry.messageId, `${entry.text}\n\nUndo failed: ${err.message}`);
      return 'Undo failed';
    }
  }

  // ---------- updates ----------

  const isOwner = (from, chat) => Boolean(state.owner && from?.id === state.owner.userId && chat?.id === state.owner.chatId && chat.type === 'private');

  async function handleUpdate(update) {
    if (update.message) return onMessage(update.message);
    if (update.callback_query) return onCallback(update.callback_query);
    return undefined;
  }

  async function onMessage(message) {
    const text = typeof message.text === 'string' ? message.text.trim() : '';
    if (!state.owner) return tryPair(message, text);
    if (!isOwner(message.from, message.chat)) return undefined; // strangers, groups: silence
    if (text.startsWith('/')) return command(text);
    if (message.voice || message.audio) return voiceNote(message.voice || message.audio);
    if (!text) return undefined;
    const newest = [...cards.keys()].at(-1);
    const answer = newest ? deps.parseYesNo(text) : null;
    if (answer) {
      await (answer === 'yes' ? approve(newest) : decline(newest));
      return undefined;
    }
    return enqueue(text);
  }

  async function command(text) {
    const name = text.split(/[\s@]/)[0].toLowerCase();
    if (name === '/status') {
      const busy = deps.isBusy() || Boolean(working);
      const lines = [busy ? 'Working on a request.' : 'Idle.'];
      if (queue.length) lines.push(`${queue.length} waiting.`);
      lines.push(lastNotice ? `Latest notice: ${lastNotice}` : 'No notices yet.');
      return sayQuiet(lines.join('\n'));
    }
    if (name === '/stop') {
      stoppedByUser = true;
      queue.length = 0;
      working?.abort();
      deps.stopCurrent();
      return sayQuiet('Stopped.');
    }
    if (name === '/voice') {
      const arg = text.split(/\s+/)[1]?.toLowerCase();
      if (!arg) return sayQuiet(`Voice replies: ${voiceMode()}. Use /voice on, /voice off or /voice auto.`);
      if (!MODES.includes(arg)) return sayQuiet('Use /voice on, /voice off or /voice auto.');
      state = { ...state, voice: arg };
      saveState();
      return sayQuiet(`Voice replies: ${arg}.`);
    }
    if (name === '/stopnotes') return sayQuiet(deps.stopNotes ? await deps.stopNotes() : 'Meeting notes are not available.');
    if (name === '/unpair') return unpair();
    if (name === '/start') return sayQuiet('Already paired.');
    return sayQuiet('Commands: /status, /stop, /voice, /stopnotes, /unpair.');
  }

  async function onCallback(query) {
    const ownerOnly = state.owner && query.from?.id === state.owner.userId
      && query.message?.chat?.id === state.owner.chatId && query.message.chat.type === 'private';
    if (!ownerOnly) return undefined; // no answer at all
    const match = typeof query.data === 'string' ? CALLBACK.exec(query.data) : null;
    let reply = 'Not recognised';
    if (match) {
      const [kind, id] = match[0].split(':');
      if (kind === 'ap') reply = await approve(id);
      else if (kind === 'cx') reply = await decline(id);
      else if (kind === 'un') reply = await undo(id);
      else if (kind === 'br') reply = billReminderButton(id);
      else if (kind === 'sg' || kind === 'sx') reply = await suggestionButton(kind, id, query.message);
      else reply = await reminderButton(kind, id, query.message);
    }
    return api('answerCallbackQuery', { callback_query_id: query.id, text: reply.slice(0, 150) }).catch((err) => warn(err.message));
  }

  /** "Remind me 3 days before" on a bill message: shows the normal reminder approval card (here and on the phone). */
  function billReminderButton(id) {
    try {
      return deps.billRemind ? deps.billRemind(id) : 'Not available';
    } catch (err) {
      return err.message;
    }
  }

  /** "Remind me" (sg) / "No thanks" (sx) on a commitment suggestion (suggestions.js); the message becomes the result line. */
  async function suggestionButton(kind, id, message) {
    try {
      const { line } = deps.suggestion ? deps.suggestion(kind, id) : { ok: false, line: 'Not available' };
      if (message?.message_id) await edit(message.message_id, `${message.text || 'Reminder suggestion'}\n\n${line}`);
      return line;
    } catch (err) {
      return err.message;
    }
  }

  /** The reminder offers a request caught (commitments.js): one message each, with Remind me / No thanks. */
  async function sendSuggestions(list) {
    for (const s of (list || []).slice(0, 3)) {
      const keys = [[{ text: 'Remind me', callback_data: `sg:${s.id}` }, { text: 'No thanks', callback_data: `sx:${s.id}` }]];
      if (!CALLBACK.test(`sg:${s.id}`)) continue;
      await sayQuiet(s.line, keys).catch((err) => warn(err.message));
    }
  }

  async function reminderButton(kind, id, message) {
    try {
      if (kind === 'rd') deps.reminders.done(id);
      else deps.reminders.snooze(id, { minutes: SNOOZE_MINUTES });
      const line = kind === 'rd' ? 'Done.' : `Snoozed ${SNOOZE_MINUTES} minutes.`;
      await edit(message.message_id, `${message.text || 'Reminder'}\n\n${line}`);
      return line;
    } catch (err) {
      return err.message;
    }
  }

  // ---------- phone requests ----------

  async function voiceNote(file) {
    if (!file?.file_id || typeof file.file_id !== 'string') return undefined;
    if (file.file_size > MAX_FILE_BYTES) return sayQuiet('That voice note is too large (20 MB at most).');
    try {
      const info = await api('getFile', { file_id: file.file_id });
      const ext = path.extname(String(info.file_path || '')).slice(1).toLowerCase() || 'ogg';
      const bytes = await download(String(info.file_path || ''));
      const text = (await deps.transcribe({ bytes, ext, signal: AbortSignal.timeout(10 * 60_000) })).trim();
      if (!text) return sayQuiet('I could not hear any words in that voice note.');
      await sayQuiet(`Heard: "${text}"`);
      return enqueue(text, true);
    } catch (err) {
      return sayQuiet(`I could not read that voice note: ${err.message}`);
    }
  }

  function enqueue(text, viaVoice = false) {
    if (queue.length >= MAX_QUEUE) return sayQuiet('Too many requests are waiting. Try again in a moment.');
    const wait = Boolean(working) || deps.isBusy() || queue.length > 0 || draining;
    queue.push({ text, viaVoice });
    if (wait) sayQuiet('Busy, I\'ll do this next.');
    return drain();
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        while (deps.isBusy() && queue.length) await sleep(BUSY_RECHECK_MS);
        const item = queue.shift();
        if (item) await runOne(item);
      }
    } finally {
      draining = false;
    }
  }

  /** Makes the voice note for a reply. Never throws: { note } or { error } (error '' = stopped, say nothing). */
  async function tryVoice(reply, signal) {
    const action = () => api('sendChatAction', { chat_id: state.owner?.chatId, action: 'record_voice' }).catch(() => {});
    const timer = setInterval(action, TYPING_EVERY_MS);
    timer.unref?.();
    action();
    try {
      const note = await deps.makeVoice({ text: reply, signal });
      return note ? { note } : { error: '' };
    } catch (err) {
      const msg = signal.aborted ? '' : String(err.message || 'unknown error').split('\n')[0].slice(0, 150).replace(/[.\s]+$/, '');
      return { error: msg };
    } finally {
      clearInterval(timer);
    }
  }

  const unavailable = (reason) => (reason ? sayQuiet(`(Voice note unavailable: ${reason}.)`) : undefined);

  /** Text always goes out; with voice on, a note follows it (or replaces it as ONE bubble when short). */
  async function deliver(full, reply, viaVoice, signal) {
    const voiceOn = deps.makeVoice && reply && voiceWanted(voiceMode(), viaVoice);
    if (!voiceOn) return sayQuiet(full);
    if (full.length <= SINGLE_BUBBLE_MAX_CHARS) {
      const wait = AbortSignal.any([signal, AbortSignal.timeout(SINGLE_BUBBLE_WAIT_MS)]);
      const { note, error } = await tryVoice(reply, wait);
      if (note) {
        try {
          await sendVoiceNote(note, { caption: full });
          return undefined;
        } catch (err) {
          warn(err.message);
        }
      }
      await sayQuiet(full);
      return unavailable(error ?? 'the upload failed');
    }
    const sent = await say(full).catch((err) => { warn(err.message); return null; });
    const { note, error } = await tryVoice(reply, signal);
    if (!note) return unavailable(error);
    try {
      await sendVoiceNote(note, { replyTo: sent?.message.message_id });
      return undefined;
    } catch (err) {
      warn(err.message);
      return unavailable('the upload failed');
    }
  }

  async function runOne({ text, viaVoice }) {
    working = new AbortController();
    stoppedByUser = false;
    const typing = setInterval(() => api('sendChatAction', { chat_id: state.owner?.chatId, action: 'typing' }).catch(() => {}), TYPING_EVERY_MS);
    typing.unref?.();
    api('sendChatAction', { chat_id: state.owner?.chatId, action: 'typing' }).catch(() => {});
    try {
      const out = await deps.onRequest({ text, signal: working.signal });
      if (out.aborted) {
        if (!stoppedByUser) await sayQuiet('That request was interrupted by one from the PC.');
        return;
      }
      const links = (out.links || []).map((l, i) => `${i + 1}. ${l.title} — ${l.url}`);
      const full = [out.reply || '(no answer)', links.length ? `\n\nLinks:\n${links.join('\n')}` : ''].join('');
      await deliver(full, out.reply, viaVoice, working.signal);
      await sendSuggestions(out.suggestions);
    } catch (err) {
      await sayQuiet(`Something went wrong: ${err.message}`);
    } finally {
      clearInterval(typing);
      working = null;
    }
  }

  // ---------- notifications ----------

  /** kind: reminders | outlook | meetings | bills | notices. Quiet hours let only reminders through. */
  function notify(kind, text, keyboard) {
    if (!state.owner || !enabled() || !text) return Promise.resolve();
    const s = deps.settings();
    if (!s.notify.includes(kind)) return Promise.resolve();
    if (kind !== 'reminders' && inQuietHours(s.quietHours)) return Promise.resolve();
    return sayQuiet(text, keyboard);
  }

  /** The one hook main.js's send() calls with every channel it sends; bills (build B) use `jarvis:bill`. */
  function onChannel(channel, payload) {
    if (channel === 'jarvis:confirm') return mirrorConfirm(payload);
    if (payload?.local) return undefined; // e.g. the pairing code: never mirrored
    if (channel === 'jarvis:notice') {
      lastNotice = String(payload?.text || '').slice(0, 300);
      return notify('notices', lastNotice);
    }
    if (channel === 'jarvis:reminder-due') {
      const keys = [[{ text: 'Done', callback_data: `rd:${payload.id}` }, { text: `Snooze ${SNOOZE_MINUTES} min`, callback_data: `rs:${payload.id}` }]];
      return notify('reminders', `${payload.late ? 'Missed reminder' : 'Reminder'}: ${payload.text}${payload.note ? `
${payload.note}` : ''}`, CALLBACK.test(`rd:${payload.id}`) ? keys : undefined);
    }
    if (channel === 'jarvis:alert') {
      const lines = (payload || []).slice(0, 5).map((a) => `From ${a.from}: ${a.subject}${a.preview ? `\n${String(a.preview).slice(0, 200)}` : ''}`);
      return notify('outlook', `Important email${lines.length > 1 ? 's' : ''}\n${lines.join('\n\n')}`);
    }
    if (channel === 'jarvis:meeting-prep') return notify('meetings', meetingText(payload));
    if (channel === 'jarvis:bill') return notify('bills', payload.text, payload.keyboard);
    return undefined;
  }

  function meetingText(card) {
    const lines = [`${card.title} in ${card.minutes} min (${card.time})`];
    if (card.people?.length) lines.push(`With: ${card.people.join(', ')}`);
    if (card.location) lines.push(`Where: ${card.location}`);
    if (card.joinUrl) lines.push(`Join: ${card.joinUrl}`);
    for (const r of card.related || []) lines.push(`- ${r.kind}: ${r.name}${r.when ? ` (${r.when})` : ''}`);
    for (const m of card.mail || []) lines.push(`- Mail from ${m.from}: ${m.subject}`);
    return lines.join('\n');
  }

  // ---------- polling ----------

  async function loop(signal) {
    let delay = BACKOFF_FIRST_MS;
    while (!signal.aborted && enabled()) {
      try {
        const updates = await api('getUpdates', { timeout: POLL_TIMEOUT_S, offset: state.offset, allowed_updates: ALLOWED_UPDATES }, signal);
        delay = BACKOFF_FIRST_MS;
        for (const update of updates) {
          state = { ...state, offset: update.update_id + 1 };
          saveState(); // at most once: a restart never replays an old command
          handleUpdate(update).catch((err) => warn(err.message));
        }
      } catch (err) {
        if (signal.aborted) return;
        if (err.code === 401 || err.code === 404) {
          authFailed = true;
          notice('Telegram rejected the bot token. Check TELEGRAM_BOT_TOKEN in the desktop .env.');
          return;
        }
        warn(err.message);
        await sleep(delay, signal);
        delay = Math.min(delay * 2, BACKOFF_MAX_MS);
      }
    }
  }

  function start() {
    if (controller || authFailed || !enabled()) return;
    controller = new AbortController();
    const mine = controller;
    loop(mine.signal).finally(() => { if (controller === mine) controller = null; });
  }

  function stop() {
    controller?.abort();
    controller = null;
    for (const entry of cards.values()) clearTimeout(entry.timer);
  }

  return {
    start, stop, createPairingCode, unpair, handleUpdate, onChannel, notify, mirrorConfirm, answeredOnPc,
    isPaired: () => Boolean(state.owner),
    isPolling: () => Boolean(controller),
    pendingCards: () => cards.size,
  };
}

module.exports = { createTelegram, splitText, inQuietHours, METHODS, NOTIFY_KINDS, CALLBACK, MAX_QUEUE };
