// "Jarvis Tracking" widget: the clock timer and the tracked/open tasks, in its own small window.
// State lives in the main process (clock-timer.js, tasks.js), shared with the main window.
// Text is set with textContent only.

const api = window.jarvisWidget;
const $ = (id) => document.getElementById(id);
const OPEN_TASKS_SHOWN = 3;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const mmss = `${String(Math.floor((total % 3600) / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  return h ? `${h}:${mmss}` : mmss;
}

// ---------- timer ----------

let timer = { status: 'idle', elapsedMs: 0, at: Date.now() };
let offset = 0;
let tick = null;

function shown() {
  const elapsed = timer.elapsedMs + (timer.status === 'running' ? Date.now() + offset - timer.at : 0);
  return timer.mode === 'countdown' ? timer.durationMs - elapsed : elapsed;
}

function drawTimer() {
  clearInterval(tick);
  $('w-time').textContent = timer.status === 'idle' ? '00:00' : formatDuration(shown());
  $('w-toggle').textContent = timer.status === 'running' ? 'Pause' : 'Start';
  if (timer.status === 'running') tick = setInterval(() => { $('w-time').textContent = formatDuration(shown()); }, 250);
}

function applyTimer(next) {
  if (!next) return;
  timer = next;
  offset = (next.at ?? Date.now()) - Date.now();
  drawTimer();
}

async function control(action) {
  const res = await api.timer.control(action);
  if (res.ok) applyTimer(res.timer);
}

$('w-toggle').addEventListener('click', () => {
  if (timer.status === 'running') control('pause');
  else control(timer.status === 'paused' ? 'resume' : 'start');
});
$('w-reset').addEventListener('click', () => control('reset'));

// ---------- tasks ----------

function taskRow(task, tag, className, action) {
  const row = el(tag, className);
  const name = el('span', 'w-name', task.label || task.title);
  name.title = task.label || task.title;
  const button = el('button', 'w-action', action === 'stop' ? 'Stop' : 'Track');
  button.type = 'button';
  button.addEventListener('click', async () => {
    const res = await api.tasks.update(task.id, action);
    if (res.ok) drawTasks(res.tasks);
  });
  row.append(el('span', 'w-dot'), name, button);
  return row;
}

function drawTasks(tasks) {
  if (!Array.isArray(tasks)) return;
  const tracked = tasks.find((t) => t.tracking && !t.done);
  const open = tasks.filter((t) => !t.done && t !== tracked).slice(0, OPEN_TASKS_SHOWN);
  $('w-tracked-slot').replaceChildren(tracked ? taskRow(tracked, 'div', 'w-tracked', 'stop') : el('div', 'w-tracked empty', 'No task tracked'));
  const list = $('w-list');
  list.replaceChildren(...(open.length ? open.map((t) => taskRow(t, 'li', 'w-row', 'track')) : [el('li', 'empty', 'No open tasks')]));
}

// ---------- reminders ----------
// One line: the next reminder (a ringing one first) with Done, plus Snooze while it rings.

function reminderButton(text, id, action) {
  const b = el('button', 'w-action', text);
  b.type = 'button';
  b.addEventListener('click', async () => {
    const res = await api.reminders.update(id, action);
    if (res.ok) drawReminders(res.reminders);
  });
  return b;
}

function drawReminders(reminders) {
  if (!Array.isArray(reminders)) return;
  const line = $('w-reminder');
  const next = reminders[0];
  line.classList.toggle('ringing', Boolean(next?.ringing));
  if (!next) {
    line.replaceChildren(el('span', 'w-muted', 'No reminders'));
    return;
  }
  const name = el('span', 'w-name', `⏰${next.repeat ? ' ↻' : ''} ${next.text}`);
  name.title = next.text;
  const more = reminders.length > 1 ? ` · +${reminders.length - 1}` : '';
  const parts = [name, el('span', 'w-when', `${next.ringing ? 'Now' : next.when}${more}`)];
  if (next.ringing) parts.push(reminderButton('Snooze', next.id, 'snooze'));
  parts.push(reminderButton('Done', next.id, 'done'));
  line.replaceChildren(...parts);
}

api.onReminders(drawReminders);
api.reminders.visible().then((res) => res.ok && drawReminders(res.reminders));

// ---------- meeting recording indicator: a red dot and a clock in the header ----------

let recTick = null;
function drawRecording({ recording, startedAt } = {}) {
  clearInterval(recTick);
  const badge = $('w-rec');
  badge.hidden = !recording;
  $('w-rec-stop').hidden = !recording;
  if (!recording) return;
  const show = () => { badge.textContent = `● REC ${formatDuration(Date.now() - startedAt)}`; };
  show();
  recTick = setInterval(show, 1000);
}
$('w-rec-stop').addEventListener('click', () => { api.notesStop().catch(() => {}); }); // meeting mode has no voice stop
api.onNotes(drawRecording);
api.notesState().then((res) => res.ok && drawRecording(res));

api.onClockTimer(applyTimer);
api.onTasks(drawTasks);
api.timer.state().then((res) => res.ok && applyTimer(res.timer));
api.tasks.visible().then((res) => res.ok && drawTasks(res.tasks));
