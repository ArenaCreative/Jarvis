import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { pickByName, buildColumnValues, summarizeItem } = createRequire(import.meta.url)('../src/main/monday.js');

const PEOPLE = [{ id: '1', name: 'Jeff Singleton' }, { id: '2', name: 'Sam Lee' }, { id: '3', name: 'Samantha Cruz' }];
const COLUMNS = [
  { id: 'name', title: 'Name', type: 'name' },
  { id: 'status', title: 'Status', type: 'status', settings_str: JSON.stringify({ labels: { 0: 'Working on it', 1: 'Done', 2: 'Stuck' } }) },
  { id: 'person', title: 'Owner', type: 'people' },
  { id: 'date4', title: 'Due', type: 'date' },
];

test('names match exactly first, then by prefix, then by substring', () => {
  assert.equal(pickByName(PEOPLE, 'sam lee', 'person').id, '2');
  assert.equal(pickByName(PEOPLE, 'jeff', 'person').id, '1');
  assert.equal(pickByName(PEOPLE, 'cruz', 'person').id, '3');
});

test('ambiguous or unknown names produce a question, not a guess', () => {
  assert.throws(() => pickByName(PEOPLE, 'sam', 'person'), /several persons: Sam Lee, Samantha Cruz/);
  assert.throws(() => pickByName(PEOPLE, 'pat', 'person'), /No person called "pat"/);
});

test('column values use the board\'s own status, people and date columns', () => {
  assert.deepEqual(buildColumnValues(COLUMNS, { status: 'done', assigneeIds: ['2'], dueDate: '2026-11-24' }), {
    status: { label: 'Done' },
    person: { personsAndTeams: [{ id: 2, kind: 'person' }] },
    date4: { date: '2026-11-24' },
  });
});

test('statuses must exist on the board and dates must be real', () => {
  assert.throws(() => buildColumnValues(COLUMNS, { status: 'Finished' }), /Working on it, Done, Stuck/);
  assert.throws(() => buildColumnValues(COLUMNS, { dueDate: 'Friday' }), /2026-11-24/);
  assert.throws(() => buildColumnValues([COLUMNS[0]], { assigneeIds: ['1'] }), /no people column/);
});

test('items flatten to name, group, status, people and due date', () => {
  const item = {
    id: 99,
    name: 'Send invoice',
    group: { id: 'topics', title: 'This week' },
    column_values: [
      { id: 'status', type: 'status', text: 'Stuck' },
      { id: 'person', type: 'people', text: 'Sam Lee' },
      { id: 'date4', type: 'date', text: '2026-11-24' },
    ],
  };
  assert.deepEqual(summarizeItem(item, COLUMNS), {
    id: '99', name: 'Send invoice', group: 'This week', status: 'Stuck', people: 'Sam Lee', due: '2026-11-24',
  });
});
