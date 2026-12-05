'use strict';

// Google Tasks (shopping lists) through the jarvis-inbox CLI, which owns the Google sign-in
// (separate tasks-token.json, Tasks scope only) and validates every list. Same pattern as calendar.js.

const { runCli, parseJson } = require('./inbox');

const QUICK_MS = 30_000;
const CREATE_MS = 90_000; // one request per item
const AUTH_MS = 5 * 60_000;

/** @returns {Promise<{ googleConfigured: boolean, connected: boolean }>} */
async function status() {
  return parseJson(await runCli(['gtasks', 'status', '--json'], { timeoutMs: QUICK_MS }), 'gtasks status');
}

/** Opens Google sign-in for Tasks in the browser and waits for it. */
async function connect() {
  await runCli(['gtasks-auth'], { timeoutMs: AUTH_MS });
}

/** Validates and tidies a list without touching Google. @returns {Promise<{ list: { title, items, recipe } }>} */
async function preview(input) {
  return parseJson(await runCli(['gtasks', 'preview', `--op=${JSON.stringify(input)}`], { timeoutMs: QUICK_MS }), 'gtasks preview');
}

/** Creates the Tasks list with one checkbox per item. @returns {Promise<{ listId: string, title: string, count: number }>} */
async function create(input) {
  return parseJson(await runCli(['gtasks', 'create', `--op=${JSON.stringify(input)}`], { timeoutMs: CREATE_MS }), 'gtasks create');
}

async function removeList(listId) {
  await runCli(['gtasks', 'delete-list', `--id=${listId}`], { timeoutMs: QUICK_MS });
}

module.exports = { status, connect, preview, create, removeList };
