// Particle rings around the HUD: two tight, fine rings of teal specks with a gap between them and a
// faint haze beyond, all swirling and bouncing off lumpy band edges. Drawn on one 2D canvas (#fx) that
// sits behind the layout; no blur or glow filters, additive blending only, so it stays cheap on the GPU.
// hud.js calls frame() from its own loop, so it shares the HUD's 30 fps cap and stops with it (focus mode,
// hidden window). Jarvis's voice level makes the rings swell, brighten and jostle on each syllable.

// Radii are in HUD units (the HUD's SVG is 600 wide, outer ring at r 282), scaled to the real HUD size.
// n: specks, a..b: radial band, w: swirl (rad/s at r 300, sign = direction), s: size range (css px),
// bias: >1 packs specks toward the inner edge, amp: edge lumpiness, dim: faint haze specks.
const BANDS = [
  { n: 1300, a: 290, b: 312, w: 0.12, s: [0.7, 1.1], bias: 1.5, amp: 1.0 },
  { n: 380, a: 291, b: 296, w: 0.17, s: [0.7, 1.0], bias: 1.0, amp: 1.3 },
  { n: 1000, a: 326, b: 346, w: -0.09, s: [0.7, 1.1], bias: 1.6, amp: 1.0 },
  { n: 360, a: 331, b: 338, w: -0.13, s: [0.7, 1.0], bias: 1.0, amp: 1.2 },
  { n: 650, a: 314, b: 368, w: -0.03, s: [0.6, 0.9], bias: 1.8, amp: 1.2, dim: true },
];
const ALPHAS = [0.3, 0.48, 0.72, 1];
// Specks are the state colour; the brighter ones are the same hue mixed toward white (see setTint).
let colors = ['34,196,206', '34,196,206', '80,225,230', '170,245,248'];
const mixWhite = (c, t) => c.map((v) => Math.round(v + (255 - v) * t)).join(',');
const HUD_UNITS = 600; // SVG viewBox width
const MAX_RADIUS = 368 + 12 + 16; // outermost band edge, lumpiness and the voice swell
const BEAT_EVERY_S = 3.6;
const MAX_DPR = 1.5;
const VOICE_SWELL = 16; // HUD units, at full voice level, outer edge
const VOICE_BRIGHT = 0.6;

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let x = Math.imul(s ^ (s >>> 15), 1 | s);
    x ^= x + Math.imul(x ^ (x >>> 7), 61 | x);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * @param {HTMLCanvasElement | null} canvas full-layout canvas behind the content
 * @param {Element | null} anchor the element the HUD fills (.hud-wrap); the rings centre on it
 * @returns {{ frame: (dt: number, t: number, voice: number, spin: number, motion: number) => void, setTint: (rgb: number[]) => void } | null}
 */
export function createParticles(canvas, anchor) {
  if (!canvas || !anchor || !canvas.getContext) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const random = seededRandom(11);
  const total = BANDS.reduce((sum, b) => sum + b.n, 0);
  const ang = new Float32Array(total);
  const rad = new Float32Array(total);
  const vr = new Float32Array(total);
  const wj = new Float32Array(total);
  const ph = new Float32Array(total);
  const size = new Float32Array(total);
  const quality = new Uint8Array(total);
  const band = new Uint8Array(total);
  let i = 0;
  BANDS.forEach((bd, bi) => {
    for (let n = 0; n < bd.n; n += 1, i += 1) {
      ang[i] = random() * Math.PI * 2;
      rad[i] = bd.a + Math.pow(random(), bd.bias) * (bd.b - bd.a);
      vr[i] = (random() < 0.5 ? -1 : 1) * (1.5 + random() * 5);
      wj[i] = 0.7 + random() * 0.6;
      ph[i] = random() * Math.PI * 2;
      size[i] = 1 + (bd.s[0] + random() * (bd.s[1] - bd.s[0])) * 0.5;
      quality[i] = bd.dim ? (random() < 0.8 ? 0 : 1) : (random() < 0.45 ? 1 : random() < 0.7 ? 2 : 3);
      band[i] = bi;
    }
  });

  // Layout: where the HUD's centre is inside the canvas, and its scale. Re-measured on resize only.
  let width = 0;
  let height = 0;
  let dpr = 1;
  let cx = 0;
  let cy = 0;
  let k = 1;
  function measure() {
    const c = canvas.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    if (!c.width || !a.width) return;
    dpr = Math.min(window.devicePixelRatio || 1, MAX_DPR);
    if (c.width !== width || c.height !== height) {
      width = c.width;
      height = c.height;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    cx = a.left + a.width / 2 - c.left;
    cy = a.top + a.height / 2 - c.top;
    k = a.width / HUD_UNITS;
  }
  const observer = new ResizeObserver(measure);
  observer.observe(canvas);
  observer.observe(anchor);
  window.addEventListener('resize', measure);
  measure();

  let beat = 0;
  let lastLevel = 0;

  function frame(dt, t, voice, spin, motion) {
    if (!width) { measure(); if (!width) return; }
    const m = motion || 1;
    const speed = Math.min(2, 0.85 + 0.35 * spin);
    const step = dt * m;
    beat += step;
    const doBeat = beat > BEAT_EVERY_S;
    if (doBeat) beat = 0;
    // A syllable (the level jumped): jostle a share of the specks outward or inward.
    const onset = voice - lastLevel > 0.08;
    lastLevel = voice;

    const breathe = Math.sin(t * 0.9) * 2.2;
    const out = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];
    for (let p = 0; p < total; p += 1) {
      const bd = BANDS[band[p]];
      if (doBeat) vr[p] += (vr[p] < 0 ? -1 : 1) * (4 + random() * 5);
      if (onset && random() < 0.5) vr[p] += (vr[p] < 0 ? -1 : 1) * (3 + voice * 5);
      ang[p] += bd.w * wj[p] * step * speed * (300 / rad[p]) * (1 + Math.sin(t * 0.5 + ph[p]) * 0.25);
      rad[p] += vr[p] * step * speed;
      const a = ang[p];
      const wob = (Math.sin(a * 3 + t * 0.55) * 5 + Math.sin(a * 5 - t * 0.35) * 3 + Math.sin(a * 8 + t * 0.9) * 1.5) * bd.amp + breathe;
      const lo = bd.a + wob;
      const hi = bd.b + wob;
      if (rad[p] < lo) { rad[p] = lo; vr[p] = Math.abs(vr[p]); } else if (rad[p] > hi) { rad[p] = hi; vr[p] = -Math.abs(vr[p]); }
      if (Math.abs(vr[p]) < 1.5) vr[p] += (vr[p] < 0 ? -1 : 1) * step * 3;
      if (vr[p] > 12) vr[p] = 12; else if (vr[p] < -12) vr[p] = -12;
      const r = (rad[p] + (voice * VOICE_SWELL * (rad[p] - 285)) / 40) * k;
      const s = size[p];
      out[quality[p]].rect(cx + Math.cos(a) * r - s / 2, cy + Math.sin(a) * r - s / 2, s, s);
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const reach = MAX_RADIUS * k;
    ctx.clearRect(cx - reach, cy - reach, reach * 2, reach * 2);
    ctx.globalCompositeOperation = 'lighter'; // overlapping specks add up, so density reads as haze
    for (let q = 0; q < 4; q += 1) {
      ctx.fillStyle = `rgba(${colors[q]},${Math.min(1, ALPHAS[q] * (1 + voice * VOICE_BRIGHT)).toFixed(3)})`;
      ctx.fill(out[q]);
    }
  }

  /** Tints the specks to the HUD's state colour (rgb array). */
  function setTint(rgb) {
    colors = [rgb.join(','), rgb.join(','), mixWhite(rgb, 0.35), mixWhite(rgb, 0.7)];
  }

  return { frame, setTint };
}
