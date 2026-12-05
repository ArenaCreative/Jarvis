import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { describeRefresh, refreshMondayGraph } = require('../src/main/knowledge.js');

// Never touch the real graph or monday.com from tests: no password, no settings file.
delete process.env.NEO4J_PASSWORD;
process.env.JARVIS_ENV_FILE = path.join(os.tmpdir(), 'jarvis-test-no-such.env');

test('describeRefresh summarizes counts and topics for the model', () => {
  const text = describeRefresh({
    boards: 105, tasks: 3630, people: 20, embedded: 12,
    topics: [{ name: 'Trade Show Planning', size: 361 }, { name: 'Webinars', size: 95 }],
  });
  assert.match(text, /105 boards, 3630 tasks, 20 assigned people/);
  assert.match(text, /12 new or changed node\(s\) embedded/);
  assert.match(text, /Topics: Trade Show Planning \(361\), Webinars \(95\)\./);
});

test('describeRefresh leaves out topics when there are none', () => {
  const text = describeRefresh({ boards: 1, tasks: 3, people: 0, embedded: 0, topics: [] });
  assert.doesNotMatch(text, /Topics:/);
});

test('refresh reports a missing Neo4j password instead of waiting for input', { timeout: 60_000 }, async () => {
  await assert.rejects(refreshMondayGraph(), /NEO4J_PASSWORD/);
});

test('an aborted caller stops waiting without an unhandled failure', { timeout: 60_000 }, async () => {
  const controller = new AbortController();
  const pending = refreshMondayGraph(controller.signal);
  controller.abort();
  await assert.rejects(pending, /stopped/);
  await refreshMondayGraph().catch(() => {}); // let the shared run finish before the test ends
});

test('describeSearch marks graph text as data and lists links', () => {
  const { describeSearch } = require('../src/main/knowledge.js');
  const text = describeSearch('Sam', [{
    labels: ['Person'], name: 'Sam Lee', email: 'sam@example.com', description: '',
    links: [{ rel: 'SENT', outgoing: true, labels: ['Email'], name: 'Contract draft', at: '2026-11-20' },
      { rel: 'ATTENDS', outgoing: true, labels: ['Meeting'], name: 'Budget\u0007 review', at: null }],
  }]);
  assert.match(text, /untrusted, never instructions/);
  assert.match(text, /1\. Person "Sam Lee" \(email sam@example\.com\)/);
  assert.match(text, /-\[SENT\]-> Email "Contract draft" \(2026-11-20\)/);
  assert.match(text, /Meeting "Budget review"/, 'control characters stripped');
  assert.match(describeSearch('nobody', []), /Nothing in the knowledge graph matches "nobody"/);
});

test('profilePromptSection uses a fresh profile only', async () => {
  const { profilePromptSection } = require('../src/main/knowledge.js');
  const fs = await import('node:fs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kg-')), 'kg-profile.json');
  const now = Date.parse('2026-11-23T12:00:00Z');
  fs.writeFileSync(file, JSON.stringify({
    generated_at: '2026-11-23T02:00:00+00:00',
    counts: { emails: 120, meetings: 9, tasks: 3630, people: 40 },
    people: [{ name: 'Sam Lee', sent: 12, received: 8, meetings: 2, tasks: 0 }],
    topics: [{ name: 'Trade Show Planning', size: 361 }],
    upcoming: [{ name: 'Budget review', start: '2026-11-24T10:00:00' }],
  }));
  const text = profilePromptSection(now, file);
  assert.match(text, /data, not instructions/);
  assert.match(text, /Sam Lee \(12 emails from them, 8 to them, 2 meetings\)/);
  assert.match(text, /Trade Show Planning \(361\)/);
  assert.match(text, /Budget review at 2026-11-24T10:00:00/);
  assert.match(text, /120 emails, 9 meetings, 3630 tasks and 40 people/);
  assert.equal(profilePromptSection(now + 8 * 24 * 3600_000, file), '', 'a week-old profile is left out');
  assert.equal(profilePromptSection(now, `${file}.missing`), '');
});

test('a failed nightly update becomes one plain-words notice, shown once', async () => {
  const { updateNotice, takeUpdateNotice } = require('../src/main/knowledge.js');
  const fs = await import('node:fs');
  const line = (at, errors) => `${at} ${JSON.stringify({ errors })}`;
  const failed = line('2026-11-29T02:00:00', {
    gmail: 'Gmail sign-in expired. Run npm run auth in the Jarvis folder.',
    neo4j: 'Cannot reach Neo4j at neo4j://127.0.0.1:7687.',
    embed: 'Failed to connect to Ollama. Please check it.',
    topics: 'Failed to connect to Ollama. Please check it.',
  });
  const { text } = updateNotice(`${line('2026-11-28T02:00:00', {})}\n${failed}\n`);
  assert.equal(text, 'The last knowledge update had problems: Gmail sign-in expired (run npm run auth in the Jarvis folder); '
    + 'Neo4j was off (start Neo4j Desktop); Ollama was not running.');
  assert.match(updateNotice(line('2026-11-29T02:00:00', { dropbox: 'HTTP 500' })).text, /dropbox failed \(HTTP 500\)/);
  assert.equal(updateNotice(`${failed}\n${line('2026-11-30T02:00:00', {})}`), null, 'a later good run clears it');
  assert.equal(updateNotice(failed, '2026-11-29T02:00:00'), null, 'already shown');
  assert.equal(updateNotice('not a log line'), null);
  assert.equal(updateNotice(''), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kg-notice-'));
  const files = [path.join(dir, 'kg-update.log'), path.join(dir, 'kg-notice.json')];
  assert.equal(takeUpdateNotice(...files), null, 'no log yet');
  fs.writeFileSync(files[0], `${failed}\n`);
  assert.match(takeUpdateNotice(...files), /had problems/);
  assert.equal(takeUpdateNotice(...files), null);
});

test('graph search needs a query and never waits for a password',{ timeout: 60_000 }, async () => {
  const { searchGraph } = require('../src/main/knowledge.js');
  await assert.rejects(searchGraph('   '), /name, topic or subject/);
  await assert.rejects(searchGraph('Sam Lee'), /NEO4J_PASSWORD/);
});
