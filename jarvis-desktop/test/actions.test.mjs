import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { createActionRegistry } = createRequire(import.meta.url)('../src/main/actions.js');

function registry() {
  const sent = [];
  return { sent, actions: createActionRegistry((channel, payload) => sent.push({ channel, payload })) };
}

test('a proposal only shows a card; nothing runs until it is confirmed', async () => {
  const { sent, actions } = registry();
  let ran = 0;
  const id = actions.propose({ heading: 'Create?', title: 'Task', details: ['Board: X', null], execute: async () => { ran += 1; return { doneTitle: 'Created' }; } });
  assert.equal(ran, 0);
  assert.deepEqual(sent, [{ channel: 'jarvis:confirm', payload: { id, heading: 'Create?', title: 'Task', details: ['Board: X'], confirmLabel: 'Approve', ttlMs: 120_000 } }]);
  assert.deepEqual(await actions.confirm(id), { doneTitle: 'Created', canUndo: false });
  assert.equal(ran, 1);
});

test('an expired proposal can never run', async () => {
  let clock = 1_000;
  const actions = createActionRegistry(() => {}, { now: () => clock, ttlMs: 60_000 });
  let ran = 0;
  const id = actions.propose({ heading: 'h', title: 't', details: [], execute: async () => { ran += 1; return { doneTitle: 'x' }; } });
  clock += 60_001;
  await assert.rejects(actions.confirm(id), /expired/);
  await assert.rejects(actions.confirm(id), /no longer pending/);
  assert.equal(ran, 0);
});

test('a cancelled or already-confirmed proposal can never run', async () => {
  const { actions } = registry();
  let ran = 0;
  const execute = async () => { ran += 1; return { doneTitle: 'x' }; };
  const cancelled = actions.propose({ heading: 'h', title: 't', details: [], execute });
  actions.cancel(cancelled);
  await assert.rejects(actions.confirm(cancelled), /no longer pending/);
  const once = actions.propose({ heading: 'h', title: 't', details: [], execute });
  await actions.confirm(once);
  await assert.rejects(actions.confirm(once), /no longer pending/);
  assert.equal(ran, 1);
});

test('isPending is true only while a proposal can still be confirmed', async () => {
  let clock = 1_000;
  const actions = createActionRegistry(() => {}, { now: () => clock, ttlMs: 60_000 });
  const make = () => actions.propose({ heading: 'h', title: 't', details: [], execute: async () => ({ doneTitle: 'x' }) });
  const waiting = make();
  const confirmed = make();
  const cancelled = make();
  const expiring = make();
  assert.equal(actions.isPending(waiting), true);
  await actions.confirm(confirmed);
  actions.cancel(cancelled);
  assert.equal(actions.isPending(confirmed), false);
  assert.equal(actions.isPending(cancelled), false);
  assert.equal(actions.isPending('nope'), false);
  clock += 60_001;
  assert.equal(actions.isPending(expiring), false);
});

test('undo runs once and reports what was undone', async () => {
  const { actions } = registry();
  let undone = 0;
  const id = actions.propose({
    heading: 'h', title: 't', details: [],
    execute: async () => ({ doneTitle: 'Added', undo: async () => { undone += 1; }, undoneTitle: 'Removed' }),
  });
  assert.equal((await actions.confirm(id)).canUndo, true);
  assert.deepEqual(await actions.undo(id), { undoneTitle: 'Removed' });
  await assert.rejects(actions.undo(id), /Nothing to undo/);
  assert.equal(undone, 1);
});
