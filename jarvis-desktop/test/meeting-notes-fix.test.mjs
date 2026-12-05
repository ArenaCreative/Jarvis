// Meeting notes fix (docs/plans/2026-12-02-meeting-notes-fix.md). Every fixture is synthetic: the
// failure SHAPES of the real bad transcript (silence loops, garbage runs, repeated filler, tracks
// without timestamps), never its text.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { isSilent, hasSpeech, createLevelMonitor } from '../src/renderer/notes-capture.mjs';

const require = createRequire(import.meta.url);
const S = require('../src/main/speech-segments.js');
const T = require('../src/main/meeting-transcript.js');
const M = require('../src/main/meeting-summary.js');
const N = require('../src/main/meeting-notes.js');
const { createMedia } = require('../src/main/media.js');
const voicebox = require('../src/main/voicebox.js');
const { notesTools } = require('../src/main/notes-tools.js');
const { parseWhen } = require('../src/main/reminders.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-notes-fix-'));
const flush = () => new Promise((resolve) => setImmediate(resolve));
async function until(fn) { for (let i = 0; i < 300 && !fn(); i += 1) await flush(); assert.ok(fn(), 'condition never became true'); }

/** A 16 kHz mono 16-bit WAV of `seconds`; sample i holds i % 200 so slices can be told apart. */
function makeWav(seconds, rate = 16000) {
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i += 1) buf.writeInt16LE(i % 200, 44 + i * 2);
  return buf;
}

// ---------- F2: silence → speech intervals ----------

const STDERR = [
  '  Duration: 00:00:30.00, start: 0.000000, bitrate: 32 kb/s',
  '[silencedetect @ 0x1] silence_start: -0.0231',
  '[silencedetect @ 0x1] silence_end: 2 | silence_duration: 2.0231',
  '[silencedetect @ 0x1] silence_start: 6',
  '[silencedetect @ 0x1] silence_end: 10 | silence_duration: 4',
  '[silencedetect @ 0x1] silence_start: 14',
  '[silencedetect @ 0x1] silence_end: 20 | silence_duration: 6',
  '[silencedetect @ 0x1] silence_start: 24',
].join('\n');

test('parseSilence turns silencedetect output into speech intervals', () => {
  assert.deepEqual(S.parseSilence(STDERR, 30), [{ start: 2, end: 6 }, { start: 10, end: 14 }, { start: 20, end: 24 }]);
  assert.equal(S.parseDuration(STDERR), 30);
  assert.deepEqual(S.parseSilence(STDERR), [{ start: 2, end: 6 }, { start: 10, end: 14 }, { start: 20, end: 24 }]); // duration from the log
  assert.deepEqual(S.parseSilence('silence_start: 0\nsilence_end: 3 | silence_duration: 3', 8), [{ start: 3, end: 8 }]); // speech to the end
  assert.deepEqual(S.parseSilence('silence_start: 0', 8), []); // all silence
  assert.deepEqual(S.parseSilence('no silence found', 5), [{ start: 0, end: 5 }]);
});

test('mergeIntervals pads, merges gaps under 1.5 s, caps clips at 30 s and drops blips', () => {
  const merged = S.mergeIntervals([{ start: 3.2, end: 8.5 }, { start: 9, end: 10 }, { start: 20, end: 24 }, { start: 40, end: 40.1 }], { duration: 60 });
  assert.deepEqual(merged, [{ start: 2.9, end: 10.3 }, { start: 19.7, end: 24.3 }]);
  assert.deepEqual(S.mergeIntervals([{ start: 0, end: 5 }, { start: 8, end: 10 }], { duration: 60 }).length, 2); // a 2.4 s gap stays
  assert.deepEqual(S.mergeIntervals([{ start: 0, end: 70 }], { duration: 70 }), [{ start: 0, end: 30 }, { start: 30, end: 60 }, { start: 60, end: 70 }]);
  // two neighbours that would merge past the cap stay apart and never overlap
  const capped = S.mergeIntervals([{ start: 0, end: 20 }, { start: 20.5, end: 40 }], { duration: 60 });
  assert.equal(capped.length, 2);
  assert.ok(capped.every((c) => c.end - c.start <= 30) && capped[0].end <= capped[1].start);
});

test('the silence-detect ffmpeg command is fixed: only Jarvis-made paths and constants', () => {
  assert.deepEqual(S.silenceArgs(path.join('T', 'in.webm'), path.join('T', 'full.wav')), [
    '-nostdin', '-hide_banner', '-i', path.join('T', 'in.webm'), '-vn', '-ac', '1', '-ar', '16000',
    '-af', 'silencedetect=noise=-40dB:d=0.8', path.join('T', 'full.wav')]);
});

test('wavSlice cuts exact sample ranges and writes a valid header', () => {
  const clip = S.wavSlice(makeWav(5), 1, 2);
  assert.equal(clip.toString('latin1', 0, 4), 'RIFF');
  assert.equal(clip.readUInt32LE(40), 16000 * 2);
  assert.equal(clip.readInt16LE(44), 16000 % 200); // first sample of second 1
  assert.equal(clip.length, 44 + 32000);
  assert.equal(S.wavSlice(makeWav(2), 1.5, 9).length, 44 + 8000 * 2); // past the end is clamped
});

// ---------- F2: garbage filter ----------

test('cleanSegment drops loops and garbage, collapses repeats, keeps real speech', () => {
  assert.equal(S.cleanSegment('ᶠ'.repeat(300), 20), '');
  assert.equal(S.cleanSegment('අඉඋ '.repeat(60), 20), ''); // Sinhala run
  assert.equal(S.cleanSegment('you you you you you', 5), '');
  assert.equal(S.cleanSegment('Thank you. Thank you. Thank you.', 4), 'Thank you.');
  assert.equal(S.cleanSegment('Thank you. Thank you. Thank you.', 1), '');
  assert.equal(S.cleanSegment('Thank you.', 1), '');
  assert.equal(S.cleanSegment('you', 1.2), '');
  assert.equal(S.cleanSegment('Thank you.', 4), 'Thank you.');
  assert.equal(S.cleanSegment('We should trim the fat and focus on the main pillars.', 4), 'We should trim the fat and focus on the main pillars.');
  assert.equal(S.cleanSegment('Hello\u0007 there', 3), 'Hello there');
  assert.equal(S.cleanSegment('and and and and and and so we go', 5), 'and so we go');
});

// ---------- F2: segmented transcription (fake ffmpeg + fake Whisper) ----------

test('segmented transcription cuts speech clips, cleans each, counts what it removed, and leaves no files', async () => {
  const root = tmp();
  const seen = [];
  const spawnImpl = (command, args) => {
    seen.push(args);
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      fs.writeFileSync(args.at(-1), makeWav(30));
      child.stderr.emit('data', STDERR);
      child.emit('close', 0);
    });
    return child;
  };
  const texts = ['Hello there everyone.', 'ᶠᶠᶠᶠᶠᶠᶠᶠᶠᶠ', 'Thank you. Thank you. Thank you.'];
  const clips = [];
  const media = createMedia({ transcribeFile: async (file) => { clips.push(fs.statSync(file).size); return texts[clips.length - 1]; }, find: async () => 'ffmpeg.exe', spawnImpl, root });
  const progress = [];
  const res = await media.transcribe({ bytes: Buffer.from('webm'), ext: 'webm', segmented: true, progress: (i, n) => progress.push([i, n]) });
  assert.equal(seen.length, 1); // one ffmpeg pass; clips are cut in code
  assert.ok(seen[0].includes('-af'));
  assert.deepEqual(res.segments, [{ start: 1.7, end: 6.3, text: 'Hello there everyone.' }, { start: 19.7, end: 24.3, text: 'Thank you.' }]);
  assert.equal(res.dropped, 1);
  assert.equal(res.text, 'Hello there everyone. Thank you.');
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.ok(clips.every((size) => size > 44 && size < 44 + 16000 * 2 * 5)); // each clip is one short bit, not the whole call
  assert.deepEqual(fs.readdirSync(root), []);
  fs.rmSync(root, { recursive: true });
});

// ---------- F2: language and model ----------

function fakeVoiceBox(models) {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith('/models/status')) return Response.json({ models: models.map((m) => ({ model_name: m, downloaded: true })) });
    const body = JSON.parse(init.body);
    if (body.method === 'tools/call') calls.push(body.params);
    const result = body.method === 'tools/call' ? { structuredContent: { text: 'hello' } } : {};
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { headers: { 'content-type': 'application/json', 'mcp-session-id': 's1' } });
  };
  return calls;
}

test('transcribeFile sets the language, so Whisper does not guess one on silence', async () => {
  const real = globalThis.fetch;
  try {
    const calls = fakeVoiceBox(['whisper-small', 'whisper-medium']);
    assert.equal(await voicebox.transcribeFile('C:\\T\\clip.wav'), 'hello');
    assert.equal(calls[0].name, 'voicebox_transcribe');
    assert.equal(calls[0].arguments.language, 'en');
    assert.equal(calls[0].arguments.audio_path, 'C:\\T\\clip.wav');
    assert.equal(calls[0].arguments.model, 'medium'); // files use the best model
  } finally { globalThis.fetch = real; }
});

test('file transcription prefers turbo, large, medium, small, base; the live mic keeps its faster order', async () => {
  assert.deepEqual(voicebox.WHISPER_PREFERENCE, ['turbo', 'large', 'medium', 'small', 'base']);
  const real = globalThis.fetch;
  try {
    fakeVoiceBox(['whisper-base', 'whisper-small', 'whisper-medium']);
    assert.equal(await voicebox.pickWhisperModel({ purpose: 'file', fresh: true }), 'medium');
    assert.equal(await voicebox.pickWhisperModel({ fresh: true }), 'small'); // mic: small before medium, as before
  } finally { globalThis.fetch = real; }
});

// ---------- F3: one conversation, in order ----------

test('both tracks interleave by time as [mm:ss] Me: / Others: lines, same-side clips joined', () => {
  const me = [{ start: 1, text: 'Hi, can you hear me?' }, { start: 5, text: 'Great.' }, { start: 6.5, text: 'Let us start.' }];
  const others = [{ start: 3, text: 'Yes, loud and clear.' }];
  assert.equal(T.mergeTranscripts({ me, others }),
    '[00:01] Me: Hi, can you hear me?\n[00:03] Others: Yes, loud and clear.\n[00:05] Me: Great. Let us start.');
  assert.equal(T.mergeTranscripts({ me: [], others: [{ start: 3725, text: 'Late.' }] }), '[1:02:05] Others: Late.');
  // untimed text still works as two sections
  assert.equal(T.mergeTranscripts({ me: 'I will send it.', others: 'Great, thanks.' }), '### What I said\n\nI will send it.\n\n### What others said\n\nGreat, thanks.');
});

test('echo de-dupe drops the Me copy of what the speakers played, only within 2 s and at 80% words', () => {
  const others = [{ start: 11, text: 'We should ship on Friday after the review.' }];
  const me = [
    { start: 10, text: 'we should ship on friday after the review' }, // picked up from the speakers
    { start: 20, text: 'we should ship on friday after the review' }, // too late: a real repeat
    { start: 11, text: 'We should ship on Monday instead of that.' }, // mostly different words
  ];
  assert.deepEqual(T.dedupeEcho(me, others).map((s) => s.start), [20, 11]);
  assert.deepEqual(T.dedupeEcho(me, []), me);
});

test('lines that are Jarvis\'s own recording phrases are dropped', () => {
  const lines = [{ start: 1, text: 'It\'s recording. Say stop notes when the meeting ends.' }, { start: 2, text: 'Meeting mode off. Processing your notes.' }, { start: 3, text: 'We need to stop notes from getting lost.' }];
  assert.deepEqual(T.dropJarvisLines(lines).map((l) => l.start), [3]);
});

// ---------- F1: is anyone else audible? ----------

test('silence and speech detectors work on dBFS levels', () => {
  assert.equal(isSilent([-80, -70, -58]), true);
  assert.equal(isSilent([-80, -40]), false);
  assert.equal(isSilent([]), false); // no samples is not proof of silence
  assert.equal(hasSpeech([-70, -30]), true);
  assert.equal(hasSpeech([-70, -60]), false);
});

test('the level monitor warns only when you speak and the meeting audio is silent, at most twice', () => {
  let t = 0;
  const warned = [];
  const mon = createLevelMonitor({ now: () => t, onWarn: () => warned.push(t) });
  const feed = (me, others) => { mon.push('me', me); mon.push('others', others); };
  for (t = 0; t <= 19_000; t += 1000) feed(-30, -80);
  assert.deepEqual(warned, []); // not before 20 s
  t = 20_000; feed(-30, -80);
  assert.deepEqual(warned, [20_000]);
  for (t = 21_000; t <= 119_000; t += 1000) feed(-30, -80);
  t = 120_000; feed(-30, -80);
  t = 200_000; feed(-30, -80);
  t = 400_000; feed(-30, -80);
  assert.deepEqual(warned, [20_000, 120_000]); // two warnings, never more

  // others audible: no warning. you silent: no warning.
  for (const [me, others] of [[-30, -20], [-80, -80]]) {
    const w = [];
    let clock = 0;
    const m = createLevelMonitor({ now: () => clock, onWarn: () => w.push(1) });
    for (clock = 0; clock <= 130_000; clock += 1000) { m.push('me', me); m.push('others', others); }
    assert.deepEqual(w, []);
  }
});

// ---------- F5/F6: notes shape and markdown ----------

const NEW_NOTES = JSON.stringify({
  title: 'Budget sync', purpose: 'Agree the Q1 budget.', highlights: ['Budget is tight', 'Trim travel'],
  topics: [{ name: 'Budget', points: ['Travel is the biggest line'] }, { name: 'Small talk', points: ['Weekend plans', 'Extra point'] }],
  decisions: ['Cut travel by 10%'], actions: [{ text: 'Send the revised budget', owner: 'I', due: 'Friday' }, { text: 'Approve it', owner: '', due: '' }],
  open_questions: ['Who owns vendor renewals?'], key_details: ['Budget is $50,000'],
});

test('parseNotes reads the new shape and still reads the old one', () => {
  const n = M.parseNotes(NEW_NOTES);
  assert.equal(n.title, 'Budget sync');
  assert.equal(n.summary, 'Agree the Q1 budget.');
  assert.deepEqual(n.highlights, ['Budget is tight', 'Trim travel']);
  assert.equal(n.topics[0].name, 'Budget');
  assert.equal(n.topics[1].points.length, 1); // Small talk is capped at one point
  assert.deepEqual(n.openQuestions, ['Who owns vendor renewals?']);
  assert.deepEqual(n.keyDetails, ['Budget is $50,000']);
  assert.deepEqual(n.actions.map((a) => a.owner), ['me', 'others']);
  const old = M.parseNotes('{"summary":"Old.","decisions":["d"],"actions":[]}');
  assert.deepEqual([old.summary, old.topics, old.openQuestions, old.keyDetails, old.title], ['Old.', [], [], [], '']);
  assert.throws(() => M.parseNotes('{"title":"x","decisions":[],"actions":[]}'), /no summary/);
});

test('the notes prompt asks for the new shape, skips small talk and keeps the transcript fenced', async () => {
  const prompts = [];
  await M.summarizeTranscript({ text: '[00:01] Me: hi', ask: async (p) => { prompts.push(p); return NEW_NOTES; } });
  assert.match(prompts[0], /open_questions/);
  assert.match(prompts[0], /key_details/);
  assert.match(prompts[0], /small talk/i);
  assert.match(prompts[0], /Me:.*Others:/s);
  assert.match(prompts[0], /<transcript>/);
});

test('a long meeting is summarized per 10-minute window of real time, then combined', async () => {
  const lines = Array.from({ length: 105 }, (_, i) => ({ start: i * 20, who: i % 2 ? 'Others' : 'Me', text: `Sentence number ${i} about the project plan and the budget for the next quarter, with detail to fill space.` }));
  const text = T.formatLines(lines);
  assert.ok(text.length > 12_000);
  const prompts = [];
  const notes = await M.summarizeTranscript({ text, lines, ask: async (p) => { prompts.push(p); return NEW_NOTES; } });
  assert.equal(prompts.length, 5); // 4 windows + the combine call
  assert.match(prompts[0], /window 1 of 4/);
  assert.ok(prompts[0].includes('[00:00]') && !prompts[0].includes('[10:00]'));
  assert.ok(prompts[1].includes('[10:00]'));
  assert.match(prompts.at(-1), /<parts>/);
  assert.equal(notes.title, 'Budget sync');
});

test('the markdown has the plan\'s sections in order, a checklist and one transcript line per paragraph', () => {
  const md = M.notesMarkdown({
    title: 'Budget sync', startedAt: Date.parse('2026-12-02T16:02:00'), minutes: 26, notes: M.parseNotes(NEW_NOTES),
    transcript: '[00:01] Me: Hi.\n[00:03] Others: Hello.', dropped: 12, model: 'turbo', hasOthers: true,
  });
  const at = (s) => md.indexOf(s);
  const order = ['# Budget sync', '26 min · Me + Others', '## Summary', '## Decisions', '## Action items', '## Topics', '### Budget', '## Open questions', '## Key details', '## Transcript', '[00:01] Me: Hi.', '[00:03] Others: Hello.', '12 silent or unreadable bits removed. Transcribed locally with whisper-turbo.'];
  order.forEach((s, i) => { assert.ok(at(s) >= 0, `missing: ${s}`); if (i) assert.ok(at(s) > at(order[i - 1]), `out of order: ${s}`); });
  assert.match(md, /- ☐ Me: Send the revised budget \(due Friday\)/);
  assert.match(md, /- ☐ Others: Approve it/);
  assert.ok(md.includes('- Budget is tight'));
  const noOthers = M.notesMarkdown({ title: 'T', startedAt: 0, minutes: 0, notes: null, noteError: 'boom', transcript: 'x', dropped: 0, model: '', hasOthers: false });
  assert.match(noOthers, /No summary: boom/);
  assert.ok(!/removed/.test(noOthers));
});

// ---------- F4: meeting mode ----------

function harness({ keepAudio = true, replies = [NEW_NOTES], root = tmp(), meetings = [], whisper = 'turbo' } = {}) {
  const log = [];
  const proposals = [];
  const notices = [];
  const transcribeCalls = [];
  let timerFn;
  const store = N.createRecordingStore({ root, setTimer: (fn) => { timerFn = fn; return 1; }, clearTimer: () => {}, onLimit: () => notes.stop('limit') });
  const capture = { start: async () => { log.push('capture.start'); return { ok: true }; }, stop: async () => { log.push('capture.stop'); } };
  const notes = N.createMeetingNotes({
    store, capture,
    send: (channel, payload) => log.push(channel === 'jarvis:meeting-mode' ? `mode:${payload.on}` : channel),
    propose: (card) => { proposals.push(card); },
    media: {
      transcribe: async (o) => {
        transcribeCalls.push(o);
        const mine = o.bytes.toString() === 'mine';
        return mine
          ? { text: 'a', dropped: 0, segments: [{ start: 1, end: 3, text: 'Can you hear me?' }, { start: 9, end: 12, text: 'I will send the budget Friday.' }] }
          : { text: 'b', dropped: 2, segments: [{ start: 4, end: 7, text: 'Yes, loud and clear.' }, { start: 4.5, end: 6, text: "It's recording. Say stop notes when the meeting ends." }, { start: 15, end: 18, text: 'Thanks.' }] };
      },
    },
    ask: async () => replies[0],
    meetings: () => meetings,
    tasks: { add: () => ({ id: 't' }), remove() {} }, reminders: { add: () => ({ id: 'r' }), remove() {} },
    parseWhen,
    knowledge: { saveDocument: async (doc) => { log.push(['saved', doc.text]); return {}; }, deleteDocument: async () => {} },
    documentsDir: () => tmp(), trashItem: async () => {},
    settings: () => ({ keepMeetingAudio: keepAudio }),
    notice: (t) => notices.push(t),
    whisperModel: async () => whisper,
  });
  return { notes, store, capture, proposals, notices, log, transcribeCalls, root, fireLimit: () => timerFn() };
}

async function start(h) {
  h.notes.requestStart();
  await h.proposals.at(-1).execute({ selected: [] });
  const { id } = h.store.active();
  h.store.append(id, 'me', Buffer.from('mine'));
  h.store.append(id, 'others', Buffer.from('theirs'));
  return id;
}

test('approval sets meeting mode and tells the window BEFORE capture starts', async () => {
  const h = harness();
  h.notes.requestStart();
  assert.equal(h.proposals[0].confirmLabel, 'Start recording');
  assert.equal(h.notes.meetingMode(), false); // asking is not enough
  const details = h.proposals[0].details.join('\n');
  assert.match(details, /Same as System/);
  assert.match(details, /won't listen or talk until you stop the recording \(Notes button, widget, tray, or \/stopnotes on your phone\)/);
  assert.equal(details.includes('!'), false);
  await h.proposals[0].execute({ selected: [] });
  assert.equal(h.notes.meetingMode(), true);
  assert.ok(h.log.indexOf('mode:true') >= 0 && h.log.indexOf('mode:true') < h.log.indexOf('capture.start'));
});

test('a recording that cannot start turns meeting mode back off', async () => {
  const h = harness();
  h.capture.start = async () => ({ ok: false, error: 'No computer sound.' });
  h.notes.requestStart();
  await assert.rejects(h.proposals[0].execute({ selected: [] }), /No computer sound/);
  assert.equal(h.notes.meetingMode(), false);
  assert.deepEqual(h.log.filter((x) => String(x).startsWith('mode:')), ['mode:true', 'mode:false']);
});

test('every stop path ends meeting mode with one chat line', async () => {
  const paths = [
    ['stop (button, widget, tray, phone)', (h) => h.notes.stop()],
    ['recorder failure', (h, id) => h.notes.captureFailed(id, 'the computer sound stopped')],
    ['3-hour limit', (h) => h.fireLimit()],
  ];
  for (const [name, stopIt] of paths) {
    const h = harness();
    const id = await start(h);
    assert.equal(h.notes.meetingMode(), true, name);
    await stopIt(h, id);
    await until(() => !h.notes.meetingMode());
    assert.ok(h.log.includes('mode:false'), name);
    assert.ok(h.notices.includes('Meeting mode off. Processing your notes.'), name);
    assert.equal(h.notices.at(-1).includes('!'), false);
    await until(() => h.proposals.length === 2);
  }
});

test('the first notice of a failed recorder is still the reason', async () => {
  const h = harness();
  const id = await start(h);
  await h.notes.captureFailed(id, 'the computer sound stopped');
  assert.match(h.notices[0], /computer sound stopped/);
});

test('"I\'m not hearing the meeting audio" is sent at most twice per recording, only for the active one', async () => {
  const h = harness();
  const id = await start(h);
  for (let i = 0; i < 4; i += 1) h.notes.warn(id);
  h.notes.warn('0'.repeat(36));
  const warnings = h.notices.filter((n) => /not hearing the meeting audio/.test(n));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /Same as System/);
  assert.match(warnings[0], /Recording continues/);
});

// ---------- end to end: two fake tracks → interleaved transcript → notes → card → kept audio → redo ----------

test('end to end: interleaved transcript without Jarvis phrases, new notes, card, and a re-run from the kept audio', async () => {
  const h = harness();
  const id = await start(h);
  await h.notes.stop();
  await until(() => h.proposals.length === 2);
  assert.ok(h.transcribeCalls.every((c) => c.segmented === true));
  const card = h.proposals[1];
  assert.ok(card.choices.find((c) => c.id === 'knowledge'));
  await card.execute({ selected: ['knowledge'] });
  const text = h.log.find((x) => Array.isArray(x))[1];
  assert.equal(text, '[00:01] Me: Can you hear me?\n[00:04] Others: Yes, loud and clear.\n[00:09] Me: I will send the budget Friday.\n[00:15] Others: Thanks.');
  assert.ok(!/stop notes/i.test(text));
  assert.match(card.details.join('\n'), /Agree the Q1 budget/);
  assert.ok(card.details.join('\n').includes('2 silent or unreadable'));

  // keepMeetingAudio: the audio is still there, so the notes can be run again
  assert.ok(h.store.read(id, 'me'));
  assert.deepEqual(h.store.recoverable(), []);
  const reply = await h.notes.redo();
  assert.match(reply, /transcribing/i);
  await until(() => h.proposals.length === 3);
  assert.equal(h.proposals[2].title, card.title);
});

test('redo needs kept audio, and never while recording', async () => {
  const none = harness({ keepAudio: false });
  assert.match(await none.notes.redo(), /No kept recording/);
  const h = harness({ keepAudio: false });
  await start(h);
  assert.match(await h.notes.redo(), /recording/i);
});

test('the redo tool exists and its description is tiny', () => {
  assert.ok(notesTools.meeting_notes_redo);
  assert.ok(notesTools.meeting_notes_redo.spec.description.length <= 90);
});

// ---------- F4: the voice pipeline and the one speak gate (renderer, with fakes) ----------

async function voiceHarness() {
  const store = {};
  globalThis.localStorage = { getItem: (k) => store[k] ?? null, setItem: (k, v) => { store[k] = v; } };
  const jarvisCalls = { transcribe: 0, synthesize: 0 };
  let heard = 'hello there';
  globalThis.window = { jarvis: { voice: {
    transcribe: async () => { jarvisCalls.transcribe += 1; return { ok: true, text: heard }; },
    synthesize: async () => { jarvisCalls.synthesize += 1; return { ok: false, error: 'stopped' }; },
    stop() {},
  } } };
  let node;
  class FakeContext { constructor() { this.audioWorklet = { addModule: async () => {} }; this.state = 'running'; } createMediaStreamSource() { return { connect() {} }; } close() {} }
  class FakeNode { constructor() { this.port = {}; node = this; } }
  globalThis.AudioContext = FakeContext;
  globalThis.AudioWorkletNode = FakeNode;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } } });
  const statuses = [];
  const commands = [];
  const el = () => ({ textContent: '', title: '', setAttribute() {}, addEventListener() {} });
  const app = {
    hud: { setState() {}, kick() {}, pulse() {}, voice() {} },
    setStatus: (t) => statuses.push(t), idle() {}, isBusy: () => false, cancelWork() {}, onCommand: (c) => commands.push(c),
    listenButton: el(), speakButton: el(), hasPendingCard: () => false,
  };
  const { createVoice } = await import('../src/renderer/voice.js');
  const voice = createVoice(app);
  voice.start();
  await until(() => node?.port?.onmessage);
  const frame = (amp) => Float32Array.from({ length: 320 }, (_, i) => amp * Math.sin(i / 4));
  /** One spoken phrase: 0.6 s of speech, then 1.6 s of silence so the segmenter ends the utterance. */
  const speak = async (text) => {
    heard = text;
    for (let i = 0; i < 30; i += 1) node.port.onmessage({ data: frame(0.3) });
    for (let i = 0; i < 80; i += 1) node.port.onmessage({ data: frame(0.001) });
    for (let i = 0; i < 20; i += 1) await flush();
  };
  return { voice, jarvisCalls, speak, statuses, commands };
}

test('baseline: the fake microphone is heard and the fake voice speaks', async () => {
  const v = await voiceHarness();
  await v.speak('Jarvis, what is the weather');
  assert.equal(v.jarvisCalls.transcribe, 1);
  assert.deepEqual(v.commands, ['what is the weather']);
  v.voice.say('hello');
  await until(() => v.jarvisCalls.synthesize === 1);
});

test('meeting mode: nothing from the mic is transcribed, nothing speaks, dictation is refused, "stop notes" by voice does nothing', async () => {
  const v = await voiceHarness();
  v.voice.setMeetingMode(true);
  assert.ok(v.statuses.includes('Meeting mode'));
  await v.speak('Jarvis, what is the weather');
  await v.speak('stop notes');
  await v.speak('Jarvis, stop listening');
  assert.equal(v.jarvisCalls.transcribe, 0);
  assert.deepEqual(v.commands, []);
  const reply = v.voice.startReply(); // a typed chat still gets its text; only the voice is off
  reply.push('A silent answer.'); reply.end();
  v.voice.say('Reminder, sir: call Dana.');
  await flush();
  assert.equal(v.jarvisCalls.synthesize, 0);
  assert.equal(v.voice.startCapture('dictation', '', { onUpdate() {}, onEnd() {} }), false);
  assert.equal(v.voice.standingBy, false);
});

test('leaving meeting mode restores listening, and a standby user stays on standby', async () => {
  const awake = await voiceHarness();
  awake.voice.setMeetingMode(true);
  awake.voice.setMeetingMode(false);
  await awake.speak('Jarvis, what is the weather');
  assert.deepEqual(awake.commands, ['what is the weather']);

  const standby = await voiceHarness();
  await standby.speak('Jarvis, stop listening');
  assert.equal(standby.voice.standingBy, true);
  standby.voice.setMeetingMode(true);
  standby.voice.setMeetingMode(false);
  assert.equal(standby.voice.standingBy, true);
  assert.equal(standby.statuses.at(-1), 'Standing by');
  await standby.speak('what is the weather'); // no name: still ignored on standby
  assert.deepEqual(standby.commands, []);
});
