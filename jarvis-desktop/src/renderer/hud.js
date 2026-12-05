// Animated ring HUD. Builds layered SVG rings and drives them with springs
// so motion overshoots and settles instead of snapping.
//
// States: booting | idle | listening | thinking | responding | error
// kick(amount) injects energy (called per streamed token).

import { createParticles } from './particles.js';
import { theme, stateColors } from './theme.mjs';

const SVG_NS = 'http://www.w3.org/2000/svg';

function el(tag, attrs = {}, parent) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (parent) parent.appendChild(node);
  return node;
}

function polar(r, deg) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [r * Math.cos(rad), r * Math.sin(rad)];
}

// While a layer is being drawn, every arc is collected here so it can move on its own.
let collectingMovers = null;

function arc(parent, r, start, end, width, opacity = 1, options = {}) {
  const { swing = false, ...extra } = options; // swing: always a back-and-forth arc
  const sweep = (((end - start) % 360) + 360) % 360;
  const [x1, y1] = polar(r, start);
  const [x2, y2] = polar(r, start + sweep);
  const large = sweep > 180 ? 1 : 0;
  // Each arc sits in its own group, so it can rotate independently of its ring.
  const holder = collectingMovers ? el('g', {}, parent) : parent;
  const path = el(
    'path',
    {
      d: `M ${x1} ${y1} A ${r} ${r} 0 ${large} 1 ${x2} ${y2}`,
      'stroke-width': width,
      opacity: collectingMovers ? opacity * ARC_OPACITY_SCALE : opacity,
      class: 'stroke',
      ...extra,
    },
    holder,
  );
  if (collectingMovers) {
    path.classList.add('blend'); // where it crosses another arc, the light adds up
    collectingMovers.push({ holder, swing });
  }
  return path;
}

function ring(parent, r, width, opacity, extra = {}) {
  return el('circle', { r, 'stroke-width': width, opacity, class: 'stroke', ...extra }, parent);
}

function ticks(parent, r, count, len, width, opacity, skipEvery = 0, cls = 'stroke') {
  for (let i = 0; i < count; i += 1) {
    if (skipEvery && i % skipEvery === 0) continue;
    const deg = (360 / count) * i;
    const [x1, y1] = polar(r, deg);
    const [x2, y2] = polar(r + len, deg);
    el('line', { x1, y1, x2, y2, 'stroke-width': width, opacity, class: cls }, parent);
  }
}

/** Wireframe sphere (meridians and latitudes), like the globe inside the reference's core. */
function globe(parent, r) {
  ring(parent, r, 1, 1, { class: 'globe' });
  for (let k = 1; k < 6; k += 1) {
    const rx = r * Math.abs(Math.cos((k * Math.PI) / 6));
    el('ellipse', { rx: rx.toFixed(1), ry: r, 'stroke-width': 1, class: 'globe' }, parent);
  }
  for (let k = -2; k <= 2; k += 1) {
    const y = r * Math.sin((k * Math.PI) / 6);
    const half = r * Math.cos((k * Math.PI) / 6);
    el('line', { x1: -half, y1: y, x2: half, y2: y, 'stroke-width': 1, class: 'globe' }, parent);
  }
}

function blocks(parent, r, start, count, stepDeg, size) {
  for (let i = 0; i < count; i += 1) {
    const deg = start + i * stepDeg;
    const [x, y] = polar(r, deg);
    el(
      'rect',
      {
        x: x - size / 2,
        y: y - size / 2,
        width: size,
        height: size,
        transform: `rotate(${deg} ${x} ${y})`,
        opacity: 1 - i / (count + 2),
        class: 'fill',
      },
      parent,
    );
  }
}

// Each layer: how it looks, how fast it spins (deg/s at spin 1), how far it
// parallaxes, and how strongly it swells with energy. Inner layers sit
// "closer" to the viewer, so they move further.
const LAYERS = [
  {
    // outer frame with fine white ticks
    depth: 0.35, speed: 4, scaleGain: 0.6,
    draw(g) {
      ring(g, 272, 1.2, 0.55);
      ticks(g, 276, 96, 4, 1, 0.45, 0, 'white');
      arc(g, 266, 20, 160, 7, 1);
      arc(g, 266, 345, 358, 7, 0.9);
      arc(g, 282, 300, 318, 7, 0.9);
      arc(g, 282, 0, 14, 5, 0.8);
    },
  },
  {
    // the one orange accent arc
    depth: 0.6, speed: -3, scaleGain: 0.9,
    draw(g) {
      arc(g, 200, 232, 292, 9, 0.95, { class: 'accent' });
      arc(g, 193, 228, 300, 1.5, 0.6, { class: 'accent' });
    },
  },
  {
    // dotted orbit + block trail
    depth: 0.55, speed: -7, scaleGain: 0.9,
    draw(g) {
      ring(g, 250, 2, 0.8, { 'stroke-dasharray': '1 9', 'stroke-linecap': 'round' });
      blocks(g, 238, 205, 9, 4.2, 6);
      arc(g, 238, 140, 175, 9, 1);
      // second orange accent, on the outer orbit; always swings back and forth
      arc(g, 244, 285, 322, 6, 0.95, { class: 'accent', swing: true });
    },
  },
  {
    // thin double band
    depth: 0.75, speed: 2.5, scaleGain: 1.1,
    draw(g) {
      ring(g, 226, 1, 0.6);
      ring(g, 206, 1, 0.45);
      arc(g, 216, 60, 100, 4, 0.9);
      arc(g, 216, 180, 260, 1.5, 0.8);
    },
  },
  {
    // scanner band: speeds up hardest while thinking
    depth: 0.95, speed: -14, scaleGain: 1.4, scanner: true,
    draw(g) {
      ring(g, 182, 1, 0.5, { 'stroke-dasharray': '2 6' });
      arc(g, 190, 0, 28, 10, 1);
      arc(g, 190, 160, 178, 10, 0.7);
      arc(g, 174, 250, 330, 2, 0.9);
    },
  },
  {
    // paneled band: shaded segments like the reference's inner ring
    depth: 1.0, speed: 3, scaleGain: 1.5,
    draw(g) {
      ring(g, 158, 16, 1, { class: 'panelring', 'stroke-dasharray': '22 2.8' });
      ring(g, 149, 1, 0.4);
    },
  },
  {
    // tick ring, with bold white majors
    depth: 1.15, speed: 6, scaleGain: 1.7,
    draw(g) {
      ticks(g, 140, 48, 8, 1, 0.6, 6);
      ticks(g, 138, 8, 12, 3, 0.95, 0, 'white');
      ring(g, 132, 1, 0.5);
    },
  },
  {
    // wireframe globe inside the core
    depth: 1.5, speed: 2, scaleGain: 2.4,
    draw(g) {
      globe(g, 98);
    },
  },
  {
    // inner segmented ring
    depth: 1.35, speed: -18, scaleGain: 2.1,
    draw(g) {
      arc(g, 112, 330, 30, 7, 1);
      arc(g, 112, 50, 90, 7, 1);
      arc(g, 112, 140, 170, 7, 1);
      arc(g, 112, 200, 240, 7, 1);
      arc(g, 112, 270, 300, 3, 0.8);
    },
  },
  {
    // core "eye": the speaking pulse is centred on this circle and follows its parallax
    depth: 1.7, speed: 0, scaleGain: 2.8, core: true,
    draw(g) {
      ring(g, 22, 1.5, 0.9);
      el('circle', { r: 6, class: 'fill core-pupil', opacity: 0 }, g);
    },
  },
];

// State colours: the rings, particles and status text fade to a colour per state (theme.mjs stateColors;
// idle, booting and speaking use the main colour, the others are picked in Settings > Profile).
const COLOR_FADE_RATE = 4; // per second: about a third of a second to settle
const BRIGHT_MIX = 0.45; // the bright tone is the colour mixed toward white

// Per-state targets. spin multiplies each layer's base speed.
const STATE = {
  booting:    { spin: 1.6, scale: 0.94, glow: 0.7, parallax: 0.2 },
  idle:       { spin: 0.35, scale: 1.0, glow: 0.75, parallax: 1.0 },
  listening:  { spin: 0.6, scale: 1.02, glow: 0.9, parallax: 1.0 },
  thinking:   { spin: 3.2, scale: 0.93, glow: 1.0, parallax: 0.15 },
  responding: { spin: 1.1, scale: 1.03, glow: 1.0, parallax: 1.6 },
  speaking:   { spin: 0.8, scale: 1.02, glow: 1.0, parallax: 1.4 },
  error:      { spin: 0.1, scale: 0.97, glow: 0.5, parallax: 0.3 },
};

const MAX_PARALLAX_PX = 16;
// Degrees per second for a layer speed of 1 at spin 1. Was 10, which read as frantic.
const ROTATION_DEG_PER_SEC = 2.5;
const THINKING_SCANNER_BOOST = 1.6;
const ENERGY_SPIN_BOOST = 0.8;
const SPRING_STIFFNESS = 90;
const SPRING_DAMPING = 11;
const IDLE_GLANCE_AFTER_MS = 4000;

// Speaking: the voice level drives a core flare, a whole-HUD throb and outward ripples.
const VOICE_ATTACK = 28; // how fast the level rises to a louder syllable (per second)
const VOICE_RELEASE = 7; // how fast it falls back
const VOICE_SCALE = 0.07; // extra scale of the whole HUD at full level
const VOICE_GLOW = 0.7; // extra brightness at full level
const FLARE_MIN_R = 20;
const FLARE_MAX_R = 120;
const RIPPLE_START_R = 40;
const RIPPLE_END_R = 285;
const RIPPLE_LIFE_S = 1.1;
const RIPPLE_COOLDOWN_S = 0.16;
const RIPPLE_ONSET = 0.12; // level jump that counts as a new syllable
const RIPPLE_MIN_LEVEL = 0.18;
const MAX_RIPPLES = 7;

// Independent arcs: each arc also turns on its own, so no two bars keep a fixed spacing.
const MOVER_MIN_SPEED = 3; // degrees per second, on top of the ring's own rotation
const MOVER_MAX_SPEED = 16;
const MOVER_DRIFT = 0.55; // how much each arc's speed swells and slackens over time (0..1)
const MOVER_DRIFT_HZ = [0.04, 0.16]; // how slowly that speed changes
// Arcs blend additively (CSS .blend: mix-blend-mode plus-lighter), so only the part
// where two arcs cross grows brighter. Their own opacity leaves room to brighten.
const ARC_OPACITY_SCALE = 0.72;

// Swinging arcs: a few arcs go back and forth, reversing at random moments.
// Each reversal waits at least SWING_MIN_GAP_S after the last, so 4 reversals
// would need 3 gaps of 3 × 1.7 = 5.1 s: never more than 3 in any 5-second window.
const SWING_EVERY = 4; // every 4th arc swings (plus arcs drawn with swing: true)
const SWING_SPEED = [10, 24]; // degrees per second at full swing
const SWING_MIN_GAP_S = 1.7;
const SWING_MAX_GAP_S = 4.2;
const SWING_EASE = 2.6; // how quickly it slows, stops and turns around (per second)

/** Small deterministic random generator, so the motion looks the same on every start. */
function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

const norm360 = (deg) => ((deg % 360) + 360) % 360;

function approach(current, target, rate, dt) {
  return current + (target - current) * (1 - Math.exp(-rate * dt));
}

export function createHud(svg) {
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const root = el('g', { class: 'hud-root' }, svg);
  el('circle', { r: 300, fill: 'url(#hud-backglow)' }, root); // teal glow behind everything

  const random = seededRandom(1979);
  const layers = LAYERS.map((spec, i) => {
    const g = el('g', { class: 'layer' }, root);
    collectingMovers = spec.fixed ? null : [];
    spec.draw(g);
    // Every arc gets its own speed, direction and slow speed drift.
    const movers = (collectingMovers || []).map((m, k) => ({
      ...m,
      angle: 0,
      speed: (MOVER_MIN_SPEED + random() * (MOVER_MAX_SPEED - MOVER_MIN_SPEED)) * ((i + k) % 2 === 0 ? 1 : -1),
      freq: 2 * Math.PI * (MOVER_DRIFT_HZ[0] + random() * (MOVER_DRIFT_HZ[1] - MOVER_DRIFT_HZ[0])),
      phase: random() * Math.PI * 2,
    }));
    collectingMovers = null;
    // Fixed layers (the top markers) start and stay upright.
    return { ...spec, g, movers, angle: spec.fixed ? 0 : (i * 47) % 360, scale: 1, scaleVel: 0, x: 0, y: 0 };
  });
  const allMovers = layers.flatMap((layer) => layer.movers);
  const coreLayer = layers.find((layer) => layer.core) || null;
  allMovers.forEach((m, n) => {
    if (!m.swing && n % SWING_EVERY !== 1) return;
    m.swing = true;
    m.holder.setAttribute('data-swing', ''); // marks it for inspection; no styling
    m.swingSpeed = SWING_SPEED[0] + random() * (SWING_SPEED[1] - SWING_SPEED[0]);
    m.dir = random() < 0.5 ? 1 : -1;
    m.vel = m.dir * m.swingSpeed;
    m.nextFlip = null; // set on the first frame
  });

  const swingGap = () => SWING_MIN_GAP_S + Math.random() * (SWING_MAX_GAP_S - SWING_MIN_GAP_S);

  /** Turns each arc on its own; overlaps brighten by themselves through additive blending. */
  function updateMovers(t, dt, motion) {
    const pace = 0.7 + 0.3 * spin; // arcs hurry a little when Jarvis is thinking
    for (const m of allMovers) {
      let step;
      if (m.swing) {
        if (m.nextFlip === null) m.nextFlip = t + swingGap();
        if (t >= m.nextFlip) {
          m.dir = -m.dir; // reverse at a random moment, never sooner than SWING_MIN_GAP_S
          m.nextFlip = t + swingGap();
        }
        m.vel = approach(m.vel, m.dir * m.swingSpeed, SWING_EASE, dt); // ease to a stop and turn around
        step = m.vel;
      } else {
        step = m.speed * (1 + MOVER_DRIFT * Math.sin(t * m.freq + m.phase));
      }
      m.angle = norm360(m.angle + step * pace * dt * motion);
      m.holder.setAttribute('transform', `rotate(${m.angle.toFixed(2)})`);
    }
  }
  // Particle rings on the canvas behind the layout; driven from this loop so they share its 30 fps cap and pauses.
  const fx = createParticles(document.getElementById('fx'), svg.closest('.hud-wrap'));
  // State colour: eased in this loop (so it shares the 30 fps cap and the pauses) and written to CSS variables
  // only while it is still moving.
  const statusEl = document.querySelector('.status');
  const tint = stateColors(theme, 'idle');
  let tintKey = '';
  function updateColor(dt) {
    const goal = stateColors(theme, state);
    for (const part of ['rgb', 'accent']) {
      tint[part] = tint[part].map((v, i) => {
        const next = approach(v, goal[part][i], COLOR_FADE_RATE, dt);
        return Math.abs(goal[part][i] - next) < 0.4 ? goal[part][i] : next;
      });
    }
    const rgb = tint.rgb.map(Math.round);
    const accent = tint.accent.map(Math.round);
    const key = `${rgb}|${accent}`;
    if (key === tintKey) return;
    tintKey = key;
    const bright = rgb.map((v) => Math.round(v + (255 - v) * BRIGHT_MIX));
    svg.style.setProperty('--hud-rgb', rgb.join(','));
    svg.style.setProperty('--bright-rgb', bright.join(','));
    svg.style.setProperty('--hud', `rgb(${rgb})`);
    svg.style.setProperty('--hud-bright', `rgb(${bright})`);
    svg.style.setProperty('--accent', `rgb(${accent})`);
    if (statusEl) {
      statusEl.style.setProperty('--bright-rgb', bright.join(','));
      statusEl.style.setProperty('--hud-bright', `rgb(${bright})`);
    }
    if (fx) fx.setTint(rgb);
  }
  const pupil = svg.querySelector('.core-pupil');
  // Drawn under the rings: a soft glow at the core and the ripple circles.
  const voiceLayer = el('g', { class: 'voice-layer' });
  root.insertBefore(voiceLayer, root.firstChild);
  const flare = el('circle', { r: FLARE_MIN_R, fill: 'url(#core-flare-fill)', opacity: 0 }, voiceLayer);
  const ripples = []; // { node, age, strength }

  let voiceTarget = 0; // latest level from the speaker (0..1)
  let voiceLevel = 0; // smoothed
  let lastOnsetLevel = 0;
  let rippleCooldown = 0;

  let state = 'booting';
  let spin = STATE.booting.spin;
  let glow = STATE.booting.glow;
  let energy = 0;
  let mouse = { x: 0, y: 0 };
  const gaze = { x: 0, y: 0 };
  let lastActivity = performance.now();
  let wander = { x: 0, y: 0, until: 0 };
  svg.dataset.state = state;

  window.addEventListener('mousemove', (e) => {
    mouse = {
      x: (e.clientX / window.innerWidth) * 2 - 1,
      y: (e.clientY / window.innerHeight) * 2 - 1,
    };
    lastActivity = performance.now();
  });

  function pulse(strength) {
    // Velocity impulse into every layer's scale spring; inner layers react more.
    layers.forEach((layer, i) => {
      layer.scaleVel += strength * (0.6 + i * 0.12);
    });
  }

  function setState(next) {
    if (!STATE[next] || next === state) return;
    const prev = state;
    state = next;
    svg.dataset.state = next;
    lastActivity = performance.now();
    // Small gestures on transitions give it some personality.
    if (next === 'thinking') pulse(0.9); // "acknowledged"
    if (next === 'responding') pulse(1.4); // "here it comes"
    if (next === 'speaking') pulse(0.8); // takes a breath before talking
    if (prev === 'responding' && next === 'idle') pulse(-0.6); // exhale
    if (next === 'error') pulse(-1.2); // flinch
  }

  function kick(amount = 0.12) {
    energy = Math.min(1, energy + amount);
  }

  /** Jarvis's speech level, 0..1, polled while audio plays; 0 when he stops. */
  function voice(level) {
    voiceTarget = Math.max(0, Math.min(1, Number(level) || 0));
  }

  function spawnRipple(strength) {
    if (ripples.length >= MAX_RIPPLES) ripples.shift().node.remove();
    const node = el('circle', { r: RIPPLE_START_R, class: 'ripple', 'stroke-width': 2 + strength * 4, opacity: 0 }, voiceLayer);
    ripples.push({ node, age: 0, strength });
  }

  function updateVoice(dt, motion) {
    const rate = voiceTarget > voiceLevel ? VOICE_ATTACK : VOICE_RELEASE;
    voiceLevel = approach(voiceLevel, voiceTarget, rate, dt);

    flare.setAttribute('r', (FLARE_MIN_R + voiceLevel * (FLARE_MAX_R - FLARE_MIN_R)).toFixed(1));
    flare.setAttribute('opacity', Math.min(1, voiceLevel * 1.6).toFixed(3));

    // A new syllable: the level jumped up since the last ripple.
    rippleCooldown -= dt;
    lastOnsetLevel = Math.min(lastOnsetLevel, voiceLevel); // tracks the dip between syllables
    if (motion === 1 && rippleCooldown <= 0 && voiceLevel > RIPPLE_MIN_LEVEL && voiceLevel - lastOnsetLevel > RIPPLE_ONSET) {
      spawnRipple(voiceLevel);
      rippleCooldown = RIPPLE_COOLDOWN_S;
      lastOnsetLevel = voiceLevel;
    }

    for (let i = ripples.length - 1; i >= 0; i -= 1) {
      const rp = ripples[i];
      rp.age += dt / RIPPLE_LIFE_S;
      if (rp.age >= 1) {
        rp.node.remove();
        ripples.splice(i, 1);
        continue;
      }
      const eased = 1 - (1 - rp.age) ** 3; // fast out, slow settle
      rp.node.setAttribute('r', (RIPPLE_START_R + eased * (RIPPLE_END_R - RIPPLE_START_R)).toFixed(1));
      rp.node.setAttribute('opacity', ((1 - rp.age) * (0.35 + rp.strength * 0.6)).toFixed(3));
    }

    const throb = 1 + voiceLevel * VOICE_SCALE * motion;
    root.setAttribute('transform', `scale(${throb.toFixed(4)})`);

    // Keep the flare and ripples centred on the core circle as it drifts with parallax.
    if (coreLayer) voiceLayer.setAttribute('transform', `translate(${coreLayer.x.toFixed(2)} ${coreLayer.y.toFixed(2)})`);
  }

  function idleGaze(now) {
    // After a few quiet seconds, glance around on its own.
    if (now - lastActivity < IDLE_GLANCE_AFTER_MS) return mouse;
    if (now > wander.until) {
      wander = {
        x: (Math.random() * 2 - 1) * 0.7,
        y: (Math.random() * 2 - 1) * 0.5,
        until: now + 1800 + Math.random() * 2600,
      };
    }
    return wander;
  }

  function updateLayer(layer, i, target, t, dt, motion, parallax) {
    let speed = layer.speed * spin;
    if (layer.scanner && state === 'thinking') speed *= THINKING_SCANNER_BOOST;
    layer.angle = (layer.angle + speed * dt * motion * ROTATION_DEG_PER_SEC) % 360;

    // Scale: damped spring toward the state's size plus energy swell.
    const breathe = Math.sin(t * 1.3) * 0.01;
    const scaleTarget = target.scale + breathe * (1 + i * 0.2) + energy * 0.05 * layer.scaleGain;
    const force = (scaleTarget - layer.scale) * SPRING_STIFFNESS - layer.scaleVel * SPRING_DAMPING;
    layer.scaleVel += force * dt;
    layer.scale += layer.scaleVel * dt * motion;

    // Parallax: deeper layers follow the gaze further; while responding,
    // energy adds a slow wandering drift so the rings feel alive.
    const drift = state === 'responding' || state === 'speaking' ? energy * 10 * layer.depth : 0;
    const reach = MAX_PARALLAX_PX * layer.depth * parallax;
    const tx = gaze.x * reach + Math.sin(t * 1.7 + i) * drift;
    const ty = gaze.y * reach + Math.sin(t * 2.3 + i * 1.3) * drift * 0.6;
    layer.x = approach(layer.x, tx, 6, dt);
    layer.y = approach(layer.y, ty, 6, dt);

    layer.g.setAttribute(
      'transform',
      `translate(${layer.x.toFixed(2)} ${layer.y.toFixed(2)}) ` +
        `rotate(${layer.angle.toFixed(2)}) scale(${layer.scale.toFixed(4)})`,
    );
  }

  // Frame budget: 30 fps is plenty for slow rings (half the GPU and CPU of 60 or 144 Hz), and nothing is
  // drawn while the window is hidden or minimized, or in focus mode (setPaused).
  const FRAME_MS = 1000 / 30;
  const pausedBy = new Set();
  let running = false;
  let last = performance.now();
  function frame(now) {
    if (pausedBy.size) { running = false; return; }
    if (now - last < FRAME_MS - 2) { requestAnimationFrame(frame); return; }
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const t = now / 1000;
    const target = STATE[state];
    const motion = reducedMotion ? 0.25 : 1;
    const parallax = reducedMotion ? 0 : target.parallax;

    energy *= Math.exp(-dt * 2.2);
    spin = approach(spin, target.spin + energy * ENERGY_SPIN_BOOST, 3, dt);
    glow = approach(glow, target.glow + energy * 0.25 + voiceLevel * VOICE_GLOW, 4, dt);

    const look = state === 'idle' ? idleGaze(now) : mouse;
    const gazeRate = state === 'idle' ? 2.5 : 5;
    gaze.x = approach(gaze.x, look.x, gazeRate, dt);
    gaze.y = approach(gaze.y, look.y, gazeRate, dt);

    updateColor(dt);
    layers.forEach((layer, i) => updateLayer(layer, i, target, t, dt, motion, parallax));
    updateVoice(dt, motion); // after the layers, so the pulse uses the core's current position
    updateMovers(t, dt, motion);
    if (fx) fx.frame(dt, t, voiceLevel, spin, motion);

    // Core pupil lights with energy, and throbs while thinking.
    const pupilGlow = state === 'thinking' ? 0.5 + Math.sin(t * 6) * 0.3 : energy;
    pupil.setAttribute('opacity', Math.max(0, pupilGlow).toFixed(2));

    svg.style.setProperty('--glow', glow.toFixed(3));
    requestAnimationFrame(frame);
  }
  function start() {
    if (running) return;
    running = true;
    last = performance.now();
    requestAnimationFrame(frame);
  }
  start();

  /** Stops (paused = true) or restarts the animation; several reasons can hold it ('focus', 'hidden', 'page'). */
  function setPaused(reason, paused) {
    if (paused) pausedBy.add(reason);
    else pausedBy.delete(reason);
    if (!pausedBy.size) start();
  }

  return { setState, kick, pulse, voice, setPaused };
}
