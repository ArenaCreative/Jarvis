'use strict';

// Today's tasks, shown in the date panel and managed by voice (panel-tools.js).
// Local data only, in jarvis-desktop/.jarvis/tasks.json (gitignored). The panel shows at most
// five: the most recently completed task on top, then the tracked one (highlighted), then the
// open ones by time. Unfinished tasks from earlier days carry over to today.
// "Track" times a task: one task at a time, its tracked time adds up across sessions.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const { statePath } = require('./paths');
const TASKS_PATH = statePath('tasks.json');
const VISIBLE_TASKS = 50; // the panel scrolls, so this is only a sanity bound
const MAX_TASKS = 200;
const MAX_TITLE = 80;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Local calendar day, YYYY-MM-DD. */
function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** "14:00" → "2:00PM" */
function formatTime(hhmm) {
  if (!TIME.test(String(hhmm))) return '';
  const [h, m] = hhmm.split(':').map(Number);
  return `${h % 12 || 12}:${String(m).padStart(2, '0')}${h < 12 ? 'AM' : 'PM'}`;
}

/** What the panel shows (pure): last completed, tracked, then open tasks by time; capped at VISIBLE_TASKS (the panel scrolls). */
function visibleTasks(tasks, now = Date.now()) {
  const today = dayOf(now);
  const relevant = tasks.filter((t) => t.date === today || (!t.done && t.date < today));
  const lastDone = relevant.filter((t) => t.done).sort((a, b) => b.doneAt - a.doneAt)[0];
  const tracked = relevant.find((t) => t.tracking && !t.done);
  const open = relevant
    .filter((t) => !t.done && t !== tracked)
    .sort((a, b) => (a.time || '99:99').localeCompare(b.time || '99:99') || a.createdAt - b.createdAt);
  return [lastDone, tracked, ...open].filter(Boolean).slice(0, VISIBLE_TASKS)
    .map((t) => ({ ...t, label: t.time ? `${t.title} @ ${formatTime(t.time)}` : t.title, trackedMs: trackedTotal(t, now) }));
}

function trackedTotal(task, now) {
  return (task.trackedMs || 0) + (task.tracking && task.trackStart ? Math.max(0, now - task.trackStart) : 0);
}

/** A link a task may carry (monday.com board, meeting): https only, else dropped. */
function cleanLink(url) {
  try {
    const u = new URL(String(url ?? ''));
    return u.protocol === 'https:' && String(url).length <= 500 ? u.href : null;
  } catch {
    return null;
  }
}

function cleanTitle(title) {
  const text = String(title ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('A task needs a name.');
  return text.slice(0, MAX_TITLE);
}

/**
 * @param {string} [file]
 * @param {{ now?: () => number, onChange?: (tasks: object[]) => void,
 *   onTrack?: (event: { type: 'start' | 'stop', task: object }) => void }} [options]
 *   onTrack: tracking began or ended (e.g. to run a Clockify timer alongside); not for a no-op.
 */
function createTaskStore(file = TASKS_PATH, { now = Date.now, onChange = () => {}, onTrack = () => {} } = {}) {
  function read() {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data?.tasks) ? data.tasks.filter((t) => t && typeof t.id === 'string' && typeof t.title === 'string') : [];
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`tasks: could not read ${file}: ${err.message}`);
      return [];
    }
  }

  function write(tasks) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, tasks }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
    onChange(visibleTasks(tasks, now()));
  }

  /** Applies `change` to one task (and returns the updated copy); immutable updates. */
  function update(id, change) {
    const tasks = read();
    const task = tasks.find((t) => t.id === id);
    if (!task) throw new Error('That task no longer exists.');
    const next = tasks.map((t) => change(t, task));
    write(next);
    return next.find((t) => t.id === id);
  }

  const stopTracking = (t, at) => (t.tracking
    ? { ...t, tracking: false, trackStart: null, trackedMs: trackedTotal(t, at) }
    : t);

  return {
    visible: () => visibleTasks(read(), now()),
    all: () => read(),

    /** link/linkLabel: optional https link shown under the task (e.g. its monday.com board). */
    add({ title, time, link, linkLabel } = {}) {
      const tasks = read();
      if (tasks.length >= MAX_TASKS) throw new Error('The task list is full. Remove some old tasks first.');
      const at = now();
      const task = {
        id: randomUUID(), title: cleanTitle(title), time: TIME.test(String(time || '')) ? time : null,
        date: dayOf(at), done: false, doneAt: null, tracking: false, trackStart: null, trackedMs: 0, createdAt: at,
        ...(cleanLink(link) ? { link: cleanLink(link), linkLabel: String(linkLabel || '').slice(0, 80) } : {}),
      };
      write([...tasks, task]);
      return task;
    },

    complete(id) {
      const at = now();
      const wasTracking = read().find((t) => t.id === id)?.tracking;
      const done = update(id, (t, target) => (t === target ? { ...stopTracking(t, at), done: true, doneAt: at } : t));
      if (wasTracking) onTrack({ type: 'stop', task: done });
      return done;
    },

    reopen(id) {
      return update(id, (t, target) => (t === target ? { ...t, done: false, doneAt: null, date: dayOf(now()) } : t));
    },

    /** Starts timing this task (and stops any other); it moves up and is highlighted. */
    track(id) {
      const at = now();
      const already = read().find((t) => t.id === id)?.tracking;
      const tracked = update(id, (t, target) => {
        if (t === target) {
          if (t.done) throw new Error('That task is already done.');
          return t.tracking ? t : { ...t, tracking: true, trackStart: at };
        }
        return stopTracking(t, at);
      });
      if (!already) onTrack({ type: 'start', task: tracked }); // switching tasks: the new start replaces the old
      return tracked;
    },

    stop(id) {
      const at = now();
      const wasTracking = read().find((t) => t.id === id)?.tracking;
      const stopped = update(id, (t, target) => (t === target ? stopTracking(t, at) : t));
      if (wasTracking) onTrack({ type: 'stop', task: stopped });
      return stopped;
    },

    /**
     * Mirrors today's items from an outside source (Outlook meetings) into the list: adds new
     * ones, updates a changed title or time, and removes open ones that are gone (cancelled).
     * Tasks the user completed are left alone. Writes only when something changed.
     * @param {string} source e.g. "outlook"
     * @param {{ sourceId: string, title: string, time: string | null }[]} items today's items
     */
    syncExternal(source, items, { carry = false } = {}) {
      const tasks = read();
      const at = now();
      const today = dayOf(at);
      const wanted = new Map(items.map((i) => [i.sourceId, i]));
      let changed = false;
      const next = [];
      for (const t of tasks) {
        // carry: open items from earlier days are matched too (monday.com tasks stay until done there).
        if (t.source !== source || (t.date !== today && !(carry && !t.done))) {
          next.push(t);
          continue;
        }
        const item = wanted.get(t.sourceId);
        wanted.delete(t.sourceId);
        if (!item) {
          if (t.done) next.push(t); // a finished meeting stays as done
          else changed = true; // cancelled or moved off today
          continue;
        }
        const title = cleanTitle(item.title);
        const time = TIME.test(String(item.time || '')) ? item.time : null;
        const startAt = Number.isFinite(item.startAt) ? item.startAt : null;
        const link = cleanLink(item.link);
        const linkLabel = link ? String(item.linkLabel || '').slice(0, 80) : '';
        if (t.title !== title || t.time !== time || (t.startAt ?? null) !== startAt || (t.link ?? null) !== link
          || (t.linkLabel ?? '') !== linkLabel || t.date !== today) {
          changed = true;
          const { link: _l, linkLabel: _ll, ...rest } = t;
          next.push({ ...rest, title, time, startAt, date: today, ...(link ? { link, linkLabel } : {}) });
        } else {
          next.push(t);
        }
      }
      for (const item of wanted.values()) {
        changed = true;
        next.push({
          id: randomUUID(), title: cleanTitle(item.title), time: TIME.test(String(item.time || '')) ? item.time : null,
          date: today, done: false, doneAt: null, tracking: false, trackStart: null, trackedMs: 0, createdAt: at,
          source, sourceId: String(item.sourceId),
          startAt: Number.isFinite(item.startAt) ? item.startAt : null,
          ...(cleanLink(item.link) ? { link: cleanLink(item.link), linkLabel: String(item.linkLabel || '').slice(0, 80) } : {}),
        });
      }
      if (changed) write(next.slice(-MAX_TASKS));
      return changed;
    },

    remove(id) {
      const tasks = read();
      const task = tasks.find((t) => t.id === id);
      if (!task) throw new Error('That task no longer exists.');
      write(tasks.filter((t) => t !== task));
      return task;
    },
  };
}

module.exports = { cleanLink, createTaskStore, visibleTasks, formatTime, dayOf, TASKS_PATH, VISIBLE_TASKS };
