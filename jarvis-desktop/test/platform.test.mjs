import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const p = require('../src/main/platform.js');

test('venv programs: Scripts\\*.exe on Windows, bin/* elsewhere', () => {
  assert.equal(p.venvBin('V', 'jarvis', 'win32'), path.join('V', 'Scripts', 'jarvis.exe'));
  assert.equal(p.venvBin('V', 'jarvis', 'darwin'), path.join('V', 'bin', 'jarvis'));
  assert.equal(p.venvPython('V', 'win32'), path.join('V', 'Scripts', 'python.exe'));
  assert.equal(p.venvPython('V', 'darwin'), path.join('V', 'bin', 'python3'));
});

test('killTree uses taskkill on Windows and a plain signal elsewhere', () => {
  const calls = [];
  p.killTree({ pid: 42 }, { platform: 'win32', spawnImpl: (...a) => calls.push(a) });
  assert.deepEqual(calls[0].slice(0, 2), ['taskkill', ['/pid', '42', '/T', '/F']]);
  let sig = '';
  p.killTree({ pid: 7, kill: (s) => { sig = s; } }, { platform: 'darwin', spawnImpl: () => assert.fail('no taskkill on a Mac') });
  assert.equal(sig, 'SIGTERM');
  p.killTree(null);
});

test('Homebrew locations cover Apple Silicon and Intel', () => {
  assert.deepEqual(p.unixCandidates('ffmpeg'), ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg']);
});

test('whichCommand returns the first line or nothing', async () => {
  assert.equal(await p.whichCommand('x', (c, a, o, cb) => cb(null, '/opt/homebrew/bin/x\n')), '/opt/homebrew/bin/x');
  assert.equal(await p.whichCommand('x', (c, a, o, cb) => cb(new Error('no'), '')), '');
});
