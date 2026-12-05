import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Never touch the real graph: the script calls are replaced below, and there are no settings.
delete process.env.NEO4J_PASSWORD;
process.env.JARVIS_ENV_FILE = path.join(os.tmpdir(), 'jarvis-test-no-such.env');

const knowledge = require('../src/main/knowledge.js');
const { createAttachmentStore, ocrText } = require('../src/main/vision.js');
const { runTool, TOOL_SPECS } = require('../src/main/tools.js');
const { createRunState, PRIVATE_TOOLS } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');

const PDF = Buffer.from('%PDF-1.4 synthetic');

/** A context with one attached PDF and a fake OCR; cards and downloads are recorded. */
let nextCardId = 0; // unique across contexts: the tool remembers its waiting card between calls
function context({ pages = [['The symposium keynote covered hormone therapy.']], pageCount = pages.length, dropbox, names = ['Symposium.pdf'], userText = 'add this to your knowledge', pending = new Set() } = {}) {
  const attachments = createAttachmentStore();
  names.forEach((name, i) => attachments.add({ name, type: 'application/pdf', bytes: i ? Buffer.concat([PDF, Buffer.from(name)]) : PDF }));
  const cards = [];
  const ocrCalls = [];
  return {
    cards,
    ocrCalls,
    pending,
    ctx: {
      run: createRunState(userText),
      proposeAction: (card) => { cards.push(card); const id = `card-${++nextCardId}`; pending.add(id); return id; },
      actionPending: (id) => pending.has(id),
      vision: {
        attachments,
        ocrText,
        ocrBytes: async (bytes, ext, options) => {
          ocrCalls.push({ ext, options });
          return { pages: pages.map((lines, i) => ({ page: i + 1, lines })), pageCount };
        },
      },
      dropbox,
    },
  };
}

const run = (file, ctx) => runTool('knowledge_add_document', { file }, ctx).then((r) => r.result);

test('an attached PDF shows a card; saving happens only on approval, and Undo deletes it', async (t) => {
  const saved = [];
  const deleted = [];
  t.mock.method(knowledge, 'saveDocument', async (doc) => { saved.push(doc); return { sections: 2, replaced: false, embedded: 3 }; });
  t.mock.method(knowledge, 'deleteDocument', async (key) => { deleted.push(key); });
  const { ctx, cards, ocrCalls } = context();

  const result = await run('att-1', ctx);
  assert.match(result, /NOT added yet/);
  assert.doesNotMatch(result, /hormone/, 'the document text does not go back to the model');
  assert.deepEqual(ocrCalls, [{ ext: 'pdf', options: { maxPages: 100 } }]);
  assert.equal(saved.length, 0);
  const [card] = cards;
  assert.equal(card.title, 'Add "Symposium.pdf" (1 page, ~6 words) to your knowledge base?');
  assert.deepEqual(card.details, ['From the file you attached', 'Starts: The symposium keynote covered hormone therapy.']);
  assert.doesNotMatch(JSON.stringify(card), /!/);

  const done = await card.execute();
  const key = `upload:${createHash('sha256').update(PDF).digest('hex')}`;
  assert.deepEqual(saved, [{ key, name: 'Symposium.pdf', source: 'upload', path: null, text: 'The symposium keynote covered hormone therapy.' }]);
  assert.match(done.doneTitle, /Added in your knowledge: Symposium\.pdf/);
  assert.match(done.memory, /knowledge_search, kind section/);
  await done.undo();
  assert.deepEqual(deleted, [key]);
});

test('the card preview stops at 300 characters', async () => {
  const { ctx, cards } = context({ pages: [['a'.repeat(900)], ['page two']] });
  await run('', ctx);
  assert.equal(cards[0].details[1], `Starts: --- page 1 ---\n${'a'.repeat(300 - 15)}…`);
  assert.match(cards[0].title, /\(2 pages, /);
});

test('a failed embedding is said plainly and can still be undone', async (t) => {
  t.mock.method(knowledge, 'saveDocument', async () => ({ sections: 1, replaced: true, embed_error: 'Failed to connect to Ollama' }));
  const { ctx, cards } = context();
  await run('att-1', ctx);
  const done = await cards[0].execute();
  assert.match(done.doneTitle, /Replaced/);
  assert.match(done.spoken, /cannot be searched by content/);
  assert.equal(typeof done.undo, 'function');
});

test('too many pages, too much text, or no text: refused with no card', async () => {
  const long = context({ pageCount: 140 });
  assert.match(await run('att-1', long.ctx), /has 140 pages; the limit for your knowledge is 100/);
  const huge = context({ pages: [['x'.repeat(200_001)]] });
  assert.match(await run('att-1', huge.ctx), /too long for your knowledge \(200,001 characters; the limit is 200,000\)/);
  const blank = context({ pages: [[], []] });
  assert.match(await run('att-1', blank.ctx), /No text could be read/);
  assert.equal(long.cards.length + huge.cards.length + blank.cards.length, 0);
});

test('a path that is not an attachment or a Dropbox path is refused', async () => {
  let calls = 0;
  const { ctx, cards } = context({ dropbox: { isConnected: () => true, api: async () => { calls += 1; }, download: async () => { calls += 1; } } });
  for (const bad of ['C:\\Users\\me\\secret.pdf', '..\\..\\secret.pdf', '/Work/../secret.pdf', 'https://example.com/a.pdf']) {
    assert.match(await run(bad, ctx), /Tool error: (No attached file matches|.*is not a Dropbox path)/, bad);
  }
  assert.equal(calls, 0);
  assert.equal(cards.length, 0);
});

test('a Dropbox text file is keyed on its lower-case path; unreadable and oversize files are not downloaded', async (t) => {
  const saved = [];
  t.mock.method(knowledge, 'saveDocument', async (doc) => { saved.push(doc); return { sections: 1, replaced: false }; });
  const files = {
    '/work/notes.txt': { name: 'Notes.txt', size: 20 },
    '/work/clip.mp4': { name: 'clip.mp4', size: 20 },
    '/work/big.pdf': { name: 'big.pdf', size: 60 * 1024 * 1024 },
  };
  const downloads = [];
  const dropbox = {
    isConnected: () => true,
    api: async (_endpoint, { path: p }) => ({ '.tag': 'file', path_lower: p.toLowerCase(), path_display: p, ...files[p.toLowerCase()] }),
    download: async (p) => { downloads.push(p); return Buffer.from('Budget is approved.'); },
  };
  const first = context({ dropbox });
  await run('/Work/Notes.txt', first.ctx);
  assert.equal(first.cards[0].title, 'Add "Notes.txt" (~3 words) to your knowledge base?');
  assert.equal(first.cards[0].details[0], 'From Dropbox: /Work/Notes.txt');
  await first.cards[0].execute();
  assert.deepEqual(saved, [{ key: '/work/notes.txt', name: 'Notes.txt', source: 'dropbox', path: '/Work/Notes.txt', text: 'Budget is approved.' }]);

  assert.match(await run('/Work/clip.mp4', context({ dropbox }).ctx), /can't read \.mp4/);
  assert.match(await run('/Work/big.pdf', context({ dropbox }).ctx), /too big to read here/);
  assert.deepEqual(downloads, ['/Work/Notes.txt']);
  assert.match(await run('/Work/Notes.txt', context({ dropbox: { isConnected: () => false } }).ctx), /not connected/);
});

test('wiring: private for egress, searchable kinds, prompt line', () => {
  assert.ok(PRIVATE_TOOLS.has('knowledge_add_document'));
  assert.equal(knowledge.KINDS.document, 'Document');
  assert.equal(knowledge.KINDS.section, 'Section');
  const search = TOOL_SPECS.find((s) => s.function.name === 'knowledge_search').function;
  assert.ok(['document', 'section'].every((k) => search.parameters.properties.kind.enum.includes(k)));
  assert.match(systemPrompt(), /knowledge_add_document/);
});

test('a section result names its document, keeps its text and links its Dropbox file', () => {
  const body = `${'word '.repeat(260)}the final answer`; // past the 400-character limit of other results
  const text = knowledge.describeSearch('answer', [{
    labels: ['Section'], name: 'Report.pdf part 2', document: 'Report.pdf', source: 'dropbox', path: '/Work/Report.pdf', description: body, links: [],
  }]);
  assert.match(text, /in document "Report\.pdf"/);
  assert.match(text, /the final answer/);
  assert.match(text, /Link: https:\/\/www\.dropbox\.com\/home\/Work\?preview=Report\.pdf/);
});

// ---------- several documents at once (2026-12-01: a 3-PDF request added only one and Jarvis claimed all three) ----------

const runArgs = (args, ctx) => runTool('knowledge_add_document', args, ctx).then((r) => r.result);
const attachedNote = (names) => `let's add these to your knowledge ${names.map((n, i) => `[Attached: "${n}" (pdf, att-${i + 1})]`).join(' ')}`;
const THREE = ['A.pdf', 'B.pdf', 'C.pdf'];

test('three attachments in the message with no arguments: ONE card listing all three', async () => {
  const { ctx, cards } = context({ names: THREE, userText: attachedNote(THREE), pages: [['one two three'], ['four five']] });
  const result = await runArgs({}, ctx);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Add 3 documents (6 pages, ~39 words) to your knowledge base?');
  assert.equal(cards[0].confirmLabel, 'Add all 3');
  assert.deepEqual(cards[0].details, THREE.map((n) => `• ${n} — 2 pages, ~13 words — attached`));
  assert.match(result, /^Proposed adding 3 documents: A\.pdf, B\.pdf, C\.pdf\. NOT added yet: the user must approve the card\.$/);
  assert.doesNotMatch(JSON.stringify(cards[0]), /!/);
});

test('files with one bad reference: the card lists the rest plus the skipped one and why', async () => {
  const { ctx, cards } = context({ names: ['A.pdf', 'B.pdf'] });
  const result = await runArgs({ files: ['att-1', 'att-9', 'att-2'] }, ctx);
  assert.equal(cards.length, 1);
  assert.match(cards[0].title, /^Add 2 documents/);
  const skipped = cards[0].details.filter((d) => d.startsWith('Skipped: att-9 — '));
  assert.equal(skipped.length, 1);
  assert.match(result, /A\.pdf, B\.pdf \(skipped: att-9 — /);
});

test('nothing readable: no card and the reasons are given', async () => {
  const { ctx, cards } = context({ names: ['A.pdf', 'B.pdf'], pages: [[]] });
  const result = await runArgs({ files: ['att-1', 'att-2'] }, ctx);
  assert.equal(cards.length, 0);
  assert.match(result, /att-1 — .*No text could be read/);
  assert.match(result, /att-2 — /);
});

test('saving is sequential, one failure does not stop the rest, and Undo deletes only what was saved', async (t) => {
  let running = 0;
  let overlapped = false;
  const saved = [];
  const deleted = [];
  t.mock.method(knowledge, 'saveDocument', async (doc) => {
    running += 1;
    if (running > 1) overlapped = true;
    await new Promise((r) => setImmediate(r));
    running -= 1;
    if (doc.name === 'B.pdf') throw new Error('Neo4j is down');
    saved.push(doc.name);
    return { sections: 1, replaced: false };
  });
  t.mock.method(knowledge, 'deleteDocument', async (key) => { deleted.push(key); });
  const { ctx, cards } = context({ names: THREE, userText: attachedNote(THREE) });
  await runArgs({}, ctx);
  const done = await cards[0].execute();
  assert.equal(overlapped, false);
  assert.deepEqual(saved, ['A.pdf', 'C.pdf']);
  assert.equal(done.doneTitle, 'Added 2 of 3; 1 failed');
  assert.match(done.text, /B\.pdf: .*Neo4j is down/);
  assert.match(done.memory, /A\.pdf.*C\.pdf/);
  assert.match(done.memory, /NOT added.*B\.pdf/);
  await done.undo();
  assert.equal(deleted.length, 2);
  assert.ok(!deleted.some((k) => k.includes(createHash('sha256').update(Buffer.concat([PDF, Buffer.from('B.pdf')])).digest('hex'))));
});

test('all saved: "Added 3 of 3"', async (t) => {
  t.mock.method(knowledge, 'saveDocument', async () => ({ sections: 1, replaced: false }));
  const { ctx, cards } = context({ names: THREE, userText: attachedNote(THREE) });
  await runArgs({}, ctx);
  assert.equal((await cards[0].execute()).doneTitle, '✓ Added 3 of 3 to your knowledge');
});

test('a second call while the first card is pending shows both documents; after it is answered, only the new one', async () => {
  const { ctx, cards, pending } = context({ names: ['A.pdf', 'B.pdf', 'C.pdf'] });
  await runArgs({ files: ['att-1'] }, ctx);
  ctx.run = createRunState('add this one too'); // a new request
  await runArgs({ files: ['att-2'] }, ctx);
  assert.match(cards[1].title, /^Add 2 documents/);
  assert.deepEqual(cards[1].details.map((d) => d.split(' — ')[0]), ['• A.pdf', '• B.pdf']);
  ctx.run = createRunState('again');
  assert.match(await runArgs({ files: ['att-2'] }, ctx), /already waiting/); // same file again: nothing new, the card stays
  assert.equal(cards.length, 2);
  ctx.run = createRunState('and C');
  pending.clear(); // confirmed, cancelled or expired
  await runArgs({ files: ['att-3'] }, ctx);
  assert.match(cards[2].title, /^Add "C\.pdf"/);
});

test('the same file twice is listed once', async () => {
  const { ctx, cards } = context({ names: ['A.pdf'] });
  await runArgs({ files: ['att-1', 'att-1', 'A.pdf'] }, ctx);
  assert.match(cards[0].title, /^Add "A\.pdf"/);
});

test('over 10 files or over a million characters: the extras are refused by name, nothing is cut', async () => {
  const many = Array.from({ length: 12 }, (_, i) => `F${i + 1}.pdf`);
  const small = context({ names: many.slice(0, 10) });
  await runArgs({ files: many.map((_, i) => `att-${i + 1}`) }, small.ctx);
  assert.match(small.cards[0].title, /^Add 10 documents/);
  assert.ok(small.cards[0].details.some((d) => /^Skipped: att-11 — .*10/.test(d)));
  assert.ok(small.cards[0].details.some((d) => d.startsWith('Skipped: att-12')));

  const big = context({ names: Array.from({ length: 6 }, (_, i) => `G${i + 1}.pdf`), pages: [['y'.repeat(190_000)]] });
  await runArgs({ files: ['att-1', 'att-2', 'att-3', 'att-4', 'att-5', 'att-6'] }, big.ctx);
  assert.match(big.cards[0].title, /^Add 5 documents/);
  const refused = big.cards[0].details.find((d) => d.startsWith('Skipped: G6.pdf'));
  assert.match(refused, /second batch/);
});

test('prompt and spec tell the model to pass all files in one call', () => {
  const spec = TOOL_SPECS.find((s) => s.function.name === 'knowledge_add_document').function;
  assert.equal(spec.parameters.properties.files.type, 'array');
  assert.match(spec.description, /ALL files .* ONE call/);
  assert.match(systemPrompt(), /several files.*ONE call as files/);
});
