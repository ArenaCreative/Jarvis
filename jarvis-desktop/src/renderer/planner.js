// The clock panel's timer and the date panel's tasks. State lives in the main process
// (clock-timer.js, tasks.js) so Jarvis's tools and these buttons share it; this module only
// draws it and sends button presses. Text is set with textContent only.

const $ = (id) => document.getElementById(id);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mmss = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return h ? `${h}:${mmss}` : mmss;
}

// ---------- timer ----------

function startTimerPanel() {
  const panel = $('clock-panel');
  const row = $('timer-row');
  const time = $('timer-time');
  const toggle = $('timer-toggle');
  const startBtn = $('timer-start');
  let state = { status: 'idle' };
  let offset = 0; // main's clock minus ours, so the count is right even if they differ slightly
  let tick = null;

  function shown() {
    const elapsed = state.elapsedMs + (state.status === 'running' ? Date.now() + offset - state.at : 0);
    return state.mode === 'countdown' ? state.durationMs - elapsed : elapsed;
  }

  function draw() {
    const active = state.status !== 'idle';
    panel.classList.toggle('timing', active);
    row.hidden = !active;
    startBtn.hidden = active;
    clearInterval(tick);
    if (!active) return;
    toggle.textContent = state.status === 'running' ? 'Pause' : 'Start';
    time.textContent = formatDuration(shown());
    time.title = state.label || (state.mode === 'countdown' ? 'Countdown' : 'Stopwatch');
    if (state.status === 'running') tick = setInterval(() => { time.textContent = formatDuration(shown()); }, 250);
  }

  function apply(next) {
    if (!next) return;
    state = next;
    offset = next.at - Date.now();
    draw();
  }

  const control = async (action) => {
    const res = await window.jarvis.timer.control(action);
    if (res.ok) apply(res.timer);
  };
  startBtn.addEventListener('click', () => control('start'));
  toggle.addEventListener('click', () => control(state.status === 'running' ? 'pause' : 'resume'));
  $('timer-reset').addEventListener('click', () => control('reset'));
  window.jarvis.onClockTimer(apply);
  window.jarvis.timer.state().then((res) => res.ok && apply(res.timer));
}

// ---------- tasks ----------

/** "in 2h 15m" while an hour or more away, "in 42 min" under an hour; "started 10 min ago" after. */
export function countdownText(startAt, now = Date.now()) {
  const mins = Math.round((startAt - now) / 60_000);
  if (mins === 0) return 'starting now';
  const abs = Math.abs(mins);
  const span = abs >= 60 ? `${Math.floor(abs / 60)}h${abs % 60 ? ` ${abs % 60}m` : ''}` : `${abs} min`;
  return mins > 0 ? `in ${span}` : `started ${span} ago`;
}

/** "Mon, Dec 7 · 2:00 PM" */
function whenText(startAt) {
  const d = new Date(startAt);
  return `${d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} · ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function startTaskPanel() {
  const list = $('task-list');
  const empty = $('task-empty');
  const form = $('task-form');
  const input = $('task-input');
  const addMore = $('task-add-more');

  /** The small line under a task: a meeting's date, time and countdown, or a monday.com board link. */
  function detailLine(task) {
    if (task.startAt) {
      const sub = el('div', 'task-sub');
      sub.dataset.start = String(task.startAt);
      sub.dataset.when = whenText(task.startAt);
      if (task.done) sub.textContent = sub.dataset.when;
      else tickLine(sub);
      if (task.done) delete sub.dataset.start;
      return sub;
    }
    if (task.link) {
      const link = el('button', 'task-sub task-link', `${task.linkLabel || 'Open board'} ↗`);
      link.type = 'button';
      link.title = task.link;
      link.addEventListener('click', (e) => { e.stopPropagation(); window.jarvis.openExternal(task.link); });
      return link;
    }
    return null;
  }

  function tickLine(sub) {
    sub.textContent = `${sub.dataset.when} · ${countdownText(Number(sub.dataset.start))}`;
  }

  function row(task) {
    const item = el('li', 'task');
    if (task.done) item.classList.add('done');
    if (task.tracking) item.classList.add('tracking');

    const check = el('button', 'task-check');
    check.type = 'button';
    check.setAttribute('aria-label', task.done ? `Reopen ${task.title}` : `Mark ${task.title} done`);
    check.addEventListener('click', () => update(task.id, task.done ? 'reopen' : 'done'));

    const name = el('span', 'task-name', task.label);
    name.title = task.label;

    let action;
    const toggleTracking = () => update(task.id, task.tracking ? 'stop' : 'track');
    if (task.done) {
      action = el('span', 'task-action', 'Done');
    } else {
      action = el('button', 'task-action', task.tracking ? 'Stop' : 'Track');
      action.type = 'button';
      action.addEventListener('click', (e) => { e.stopPropagation(); toggleTracking(); }); // keyboard users land here
      item.classList.add('clickable');
      // The whole row starts or stops tracking; the checkbox and the button keep their own clicks.
      item.addEventListener('click', (e) => {
        if (!e.target.closest('.task-check, .task-action')) toggleTracking();
      });
    }
    item.title = task.trackedMs ? `Tracked ${formatDuration(task.trackedMs)}` : '';
    // Right-click removes a task (after a check), since the design has no delete button.
    item.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (window.confirm(`Remove "${task.title}"?`)) update(task.id, 'remove');
    });
    const text = el('div', 'task-text');
    text.append(name);
    const sub = detailLine(task);
    if (sub) text.append(sub);
    item.append(check, text, action);
    return item;
  }

  function draw(tasks) {
    if (!Array.isArray(tasks)) return;
    list.replaceChildren(...tasks.map(row));
    const none = tasks.length === 0;
    empty.hidden = !none || !form.hidden;
    list.hidden = none;
    addMore.hidden = none || !form.hidden;
  }

  async function update(id, action) {
    const res = await window.jarvis.tasks.update(id, action);
    if (res.ok) draw(res.tasks);
  }

  async function refresh() {
    const res = await window.jarvis.tasks.visible();
    if (res.ok) draw(res.tasks);
  }

  function openForm() {
    form.hidden = false;
    empty.hidden = true;
    addMore.hidden = true;
    input.value = '';
    input.focus();
  }

  function closeForm() {
    form.hidden = true;
    refresh();
  }

  $('task-add').addEventListener('click', openForm);
  addMore.addEventListener('click', openForm);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (title) await window.jarvis.tasks.add(title);
    closeForm();
  });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeForm(); });
  input.addEventListener('blur', () => { if (!input.value.trim()) closeForm(); });

  window.jarvis.onTasks(draw);
  refresh();
  // Meeting countdowns: refreshed in place, so rows are not redrawn.
  setInterval(() => list.querySelectorAll('.task-sub[data-start]').forEach(tickLine), 15_000);
  // A new day shows that day's tasks.
  let day = new Date().toDateString();
  setInterval(() => {
    const now = new Date().toDateString();
    if (now !== day) {
      day = now;
      refresh();
    }
  }, 60_000);
}

export function startPlanner() {
  startTimerPanel();
  startTaskPanel();
}
