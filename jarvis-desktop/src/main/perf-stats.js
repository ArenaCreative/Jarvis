'use strict';

// Performance sampler for the performance overlay (G2 of docs/plans/2026-12-01-gaming-mode.md).
// Runs ONLY while the overlay is visible: start() on show, stop() on hide kills the nvidia-smi child.
// CPU and RAM come from os, once a second; the GPU from ONE long-running `nvidia-smi -lms 1000`
// (never a new process per sample). Pushes { fps, fpsLow, cpu, ramGb, gpu } each second; fps and
// fpsLow come from presentmon.js and are null when no game is being measured.

const { spawn } = require('node:child_process');
const os = require('node:os');
const { cpuPercent } = require('./system-tools');

const GB = 1024 ** 3;
const TICK_MS = 1000;
const GPU_RETRY_MS = 60_000;
const GPU_ARGS = ['--query-gpu=utilization.gpu,power.draw,temperature.gpu,memory.used,memory.total', '--format=csv,noheader,nounits', '-lms', '1000'];

/** One `-lms` CSV line (util, watts, °C, MiB used, MiB total) → { util, watts, tempC, vramGb, vramTotalGb }; "[N/A]" → null. */
function parseGpuLine(line) {
  const cells = String(line).split(',').map((c) => c.trim());
  if (cells.length !== 5) return null;
  const num = (v) => (v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
  const [util, watts, tempC, used, total] = cells.map(num);
  const gib = (mib) => (mib === null ? null : Math.round((mib / 1024) * 10) / 10);
  return { util, watts: watts === null ? null : Math.round(watts), tempC, vramGb: gib(used), vramTotalGb: gib(total) };
}

/** Splits chunks of text into whole lines; a partial last line waits for the next chunk. */
function createLineBuffer(onLine) {
  let rest = '';
  return (chunk) => {
    rest += chunk;
    let i;
    while ((i = rest.indexOf('\n')) >= 0) {
      const line = rest.slice(0, i).trim();
      rest = rest.slice(i + 1);
      if (line) onLine(line);
    }
  };
}

/** @param {{ push: (payload: object) => void, presentMon?: { start(): void, stop(): void, read(): { fps: number|null, fpsLow: number|null } }, spawnImpl?: Function, osImpl?: object, tickMs?: number, retryMs?: number }} deps */
function createPerfStats({ push, presentMon, spawnImpl = spawn, osImpl = os, tickMs = TICK_MS, retryMs = GPU_RETRY_MS }) {
  let timer = null;
  let child = null;
  let retry = null;
  let running = false;
  let gpu = null;
  let before = null;

  function startGpu() {
    let mine;
    try {
      mine = spawnImpl('nvidia-smi', GPU_ARGS, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      gpu = null;
      scheduleRetry();
      return;
    }
    child = mine;
    mine.stdout.on('data', createLineBuffer((line) => { gpu = parseGpuLine(line) || gpu; }));
    const gone = () => {
      if (child !== mine) return;
      child = null;
      gpu = null; // "GPU n/a"
      scheduleRetry();
    };
    mine.on('error', gone);
    mine.on('exit', gone);
  }

  function scheduleRetry() {
    if (!running || retry) return;
    retry = setTimeout(() => { retry = null; if (running && !child) startGpu(); }, retryMs);
  }

  function tick() {
    const after = osImpl.cpus();
    const cpu = cpuPercent(before, after);
    before = after;
    const { fps, fpsLow } = presentMon ? presentMon.read() : { fps: null, fpsLow: null };
    push({ fps: fps === null ? null : Math.round(fps), fpsLow: fpsLow === null ? null : Math.round(fpsLow), cpu, ramGb: Math.round(((osImpl.totalmem() - osImpl.freemem()) / GB) * 10) / 10, gpu });
  }

  return {
    start() {
      if (running) return;
      running = true;
      before = osImpl.cpus();
      startGpu();
      presentMon?.start();
      timer = setInterval(tick, tickMs);
    },
    /** Stops sampling and kills the nvidia-smi child. */
    stop() {
      running = false;
      clearInterval(timer);
      clearTimeout(retry);
      timer = null;
      retry = null;
      presentMon?.stop();
      const c = child;
      child = null;
      c?.kill();
      gpu = null;
    },
    isRunning: () => running,
  };
}

module.exports = { createPerfStats, parseGpuLine, createLineBuffer, GPU_ARGS };
