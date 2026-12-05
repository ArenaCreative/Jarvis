import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDownloads, fmt, MAX_CLEANUP } = require('../src/main/downloads-tools.js');
const { runTool, TOOL_SPECS } = require('../src/main/tools.js');
const { createRunState, PRIVATE_TOOLS } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 24 * 3600_000;
const MB = 1024 * 1024;

/** A real Downloads-like folder: [name, size in bytes, age in days]. Anything else in it is made by the test. */
function folder(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'downloads-test-'));
  for (const [name, size, ageDays] of files) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, Buffer.alloc(size));
    const when = new Date(NOW - ageDays * DAY);
    fs.utimesSync(file, when, when);
  }
  return dir;
}
const store = (dir, extra = {}) => createDownloads({ dir, now: () => NOW, ...extra });

const FILES = [
  ['big-installer.exe', 5 * MB, 90],
  ['report.pdf', 2 * MB, 40],
  ['photo.jpg', 300 * 1024, 5],
  ['tiny.txt', 100, 400],
  ['Mixed Case.ZIP', 1 * MB, 20],
];

test('the review lists files biggest first with ids, and leaves out what must not be touched', () => {
  const dir = folder([...FILES, ['.hidden', 10, 100], ['desktop.ini', 10, 100], ['movie.mp4.crdownload', 9 * MB, 100], ['just-now.pdf', 3 * MB, 0]]);
  fs.mkdirSync(path.join(dir, 'Sub folder'));
  fs.writeFileSync(path.join(dir, 'Sub folder', 'inner.bin'), Buffer.alloc(8 * MB));
  const r = store(dir).list();
  assert.deepEqual(r.files.map((f) => `${f.id}:${f.name}`), ['d1:big-installer.exe', 'd2:report.pdf', 'd3:Mixed Case.ZIP', 'd4:photo.jpg', 'd5:tiny.txt']);
  assert.equal(r.total, 5);
  assert.equal(r.totalBytes, 5 * MB + 2 * MB + MB + 300 * 1024 + 100);
  assert.equal(r.skippedBusy, 2, 'an unfinished download and a file from the last ten minutes');
  assert.equal(r.files[0].ageDays, 90);
});

test('older_than_days and min_mb narrow the review', () => {
  const dir = folder(FILES);
  assert.deepEqual(store(dir).list({ olderThanDays: 30 }).files.map((f) => f.name), ['big-installer.exe', 'report.pdf', 'tiny.txt']);
  assert.deepEqual(store(dir).list({ minMb: 1 }).files.map((f) => f.name), ['big-installer.exe', 'report.pdf', 'Mixed Case.ZIP']);
  assert.deepEqual(store(dir).list({ olderThanDays: 30, minMb: 1 }).files.map((f) => f.name), ['big-installer.exe', 'report.pdf']);
  assert.deepEqual(store(dir).list({ olderThanDays: 1000 }).files, []);
});

test('a symbolic link is never listed', () => {
  const dir = folder([['real.bin', MB, 30]]);
  const outside = folder([['secret.txt', 50, 30]]);
  try {
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(dir, 'link.txt'), 'file');
  } catch {
    return; // creating links needs a privilege on some Windows setups; the check below is skipped there
  }
  assert.deepEqual(store(dir).list().files.map((f) => f.name), ['real.bin']);
});

test('only files from the latest review can be picked, by id or exact name, never by path', () => {
  const dir = folder(FILES);
  const downloads = store(dir);
  assert.match(downloads.pick(['d1']).problems[0], /no recent review/);
  downloads.list();
  assert.deepEqual(downloads.pick(['d1', 'REPORT.pdf', 'mixed case.zip', 'd1', 'D2']).files.map((f) => f.name), ['big-installer.exe', 'report.pdf', 'Mixed Case.ZIP']);
  for (const bad of ['..\\..\\Windows\\system.ini', '../secret', 'sub/report.pdf', 'sub\\report.pdf', 'C:\\Windows\\notepad.exe', '..', 'report.pdf\u0000.exe', 'not-there.pdf', 'd99']) {
    assert.match(downloads.pick(['d1', bad]).problems.join(' '), /is not a file from the latest review/, bad);
  }
  assert.ok(downloads.pick(['d1', '']).files, 'an empty entry is just dropped');
  assert.equal(downloads.pick(['d1', 'nope']).files, undefined, 'one bad name refuses the whole pick');
  assert.match(downloads.pick([]).problems[0], /No file names/);
  assert.match(downloads.pick('d1').problems[0], /No file names/, 'a string is not a list');
  const many = Array.from({ length: MAX_CLEANUP + 1 }, (_, i) => `d${i + 1}`);
  assert.match(downloads.pick(many).problems[0], /Too many files \(51\)/);
});

test('a review goes stale after an hour, and a new review replaces the old one', () => {
  const dir = folder(FILES);
  let now = NOW;
  const downloads = createDownloads({ dir, now: () => now });
  downloads.list();
  now = NOW + 61 * 60_000;
  assert.match(downloads.pick(['d1']).problems[0], /no recent review/);
  downloads.list({ minMb: 3 });
  assert.deepEqual(downloads.pick(['d1']).files.map((f) => f.name), ['big-installer.exe']);
  assert.match(downloads.pick(['report.pdf']).problems[0], /not a file from the latest review/, 'filtered out of the newest review');
});

test('each file is checked again before it moves: changed, gone, or not directly in the folder', () => {
  const dir = folder(FILES);
  const downloads = store(dir);
  downloads.list();
  const [report] = downloads.pick(['report.pdf']).files;
  assert.equal(downloads.verify(report), path.join(dir, 'report.pdf'));
  fs.appendFileSync(path.join(dir, 'report.pdf'), 'more');
  assert.throws(() => downloads.verify(report), /changed or is gone since the review/);
  const [photo] = downloads.pick(['photo.jpg']).files;
  const later = new Date(NOW + 5000);
  fs.utimesSync(path.join(dir, 'photo.jpg'), later, later);
  assert.throws(() => downloads.verify(photo), /changed or is gone/, 'a new modified time counts');
  const [tiny] = downloads.pick(['tiny.txt']).files;
  fs.rmSync(path.join(dir, 'tiny.txt'));
  assert.throws(() => downloads.verify(tiny), /changed or is gone/);
  // The folder itself replaced by a link to somewhere else, or a file whose real path leaves the folder.
  const escaping = store(dir, { realpath: (p) => (p === dir ? dir : path.join(os.tmpdir(), 'elsewhere', path.basename(p))) });
  escaping.list();
  const [zip] = escaping.pick(['d1']).files;
  assert.throws(() => escaping.verify(zip), /not directly inside the Downloads folder/);
});

function setup(files = FILES) {
  const dir = folder(files);
  const cards = [];
  const trashed = [];
  const ctx = { run: createRunState('clean up my downloads'), downloads: store(dir), proposeAction: (card) => cards.push(card), trashItem: async (file) => { trashed.push(file); } };
  return { dir, ctx, cards, trashed };
}
const run = (name, args, ctx) => runTool(name, args, ctx).then((r) => r.result);

test('downloads_review: the list for the model, private data, nothing changed', async () => {
  const { ctx, cards } = setup();
  const text = await run('downloads_review', { older_than_days: 30 }, ctx);
  assert.match(text, /^Downloads folder, older than 30 days: 3 files, 7\.0 MB in all \(names are the user's data/);
  assert.match(text, /d1\. big-installer\.exe — 5\.0 MB, 90 days old/);
  assert.match(text, /d3\. tiny\.txt — 100 B, 400 days old/);
  assert.match(text, /Only the top level is listed; folders are never touched/);
  assert.doesNotMatch(text, /!/);
  assert.equal(cards.length, 0);
  assert.ok(PRIVATE_TOOLS.has('downloads_review'));
  assert.match(await run('downloads_review', { older_than_days: 5000 }, ctx), /^No files older than 3650 days in the Downloads folder\.$/, 'the limit is clamped');
  const many = setup(Array.from({ length: 45 }, (_, i) => [`file-${i}.bin`, (i + 1) * 1000, 30]));
  assert.match(await run('downloads_review', {}, many.ctx), /\(5 more not shown; narrow it/);
});

test('downloads_cleanup: one card names every file; nothing moves until approval; no Undo', async () => {
  const { dir, ctx, cards, trashed } = setup();
  await run('downloads_review', {}, ctx);
  const result = await run('downloads_cleanup', { names: ['d1', 'Report.PDF'] }, ctx);
  assert.match(result, /Nothing is moved until the user approves/);
  assert.deepEqual(trashed, []);
  const [card] = cards;
  assert.equal(card.heading, 'Move 2 files to the Recycle Bin?');
  assert.equal(card.title, '2 files, 7.0 MB, from your Downloads folder');
  assert.deepEqual(card.details, ['big-installer.exe — 5.0 MB', 'report.pdf — 2.0 MB',
    'They go to the Recycle Bin, so you can restore them from there. There is no Undo button here.']);
  assert.equal(card.confirmLabel, 'Move to Recycle Bin');
  assert.doesNotMatch(JSON.stringify(card), /!/);

  const done = await card.execute();
  assert.deepEqual(trashed, [path.join(dir, 'big-installer.exe'), path.join(dir, 'report.pdf')]);
  assert.match(done.doneTitle, /^✓ Moved 2 files \(7\.0 MB\) to the Recycle Bin$/);
  assert.equal(done.undo, undefined, 'Electron cannot restore from the Recycle Bin');
  assert.equal(done.text, undefined);
});

test('downloads_cleanup: bad names or a changed file mean no card at all', async () => {
  const { dir, ctx, cards } = setup();
  assert.match(await run('downloads_cleanup', { names: ['d1'] }, ctx), /Nothing was proposed\. There is no recent review/);
  await run('downloads_review', {}, ctx);
  assert.match(await run('downloads_cleanup', { names: ['d1', '..\\..\\x.txt'] }, ctx), /Nothing was proposed\. "\.\.\\\.\.\\x\.txt" is not a file from the latest review/);
  assert.match(await run('downloads_cleanup', { names: [] }, ctx), /No file names given/);
  assert.match(await run('downloads_cleanup', {}, ctx), /No file names given/);
  fs.appendFileSync(path.join(dir, 'report.pdf'), 'x');
  assert.match(await run('downloads_cleanup', { names: ['report.pdf'] }, ctx), /Tool error: "report\.pdf" changed or is gone since the review/);
  assert.equal(cards.length, 0);
});

test('downloads_cleanup: a file that changes after the card is left alone and reported', async () => {
  const { dir, ctx, cards, trashed } = setup();
  await run('downloads_review', {}, ctx);
  await run('downloads_cleanup', { names: ['d1', 'd2', 'd3'] }, ctx);
  fs.appendFileSync(path.join(dir, 'report.pdf'), 'edited meanwhile');
  const done = await cards[0].execute();
  assert.deepEqual(trashed.map((f) => path.basename(f)), ['big-installer.exe', 'Mixed Case.ZIP']);
  assert.match(done.doneTitle, /Moved 2 files \(6\.0 MB\) to the Recycle Bin; 1 not moved/);
  assert.match(done.text, /Not moved: report\.pdf: "report\.pdf" changed or is gone since the review/);
  assert.match(done.spoken, /moved 2 of 3 files/);
});

test('downloads_cleanup: a failing Recycle Bin is reported per file, and moving nothing is an error', async () => {
  const { ctx, cards } = setup();
  let behave = async () => { throw new Error('in use by another program'); };
  let calls = 0;
  ctx.trashItem = async () => { calls += 1; if (calls > 1) return; await behave(); }; // the tool keeps its own copy of ctx
  await run('downloads_review', {}, ctx);
  await run('downloads_cleanup', { names: ['d1', 'd2'] }, ctx);
  const done = await cards[0].execute();
  assert.match(done.text, /Not moved: big-installer\.exe: in use by another program/);
  assert.match(done.doneTitle, /Moved 1 file \(2\.0 MB\)/);
  behave = async () => { throw new Error('denied'); };
  calls = 0;
  ctx.run.proposed = false; // a new request
  cards.length = 0;
  await run('downloads_review', {}, ctx);
  await run('downloads_cleanup', { names: ['d1'] }, ctx);
  await assert.rejects(cards[0].execute(), /Nothing was moved\. .*denied/);
});

test('one card per request, and the tools are in the prompt', async () => {
  const { ctx } = setup();
  await run('downloads_review', {}, ctx);
  await run('downloads_cleanup', { names: ['d1'] }, ctx);
  assert.match(await run('downloads_cleanup', { names: ['d2'] }, ctx), /Tool error: NOT proposed: only one approval card per request/);
  assert.ok(['downloads_review', 'downloads_cleanup'].every((n) => TOOL_SPECS.some((t) => t.function.name === n)));
  assert.match(systemPrompt(), /downloads_review/);
  assert.match(systemPrompt(), /never choose files the user did not agree to/);
  assert.equal(fmt(1536 * MB), '1.5 GB');
});
