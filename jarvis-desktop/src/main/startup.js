'use strict';

// Feeds the start-up screen (renderer/startup.js) with what is really loading: the model server,
// Ollama, VoiceBox and the voice warm-up. The window itself is the fifth stage and needs no feed.
// Every stage ends as 'ok' or 'fail', so the screen never waits on a service that is not coming
// (Ollama or VoiceBox not installed or not started): they are probed for PROBE_GIVE_UP_MS, the
// warm-up for WARMUP_GIVE_UP_MS. Tested in test/startup.test.mjs.

const PROBE_EVERY_MS = 750;
const PROBE_GIVE_UP_MS = 25_000;
const WARMUP_GIVE_UP_MS = 45_000;

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function createStartup({ send, ollamaUp, voiceboxUp, now = Date.now, sleep = wait, probeEveryMs = PROBE_EVERY_MS, probeGiveUpMs = PROBE_GIVE_UP_MS, warmupGiveUpMs = WARMUP_GIVE_UP_MS }) {
  let run = 0;
  let stages = { server: 'wait', ollama: 'wait', voicebox: 'wait', warmup: 'wait' };

  const snapshot = () => ({ stages: { ...stages } });

  function set(stage, value) {
    if (stages[stage] !== 'wait') return; // a stage ends once
    stages = { ...stages, [stage]: value };
    send('jarvis:startup', snapshot());
  }

  async function probe(stage, check, id) {
    const until = now() + probeGiveUpMs;
    while (id === run && stages[stage] === 'wait') {
      let up = false;
      try { up = await check(); } catch { up = false; }
      if (id !== run) return;
      if (up) return set(stage, 'ok');
      if (now() >= until) return set(stage, 'fail');
      await sleep(probeEveryMs);
    }
  }

  /** A new launch (or the Retry button): everything is waiting again. */
  function begin() {
    run += 1;
    stages = { server: 'wait', ollama: 'wait', voicebox: 'wait', warmup: 'wait' };
    send('jarvis:startup', snapshot());
    probe('ollama', ollamaUp, run);
    probe('voicebox', voiceboxUp, run);
  }

  const server = (ok) => set('server', ok ? 'ok' : 'fail');

  /** The voice warm-up is a promise from VoiceBox; a failure or a timeout ends the stage as 'fail'. */
  function warmup(promise) {
    const id = run;
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), warmupGiveUpMs); });
    Promise.race([Promise.resolve(promise).then(() => true, () => false), timeout]).then((ok) => {
      clearTimeout(timer);
      if (id === run) set('warmup', ok ? 'ok' : 'fail');
    });
  }

  const skipWarmup = () => set('warmup', 'fail');

  return { begin, server, warmup, skipWarmup, get: snapshot };
}

module.exports = { createStartup, PROBE_GIVE_UP_MS, WARMUP_GIVE_UP_MS };
