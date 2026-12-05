import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { standingPreference, replyFilter } = require('../src/main/style.js');

test('standing preferences about how Jarvis talks are caught in the user\'s own words', () => {
  // The user's real messages that were never saved.
  for (const said of [
    'Stop using exclamation points. It makes your voice unnerving and shrill',
    'Do not use exclamations.',
    'You could turn up the funny a good bit. Less exclamation points though.',
    'Jarvis, from now on keep your answers short.',
    'Never call me buddy.',
    'Please don\'t use emojis anymore',
  ]) assert.ok(standingPreference(said), said);
  assert.equal(standingPreference('Jarvis, do not use exclamations.'), 'Do not use exclamations.', 'wake word dropped');
});

test('commands, questions and unrelated "don\'t" are left to the model', () => {
  for (const said of [
    'stop talking', 'stop', 'never mind, say the weather',
    'why do you keep using exclamations?',
    'don\'t forget to remind me to call mom',
    'never send that email to Sam',
    'stop the music',
  ]) assert.equal(standingPreference(said), null, said);
});

test('a saved no-exclamation rule turns ! into calm punctuation; otherwise replies are untouched', () => {
  const memory = (...rules) => ({ rules: rules.map((text) => ({ text })) });
  const calm = replyFilter(memory('Stop using exclamation points. It makes your voice shrill'));
  assert.equal(calm('Done! All set!! Really?!'), 'Done. All set. Really?');
  assert.equal(replyFilter(memory('Less exclamation points though.'))('Hi!'), 'Hi.');
  assert.equal(replyFilter(memory('Use exclamation points when excited'))('Hi!'), 'Hi!', 'only a rule against them');
  assert.equal(replyFilter(memory())('Hi!'), 'Hi!');
  assert.equal(replyFilter(null)('Hi!'), 'Hi!');
});
