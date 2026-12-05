'use strict';

// monday.com for Jarvis: read boards and tasks, and (only after the user
// approves, see actions.js) create, update and assign tasks. Uses the
// GraphQL API with the user's personal API token from jarvis-desktop/.env
// (MONDAY_API_TOKEN). The token is never logged or returned.

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const API_URL = 'https://api.monday.com/v2';
const API_VERSION = '2024-10';
const { ENV_PATH } = require('./paths');
const REQUEST_TIMEOUT_MS = 20_000;
const USERS_CACHE_MS = 5 * 60_000;
const MAX_ITEMS = 200;

// ---------- pure helpers (unit-tested) ----------

const norm = (s) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/**
 * Finds one entry by name: exact, then starts-with, then contains.
 * Throws a readable error when nothing or several things match.
 */
function pickByName(list, query, what) {
  const q = norm(query);
  if (!q) throw new Error(`Which ${what}?`);
  const tiers = [
    list.filter((x) => norm(x.name) === q),
    list.filter((x) => norm(x.name).startsWith(q)),
    list.filter((x) => norm(x.name).includes(q)),
  ];
  for (const matches of tiers) {
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      throw new Error(`"${query}" matches several ${what}s: ${matches.slice(0, 6).map((m) => m.name).join(', ')}. Which one?`);
    }
  }
  const options = list.slice(0, 8).map((m) => m.name).join(', ');
  throw new Error(`No ${what} called "${query}".${options ? ` Options include: ${options}.` : ''}`);
}

const firstColumn = (columns, type) => columns.find((c) => c.type === type) || null;

/** Status labels a status column allows, from its settings. */
function statusLabels(column) {
  try {
    const labels = JSON.parse(column.settings_str || '{}').labels || {};
    return Object.values(labels).filter((l) => typeof l === 'string' && l.trim());
  } catch {
    return [];
  }
}

/**
 * Column values for a create/update, using the board's first status, people and date columns.
 * @param {object[]} columns board columns { id, title, type, settings_str }
 * @param {{ status?: string, assigneeIds?: number[], dueDate?: string }} change
 */
function buildColumnValues(columns, { status, assigneeIds, dueDate }) {
  const values = {};
  if (status !== undefined) {
    const col = firstColumn(columns, 'status');
    if (!col) throw new Error('This board has no status column.');
    const allowed = statusLabels(col);
    const label = allowed.find((l) => norm(l) === norm(status));
    if (allowed.length && !label) throw new Error(`"${status}" is not a status on this board. Choose one of: ${allowed.join(', ')}.`);
    values[col.id] = { label: label || status };
  }
  if (assigneeIds !== undefined) {
    const col = firstColumn(columns, 'people');
    if (!col) throw new Error('This board has no people column to assign someone in.');
    values[col.id] = { personsAndTeams: assigneeIds.map((id) => ({ id: Number(id), kind: 'person' })) };
  }
  if (dueDate !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate) || Number.isNaN(Date.parse(`${dueDate}T00:00:00Z`))) {
      throw new Error(`The due date must look like 2026-11-24, got "${dueDate}".`);
    }
    const col = firstColumn(columns, 'date');
    if (!col) throw new Error('This board has no date column for a due date.');
    values[col.id] = { date: dueDate };
  }
  return values;
}

/** Flattens an item into what Jarvis needs: name, group, status, people, due date. */
function summarizeItem(item, columns) {
  const byId = new Map((item.column_values || []).map((v) => [v.id, v]));
  const text = (type) => {
    const col = firstColumn(columns, type);
    return (col && byId.get(col.id)?.text) || '';
  };
  return {
    id: String(item.id),
    name: item.name,
    group: item.group?.title || '',
    status: text('status'),
    people: text('people'),
    due: text('date'),
  };
}

// ---------- API ----------

function readToken() {
  if (process.env.MONDAY_API_TOKEN) return process.env.MONDAY_API_TOKEN.trim();
  try {
    return (util.parseEnv(fs.readFileSync(ENV_PATH, 'utf8')).MONDAY_API_TOKEN || '').trim();
  } catch {
    return '';
  }
}

const configured = () => Boolean(readToken());

async function gql(query, variables = {}) {
  const token = readToken();
  if (!token) {
    throw new Error('monday.com is not connected yet. Put your API token in jarvis-desktop/.env as MONDAY_API_TOKEN=...');
  }
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: token, 'API-Version': API_VERSION },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('monday.com rejected the API token. Check MONDAY_API_TOKEN in jarvis-desktop/.env.');
  if (!res.ok || body.errors?.length || body.error_message) {
    const message = body.errors?.map((e) => e.message).join('; ') || body.error_message || `HTTP ${res.status}`;
    throw new Error(`monday.com: ${message}`);
  }
  return body.data;
}

let meCache = null;
async function me() {
  if (!meCache) {
    const data = await gql('query { me { id name account { slug } } }');
    meCache = { id: String(data.me.id), name: data.me.name, slug: data.me.account?.slug || '' };
  }
  return meCache;
}

let usersCache = { at: 0, users: [] };
async function users() {
  if (Date.now() - usersCache.at > USERS_CACHE_MS) {
    const data = await gql('query { users(limit: 500, kind: non_guests) { id name email enabled } }');
    usersCache = { at: Date.now(), users: data.users.filter((u) => u.enabled !== false).map((u) => ({ ...u, id: String(u.id) })) };
  }
  return usersCache.users;
}

/** "me" → the token owner; otherwise a team member by name. */
async function resolveUser(name) {
  if (['me', 'myself', 'i'].includes(norm(name))) return me();
  return pickByName(await users(), name, 'person');
}

async function listBoards() {
  const data = await gql('query { boards(limit: 50, state: active, order_by: used_at) { id name items_count board_kind workspace { name } } }');
  return data.boards.filter((b) => b.board_kind !== 'sub_items_board').map((b) => ({ ...b, id: String(b.id) }));
}

async function resolveBoard(ref) {
  const boards = await listBoards();
  if (/^\d+$/.test(String(ref).trim())) {
    const found = boards.find((b) => b.id === String(ref).trim());
    if (found) return found;
  }
  if (!ref && boards.length === 1) return boards[0];
  return pickByName(boards, ref, 'board');
}

/** A board with its columns, groups and (up to 200) items. */
async function getBoard(boardId) {
  const data = await gql(
    `query ($id: [ID!]) { boards(ids: $id) {
       id name
       columns { id title type settings_str }
       groups { id title }
       items_page(limit: ${MAX_ITEMS}) { items { id name group { id title } column_values { id type text value } } }
     } }`,
    { id: [String(boardId)] },
  );
  const board = data.boards?.[0];
  if (!board) throw new Error('That board could not be found.');
  return board;
}

// ---------- "my tasks" across all boards (daily brief) ----------
// monday.com filters each board's first people column to "assigned_to_me" server-side, so only
// the user's items come back. Boards are batched (aliases) and the batches run in parallel:
// measured ~6 s for ~100 boards. Subitem boards and docs are skipped. Read-only.

const MY_TASKS_BATCH = 15;
const MY_TASKS_PER_BOARD = 100;

/** A board's items as brief rows: due date and when the user was put on the people column. */
function myTaskRows(board, items) {
  return items.map((item) => {
    const cols = item.column_values || [];
    const people = cols.find((c) => c.type === 'people');
    let assignedAt = null;
    try {
      assignedAt = JSON.parse(people?.value || '{}').changed_at || null;
    } catch {
      // unreadable value: no assignment time
    }
    return {
      id: String(item.id),
      name: item.name,
      boardId: String(board.id),
      board: board.name,
      status: cols.find((c) => c.type === 'status')?.text || '',
      due: (cols.find((c) => c.type === 'date')?.text || '').slice(0, 10),
      assignedAt,
    };
  });
}

/** Items assigned to the token owner on every active board. */
async function myTasks() {
  const data = await gql('query { boards(limit: 500, state: active) { id name type columns(types: [people]) { id } } }');
  const boards = (data.boards || []).filter((b) => b.type === 'board' && b.columns?.length);
  const batches = [];
  for (let i = 0; i < boards.length; i += MY_TASKS_BATCH) batches.push(boards.slice(i, i + MY_TASKS_BATCH));
  const results = await Promise.all(batches.map((batch) => gql(`query { ${batch.map((b, i) => `b${i}: boards(ids: [${Number(b.id)}]) {
      items_page(limit: ${MY_TASKS_PER_BOARD}, query_params: { rules: [{ column_id: ${JSON.stringify(b.columns[0].id)}, compare_value: ["assigned_to_me"], operator: any_of }] }) {
        items { id name column_values(types: [people, date, status]) { type text value } }
      } }`).join('\n')} }`).then((d) => batch.flatMap((b, i) => myTaskRows(b, d[`b${i}`]?.[0]?.items_page?.items || [])))));
  return results.flat();
}

async function itemLink(boardId, itemId) {
  const { slug } = await me();
  return slug ? `https://${slug}.monday.com/boards/${boardId}/pulses/${itemId}` : null;
}

async function createItem({ boardId, groupId, name, columnValues }) {
  const data = await gql(
    `mutation ($board: ID!, $group: String, $name: String!, $values: JSON) {
       create_item(board_id: $board, group_id: $group, item_name: $name, column_values: $values, create_labels_if_missing: false) { id }
     }`,
    { board: String(boardId), group: groupId || null, name, values: JSON.stringify(columnValues) },
  );
  return String(data.create_item.id);
}

async function changeColumns({ boardId, itemId, columnValues }) {
  await gql(
    `mutation ($board: ID!, $item: ID!, $values: JSON!) {
       change_multiple_column_values(board_id: $board, item_id: $item, column_values: $values, create_labels_if_missing: false) { id }
     }`,
    { board: String(boardId), item: String(itemId), values: JSON.stringify(columnValues) },
  );
}

async function deleteItem(itemId) {
  await gql('mutation ($item: ID!) { delete_item(item_id: $item) { id } }', { item: String(itemId) });
}

module.exports = {
  // pure
  pickByName, buildColumnValues, summarizeItem, statusLabels,
  // api
  configured, me, users, resolveUser, listBoards, resolveBoard, getBoard, itemLink, createItem, changeColumns, deleteItem, myTasks, myTaskRows,
};
