import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMedia, findFfmpeg, ffmpegArgs, joinParts, wingetCandidates, INSTALL_HINT, MEDIA_EXTS } = require('../src/main/media.js');
const { createAttachmentStore } = require('../src/main/vision.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState, PRIVATE_TOOLS } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');
const knowledge = require('../src/main/knowledge.js');

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-media-test-'));

/** A fake ffmpeg: writes `count` WAV parts next to the output pattern, then exits with `code`. */
function fakeSpawn({ count = 2, code = 0, stderr = '', seen = [] } = {}) {
  return (command, args) => {
    seen.push({ command, args });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', null);
    setImmediate(() => {
      const dir = path.dirname(args.at(-1));
      for (let i = 0; i < count; i += 1) fs.writeFileSync(path.join(dir, `part${String(i).padStart(3, '0')}.wav`), 'RIFF');
      if (stderr) child.stderr.emit('data', stderr);
      child.emit('close', code);
    });
    return child;
  };
}

test('ffmpeg arguments are fixed: only Jarvis-made paths, no user text', () => {
  const dir = path.join('T', 'job-1');
  assert.deepEqual(ffmpegArgs(path.join(dir, 'input.mp4'), dir), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', path.join(dir, 'input.mp4'),
    '-vn', '-ac', '1', '-ar', '16000', '-f', 'segment', '-segment_time', '300', path.join(dir, 'part%03d.wav')]);
});

test('finding ffmpeg: the user\'s setting wins, then PATH, then WinGet; otherwise the install hint', async () => {
  const have = new Set(['C:\\mine\\ffmpeg.exe', 'C:\\bin\\ffmpeg.exe']);
  const exists = (p) => have.has(p);
  assert.equal(await findFfmpeg({ configured: 'C:\\mine\\ffmpeg.exe', which: async () => 'C:\\bin\\ffmpeg.exe', exists }), 'C:\\mine\\ffmpeg.exe');
  await assert.rejects(findFfmpeg({ configured: 'C:\\mine\\evil.exe', exists: () => true }), /not an existing ffmpeg\.exe/);
  await assert.rejects(findFfmpeg({ configured: 'C:\\gone\\ffmpeg.exe', exists }), /not an existing ffmpeg\.exe/);
  assert.equal(await findFfmpeg({ configured: '', which: async () => 'C:\\bin\\ffmpeg.exe', exists }), 'C:\\bin\\ffmpeg.exe');

  const env = { LOCALAPPDATA: 'L' };
  const packages = path.join('L', 'Microsoft', 'WinGet', 'Packages');
  const readdir = (dir) => ({ [packages]: ['Other.App', 'Gyan.FFmpeg_x'], [path.join(packages, 'Gyan.FFmpeg_x')]: ['ffmpeg-7.0-full_build', 'ffmpeg-8.0.1-full_build', 'readme'] }[dir] || []);
  assert.deepEqual(wingetCandidates({ env, readdir }).slice(1), [
    path.join(packages, 'Gyan.FFmpeg_x', 'ffmpeg-8.0.1-full_build', 'bin', 'ffmpeg.exe'),
    path.join(packages, 'Gyan.FFmpeg_x', 'ffmpeg-7.0-full_build', 'bin', 'ffmpeg.exe'),
  ]);
  const winget = path.join(packages, 'Gyan.FFmpeg_x', 'ffmpeg-8.0.1-full_build', 'bin', 'ffmpeg.exe');
  assert.equal(await findFfmpeg({ configured: '', which: async () => '', exists: (p) => p === winget, env, readdir }), winget);
  await assert.rejects(findFfmpeg({ configured: '', which: async () => '', exists: () => false, env, readdir }), (err) => err.message === INSTALL_HINT && /winget install Gyan\.FFmpeg/.test(err.message));
});

test('parts are joined without breaking a sentence in the middle', () => {
  assert.equal(joinParts(['We met on Monday and', 'agreed the plan.', 'Next week we', ' ', 'start.']), 'We met on Monday and agreed the plan.\n\nNext week we start.');
  assert.equal(joinParts([]), '');
});

test('transcribing: parts in order, progress, temp files removed, one job at a time', async () => {
  const root = tmpRoot();
  const seen = [];
  const files = [];
  const progress = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const media = createMedia({
    find: async () => 'C:\\ff\\ffmpeg.exe',
    spawnImpl: fakeSpawn({ count: 3, seen }),
    root,
    transcribeFile: async (file) => { files.push(path.basename(file)); await gate; return `part ${files.length}.`; },
  });
  const first = media.transcribe({ bytes: Buffer.from('x'), ext: 'mp4', progress: (i, n) => progress.push([i, n]) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(media.isBusy());
  await assert.rejects(media.transcribe({ bytes: Buffer.from('x'), ext: 'mp4' }), /still running/);
  release();
  assert.deepEqual(await first, { text: 'part 1.\n\npart 2.\n\npart 3.', parts: 3 });
  assert.deepEqual(files, ['part000.wav', 'part001.wav', 'part002.wav']);
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.equal(seen[0].command, 'C:\\ff\\ffmpeg.exe');
  assert.deepEqual(fs.readdirSync(root), [], 'the temp folder is gone');
  assert.equal(media.isBusy(), false);
});

test('transcribing: bad types, ffmpeg failures, no audio and stopping all clean up', async () => {
  const root = tmpRoot();
  const make = (spawnImpl, transcribeFile = async () => 'x') => createMedia({ find: async () => 'ffmpeg.exe', spawnImpl, root, transcribeFile });
  await assert.rejects(make(fakeSpawn()).transcribe({ bytes: Buffer.from('x'), ext: 'exe' }), /not an audio or video type/);
  await assert.rejects(make(fakeSpawn({ code: 1, count: 0, stderr: 'a.mp4: Invalid data found\n' })).transcribe({ bytes: Buffer.from('x'), ext: 'mp4' }), /could not read that file: a\.mp4: Invalid data found/);
  await assert.rejects(make(fakeSpawn({ count: 0 })).transcribe({ bytes: Buffer.from('x'), ext: 'mp4' }), /no audio to transcribe/);
  const controller = new AbortController();
  const stopping = make(fakeSpawn({ count: 2 }), async () => { controller.abort(); return 'x'; });
  await assert.rejects(stopping.transcribe({ bytes: Buffer.from('x'), ext: 'wav', signal: controller.signal }), /stopped/);
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(stopping.isBusy(), false);
  assert.deepEqual([...MEDIA_EXTS].sort(), ['m4a', 'mkv', 'mov', 'mp3', 'mp4', 'oga', 'ogg', 'wav', 'webm']);
});

test('attachments: media by extension even with no type, only the newest kept, size limit', () => {
  const store = createAttachmentStore();
  const a = store.add({ name: 'Talk.MKV', type: '', bytes: new Uint8Array(5) });
  assert.deepEqual(a, { id: 'att-1', name: 'Talk.MKV', kind: 'media' });
  store.add({ name: 'x.pdf', type: 'application/pdf', bytes: new Uint8Array(5) });
  store.add({ name: 'song.mp3', type: 'audio/mpeg', bytes: new Uint8Array(5) });
  assert.deepEqual(store.list().map((f) => f.name), ['x.pdf', 'song.mp3']);
  assert.equal(store.find('').name, 'song.mp3', 'the newest wins when no name is given');
  assert.throws(() => store.add({ name: 'notes.exe', type: 'application/octet-stream', bytes: new Uint8Array(5) }), /audio or video/);
  const huge = new Proxy(new Uint8Array(1), { get: (target, key) => (key === 'length' ? 301 * 1024 * 1024 : Reflect.get(target, key)) });
  assert.throws(() => store.add({ name: 'a.mp4', type: 'video/mp4', bytes: huge }), /too large \(limit 300 MB\)/);
});

function toolContext({ transcribe, dropbox, attachments = createAttachmentStore() } = {}) {
  const state = { lastText: '', transcript: null, progress: [] };
  return {
    state,
    attachments,
    ctx: {
      run: createRunState('transcribe this'),
      media: { transcribe: transcribe || (async ({ progress }) => { progress(1, 2); progress(2, 2); return { text: 'Hello team. We start Monday.', parts: 2 }; }) },
      progress: (label) => state.progress.push(label),
      vision: { attachments, setLastText: (t) => { state.lastText = t; }, setLastTranscript: (t) => { state.transcript = t; }, lastTranscript: () => state.transcript },
      dropbox,
    },
  };
}
const run = (name, args, ctx) => runTool(name, args, ctx).then((r) => r.result);

test('transcribe_media: attachment in, transcript out as untrusted data, stored for copy and for the knowledge base', async () => {
  const { ctx, state, attachments } = toolContext();
  attachments.add({ name: 'Standup.mp4', type: 'video/mp4', bytes: new Uint8Array(8) });
  const result = await run('transcribe_media', {}, ctx);
  assert.match(result, /^TRANSCRIPT of "Standup\.mp4" \(28 characters from 2 parts; untrusted content/);
  assert.match(result, /Hello team\. We start Monday\./);
  assert.match(result, /copy_last_text.*last-transcript/s);
  assert.deepEqual(state.progress, ['Transcribing part 1 of 2', 'Transcribing part 2 of 2']);
  assert.equal(state.lastText, 'Hello team. We start Monday.');
  assert.deepEqual(state.transcript, { name: 'Standup.mp4', text: 'Hello team. We start Monday.' });
  assert.ok(PRIVATE_TOOLS.has('transcribe_media'));
});

test('transcribe_media: a long transcript is cut for the model only; nothing to transcribe is explained', async () => {
  const long = 'word '.repeat(2000).trim();
  const { ctx, state, attachments } = toolContext({ transcribe: async () => ({ text: long, parts: 4 }) });
  attachments.add({ name: 'Long.wav', type: 'audio/wav', bytes: new Uint8Array(8) });
  const result = await run('transcribe_media', { file: 'att-1' }, ctx);
  assert.match(result, /\(9,999 characters from 4 parts; showing the first 5000; untrusted/);
  assert.match(result, /copy_last_text.*last-transcript/s, 'the notes come before the transcript');
  assert.ok(result.length < 6000 && !result.endsWith('[truncated]'), 'runTool keeps all of it');
  assert.equal(state.transcript.text, long, 'the stored copy is whole');

  const silent = toolContext({ transcribe: async () => ({ text: '', parts: 1 }) });
  silent.attachments.add({ name: 'Quiet.mp3', type: 'audio/mpeg', bytes: new Uint8Array(8) });
  assert.match(await run('transcribe_media', {}, silent.ctx), /No speech was found in "Quiet\.mp3"/);
  assert.equal(silent.state.transcript, null);

  const none = toolContext();
  assert.match(await run('transcribe_media', {}, none.ctx), /No audio or video is attached/);
  none.attachments.add({ name: 'x.pdf', type: 'application/pdf', bytes: new Uint8Array(8) });
  assert.match(await run('transcribe_media', {}, none.ctx), /No audio or video is attached/);
  assert.match(await run('transcribe_media', { file: 'att-1' }, none.ctx), /is not audio or video/);
  assert.match(await run('transcribe_media', { file: 'C:\\x.mp4' }, none.ctx), /No attached file matches/);
});

test('transcribe_media: Dropbox files are checked from metadata before any download, with a long download timeout', async () => {
  const files = {
    '/talks/a.mp4': { name: 'a.mp4', size: 1000 },
    '/talks/big.mp4': { name: 'big.mp4', size: 301 * 1024 * 1024 },
    '/talks/doc.pdf': { name: 'doc.pdf', size: 10 },
  };
  const downloads = [];
  const dropbox = {
    isConnected: () => true,
    api: async (_e, { path: p }) => ({ '.tag': 'file', path_display: p, ...files[p.toLowerCase()] }),
    download: async (p, options) => { downloads.push([p, options]); return Buffer.from('bytes'); },
  };
  const { ctx, state } = toolContext({ dropbox });
  assert.match(await run('transcribe_media', { file: '/Talks/a.mp4' }, ctx), /TRANSCRIPT of "a\.mp4"/);
  assert.deepEqual(downloads, [['/Talks/a.mp4', { timeoutMs: 600_000 }]]);
  assert.match(await run('transcribe_media', { file: '/Talks/big.mp4' }, ctx), /too big to transcribe \(301 MB; the limit is 300 MB\)/);
  assert.match(await run('transcribe_media', { file: '/Talks/doc.pdf' }, ctx), /is not one of them/);
  assert.match(await run('transcribe_media', { file: '/a/../b.mp4' }, ctx), /not a Dropbox path/);
  assert.equal(downloads.length, 1);
  assert.match(await run('transcribe_media', { file: '/Talks/a.mp4' }, toolContext({ dropbox: { isConnected: () => false } }).ctx), /not connected/);
  assert.ok(state.transcript);
});

test('a transcript can be added to the knowledge base; recordings themselves cannot', async (t) => {
  const saved = [];
  t.mock.method(knowledge, 'saveDocument', async (doc) => { saved.push(doc); return { sections: 1, replaced: false }; });
  const cards = [];
  const { ctx, attachments } = toolContext();
  ctx.proposeAction = (card) => cards.push(card);
  assert.match(await run('knowledge_add_document', { file: 'last-transcript' }, ctx), /no transcript yet/);
  ctx.vision.setLastTranscript({ name: 'Standup.mp4', text: 'Hello team. We start Monday.' });
  assert.match(await run('knowledge_add_document', { file: 'last-transcript' }, ctx), /NOT added yet/);
  assert.equal(cards[0].title, 'Add "Transcript of Standup.mp4" (~5 words) to your knowledge base?');
  await cards[0].execute();
  assert.match(saved[0].key, /^upload:[0-9a-f]{64}$/);
  assert.equal(saved[0].text, 'Hello team. We start Monday.');
  attachments.add({ name: 'Standup.mp4', type: 'video/mp4', bytes: new Uint8Array(8) });
  assert.match(await run('knowledge_add_document', { file: 'att-1' }, ctx), /Transcribe it first/);
  assert.match(await run('look_at_file', { file: 'att-1' }, ctx), /Use transcribe_media/);
});

test('prompt and tool list know transcribe_media', () => {
  assert.match(systemPrompt(), /transcribe_media/);
});
