import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createTelegram, METHODS } = require('../src/main/telegram.js');
const {
  createVoiceMaker, speechChunks, wavSeconds, ffmpegArgs, voiceWanted, normalizeMode, MAX_CHUNK_CHARS,
} = require('../src/main/telegram-voice.js');
const speech = await import('../src/renderer/speech-utils.mjs');

const TOKEN = '123456:SECRET-token';
const OWNER = 7;
const from = { id: OWNER };
const chat = { id: OWNER, type: 'private' };
const typed = (text) => ({ message: { text, from, chat } });
const voiceNoteMsg = { message: { voice: { file_id: 'f1', file_size: 10 }, from, chat } };

/** 16-bit mono PCM WAV, `seconds` long at 8 kHz (silence). */
function wav(seconds, { rate = 8000, dataSize } = {}) {
  const data = Buffer.alloc(Math.round(seconds * rate) * 2);
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVE', 8);
  head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
  head.write('data', 36); head.writeUInt32LE(dataSize ?? data.length, 40);
  return Buffer.concat([head, data]);
}

/** A Telegram with every network call faked; sendVoice bodies are multipart FormData. */
function makeTelegram({ settings = {}, makeVoice, onRequest, failVoiceUpload = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-tgvoice-'));
  const storeFile = path.join(dir, 'telegram.json');
  fs.writeFileSync(storeFile, JSON.stringify({ owner: { userId: OWNER, chatId: OWNER }, offset: 0 }));
  const calls = [];
  let id = 100;
  const fetchImpl = async (url, init = {}) => {
    if (/\/file\/bot/.test(url)) return { ok: true, status: 200, arrayBuffer: async () => Buffer.from('ogg') };
    const method = /\/bot[^/]+\/(\w+)$/.exec(url)[1];
    const multipart = init.body instanceof FormData;
    const body = multipart
      ? Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, typeof v === 'string' ? v : { size: v.size, type: v.type, name: v.name }]))
      : JSON.parse(init.body || '{}');
    calls.push({ method, body, multipart, headers: init.headers });
    if (method === 'sendVoice' && failVoiceUpload) return { ok: false, status: 400, json: async () => ({ ok: false, description: 'bad file' }) };
    const result = method === 'sendMessage' || method === 'sendVoice' ? { message_id: (id += 1) } : method === 'getFile' ? { file_path: 'voice/f.oga' } : true;
    return { ok: true, status: 200, json: async () => ({ ok: true, result }) };
  };
  const make = () => createTelegram({
    fetchImpl,
    token: () => TOKEN,
    settings: () => ({ enabled: true, notify: ['reminders'], quietHours: '', ...settings }),
    storeFile,
    actions: { confirm: async () => ({}), cancel() {}, undo: async () => ({}) },
    reminders: { done() {}, snooze() {} },
    parseYesNo: () => null,
    isBusy: () => false,
    stopCurrent() {},
    transcribe: async () => 'what is the weather',
    onRequest: onRequest || (async ({ text }) => ({ reply: `echo: ${text}` })),
    makeVoice,
    random: () => 123456,
    sleep: async () => {},
  });
  return { telegram: make(), make, calls, storeFile, of: (m) => calls.filter((c) => c.method === m) };
}

const NOTE = { bytes: Buffer.from('OggS-fake'), duration: 3 };
const okVoice = () => { const seen = []; const fn = async (o) => { seen.push(o.text); return NOTE; }; fn.seen = seen; return fn; };
const longReply = 'This is a sentence of moderate length. '.repeat(40).trim(); // ~1560 chars

test('voice mode logic: auto follows the request, on and off are absolute, junk means auto', () => {
  assert.equal(voiceWanted('auto', true), true);
  assert.equal(voiceWanted('auto', false), false);
  assert.equal(voiceWanted('on', false), true);
  assert.equal(voiceWanted('off', true), false);
  assert.equal(normalizeMode('loud'), 'auto');
  assert.equal(normalizeMode(undefined), 'auto');
});

test('auto: a voice note gets a voice reply, a typed message gets text only', async () => {
  const t = makeTelegram({ makeVoice: okVoice() });
  await t.telegram.handleUpdate(typed('hello'));
  assert.equal(t.of('sendVoice').length, 0);
  assert.equal(t.of('sendMessage').at(-1).body.text, 'echo: hello');
  await t.telegram.handleUpdate(voiceNoteMsg);
  assert.equal(t.of('sendVoice').length, 1);
});

test('/voice on and off change the mode; the state wins over settings and survives a restart', async () => {
  const t = makeTelegram({ makeVoice: okVoice(), settings: { voice: 'off' } });
  await t.telegram.handleUpdate(voiceNoteMsg);
  assert.equal(t.of('sendVoice').length, 0); // settings say off
  await t.telegram.handleUpdate(typed('/voice on'));
  assert.equal(t.of('sendMessage').at(-1).body.text, 'Voice replies: on.');
  assert.equal(JSON.parse(fs.readFileSync(t.storeFile, 'utf8')).voice, 'on');
  await t.telegram.handleUpdate(typed('typed again'));
  assert.equal(t.of('sendVoice').length, 1); // on beats settings off, even for typed requests
  await t.make().handleUpdate(typed('after restart')); // a new instance reads the state file
  assert.equal(t.of('sendVoice').length, 2);
  await t.telegram.handleUpdate(typed('/voice off'));
  await t.telegram.handleUpdate(voiceNoteMsg);
  assert.equal(t.of('sendVoice').length, 2);
  await t.telegram.handleUpdate(typed('/voice auto'));
  assert.equal(t.of('sendMessage').at(-1).body.text, 'Voice replies: auto.');
  await t.telegram.handleUpdate(typed('/voice loud'));
  assert.match(t.of('sendMessage').at(-1).body.text, /Use \/voice on/);
  assert.equal(JSON.parse(fs.readFileSync(t.storeFile, 'utf8')).voice, 'auto');
});

test('a reply over 1024 characters: text first, then the note attached to that text message', async () => {
  const t = makeTelegram({ makeVoice: okVoice(), settings: { voice: 'on' }, onRequest: async () => ({ reply: longReply, links: [{ title: 'Site', url: 'https://example.com/a' }] }) });
  await t.telegram.handleUpdate(typed('tell me a lot'));
  const order = t.calls.map((c) => c.method).filter((m) => m === 'sendMessage' || m === 'sendVoice');
  assert.deepEqual(order, ['sendMessage', 'sendVoice']);
  const voice = t.of('sendVoice')[0];
  assert.match(t.of('sendMessage')[0].body.text, /Links:\n1\. Site — https:\/\/example\.com\/a/);
  assert.equal(JSON.parse(voice.body.reply_parameters).message_id, 101); // the id sendMessage returned
  assert.equal(voice.body.caption, undefined);
  assert.ok(t.of('sendChatAction').some((c) => c.body.action === 'record_voice'));
});

test('a reply of 1024 characters or fewer: ONE sendVoice with the full text as caption, no separate text', async () => {
  const t = makeTelegram({ makeVoice: okVoice(), settings: { voice: 'on' }, onRequest: async () => ({ reply: 'Sunny, 59 degrees.', links: [{ title: 'Wx', url: 'https://wx.example/' }] }) });
  await t.telegram.handleUpdate(typed('weather'));
  assert.equal(t.of('sendMessage').length, 0);
  const [voice] = t.of('sendVoice');
  assert.equal(voice.body.caption, 'Sunny, 59 degrees.\n\nLinks:\n1. Wx — https://wx.example/');
  assert.equal(voice.body.duration, '3');
  assert.equal(voice.body.chat_id, String(OWNER));
  assert.equal(voice.multipart, true);
  assert.equal(voice.headers, undefined); // fetch sets the multipart boundary itself
  assert.equal(voice.body.voice.name, 'voice.ogg');
  assert.equal(voice.body.voice.type, 'audio/ogg');
});

test('VoiceBox failure: the text is still sent, then one unavailable line, and no sendVoice', async () => {
  const failing = async () => { throw new Error('VoiceBox is not running'); };
  for (const reply of ['Short answer.', longReply]) {
    const t = makeTelegram({ makeVoice: failing, settings: { voice: 'on' }, onRequest: async () => ({ reply }) });
    await t.telegram.handleUpdate(typed('go'));
    assert.equal(t.of('sendVoice').length, 0);
    const texts = t.of('sendMessage').map((c) => c.body.text);
    assert.equal(texts[0], reply);
    assert.equal(texts.at(-1), '(Voice note unavailable: VoiceBox is not running.)');
    assert.ok(texts.every((x) => !x.includes('!')));
  }
});

test('a rejected upload still leaves the text (short and long)', async () => {
  for (const reply of ['Short answer.', longReply]) {
    const t = makeTelegram({ makeVoice: okVoice(), settings: { voice: 'on' }, failVoiceUpload: true, onRequest: async () => ({ reply }) });
    await t.telegram.handleUpdate(typed('go'));
    const texts = t.of('sendMessage').map((c) => c.body.text);
    assert.equal(texts[0], reply);
    assert.equal(texts.at(-1), '(Voice note unavailable: the upload failed.)');
  }
});

test('the spoken text drops URLs, markdown and the Links list; the sent text keeps them', async () => {
  const mv = okVoice();
  const reply = 'Read **this** at https://example.com/page now. It is 59° out.';
  const t = makeTelegram({ makeVoice: mv, settings: { voice: 'on' }, onRequest: async () => ({ reply, links: [{ title: 'Page', url: 'https://example.com/page' }] }) });
  await t.telegram.handleUpdate(typed('go'));
  assert.equal(mv.seen[0], reply); // the model's reply only, never the Links block
  assert.ok(!mv.seen[0].includes('Links:'));
  assert.ok(t.of('sendVoice')[0].body.caption.includes('https://example.com/page'));
  assert.deepEqual(speechChunks(reply, speech), ['Read this at now.', 'It is 59 degrees out.']);
});

test('chunking: no chunk over 400 characters, nothing lost, order kept', () => {
  const noStops = Array.from({ length: 260 }, (_, i) => `word${i}`).join(' '); // one ~1800-character "sentence"
  const many = Array.from({ length: 60 }, (_, i) => `Sentence number ${i} says something useful here.`).join(' ');
  for (const reply of [noStops, many, `${many} ${noStops}.`]) {
    const chunks = speechChunks(reply, speech);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((c) => c.length <= MAX_CHUNK_CHARS), 'a chunk is over 400');
    const norm = (s) => s.replace(/[.\s]+/g, ' ').trim();
    assert.equal(norm(chunks.join(' ')), norm(reply));
  }
  assert.deepEqual(speechChunks('```js\nconst a = 1\n```', speech), []); // code only: nothing to say
});

test('wavSeconds reads the duration from the headers, including a streamed WAV with a bogus data size', () => {
  assert.equal(wavSeconds(wav(2)), 2);
  assert.equal(wavSeconds(wav(0.5)), 0.5);
  assert.equal(wavSeconds(wav(1.5, { dataSize: 0xffffffff })), 1.5);
  assert.equal(wavSeconds(wav(1.5, { dataSize: 0 })), 1.5);
  assert.equal(wavSeconds(Buffer.from('not a wav at all, just text padding bytes here...')), 0);
});

/** A fake ffmpeg: writes the output file named by the last argument, then closes with `code`. */
function fakeSpawn({ code = 0, hang = false } = {}) {
  const spawned = [];
  const impl = (exe, args, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => child.emit('close', null);
    spawned.push({ exe, args, opts });
    if (!hang) {
      setImmediate(() => {
        if (code === 0) fs.writeFileSync(args.at(-1), 'OggS-from-ffmpeg');
        else child.stderr.emit('data', 'Unknown encoder libopus\n');
        child.emit('close', code);
      });
    }
    return child;
  };
  impl.spawned = spawned;
  return impl;
}

function makeMaker(over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voiceroot-'));
  const spawnImpl = over.spawnImpl || fakeSpawn();
  const maker = createVoiceMaker({
    synthesize: over.synthesize || (async () => wav(1)), // 1 s per chunk
    findFfmpeg: async () => 'C:\\tools\\ffmpeg.exe',
    spawnImpl,
    root,
  });
  return { maker, root, spawnImpl };
}

test('voice maker: fixed ffmpeg args (no reply text), duration from WAV headers, temp folder deleted', async () => {
  const { maker, root, spawnImpl } = makeMaker();
  const note = await maker.make({ text: 'TOPSECRETWORD appears in this very reply. And a second sentence follows after it.' });
  assert.equal(note.bytes.toString(), 'OggS-from-ffmpeg');
  assert.equal(note.duration, 2); // two chunks of 1 s
  const [{ exe, args }] = spawnImpl.spawned;
  assert.equal(exe, 'C:\\tools\\ffmpeg.exe');
  assert.deepEqual(args, ffmpegArgs(args[9], args.at(-1)));
  assert.deepEqual(args.slice(0, 9), ['-nostdin', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i']);
  assert.deepEqual(args.slice(10, -1), ['-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', '-application', 'voip']);
  assert.ok(args[9].endsWith('list.txt') && args.at(-1).endsWith('voice.ogg'));
  assert.ok(!JSON.stringify(spawnImpl.spawned).includes('TOPSECRET'));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('voice maker: the concat list holds only generated file names, in sentence order', async () => {
  let listText = '';
  const spawnImpl = (exe, args, opts) => {
    listText = fs.readFileSync(args[9], 'utf8');
    return fakeSpawn()(exe, args, opts);
  };
  const { maker } = makeMaker({ spawnImpl });
  await maker.make({ text: 'First sentence is here. Second sentence is here. Third sentence is here.' });
  assert.match(listText, /^file 'chunk0000\.wav'\nfile 'chunk0001\.wav'/);
  assert.ok(!/sentence/.test(listText));
});

test('voice maker: the temp folder is deleted when VoiceBox fails, ffmpeg fails, or the request is stopped', async () => {
  const text = 'Hello there, this is long enough to say.';
  const a = makeMaker({ synthesize: async () => { throw new Error('VoiceBox is not reachable'); } });
  await assert.rejects(a.maker.make({ text }), /VoiceBox is not reachable/);
  assert.deepEqual(fs.readdirSync(a.root), []);

  const b = makeMaker({ spawnImpl: fakeSpawn({ code: 1 }) });
  await assert.rejects(b.maker.make({ text }), /Unknown encoder libopus/);
  assert.deepEqual(fs.readdirSync(b.root), []);

  const ctl = new AbortController();
  const c = makeMaker({ spawnImpl: fakeSpawn({ hang: true }) });
  const pending = c.maker.make({ text, signal: ctl.signal });
  await new Promise((r) => setTimeout(r, 50)); // ffmpeg is running now
  ctl.abort();
  await assert.rejects(pending, /stopped/);
  assert.deepEqual(fs.readdirSync(c.root), []);

  const d = makeMaker();
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(d.maker.make({ text, signal: pre.signal }), /stopped/);
  assert.deepEqual(fs.readdirSync(d.root), []);
});

test('voice maker: a reply with nothing to say (code only) gives null', async () => {
  const { maker, root } = makeMaker();
  assert.equal(await maker.make({ text: '```\ncode only\n```' }), null);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('sendVoice is on the allowlist, goes only to the owner chat, and strangers cause no upload', async () => {
  assert.ok(METHODS.has('sendVoice'));
  const mv = okVoice();
  const t = makeTelegram({ makeVoice: mv, settings: { voice: 'on' } });
  await t.telegram.handleUpdate({ message: { text: 'hi', from: { id: 99 }, chat: { id: 99, type: 'private' } } });
  await t.telegram.handleUpdate({ message: { text: 'hi', from, chat: { id: -5, type: 'group' } } });
  assert.equal(t.calls.length, 0);
  await t.telegram.handleUpdate(typed('hi'));
  assert.ok(t.of('sendVoice').every((c) => c.body.chat_id === String(OWNER)));
  assert.equal(mv.seen.length, 1);
});

test('approval cards, notifications and /status stay text only', async () => {
  const mv = okVoice();
  const t = makeTelegram({ makeVoice: mv, settings: { voice: 'on' } });
  await t.telegram.handleUpdate(typed('/status'));
  await t.telegram.notify('reminders', 'Reminder: call Sam');
  await t.telegram.onChannel('jarvis:confirm', { id: 'c1', heading: 'Approve', title: 'Do it?', details: ['x'] });
  assert.equal(t.of('sendVoice').length, 0);
  assert.equal(mv.seen.length, 0);
});

test('voicebox queue: PC speech goes before waiting background (phone) synthesis', async () => {
  const realFetch = globalThis.fetch;
  const order = [];
  const gates = [];
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/profiles')) return { ok: true, json: async () => [{ id: 'p1', name: 'Jarvis' }] };
    order.push(JSON.parse(init.body).text);
    await new Promise((resolve) => gates.push(resolve));
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(4) };
  };
  try {
    const voicebox = require('../src/main/voicebox.js');
    const first = voicebox.synthesize('bg1', undefined, { background: true });
    const second = voicebox.synthesize('bg2', undefined, { background: true });
    const pc = voicebox.synthesize('pc');
    const stopped = new AbortController();
    const dropped = voicebox.synthesize('bg3', stopped.signal, { background: true });
    stopped.abort();
    await assert.rejects(dropped, /stopped/);
    const release = async () => { while (!gates.length) await new Promise((r) => setImmediate(r)); gates.shift()(); };
    await release(); await first;
    await release(); await pc;
    await release(); await second;
    assert.deepEqual(order, ['bg1', 'pc', 'bg2']);
  } finally {
    globalThis.fetch = realFetch;
  }
});
