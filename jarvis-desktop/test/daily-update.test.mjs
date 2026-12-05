import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDailyUpdate, buildUpdate, firstHeadline } = require('../src/main/daily-update.js');

const WEATHER = { place: { name: 'Raleigh' }, now: { temp: 48, condition: 'overcast' }, days: [{ high: 55, low: 40, rain: 60 }] };

test('firstHeadline reads RSS and Atom, skips the channel title, decodes entities', () => {
  assert.equal(firstHeadline('<rss><channel><title>Feed</title><item><title><![CDATA[Fed &amp; markets]]></title></item></channel></rss>'), 'Fed & markets');
  assert.equal(firstHeadline('<feed><title>Verge</title><entry><title type="html">AI wins</title></entry></feed>'), 'AI wins');
  assert.equal(firstHeadline('<rss></rss>'), '');
});

test('buildUpdate speaks what worked and offers the full brief', () => {
  const { spoken, lines } = buildUpdate({
    weather: { ok: true, value: WEATHER },
    news: [{ label: 'Tech', result: { ok: true, value: 'Chip news.' } }, { label: 'AI', result: { ok: false, error: 'x' } }],
    mail: { ok: true, value: 1 }, tasks: { ok: true, value: 0 },
  }, { now: new Date(2026, 11, 4, 8, 0) });
  assert.match(spoken, /^Good morning\./);
  assert.match(spoken, /48 degrees and overcast.*60 percent chance of rain/);
  assert.match(spoken, /Tech: Chip news\./);
  assert.doesNotMatch(spoken, /AI:/);
  assert.match(spoken, /1 new work email\./);
  assert.match(spoken, /No new monday tasks\./);
  assert.match(spoken, /Would you like the full brief\?$/);
  assert.equal(lines.find((l) => l.label === 'AI').text, 'Unavailable.');
});

function make(over = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'du-')), 'state.json');
  const clock = { t: new Date(2026, 11, 4, 7, 0) };
  const delivered = [];
  const du = createDailyUpdate({
    readSettings: () => ({ homeLocation: 'Raleigh, NC' }),
    monday: { configured: () => true, myTasks: async () => [{ assignedAt: new Date(clock.t - 3600_000).toISOString() }, { assignedAt: '2020-01-01T00:00:00Z' }] },
    outlook: { isConnected: () => true },
    outlookWatch: { pollMail: async () => {}, recent: () => [{ received: clock.t - 1000 }, { received: clock.t - 1000 }] },
    deliver: (u) => delivered.push(u),
    file, now: () => clock.t,
    fetchImpl: async () => ({ ok: true, text: async () => '<rss><item><title>Headline</title></item></rss>' }),
    weather: async () => WEATHER,
    ...over,
  });
  return { du, clock, delivered };
}

test('runs once a day, not before 6 AM, and again the next day', async () => {
  const { du, clock, delivered } = make();
  clock.t = new Date(2026, 11, 4, 5, 30);
  assert.equal(await du.maybeRun(), false);
  clock.t = new Date(2026, 11, 4, 7, 0);
  assert.equal(await du.maybeRun(), true);
  assert.match(delivered[0].spoken, /2 new work emails\. 1 new monday task\./);
  assert.equal(await du.maybeRun(), false);
  clock.t = new Date(2026, 11, 5, 9, 0);
  assert.equal(await du.maybeRun(), true);
});

test('held back while blocked (focus, meeting, game), then runs', async () => {
  let blocked = true;
  const { du, delivered } = make({ blocked: () => blocked });
  assert.equal(await du.maybeRun(), false);
  blocked = false;
  assert.equal(await du.maybeRun(), true);
  assert.equal(delivered.length, 1);
});

test('everything failing (offline) does not use up the day', async () => {
  const { du } = make({ fetchImpl: async () => { throw new Error('offline'); }, weather: async () => { throw new Error('offline'); }, monday: null, outlook: null });
  assert.equal(await du.maybeRun(), false);
  assert.equal(du.due(), true);
});
