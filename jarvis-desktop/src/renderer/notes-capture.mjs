// Meeting notes capture (the recorders only; main saves the chunks and does everything else).
// Two MediaRecorders: the user's microphone ("me") and the computer's sound ("others": Teams, Zoom,
// anything played), as separate streams so speech can be labeled. Chunks go to main every 30 s over
// api.chunk, in order, so nothing piles up in memory. The screen video that getDisplayMedia insists
// on is stopped at once; only audio is kept. Media APIs are passed in so tests can fake them.

export const CHUNK_MS = 30_000;
export const MIME = 'audio/webm;codecs=opus';
export const SILENCE_DB = -55; // the meeting audio is "silent" below this
export const SPEECH_DB = -40; // your mic has speech above this
export const WARN_CHECKS_MS = [20_000, 120_000]; // when to check; at most one warning per check (two per recording)
const LEVEL_POLL_MS = 250;

/** Every level (dBFS) is below the silence threshold. No samples is not proof of silence. */
export const isSilent = (levels, threshold = SILENCE_DB) => levels.length > 0 && levels.every((db) => db < threshold);
export const hasSpeech = (levels, threshold = SPEECH_DB) => levels.some((db) => db >= threshold);

/**
 * Tracks the loudest level of each track since the recording began. At each check time, if you have
 * spoken but nothing has been heard from the meeting audio, onWarn() fires (Zoom is probably playing
 * to a device that is not the Windows default output).
 */
export function createLevelMonitor({ now = Date.now, onWarn, checksMs = WARN_CHECKS_MS }) {
  const started = now();
  const peak = { me: -Infinity, others: -Infinity };
  let next = 0;
  return {
    push(track, db) {
      if (track in peak && db > peak[track]) peak[track] = db;
      if (next < checksMs.length && now() - started >= checksMs[next]) {
        next += 1;
        if (hasSpeech([peak.me]) && isSilent([peak.others])) onWarn();
      }
    },
  };
}

/** dBFS of the current samples of an AnalyserNode. */
function levelDb(analyser, buffer) {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (const v of buffer) sum += v * v;
  return 20 * Math.log10(Math.sqrt(sum / buffer.length) || 1e-8);
}

function friendly(err) {
  if (err?.name === 'NotAllowedError' || err?.name === 'NotFoundError') {
    return 'Windows or Jarvis did not allow recording the microphone or the computer sound.';
  }
  return String(err?.message || err).slice(0, 200);
}

/**
 * @param {{ api: { chunk(id: string, track: string, bytes: Uint8Array): Promise<{ ok: boolean, error?: string }>, failed(id: string, message: string): Promise<unknown> },
 *           mediaDevices: MediaDevices, Recorder: typeof MediaRecorder, Stream: typeof MediaStream }} deps
 */
export function createCapture({ api, mediaDevices, Recorder, Stream, AudioContext: Context = null, now = Date.now }) {
  let session = null;

  /** Level meters on both tracks: warns (api.warn) when the meeting audio stays silent while you speak. */
  function watchLevels(s, inputs) {
    if (!Context) return;
    try {
      const context = new Context();
      const monitor = createLevelMonitor({ now, onWarn: () => Promise.resolve(api.warn?.(s.id)).catch(() => {}) });
      const taps = Object.entries(inputs).map(([track, stream]) => {
        const analyser = context.createAnalyser();
        analyser.fftSize = 2048;
        context.createMediaStreamSource(stream).connect(analyser);
        return [track, analyser, new Float32Array(analyser.fftSize)];
      });
      const timer = setInterval(() => taps.forEach(([track, analyser, buffer]) => monitor.push(track, levelDb(analyser, buffer))), LEVEL_POLL_MS);
      s.stopMeter = () => { clearInterval(timer); context.close?.(); };
    } catch { /* the warning is a nicety: recording never depends on it */ }
  }

  /** One failure report per recording; main then stops and finishes the notes from what exists. */
  function problem(s, message) {
    if (s.reported) return;
    s.reported = true;
    api.failed(s.id, message).catch(() => {});
  }

  async function send(s, track, blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const res = await api.chunk(s.id, track, bytes);
    if (!res?.ok) problem(s, res?.error || 'the audio could not be saved');
  }

  async function start(id) {
    if (session) return { ok: false, error: 'Already recording.' };
    let mic = null;
    let display = null;
    try {
      if (!Recorder.isTypeSupported(MIME)) throw new Error('This window cannot record audio.');
      mic = await mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      display = await mediaDevices.getDisplayMedia({ audio: true, video: true });
      for (const track of display.getVideoTracks()) { track.stop(); display.removeTrack(track); }
      if (!display.getAudioTracks().length) throw new Error('Windows gave no computer sound to record, so only your voice would be captured.');
      const s = { id, streams: [mic, display], recorders: {}, queues: { me: Promise.resolve(), others: Promise.resolve() }, reported: false };
      const inputs = { me: mic, others: new Stream(display.getAudioTracks()) };
      for (const [track, stream] of Object.entries(inputs)) {
        const recorder = new Recorder(stream, { mimeType: MIME });
        recorder.ondataavailable = (e) => {
          if (e.data?.size) s.queues[track] = s.queues[track].then(() => send(s, track, e.data));
        };
        recorder.onerror = () => problem(s, `the ${track === 'me' ? 'microphone' : 'computer sound'} recorder failed`);
        s.recorders[track] = recorder;
      }
      mic.getAudioTracks()[0].onended = () => problem(s, 'the microphone stopped');
      display.getAudioTracks()[0].onended = () => problem(s, 'the computer sound stopped');
      session = s;
      for (const recorder of Object.values(s.recorders)) recorder.start(CHUNK_MS);
      watchLevels(s, inputs);
      return { ok: true };
    } catch (err) {
      for (const stream of [mic, display]) stream?.getTracks().forEach((t) => t.stop());
      return { ok: false, error: friendly(err) };
    }
  }

  /** Flushes the last chunk of both recorders, waits until main has it, releases the devices. */
  async function stop() {
    const s = session;
    if (!s) return { ok: true };
    session = null;
    s.reported = true; // ending on purpose is not a failure
    s.stopMeter?.();
    await Promise.all(Object.values(s.recorders).map((recorder) => new Promise((resolve) => {
      if (recorder.state === 'inactive') { resolve(); return; }
      recorder.addEventListener('stop', resolve, { once: true });
      recorder.stop();
    })));
    await Promise.all(Object.values(s.queues));
    for (const stream of s.streams) stream.getTracks().forEach((t) => t.stop());
    return { ok: true };
  }

  return { start, stop, get active() { return session !== null; } };
}
