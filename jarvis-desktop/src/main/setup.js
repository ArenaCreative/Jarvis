'use strict';

// First-run setup: is it needed, and what is installed on this computer. The checks only look (local ports
// and files); installing is done by the person, from the download pages the window links to.

const net = require('node:net');

const DOWNLOADS = {
  ollama: 'https://ollama.com/download',
  voicebox: 'https://github.com/jamiepine/voicebox/releases',
  neo4j: 'https://neo4j.com/download/',
};

function tcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/**
 * @param {object} deps
 * @param {() => object} deps.readSettings
 * @param {(patch: object) => object} deps.writeSettings
 * @param {() => boolean} deps.hasExistingData  true on an install that was already in use before this existed
 * @param {object} deps.ollama                  ollama.js
 * @param {() => Promise<object[]>} deps.voiceProfiles  VoiceBox profiles (rejects when VoiceBox is down)
 * @param {() => Promise<string>} deps.findFfmpeg       resolves a path or rejects
 * @param {() => Promise<boolean>} deps.brainUp         the local model server answers
 * @param {string} [deps.platform]
 */
function createSetup({ readSettings, writeSettings, hasExistingData, ollama, voiceProfiles, findFfmpeg, brainUp, platform = process.platform, arch = process.arch, check = tcp }) {
  return {
    /** Needed only on a fresh install: an install already in use is marked complete and never interrupted. */
    state() {
      const s = readSettings();
      if (s.setupComplete) return { needed: false, platform, arch };
      if (hasExistingData()) { writeSettings({ setupComplete: true }); return { needed: false, platform, arch }; }
      return { needed: true, platform, arch };
    },

    complete() { writeSettings({ setupComplete: true }); },

    /** [{ id, name, required, ok, detail, url? }] in the order the window lists them. */
    async check() {
      const settle = async (fn) => { try { return { value: await fn() }; } catch (err) { return { error: err.message }; } };
      const [o, v, b, f, n, hw] = await Promise.all([
        settle(() => ollama.status()),
        settle(() => voiceProfiles()),
        settle(() => brainUp()),
        settle(() => findFfmpeg()),
        settle(() => check('127.0.0.1', 7687)),
        settle(() => ollama.hardware()),
      ]);
      const mac = platform === 'darwin';
      const items = [
        {
          id: 'ollama', name: 'Ollama', required: true, ok: Boolean(o.value?.up), url: DOWNLOADS.ollama,
          detail: o.value?.up ? `Running${o.value.version ? `, version ${o.value.version}` : ''}.` : 'Runs the AI models on this computer. Install it, open it once, then Re-check.',
        },
        {
          id: 'voicebox', name: 'VoiceBox', required: true, ok: Array.isArray(v.value), url: DOWNLOADS.voicebox,
          detail: Array.isArray(v.value)
            ? (v.value.length ? `Running, ${v.value.length} voice${v.value.length === 1 ? '' : 's'} available.` : 'Running, but it has no voice yet. Add one in VoiceBox (Voices), then pick it in Settings, Profile.')
            : `Speech to text and the Jarvis voice. Install the ${mac ? 'macOS (Apple Silicon)' : 'Windows'} build, open it once, then Re-check.`,
        },
        { id: 'brain', name: 'Jarvis brain (OpenJarvis)', required: true, ok: Boolean(b.value), detail: b.value ? 'Running.' : 'Starts with Jarvis. If this stays red, run the setup file with Claude Code.' },
        { id: 'ffmpeg', name: 'ffmpeg', required: false, ok: Boolean(f.value), detail: f.value ? 'Found.' : 'Optional: needed only for transcribing audio and video files.' },
        { id: 'neo4j', name: 'Neo4j (knowledge graph)', required: false, ok: Boolean(n.value), url: DOWNLOADS.neo4j, detail: n.value ? 'Running.' : 'Optional. Jarvis works fine without it. Set it up later in Settings, Connections.' },
      ];
      return { items, hardware: hw.value || null, platform, arch };
    },
  };
}

module.exports = { createSetup, DOWNLOADS };
