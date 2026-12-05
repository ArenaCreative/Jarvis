// The Clockify card (hours today and this week, the timer's task) and the collapsible sidebar.
// The timer itself is drawn by planner.js; this module listens to the same timer state, so it adds
// no requests of its own except one Clockify summary (main/clockify:summary) when the window opens and
// a few seconds after the timer starts or stops. Nothing polls (the Free plan allows 30 requests an hour).

const $ = (id) => document.getElementById(id);
const SVG_NS = 'http://www.w3.org/2000/svg';

const DAY_GOAL_MS = 8 * 3600_000;
const WEEK_GOAL_MS = 40 * 3600_000;
const SEGMENTS = 8; // one per hour of the day goal
const RING_R = 33;
const RING_W = 5;
const SUMMARY_DELAY_MS = 4000; // after a timer change, so time-sync has stopped/started the Clockify entry first

const arc = (r, a0, a1) => {
  const pt = (deg) => [r * Math.sin((deg * Math.PI) / 180), -r * Math.cos((deg * Math.PI) / 180)];
  const [x0, y0] = pt(a0);
  const [x1, y1] = pt(a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${a1 - a0 > 180 ? 1 : 0} 1 ${x1.toFixed(2)} ${y1.toFixed(2)}`;
};
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const hm = (ms) => {
  const m = Math.max(0, Math.floor(ms / 60_000));
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};

// ---------- Clockify card ----------

function startClockifyCard() {
  const ring = $('trk-seg');
  const paths = ['track', 'done', 'live'].map((cls) => {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('class', `gr-${cls}`);
    p.setAttribute('stroke-width', String(RING_W));
    ring.append(p);
    return p;
  });

  let timer = { status: 'idle' };
  let offset = 0; // main's clock minus ours
  let summary = null; // { configured, todayMs, weekMs, project }
  let carryMs = 0; // time of an entry that just stopped, counted until the summary includes it
  let tick = null;
  let fetchTimer = null;

  const liveMs = () => (timer.status === 'running' && timer.mode === 'stopwatch'
    ? Math.max(0, timer.elapsedMs + Date.now() + offset - timer.at) : 0);

  function draw() {
    const done = (summary?.todayMs || 0) + carryMs;
    const live = liveMs();
    const total = done + live;
    const span = 360 / SEGMENTS;
    const gap = Math.max(3, RING_W * 0.5);
    let track = '';
    let teal = '';
    let orange = '';
    const hDone = done / 3600_000;
    const hLive = live / 3600_000;
    for (let i = 0; i < SEGMENTS; i += 1) {
      const a0 = i * span + gap / 2;
      const len = span - gap;
      track += arc(RING_R, a0, a0 + len);
      const d1 = clamp(hDone - i, 0, 1);
      if (d1 > 0.002) teal += arc(RING_R, a0, a0 + len * d1);
      const o1 = clamp(hDone + hLive - i, 0, 1);
      if (o1 - d1 > 0.002) orange += arc(RING_R, a0 + len * d1, a0 + len * o1);
    }
    paths[0].setAttribute('d', track);
    paths[1].setAttribute('d', teal);
    paths[2].setAttribute('d', orange);
    $('trk-day').textContent = hm(total);

    const week = (summary?.weekMs || 0) + carryMs + live;
    $('trk-wkfill').style.width = `${clamp((week / WEEK_GOAL_MS) * 100, 0, 100).toFixed(1)}%`;
    const linked = summary ? summary.configured : true;
    $('trk-week').textContent = linked ? `WEEK ${hm(week)} / ${hm(WEEK_GOAL_MS)}` : '';
    $('trk-hint').textContent = linked ? '' : 'Clockify not linked';

    const state = $('trk-state');
    const status = timer.status;
    state.textContent = status === 'running' ? 'Running' : status === 'paused' ? 'Paused' : linked ? 'Idle' : 'Not linked';
    state.classList.toggle('on', status === 'running');

    const active = status !== 'idle';
    const task = $('trk-task');
    const proj = $('trk-proj');
    task.hidden = !active;
    task.textContent = active ? (timer.label || (timer.mode === 'countdown' ? 'Countdown' : 'Jarvis timer')) : '';
    const project = active && summary?.project ? summary.project : '';
    proj.hidden = !project;
    proj.textContent = project;
  }

  function schedule() {
    clearInterval(tick);
    tick = null;
    if (timer.status === 'running' && !document.hidden) tick = setInterval(draw, 1000);
  }

  async function fetchSummary(force) {
    try {
      const res = await window.jarvis.clockify.summary(force);
      if (res.ok) {
        summary = res;
        carryMs = 0;
      }
    } catch {
      // keep what we have; the next timer change tries again
    }
    draw();
  }

  function apply(next) {
    if (!next) return;
    const was = timer;
    const wasLive = liveMs();
    timer = next;
    offset = next.at - Date.now();
    const changed = was.status !== next.status;
    if (changed && was.status === 'running' && wasLive) carryMs += wasLive;
    if (changed && (next.status === 'running' || was.status === 'running')) {
      clearTimeout(fetchTimer);
      fetchTimer = setTimeout(() => fetchSummary(true), SUMMARY_DELAY_MS);
    }
    draw();
    schedule();
  }

  document.addEventListener('visibilitychange', () => { schedule(); if (!document.hidden) draw(); });
  window.jarvis.onClockTimer(apply);
  window.jarvis.timer.state().then((res) => res.ok && apply(res.timer));
  fetchSummary(false);
  draw();
}

// ---------- collapsible sidebar ----------

function startSidebar() {
  const bar = $('sidebar');
  const hide = $('sb-collapse');
  const tray = $('sb-tray');
  const count = (selector) => document.querySelectorAll(selector).length;

  const trayText = () => {
    $('sb-tray-text').textContent = `Reminders ${count('#reminders-list > *')} · Tasks ${count('#task-list > .task:not(.done)')}`;
  };
  // Keep the tray's counts current while the lists change behind it.
  const watch = new MutationObserver(() => { if (bar.classList.contains('collapsed')) trayText(); });
  for (const id of ['reminders-list', 'task-list']) watch.observe($(id), { childList: true });

  function set(collapsed, remember = true) {
    bar.classList.toggle('collapsed', collapsed);
    document.body.classList.toggle('sb-collapsed', collapsed);
    hide.setAttribute('aria-expanded', String(!collapsed));
    hide.tabIndex = collapsed ? -1 : 0;
    tray.tabIndex = collapsed ? 0 : -1;
    if (collapsed) trayText();
    if (remember) {
      try { localStorage.setItem('jarvis.sidebar', collapsed ? 'collapsed' : 'open'); } catch { /* storage unavailable */ }
    }
  }

  hide.addEventListener('click', () => set(true));
  tray.addEventListener('click', () => { set(false); hide.focus(); });
  window.addEventListener('keydown', (e) => {
    if (e.key !== '[' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || '')) return;
    set(!bar.classList.contains('collapsed'));
  });
  let saved = null;
  try { saved = localStorage.getItem('jarvis.sidebar'); } catch { /* storage unavailable */ }
  if (saved === 'collapsed') {
    bar.classList.add('no-anim'); // start collapsed without sliding
    set(true, false);
    requestAnimationFrame(() => requestAnimationFrame(() => bar.classList.remove('no-anim')));
  }
}

export function startDeck() {
  startClockifyCard();
  startSidebar();
}
