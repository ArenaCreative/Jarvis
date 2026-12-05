import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSegmenter, createSentenceChunker, detectInterruption, encodeWav, enqueuePhrase, isEcho, splitQueued, isNoise, parseWake, parseYesNo, speakableText,
  detectCaptureStart, splitCaptureEnd, preRollCommand, detectStopListening, mailAccount, isPersonalInboxCheck,
} from '../src/renderer/speech-utils.mjs';

const SPOKEN = 'It is 67 degrees and mostly clear in Raleigh. Tomorrow brings rain with a 66 percent chance.';

test('a stop word interrupts, even after some of Jarvis\'s own words', () => {
  assert.deepEqual(detectInterruption('Stop.', SPOKEN), { interrupt: true, command: '' });
  assert.deepEqual(detectInterruption('mostly clear in Raleigh hold on', SPOKEN), { interrupt: true, command: '' });
  assert.deepEqual(detectInterruption('Okay, never mind.', SPOKEN), { interrupt: true, command: '' });
});

test('the wake word interrupts and carries a new command', () => {
  assert.deepEqual(detectInterruption('Jarvis, what about Saturday?', SPOKEN), { interrupt: true, command: 'what about Saturday?' });
  assert.deepEqual(detectInterruption('in Raleigh. Hey Jarvis, stop', SPOKEN), { interrupt: true, command: '' });
});

test('Jarvis\'s own words coming back through the mic are not an interruption', () => {
  assert.equal(detectInterruption('mostly clear in Raleigh tomorrow brings rain', SPOKEN).interrupt, false);
  const saysWait = 'Wait times at the DMV are long today.';
  assert.equal(detectInterruption('wait times at the DMV', saysWait).interrupt, false);
  assert.equal(detectInterruption('I am Jarvis, your assistant', 'I am Jarvis, your assistant.').interrupt, false);
});

test('echo of Jarvis\'s last words is recognised, a real follow-up is not', () => {
  assert.equal(isEcho('a 66 percent chance', SPOKEN), true);
  assert.equal(isEcho('Tomorrow brings rain.', SPOKEN), true);
  assert.equal(isEcho('what about Saturday in Raleigh', SPOKEN), false);
  assert.equal(isEcho('rain', SPOKEN), false); // too short to judge: let it through
});

test('a follow-up made of words from a long reply is not echo unless said in the same order', () => {
  const long = 'Here is what I found about the second option and the first one. The second one is cheaper, '
    + 'but the first one is faster. Tell me if you want more about either, or what to do next with them.';
  assert.equal(isEcho('what about the second one', long), false);
  assert.equal(isEcho('tell me more about the first', long), false);
  assert.equal(isEcho('the second one is cheaper but the first', long), true);
});

test('queued phrases: stale barge-in pieces are dropped and never cost a command', () => {
  const b = (n) => ({ bargeIn: true, n });
  const s = (n) => ({ bargeIn: false, n });
  assert.deepEqual(splitQueued([b(1), b(2), s(3)], false), { bargeIn: [], speech: [s(3)] });
  assert.deepEqual(splitQueued([b(1), s(2)], true), { bargeIn: [b(1)], speech: [s(2)] });
  let q = [];
  for (const item of [s(0), b(1), b(2), b(3), b(4), b(5)]) q = enqueuePhrase(q, item, 4);
  assert.deepEqual(q.filter((x) => !x.bargeIn), [s(0)], 'Jarvis\'s own voice never pushes out what you said');
  assert.equal(q.filter((x) => x.bargeIn).length, 4);
});

test('yes/no answers to a confirmation are recognised', () => {
  for (const t of ['Yes.', 'yeah add it', 'Sure, go ahead', 'Confirm', 'OK', 'Sounds good.', 'Yes please']) assert.equal(parseYesNo(t), 'yes', t);
  for (const t of ['No.', 'nope', 'Cancel that', "Don't add it", 'Never mind']) assert.equal(parseYesNo(t), 'no', t);
  for (const t of ['What about Friday at 4 instead?', 'Know what, make it 4', 'Okayama is a city', '']) assert.equal(parseYesNo(t), null, t);
});

function speakAll(text, options, pieceSize = 7) {
  const c = createSentenceChunker(options);
  const out = [];
  for (let i = 0; i < text.length; i += pieceSize) out.push(...c.push(text.slice(i, i + pieceSize)));
  return [...out, ...c.flush()];
}

const ADDONS = [
  'Sir, based on my search, here are some of the top World of Warcraft Midnight add-ons currently available:',
  '',
  '1. **Details!**: a damage meter that tracks every number in a fight.',
  '2. **Deadly Boss Mods**: timers and warnings for raid and dungeon bosses.',
  '3. **Plater**: highly customizable nameplates. Great for tanks.',
  '4. **WeakAuras**: build your own alerts for anything.',
  '5. **BigWigs**: a lighter boss-mod alternative.',
  '',
  'Let me know if you want install links.',
].join('\n');
test('a long list is read in full: every item and the line after it, no closer', () => {
  const spoken = speakAll(ADDONS, { firstClauseChars: 20 });
  const all = spoken.join(' ');
  for (const item of ['Details!', 'Deadly Boss Mods', 'Plater', 'Great for tanks.', 'WeakAuras', 'BigWigs', 'install links']) {
    assert.ok(all.includes(item), item);
  }
  assert.ok(!spoken.some((s) => /rest (is|are) listed/i.test(s)));
});

test('long prose is read in full: no cut-off', () => {
  const prose = 'This is a fairly long sentence about the topic at hand. '.repeat(30).trim();
  const spoken = speakAll(prose, {});
  assert.equal(spoken.length, 30);
  assert.equal(spoken.join(' '), prose);
});

test('temperatures are read as plain degrees (Fahrenheit is the app\'s unit)', () => {
  assert.equal(speakableText('It is 59° now, high 61°F, low 57 °F.'), 'It is 59 degrees now, high 61 degrees, low 57 degrees.');
  assert.equal(speakableText('Paris: 14°C.'), 'Paris: 14 degrees Celsius.');
  assert.equal(speakableText('Turn 90° to the Fountain.'), 'Turn 90 degrees to the Fountain.');
});

test('yes only counts when the whole phrase agrees; a refusal word anywhere is a no', () => {
  for (const t of ['ok, never mind', 'perfect, cancel that', 'sure... no wait', 'Okay, stop']) assert.equal(parseYesNo(t), 'no', t);
  for (const t of ['okay, make it 4pm instead', 'sure, but change the day', 'yes and also add Sam', 'ok so what is next']) {
    assert.equal(parseYesNo(t), null, t);
  }
  for (const t of ['Jarvis, yes', 'Yes, thank you.', 'Okay, go ahead, add it']) assert.equal(parseYesNo(t), 'yes', t);
});

test('ordinary words containing stop words do not interrupt', () => {
  assert.equal(detectInterruption('the bus stopped nearby', '').interrupt, false);
  assert.equal(detectInterruption('it was a cancellation fee', '').interrupt, false);
});

test('chunker releases each sentence as soon as it is complete', () => {
  const c = createSentenceChunker();
  assert.deepEqual(c.push('Your Duke bill is '), []);
  assert.deepEqual(c.push('due Friday. Pay it'), ['Your Duke bill is due Friday.']);
  assert.deepEqual(c.push(' this week to be safe! Anything'), ['Pay it this week to be safe!']);
  assert.deepEqual(c.flush(), ['Anything']);
});

test('first chunk may end at a comma so speech starts sooner; later ones wait for the sentence', () => {
  const c = createSentenceChunker({ firstClauseChars: 20 });
  assert.deepEqual(c.push("I don't know where you are located, so I can't tell you"), ["I don't know where you are located,"]);
  assert.deepEqual(c.push(' the weather, sadly. Check a weather app, or a website. '), [
    "so I can't tell you the weather, sadly.",
    'Check a weather app, or a website.',
  ]);
});

test('a short opening clause is not split off on its own', () => {
  const c = createSentenceChunker({ firstClauseChars: 20 });
  assert.deepEqual(c.push('Sure, the bill is due Friday. '), ['Sure, the bill is due Friday.']);
});

test('chunker joins very short fragments with the next sentence', () => {
  const c = createSentenceChunker();
  assert.deepEqual(c.push('Yes. The bill is paid. '), ['Yes. The bill is paid.']);
});

test('chunker does not split on decimals, abbreviations or initials', () => {
  const c = createSentenceChunker();
  assert.deepEqual(c.push('It costs $84.20 today, e.g. at 3 p.m. so pay soon. Next'), [
    'It costs $84.20 today, e.g. at 3 p.m. so pay soon.',
  ]);
});

test('chunker skips code blocks and strips markdown', () => {
  const c = createSentenceChunker();
  const out = [...c.push('Run **this** command:\n```bash\nnpm test\n```\nThen check the output. '), ...c.flush()];
  assert.deepEqual(out, ['Run this command:', 'Then check the output.']);
});

test('a short final fragment is still said at the end', () => {
  const c = createSentenceChunker({});
  const out = [...c.push('This is the first sentence here. This is the second one now. Got it'), ...c.flush()];
  assert.deepEqual(out, ['This is the first sentence here.', 'This is the second one now.', 'Got it']);
});

test('wake word at the start opens a command', () => {
  assert.deepEqual(parseWake("Jarvis, what's on my calendar?"), { wake: true, command: "what's on my calendar?" });
  assert.deepEqual(parseWake('Hey Jarvis. Brief my inbox.'), { wake: true, command: 'Brief my inbox.' });
  assert.deepEqual(parseWake('jervis read my mail'), { wake: true, command: 'read my mail' });
  // Whisper's most common mishearing in testing: "Jarvis, stop" → "Java stop".
  assert.deepEqual(parseWake('Java, what time is it?'), { wake: true, command: 'what time is it?' });
  assert.deepEqual(parseWake('Jarvis.'), { wake: true, command: '' });
});

test('the name elsewhere in a sentence does not wake it', () => {
  assert.equal(parseWake('I was telling Sam about Jarvis yesterday').wake, false);
  assert.equal(parseWake('Jarvisville is a town').wake, false);
  assert.equal(parseWake('').wake, false);
});

test('whisper filler counts as noise', () => {
  assert.equal(isNoise('[BLANK_AUDIO]'), true);
  assert.equal(isNoise(' Thank you. '), true);
  assert.equal(isNoise('Jarvis, thank you'), false);
});

test('speakable text drops code, links and markdown', () => {
  const md = '## Plan\n- **Pay** the [Duke bill](https://duke-energy.com/pay).\n```js\nconsole.log(1)\n```\nDone.';
  assert.equal(speakableText(md), 'Plan Pay the Duke bill. Done.');
});

test('long replies are cut at a sentence boundary', () => {
  const text = `${'This sentence is filler. '.repeat(40)}`;
  const spoken = speakableText(text, 100);
  assert.ok(spoken.length <= 100);
  assert.ok(spoken.endsWith('.'));
});

test('WAV header describes 16-bit mono PCM', () => {
  const wav = encodeWav(new Float32Array([0, 1, -1]), 16000);
  const view = new DataView(wav.buffer);
  assert.equal(String.fromCharCode(...wav.slice(0, 4)), 'RIFF');
  assert.equal(view.getUint32(24, true), 16000);
  assert.equal(view.getUint16(34, true), 16);
  assert.equal(view.getUint32(40, true), 6);
  assert.equal(view.getInt16(46, true), 0x7fff);
  assert.equal(view.getInt16(48, true), -0x8000);
});

function frames(level, ms, sampleRate = 16000, frameMs = 20) {
  const n = (sampleRate * frameMs) / 1000;
  return Array.from({ length: ms / frameMs }, () => new Float32Array(n).fill(level));
}

test('segmenter returns one utterance after speech then silence', () => {
  const seg = createSegmenter({ sampleRate: 16000 });
  const results = [...frames(0.002, 600), ...frames(0.2, 1000), ...frames(0.002, 1400)].map((f) => seg.push(f));
  const utterances = results.filter((r) => r.utterance);
  assert.equal(utterances.length, 1);
  // speech (1s) + pre-roll (0.3s) + trailing silence (1.2s)
  assert.ok(utterances[0].utterance.length >= 16000 * 2.3);
});

test('segmenter ends the utterance promptly when the room is louder than before', () => {
  const seg = createSegmenter({ sampleRate: 16000 });
  // Quiet room, speech that starts softly (as real speech does), then fan / TV
  // noise well above the quiet floor, e.g. after auto-gain turns the mic back up.
  const results = [...frames(0.002, 600), ...frames(0.012, 100), ...frames(0.2, 900), ...frames(0.03, 3000)]
    .map((f) => seg.push(f));
  const endedAt = results.findIndex((r) => r.utterance);
  assert.ok(endedAt !== -1, 'utterance never ended');
  const msAfterSpeech = (endedAt + 1) * 20 - 1600;
  assert.ok(msAfterSpeech <= 1300, `ended ${msAfterSpeech} ms after speech stopped`);
});

test('a long command with a pause and a loud start stays one utterance', () => {
  const seg = createSegmenter({ sampleRate: 16000 });
  // "JARVIS!" (loud), then normal speech at a third of it with a 1 s thinking pause, for ~7 s.
  const speech = [
    ...frames(0.002, 600), ...frames(0.3, 400), ...frames(0.1, 2000), ...frames(0.002, 1000),
    ...frames(0.08, 2500), ...frames(0.002, 1600),
  ];
  const utterances = speech.map((f) => seg.push(f)).filter((r) => r.utterance);
  assert.equal(utterances.length, 1, 'not split at the pause');
  assert.ok(utterances[0].utterance.length >= 16000 * 6.5, 'the whole command is kept');
});

test('after a loud word, quieter speech further on still counts as speech (recent peak)', () => {
  const seg = createSegmenter({ sampleRate: 16000 });
  // A shout, normal speech for 2 s, then the voice trails off to 12% of the shout for 2 s.
  // The shout has left the 2 s window by then, so the quiet end still counts. This used to cut
  // at 4080 ms: the first loud frame lifted the frozen noise floor to ~15% of the shout.
  const results = [...frames(0.002, 600), ...frames(0.5, 300), ...frames(0.1, 2000), ...frames(0.06, 2000), ...frames(0.002, 1600)]
    .map((f) => seg.push(f));
  const ended = results.findIndex((r) => r.utterance);
  assert.ok(ended * 20 >= 600 + 300 + 4000, `cut off early at ${ended * 20} ms`);
});

test('segmenter ignores short blips and steady background noise', () => {
  const seg = createSegmenter({ sampleRate: 16000 });
  const blip = [...frames(0.002, 600), ...frames(0.2, 100), ...frames(0.002, 1400)].map((f) => seg.push(f));
  assert.equal(blip.filter((r) => r.utterance).length, 0);
  const hum = frames(0.004, 3000).map((f) => seg.push(f));
  assert.equal(hum.filter((r) => r.speaking).length, 0);
});

test('"brain dump" and "dictation" start capture mode, with anything said after them', () => {
  assert.deepEqual(detectCaptureStart('Brain dump.'), { mode: 'braindump', rest: '' });
  assert.deepEqual(detectCaptureStart("Let's do a brain dump: first, the car needs oil"), { mode: 'braindump', rest: 'first, the car needs oil' });
  assert.deepEqual(detectCaptureStart('Start dictation'), { mode: 'dictation', rest: '' });
  assert.deepEqual(detectCaptureStart('take dictation'), { mode: 'dictation', rest: '' });
  assert.deepEqual(detectCaptureStart('Dictate: Dear Sam,'), { mode: 'dictation', rest: 'Dear Sam,' });
  for (const other of ['what is a brain dump?', 'open Firefox', 'read my dictation notes']) assert.equal(detectCaptureStart(other), null, other);
});

test('capture ends on "got that?" / "end dictation", keeps the text before it, and can be cancelled', () => {
  assert.deepEqual(splitCaptureEnd('and then call the vet. Got that?'), { text: 'and then call the vet.', ended: true, cancelled: false });
  assert.deepEqual(splitCaptureEnd('Buy milk and eggs. So, end brain dump, Jarvis.'), { text: 'Buy milk and eggs.', ended: true, cancelled: false });
  assert.equal(splitCaptureEnd('Okay, end dictation.').text, '');
  assert.equal(splitCaptureEnd('That is the end of the brain dump').ended, true);
  assert.equal(splitCaptureEnd('stop dictation please').ended, true);
  assert.equal(splitCaptureEnd('you got all that?').ended, true);
  assert.deepEqual(splitCaptureEnd('I got that idea from Sam at the gym'), { text: 'I got that idea from Sam at the gym', ended: false, cancelled: false });
  assert.deepEqual(splitCaptureEnd('Cancel dictation'), { text: '', ended: true, cancelled: true });
});

test('the wake word can close the phrase: "Run an inbox summary, Jarvis."', () => {
  assert.deepEqual(parseWake('Run an inbox summary, Jarvis.'), { wake: true, command: 'Run an inbox summary' });
  assert.deepEqual(parseWake("What's the weather tomorrow Jarvis?"), { wake: true, command: "What's the weather tomorrow" });
  assert.deepEqual(parseWake('Open Spotify, Jarvis, please.'), { wake: true, command: 'Open Spotify' });
  // Real words that sound like the name do not count at the end of a sentence.
  assert.equal(parseWake('I need to call Travis').wake, false);
  assert.equal(parseWake('I am learning Java').wake, false);
  assert.equal(parseWake('I was telling Sam about Jarvis yesterday').wake, false);
});

test('pre-roll: "Jarvis" on its own right after an ignored phrase runs that phrase', () => {
  const heard = { text: 'Run an inbox summary.', endedAt: 10_000 };
  assert.equal(preRollCommand(heard, 12_500, 5000), 'Run an inbox summary.');
  assert.equal(preRollCommand(heard, 15_000, 5000), 'Run an inbox summary.');
  assert.equal(preRollCommand(heard, 16_000, 5000), '', 'more than 5 s later');
  assert.equal(preRollCommand(null, 12_000, 5000), '');
});

test('"stop" / "stop listening" puts Jarvis on standby; other uses of "stop" do not', () => {
  for (const said of ['Stop.', 'Stop listening.', 'Jarvis, stop listening', 'Stop listening, Jarvis.', "That's all for now.", 'Okay, go to sleep.', 'Be quiet please', 'stand by']) {
    assert.equal(detectStopListening(said), true, said);
  }
  for (const said of ['Stop the music', 'stop the timer', 'Never stop learning', "That's all I wanted to say about Sam", 'wait', 'hold on']) {
    assert.equal(detectStopListening(said), false, said);
  }
  // Without his name or an open window only the unmistakable ones count.
  assert.equal(detectStopListening('Stop!', { explicitOnly: true }), false);
  assert.equal(detectStopListening('Stop listening.', { explicitOnly: true }), true);
  assert.equal(detectStopListening('Go to sleep.', { explicitOnly: true }), true);
});

test('mail requests name their account: personal = Gmail, work/Outlook = Outlook', () => {
  assert.equal(mailAccount('check my Outlook email'), 'outlook');
  assert.equal(mailAccount('anything new in my work inbox?'), 'outlook');
  assert.equal(mailAccount('summarize my office mail'), 'outlook');
  assert.equal(mailAccount('check my personal email'), 'gmail');
  assert.equal(mailAccount('what is in my Gmail'), 'gmail');
  assert.equal(mailAccount('check my email'), 'any');
  assert.equal(mailAccount('what is the weather'), null);
  assert.equal(mailAccount('did my work email Sam? also my gmail'), 'any', 'both named: let the model sort it out');
});

test('only a plain personal inbox check skips the model', () => {
  assert.equal(isPersonalInboxCheck('check my personal email'), true);
  assert.equal(isPersonalInboxCheck('brief my Gmail inbox'), true);
  assert.equal(isPersonalInboxCheck('check my Outlook email'), false);
  assert.equal(isPersonalInboxCheck('check my email'), false, 'no account named: the model checks both');
  assert.equal(isPersonalInboxCheck('read the gmail from Sam about the contract'), false, 'not a brief');
});
