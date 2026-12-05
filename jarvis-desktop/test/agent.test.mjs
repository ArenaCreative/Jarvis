import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// web_search runs OpenJarvis's Python; point it at a missing one so tests never search the real web.
process.env.JARVIS_EXE = 'C:\\nonexistent-jarvis-for-tests\\jarvis.exe';
const { runAgent, withValidArguments, directSiteRequest, confirmLine } = require('../src/main/agent.js');

const OLLAMA_PARSE_ERROR = '{"error":"Value looks like object, but can\'t find closing \'}\' symbol"}';

function fakeModel(replies) {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push(JSON.parse(body));
        const reply = replies[Math.min(requests.length - 1, replies.length - 1)];
        if (reply.status) {
          res.statusCode = reply.status;
          return res.end(reply.body);
        }
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: reply.content } }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('a stated style preference gets a Remember card from code, and a no-exclamation rule calms every reply', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createMemoryStore } = require('../src/main/memory.js');
  const memory = createMemoryStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'style-')), 'memory.json'));
  const cards = [];
  const toolContext = { memory, proposeAction: (card) => cards.push(card) };
  const { server, requests, baseUrl } = await fakeModel([{ content: 'Understood, sir! No more of those!' }]);
  try {
    const ask = async (content) => {
      let said = '';
      await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content }], onEvent: (e) => { if (e.kind === 'content') said += e.text; }, toolContext });
      return said.trim();
    };
    assert.equal(await ask('Stop using exclamation points. It makes your voice shrill'), 'Understood, sir. No more of those.', 'applies at once');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].heading, 'Remember this rule?');
    assert.equal(cards[0].title, 'Stop using exclamation points. It makes your voice shrill');
    assert.match(requests[0].messages.at(-1).content, /lasting preference.*card.*do not call remember/s);
    await cards[0].execute(); // the user approves
    assert.equal(await ask('what time is it'), 'Understood, sir. No more of those.', 'saved rule keeps applying');
    assert.equal(cards.length, 1, 'no card for an ordinary request');
    await ask('Stop using exclamation points. It makes your voice shrill');
    assert.equal(cards.length, 1, 'no card for a rule already saved');
    assert.match(requests.at(-1).messages.at(-1).content, /already saved as a standing rule/);
  } finally {
    server.close();
  }
});

test('a turn Ollama could not parse (broken tool-call JSON) is generated again', async () => {
  const { server, requests, baseUrl } = await fakeModel([{ status: 400, body: OLLAMA_PARSE_ERROR }, { content: 'Recipe ready.' }]);
  try {
    let said = '';
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content: 'make a recipe' }], onEvent: (e) => { if (e.kind === 'content') said += e.text; } });
    assert.equal(requests.length, 2);
    assert.match(requests[1].messages.at(-1).content, /not valid JSON/);
    assert.equal(said.trim(), 'Recipe ready.');
  } finally {
    server.close();
  }
});

test('a parse failure OpenJarvis sends as reply text (HTTP 200) is retried, never shown as the answer', async () => {
  const inStream = '\n\nError during generation: ollama engine at http://localhost:11434 returned HTTP 400: '
    + '{"error":"Value looks like object, but can\'t find closing \'}\' symbol"}';
  const { server, requests, baseUrl } = await fakeModel([{ content: inStream }, { content: 'Found two trimmers.' }]);
  try {
    let said = '';
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content: 'find beard trimmers' }], onEvent: (e) => { if (e.kind === 'content') said += e.text; } });
    assert.equal(requests.length, 2);
    assert.equal(said.trim(), 'Found two trimmers.');
  } finally {
    server.close();
  }
});

/** A fake model that calls web_search on every turn where tools are offered, else answers. */
function searchingModel() {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body);
        requests.push(parsed);
        res.setHeader('Content-Type', 'text/event-stream');
        const delta = parsed.tools
          ? { tool_calls: [{ index: 0, id: `c${requests.length}`, function: { name: 'web_search', arguments: JSON.stringify({ query: `boxes ${requests.length}` }) } }] }
          : { content: 'Here are three boxes.' };
        res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('a model that keeps searching is told to stop after three, and the last turn must answer in plain text', async () => {
  const { server, requests, baseUrl } = await searchingModel();
  try {
    let said = '';
    await runAgent({
      baseUrl, model: 'm', messages: [{ role: 'user', content: 'find subscription boxes' }],
      onEvent: (e) => { if (e.kind === 'content') said += e.text; },
    });
    const toolResults = (r) => r.messages.filter((m) => m.role === 'tool').map((m) => m.content);
    const last = requests.at(-1);
    assert.equal(last.tools, undefined, 'no tools on the final turn');
    assert.match(last.messages.at(-1).content, /no tool calls left/);
    assert.ok(!toolResults(last)[3].includes('Stop searching'), 'not after the fourth search');
    assert.match(toolResults(last)[4], /fifth web search.*Stop searching now/);
    assert.equal(said.trim(), 'Here are three boxes.');
  } finally {
    server.close();
  }
});

test('the retry gives up after two more tries, and other errors are not retried', async () => {
  const broken = await fakeModel([{ status: 400, body: OLLAMA_PARSE_ERROR }]);
  try {
    await assert.rejects(runAgent({ baseUrl: broken.baseUrl, model: 'm', messages: [{ role: 'user', content: 'x' }], onEvent: () => {} }), /closing/);
    assert.equal(broken.requests.length, 3);
  } finally {
    broken.server.close();
  }
  const down = await fakeModel([{ status: 500, body: '{"error":"model not found"}' }]);
  try {
    await assert.rejects(runAgent({ baseUrl: down.baseUrl, model: 'm', messages: [{ role: 'user', content: 'x' }], onEvent: () => {} }), /500/);
    assert.equal(down.requests.length, 1);
  } finally {
    down.server.close();
  }
});

test('plain "open <site>" requests are recognized without the model', () => {
  assert.deepEqual(directSiteRequest('go to Google.com.'), { site: 'Google.com', browser: 'default' });
  assert.deepEqual(directSiteRequest('Jarvis, open https://www.icy-veins.com/ in Firefox'), { site: 'https://www.icy-veins.com', browser: 'firefox' });
  assert.deepEqual(directSiteRequest('pull up reddit.com please'), { site: 'reddit.com', browser: 'default' });
  for (const other of ['go to reddit', 'open notes.txt', 'open amazon.com and buy socks', 'what is google.com?', 'open Excel']) {
    assert.equal(directSiteRequest(other), null, other);
  }
  assert.equal(directSiteRequest('open Battle.net', ['Battle.net', 'Discord']), null, 'an installed app wins');
});

test('"go to google.com" shows the card straight away, even if the model would not call the tool', async () => {
  const { server, requests, baseUrl } = await fakeModel([{ content: 'Opening google.com for you now.' }]);
  try {
    const cards = [];
    let said = '';
    await runAgent({
      baseUrl, model: 'm', messages: [{ role: 'user', content: 'go to Google.com.' }],
      onEvent: (e) => { if (e.kind === 'content') said += e.text; },
      toolContext: { proposeAction: (c) => cards.push(c), apps: { list: async () => [] }, desktop: { openUrl: async () => {} } },
    });
    assert.equal(requests.length, 0, 'the model is not asked');
    assert.equal(cards.length, 1);
    assert.equal(cards[0].title, 'https://google.com/');
    assert.match(said, /google\.com/);
    assert.ok(said.split(/\s+/).length <= 6, `short: ${said}`);
  } finally {
    server.close();
  }
});

test('the confirm line is short, varied and never repeats back to back', () => {
  const lines = Array.from({ length: 40 }, () => confirmLine('reddit.com'));
  assert.ok(new Set(lines).size >= 4, 'varied');
  lines.forEach((line, i) => {
    assert.match(line, /reddit\.com/);
    assert.ok(line.split(/\s+/).length <= 6, line);
    if (i) assert.notEqual(line, lines[i - 1]);
  });
});

test('what Jarvis says after a site opens varies too', () => {
  const { openedLine } = require('../src/main/recipes.js');
  const lines = Array.from({ length: 40 }, () => openedLine('reddit.com'));
  assert.ok(new Set(lines).size >= 5, 'varied');
  lines.forEach((line, i) => {
    assert.ok(line.split(/\s+/).length <= 6, line);
    if (i) assert.notEqual(line, lines[i - 1]);
  });
});

test('a cut-off tool call is never run nor sent back as broken JSON', () => {
  const call = (args) => ({ id: 'c', type: 'function', function: { name: 'create_recipe', arguments: args } });
  assert.equal(withValidArguments(call('{"recipe":{"name":"A"}}')).broken, undefined);
  const cut = withValidArguments(call('{"recipe":{"name":"Gaming mode","steps":[{"action"'));
  assert.equal(cut.broken, true);
  assert.equal(cut.function.arguments, '{}');
  assert.equal(withValidArguments(call({ a: 1 })).function.arguments, '{"a":1}');
});

const { fitHistory, historyBudget, systemPrompt } = require('../src/main/agent.js');

test('fitHistory drops the oldest turns first and keeps the newest that fit', () => {
  const turns = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `${i} `.padEnd(300, 'x') }));
  const kept = fitHistory(turns, 1000); // 100 tokens per message at 3 chars/token
  assert.ok(kept.length < turns.length && kept.length >= 8);
  assert.equal(kept.at(-1), turns.at(-1));
  assert.equal(kept[0].role, 'user', 'never starts with a reply whose question was dropped');
});

test('fitHistory keeps system messages and the latest message even when over budget', () => {
  const voice = { role: 'system', content: 'Answer briefly.' };
  const huge = { role: 'user', content: 'y'.repeat(30000) };
  const kept = fitHistory([voice, { role: 'user', content: 'old' }, { role: 'assistant', content: 'old reply' }, huge], 100);
  assert.deepEqual(kept, [voice, huge]);
});

test('a short session is sent unchanged', () => {
  const turns = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'Hello, sir.' }, { role: 'user', content: 'weather?' }];
  assert.deepEqual(fitHistory(turns, historyBudget(systemPrompt())), turns);
});

test('the history budget leaves real room next to the full system prompt and tools', () => {
  const room = historyBudget(systemPrompt(), 40960); // the default size, whatever this computer's setting is
  assert.ok(room >= 5000, `only ${room} tokens for history`);
});

test('a commitment in the message offers a reminder after the reply and does not change what the model receives', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { createReminderStore } = require('../src/main/reminders.js');
  const { createSuggestions } = require('../src/main/suggestions.js');
  const reminders = createReminderStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'commit-')), 'reminders.json'));
  const suggestions = createSuggestions({ reminders, ask: async () => 'Send Dana the venue proposal' });
  const text = "I'll send Dana the venue proposal Friday";
  const { server, requests, baseUrl } = await fakeModel([{ content: 'Sounds good, sir.' }]);
  try {
    const events = [];
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content: text }], onEvent: (e) => events.push(e), toolContext: { suggestions } });
    const plain = [];
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content: text }], onEvent: (e) => plain.push(e) });
    assert.deepEqual(requests[0].messages.map((m) => m.role), ['system', 'user'], 'no extra system message');
    assert.equal(requests[0].messages[1].content, text);
    assert.equal(requests[0].messages[0].content.replace(/Current date and time:.*/, ''), requests[1].messages[0].content.replace(/Current date and time:.*/, ''), 'same prompt with or without the catcher');
    assert.deepEqual(requests[0].tools, requests[1].tools);
    const kinds = events.map((e) => e.kind);
    assert.equal(kinds.at(-1), 'suggestion', 'the suggestion comes after the content');
    assert.ok(kinds.indexOf('content') < kinds.indexOf('suggestion'));
    assert.match(events.at(-1).suggestions[0].line, /^Remind you .+ 10:00 AM: "Send Dana the venue proposal"\?$/);
    assert.equal(reminders.all().length, 0, 'nothing is saved until the user taps Remind me');
    assert.ok(!plain.some((e) => e.kind === 'suggestion'), 'no catcher in the context: no event');
    events.length = 0;
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content: "I'll take a look" }], onEvent: (e) => events.push(e), toolContext: { suggestions } });
    assert.ok(!events.some((e) => e.kind === 'suggestion'));
  } finally {
    server.close();
  }
});
