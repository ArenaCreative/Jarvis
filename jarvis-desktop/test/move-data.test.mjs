import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { moveData } from '../scripts/move-data.mjs';

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'move-data-'));
  const repoRoot = path.join(base, 'repo');
  const projectDir = path.join(repoRoot, 'jarvis-desktop');
  const dataRoot = path.join(base, 'data');
  const put = (rel, text) => {
    const f = path.join(base, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
    return f;
  };
  put('repo/.env', 'A=1');
  put('repo/.jarvis/token.json', 'tok');
  put('repo/jarvis-desktop/.env', 'B=2');
  put('repo/jarvis-desktop/.jarvis/conversations/d.jsonl', 'chat');
  put('repo/jarvis-desktop/.jarvis/memory.json', 'mem');
  put('repo/jarvis-desktop/kg-drop/mail.mbox', 'mbox');
  const opts = { projectDir, repoRoot, dataRoot, lock: async () => {}, isRunning: async () => [] };
  return { base, repoRoot, projectDir, dataRoot, opts, put };
}

test('moves both projects, verifies, and removes the originals', async () => {
  const { opts, repoRoot, projectDir, dataRoot } = fixture();
  const res = await moveData(opts);
  assert.equal(res.total, 6);
  assert.equal(fs.readFileSync(path.join(dataRoot, 'inbox', '.env'), 'utf8'), 'A=1');
  assert.equal(fs.readFileSync(path.join(dataRoot, 'inbox', 'state', 'token.json'), 'utf8'), 'tok');
  assert.equal(fs.readFileSync(path.join(dataRoot, 'desktop', '.env'), 'utf8'), 'B=2');
  assert.equal(fs.readFileSync(path.join(dataRoot, 'desktop', 'state', 'conversations', 'd.jsonl'), 'utf8'), 'chat');
  assert.equal(fs.readFileSync(path.join(dataRoot, 'desktop', 'kg-drop', 'mail.mbox'), 'utf8'), 'mbox');
  for (const gone of [path.join(repoRoot, '.env'), path.join(repoRoot, '.jarvis'), path.join(projectDir, '.env'), path.join(projectDir, '.jarvis'), path.join(projectDir, 'kg-drop')]) {
    assert.equal(fs.existsSync(gone), false, gone);
  }
});

test('a second run is a no-op', async () => {
  const { opts } = fixture();
  await moveData(opts);
  assert.deepEqual(await moveData(opts), { moved: {}, total: 0 });
});

test('a copy that does not match leaves every original in place', async () => {
  const { opts, repoRoot, projectDir } = fixture();
  const corrupt = (from, to) => { fs.copyFileSync(from, to); if (to.endsWith('memory.json')) fs.writeFileSync(to, 'bad'); };
  await assert.rejects(moveData({ ...opts, copy: corrupt }), /originals were left untouched/);
  assert.equal(fs.existsSync(path.join(repoRoot, '.env')), true);
  assert.equal(fs.existsSync(path.join(projectDir, '.jarvis', 'memory.json')), true);
  assert.equal(fs.existsSync(path.join(projectDir, 'kg-drop', 'mail.mbox')), true);
});

test('an existing different destination refuses and changes nothing', async () => {
  const { opts, put, repoRoot } = fixture();
  put('data/desktop/.env', 'DIFFERENT');
  await assert.rejects(moveData(opts), /different content/);
  assert.equal(fs.existsSync(path.join(repoRoot, '.env')), true);
  assert.equal(fs.readFileSync(path.join(opts.dataRoot, 'desktop', '.env'), 'utf8'), 'DIFFERENT');
});

test('refuses while Jarvis is running', async () => {
  const { opts, repoRoot } = fixture();
  await assert.rejects(moveData({ ...opts, isRunning: async () => ['123'] }), /running/);
  assert.equal(fs.existsSync(path.join(repoRoot, '.env')), true);
});

test('the legacy fallback switches off once desktop/ exists in the data folder', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  delete env.JARVIS_DATA_DIR;
  const probe = () => JSON.parse(execFileSync(process.execPath, ['-e',
    "const p=require('./src/main/paths');console.log(JSON.stringify({l:p.LEGACY,s:p.STATE_DIR}))"], { env, encoding: 'utf8' }));
  const projectDir = path.resolve(import.meta.dirname, '..');
  const oldFilesThere = fs.existsSync(path.join(projectDir, '.jarvis')) || fs.existsSync(path.join(projectDir, '.env'));
  assert.equal(probe().l, oldFilesThere);
  fs.mkdirSync(path.join(home, '.jarvis-data', 'desktop'), { recursive: true });
  const after = probe();
  assert.equal(after.l, false);
  assert.equal(after.s, path.join(home, '.jarvis-data', 'desktop', 'state'));
});
