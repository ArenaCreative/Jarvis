import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createClockify, parseDuration, entryMs, HOURLY_BUDGET } = require('../src/main/clockify.js');
const { summarizeEntries, rangeOf } = require('../src/main/clockify-tools.js');
const { createTaskStore } = require('../src/main/tasks.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');

const USER = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const WS = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const ENV = { CLOCKIFY_API_KEY: 'secret-key' };

/** A fake Clockify API that records every request. */
function fakeApi(routes = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const u = new URL(url);
    calls.push({ method: opts.method, path: u.pathname + u.search, body: opts.body ? JSON.parse(opts.body) : null, key: opts.headers['X-Api-Key'] });
    const key = `${opts.method} ${u.pathname}`;
    if (key === 'GET /api/v1/user') return new Response(JSON.stringify({ id: USER, activeWorkspace: WS, name: 'Alex' }));
    const handler = routes[key];
    if (!handler) return new Response(JSON.stringify({ message: 'not found', code: 404 }), { status: 404 });
    const [status, body] = handler(u, opts);
    return new Response(body === undefined ? '' : JSON.stringify(body), { status });
  };
  return { calls, fetchImpl };
}

test('requests use the personal API key, cache the user, and use the right paths', async () => {
  const api = fakeApi({
    [`GET /api/v1/workspaces/${WS}/user/${USER}/time-entries`]: (u) => [200, u.searchParams.get('in-progress') === 'true'
      ? [{ id: 'e1', description: 'Report', timeInterval: { start: '2026-11-23T15:00:00Z', end: null } }]
      : [{ id: 'e2', description: 'Call', project: { name: 'Acme' }, timeInterval: { start: '2026-11-23T10:00:00Z', end: '2026-11-23T11:30:00Z', duration: 'PT1H30M' } }]],
    [`POST /api/v1/workspaces/${WS}/time-entries`]: () => [201, { id: 'new1' }],
    [`PATCH /api/v1/workspaces/${WS}/user/${USER}/time-entries`]: () => [200, { id: 'e1', timeInterval: { start: '2026-11-23T15:00:00Z', end: '2026-11-23T16:00:00Z' } }],
  });
  const c = createClockify({ env: ENV, fetchImpl: api.fetchImpl, now: () => Date.parse('2026-11-23T16:00:00Z') });
  assert.equal((await c.running()).description, 'Report');
  assert.equal((await c.start({ description: 'Write proposal', projectId: 'cccccccccccccccccccccccc' })).id, 'new1');
  await c.stop();
  const list = await c.entries(Date.parse('2026-11-23T00:00:00Z'), Date.parse('2026-11-24T00:00:00Z'));
  assert.equal(list[0].project.name, 'Acme');
  assert.ok(api.calls.every((r) => r.key === 'secret-key'), 'X-Api-Key on every request');
  assert.equal(api.calls.filter((r) => r.path === '/api/v1/user').length, 1, 'the user is looked up once');
  const post = api.calls.find((r) => r.method === 'POST');
  assert.deepEqual(post.body, { start: '2026-11-23T16:00:00.000Z', description: 'Write proposal', projectId: 'cccccccccccccccccccccccc' });
  assert.deepEqual(api.calls.find((r) => r.method === 'PATCH').body, { end: '2026-11-23T16:00:00.000Z' });
  assert.match(api.calls.at(-1).path, /hydrated=true/);
});

test('never past the Free plan limit: a local hourly budget stops first', async () => {
  let t = 0;
  const api = fakeApi({ [`GET /api/v1/workspaces/${WS}/user/${USER}/time-entries`]: () => [200, []] });
  const c = createClockify({ env: ENV, fetchImpl: api.fetchImpl, now: () => t });
  for (let i = 0; i < HOURLY_BUDGET - 1; i += 1) await c.running();
  assert.equal(c.budgetLeft(), 0);
  await assert.rejects(c.running(), /used up its Clockify requests/);
  assert.equal(api.calls.length, HOURLY_BUDGET, 'the blocked call made no request');
  t += 3600_001;
  await c.running();
});

test('setup, bad key and "nothing running" are explained', async () => {
  await assert.rejects(createClockify({ env: {} }).running(), /CLOCKIFY_API_KEY/);
  const bad = createClockify({ env: ENV, fetchImpl: async () => new Response('{}', { status: 401 }) });
  await assert.rejects(bad.user(), /rejected the API key/);
  const idle = createClockify({ env: ENV, fetchImpl: fakeApi().fetchImpl });
  assert.equal(await idle.stop(), null, 'stopping with no timer is not an error');
});

test('durations and summaries', () => {
  assert.equal(parseDuration('PT1H30M5S'), 5_405_000);
  assert.equal(entryMs({ timeInterval: { start: '2026-11-23T10:00:00Z', end: null } }, Date.parse('2026-11-23T10:45:00Z')), 2_700_000);
  const { total, top } = summarizeEntries([
    { project: { name: 'Acme' }, timeInterval: { start: '2026-11-23T09:00:00Z', end: '2026-11-23T10:00:00Z' } },
    { project: { name: 'Acme' }, timeInterval: { start: '2026-11-23T11:00:00Z', end: '2026-11-23T11:30:00Z' } },
    { description: 'Email', timeInterval: { start: '2026-11-23T12:00:00Z', end: '2026-11-23T12:15:00Z' } },
  ]);
  assert.equal(total, 6_300_000);
  assert.deepEqual(top.map(([n]) => n), ['Acme', 'Email']);
  const week = rangeOf('week', new Date('2026-11-26T15:00:00'));
  assert.equal(week.from.getDay(), 1, 'weeks start on Monday');
});

test('clock in/out by voice goes through an approval card; reading hours does not', async () => {
  const calls = [];
  const clockify = {
    isConfigured: () => true,
    running: async () => ({ id: 'old', description: 'Email', timeInterval: { start: new Date(Date.now() - 1_800_000).toISOString() } }),
    findProject: async (name) => (name === 'acme' ? { id: 'cccccccccccccccccccccccc', name: 'Acme Corp' } : null),
    stop: async () => { calls.push('stop'); return null; },
    start: async (a) => { calls.push(['start', a]); return { id: 'new1' }; },
    remove: async (id) => calls.push(['remove', id]),
    entries: async () => [],
  };
  const cards = [];
  const ctx = () => ({ run: createRunState('clock me in'), clockify, proposeAction: (c) => cards.push(c) });
  const res = await runTool('clockify_start', { description: 'Client call', project: 'acme' }, ctx());
  assert.match(res.result, /NOT running yet/);
  assert.equal(calls.length, 0, 'nothing changes before approval');
  assert.ok(cards[0].details.some((d) => /Project: Acme Corp/.test(d)));
  assert.ok(cards[0].details.some((d) => /Stops the running timer first: Email/.test(d)));
  const done = await cards[0].execute();
  assert.deepEqual(calls, ['stop', ['start', { description: 'Client call', projectId: 'cccccccccccccccccccccccc' }]]);
  await done.undo();
  assert.deepEqual(calls.at(-1), ['remove', 'new1']);
  assert.match((await runTool('clockify_start', { project: 'nope' }, ctx())).result, /no Clockify project called "nope"/);
  const stopRes = await runTool('clockify_stop', {}, ctx());
  assert.match(stopRes.result, /NOT stopped yet/);
  const hours = await runTool('clockify_hours', { range: 'week' }, ctx());
  assert.match(hours.result, /No time tracked in Clockify this week/);
});

test('tracking a task reports start/stop for the Clockify link, once per change', () => {
  const events = [];
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tasks-')), 'tasks.json');
  const tasks = createTaskStore(file, { onTrack: (e) => events.push(`${e.type}:${e.task.title}`) });
  const a = tasks.add({ title: 'Report' });
  const b = tasks.add({ title: 'Email' });
  tasks.track(a.id);
  tasks.track(a.id); // already tracking: no event
  tasks.track(b.id); // switch
  tasks.stop(b.id);
  tasks.stop(b.id); // not tracking: no event
  tasks.track(a.id);
  tasks.complete(a.id); // completing the tracked task stops it
  tasks.complete(b.id); // not tracked: no event
  assert.deepEqual(events, ['start:Report', 'start:Email', 'stop:Email', 'start:Report', 'stop:Report']);
});
