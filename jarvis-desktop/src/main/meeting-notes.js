'use strict';

// Meeting notes: the renderer records two tracks (the user's mic = "me", the sound this PC plays =
// "others", e.g. Teams or Zoom) and sends 30 s chunks here; this module appends them to two files in
// a private temp folder, and after "stop" transcribes both locally (media.js), summarizes with the
// local model, and shows ONE approval card: ticked "me" action items become tasks or reminders,
// plus optional Save notes (Word) and Add to knowledge. Nothing leaves the PC. The transcript is
// untrusted data for the model. See docs/plans/2026-12-01-phone-notes-bills.md section M.

const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startMs } = require('./meeting-prep');
const { safeFileName, freeExportPath } = require('./premiere-tools');
const { findCommitments } = require('./commitments');
const { localIso } = require('./suggestions');
const { describeWhen } = require('./reminders');
const { mergeTranscripts, transcriptLines, formatLines, dedupeEcho, dropJarvisLines } = require('./meeting-transcript');
const { parseNotes, summarizeTranscript, splitForSummary, notesMarkdown, clean } = require('./meeting-summary');

const CONSENT = 'Recording this meeting. Let the other people know.';
const MODE_OFF_LINE = 'Meeting mode off. Processing your notes.';
const NO_AUDIO_WARNING = 'I\'m not hearing the meeting audio. In Zoom, set Speaker to "Same as System" (Settings → Audio), or make your headset the Windows default output. Recording continues.';
const MAX_WARNINGS = 2;
const MAX_RECORDING_MS = 3 * 60 * 60_000;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024; // a 30 s opus chunk is ~120 KB; this only stops nonsense
const STALE_MS = 7 * 24 * 60 * 60_000; // an abandoned recording is deleted after a week
const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 15_000;
const REVIEW_TTL_MS = 4 * 60 * 60_000;
const TRACKS = ['me', 'others'];
const ID = /^[0-9a-f-]{36}$/;
const MAX_KNOWLEDGE_CHARS = 200_000; // knowledge-tools.js MAX_DOCUMENT_CHARS

// ---------- permission rules (main.js uses these for the one window) ----------

/** Mic always; screen/computer-sound capture ONLY while a recording is starting. */
function decidePermission({ permission, mediaTypes = [], ours, starting }) {
  if (!ours) return false;
  if (permission === 'media') return mediaTypes.every((t) => t === 'audio');
  if (permission === 'display-capture') return Boolean(starting);
  return false;
}

/**
 * Answers getDisplayMedia: the primary screen plus the system loopback audio, only while a recording
 * is starting and only for our own frame. Everything else is refused.
 */
function createDisplayMediaHandler({ isStarting, isOurFrame, pickScreen }) {
  return async (request, callback) => {
    try {
      const screen = isStarting() && isOurFrame(request) ? await pickScreen() : null;
      callback(screen ? { video: screen, audio: 'loopback' } : {});
    } catch {
      callback({});
    }
  };
}

// ---------- recording files ----------

function createRecordingStore({ root = path.join(os.tmpdir(), 'jarvis-notes'), now = Date.now, setTimer = setTimeout, clearTimer = clearTimeout, onLimit = () => {} } = {}) {
  let active = null; // { id, startedAt, eventTitle }
  let timer = null;
  const metaFile = (id) => path.join(root, `${id}.json`);
  const trackFile = (id, track) => path.join(root, `${id}-${track}.webm`);
  const okId = (id) => typeof id === 'string' && ID.test(id);
  const size = (file) => { try { return fs.statSync(file).size; } catch { return 0; } };

  const store = {
    root,
    active: () => (active ? { ...active } : null),
    start({ eventTitle = '' } = {}) {
      if (active) throw new Error('Already recording.');
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      active = { id: randomUUID(), startedAt: now(), eventTitle: String(eventTitle).slice(0, 160) };
      fs.writeFileSync(metaFile(active.id), JSON.stringify(active), { mode: 0o600 });
      for (const t of TRACKS) fs.writeFileSync(trackFile(active.id, t), '', { mode: 0o600 });
      const { id } = active;
      timer = setTimer(() => onLimit(id), MAX_RECORDING_MS);
      timer?.unref?.(); // a pending limit never keeps the process alive
      return { ...active };
    },
    /** Appends one chunk to the right file; only the active recording and the two known tracks are accepted. */
    append(id, track, bytes) {
      if (!active || active.id !== id) throw new Error('Not recording.');
      if (!TRACKS.includes(track)) throw new Error('Unknown track.');
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_CHUNK_BYTES) throw new Error('Invalid audio chunk.');
      fs.appendFileSync(trackFile(id, track), bytes);
    },
    /** Ends the active recording (the files stay until remove / keep). */
    stop() {
      clearTimer(timer);
      const done = active;
      active = null;
      if (!done) return null;
      const ended = { ...done, stoppedAt: now() };
      try { fs.writeFileSync(metaFile(done.id), JSON.stringify(ended), { mode: 0o600 }); } catch { /* the duration is then unknown */ }
      return ended;
    },
    /** The bytes of one track, or null when it holds nothing. */
    read(id, track) {
      if (!okId(id) || !TRACKS.includes(track) || !size(trackFile(id, track))) return null;
      return fs.readFileSync(trackFile(id, track));
    },
    remove(id) {
      if (!okId(id)) return;
      for (const file of [metaFile(id), ...TRACKS.map((t) => trackFile(id, t))]) fs.rmSync(file, { force: true });
    },
    /** keepMeetingAudio: the audio stays (for a re-run), but it is no longer offered for recovery. */
    keep(id) {
      if (!okId(id)) return;
      try {
        const meta = JSON.parse(fs.readFileSync(metaFile(id), 'utf8'));
        fs.writeFileSync(metaFile(id), JSON.stringify({ ...meta, kept: true }), { mode: 0o600 });
      } catch { fs.rmSync(metaFile(id), { force: true }); }
    },
    /** The newest recording whose audio was kept after its notes, or null. */
    newestKept() {
      let names = [];
      try { names = fs.readdirSync(root); } catch { return null; }
      const kept = [];
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
          if (meta.kept && okId(meta.id) && TRACKS.some((t) => size(trackFile(meta.id, t)))) kept.push(meta);
        } catch { /* unreadable meta: skip */ }
      }
      kept.sort((a, b) => b.startedAt - a.startedAt);
      return kept[0] ? { id: kept[0].id, startedAt: kept[0].startedAt, stoppedAt: kept[0].stoppedAt, eventTitle: String(kept[0].eventTitle || '') } : null;
    },
    /** Recordings left behind (app closed or crashed), newest first; empty or week-old ones are deleted. */
    recoverable() {
      let names = [];
      try { names = fs.readdirSync(root); } catch { return []; }
      const found = [];
      for (const name of names.filter((n) => n.endsWith('.json'))) {
        try {
          const meta = JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
          if (!okId(meta.id) || meta.id === active?.id || meta.kept) continue;
          const bytes = TRACKS.reduce((sum, t) => sum + size(trackFile(meta.id, t)), 0);
          if (!bytes || now() - meta.startedAt > STALE_MS) store.remove(meta.id);
          else found.push({ id: meta.id, startedAt: meta.startedAt, eventTitle: String(meta.eventTitle || '') });
        } catch { /* unreadable meta: leave it */ }
      }
      return found.sort((a, b) => b.startedAt - a.startedAt);
    },
  };
  return store;
}

const dayTime = (ms) => new Date(ms).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const dateOnly = (ms) => new Date(ms).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });

/** The Outlook meeting that is on now (or starts within 10 minutes), by subject. */
function currentMeetingTitle(events, at) {
  const endMs = (e) => startMs({ start: e.end });
  const hit = (events || []).find((e) => e && !e.isAllDay && !e.isCancelled && startMs(e) - 10 * 60_000 <= at && at <= endMs(e));
  return hit ? clean(hit.subject || '', 160) : '';
}

// ---------- the card ----------

/** Which ticked "me" items become a reminder (a due time that parses and is in the future) and which a task. */
function plannedItem(action, { parseWhen, now }) {
  let at = null;
  if (action.due) {
    try { at = parseWhen(action.due, new Date(now())); } catch { at = null; }
  }
  const reminder = at instanceof Date && at.getTime() > now();
  return { kind: reminder ? 'reminder' : 'task', title: `${action.text}${action.due && !reminder ? ` (due ${action.due})` : ''}` };
}

const MAX_CAUGHT = 5;
const contentWords = (text) => new Set(String(text).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 3));

/**
 * Safety net for the model's summary: commitments the user made in their own track ("I'll send the
 * proposal Friday") that no "me" action item mentions. Found by code (commitments.js), offered unticked.
 */
function caughtCommitments({ mine, notes, now }) {
  const items = (notes?.actions || []).filter((a) => a.owner === 'me').map((a) => contentWords(a.text));
  return findCommitments(mine || '', { now: new Date(now()), max: MAX_CAUGHT }).filter((c) => {
    const words = [...contentWords(c.action)];
    return !items.some((item) => words.length && words.filter((w) => item.has(w)).length / words.length >= 0.5);
  });
}

const reminderText = (c) => c.action.charAt(0).toUpperCase() + c.action.slice(1);

function reviewCard({ notes, noteError, title, hasKnowledge, parseWhen, now, caught = [], dropped = 0 }) {
  const details = [];
  const choices = [];
  if (dropped) details.push(`${dropped} silent or unreadable bit${dropped === 1 ? '' : 's'} removed from the transcript.`);
  if (notes) {
    details.push(`Summary: ${notes.summary}`);
    if (notes.decisions.length) details.push('Decisions:', ...notes.decisions.map((d) => `• ${d}`));
    const others = notes.actions.filter((a) => a.owner !== 'me');
    notes.actions.forEach((action, i) => {
      if (action.owner !== 'me') return;
      const item = plannedItem(action, { parseWhen, now });
      choices.push({ id: `a${i}`, label: `${item.kind === 'reminder' ? 'Reminder' : 'Task'}: ${item.title}`, checked: true });
    });
    if (others.length) {
      details.push('For other people (kept in the notes only):', ...others.map((a) => `• ${a.owner === 'others' ? '' : `${a.owner}: `}${a.text}${a.due ? ` (due ${a.due})` : ''}`));
    }
    if (!choices.length) details.push('No action items for you.');
  } else {
    details.push(`I could not write a summary (${noteError}). The transcript is still available.`);
  }
  caught.forEach((c, i) => choices.push({ id: `c${i}`, label: `Reminder: ${reminderText(c)} (${describeWhen(c.when, new Date(now()))}) (caught from what you said)`, checked: false }));
  choices.push({ id: 'save', label: 'Save the notes and transcript as a Word document', checked: true });
  if (hasKnowledge) choices.push({ id: 'knowledge', label: 'Add the transcript to my knowledge base', checked: false });
  return { heading: 'Meeting notes are ready', title, details, choices, confirmLabel: 'Apply ticked' };
}

// ---------- the orchestrator ----------

/**
 * @param {object} deps
 * @param {ReturnType<createRecordingStore>} deps.store
 * @param {{ start(id: string): Promise<{ ok: boolean, error?: string }>, stop(): Promise<unknown> }} deps.capture  the renderer's recorders
 * @param {(channel: string, payload: object) => void} deps.send
 * @param {Function} deps.propose        actions.propose
 * @param {{ transcribe(o: object): Promise<{ text: string }> }} deps.media
 * @param {(prompt: string, signal?: AbortSignal) => Promise<string>} deps.ask  local model, no tools
 * @param {() => object[]} [deps.meetings]   Outlook events (outlookWatch.meetings)
 * @param {{ add(o: object): { id: string }, remove(id: string): unknown }} deps.tasks
 * @param {{ add(o: object): { id: string }, remove(id: string): unknown }} deps.reminders
 * @param {(words: string, now?: Date) => Date|null} deps.parseWhen
 * @param {{ saveDocument(doc: object): Promise<object>, deleteDocument(key: string): Promise<unknown> }} deps.knowledge
 * @param {() => string} deps.documentsDir
 * @param {(file: string) => Promise<unknown>} deps.trashItem
 * @param {() => { keepMeetingAudio?: boolean }} deps.settings
 * @param {(text: string) => void} deps.notice
 * @param {(label: string) => void} [deps.progress]
 * @param {() => number} [deps.now]
 */
function createMeetingNotes(deps) {
  const now = deps.now || Date.now;
  const progress = deps.progress || (() => {});
  let starting = false;
  let working = 0; // recordings being transcribed / summarized
  let chain = Promise.resolve(); // one finish at a time: Whisper and the model each want the whole machine
  let offered = false;
  let meetingMode = false; // Jarvis neither listens nor speaks from approval until the recording ends
  const warnings = new Map(); // recording id → "not hearing the meeting audio" notices sent

  /** One place turns meeting mode on or off; the window pauses listening and speech on the event. */
  function setMode(on) {
    if (meetingMode === on) return;
    meetingMode = on;
    deps.send('jarvis:meeting-mode', { on });
  }

  const state = () => {
    const rec = deps.store.active();
    return { recording: Boolean(rec), startedAt: rec?.startedAt ?? null, processing: working > 0 };
  };
  const broadcast = () => deps.send('jarvis:notes-state', state());

  async function begin() {
    const eventTitle = currentMeetingTitle(deps.meetings?.(), now());
    starting = true;
    let rec = null;
    let timer;
    try {
      setMode(true); // before capture: nothing of the meeting may reach the command pipeline
      rec = deps.store.start({ eventTitle });
      const res = await Promise.race([
        deps.capture.start(rec.id),
        new Promise((resolve) => { timer = setTimeout(() => resolve({ ok: false, error: 'Recording did not start in time.' }), START_TIMEOUT_MS); }),
      ]);
      if (!res?.ok) throw new Error(res?.error || 'The recording could not start.');
    } catch (err) {
      if (rec) { deps.store.stop(); deps.store.remove(rec.id); }
      setMode(false);
      throw err;
    } finally {
      clearTimeout(timer);
      starting = false;
    }
    broadcast();
    return rec;
  }

  async function run(rec) {
    const controller = new AbortController();
    const results = {};
    let dropped = 0;
    for (const track of TRACKS) {
      const bytes = deps.store.read(rec.id, track);
      if (!bytes) continue;
      const who = track === 'me' ? 'your voice' : 'the other people';
      results[track] = await deps.media.transcribe({
        bytes,
        ext: 'webm',
        segmented: true,
        signal: controller.signal,
        progress: (i, n) => progress(`Transcribing ${who}, ${i} of ${n}`),
      });
      dropped += results[track].dropped || 0;
    }
    const timed = TRACKS.some((t) => Array.isArray(results[t]?.segments));
    let lines = null;
    let transcript;
    if (timed) {
      const me = dropJarvisLines(results.me?.segments || []);
      const others = dropJarvisLines(results.others?.segments || []);
      lines = transcriptLines({ me: dedupeEcho(me, others), others });
      transcript = formatLines(lines);
    } else {
      transcript = mergeTranscripts({ me: results.me?.text ?? '', others: results.others?.text ?? '' });
    }
    const mine = (lines ? lines.filter((l) => l.who === 'Me').map((l) => l.text) : [results.me?.text || '']).join(' ');
    const model = await Promise.resolve(deps.whisperModel?.()).catch(() => '') || '';
    const meta = { dropped, model, hasOthers: lines ? lines.some((l) => l.who === 'Others') : Boolean(results.others?.text) };
    // The transcript exists: the audio goes unless the user keeps it (settings.json keepMeetingAudio).
    if (deps.settings().keepMeetingAudio === true) deps.store.keep(rec.id);
    else deps.store.remove(rec.id);
    if (!transcript) {
      deps.notice('The meeting recording had no speech in it, so there are no notes.');
      return;
    }
    progress('Writing the meeting notes');
    let notes = null;
    let noteError = '';
    try {
      notes = await summarizeTranscript({ ask: (prompt) => deps.ask(prompt, controller.signal), text: transcript, lines });
    } catch (err) {
      noteError = err.message;
    }
    proposeReview(rec, transcript, notes, noteError, caughtCommitments({ mine, notes, now }), meta);
  }

  function proposeReview(rec, transcript, notes, noteError, caught = [], meta = {}) {
    const title = `Meeting notes — ${rec.eventTitle || notes?.title || dateOnly(rec.startedAt)}`;
    const minutes = rec.stoppedAt ? Math.max(1, Math.round((rec.stoppedAt - rec.startedAt) / 60_000)) : 0; // unknown after a crash
    const doc = { key: `upload:${createHash('sha256').update(transcript).digest('hex')}`, name: `${title} (transcript)`, source: 'upload', path: null, text: transcript };
    const card = reviewCard({ notes, noteError, title, hasKnowledge: transcript.length <= MAX_KNOWLEDGE_CHARS, parseWhen: deps.parseWhen, now, caught, dropped: meta.dropped });
    deps.propose({
      ...card,
      ttl: REVIEW_TTL_MS,
      execute: ({ selected }) => apply({ selected: new Set(selected), rec, minutes, title, transcript, notes, noteError, doc, caught, meta }),
    });
  }

  async function apply({ selected, rec, minutes, title, transcript, notes, noteError, doc, caught = [], meta = {} }) {
    const lines = [];
    const undos = [];
    let savedFile;
    for (const [i, c] of caught.entries()) {
      if (!selected.has(`c${i}`)) continue;
      try {
        const r = deps.reminders.add({ text: reminderText(c), when: localIso(c.when) });
        undos.push(() => deps.reminders.remove(r.id));
        lines.push(`Added reminder: ${reminderText(c)}`);
      } catch (err) {
        lines.push(`Could not add "${c.action}": ${err.message}`);
      }
    }
    for (const [i, action] of (notes?.actions || []).entries()) {
      if (action.owner !== 'me' || !selected.has(`a${i}`)) continue;
      const item = plannedItem(action, { parseWhen: deps.parseWhen, now });
      try {
        if (item.kind === 'reminder') {
          const r = deps.reminders.add({ text: action.text, when: action.due });
          undos.push(() => deps.reminders.remove(r.id));
        } else {
          const t = deps.tasks.add({ title: item.title });
          undos.push(() => deps.tasks.remove(t.id));
        }
        lines.push(`Added ${item.kind}: ${item.title}`);
      } catch (err) {
        lines.push(`Could not add "${action.text}": ${err.message}`);
      }
    }
    if (selected.has('save')) {
      try {
        const dir = deps.documentsDir();
        const file = freeExportPath(safeFileName(title, 'Meeting notes'), 'docx', fs.existsSync, dir);
        const data = await require('./document-tools').toDocx(notesMarkdown({ title, startedAt: rec.startedAt, minutes, notes, noteError, transcript, ...meta }));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, data, { flag: 'wx' });
        savedFile = file;
        undos.push(() => deps.trashItem(file));
        lines.push(`Saved ${path.basename(file)} in ${dir}`);
      } catch (err) {
        lines.push(`Could not save the notes: ${err.message}`);
      }
    }
    if (selected.has('knowledge')) {
      try {
        const saved = await deps.knowledge.saveDocument(doc);
        undos.push(() => deps.knowledge.deleteDocument(doc.key));
        lines.push(saved.embed_error ? `Added the transcript to your knowledge; it is not searchable yet (${saved.embed_error}).` : 'Added the transcript to your knowledge base.');
      } catch (err) {
        lines.push(`Could not add it to your knowledge: ${err.message}`);
      }
    }
    if (!lines.length) lines.push('Nothing was ticked, so nothing was created.');
    return {
      doneTitle: undos.length ? `✓ Meeting notes: ${undos.length} thing${undos.length === 1 ? '' : 's'} done` : 'Meeting notes: nothing created',
      text: lines.join('\n'),
      savedFile,
      spoken: undos.length ? 'Done. The meeting notes are handled.' : undefined,
      memory: `Meeting notes "${title}": ${lines.join(' ')}`,
      undo: undos.length ? async () => { for (const undo of [...undos].reverse()) await undo(); } : undefined,
      undoneTitle: 'Undone: meeting notes',
    };
  }

  const api = {
    isStarting: () => starting,
    state,

    /** Shows the consent card; the recording starts only when it is approved. @returns {string} */
    requestStart() {
      if (deps.store.active()) return 'Already recording. Say "stop notes" to finish.';
      const eventTitle = currentMeetingTitle(deps.meetings?.(), now());
      deps.propose({
        heading: 'Take meeting notes?',
        title: CONSENT,
        details: [
          eventTitle ? `Meeting: ${eventTitle}` : '',
          'Records your microphone and the sound this PC plays, so the other people on Teams or Zoom are included. Music and notification sounds are recorded too.',
          'For Zoom or Teams: the meeting\'s speaker must be your Windows default output (Zoom: Speaker → Same as System).',
          'I won\'t listen or talk until you stop the recording (Notes button, widget, tray, or /stopnotes on your phone). It also stops after 3 hours.',
          'Audio stays on this PC. Recording laws differ by state: telling the other people is up to you.',
        ],
        confirmLabel: 'Start recording',
        execute: async () => {
          if (deps.store.active()) throw new Error('Already recording.');
          await begin();
          return {
            doneTitle: '● Recording the meeting',
            memory: 'Meeting recording started (meeting mode: Jarvis does not listen or speak until the user stops the recording).',
          };
        },
      });
      return 'Showed the recording card. It starts only when the user approves it. Remind them to tell the other people in the meeting.';
    },

    meetingMode: () => meetingMode,

    /** The window heard nothing from the meeting (Zoom plays to another device): tell the user, at most twice. */
    warn(id) {
      if (deps.store.active()?.id !== id) return;
      const sent = warnings.get(id) || 0;
      if (sent >= MAX_WARNINGS) return;
      warnings.set(id, sent + 1);
      deps.notice(NO_AUDIO_WARNING);
    },

    /** Runs transcription and notes again on the newest kept recording (settings.json keepMeetingAudio). @returns {Promise<string>} */
    async redo() {
      if (deps.store.active()) return 'A recording is in progress. Stop it first.';
      const rec = deps.store.newestKept();
      if (!rec) return 'No kept recording. Set "keepMeetingAudio": true in settings.json to keep audio for a re-run.';
      api.finish(rec);
      return 'Transcribing the kept recording again; a card will appear when the notes are ready.';
    },

    /** Ends the recording and works on the notes in the background. @returns {Promise<string>} */
    async stop(reason = '') {
      if (!deps.store.active()) {
        setMode(false); // never leave Jarvis deaf with nothing recording
        return 'Not recording meeting notes.';
      }
      let timer;
      try {
        await Promise.race([deps.capture.stop(), new Promise((resolve) => { timer = setTimeout(resolve, STOP_TIMEOUT_MS); })]);
      } catch { /* the files hold what arrived */ }
      clearTimeout(timer);
      const ended = deps.store.stop();
      broadcast();
      if (reason) deps.notice(reason);
      if (meetingMode) {
        setMode(false);
        deps.notice(MODE_OFF_LINE);
      }
      api.finish(ended);
      return 'Stopped. I am transcribing and writing the notes; a card will appear when they are ready.';
    },

    /** The renderer lost a recorder: keep what exists and finish the notes. */
    async captureFailed(id, message) {
      if (deps.store.active()?.id !== id) return;
      await api.stop(`Meeting recording stopped: ${String(message).slice(0, 200)}. I am finishing the notes from what was captured.`);
    },

    /** Runs the pipeline for one ended recording, after any earlier one. */
    finish(rec) {
      working += 1;
      broadcast();
      chain = chain
        .then(() => run(rec))
        .catch((err) => deps.notice(`Meeting notes failed: ${err.message}. The audio was kept; Jarvis offers to finish it on the next start.`))
        .finally(() => { working -= 1; progress(null); broadcast(); }); // null closes the last activity line
      return chain;
    },

    /** After a crash or quit mid-recording: offer to finish the newest leftover recording. */
    offerRecovery() {
      if (offered) return;
      offered = true;
      const [rec] = deps.store.recoverable();
      if (!rec) return;
      deps.propose({
        heading: 'Finish meeting notes?',
        title: `Finish notes from ${dayTime(rec.startedAt)}${rec.eventTitle ? ` (${rec.eventTitle})` : ''}?`,
        details: ['A meeting recording was cut off (Jarvis closed or crashed). The audio is still on this PC.', 'Cancel keeps it for a week, then it is deleted.'],
        confirmLabel: 'Finish notes',
        execute: async () => {
          api.finish(rec);
          return { doneTitle: 'Working on the notes', spoken: 'Working on those meeting notes.' };
        },
      });
    },
  };

  return api;
}

module.exports = {
  createMeetingNotes, createRecordingStore, createDisplayMediaHandler, decidePermission,
  mergeTranscripts, splitForSummary, parseNotes, summarizeTranscript, notesMarkdown, currentMeetingTitle, reviewCard, plannedItem, caughtCommitments,
  CONSENT, MAX_RECORDING_MS, STALE_MS, REVIEW_TTL_MS,
};
