import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const profile = require('../src/main/user-profile.js');

test('an empty profile assumes nothing about the user', () => {
  fs.rmSync(profile.profilePath(), { force: true });
  const p = profile.read();
  assert.deepEqual(p, { name: '', nicknames: [], rules: '' });
  assert.equal(profile.addressSuffix(p), '');
  assert.equal(profile.promptSection(p), '');
});

test('write cleans and stores the profile', () => {
  const saved = profile.write({ name: '  Alex ', nicknames: 'boss, chief ,Boss,,', rules: 'Short answers.\r\nOxford commas.' });
  assert.equal(saved.name, 'Alex');
  assert.deepEqual(saved.nicknames, ['boss', 'chief']);
  assert.equal(saved.rules, 'Short answers.\nOxford commas.');
  assert.deepEqual(profile.read(), saved);
});

test('address uses a nickname, else the name', () => {
  assert.equal(profile.addressSuffix({ name: 'Alex', nicknames: ['boss'] }), ', boss');
  assert.equal(profile.addressSuffix({ name: 'Alex', nicknames: [] }), ', Alex');
});

test('the prompt carries name, nicknames and rules', () => {
  const text = profile.promptSection({ name: 'Alex', nicknames: ['boss'], rules: 'Short answers.' });
  assert.match(text, /name is Alex/);
  assert.match(text, /boss/);
  assert.match(text, /Short answers\./);
});

test('broken files and oversize input are handled', () => {
  fs.writeFileSync(profile.profilePath(), '{not json');
  assert.equal(profile.read().name, '');
  assert.equal(profile.write({ rules: 'x'.repeat(5000) }).rules.length, 1500);
  fs.rmSync(profile.profilePath(), { force: true });
});
