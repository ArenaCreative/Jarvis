'use strict';

// Keeps Outlook in sync in the background (no command needed), by polling Microsoft Graph:
//  - mail: the inbox's delta query every 90 s returns only what changed since the last check;
//  - alerts: a new message that is High importance, @mentions the user, or has their name
//    anywhere in the subject or body (from someone else);
//  - meetings: today's calendar every 10 min is mirrored into the task list (tasks.syncExternal).
// Push (Graph webhooks) would need a public HTTPS endpoint into this PC, so it is not used.
// State (delta link + recent message summaries) lives in jarvis-desktop/.jarvis/outlook-state.json.

const fs = require('node:fs');
const path = require('node:path');

const { statePath } = require('./paths');
const STATE_PATH = statePath('outlook-state.json');
const MAIL_EVERY_MS = 90_000;
const CALENDAR_EVERY_MS = 10 * 60_000;
const FIRST_SYNC_HOURS = 24; // the first sync only looks back this far, and does not alert
const KEEP_RECENT = 60;
const KEEP_HOURS = 48;
const MAX_BODY = 20_000;
const MIN_NAME_LENGTH = 3;
// No mentionsPreview: it exists only in Graph beta, and v1.0 rejects the whole query for it.
// An @mention puts the user's name in the body, which the name check below catches anyway.
const MAIL_SELECT = 'subject,from,receivedDateTime,importance,bodyPreview,body,isRead,webLink';
// Calendar.Read covers all of these; attendees, onlineMeeting (the Teams join link) and webLink are for meeting prep.
const CALENDAR_SELECT = 'id,subject,start,end,isAllDay,isCancelled,showAs,location,attendees,organizer,onlineMeeting,webLink,responseStatus';

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The user's names to look for: full display name and first name (whole words). */
function namesOf(me) {
  const names = [me?.displayName, me?.givenName]
    .map((n) => String(n || '').trim())
    .filter((n) => n.length >= MIN_NAME_LENGTH);
  return [...new Set(names)];
}

/** Why a new message deserves an alert ([] = no alert). Pure; tested. */
function alertReasons(message, me) {
  const from = String(message.from?.emailAddress?.address || '').toLowerCase();
  if (me?.mail && from === String(me.mail).toLowerCase()) return []; // your own mail
  const reasons = [];
  if (String(message.importance).toLowerCase() === 'high') reasons.push('High importance');
  if (message.mentionsPreview?.isMentioned) reasons.push('@mentions you');
  const text = `${message.subject || ''}\n${String(message.body?.content || message.bodyPreview || '').slice(0, MAX_BODY)}`;
  const name = namesOf(me).find((n) => new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(n)}(?=$|[^\\p{L}\\p{N}])`, 'iu').test(text));
  if (name && !reasons.includes('@mentions you')) reasons.push(`mentions "${name}"`);
  return reasons;
}

/** What Jarvis keeps about a message (no full body). */
function summarize(message) {
  return {
    id: message.id,
    from: message.from?.emailAddress?.name || message.from?.emailAddress?.address || 'Unknown sender',
    fromAddress: message.from?.emailAddress?.address || '',
    subject: String(message.subject || '(no subject)').slice(0, 200),
    preview: String(message.bodyPreview || '').replace(/\s+/g, ' ').slice(0, 280),
    received: Date.parse(message.receivedDateTime) || Date.now(),
    importance: message.importance || 'normal',
    isRead: Boolean(message.isRead),
    webLink: typeof message.webLink === 'string' && message.webLink.startsWith('https://outlook.') ? message.webLink : '',
  };
}

/** "HH:MM" local time of a Graph UTC dateTime ("2026-11-23T14:00:00.0000000"). */
function localTime(utcDateTime) {
  const d = new Date(`${String(utcDateTime).replace(/(\.\d{3})\d*$/, '$1')}Z`);
  return Number.isNaN(d.getTime()) ? null : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Graph UTC dateTime → epoch ms (null if unreadable). */
function startMs(utcDateTime) {
  const ms = new Date(`${String(utcDateTime).replace(/(\.\d{3})\d*$/, '$1')}Z`).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/** Today's meetings as task-list items. Pure; tested. */
function meetingItems(events) {
  return (events || [])
    .filter((e) => e && !e.isCancelled && String(e.showAs || '').toLowerCase() !== 'free')
    .map((e) => ({ sourceId: e.id, title: String(e.subject || 'Meeting').slice(0, 80), time: e.isAllDay ? null : localTime(e.start?.dateTime), startAt: e.isAllDay ? null : startMs(e.start?.dateTime) }));
}

/**
 * @param {{ outlook: { graph: Function, isConnected(): boolean }, tasks: { syncExternal: Function },
 *   onAlert(alerts: object[]): void, onStatus?(status: object): void, now?: () => number, stateFile?: string,
 *   setTimer?: typeof setInterval, clearTimer?: typeof clearInterval }} deps
 */
function createOutlookWatch({ outlook, tasks, onAlert, onStatus = () => {}, now = Date.now, stateFile = STATE_PATH, setTimer = setInterval, clearTimer = clearInterval }) {
  let timers = [];
  let busy = false;
  let lastError = '';
  let todaysEvents = []; // the last calendar poll, as Graph returned it

  function readState() {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch {
      return { deltaLink: null, recent: [], me: null };
    }
  }

  function writeState(state) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, stateFile);
  }

  async function me(state) {
    if (state.me?.mail) return state.me;
    const u = await outlook.graph('/me?$select=displayName,givenName,mail,userPrincipalName');
    return { displayName: u.displayName || '', givenName: u.givenName || '', mail: u.mail || u.userPrincipalName || '' };
  }

  /** One mail check. Returns the alerts it raised. */
  async function pollMail() {
    const state = readState();
    const who = await me(state);
    const first = !state.deltaLink;
    const headers = { Prefer: 'odata.maxpagesize=50, outlook.body-content-type="text"' };
    let url = state.deltaLink
      || `/me/mailFolders/inbox/messages/delta?$select=${MAIL_SELECT}&$filter=receivedDateTime+ge+${iso(now() - FIRST_SYNC_HOURS * 3600_000)}`;
    const seen = new Set(state.recent.map((m) => m.id));
    const fresh = [];
    let deltaLink = null;
    for (let page = 0; page < 40 && url; page += 1) {
      const body = await outlook.graph(url, { headers });
      for (const m of body.value || []) {
        if (m['@removed'] || !m.id || seen.has(m.id)) continue;
        seen.add(m.id);
        fresh.push(m);
      }
      url = body['@odata.nextLink'] || null;
      deltaLink = body['@odata.deltaLink'] || deltaLink;
    }
    const alerts = first ? [] : fresh
      .map((m) => ({ message: summarize(m), reasons: alertReasons(m, who) }))
      .filter((a) => a.reasons.length);
    const cutoff = now() - KEEP_HOURS * 3600_000;
    const recent = [...fresh.map(summarize), ...state.recent]
      .filter((m) => m.received >= cutoff)
      .sort((a, b) => b.received - a.received)
      .slice(0, KEEP_RECENT)
      .map((m) => ({ ...m, alerted: m.alerted || alerts.some((a) => a.message.id === m.id) }));
    writeState({ deltaLink: deltaLink || state.deltaLink, recent, me: who, lastSync: now() });
    if (alerts.length) onAlert(alerts);
    return alerts;
  }

  async function pollCalendar() {
    const start = new Date(now());
    start.setHours(0, 0, 0, 0);
    const end = new Date(start);
    end.setDate(end.getDate() + 1);
    const body = await outlook.graph(
      `/me/calendarView?startDateTime=${iso(start.getTime())}&endDateTime=${iso(end.getTime())}`
      + `&$select=${CALENDAR_SELECT}&$orderby=start/dateTime&$top=50`,
      { headers: { Prefer: 'outlook.timezone="UTC"' } },
    );
    todaysEvents = body.value || []; // kept for meeting-prep.js, which only reads them from memory
    return tasks.syncExternal('outlook', meetingItems(body.value));
  }

  async function guarded(fn) {
    if (busy || !outlook.isConnected()) return;
    busy = true;
    try {
      await fn();
      if (lastError) onStatus({ ok: true });
      lastError = '';
    } catch (err) {
      if (err.code === 'RESYNC') writeState({ ...readState(), deltaLink: null });
      if (err.message !== lastError) onStatus({ ok: false, error: err.message, code: err.code });
      lastError = err.message;
    } finally {
      busy = false;
    }
  }

  return {
    pollMail: () => guarded(pollMail),
    pollCalendar: () => guarded(pollCalendar),
    /** Starts background syncing (call again after signing in). */
    start() {
      this.stop();
      // Separately, so a mail failure never keeps meetings from syncing (or the other way round).
      guarded(pollMail).finally(() => guarded(pollCalendar));
      timers = [setTimer(() => guarded(pollMail), MAIL_EVERY_MS), setTimer(() => guarded(pollCalendar), CALENDAR_EVERY_MS)];
    },
    stop() {
      timers.forEach((t) => clearTimer(t));
      timers = [];
    },
    /** Pre-pulled messages, newest first (for the summary tool). */
    recent: (hours = 24) => readState().recent.filter((m) => m.received >= now() - hours * 3600_000),
    lastSync: () => readState().lastSync || null,
    /** Today's events from the last calendar poll (no Graph call). */
    meetings: () => todaysEvents,
    /** The signed-in user ({ displayName, givenName, mail }) once a mail poll has run, else null. */
    me: () => readState().me || null,
  };
}

module.exports = { createOutlookWatch, alertReasons, meetingItems, localTime, namesOf, MAIL_EVERY_MS };
