'use strict';

// Mirrors the user's monday.com tasks that are due today or were assigned in the last 24 h (the
// same pick as the daily brief) into the task list, each with a link to its board. Read-only on
// monday.com. Polls every 15 min (the query takes ~6 s); items marked Done there drop off.

const POLL_MS = 15 * 60_000;
const DONE = /^(done|complete|completed|closed|cancelled|canceled)$/i;

/** Rows from monday.myTasks → task-list items. Pure; tested. */
function mondayItems(rows, slug) {
  return rows
    .filter((r) => !DONE.test(String(r.status || '').trim()))
    .map((r) => ({
      sourceId: r.id,
      title: String(r.name || 'monday.com task').slice(0, 80),
      time: null,
      link: slug ? `https://${slug}.monday.com/boards/${r.boardId}` : null,
      linkLabel: r.board,
    }));
}

function createMondayTasks({ monday, tasks, pick, now = () => new Date(), setTimer = setInterval, clearTimer = clearInterval, onError = () => {} }) {
  let timer = null;
  let busy = false;

  async function poll() {
    if (busy || !monday.configured()) return false;
    busy = true;
    try {
      const [rows, me] = await Promise.all([monday.myTasks(), monday.me()]);
      return tasks.syncExternal('monday', mondayItems(pick(rows, now()), me.slug), { carry: true });
    } catch (err) {
      onError(err);
      return false;
    } finally {
      busy = false;
    }
  }

  return {
    poll,
    start() {
      if (timer) return;
      poll();
      timer = setTimer(poll, POLL_MS);
      timer.unref?.();
    },
    stop() { if (timer) clearTimer(timer); timer = null; },
  };
}

module.exports = { createMondayTasks, mondayItems, POLL_MS };
