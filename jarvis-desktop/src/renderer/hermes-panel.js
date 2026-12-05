// Small panel under the date that appears only while Hermes works on a task for Jarvis:
// the task, a running clock and Hermes's steps (searching, reading, writing files, ...).
// Fed by `jarvis:hermes` events from hermes.js; text is set with textContent only.

const MAX_STEPS = 5; // lines of steps; once full, the oldest fades out at the top
const HIDE_AFTER_MS = 6_000;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function startHermesPanel() {
  const panel = document.getElementById('hermes-panel');
  const taskEl = document.getElementById('hermes-task');
  const stepsEl = document.getElementById('hermes-steps');
  const footEl = document.getElementById('hermes-foot');
  const timeEl = document.getElementById('hermes-time');
  if (!panel) return;

  let startedAt = 0;
  let clock = null;
  let hideTimer = null;
  const steps = new Map(); // toolCallId → <li>

  const tick = () => {
    const secs = Math.floor((Date.now() - startedAt) / 1000);
    timeEl.textContent = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`;
  };

  function start(task) {
    clearTimeout(hideTimer);
    clearInterval(clock);
    steps.clear();
    stepsEl.replaceChildren();
    stepsEl.classList.remove('full');
    taskEl.textContent = task || '';
    footEl.textContent = 'Working…';
    panel.classList.remove('done', 'failed');
    panel.classList.add('working');
    startedAt = Date.now();
    tick();
    clock = setInterval(tick, 1000);
    panel.hidden = false;
  }

  function step({ id, label, status }) {
    let item = steps.get(id);
    if (!item) {
      item = el('li', 'hermes-step', label);
      steps.set(id, item);
      stepsEl.append(item);
      // Keep the newest few; older finished steps scroll off.
      while (stepsEl.children.length > MAX_STEPS) {
        const oldest = stepsEl.firstElementChild;
        steps.forEach((node, key) => { if (node === oldest) steps.delete(key); });
        oldest.remove();
      }
      stepsEl.classList.toggle('full', stepsEl.children.length >= MAX_STEPS);
    }
    item.classList.toggle('running', status === 'running');
    item.classList.toggle('finished', status !== 'running');
    footEl.textContent = status === 'running' ? 'Working…' : 'Thinking…';
  }

  function end({ ok, text }) {
    clearInterval(clock);
    tick();
    panel.classList.remove('working');
    panel.classList.add(ok ? 'done' : 'failed');
    stepsEl.querySelectorAll('.running').forEach((node) => node.classList.replace('running', 'finished'));
    footEl.textContent = ok ? 'Done. The result is in the chat.' : `Stopped: ${text || 'something went wrong'}`;
    hideTimer = setTimeout(() => { panel.hidden = true; }, HIDE_AFTER_MS);
  }

  window.jarvis.onHermes((event) => {
    if (!event || typeof event !== 'object') return;
    if (event.kind === 'start') start(String(event.task || ''));
    else if (panel.hidden) return;
    else if (event.kind === 'step') step({ id: String(event.id), label: String(event.label || ''), status: event.status });
    else if (event.kind === 'status') footEl.textContent = String(event.text || '');
    else if (event.kind === 'end') end({ ok: event.ok === true, text: String(event.text || '') });
  });
}
