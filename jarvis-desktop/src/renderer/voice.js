import { describe } from './titlebar-tips.js';
import { addressSuffix } from './address.js';
// Voice loop: listen for "Jarvis", transcribe what follows with VoiceBox's
// local Whisper, hand the command to the app, and speak replies in the
// Jarvis voice sentence by sentence while the reply is still being written.
// The mic is ignored while Jarvis talks so it can't hear itself.

import {
  createSegmenter, createSentenceChunker, detectInterruption, encodeWav, enqueuePhrase, isEcho, isNoise, parseWake, splitCaptureEnd, splitQueued,
  preRollCommand, detectStopListening,
} from './speech-utils.mjs';

const SAMPLE_RATE = 16000;
const AWAKE_WINDOW_MS = 8000; // after "Jarvis" on its own, the next phrase is the command
const FOLLOW_UP_WINDOW_MS = 8000; // after Jarvis answers, you can reply without the wake word
// Once you start talking inside a window, it stays open this long past your latest sound
// (longer than the 1.2 s pause that ends a phrase), so a long command is never cut by the 8 s.
const AWAKE_WHILE_TALKING_MS = 2500;
const ECHO_GUARD_MS = 300; // speakers ring on briefly after playback ends
// While Jarvis talks or works the mic keeps listening, in short pieces so "stop" lands fast.
const BARGE_IN_SEGMENT = { maxMs: 3000, silenceMs: 500, minSpeechMs: 250 };
const COMMAND_AFTER_STOP_WAIT_MS = 5000; // how long to wait for the cut-off reply to wind down
const LEVEL_POLL_MS = 60;
// Speech RMS is roughly 0.03 (soft) to 0.2 (loud); this maps it onto the HUD's 0..1 pulse.
const VOICE_LEVEL_GAIN = 5;
// The first clip can end at a comma once it has this many characters, so Jarvis starts talking sooner.
const FIRST_CLAUSE_CHARS = 20;
const STORAGE = { listen: 'jarvis.voice.listen', speak: 'jarvis.voice.speak' };
// Dictation / brain dump: no limit while you talk; it only ends on "got that?" / "end dictation",
// the card's buttons, or after this long with nothing said at all.
const CAPTURE_IDLE_MS = 10 * 60_000;
// Pre-roll: "Jarvis" said on its own up to this long after a phrase he ignored runs that phrase.
const PRE_ROLL_MS = 5000;
// A phrase is handed over this long after the speech in it stopped (the segmenter's pause).
const SEGMENT_SILENCE_MS = 1200;

function readFlag(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v === '1';
  } catch {
    return fallback;
  }
}

function writeFlag(key, value) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // storage unavailable: the setting just won't survive a restart
  }
}

function toBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * @param {{
 *   hud: { setState(s: string): void, kick(n?: number): void, pulse(n: number): void },
 *   setStatus(text: string, sub?: string): void,
 *   idle(): void,
 *   isBusy(): boolean,
 *   cancelWork(): void,
 *   onCommand(text: string): void,
 *   listenButton: HTMLButtonElement,
 *   speakButton: HTMLButtonElement,
 * }} app
 */
export function createVoice(app) {
  let listenOn = readFlag(STORAGE.listen, true);
  let speakOn = readFlag(STORAGE.speak, true);
  let mic = null; // { stream, context, node }
  let transcribing = false;
  let awakeUntil = 0;
  let lastHeard = null; // { text, endedAt }: the last phrase that was not for Jarvis (pre-roll)
  let deafUntil = 0;
  let reply = null; // the reply currently being spoken
  let output = null; // { context, analyser } for playback, created on first use
  let lastSpoken = ''; // what Jarvis said last, to recognise its echo in the follow-up window
  let followUpTimer = null;
  const segmenter = createSegmenter({ sampleRate: SAMPLE_RATE });
  const bargeSegmenter = createSegmenter({ sampleRate: SAMPLE_RATE, ...BARGE_IN_SEGMENT });

  // Meeting mode (meeting notes recording): nothing the mic hears is a command, and nothing is spoken.
  // listenOn and standingBy are left alone, so leaving the mode restores the earlier state.
  let meetingMode = false;
  /** The ONE check every spoken output goes through (startReply; say, reminders, alerts, timers all use it). */
  const canSpeak = () => speakOn && !meetingMode;

  const speaking = () => reply !== null;
  const awake = () => Date.now() < awakeUntil;

  function renderButtons() {
    app.listenButton.setAttribute('aria-pressed', String(listenOn));
    describe(app.listenButton, listenOn ? 'Mic on' : 'Mic off', listenOn ? 'Listening for “Jarvis”. Click to stop.' : 'Not listening. Click to let Jarvis listen for its name.');
    app.speakButton.setAttribute('aria-pressed', String(speakOn));
    describe(app.speakButton, speakOn ? 'Voice on' : 'Voice off', speakOn ? 'Jarvis speaks his replies. Click to mute.' : 'Jarvis is muted. Click to hear replies.');
  }

  // ---------- speaking ----------

  function outputDevice() {
    if (!output) {
      const context = new AudioContext();
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.connect(context.destination);
      output = { context, analyser };
    }
    return output;
  }

  /** Plays one WAV clip; resolves when it ends or is stopped. Rings follow the voice level. */
  async function play(bytes, current) {
    const { context, analyser } = outputDevice();
    if (context.state === 'suspended') await context.resume();
    const buffer = await context.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    if (current.cancelled) return;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(analyser);
    current.source = source;
    app.hud.setState('speaking');
    const samples = new Float32Array(analyser.fftSize);
    const meter = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const v of samples) sum += v * v;
      const rms = Math.sqrt(sum / samples.length);
      app.hud.kick(Math.min(0.25, rms * 1.5));
      app.hud.voice(rms * VOICE_LEVEL_GAIN); // the HUD pulses with each syllable
    }, LEVEL_POLL_MS);
    await new Promise((resolve) => {
      source.onended = resolve;
      source.start();
    });
    clearInterval(meter);
    app.hud.voice(0);
    current.source = null;
  }

  async function synthesize(sentence, current) {
    if (current.cancelled) return null;
    const res = await window.jarvis.voice.synthesize(sentence);
    if (res.ok) return res.audio;
    if (!current.cancelled && res.error !== 'stopped') app.setStatus('Voice unavailable', res.error);
    return null;
  }

  /** Opens a window where the next phrase is a command, no "Jarvis" needed, and shows it. */
  function openFollowUp(ms) {
    if (!listenOn || meetingMode) return;
    awakeUntil = Date.now() + ms;
    clearTimeout(followUpTimer);
    app.hud.setState('listening');
    app.setStatus('Listening…', 'Go ahead — no need to say "Jarvis"');
    followUpTimer = setTimeout(() => {
      if (!awake() && !app.isBusy() && !speaking()) app.idle();
    }, ms + 100);
  }

  function finishReply(current) {
    if (reply !== current) return;
    reply = null;
    lastSpoken = current.spokenText;
    segmenter.reset();
    bargeSegmenter.reset();
    deafUntil = Date.now() + ECHO_GUARD_MS;
    if (app.isBusy()) return;
    if (listenOn && !current.cancelled && !standingBy) {
      openFollowUp(ECHO_GUARD_MS + FOLLOW_UP_WINDOW_MS);
      return;
    }
    app.idle();
    if (standingBy) app.setStatus('Standing by', 'Say "Jarvis" when you need me');
  }

  // ---------- standing by ("stop listening") ----------
  // No follow-up windows and no pre-roll until a phrase with his name in it.

  let standingBy = false;
  const STANDBY_LINES = () => ['Standing by.', 'Okay, I\'ll stop listening.', `Understood${addressSuffix()}. Standing by.`, 'Going quiet. Say my name when you need me.'];
  let lastStandbyLine = -1;

  function standBy() {
    standingBy = true;
    awakeUntil = 0;
    lastHeard = null;
    const lines = STANDBY_LINES();
    let i = Math.floor(Math.random() * lines.length);
    if (i === lastStandbyLine) i = (i + 1) % lines.length;
    lastStandbyLine = i;
    app.hud.pulse(-0.5);
    app.setStatus('Standing by', 'Say "Jarvis" when you need me');
    say(lines[i]);
  }

  /**
   * Starts speaking a reply that may still be arriving. Sentences are
   * generated one at a time (in order) and each plays as soon as it is ready,
   * so the next one is being generated while the current one is heard.
   * Lists are cut to their first items; everything else is read in full.
   * @returns {{ push(text: string): void, end(): void, cancel(): void }}
   */
  function startReply() {
    stopSpeaking();
    const noop = { push() {}, end() {}, cancel() {} };
    if (!canSpeak()) return noop;

    const chunker = createSentenceChunker({ firstClauseChars: FIRST_CLAUSE_CHARS });
    const current = {
      cancelled: false,
      source: null,
      spokenText: '', // everything queued to say, for telling echo from the user
      synthChain: Promise.resolve(),
      playChain: Promise.resolve(),
    };
    // Current right away, so Esc or a new message can stop it before the first sentence is ready.
    reply = current;
    segmenter.reset();

    function enqueue(sentence) {
      if (current.cancelled) return;
      current.spokenText += ` ${sentence}`;
      const audio = current.synthChain.then(() => synthesize(sentence, current));
      current.synthChain = audio.catch(() => null);
      current.playChain = current.playChain.then(async () => {
        const bytes = await audio.catch(() => null);
        if (bytes && !current.cancelled) await play(bytes, current).catch(() => {});
      });
    }

    current.cancel = () => {
      current.cancelled = true;
      try {
        current.source?.stop();
      } catch {
        // already stopped
      }
      window.jarvis.voice.stop();
      finishReply(current);
    };

    return {
      push: (text) => chunker.push(text).forEach(enqueue),
      end: () => {
        chunker.flush().forEach(enqueue);
        current.playChain.then(() => finishReply(current));
      },
      cancel: () => current.cancel(),
    };
  }

  /** Speaks a finished piece of text (e.g. the inbox summary). */
  function say(text) {
    const speech = startReply();
    speech.push(text);
    speech.end();
  }

  function stopSpeaking() {
    reply?.cancel();
  }

  // ---------- listening ----------

  /** @returns {Promise<string|null>} transcript, or null if it failed or was noise */
  async function transcribe(samples) {
    const res = await window.jarvis.voice.transcribe(toBase64(encodeWav(samples, SAMPLE_RATE)));
    if (!res.ok) {
      app.setStatus('Can\'t hear you', res.error);
      return null;
    }
    const text = res.text.trim();
    if (meetingMode) return null; // meeting mode began while this was being transcribed: drop it
    return !text || isNoise(text) ? null : text;
  }

  /** Runs fn once the cut-off reply has wound down (the app is free again). */
  function whenFree(fn) {
    const deadline = Date.now() + COMMAND_AFTER_STOP_WAIT_MS;
    const attempt = () => {
      if (!app.isBusy() && !speaking()) fn();
      else if (Date.now() < deadline) setTimeout(attempt, 100);
    };
    setTimeout(attempt, 50);
  }

  /** While Jarvis talks or works: only a stop word or his name counts, and not his own echo. */
  async function handleBargeIn(samples) {
    const text = await transcribe(samples);
    if (!text || (!speaking() && !app.isBusy())) return;
    const { interrupt, command } = detectInterruption(text, reply?.spokenText ?? '');
    if (!interrupt) return;
    stopSpeaking();
    app.cancelWork();
    app.hud.pulse(-0.8); // a quick flinch: cut off
    if (command) whenFree(() => app.onCommand(command));
    else if (detectStopListening(text)) whenFree(standBy); // "stop" / "stop listening": quiet until his name
    else whenFree(() => openFollowUp(FOLLOW_UP_WINDOW_MS)); // "wait" / "hold on" → listen for what's next
  }

  /**
   * Normal listening: the wake word, or anything inside an open follow-up window.
   * wasAwake: the window was open when the phrase ended. A long phrase used to be dropped when
   * the 8 s window ran out while it was still being spoken or transcribed.
   */
  async function handleCommand(samples, wasAwake = false, endedAt = Date.now()) {
    const text = await transcribe(samples);
    if (capture) {
      if (text) addToCapture(text);
      return;
    }
    if (!text || speaking() || app.isBusy()) return;
    const isAwake = wasAwake || awake();
    if (isAwake && isEcho(text, lastSpoken)) return; // the tail of Jarvis's last answer

    const { wake, command } = parseWake(text);
    const earlier = lastHeard;
    lastHeard = null; // a phrase is only ever used once
    if (standingBy && !wake) return; // standing by: only his name brings him back
    if (wake) standingBy = false;
    // "stop" / "stop listening" (after his name or in a follow-up window; "stop listening" on its
    // own anytime). A waiting approval card gets its "never mind"/"stop" answer instead.
    const addressed = isAwake || wake;
    if (!app.hasPendingCard?.() && detectStopListening(wake ? command : text, { explicitOnly: !addressed })) {
      if (!wake || command) {
        standBy();
        return;
      }
    }
    if (isAwake) {
      awakeUntil = 0;
      app.onCommand(wake ? command || text : text);
    } else if (wake && command) {
      app.onCommand(command); // "Jarvis, …" or "…, Jarvis"
    } else if (wake) {
      // Just the name. If it came right after something he ignored, that was the request
      // ("Run an inbox summary." … "Jarvis?"); otherwise acknowledge and wait for it.
      const startedAt = endedAt - (samples.length / SAMPLE_RATE) * 1000; // the clip includes its trailing pause
      const before = preRollCommand(earlier, startedAt, PRE_ROLL_MS);
      if (before) {
        app.onCommand(before);
        return;
      }
      app.hud.pulse(1.1);
      openFollowUp(AWAKE_WINDOW_MS);
      app.setStatus('Yes?', 'Listening…');
    } else if (!isEcho(text, lastSpoken)) {
      // Not for Jarvis (yet): remember it for a few seconds in case his name follows.
      lastHeard = { text, endedAt: endedAt - SEGMENT_SILENCE_MS };
    }
  }

  // ---------- dictation / brain dump ----------
  // Every phrase is added to the text (none is treated as a command) until a phrase ends with
  // "got that?" / "end dictation" (or "cancel dictation"), or finishCapture() is called.

  let capture = null; // { mode, parts, onUpdate, onEnd, idleTimer }

  function addToCapture(text) {
    const { text: words, ended, cancelled } = splitCaptureEnd(text);
    if (words) capture.parts = [...capture.parts, words];
    capture.onUpdate(capture.parts.join(' '));
    clearTimeout(capture.idleTimer);
    capture.idleTimer = setTimeout(() => finishCapture(false), CAPTURE_IDLE_MS);
    if (ended) finishCapture(cancelled);
  }

  /** Starts capturing. Needs the mic; returns false when it is off. */
  function startCapture(mode, initialText, { onUpdate, onEnd }) {
    if (!listenOn || meetingMode) return false;
    if (capture) finishCapture(true);
    awakeUntil = 0;
    capture = { mode, parts: [], onUpdate, onEnd, idleTimer: null };
    if (initialText) addToCapture(initialText);
    else capture.idleTimer = setTimeout(() => finishCapture(false), CAPTURE_IDLE_MS);
    if (capture) {
      app.hud.setState('listening');
      app.setStatus(mode === 'braindump' ? 'Brain dump' : 'Dictation', 'Listening… say "got that?" when you\'re done');
    }
    return true;
  }

  function finishCapture(cancelled = false) {
    const current = capture;
    if (!current) return;
    capture = null;
    clearTimeout(current.idleTimer);
    current.onEnd({ mode: current.mode, text: current.parts.join(' ').trim(), cancelled });
  }

  // Phrases that end while another is being transcribed wait here instead of being dropped
  // (a long command split by a pause used to lose its second half). Waiting pieces of normal
  // speech are joined into one phrase, since they were said back to back.
  const MAX_QUEUED_PHRASES = 4;
  let queued = [];

  function joinAudio(parts) {
    const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.length;
    }
    return out;
  }

  // One phrase is transcribed at a time. Speech that waited used to be thrown away whenever
  // pieces of Jarvis's own reply (barge-in) were waiting too, which lost follow-up commands
  // after a long answer; now stale barge-in pieces are dropped and speech always runs.
  async function handleUtterance(samples, bargeIn, wasAwake = false, endedAt = Date.now()) {
    queued = enqueuePhrase(queued, { samples, bargeIn, wasAwake, endedAt }, MAX_QUEUED_PHRASES);
    if (transcribing) return;
    transcribing = true;
    try {
      while (queued.length) {
        const { bargeIn: barge, speech } = splitQueued(queued, speaking() || app.isBusy());
        queued = [];
        if (barge.length) await handleBargeIn(joinAudio(barge.map((q) => q.samples)));
        if (speech.length) {
          await handleCommand(joinAudio(speech.map((q) => q.samples)), speech.some((q) => q.wasAwake), speech.at(-1).endedAt);
        }
      }
    } finally {
      transcribing = false;
    }
  }

  function onFrame(frame) {
    if (meetingMode) { // the whole command pipeline is paused: wake word, barge-in, follow-up, pre-roll, dictation
      segmenter.reset();
      bargeSegmenter.reset();
      return;
    }
    if (Date.now() < deafUntil) {
      segmenter.reset();
      bargeSegmenter.reset();
      return;
    }
    // While Jarvis talks or works, keep listening in short pieces so "stop" can cut in.
    const bargeIn = speaking() || app.isBusy();
    const active = bargeIn ? bargeSegmenter : segmenter;
    (bargeIn ? segmenter : bargeSegmenter).reset();
    const { level, speaking: voiceActive, utterance } = active.push(frame);
    if (voiceActive && awake() && !bargeIn) {
      // Keep the window open for as long as you keep talking, however long the command is.
      awakeUntil = Math.max(awakeUntil, Date.now() + AWAKE_WHILE_TALKING_MS);
      app.hud.kick(Math.min(0.2, level * 2)); // the rings lean in while you talk to them
    }
    if (utterance) handleUtterance(utterance, bargeIn, !bargeIn && awake(), Date.now());
  }

  async function startMic() {
    if (mic) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        // Chromium's echo canceller mutes the mic entirely while the app is
        // playing audio, which would make "stop" impossible mid-reply. Jarvis's
        // own voice is filtered out by text instead (detectInterruption / isEcho).
        audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
      const context = new AudioContext({ sampleRate: SAMPLE_RATE });
      await context.audioWorklet.addModule('mic-worklet.js');
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, 'mic-frames');
      node.port.onmessage = (event) => onFrame(event.data);
      source.connect(node);
      mic = { stream, context, node };
    } catch (err) {
      listenOn = false;
      writeFlag(STORAGE.listen, false);
      renderButtons();
      app.setStatus('Microphone unavailable', err.message);
    }
  }

  function stopMic() {
    if (!mic) return;
    mic.node.port.onmessage = null;
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.context.close();
    mic = null;
    segmenter.reset();
  }

  app.listenButton.addEventListener('click', () => {
    listenOn = !listenOn;
    writeFlag(STORAGE.listen, listenOn);
    renderButtons();
    if (listenOn) startMic();
    else stopMic();
  });

  app.speakButton.addEventListener('click', () => {
    speakOn = !speakOn;
    writeFlag(STORAGE.speak, speakOn);
    renderButtons();
    if (!speakOn) stopSpeaking();
  });

  /** Meeting mode on: stop listening and speaking. Off: back to exactly the earlier state (standby included). */
  function setMeetingMode(on) {
    if (meetingMode === on) return;
    meetingMode = on;
    segmenter.reset();
    bargeSegmenter.reset();
    queued = [];
    awakeUntil = 0;
    lastHeard = null;
    clearTimeout(followUpTimer);
    if (on) {
      stopSpeaking();
      finishCapture(true);
      app.hud.setState('idle');
      app.setStatus('Meeting mode', 'Not listening until you stop the recording');
    } else if (standingBy) {
      app.setStatus('Standing by', 'Say "Jarvis" when you need me');
    } else {
      app.idle();
    }
  }

  renderButtons();

  return {
    setMeetingMode,
    get meetingMode() {
      return meetingMode;
    },
    /** Call once the Jarvis server is ready. */
    start: () => {
      if (listenOn) startMic();
    },
    startReply,
    say,
    stopSpeaking,
    startCapture,
    finishCapture,
    get capturing() {
      return capture !== null;
    },
    /** On standby ("stop listening"): alerts are shown, not spoken. */
    get standingBy() {
      return standingBy;
    },
    get speaking() {
      return speaking();
    },
  };
}
