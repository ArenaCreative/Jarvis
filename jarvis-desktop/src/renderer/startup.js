// Start-up screen: Jarvis builds itself. The real window is on screen from the first frame, with its parts held
// back (startup.css): the real HUD rings ghost in and then lock solid, one group of layers per loading stage; the
// four real top cards (weather, local time, Clockify, calendar) scale and fade in one by one, their parts rising in
// after them; when everything is ready the title bar, the real sidebar, the input bar and the status text come in
// and the screen's own bits leave. The screen draws only a grid, a stage list (on the right, where the task list
// sits), the percentage (where the status text sits) and a small readout on one transparent 2D canvas at 30 fps:
// flat colours, no blur or glow. Nothing travels to its place at the end, because the rings are already the HUD.
//
// It ends when the model server is ready, Ollama, VoiceBox and the voice warm-up have each finished (ok, or given
// up on, see main/startup.js) and at least MIN_S seconds have passed. Any click or key skips the show but not the
// wait (the rings lock in, a line names the stage still loading, then a short ending). Sound is not part of this
// file yet: it only announces phases (see emit()).

const MIN_S = 4;
const MAX_S = 150; // the same limit as the server start-up wait: the screen can never trap the window
const FRAME_MS = 33;
const CARD_AT = [0.7, 1.2, 1.7, 2.2]; // weather, local time, Clockify, calendar: left to right as in the window
const HOLD_S = 0.6; // "online and ready" before the window comes in
const END_S = 2.2;
const TEAL = '#19d3c5';
const DIM = '#0f3a3c';
const MID = '#3b8f89';
const ERR = '#ff4d5e';
const UI = "Bahnschrift, 'Segoe UI', system-ui, sans-serif";
const MONO = "Consolas, 'SF Mono', Menlo, monospace";
const DISPLAY = "Orbitron, Bahnschrift, 'Segoe UI', sans-serif";
const STAGES = [
  { key: 'interface', label: 'Interface' },
  { key: 'server', label: 'Model server' },
  { key: 'ollama', label: 'Ollama' },
  { key: 'voicebox', label: 'VoiceBox' },
  { key: 'warmup', label: 'Voice warm-up' },
];
// The HUD's ten layers (hud.js LAYERS, outer first), grouped inner to outer: one group per stage.
// r = the group's outer ring in the HUD's own units (viewBox 600), used for the lock pulse.
const GROUPS = [{ l: [9, 8], r: 132 }, { l: [7, 6], r: 182 }, { l: [5, 4], r: 226 }, { l: [3, 2], r: 250 }, { l: [1, 0], r: 282 }];
// The rest of the window comes in at the end: x/y = start offset (CSS `translate`, so a region's own transform is
// left alone), at/dur in seconds from the start of the ending.
const REGIONS = [
  { q: '.titlebar', x: 0, y: -16, at: 0.55, dur: 0.5 },
  { q: '.sidebar', x: 44, y: 0, at: 0.55, dur: 0.7 },
  { q: '.composer', x: 0, y: 26, at: 0.75, dur: 0.6 },
  { q: '.status', x: 0, y: 12, at: 0.9, dur: 0.5 },
];

const clamp = (x) => Math.max(0, Math.min(1, x));
const ease = (x) => 1 - (1 - x) ** 3;
const lerp = (a, b, k) => a + (b - a) * k;

/** The parts of a card that rise in after the card itself: its header bits, rows, forecast days, week cells. */
function cardItems(card) {
  const out = [];
  for (const child of card.children) {
    const kids = [...child.children];
    if (child.matches('.c-h, .wx-days, .cal-week')) out.push(...kids);
    else if (child.matches('.wx-c, .dl')) out.push(child);
    else if (kids.length) out.push(...kids);
    else out.push(child);
  }
  return out;
}

export function startStartup() {
  const root = document.getElementById('startup');
  if (!root) return { skip() {} };
  const canvas = root.querySelector('canvas');
  const g = canvas.getContext('2d');
  const q = (sel) => document.querySelector(sel);
  const cards = [...document.querySelectorAll('.infobar .card')];
  let items = cards.map(() => []);
  const regions = REGIONS.map((r) => ({ ...r, el: q(r.q) })).filter((r) => r.el);
  const fx = document.getElementById('fx');
  let layers = []; // the HUD's layers; hud.js builds them after this module starts, so they are looked up lazily
  const t0 = performance.now();
  let W = 0;
  let H = 0;
  let last = 0;
  let raf = 0;
  let mode = 'cine'; // cine | min (skipped, waiting) | finale
  let finT = 0;
  let skipAt = null;
  let sm = 0;
  let statusReady = false;
  let offline = false;
  let cardAt = CARD_AT.slice();
  const seed = Array.from({ length: 40 }, Math.random);
  const state = { interface: 'wait', server: 'wait', ollama: 'wait', voicebox: 'wait', warmup: 'wait' };
  const at = {}; // seconds when a stage ended

  const now = () => (performance.now() - t0) / 1000;
  const emit = (phase) => window.dispatchEvent(new CustomEvent('jarvis:startup-phase', { detail: { phase } }));

  function resize() {
    const d = Math.min(window.devicePixelRatio || 1, 2);
    W = window.innerWidth;
    H = window.innerHeight;
    canvas.width = Math.round(W * d);
    canvas.height = Math.round(H * d);
    g.setTransform(d, 0, 0, d, 0, 0);
  }
  window.addEventListener('resize', resize);
  resize();

  function apply(stages) {
    if (!stages) return;
    for (const key of ['server', 'ollama', 'voicebox', 'warmup']) {
      if (stages[key] && stages[key] !== 'wait' && state[key] === 'wait') {
        state[key] = stages[key];
        at[key] = now();
      }
    }
  }
  window.jarvis.onStartup?.((s) => apply(s.stages));
  window.jarvis.startupState?.().then((s) => apply(s.stages)).catch(() => {});
  window.jarvis.onStatus(({ state: s }) => {
    if (s === 'ready') statusReady = true;
    if (s === 'offline') offline = true;
  });

  const ended = (i) => state[STAGES[i].key] !== 'wait';
  const allDone = () => STAGES.every((_, i) => ended(i));
  const progress = (t) => Math.min(1, (STAGES.filter((_, i) => ended(i)).length / STAGES.length) * 0.88 + Math.min(1, t / MIN_S) * 0.12);

  /** A group ghosts in while its stage loads, then locks solid when the stage is done; a skip locks them all. */
  function groupProgress(k, t) {
    const s = 0.3 + k * 0.35;
    const ghost = t > s ? 0.4 * (1 - Math.exp(-(t - s) / 1.2)) : 0;
    const lock = ended(k) ? ease(clamp((t - at[STAGES[k].key]) / 0.6)) : 0;
    const skipped = skipAt === null ? 0 : ease(clamp((t - skipAt) / 0.5));
    return Math.max(ghost, lock, skipped);
  }

  function animateCards(t) {
    cards.forEach((card, i) => {
      const dt = t - cardAt[i];
      if (dt <= 0) return;
      if (dt < 0.05 || !items[i].length) items[i] = cardItems(card); // the Clockify card fills in after load: read it when its turn comes
      const e = ease(clamp(dt / 0.5));
      card.style.opacity = String(e);
      card.style.transform = e >= 1 ? '' : `scale(${(0.9 + 0.1 * e).toFixed(3)})`;
      card.style.filter = dt < 0.8 ? `brightness(${(1 + 1.2 * (1 - dt / 0.8)).toFixed(2)})` : '';
      items[i].forEach((el, j) => {
        const p = ease(clamp((dt - 0.3 - j * 0.07) / 0.45));
        el.style.opacity = String(p);
        el.style.transform = p >= 1 ? '' : `translateY(${((1 - p) * 10).toFixed(1)}px) scale(${(0.9 + 0.1 * p).toFixed(3)})`;
      });
    });
  }

  function animateHud(t, fin) {
    if (!layers.length) layers = [...document.querySelectorAll('#hud .layer')];
    GROUPS.forEach((gr, k) => {
      const p = groupProgress(k, t);
      gr.l.forEach((li, n) => {
        const layer = layers[li];
        if (!layer) return;
        const e = ease(clamp((p - n * 0.12) / (1 - n * 0.12)));
        layer.style.opacity = String(e);
        layer.style.scale = String(lerp(0.88, 1, e));
      });
      if (k === GROUPS.length - 1 && fx) fx.style.opacity = String(fin ? 1 : Math.max(0, (p - 0.4) / 0.6)); // the particle rings come with the last group
    });
  }

  function clearInline() {
    regions.forEach(({ el }) => { el.style.opacity = ''; el.style.translate = ''; });
    cards.forEach((card, i) => {
      card.style.opacity = card.style.transform = card.style.filter = '';
      items[i].forEach((el) => { el.style.opacity = el.style.transform = ''; });
    });
    layers.forEach((layer) => { layer.style.opacity = ''; layer.style.scale = ''; });
    if (fx) fx.style.opacity = '';
  }

  function finish() {
    cancelAnimationFrame(raf);
    clearInline();
    document.body.classList.remove('startup');
    window.removeEventListener('resize', resize);
    window.removeEventListener('keydown', skip);
    root.removeEventListener('pointerdown', skip);
    root.remove();
    emit('done');
  }

  function skip() {
    if (mode !== 'cine') return;
    mode = 'min';
    skipAt = now();
    cardAt = cardAt.map((x) => Math.min(x, skipAt - 0.6)); // all four cards at once
    emit('skip');
  }
  root.addEventListener('pointerdown', skip); // the screen also shields the held-back buttons from clicks
  window.addEventListener('keydown', skip);

  function text(s, x, y, size, color, align = 'center', ls = 0, font = DISPLAY, weight = 700) {
    g.fillStyle = color;
    g.textAlign = align;
    g.font = `${weight} ${size}px ${font}`;
    if ('letterSpacing' in g) g.letterSpacing = `${ls}px`;
    g.fillText(s, x, y);
    if ('letterSpacing' in g) g.letterSpacing = '0px';
  }

  function draw(t, fin, ft) {
    g.clearRect(0, 0, W, H);
    const hw = q('.hud-wrap')?.getBoundingClientRect();
    const hx = hw ? hw.left + hw.width / 2 : W * 0.4;
    const hy = hw ? hw.top + hw.height / 2 : H / 2;
    const u = hw ? hw.width / 600 : 1;
    const out = fin ? ease(clamp((ft - HOLD_S + 0.1) / 0.7)) : 0; // how far the screen's own bits have left
    const A = 1 - out;
    const top = (q('.infobar')?.getBoundingClientRect().bottom ?? 0) + 10;

    g.globalAlpha = A;
    g.strokeStyle = 'rgba(25,211,197,.06)';
    g.lineWidth = 1;
    for (let x = (t * 6) % 40; x < W; x += 40) { g.beginPath(); g.moveTo(x, top - 10); g.lineTo(x, H); g.stroke(); }
    for (let y = top; y < H; y += 40) { g.beginPath(); g.moveTo(0, y); g.lineTo(W, y); g.stroke(); }
    // lock pulses: a thin ring leaves each group's outer ring the moment its stage is done
    if (skipAt === null) {
      STAGES.forEach((st, k) => {
        const dt = ended(k) ? t - at[st.key] : -1;
        if (dt > 0 && dt < 0.7) {
          const p = dt / 0.7;
          g.strokeStyle = `rgba(255,255,255,${(0.8 * (1 - p)).toFixed(2)})`;
          g.lineWidth = 1.5;
          g.beginPath(); g.arc(hx, hy, (GROUPS[k].r + p * 26) * u, 0, Math.PI * 2); g.stroke();
        }
      });
    }
    g.globalAlpha = 1;

    // the percentage, where the status text sits in the window
    const st = q('.status')?.getBoundingClientRect();
    const sx = hx;
    const sy = st ? st.top + st.height / 2 - 6 : hy + 330 * u;
    g.globalAlpha = A;
    text(`${String(Math.round(fin ? 100 : sm * 100)).padStart(2, '0')}%`, sx, sy + 4, 30, fin ? '#fff' : TEAL);
    const next = STAGES.find((_, i) => !ended(i));
    if (mode === 'min') text(next ? `STARTING ${next.label.toUpperCase()}…` : 'READY', sx, sy + 30, 11, '#5fb', 'center', 3, UI, 400);
    else if (!fin) text('SYSTEM STARTUP', sx, sy + 30, 11, MID, 'center', 5, UI, 500);
    g.globalAlpha = 1;
    if (fin) {
      if (ft < 0.4) { g.fillStyle = `rgba(25,211,197,${0.1 * (1 - ft / 0.4)})`; g.fillRect(0, top, W, H - top); }
      g.globalAlpha = 1 - clamp((ft - HOLD_S - 0.1) / 0.4);
      if (ft > 0.2) text('ONLINE AND READY', sx, sy + 30, 12, `rgba(255,255,255,${clamp((ft - 0.2) / 0.3)})`, 'center', 6, UI, 500);
      g.globalAlpha = 1;
    }

    // the stage list sits where the task list will be, and hands over to the real sidebar
    const sb = q('.sidebar')?.getBoundingClientRect();
    const sbLeft = sb && sb.width > 100 ? sb.left : W - 300;
    const sbTop = sb && sb.width > 100 ? sb.top : top;
    const lx = sbLeft + 22;
    const ly = Math.max(sbTop, top) + 36;
    const lw = Math.max(150, Math.min(260, (sb && sb.width > 100 ? sb.width : 300) - 44));
    g.save();
    g.translate(44 * out, 0);
    g.globalAlpha = A * ease(clamp(t / 0.8));
    text('JARVIS', lx, ly, 22, TEAL, 'left', 8);
    text('SYSTEM STARTUP', lx, ly + 20, 10, MID, 'left', 5, UI, 500);
    STAGES.forEach((s, i) => {
      const y = ly + 60 + i * 40;
      const ok = state[s.key] === 'ok';
      const failed = state[s.key] === 'fail';
      text(s.label.toUpperCase(), lx, y, 12, ok ? TEAL : failed ? ERR : MID, 'left', 3, UI, 500);
      text(ok ? 'READY' : failed ? 'OFFLINE' : 'WAIT', lx + lw, y, 11, ok ? '#fff' : failed ? ERR : '#2b6b66', 'right', 2, MONO, 400);
      g.fillStyle = DIM;
      g.fillRect(lx, y + 9, lw, 3);
      // a waiting stage creeps toward 90% so the bar shows life without pretending to know the time
      const since = i === 0 ? 0 : (at[STAGES[i - 1].key] ?? 0);
      const f = ended(i) ? 1 : 0.9 * (1 - Math.exp(-Math.max(0, t - since) / 6));
      g.fillStyle = ok ? TEAL : failed ? ERR : MID;
      g.fillRect(lx, y + 9, lw * f, 3);
    });
    g.restore();
    g.globalAlpha = A * 0.9;
    for (let i = 0; i < 6; i += 1) {
      const v = Math.floor(seed[i * 3] * 1e6 + t * (i + 3) * 900) % 65536;
      text(`0x${v.toString(16).toUpperCase().padStart(4, '0')}  ${(seed[i] * 100).toFixed(1).padStart(5)}`, 24, H - 60 - i * 16, 10, '#1f6c68', 'left', 0, MONO, 400);
    }
    g.globalAlpha = 1;
  }

  function frame(ts) {
    raf = requestAnimationFrame(frame);
    if (ts - last < FRAME_MS) return;
    last = ts;
    const t = now();
    if (t >= 0.5 && state.interface === 'wait') { state.interface = 'ok'; at.interface = t; }
    if (offline || t > MAX_S) { finish(); return; } // the normal window shows the error / Retry
    if (mode !== 'finale' && statusReady && allDone() && (mode === 'min' || t >= MIN_S)) {
      const skipped = mode === 'min';
      mode = 'finale';
      finT = skipped ? t - 0.4 : t; // a skipped screen plays a shorter ending
      emit('finale');
    }
    const fin = mode === 'finale';
    const ft = fin ? t - finT : 0;
    animateCards(t);
    animateHud(t, fin);
    if (fin) {
      regions.forEach(({ el, x, y, at: a0, dur }) => {
        const p = ease(clamp((ft - HOLD_S - a0 + 0.55) / dur));
        el.style.opacity = String(p);
        el.style.translate = p >= 1 ? '' : `${(x * (1 - p)).toFixed(1)}px ${(y * (1 - p)).toFixed(1)}px`;
      });
      if (ft > END_S) { finish(); return; }
    }
    sm += (progress(t) - sm) * 0.2;
    draw(t, fin, ft);
  }
  raf = requestAnimationFrame(frame);
  return { skip };
}
