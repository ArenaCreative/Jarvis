'use strict';

// system_status: how this PC is doing (CPU, memory, disks, graphics card, uptime). Read-only, no
// card. The graphics card comes from nvidia-smi, run with fixed arguments and nothing else.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');

const GB = 1024 ** 3;
const DRIVES = ['C', 'D', 'F']; // the plan's list: a missing drive is simply skipped
const CPU_SAMPLE_MS = 500;
const GPU_TIMEOUT_MS = 5000;
const GPU_QUERY = ['--query-gpu=name,power.draw,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits'];
const GPU_UNAVAILABLE = 'GPU details unavailable';

/** Percent of CPU time not idle between two os.cpus() samples. */
function cpuPercent(before, after) {
  const sum = (cpus, key) => cpus.reduce((total, c) => total + (key ? c.times[key] : Object.values(c.times).reduce((a, b) => a + b, 0)), 0);
  const total = sum(after) - sum(before);
  return total > 0 ? Math.max(0, Math.min(100, Math.round(100 * (1 - (sum(after, 'idle') - sum(before, 'idle')) / total)))) : 0;
}

/** nvidia-smi CSV lines → [{ name, power, util, memUsed, memTotal, temp }]; "[N/A]" and junk become null. */
function parseGpuCsv(text) {
  return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).flatMap((line) => {
    const cells = line.split(',').map((c) => c.trim());
    if (cells.length < 6) return [];
    const num = (v) => (Number.isFinite(Number(v)) && v !== '' ? Number(v) : null);
    const [power, util, memUsed, memTotal, temp] = cells.slice(-5).map(num);
    return [{ name: cells.slice(0, -5).join(', '), power, util, memUsed, memTotal, temp }];
  });
}

function readGpus(spawnImpl = spawn) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl('nvidia-smi', GPU_QUERY, { windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    let out = '';
    const timer = setTimeout(() => { child.kill(); resolve(null); }, GPU_TIMEOUT_MS);
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => { clearTimeout(timer); resolve(null); }); // not installed
    child.on('close', (code) => { clearTimeout(timer); resolve(code === 0 ? parseGpuCsv(out) : null); });
  });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gb = (bytes) => (bytes / GB).toFixed(1);

/** Everything measured, with the sources injectable for tests. */
async function readStatus({ osImpl = os, statfs = fs.statfsSync, gpus = readGpus, wait = sleep } = {}) {
  const before = osImpl.cpus();
  const [after, gpu] = await Promise.all([wait(CPU_SAMPLE_MS).then(() => osImpl.cpus()), gpus()]);
  const disks = DRIVES.flatMap((letter) => {
    try {
      const s = statfs(`${letter}:\\`);
      return [{ letter, free: s.bavail * s.bsize, total: s.blocks * s.bsize }];
    } catch {
      return []; // no such drive
    }
  });
  return { cpu: cpuPercent(before, after), threads: after.length, model: after[0]?.model?.replace(/\s+/g, ' ').trim() || '', total: osImpl.totalmem(), free: osImpl.freemem(), disks, gpu, uptime: osImpl.uptime() };
}

function uptimeText(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return d ? `${d} day${d === 1 ? '' : 's'} ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

function describeStatus(s) {
  const used = s.total - s.free;
  const na = (v, unit) => (v === null ? 'n/a' : `${v}${unit}`);
  const gib = (mib) => (mib === null ? 'n/a' : (mib / 1024).toFixed(1));
  const gpu = s.gpu?.length
    ? s.gpu.map((g) => `${g.name}: ${na(g.util, '%')} busy, ${gib(g.memUsed)} of ${gib(g.memTotal)} GB memory used, `
      + `${na(g.power === null ? null : Math.round(g.power), ' W')}, ${na(g.temp === null ? null : Math.round(g.temp), ' °C')}`).join('; ')
    : GPU_UNAVAILABLE;
  return [
    'PC status (measured just now):',
    `CPU: ${s.cpu}% busy (${s.threads} threads${s.model ? `, ${s.model}` : ''})`,
    `Memory: ${gb(used)} GB used of ${gb(s.total)} GB (${Math.round((100 * used) / s.total)}%)`,
    `Disks: ${s.disks.length ? s.disks.map((d) => `${d.letter}: ${gb(d.free)} GB free of ${gb(d.total)} GB`).join('; ') : 'none found'}`,
    `GPU: ${gpu}`,
    `Uptime: ${uptimeText(s.uptime)}`,
  ].join('\n');
}

const systemTools = {
  system_status: {
    label: () => 'Checking your PC',
    spec: {
      description: 'How this PC is doing right now: CPU load, memory, free disk space, the graphics card (use, memory, power, '
        + 'temperature) and uptime, plus whether the model server, Ollama, VoiceBox and Neo4j are up. Use for "how is my PC doing", '
        + '"how much disk space is left", "is the GPU busy", "are you OK", "status check", "is everything running". Read-only.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const status = describeStatus(await (ctx.systemStatus || readStatus)());
      return ctx.health ? `${status}\n${ctx.health.describe()}` : status;
    },
  },
};

module.exports = { systemTools, readStatus, describeStatus, parseGpuCsv, cpuPercent, readGpus, uptimeText, GPU_QUERY, GPU_UNAVAILABLE };
