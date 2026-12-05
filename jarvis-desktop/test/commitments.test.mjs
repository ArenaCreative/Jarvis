import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findCommitments } = require('../src/main/commitments.js');

// Tuesday, Nov 24 2026, 2:00 PM local time.
const NOW = new Date(2026, 10, 24, 14, 0);
const local = (d, h, mi = 0) => new Date(2026, 10, d, h, mi).toISOString();
const one = (text, now = NOW) => findCommitments(text, { now })[0];

test('"I\'ll send that Friday" is Friday 10:00 local time, action "send that"', () => {
  const c = one("I'll send that Friday");
  assert.equal(c.when, local(27, 10));
  assert.equal(c.action, 'send that');
  assert.equal(c.whenWords, 'Friday');
  assert.equal(c.sentence, "I'll send that Friday");
});

test('every opener counts', () => {
  const openers = ["I'll", 'I will', "I'm going to", 'I am going to', 'I need to', 'I have to', "I've got to", 'I gotta', 'I should', 'I must', 'I promised to', "I'm gonna"];
  for (const opener of openers) {
    const c = one(`${opener} call Dana tomorrow`);
    assert.ok(c, opener);
    assert.equal(c.action, 'call Dana', opener);
    assert.equal(c.when, local(25, 10), opener);
  }
  assert.equal(one('Let me get you the numbers by Friday').action, 'get you the numbers');
  assert.equal(one('Let me think about it tomorrow'), undefined, '"let me" needs a "by"');
});

test('curly apostrophes and capitals', () => {
  assert.equal(one('I’ll send the deck Friday').action, 'send the deck');
  assert.equal(one('I’m going to finish the deck by end of day').when, local(24, 17));
  assert.equal(one("I'M GOING TO CALL DANA TOMORROW").action, 'CALL DANA');
});

test('time phrases', () => {
  const table = [
    ['I need to call Dana tomorrow at 3', local(25, 15), 'call Dana'],
    ["I'll email Sam at 5pm", local(24, 17), 'email Sam'],
    ["I'll email Sam by 5pm", local(24, 17), 'email Sam'],
    ["I'll write the report in 2 hours", NOW.getTime() + 2 * 3_600_000, 'write the report'],
    ["I'll write the report tonight", local(24, 20), 'write the report'],
    ["I'll write the report this evening", local(24, 18), 'write the report'],
    ["I'll write the report next week", local(30, 10), 'write the report'],
    ["I'll write the report on 2026-12-03", local(33, 10), 'write the report'], // Nov 33 = Dec 3
    ["I'll finish the deck by end of day", local(24, 17), 'finish the deck'],
    ["I'll finish the deck by EOD", local(24, 17), 'finish the deck'],
    ["I'll finish the deck by the end of the week", local(27, 17), 'finish the deck'],
    ["I'll finish the deck before Monday", local(30, 10), 'finish the deck'],
    ["I'll finish the deck next Thursday", local(26, 10), 'finish the deck'],
    ["I'll finish the deck by noon tomorrow", local(25, 12), 'finish the deck'],
  ];
  for (const [text, expected, action] of table) {
    const c = one(text);
    assert.ok(c, text);
    assert.equal(c.when, typeof expected === 'number' ? new Date(expected).toISOString() : expected, text);
    assert.equal(c.action, action, text);
  }
});

test('the new "this afternoon" works in the morning and is dropped after it', () => {
  const morning = new Date(2026, 10, 24, 9);
  assert.equal(one("I'll call the printer this afternoon", morning).when, local(24, 14, 0));
  assert.equal(one("I'll call the printer this afternoon", NOW), undefined, 'already 2 PM: not in the future');
});

test('exclusions', () => {
  const none = [
    "I'll send that Friday?",
    'Will I send that Friday?',
    "I won't send that Friday",
    "I can't send that Friday",
    "I'll never send that Friday",
    "I don't need to send that Friday",
    "I'd send that Friday",
    'I would send that Friday',
    'If I send that Friday it will be late',
    "Maybe I'll send that Friday",
    'I might send that Friday',
    "He said I'll send that Friday",
    'Dana says I will send the deck Friday',
    'She told me "I\'ll send that Friday"',
    'Remind me that I\'ll send that Friday',
    "Set a reminder: I'll send the deck Friday",
    "Don't let me forget I'll send the deck Friday",
    "I'll take a look",
    'What will the weather be Friday?',
    "I'll send that",
    "I'll go Friday",
    'You will send that Friday',
    "I'll send it today at 9am", // already past at 2 PM
  ];
  for (const text of none) assert.deepEqual(findCommitments(text, { now: NOW }), [], text);
});

test('several commitments: capped by max (1 by default, 3 for a dictation)', () => {
  const text = "I'll send the proposal Friday. I need to call the printer tomorrow at 2. I have to book the venue by end of the week. I should pay the invoice next week.";
  assert.equal(findCommitments(text, { now: NOW }).length, 1);
  const three = findCommitments(text, { now: NOW, max: 3 });
  assert.deepEqual(three.map((c) => c.action), ['send the proposal', 'call the printer', 'book the venue']);
  assert.equal(three[1].when, local(25, 14));
});

test('a commitment inside a longer message', () => {
  const c = one('Thanks for the update. Honestly, I think we are fine, and I will review the contract on Thursday.');
  assert.equal(c.action, 'review the contract');
  assert.equal(c.when, local(26, 10));
});
