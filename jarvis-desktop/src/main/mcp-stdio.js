'use strict';

// A small MCP client for servers that speak JSON-RPC over stdio (one JSON message per line).
// Starts the server on first use, restarts it after it exits, and closes it after idleMs.
// Used for the Premiere Pro MCP server (premiere.js). VoiceBox uses HTTP instead (voicebox.js).

const { spawn } = require('node:child_process');

const PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_LINE_CHARS = 8_000_000; // a single answer never needs more; protects memory

/**
 * @param {{ command: string, args: string[], env?: object, cwd?: string, clientName: string,
 *   idleMs?: number, spawnImpl?: typeof spawn }} options
 */
function createStdioMcpClient({ command, args, env, cwd, clientName, idleMs = 10 * 60_000, spawnImpl = spawn }) {
  let child = null;
  let ready = null; // Promise of the initialize handshake
  let nextId = 1;
  let buffer = '';
  let idleTimer = null;
  const pending = new Map(); // id → { resolve, reject, timer }

  function failAll(err) {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    pending.clear();
  }

  function onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // servers may log non-JSON lines; ignore them
    }
    const entry = msg && msg.id !== undefined ? pending.get(msg.id) : null;
    if (!entry) return; // a notification or an answer we stopped waiting for
    pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(msg.error.message || 'MCP error'));
    else entry.resolve(msg.result);
  }

  function send(message) {
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  function request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`${clientName}: no answer after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      send({ jsonrpc: '2.0', id, method, params });
    });
  }

  function start() {
    child = spawnImpl(command, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    buffer = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE_CHARS) {
        buffer = '';
        failAll(new Error(`${clientName}: answer too large`));
        return;
      }
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) onLine(line);
      }
    });
    child.stderr.on('data', () => {}); // diagnostics only; never shown to the model
    const thisChild = child;
    const onGone = (err) => {
      if (child !== thisChild) return;
      child = null;
      ready = null;
      failAll(err instanceof Error ? err : new Error(`${clientName} stopped`));
    };
    child.on('error', (err) => onGone(new Error(`${clientName} could not start: ${err.message}`)));
    child.on('exit', () => onGone());
    child.stdin.on('error', () => {}); // the server exited mid-write; 'exit' reports it

    ready = request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'jarvis-desktop', version: '0.1.0' },
    }).then(() => send({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    ready.catch(() => {}); // the caller sees the failure through its own await
    return ready;
  }

  function touch() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(close, idleMs);
    idleTimer.unref?.();
  }

  function close() {
    clearTimeout(idleTimer);
    const c = child;
    child = null;
    ready = null;
    failAll(new Error(`${clientName} closed`));
    if (c) c.kill();
  }

  return {
    /** Calls one tool; resolves to the MCP result ({ content, isError }). */
    async callTool(name, toolArgs = {}, { timeoutMs } = {}) {
      if (!child) start();
      await ready;
      touch();
      return request('tools/call', { name, arguments: toolArgs }, timeoutMs);
    },
    close,
    get running() {
      return Boolean(child);
    },
  };
}

module.exports = { createStdioMcpClient, PROTOCOL_VERSION };
