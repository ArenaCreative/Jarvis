// Line icons for the weather card and its 3-day forecast. Constant markup (no data from outside),
// drawn in the card's teal by CSS (.wxi / .fc-ico), so they need no inline styles.

const ray = (cx, cy, r0, r1, i) => {
  const a = (i * Math.PI) / 4;
  const f = (n) => n.toFixed(1);
  return `M${f(cx + r0 * Math.sin(a))} ${f(cy - r0 * Math.cos(a))}L${f(cx + r1 * Math.sin(a))} ${f(cy - r1 * Math.cos(a))}`;
};
const rays = (cx, cy, r0, r1) => [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ray(cx, cy, r0, r1, i)).join('');

const CLOUD = 'M14 37a7 7 0 0 1-1-13.9A11 11 0 0 1 34 20.6 8.2 8.2 0 0 1 35 37Z';
const CLOUD_UP = `<path transform="translate(0 -6)" d="${CLOUD}"/>`;

export const ICONS = {
  sun: `<circle cx="24" cy="24" r="8"/><path d="${rays(24, 24, 12.5, 18)}"/>`,
  partly: `<circle cx="16" cy="15" r="5.5"/><path d="${rays(16, 15, 9, 12.5)}"/><path class="occ" transform="translate(8 8) scale(.8)" d="${CLOUD}"/>`,
  cloud: `<path d="${CLOUD}"/>`,
  rain: `${CLOUD_UP}<path d="M17 36l-2.5 6M25 36l-2.5 6M33 36l-2.5 6"/>`,
  snow: `${CLOUD_UP}<path d="M16 37v6M13.4 38.5l5.2 3M13.4 41.5l5.2-3M26 37v6M23.4 38.5l5.2 3M23.4 41.5l5.2-3M36 37v6M33.4 38.5l5.2 3M33.4 41.5l5.2-3"/>`,
  storm: `${CLOUD_UP}<path d="M26 33l-5 8h6l-4 7"/>`,
};

/** Open-Meteo WMO weather code → icon name. Clear is always the sun. */
export function iconName(code) {
  if (code === 0) return 'sun';
  if (code === 1 || code === 2) return 'partly';
  if (code >= 95) return 'storm';
  if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
  if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
  return 'cloud';
}

/** Fills an <svg viewBox="0 0 48 48"> with the icon for a weather code. */
export function drawWeatherIcon(svg, code, label = '') {
  svg.innerHTML = ICONS[iconName(code)];
  svg.setAttribute('aria-label', label);
}
