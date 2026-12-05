'use strict';

// Clockify time tracking for Jarvis (REST API v1). Auth is the user's PERSONAL API key
// (CLOCKIFY_API_KEY in jarvis-desktop/.env; it acts only as that user), never logged or shown.
// Optional: CLOCKIFY_WORKSPACE_ID (else the user's active workspace) and CLOCKIFY_REGION
// (euc1 | use2 | euw2 | apse2, for workspaces hosted in a region).
// The Free plan allows only 30 API requests per hour per workspace, so nothing here polls:
// every call is a user action, the user is cached, and a local budget stops before the limit.

const fs = require('node:fs');
const path = require('node:path');
const util = require('node:util');

const { ENV_PATH } = require('./paths');
const REGIONS = new Set(['euc1', 'use2', 'euw2', 'apse2']);
const REQUEST_TIMEOUT_MS = 20_000;
const HOURLY_BUDGET = 25; // under the Free plan's 30/hour, with room for the Clockify app itself
const HOUR_MS = 3600_000;
const ID = /^[0-9a-f]{24}$/i; // Clockify ids are 24-hex Mongo ids

function readEnv(file = ENV_PATH) {
  try {
    return util.parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function settings(env = { ...readEnv(), ...process.env }) {
  const region = String(env.CLOCKIFY_REGION || '').trim().toLowerCase();
  const workspace = String(env.CLOCKIFY_WORKSPACE_ID || '').trim();
  return {
    apiKey: String(env.CLOCKIFY_API_KEY || '').trim(),
    workspaceId: ID.test(workspace) ? workspace : '',
    base: REGIONS.has(region) ? `https://${region}.clockify.me/api/v1` : 'https://api.clockify.me/api/v1',
  };
}

/** "PT1H30M5S" → milliseconds. */
function parseDuration(iso) {
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(String(iso || ''));
  if (!m) return 0;
  return ((Number(m[1] || 0) * 60 + Number(m[2] || 0)) * 60 + Number(m[3] || 0)) * 1000;
}

/** How long an entry ran, up to `now` for a running one. */
function entryMs(entry, now = Date.now()) {
  const start = Date.parse(entry?.timeInterval?.start);
  const end = entry?.timeInterval?.end ? Date.parse(entry.timeInterval.end) : now;
  if (Number.isFinite(start) && Number.isFinite(end)) return Math.max(0, end - start);
  return parseDuration(entry?.timeInterval?.duration);
}

class ClockifyError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {{ env?: object, fetchImpl?: typeof fetch, now?: () => number }} [deps]
 */
function createClockify({ env, fetchImpl = fetch, now = Date.now } = {}) {
  const conf = () => settings(env ?? { ...readEnv(), ...process.env });
  let me = null; // { userId, workspaceId, name, timeZone }
  let recent = []; // request times in the last hour

  async function request(method, apiPath, body) {
    const { apiKey, base } = conf();
    if (!apiKey) throw new ClockifyError('Clockify is not set up yet. Add CLOCKIFY_API_KEY to jarvis-desktop/.env.', 'SETUP');
    recent = recent.filter((t) => t > now() - HOUR_MS);
    if (recent.length >= HOURLY_BUDGET) {
      throw new ClockifyError('Jarvis has used up its Clockify requests for this hour (the Free plan allows 30). Try again in a bit.', 'BUDGET');
    }
    recent = [...recent, now()];
    const res = await fetchImpl(`${base}${apiPath}`, {
      method,
      headers: { 'X-Api-Key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) return data;
    if (res.status === 401 || res.status === 403) throw new ClockifyError('Clockify rejected the API key. Check CLOCKIFY_API_KEY.', 'AUTH');
    if (res.status === 429) throw new ClockifyError('Clockify says too many requests; try again in a while.', 'RATE');
    throw new ClockifyError(`Clockify: ${data?.message || `HTTP ${res.status}`}`, String(data?.code || res.status));
  }

  /** The user and workspace, fetched once per run. */
  async function user() {
    if (me) return me;
    const u = await request('GET', '/user');
    const workspaceId = conf().workspaceId || u.activeWorkspace || u.defaultWorkspace;
    if (!ID.test(String(u.id)) || !ID.test(String(workspaceId))) throw new ClockifyError('Clockify did not say which workspace to use. Set CLOCKIFY_WORKSPACE_ID.', 'SETUP');
    me = { userId: u.id, workspaceId, name: u.name || '', timeZone: u.settings?.timeZone || '' };
    return me;
  }

  const ws = (m) => `/workspaces/${m.workspaceId}`;

  /** The running timer, or null. */
  async function running() {
    const m = await user();
    const list = await request('GET', `${ws(m)}/user/${m.userId}/time-entries?in-progress=true`);
    return (Array.isArray(list) ? list : []).find((e) => !e.timeInterval?.end) || null;
  }

  /** A project id by name (exact → starts with → contains), or null. One request. */
  async function findProject(name) {
    const q = String(name || '').trim();
    if (!q) return null;
    const m = await user();
    const list = await request('GET', `${ws(m)}/projects?name=${encodeURIComponent(q)}&page-size=50&archived=false`);
    const projects = Array.isArray(list) ? list : [];
    const low = q.toLowerCase();
    const pick = projects.find((p) => p.name.toLowerCase() === low)
      || projects.find((p) => p.name.toLowerCase().startsWith(low))
      || projects.find((p) => p.name.toLowerCase().includes(low));
    return pick ? { id: pick.id, name: pick.name } : null;
  }

  /** Starts a timer now (Clockify stops one that is already running). Returns the new entry. */
  async function start({ description, projectId } = {}) {
    const m = await user();
    return request('POST', `${ws(m)}/time-entries`, {
      start: new Date(now()).toISOString(),
      description: String(description || '').slice(0, 300),
      ...(projectId && ID.test(projectId) ? { projectId } : {}),
    });
  }

  /** Stops the running timer now. Returns the stopped entry, or null when nothing was running. */
  async function stop() {
    const m = await user();
    try {
      return await request('PATCH', `${ws(m)}/user/${m.userId}/time-entries`, { end: new Date(now()).toISOString() });
    } catch (err) {
      if (err.code === '404' || /no.*(running|time entry)/i.test(err.message)) return null;
      throw err;
    }
  }

  async function remove(entryId) {
    if (!ID.test(String(entryId))) throw new ClockifyError('Invalid time entry id.', 'INPUT');
    const m = await user();
    await request('DELETE', `${ws(m)}/time-entries/${entryId}`);
  }

  /** The user's entries between two instants (one page of up to 200). */
  async function entries(from, to) {
    const m = await user();
    // hydrated=true: entries carry their project object (name), so no extra project lookups.
    const qs = `start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}&page-size=200&hydrated=true`;
    const list = await request('GET', `${ws(m)}/user/${m.userId}/time-entries?${qs}`);
    return Array.isArray(list) ? list : [];
  }

  return {
    isConfigured: () => Boolean(conf().apiKey),
    user,
    running,
    findProject,
    start,
    stop,
    remove,
    entries,
    /** Requests left in the local hourly budget (for messages). */
    budgetLeft: () => HOURLY_BUDGET - recent.filter((t) => t > now() - HOUR_MS).length,
  };
}

module.exports = { createClockify, settings, parseDuration, entryMs, ClockifyError, HOURLY_BUDGET };
