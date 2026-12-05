import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
process.env.JARVIS_EXE = 'C:\\nonexistent-jarvis-for-tests\\jarvis.exe'; // agent tests never search the real web
const { createHealth, healthTools, serviceForError, tcpOpen, QUIET_MS } = require('../src/main/health.js');
const { systemTools } = require('../src/main/system-tools.js');
const { runAgent } = require('../src/main/agent.js');
const { plainScriptError, NEO4J_OFF_TEXT } = require('../src/main/knowledge.js');

const MINUTE = 60_000;
const OLLAMA_DIR = 'C:\\Users\\me\\AppData\\Local\\Programs\\Ollama';

/** One fake PC: a clock, which services answer, the process list, and everything that was started. */
function world(over = {}) {
  const w = {
    t: 10_000_000,
    up: { model: true, ollama: true, voicebox: true, neo4j: true },
    notices: [],
    ensureCalls: 0,
    stopCalls: 0,
    serverComesUp: true,
    gaming: [],
    tasklist: '"explorer.exe","100"\r\n',
    where: `${OLLAMA_DIR}\\ollama.exe\r\n`,
    launches: [],
    commands: [],
    settings: {},
    launchedApps: [],
    sockets: [],
    log: '',
    ollamaStartsOnLaunch: true,
    ...over,
  };
  const answer = (service) => {
    if (!w.up[service]) throw new TypeError('fetch failed');
    return { ok: true };
  };
  const deps = {
    baseUrl: 'http://model.test',
    voiceboxUrl: 'http://voicebox.test',
    readSettings: () => w.settings,
    games: { running: () => w.gaming },
    ensureServer: async () => {
      w.ensureCalls += 1;
      if (!w.serverComesUp) throw new Error('jarvis serve exited with code 1');
      w.up.model = true;
    },
    stopServer: () => { w.stopCalls += 1; },
    notify: (text, extra) => w.notices.push({ text, ...extra }),
    launchApp: async (name) => { w.launchedApps.push(name); },
    logFile: 'health.log',
    readFile: () => { if (!w.log) throw new Error('missing'); return w.log; },
    writeFile: (_file, text) => { w.log = text; },
    exists: () => true,
    now: () => w.t,
    wait: (ms) => {
      if (ms >= MINUTE) return new Promise(() => {}); // the 60 s guard never fires in a fake world
      w.t += ms;
      return Promise.resolve();
    },
    fetchImpl: async (url) => {
      if (url.includes('model.test')) return answer('model');
      if (url.includes('11434')) return answer('ollama');
      if (url.includes('voicebox.test')) return answer('voicebox');
      throw new Error(`unexpected url ${url}`);
    },
    connect: () => {
      const socket = new EventEmitter();
      socket.destroyed = 0;
      socket.destroy = () => { socket.destroyed += 1; };
      w.sockets.push(socket);
      setImmediate(() => socket.emit(w.up.neo4j ? 'connect' : 'error', new Error('refused')));
      return socket;
    },
    spawnImpl: (command, args, options) => {
      w.commands.push({ command, args });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.unref = () => {};
      child.kill = () => {};
      if (command === 'tasklist' || command === 'where.exe') {
        setImmediate(() => { child.stdout.emit('data', command === 'tasklist' ? w.tasklist : w.where); child.emit('close', 0); });
      } else {
        w.launches.push({ command, args, options });
        if (w.ollamaStartsOnLaunch) w.up.ollama = true;
      }
      return child;
    },
  };
  const health = createHealth(deps);
  const afterQuiet = () => { w.t += QUIET_MS + 1; };
  const tick = async () => { await health.tick(); await health.idle(); };
  const texts = () => w.notices.map((n) => n.text);
  return { w, health, afterQuiet, tick, texts };
}

test('state machine: 2 failures go down, 1 success comes up, notices only on a change', async () => {
  const { w, afterQuiet, tick, texts } = world();
  afterQuiet();
  await tick();
  w.up.voicebox = false;
  await tick();
  assert.deepEqual(texts(), [], 'one failed check is a blip');
  await tick();
  assert.deepEqual(texts(), ["VoiceBox stopped, so I can't speak right now. Text replies still work."]);
  assert.equal(w.notices[0].action, 'voicebox', 'the notice carries the Start VoiceBox button');
  await tick();
  await tick();
  assert.equal(w.notices.length, 1, 'still down: nothing new');
  w.up.voicebox = true;
  await tick();
  await tick();
  assert.deepEqual(texts().slice(1), ['VoiceBox is back.']);
  assert.equal(w.notices.length, 2);
});

test('Neo4j down: plain notice with the Neo4j button, no restart', async () => {
  const { w, afterQuiet, tick, texts } = world();
  afterQuiet();
  w.up.neo4j = false;
  await tick();
  await tick();
  assert.equal(texts()[0], "The knowledge graph (Neo4j) is off; I can't search your files or email history until it's started.");
  assert.equal(w.notices[0].action, 'neo4j');
  assert.equal(w.launches.length + w.ensureCalls, 0, 'nothing was started');
});

test('quiet start: no notices in the first 3 minutes, a recovery in that time is silent, a still-down service is announced afterwards', async () => {
  const { w, health, afterQuiet, tick, texts } = world();
  w.up.voicebox = false;
  await tick();
  await tick();
  await tick();
  assert.deepEqual(texts(), [], 'quiet after start');
  w.up.voicebox = true;
  await tick();
  assert.deepEqual(texts(), [], 'coming back inside the quiet time says nothing');

  w.up.neo4j = false;
  await tick();
  await tick();
  afterQuiet();
  await tick();
  assert.equal(texts().length, 1, 'announced once the quiet time is over');

  health.resume(); // the PC woke up
  w.up.voicebox = false;
  await tick();
  await tick();
  assert.equal(texts().length, 1, 'quiet again after the PC wakes');
  w.t += QUIET_MS + 1;
  await tick();
  assert.match(texts()[1], /VoiceBox stopped/);
});

test('model server: restarts through ensureServer, says so, and says when it is back', async () => {
  const { w, afterQuiet, tick, texts } = world();
  afterQuiet();
  w.up.model = false;
  await tick();
  await tick();
  assert.equal(w.ensureCalls, 1);
  assert.equal(w.stopCalls, 1, 'our own hung server is stopped first');
  assert.deepEqual(texts(), ['The model server stopped; I am restarting it.', 'The model server is back.']);
});

test('restart cap: 3 attempts an hour, then one "keeps stopping" notice and no more tries', async () => {
  const { w, afterQuiet, tick, texts } = world({ serverComesUp: false });
  afterQuiet();
  w.up.model = false;
  for (let i = 0; i < 8; i += 1) {
    await tick();
    w.t += 2 * MINUTE + 1; // past the cooldown between attempts
  }
  assert.equal(w.ensureCalls, 3);
  assert.equal(texts().filter((t) => /keeps stopping\. Check the Jarvis log\./.test(t)).length, 1);
  w.t += 61 * MINUTE; // an hour later the cap has room again
  await tick();
  assert.equal(w.ensureCalls, 4);
});

test('Ollama: with no Ollama process the tray app is launched, path from where.exe, fixed arguments', async () => {
  const { w, afterQuiet, tick, texts } = world();
  afterQuiet();
  w.up.ollama = false;
  await tick();
  await tick();
  assert.equal(w.launches.length, 1);
  assert.equal(w.launches[0].command, path.join(OLLAMA_DIR, 'ollama app.exe'));
  assert.deepEqual(w.launches[0].args, []);
  assert.equal(w.launches[0].options.detached, true);
  assert.deepEqual(w.commands.find((c) => c.command === 'where.exe').args, ['ollama']);
  assert.deepEqual(w.commands.find((c) => c.command === 'tasklist').args, ['/NH', '/FO', 'CSV']);
  assert.deepEqual(texts(), ['Ollama stopped; I am restarting it.', 'Ollama is back.']);
});

test('Ollama: when its app or server process runs but the API is silent, only a notice (no launch)', async () => {
  for (const tasklist of ['"ollama app.exe","4242"\r\n', '"ollama.exe","77"\r\n']) {
    const { w, afterQuiet, tick, texts } = world({ tasklist });
    afterQuiet();
    w.up.ollama = false;
    await tick();
    await tick();
    assert.equal(w.launches.length, 0, tasklist);
    assert.deepEqual(texts(), ['Ollama is running but not answering. Quit it from the tray and start it again.']);
  }
});

test('Ollama: the path comes from settings.json or where.exe, never the model; a bad setting launches nothing', async () => {
  const good = world({ settings: { ollamaAppPath: 'D:\\Apps\\Ollama\\ollama app.exe' } });
  good.afterQuiet();
  good.w.up.ollama = false;
  const result = await good.health.restartByRequest('ollama');
  assert.match(result, /Restarted the Ollama/);
  assert.equal(good.w.launches[0].command, 'D:\\Apps\\Ollama\\ollama app.exe');
  assert.equal(good.w.commands.some((c) => c.command === 'where.exe'), false, 'the setting wins');

  const bad = world({ settings: { ollamaAppPath: 'C:\\Windows\\System32\\cmd.bat' } });
  bad.afterQuiet();
  bad.w.up.ollama = false;
  await bad.tick();
  await bad.tick();
  assert.equal(bad.w.launches.length, 0);
  assert.match(bad.texts()[0], /can't find its app/);

  // The tool takes a service name only; a path in the arguments is ignored.
  const tool = world();
  tool.afterQuiet();
  tool.w.up.ollama = false;
  await healthTools.restart_service.run({ service: 'ollama', path: 'C:\\evil.exe', args: ['/c', 'calc'] }, { health: tool.health });
  assert.equal(tool.w.launches[0].command, path.join(OLLAMA_DIR, 'ollama app.exe'));
});

test('gaming: nothing is restarted while a game runs, only a notice', async () => {
  const { w, health, afterQuiet, tick, texts } = world({ gaming: ['Wow.exe'] });
  afterQuiet();
  w.up.model = false;
  w.up.ollama = false;
  await tick();
  await tick();
  assert.equal(w.ensureCalls + w.launches.length, 0);
  assert.equal(texts().length, 2);
  assert.ok(texts().every((t) => /A game is running/.test(t)));
  const now = await health.checkNow('model server');
  assert.equal(now.up, false);
  assert.match(now.message, /a game is running/);
  assert.match(await health.restartByRequest('model server'), /Did not restart the model server: a game is running/);
  assert.equal(w.ensureCalls, 0);
});

test('VoiceBox and Neo4j are never restarted, by the watchdog or the tool', async () => {
  const { w, health, afterQuiet, tick } = world();
  afterQuiet();
  w.up.voicebox = false;
  w.up.neo4j = false;
  for (let i = 0; i < 5; i += 1) { await tick(); w.t += 3 * MINUTE; }
  assert.equal(w.ensureCalls + w.launches.length + w.launchedApps.length, 0);
  assert.deepEqual(await health.restart('voicebox'), { ok: false, attempted: false, reason: 'not allowed' });
  assert.match(await healthTools.restart_service.run({ service: 'neo4j' }, { health }), /Only the model server and Ollama/);
  assert.match(await healthTools.restart_service.run({ service: 'voicebox' }, { health }), /Only the model server and Ollama/);
  assert.deepEqual(healthTools.restart_service.spec.parameters.properties.service.enum, ['model server', 'ollama']);
});

test('notice buttons open the app by a fixed name through the launcher, nothing else', async () => {
  const { w, health } = world();
  await health.launchButton('voicebox');
  await health.launchButton('neo4j');
  assert.deepEqual(w.launchedApps, ['VoiceBox', 'Neo4j Desktop']);
  await assert.rejects(() => health.launchButton('C:\\Windows\\System32\\cmd.exe'), /Unknown service/);
  await assert.rejects(() => health.launchButton('constructor'), /Unknown service/);
  assert.equal(w.launchedApps.length, 2);
});

test('checkNow: a failing request restarts the service now and reports the outcome', async () => {
  const ok = world();
  ok.afterQuiet();
  ok.w.up.model = false;
  assert.deepEqual(await ok.health.checkNow('model server'), { up: true, restarted: true, message: '' });
  assert.equal(ok.w.ensureCalls, 1, 'no two-failure wait when a request is waiting');

  const fine = world();
  assert.equal((await fine.health.checkNow('model server')).restarted, false);
  assert.equal(fine.w.ensureCalls, 0, 'a healthy service is left alone');

  const stuck = world({ serverComesUp: false });
  stuck.w.up.model = false;
  const result = await stuck.health.checkNow('model server');
  assert.equal(result.up, false);
  assert.equal(result.message, "The model server had stopped. I restarted it, but it isn't answering yet. Try again in a minute.");
});

test('a request is retried once, and only when no tool has run in it', async () => {
  const dyingModel = () => new Promise((resolve) => {
    let calls = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        calls += 1;
        if (calls === 1) { req.socket.destroy(); return; } // the model server "died" mid-request
        res.setHeader('Content-Type', 'text/event-stream');
        res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Back again.' } }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, count: () => calls, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
  const run = async (baseUrl, health, extra = {}, content = 'hello there') => {
    let said = '';
    await runAgent({ baseUrl, model: 'm', messages: [{ role: 'user', content }], onEvent: (e) => { if (e.kind === 'content') said += e.text; }, toolContext: { health, ...extra } });
    return said.trim();
  };
  const fake = (up) => {
    const calls = [];
    const failure = "The model server had stopped. I restarted it, but it isn't answering yet. Try again in a minute.";
    return { calls, serviceForError, checkNow: async (name) => { calls.push(name); return up ? { up: true, restarted: true, message: '' } : { up: false, restarted: true, message: failure }; } };
  };

  let model = await dyingModel();
  try {
    const health = fake(true);
    assert.equal(await run(model.baseUrl, health), 'Back again.');
    assert.deepEqual(health.calls, ['model server']);
    assert.equal(model.count(), 2, 'exactly one retry');
  } finally { model.server.close(); }

  model = await dyingModel();
  try {
    const health = fake(false);
    await assert.rejects(() => run(model.baseUrl, health), /had stopped\. I restarted it, but it isn't answering yet/);
    assert.equal(model.count(), 1, 'no retry when the restart did not help');
  } finally { model.server.close(); }

  // A Remember card was already proposed in this request: a retry could show it twice, so none.
  model = await dyingModel();
  try {
    const health = fake(true);
    const cards = [];
    const dir = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'health-'));
    const memory = require('../src/main/memory.js').createMemoryStore(path.join(dir, 'memory.json'));
    await assert.rejects(() => run(model.baseUrl, health, { memory, proposeAction: (c) => cards.push(c) }, 'Stop using exclamation points. It makes your voice shrill'), /fetch failed/);
    assert.deepEqual(health.calls, []);
    assert.equal(cards.length, 1, 'the card appeared once');
  } finally { model.server.close(); }
});

test('serviceForError points at the right service, and leaves model errors alone', () => {
  assert.equal(serviceForError('fetch failed'), 'model server');
  assert.equal(serviceForError('connect ECONNREFUSED 127.0.0.1:8770'), 'model server');
  assert.equal(serviceForError('Server returned 500: dial tcp 127.0.0.1:11434: connection refused'), 'ollama');
  assert.equal(serviceForError('Server returned 500: could not reach ollama'), 'ollama');
  assert.equal(serviceForError('Server returned 400: bad request'), null);
  assert.equal(serviceForError('Value looks like object'), null);
});

test('the TCP check closes its socket whether it connects, fails or hangs', async () => {
  const make = (event) => {
    const socket = new EventEmitter();
    socket.destroyed = 0;
    socket.destroy = () => { socket.destroyed += 1; };
    return { socket, connect: () => { setImmediate(() => event && socket.emit(event)); return socket; } };
  };
  for (const [event, expected] of [['connect', true], ['error', false], [null, false]]) {
    const { socket, connect } = make(event);
    assert.equal(await tcpOpen(connect, { host: '127.0.0.1', port: 7687 }, 30), expected, String(event));
    assert.equal(socket.destroyed, 1, `closed after ${event}`);
  }
  assert.equal(await tcpOpen(() => { throw new Error('boom'); }, { host: 'h', port: 1 }), false);
});

test('the log has one line per change or restart, no request text, and keeps the last 500 lines', async () => {
  const old = Array.from({ length: 600 }, (_, i) => `old ${i}`).join('\n');
  const { w, afterQuiet, tick } = world({ log: old });
  afterQuiet();
  w.up.voicebox = false;
  await tick();
  await tick();
  w.up.voicebox = true;
  await tick();
  const lines = w.log.trim().split('\n');
  assert.equal(lines.length, 500);
  assert.match(lines.at(-2), /^\d{4}-\d\d-\d\dT[\d:.]+Z voicebox down$/);
  assert.match(lines.at(-1), /^\d{4}-\d\d-\d\dT[\d:.]+Z voicebox up$/);
});

test('system_status gains a Services section with state, time and restarts this hour', async () => {
  const { w, health, afterQuiet, tick } = world();
  afterQuiet();
  w.up.ollama = false;
  w.tasklist = '"ollama.exe","1"\r\n'; // running but silent: down, no restart
  await tick();
  await tick();
  w.t += 5 * MINUTE;
  const status = async () => ({ cpu: 1, threads: 2, model: '', total: 2 ** 31, free: 2 ** 30, disks: [], gpu: null, uptime: 90 });
  const text = await systemTools.system_status.run({}, { systemStatus: status, health });
  assert.match(text, /^PC status/);
  assert.match(text, /Services:\nmodel server: up for [^\n]*, restarts this hour: 0\nOllama: down for 5 min, restarts this hour: 0\nVoiceBox: up/);
  assert.match(text, /Neo4j: up/);
  assert.match(systemTools.system_status.spec.description, /are you OK/);
  assert.doesNotMatch(await systemTools.system_status.run({}, { systemStatus: status }), /Services:/, 'without the watchdog, the old text');
});

test('a script that cannot reach Neo4j gives plain words, other errors pass through', () => {
  for (const line of [
    "neo4j.exceptions.ServiceUnavailable: Couldn't connect to localhost:7687 (resolved to ()):",
    'ConnectionRefusedError: [WinError 10061] No connection could be made because the target machine actively refused it',
    'neo4j.exceptions.ServiceUnavailable: Unable to retrieve routing information',
  ]) assert.equal(plainScriptError(line), NEO4J_OFF_TEXT, line);
  assert.doesNotMatch(NEO4J_OFF_TEXT, /Traceback|neo4j\.exceptions/);
  assert.equal(plainScriptError('KeyError: text'), 'KeyError: text');
});
