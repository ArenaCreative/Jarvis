'use strict';

// Pure helpers for turning an OpenAI-style SSE byte stream into
// "thinking" / "content" events. No Electron or network code here so the
// logic can be unit-tested with plain Node.

/**
 * Incremental Server-Sent Events parser. Feed it text chunks as they arrive;
 * it returns the `data:` payloads of every event completed by that chunk.
 */
function createSseParser() {
  let buffer = '';
  return function push(chunk) {
    buffer += chunk;
    const payloads = [];
    let match = buffer.match(/\r?\n\r?\n/);
    while (match) {
      const rawEvent = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const data = rawEvent
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) payloads.push(data);
      match = buffer.match(/\r?\n\r?\n/);
    }
    return payloads;
  };
}

const OPEN_TAG = '<think>';
const CLOSE_TAG = '</think>';

function partialTagLength(text, tag) {
  for (let len = Math.min(tag.length - 1, text.length); len > 0; len -= 1) {
    if (text.endsWith(tag.slice(0, len))) return len;
  }
  return 0;
}

/**
 * Splits streamed model text into reasoning (inside <think>…</think>) and
 * visible content. Tags may be split across chunks, so a possible partial tag
 * at the end of a chunk is held back until the next one arrives.
 */
function createThinkSplitter() {
  let inThink = false;
  let pending = '';

  function push(chunk, flush = false) {
    let text = pending + chunk;
    pending = '';
    const events = [];
    while (text) {
      const tag = inThink ? CLOSE_TAG : OPEN_TAG;
      const kind = inThink ? 'thinking' : 'content';
      const idx = text.indexOf(tag);
      if (idx !== -1) {
        if (idx > 0) events.push({ kind, text: text.slice(0, idx) });
        text = text.slice(idx + tag.length);
        inThink = !inThink;
        continue;
      }
      const hold = flush ? 0 : partialTagLength(text, tag);
      const emit = text.slice(0, text.length - hold);
      if (emit) events.push({ kind, text: emit });
      pending = text.slice(text.length - hold);
      text = '';
    }
    return events;
  }

  return { push, flush: () => push('', true) };
}

module.exports = { createSseParser, createThinkSplitter };
