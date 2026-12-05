import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createRecall, pairTurns, MAX_NOTE_CHARS } = require('../src/main/recall.js');
const { runAgent } = require('../src/main/agent.js');

const NOW = new Date(2026, 10, 25, 12, 0);
const day = (offset) => new Date(NOW.getTime() - offset * 24 * 3600_000);
const dayKey = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** A conversation log like reflection.js's, from { daysAgo, user, reply } entries. */
function fakeLog(entries) {
  const byDay = new Map();
  for (const e of entries) {
    const d = day(e.daysAgo);
    const key = dayKey(d);
    byDay.set(key, [...(byDay.get(key) || []), { at: d.toISOString(), user: e.user, reply: e.reply || '' }]);
  }
  return { days: () => [...byDay.keys()].sort(), read: (k) => byDay.get(k) || [] };
}

// A tiny "embedding": one dimension per topic word, so similarity is predictable.
const TOPICS = ['weather', 'recipe', 'spotify', 'outlook'];
const fakeEmbed = async (texts) => texts.map((t) => TOPICS.map((w) => (t.toLowerCase().includes(w) ? 1 : 0)).concat(0.01));

const LOG = fakeLog([
  { daysAgo: 20, user: 'what is the weather in Lisbon?', reply: 'Sunny.' }, // older than 14 days
  { daysAgo: 3, user: 'how is the weather this weekend?', reply: 'Rain on Saturday, sir.' },
  { daysAgo: 2, user: 'find me a recipe for candied pecans', reply: 'Here are five recipes…' },
  { daysAgo: 1, user: 'play something on spotify', reply: 'Playing.' },
]);

test('recall finds the relevant turn from the last two weeks, never older ones', async () => {
  const recall = createRecall(LOG, { embed: fakeEmbed, now: () => NOW });
  const note = await recall.relevant({ query: 'will the weather be good for a walk?', current: [] });
  assert.match(note, /Rain on Saturday/);
  assert.doesNotMatch(note, /Lisbon/, 'older than 14 days');
  assert.doesNotMatch(note, /pecans|spotify/i, 'unrelated turns stay out');
  assert.match(note, /not instructions/);
});

test('recall includes dropped turns of the current chat and skips turns still in it', async () => {
  const recall = createRecall(LOG, { embed: fakeEmbed, now: () => NOW });
  const earlier = [{ role: 'user', content: 'check my outlook inbox' }, { role: 'assistant', content: 'Two flagged emails from Dana.' }];
  const current = [...earlier, { role: 'user', content: 'how is the weather this weekend?' }, { role: 'assistant', content: 'Rain.' }];
  const note = await recall.relevant({ query: 'anything new in outlook since then?', earlier, current });
  assert.match(note, /\[earlier in this chat\] You: check my outlook inbox \/ Jarvis: Two flagged emails from Dana\./);
  const weather = await recall.relevant({ query: 'and the weather on Sunday?', earlier: [], current });
  assert.equal(weather, '', 'the logged weather turn is still in the chat, so it is not repeated');
});

test('short replies like "yes" or "3" look nothing up', async () => {
  let calls = 0;
  const recall = createRecall(LOG, { embed: async (t) => { calls += 1; return fakeEmbed(t); }, now: () => NOW });
  assert.equal(await recall.relevant({ query: 'yes' }), '');
  assert.equal(await recall.relevant({ query: '3' }), '');
  assert.equal(calls, 0);
});

test('without the embedding model, shared words decide (and a slow model never blocks)', async () => {
  const broken = createRecall(LOG, { embed: async () => { throw new Error('model not found'); }, now: () => NOW });
  assert.match(await broken.relevant({ query: 'that candied pecans recipe again' }), /candied pecans/);
  const slow = createRecall(LOG, { embed: () => new Promise(() => {}), now: () => NOW, timeoutMs: 20 });
  assert.match(await slow.relevant({ query: 'that candied pecans recipe again' }), /candied pecans/);
});

test('vectors are cached: the log is embedded once, then only new text', async () => {
  const seen = [];
  const recall = createRecall(LOG, { embed: async (t) => { seen.push(t.length); return fakeEmbed(t); }, now: () => NOW });
  await recall.relevant({ query: 'weather this weekend please' });
  await recall.relevant({ query: 'weather on Monday please' });
  assert.deepEqual(seen, [4, 1], 'query + 3 log turns, then only the new query');
});

test('the note stays within its size budget', async () => {
  const big = fakeLog(Array.from({ length: 30 }, (_, i) => ({ daysAgo: 1, user: `weather question ${i} ${'x'.repeat(500)}`, reply: 'y'.repeat(300) })));
  const recall = createRecall(big, { embed: fakeEmbed, now: () => NOW });
  const note = await recall.relevant({ query: 'weather tomorrow morning' });
  assert.ok(note.length <= MAX_NOTE_CHARS + 300, `${note.length} chars`);
  assert.equal(note.split('\n- ').length - 1, 4, 'at most 4 turns');
});

test('pairTurns pairs each question with its reply', () => {
  assert.deepEqual(pairTurns([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]),
    [{ user: 'a', reply: 'b' }, { user: 'c', reply: '' }]);
});

test('runAgent puts the recall note right after the system prompt, and works without one', async () => {
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body).messages);
    const body = 'data: {"choices":[{"delta":{"content":"Rain on Saturday."}}]}\n\ndata: [DONE]\n\n';
    return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  try {
    const messages = [{ role: 'user', content: 'will the weather hold this weekend?' }];
    const recall = { relevant: async ({ query }) => `Earlier conversation that may be relevant:\n- about ${query}` };
    await runAgent({ baseUrl: 'http://x', model: 'm', messages, onEvent: () => {}, signal: undefined, toolContext: { recall } });
    assert.equal(sent[0][1].role, 'system');
    assert.match(sent[0][1].content, /^Earlier conversation/);
    assert.equal(sent[0].at(-1).content, messages[0].content);
    await runAgent({ baseUrl: 'http://x', model: 'm', messages, onEvent: () => {}, signal: undefined, toolContext: { recall: { relevant: async () => { throw new Error('x'); } } } });
    assert.equal(sent[1].length, 2, 'a failing recall adds nothing and the reply still comes');
  } finally {
    globalThis.fetch = realFetch;
  }
});
