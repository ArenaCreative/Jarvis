import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.JARVIS_EXE = 'C:\\nonexistent-jarvis-for-tests\\jarvis.exe'; // web tools never run in tests
const { morningGreeting, createBriefDay } = require('../src/main/daily-brief.js');
const { runAgent, systemPrompt } = require('../src/main/agent.js');
const { runTool, TOOL_SPECS } = require('../src/main/tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');
const { parseGpuCsv, cpuPercent, readGpus, readStatus, describeStatus, uptimeText, GPU_QUERY, GPU_UNAVAILABLE } = require('../src/main/system-tools.js');

// ---------- B2: the first "good morning" of the day ----------

test('only a message that is entirely a morning greeting matches', () => {
  for (const yes of ['good morning', 'Good morning!', 'morning', 'Morning Jarvis', 'hey Jarvis good morning', 'Jarvis, good morning.',
    'Good morning, Jarvis!', 'hello jarvis, good morning sir', '  GOOD MORNING  ']) {
    assert.equal(morningGreeting(yes), true, yes);
  }
  for (const no of ['good morning, add milk to my list', 'good morning what is the weather', 'good evening', 'hey jarvis', 'jarvis',
    'morning routine tips', 'good mornings', 'it is a good morning', '', undefined]) {
    assert.equal(morningGreeting(no), false, String(no));
  }
});

test('the brief runs once per local day, and a new day runs it again', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'brief-day-')), 'nested', 'brief-day.json');
  let now = new Date(2026, 11, 1, 8, 30);
  const day = createBriefDay(file, { now: () => now });
  assert.equal(day.due(), true, 'never run');
  day.mark();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { day: '2026-12-01' });
  now = new Date(2026, 11, 1, 23, 59);
  assert.equal(day.due(), false, 'later the same day');
  assert.equal(createBriefDay(file, { now: () => now }).due(), false, 'also after a restart');
  now = new Date(2026, 11, 2, 0, 1);
  assert.equal(day.due(), true, 'the next day');
  fs.writeFileSync(file, '{not json');
  assert.equal(day.due(), true, 'a broken file counts as never run');
});

function fakeModel() {
  const requests = [];
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        requests.push(JSON.parse(body));
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Good morning. Here is your brief.' } }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

test('the first greeting runs the daily brief and hands the result to the model; the second is an ordinary chat', async () => {
  const { server, requests, baseUrl } = await fakeModel();
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'brief-day-')), 'brief-day.json');
  const toolContext = {
    briefDay: createBriefDay(file),
    inboxBrief: async () => ({ scanned: 12, items: [] }),
    calendar: { status: async () => ({ connected: false }) },
  };
  try {
    const ask = async (content) => {
      const events = [];
      await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content }], onEvent: (e) => events.push(e), toolContext });
      return events;
    };
    const first = await ask('Good morning');
    const tools = first.filter((e) => e.kind === 'tool').map((e) => `${e.name}:${e.status}`);
    assert.deepEqual(tools, ['daily_brief:start', 'daily_brief:done']);
    const sent = requests[0].messages;
    const call = sent.find((m) => m.tool_calls);
    assert.equal(call.tool_calls[0].function.name, 'daily_brief');
    const result = sent.find((m) => m.role === 'tool');
    assert.equal(result.tool_call_id, call.tool_calls[0].id);
    assert.match(result.content, /Gmail/i);
    assert.match(result.content, /not connected|unavailable/i, 'a part that is not connected is said plainly');
    assert.ok(first.some((e) => e.kind === 'content' && /your brief/.test(e.text)));

    const second = await ask('good morning');
    assert.equal(second.some((e) => e.kind === 'tool'), false, 'only once a day');
    assert.equal(requests.at(-1).messages.some((m) => m.role === 'tool'), false);

    fs.rmSync(file);
    await ask('Good morning, add milk to my list');
    assert.equal(requests.at(-1).messages.some((m) => m.role === 'tool'), false, 'a greeting with a request goes to the model as usual');
    assert.equal(fs.existsSync(file), false, 'and does not use up the day');
  } finally {
    server.close();
  }
});

// ---------- C1: PC status ----------

test('nvidia-smi lines are parsed, including a name with a comma and unavailable values', () => {
  assert.deepEqual(parseGpuCsv('NVIDIA GeForce RTX 5080, 45.31, 8, 3100, 16303, 41\r\nGPU, with comma, [N/A], 0, 10, 20, [N/A]\n\nshort, line\n'), [
    { name: 'NVIDIA GeForce RTX 5080', power: 45.31, util: 8, memUsed: 3100, memTotal: 16303, temp: 41 },
    { name: 'GPU, with comma', power: null, util: 0, memUsed: 10, memTotal: 20, temp: null },
  ]);
  assert.deepEqual(parseGpuCsv(''), []);
  assert.deepEqual(GPU_QUERY, ['--query-gpu=name,power.draw,utilization.gpu,memory.used,memory.total,temperature.gpu', '--format=csv,noheader,nounits']);
});

function fakeSmi({ error, code = 0, out = '' } = {}) {
  return (command, args) => {
    assert.equal(command, 'nvidia-smi');
    assert.deepEqual(args, GPU_QUERY, 'fixed arguments only');
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (error) return child.emit('error', error);
      child.stdout.emit('data', out);
      return child.emit('close', code);
    });
    return child;
  };
}

test('a missing or failing nvidia-smi means no GPU details, never an error', async () => {
  assert.equal(await readGpus(fakeSmi({ error: new Error('ENOENT') })), null);
  assert.equal(await readGpus(fakeSmi({ code: 9 })), null);
  assert.equal(await readGpus(() => { throw new Error('spawn failed'); }), null);
  assert.equal((await readGpus(fakeSmi({ out: 'A, 1, 2, 3, 4, 5\n' })))[0].name, 'A');
});

test('CPU percent comes from idle time between two samples', () => {
  const sample = (idle, busy) => [{ times: { user: busy, sys: 0, idle, irq: 0, nice: 0 } }, { times: { user: busy, sys: 0, idle, irq: 0, nice: 0 } }];
  assert.equal(cpuPercent(sample(100, 100), sample(190, 110)), 10);
  assert.equal(cpuPercent(sample(100, 100), sample(100, 100)), 0, 'no time passed');
});

test('the status is measured from injected sources; missing drives are skipped', async () => {
  const cpus = (t) => [{ model: 'Test  CPU', times: { user: t, sys: 0, idle: t, irq: 0, nice: 0 } }, { model: 'Test CPU', times: { user: t, sys: 0, idle: t, irq: 0, nice: 0 } }];
  const calls = [];
  const osImpl = { cpus: () => cpus(calls.push(1) === 1 ? 0 : 50), totalmem: () => 64 * 1024 ** 3, freemem: () => 40 * 1024 ** 3, uptime: () => 3 * 86400 + 4 * 3600 + 5 };
  const statfs = (root) => {
    if (root === 'D:\\') throw new Error('ENOENT');
    return { bavail: 100, blocks: 400, bsize: 1024 ** 3 };
  };
  const status = await readStatus({ osImpl, statfs, gpus: async () => null, wait: async () => {} });
  assert.deepEqual(status.disks.map((d) => d.letter), ['C', 'F']);
  assert.equal(status.threads, 2);
  assert.equal(status.model, 'Test CPU');
  assert.equal(status.cpu, 50, 'half of the time between the samples was idle');
  assert.equal(cpuPercent([{ times: { idle: 100, user: 0 } }], [{ times: { idle: 50, user: 0 } }]), 0, 'a counter that went backwards is clamped');
  const text = describeStatus({ ...status, gpu: [{ name: 'RTX', power: 45.3, util: 8, memUsed: 3072, memTotal: 16384, temp: 41 }] });
  assert.match(text, /CPU: \d+% busy \(2 threads, Test CPU\)/);
  assert.match(text, /Memory: 24\.0 GB used of 64\.0 GB \(38%\)/);
  assert.match(text, /Disks: C: 100\.0 GB free of 400\.0 GB; F: 100\.0 GB free of 400\.0 GB/);
  assert.match(text, /GPU: RTX: 8% busy, 3\.0 of 16\.0 GB memory used, 45 W, 41 °C/);
  assert.match(text, /Uptime: 3 days 4 h/);
  assert.match(describeStatus({ ...status, gpu: null }), new RegExp(`GPU: ${GPU_UNAVAILABLE}`));
  assert.match(describeStatus({ ...status, gpu: [{ name: 'X', power: null, util: null, memUsed: null, memTotal: null, temp: null }] }), /X: n\/a busy, n\/a of n\/a GB memory used, n\/a, n\/a/);
  assert.equal(uptimeText(90 * 60), '1 h 30 min');
  assert.equal(uptimeText(5 * 60), '5 min');
  assert.doesNotMatch(text, /!/);
});

test('system_status is a plain read-only tool, in the prompt, without a card', async () => {
  const cards = [];
  const result = await runTool('system_status', {}, {
    proposeAction: (card) => cards.push(card),
    systemStatus: async () => ({ cpu: 5, threads: 4, model: '', total: 8 * 1024 ** 3, free: 4 * 1024 ** 3, disks: [], gpu: [], uptime: 60 }),
  }).then((r) => r.result);
  assert.match(result, /^PC status/);
  assert.match(result, /Disks: none found/);
  assert.match(result, /GPU: GPU details unavailable/);
  assert.equal(cards.length, 0);
  assert.ok(TOOL_SPECS.some((t) => t.function.name === 'system_status'));
  assert.equal(PRIVATE_TOOLS.has('system_status'), false, 'machine facts do not block web tools');
  assert.match(systemPrompt(), /system_status/);
});
