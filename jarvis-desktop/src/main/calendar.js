'use strict';

// Google Calendar through the jarvis-inbox CLI, which owns the Google sign-in
// (separate calendar.events token) and validates every event.

const { runCli, parseJson } = require('./inbox');

const QUICK_MS = 30_000;
const AUTH_MS = 5 * 60_000;

/** @returns {Promise<{ googleConfigured: boolean, connected: boolean }>} */
async function status() {
  return parseJson(await runCli(['calendar', 'status', '--json'], { timeoutMs: QUICK_MS }), 'calendar status');
}

/** Opens Google sign-in for Calendar in the browser and waits for it. */
async function connect() {
  await runCli(['calendar-auth'], { timeoutMs: AUTH_MS });
}

/** @returns {Promise<{ timeZone: string, events: object[] }>} */
async function list({ from, days }) {
  const args = ['calendar', 'list', '--json', `--days=${days}`];
  if (from) args.push(`--from=${from}`);
  return parseJson(await runCli(args, { timeoutMs: QUICK_MS }), 'calendar list');
}

/** Validates an appointment without creating it. @returns {Promise<{ event: object, when: string }>} */
async function preview(input) {
  return parseJson(await runCli(['calendar', 'preview', `--op=${JSON.stringify(input)}`], { timeoutMs: QUICK_MS }), 'calendar preview');
}

/** Creates the appointment. @returns {Promise<{ event: { id: string, link: string|null }, when: string }>} */
async function add(input) {
  return parseJson(await runCli(['calendar', 'add', `--op=${JSON.stringify(input)}`], { timeoutMs: QUICK_MS }), 'calendar add');
}

async function remove(eventId) {
  await runCli(['calendar', 'delete', `--id=${eventId}`], { timeoutMs: QUICK_MS });
}

module.exports = { status, connect, list, preview, add, remove };
