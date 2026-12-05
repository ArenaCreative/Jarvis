// Performance overlay: shows what main pushes on jarvis:perf once a second. Text only (textContent).
// fps / fpsLow are null until PresentMon is wired up (G3), which shows the dashes.

const $ = (id) => document.getElementById(id);
const DASH = '—';
const HOT_C = 85;
const BUSY_PCT = 95;

function setText(id, text, warn = false) {
  const node = $(id);
  node.textContent = text;
  node.classList.toggle('warn', warn);
}

function draw(stats) {
  const gpu = stats.gpu;
  setText('p-fps', stats.fps === null ? DASH : String(Math.round(stats.fps)));
  setText('p-low', stats.fpsLow === null ? '' : `1% ${Math.round(stats.fpsLow)}`);
  setText('p-cpu', `${stats.cpu}%`, stats.cpu >= BUSY_PCT);
  setText('p-ram', `${stats.ramGb.toFixed(1)} GB`);
  if (!gpu) {
    setText('p-gpu', 'GPU n/a');
    setText('p-vram', DASH);
    return;
  }
  const part = (v, unit) => (v === null ? 'n/a' : `${v}${unit}`);
  setText('p-gpu', `${part(gpu.util, '%')}  ${part(gpu.watts, ' W')}  ${part(gpu.tempC, '°C')}`, gpu.tempC >= HOT_C);
  setText('p-vram', gpu.vramGb === null ? 'n/a' : `${gpu.vramGb.toFixed(1)} / ${gpu.vramTotalGb === null ? '?' : gpu.vramTotalGb.toFixed(1)} GB`);
}

window.jarvisPerf.onStats(draw);
