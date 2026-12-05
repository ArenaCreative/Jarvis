// The Monday Pulse runs once per weekday, not on every restart, and can be asked for again.

import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

import { localDay, isWeekday, shouldRun } from '../src/main/monday-pulse.js';

const require = createRequire(import.meta.url);
const { TOOL_SPECS } = require('../src/main/tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');

const wednesday = new Date(2026, 10, 25, 8, 30);
const saturday = new Date(2026, 10, 28, 8, 30);

test('localDay is the local calendar day', () => {
  assert.equal(localDay(wednesday), '2026-11-25');
  assert.equal(localDay(new Date(2027, 0, 4, 23, 59)), '2027-01-04');
});

test('only Monday to Friday is a weekday', () => {
  assert.equal(isWeekday(wednesday), true);
  assert.equal(isWeekday(saturday), false);
  assert.equal(isWeekday(new Date(2026, 10, 30, 9, 0)), true); // Monday
});

test('the pulse runs once per weekday', () => {
  assert.equal(shouldRun(null, wednesday), true);
  assert.equal(shouldRun({ lastRun: '2026-11-24' }, wednesday), true);
  assert.equal(shouldRun({ lastRun: '2026-11-25' }, wednesday), false);
  assert.equal(shouldRun(null, saturday), false);
});

test('monday_pulse is a registered tool that takes no arguments', () => {
  const spec = TOOL_SPECS.find((t) => t.function.name === 'monday_pulse');
  assert.ok(spec, 'monday_pulse is missing from TOOL_SPECS');
  assert.deepEqual(spec.function.parameters.properties, {});
  assert.match(spec.function.description, /Creative Requests/);
  assert.match(spec.function.description, /read-only/);
});

test('the pulse summary counts as private data for egress', () => {
  assert.equal(PRIVATE_TOOLS.has('monday_pulse'), true);
});
