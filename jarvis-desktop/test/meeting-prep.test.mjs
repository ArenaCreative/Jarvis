import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMeetingPrep, dueMeetings, buildPrep, peopleOf, spokenLine, startMs, prepKey, JOIN_PREFIXES } = require('../src/main/meeting-prep.js');
const { createOutlookWatch } = require('../src/main/outlook-watch.js');

const tmp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-prep-')), name);
const NOW = Date.parse('2026-12-01T19:00:00Z');
const MIN = 60_000;
/** Graph asked for UTC: no zone and seven decimals. */
const graphTime = (ms) => new Date(ms).toISOString().replace('Z', '0000');
const person = (name, address) => ({ emailAddress: { name, address } });
const meeting = (id, minutesAhead, extra = {}) => ({ id, subject: `Meeting ${id}`, start: { dateTime: graphTime(NOW + minutesAhead * MIN) }, ...extra });

test('meetings 9 to 11 minutes ahead are due; the edges are inclusive and nothing else counts', () => {
  const events = [
    meeting('early', 8.9), meeting('lo', 9), meeting('mid', 10), meeting('hi', 11), meeting('late', 11.1),
    meeting('allday', 10, { isAllDay: true }), meeting('cancelled', 10, { isCancelled: true }),
    meeting('declined', 10, { responseStatus: { response: 'declined' } }), meeting('accepted', 10, { responseStatus: { response: 'accepted' } }),
    { subject: 'No id', start: { dateTime: graphTime(NOW + 10 * MIN) } }, { id: 'broken', start: { dateTime: 'garbage' } }, { id: 'nostart' }, null,
  ];
  assert.deepEqual(dueMeetings(events, NOW, 10).map((e) => e.id), ['lo', 'mid', 'hi', 'accepted']);
  assert.deepEqual(dueMeetings(events, NOW, 30), [], 'nothing 29 to 31 minutes ahead');
  assert.deepEqual(dueMeetings([meeting('soon', 1.5)], NOW, 2).map((e) => e.id), ['soon']);
  assert.equal(startMs(meeting('x', 0)), NOW, 'Graph time without a zone is UTC');
  assert.notEqual(prepKey(meeting('a', 10)), prepKey(meeting('a', 40)), 'a rescheduled meeting is a new card');
});

test('people: the user is left out, duplicates are dropped, the organizer is included', () => {
  const event = {
    organizer: person('Dana Fox', 'dana@example.com'),
    attendees: [person('Jeff', 'JEFF@example.com'), person('Sam Lee', 'sam@example.com'), person('Dana again', 'DANA@example.com'), person('', 'bare@example.com')],
  };
  const { names, addresses } = peopleOf(event, { mail: 'jeff@example.com' });
  assert.deepEqual(names, ['Dana Fox', 'Sam Lee', 'bare@example.com']);
  assert.deepEqual([...addresses].sort(), ['bare@example.com', 'dana@example.com', 'sam@example.com']);
  assert.deepEqual(peopleOf({ attendees: [person('A', 'a@x.com')] }, null).names, ['A'], 'works before the user is known');
});

test('the spoken line names a single other person, else the meeting; it never shouts', () => {
  const at = new Date(2026, 11, 1, 14, 0).getTime();
  assert.equal(spokenLine({ title: 'Budget', startsAt: at, minutes: 10, names: ['Dana Fox'], found: true }), 'Your 2 pm with Dana starts in 10 minutes. I\'ve put what I found below.');
  assert.equal(spokenLine({ title: 'Budget', startsAt: new Date(2026, 11, 1, 14, 30).getTime(), minutes: 1, names: ['A', 'B'], found: false }), 'Your 2:30 pm, Budget, starts in 1 minute.');
  assert.equal(spokenLine({ title: 'x', startsAt: new Date(2026, 11, 1, 0, 5).getTime(), minutes: 9, names: [], found: false }).startsWith('Your 12:05 am, x,'), true);
  assert.doesNotMatch(spokenLine({ title: 'x', startsAt: at, minutes: 10, names: [], found: true }), /!/);
});

const searchResults = [
  { labels: ['Meeting'], name: 'Meeting m1', start: '' },
  { labels: ['Email'], name: 'Re: budget numbers', sent: '2026-11-28T10:00:00' },
  { labels: ['Task'], name: 'Prepare slides', due: '2026-12-02' },
  { labels: ['File'], name: 'Budget.xlsx', modified: '2026-11-20T09:00:00Z' },
  ...Array.from({ length: 6 }, (_, i) => ({ labels: ['Email'], name: `Extra ${i}` })),
];

test('the card: knowledge and attendee mail, the meeting itself left out, links only on known hosts', async () => {
  const startsAt = NOW + 10 * MIN;
  const d = new Date(startsAt);
  const pad = (n) => String(n).padStart(2, '0');
  const localStart = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`; // how the graph stores a meeting start
  const event = meeting('m1', 10, {
    location: { displayName: ' Room 2 ' },
    organizer: person('Dana Fox', 'dana@example.com'),
    attendees: [person('Jeff', 'jeff@example.com')],
    onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0' },
    webLink: 'https://outlook.office365.com/owa/?itemid=1',
  });
  const queries = [];
  const mail = [
    { from: 'Dana Fox', fromAddress: 'DANA@example.com', subject: 'Agenda for today', received: NOW - 3600_000 },
    { from: 'Someone', fromAddress: 'other@example.com', subject: 'Unrelated', received: NOW - 1000 },
    ...Array.from({ length: 4 }, (_, i) => ({ from: 'Dana Fox', fromAddress: 'dana@example.com', subject: `More ${i}`, received: NOW - i * 1000 })),
  ];
  const card = await buildPrep(event, {
    me: { mail: 'jeff@example.com' }, now: NOW, recentMail: (h) => { assert.equal(h, 48); return mail; },
    search: async (q) => { queries.push(q); return searchResults.map((r, i) => (i === 0 ? { ...r, start: localStart } : r)); },
  });
  assert.deepEqual(queries, ['Meeting m1']);
  assert.deepEqual({ id: card.id, title: card.title, startsAt: card.startsAt, minutes: card.minutes, location: card.location, people: card.people },
    { id: `m1|${startsAt}`, title: 'Meeting m1', startsAt, minutes: 10, location: 'Room 2', people: ['Dana Fox'] });
  assert.deepEqual(card.related.map((r) => `${r.kind}|${r.name}|${r.when}`), [
    'Email|Re: budget numbers|2026-11-28', 'Task|Prepare slides|2026-12-02', 'File|Budget.xlsx|2026-11-20', 'Email|Extra 0|', 'Email|Extra 1|',
  ]);
  assert.equal(card.mail.length, 3);
  assert.equal(card.mail[0].subject, 'Agenda for today');
  assert.ok(card.mail.every((m) => m.from === 'Dana Fox'), 'only mail from the attendees');
  assert.equal(card.joinUrl, 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc/0');
  assert.equal(card.webLink, 'https://outlook.office365.com/owa/?itemid=1');
  assert.match(card.spoken, /with Dana starts in 10 minutes\. I've put what I found below\.$/);

  for (const bad of ['https://evil.example/l/meetup-join/x', 'http://teams.microsoft.com/l/meetup-join/x', 'javascript:alert(1)', 'https://teams.microsoft.com.evil.example/l/meetup-join/x', '', undefined, 5]) {
    const other = await buildPrep({ ...event, onlineMeeting: { joinUrl: bad }, webLink: bad }, { me: null, now: NOW, recentMail: () => [], search: async () => [] });
    assert.equal(other.joinUrl, '', String(bad));
    assert.equal(other.webLink, '', String(bad));
  }
});

test('a failing graph search is reported on the card, which is still built', async () => {
  const card = await buildPrep(meeting('m2', 10), { me: null, now: NOW, recentMail: () => [], search: async () => { throw new Error('Cannot reach Neo4j at neo4j://127.0.0.1:7687.'); } });
  assert.equal(card.relatedError, 'Cannot reach Neo4j at neo4j://127.0.0.1:7687.');
  assert.deepEqual(card.related, []);
  assert.doesNotMatch(card.spoken, /found below/);
});

function harness({ events = [meeting('m1', 10)], minutes = 10, search = async () => [], stateFile = tmp('meeting-prep.json'), now = () => NOW } = {}) {
  const sent = [];
  const searches = [];
  const errors = [];
  const prep = createMeetingPrep({
    meetings: () => events, me: () => ({ mail: 'jeff@example.com' }), recentMail: () => [],
    search: async (q) => { searches.push(q); return search(q); },
    onPrep: (card) => sent.push(card), minutes: () => minutes, now, stateFile, onError: (err) => errors.push(err.message),
  });
  return { prep, sent, searches, errors, stateFile };
}

test('each meeting gets one card, also after a restart; a moved meeting gets another', async () => {
  const first = harness();
  assert.equal((await first.prep.check()).length, 1);
  assert.equal((await first.prep.check()).length, 0, 'not twice');
  assert.deepEqual(first.searches, ['Meeting m1']);
  const restarted = harness({ stateFile: first.stateFile });
  assert.equal((await restarted.prep.check()).length, 0, 'a restart does not repeat it');
  const moved = harness({ stateFile: first.stateFile, events: [{ ...meeting('m1', 10), start: { dateTime: graphTime(NOW + 11 * MIN) } }] });
  assert.equal((await moved.prep.check()).length, 1, 'a new start time is a new card');
  assert.equal(JSON.parse(fs.readFileSync(first.stateFile, 'utf8')).sent[`m1|${NOW + 10 * MIN}`], NOW);
});

test('0 minutes turns it off; nothing is searched or sent', async () => {
  const off = harness({ minutes: 0 });
  assert.deepEqual(await off.prep.check(), []);
  assert.deepEqual(off.searches, []);
  assert.equal(fs.existsSync(off.stateFile), false);
});

test('old sent entries are pruned after 2 days, at most 3 cards per check, one check at a time', async () => {
  const stateFile = tmp('meeting-prep.json');
  const old = 'old|1';
  const recent = 'recent|2';
  fs.writeFileSync(stateFile, JSON.stringify({ sent: { [old]: NOW - 3 * 24 * 3600_000, [recent]: NOW - 3600_000 } }));
  const events = Array.from({ length: 5 }, (_, i) => meeting(`e${i}`, 10));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = harness({ events, stateFile, search: () => gate.then(() => []) });
  const first = h.prep.check();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(await h.prep.check(), [], 'a second check while one runs does nothing');
  release();
  assert.equal((await first).length, 3);
  const kept = Object.keys(JSON.parse(fs.readFileSync(stateFile, 'utf8')).sent);
  assert.ok(!kept.includes(old) && kept.includes(recent));
  assert.equal((await h.prep.check()).length, 2, 'the other two come on the next check');
  const pruneOnly = tmp('prune.json');
  fs.writeFileSync(pruneOnly, JSON.stringify({ sent: { [old]: NOW - 3 * 24 * 3600_000 } }));
  await harness({ events: [], stateFile: pruneOnly }).prep.check();
  assert.deepEqual(JSON.parse(fs.readFileSync(pruneOnly, 'utf8')).sent, {});
});

test('errors are reported, not thrown, and the next check still works; a broken state file means nothing was sent', async () => {
  const stateFile = tmp('meeting-prep.json');
  fs.writeFileSync(stateFile, '{broken');
  let fail = true;
  const h = harness({ stateFile });
  const prep = createMeetingPrep({
    meetings: () => { if (fail) throw new Error('calendar exploded'); return [meeting('m1', 10)]; }, me: () => null, recentMail: () => [],
    search: async () => [], onPrep: (card) => h.sent.push(card), minutes: () => 10, now: () => NOW, stateFile, onError: (err) => h.errors.push(err.message),
  });
  assert.deepEqual(await prep.check(), []);
  assert.deepEqual(h.errors, ['calendar exploded']);
  fail = false;
  assert.equal((await prep.check()).length, 1);
});

test('the clock is checked once a minute, started once, stopped on quit', () => {
  const timers = [];
  const cleared = [];
  const prep = createMeetingPrep({
    meetings: () => [], me: () => null, recentMail: () => [], search: async () => [], onPrep: () => {}, minutes: () => 10,
    stateFile: tmp('s.json'), setTimer: (fn, ms) => { timers.push(ms); return timers.length; }, clearTimer: (id) => cleared.push(id),
  });
  prep.start();
  prep.start();
  assert.deepEqual(timers, [60_000, 60_000]);
  assert.deepEqual(cleared, [1], 'a second start replaces the first');
  prep.stop();
  prep.stop();
  assert.deepEqual(cleared, [1, 2]);
});

test('the Outlook watcher keeps today\'s events with attendees and the join link, without another Graph call', async () => {
  const urls = [];
  const events = [{ id: 'a', subject: 'Sync', start: { dateTime: graphTime(NOW) }, attendees: [person('Dana', 'dana@example.com')], onlineMeeting: { joinUrl: 'https://teams.microsoft.com/l/meetup-join/x' } }];
  const watch = createOutlookWatch({
    outlook: { isConnected: () => true, graph: async (url) => { urls.push(url); return { value: events }; } },
    tasks: { syncExternal: () => false }, onAlert: () => {}, stateFile: tmp('state.json'), setTimer: () => 0, clearTimer: () => {},
  });
  assert.deepEqual(watch.meetings(), []);
  assert.equal(watch.me(), null);
  await watch.pollCalendar();
  assert.deepEqual(watch.meetings(), events);
  for (const field of ['attendees', 'organizer', 'onlineMeeting', 'webLink', 'responseStatus', 'location', 'isCancelled', 'isAllDay']) {
    assert.match(urls[0], new RegExp(`[=,]${field}(,|&)`), `${field} is selected`);
  }
  assert.equal(urls.length, 1);
});

test('the Teams join hosts are allowed to open from the window, and nothing wider', () => {
  const source = fs.readFileSync(new URL('../src/main/main.js', import.meta.url), 'utf8');
  for (const prefix of JOIN_PREFIXES) assert.ok(source.includes(`'${prefix}'`), `${prefix} is on the allowlist`);
  assert.deepEqual(JOIN_PREFIXES, ['https://teams.microsoft.com/l/meetup-join/', 'https://teams.live.com/meet/']);
});
