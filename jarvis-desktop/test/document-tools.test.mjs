import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseMarkdown, toDocx, chatMarkdown, dayMarkdown } = require('../src/main/document-tools.js');
const { safeFileName } = require('../src/main/premiere-tools.js');
const { runTool, TOOL_SPECS } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');
const { unzipSync, strFromU8 } = require('fflate'); // comes with docx

function context(extra = {}) {
  const cards = [];
  const trashed = [];
  return {
    cards,
    trashed,
    ctx: {
      run: createRunState('save that'),
      proposeAction: (card) => cards.push(card),
      documentsDir: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-docs-')), 'Jarvis'),
      trashItem: async (file) => { trashed.push(file); },
      ...extra,
    },
  };
}
const run = (name, args, ctx) => runTool(name, args, ctx).then((r) => r.result);

test('save_document: a card first, then the file; Undo recycles exactly that file', async () => {
  const { ctx, cards, trashed } = context();
  const result = await run('save_document', { title: '..\\..\\Proposal: Q3.docx', content: 'Hello\u0007 there\r\nsecond line', format: 'txt' }, ctx);
  assert.match(result, /NOT saved yet/);
  assert.equal(fs.existsSync(ctx.documentsDir), false, 'nothing is written before approval');
  const [card] = cards;
  assert.equal(card.title, 'Proposal Q3.txt');
  assert.deepEqual(card.details, [`Folder: ${ctx.documentsDir}`, 'text file, ~4 words', 'Starts: Hello there\nsecond line']);
  assert.doesNotMatch(JSON.stringify(card), /!/);

  const done = await card.execute();
  const file = path.join(ctx.documentsDir, 'Proposal Q3.txt');
  assert.equal(done.savedFile, file);
  assert.equal(fs.readFileSync(file, 'utf8'), 'Hello there\nsecond line\n');
  await done.undo();
  assert.deepEqual(trashed, [file]);
});

test('save_document never overwrites, even a file that appears after the card', async () => {
  const { ctx, cards } = context();
  fs.mkdirSync(ctx.documentsDir, { recursive: true });
  fs.writeFileSync(path.join(ctx.documentsDir, 'Notes.md'), 'old');
  await run('save_document', { title: 'Notes', content: 'new', format: 'md' }, ctx);
  assert.equal(cards[0].title, 'Notes-2.md');
  fs.writeFileSync(path.join(ctx.documentsDir, 'Notes-2.md'), 'someone else');
  await assert.rejects(cards[0].execute(), /EEXIST/);
  assert.equal(fs.readFileSync(path.join(ctx.documentsDir, 'Notes-2.md'), 'utf8'), 'someone else');
});

test('save_document refuses empty, oversize and unknown formats; the preview stops at 800 characters', async () => {
  const { ctx, cards } = context();
  assert.match(await run('save_document', { title: 't', content: '  ' }, ctx), /no text to save/);
  assert.match(await run('save_document', { title: 't', content: 'x'.repeat(100_001) }, ctx), /limit is 100,000/);
  assert.match(await run('save_document', { title: 't', content: 'x', format: 'exe' }, ctx), /docx, md or txt files only/);
  assert.equal(cards.length, 0);
  await run('save_document', { title: 't', content: 'y'.repeat(900) }, ctx);
  assert.equal(cards[0].title, 't.docx', 'docx is the default');
  assert.equal(cards[0].details[2], `Starts: ${'y'.repeat(800)}…`);
});

test('file names keep accents and avoid Windows device names', () => {
  assert.equal(safeFileName('Résumé für Zoë', 'x'), 'Résumé für Zoë');
  assert.equal(safeFileName('CON', 'x'), 'file CON');
  assert.equal(safeFileName('../..', 'Jarvis document'), 'Jarvis document');
});

test('markdown maps to headings, bullets, numbered lists and bold only', async () => {
  const text = '# Title\n\n- one **bold** word\n1. first\n\n2. second\nPlain\n1) again\n[a link](x) 2 * 3 ** 2';
  assert.deepEqual(parseMarkdown(text), [
    { type: 'heading', level: 1, runs: [{ text: 'Title' }] },
    { type: 'bullet', runs: [{ text: 'one ' }, { text: 'bold', bold: true }, { text: ' word' }] },
    { type: 'number', list: 1, runs: [{ text: 'first' }] },
    { type: 'number', list: 1, runs: [{ text: 'second' }] },
    { type: 'text', runs: [{ text: 'Plain' }] },
    { type: 'number', list: 2, runs: [{ text: 'again' }] },
    { type: 'text', runs: [{ text: '[a link](x) 2 * 3 ** 2' }] },
  ]);
  const xml = strFromU8(unzipSync(await toDocx(text))['word/document.xml']);
  assert.match(xml, /<w:pStyle w:val="Heading1"\/>/);
  assert.equal(xml.match(/<w:numPr>/g).length, 4, 'one bullet and three numbered items');
  assert.match(xml, /<w:b\/>.*?<w:t[^>]*>bold<\/w:t>/);
  assert.doesNotMatch(xml, /\*\*bold/);
});

test('export "this chat" takes the whole chat without the export request', async () => {
  const messages = [
    { role: 'system', content: 'voice style' },
    { role: 'user', content: 'Look at this\n\n[Attached: "a.pdf" (pdf, att-1). look_at_file shows images and PDFs, transcribe_media transcribes audio and video.]' },
    { role: 'assistant', content: 'It is a report.' },
    { role: 'user', content: 'export this chat' },
  ];
  assert.equal(chatMarkdown(messages), '**You:**\n\nLook at this\n\n(Attached: "a.pdf" (pdf, att-1))\n\n**Jarvis:**\n\nIt is a report.');
  const { ctx, cards } = context();
  ctx.run.messages = messages;
  await run('export_conversation', {}, ctx);
  assert.match(cards[0].title, /^Jarvis chat \d{4}-\d{2}-\d{2}\.md$/);
  const done = await cards[0].execute();
  const written = fs.readFileSync(done.savedFile, 'utf8');
  assert.match(written, /It is a report\./);
  assert.doesNotMatch(written, /voice style|export this chat/);

  const empty = context();
  empty.ctx.run.messages = [{ role: 'user', content: 'export this chat' }];
  assert.match(await run('export_conversation', {}, empty.ctx), /nothing to export/);
});

test('export "today" reads the local log and marks shortened replies', async () => {
  const entries = [{ at: '2026-01-05T15:00:00.000Z', user: 'hi', reply: 'a'.repeat(300) }, { at: '2026-01-05T16:00:00.000Z', user: 'bye', reply: 'Bye.' }];
  const body = dayMarkdown(entries);
  assert.equal(body.match(/\(reply shortened\)/g).length, 1);
  const asked = [];
  const { ctx, cards } = context({ conversationLog: { read: (day) => { asked.push(day); return entries; } } });
  await run('export_conversation', { scope: 'today' }, ctx);
  assert.match(cards[0].title, /^Jarvis conversations \d{4}-\d{2}-\d{2}\.md$/);
  assert.match(asked[0], /^\d{4}-\d{2}-\d{2}$/);
});

test('routing: writing stays with Jarvis, not Freebuff or Hermes', () => {
  const spec = (name) => TOOL_SPECS.find((t) => t.function.name === name).function;
  assert.match(spec('freebuff_handoff').description, /ONLY for code and Premiere editing, never for writing/);
  assert.deepEqual(spec('freebuff_handoff').parameters.properties.kind.enum, ['coding', 'premiere']);
  assert.doesNotMatch(spec('hermes_task').description, /writing or organizing/);
  const prompt = systemPrompt();
  assert.match(prompt, /Writing jobs \(proposals, posts, carousels, emails, video scripts\) are your own work/);
  assert.match(prompt, /save_document/);
  assert.match(prompt, /export_conversation/);
  assert.doesNotMatch(prompt, /writing or organizing files/);
});
