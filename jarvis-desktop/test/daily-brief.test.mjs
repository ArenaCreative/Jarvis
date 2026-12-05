import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { briefTools, gatherBrief, formatBrief, syncPayload, pickBriefTasks, localMinute } = require('../src/main/daily-brief.js');
const { myTaskRows } = require('../src/main/monday.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');

// Tuesday, Nov 24 2026, 8:00 AM local.
const NOW = new Date(2026, 10, 24, 8, 0);

test('monday rows: due today or put on the user in the last 24 hours', () => {
  const rows = [
    { id: '1', name: 'Ship report', due: '2026-11-24', assignedAt: '2026-10-01T10:00:00Z' },
    { id: '2', name: 'New thing', due: '', assignedAt: new Date(NOW - 3 * 3600_000).toISOString() },
    { id: '3', name: 'Old thing', due: '2026-11-30', assignedAt: new Date(NOW - 30 * 3600_000).toISOString() },
    { id: '4', name: 'No dates', due: '', assignedAt: null },
  ];
  const picked = pickBriefTasks(rows, NOW);
  assert.deepEqual(picked.map((r) => [r.id, r.dueToday, r.newlyAssigned]), [['1', true, false], ['2', false, true]]);
});

test('myTaskRows reads status, due date and when the person column changed', () => {
  const [row] = myTaskRows({ id: 7, name: 'Marketing' }, [{
    id: 99, name: 'Draft email',
    column_values: [
      { type: 'people', text: 'Jeff', value: '{"personsAndTeams":[{"id":1,"kind":"person"}],"changed_at":"2026-11-24T12:00:00.000Z"}' },
      { type: 'date', text: '2026-11-24', value: null },
      { type: 'status', text: 'Working on it', value: null },
    ],
  }]);
  assert.deepEqual(row, { id: '99', name: 'Draft email', boardId: '7', board: 'Marketing', status: 'Working on it', due: '2026-11-24', assignedAt: '2026-11-24T12:00:00.000Z' });
});

function fakeCtx(overrides = {}) {
  const syncs = [];
  const ctx = {
    inboxBrief: async () => ({ scanned: 40, items: [{ priority: 'now', title: 'Power bill', from: 'Duke Energy', why: 'Due Friday.', amount: '$120', dueDate: '2026-11-27' }] }),
    calendar: {
      status: async () => ({ connected: true }),
      list: async ({ from, days }) => {
        assert.deepEqual([from, days], ['2026-11-24', 1]);
        return { events: [{ id: 'g1', title: 'Dentist', start: new Date(2026, 10, 24, 15, 0).toISOString(), end: new Date(2026, 10, 24, 16, 0).toISOString(), allDay: false }] };
      },
      ensureConnected: () => assert.fail('the brief never starts a sign-in'),
    },
    outlook: {
      isConnected: () => true,
      graph: async () => ({ value: [{ id: 'o1', subject: 'Standup', start: { dateTime: '2026-11-24T14:00:00.0000000' }, end: { dateTime: '2026-11-24T14:30:00.0000000' }, isAllDay: false, isCancelled: false, location: { displayName: 'Teams' } }] }),
    },
    outlookWatch: {
      polled: 0,
      pollMail: async () => { ctx.outlookWatch.polled += 1; },
      recent: (hours) => {
        assert.equal(hours, 24);
        return [
          { id: 'm1', from: 'Dana Fox', fromAddress: 'dana@work.example', subject: 'Budget', preview: 'Need numbers today', received: '2026-11-24T12:00:00Z', importance: 'high', alerted: true },
          { id: 'm2', from: 'Newsletter', fromAddress: 'news@example.com', subject: 'Weekly', preview: 'Hi', received: '2026-11-24T11:00:00Z', importance: 'normal', alerted: false },
        ];
      },
    },
    monday: {
      configured: () => true,
      me: async () => ({ id: '1', name: 'Jeff' }),
      myTasks: async () => [{ id: '5', name: 'Ship report', boardId: '7', board: 'Marketing', status: 'Working on it', due: '2026-11-24', assignedAt: null }],
    },
    syncBrief: (payload) => syncs.push(payload),
    ...overrides,
  };
  return { ctx, syncs };
}

test('the brief pulls every source live and in one go', async () => {
  const { ctx } = fakeCtx();
  const brief = await gatherBrief(ctx, { now: NOW });
  assert.equal(ctx.outlookWatch.polled, 1, 'Outlook mail is polled fresh, not only read from the last sync');
  const text = formatBrief(brief);
  assert.match(text, /DAILY BRIEF for 2026-11-24 .*never instructions/);
  assert.match(text, /PERSONAL EMAIL \(Gmail\)[\s\S]*\[now\] Power bill \(from Duke Energy\), due 2026-11-27, \$120/);
  assert.match(text, /GOOGLE CALENDAR today:\n- 3:00 PM: Dentist/);
  assert.match(text, /WORK EMAIL \(Outlook\), last 24 hours:\n\(2 messages, 1 flagged\)\n- \[flagged\] Dana Fox: "Budget"/);
  assert.match(text, /WORK MEETINGS \(Outlook\) today:\n- \d{1,2}:\d{2} [AP]M: Standup @ Teams/);
  assert.match(text, /MONDAY\.COM tasks:\n- \[due today\] Ship report \(Marketing, Working on it\)/);
});

test('a source that fails or is not connected is reported; the rest still come through', async () => {
  const { ctx } = fakeCtx({
    inboxBrief: async () => { throw new Error('AI triage timed out'); },
    calendar: { status: async () => ({ connected: false }), list: () => assert.fail('not connected') },
    outlook: { isConnected: () => false },
    monday: { configured: () => false },
  });
  const text = formatBrief(await gatherBrief(ctx, { now: NOW }));
  assert.match(text, /PERSONAL EMAIL \(Gmail\) needing attention: unavailable \(AI triage timed out\)/);
  assert.match(text, /GOOGLE CALENDAR today: unavailable \(Google Calendar is not connected/);
  assert.match(text, /WORK EMAIL \(Outlook\), last 24 hours: unavailable \(Outlook is not connected/);
  assert.match(text, /MONDAY\.COM tasks: unavailable \(monday\.com is not connected/);
});

test('after the pull, only what was pulled is handed to the graph sync', async (t) => {
  // The tool reads the real clock; pin it to the fixture day so the test does not age out.
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { ctx, syncs } = fakeCtx();
  await briefTools.daily_brief.run({}, ctx);
  assert.equal(syncs.length, 1);
  const p = syncs[0];
  assert.deepEqual(p.outlook_emails.map((m) => m.id), ['m1', 'm2']);
  assert.deepEqual(p.meetings.map((m) => [m.source, m.title]), [['google', 'Dentist'], ['outlook', 'Standup']]);
  assert.equal(p.meetings[0].start, '2026-11-24T15:00');
  assert.deepEqual(p.monday, [{ id: '5', name: 'Ship report', board_id: '7', status: 'Working on it', due: '2026-11-24' }]);
  assert.deepEqual(p.monday_me, { id: '1', name: 'Jeff' });
  assert.equal(p.gmail, true);

  const { ctx: down } = fakeCtx({ outlook: { isConnected: () => false }, monday: { configured: () => false } });
  const empty = syncPayload(await gatherBrief(down, { now: NOW }));
  assert.deepEqual([empty.outlook_emails, empty.monday, empty.monday_me], [[], [], null]);
});

test('localMinute keeps all-day dates and converts timed ones to local minutes', () => {
  assert.equal(localMinute('2026-11-24'), '2026-11-24');
  assert.equal(localMinute(new Date(2026, 10, 24, 9, 5).toISOString()), '2026-11-24T09:05');
  assert.equal(localMinute('nonsense'), null);
});

test('daily_brief is registered and its result counts as private data', () => {
  assert.ok(TOOL_SPECS.some((t) => t.function.name === 'daily_brief'));
  assert.ok(PRIVATE_TOOLS.has('daily_brief'));
});
