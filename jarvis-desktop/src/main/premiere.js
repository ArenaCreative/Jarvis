'use strict';

// Adobe Premiere Pro through the user's own premiere-pro-mcp server (the same npm install
// Claude uses: %APPDATA%\npm\node_modules\premiere-pro-mcp). Jarvis starts his own copy over
// stdio with PREMIERE_MCP_TOOL_LIST set to the few tools below, so the other ~430 tools
// (scripts, file operations, project deletion …) are never listed or callable. The server talks
// to Premiere's CEP panel through its private temp folder and serializes commands across
// clients with a host lease, so Claude and Jarvis can both be connected.

const fs = require('node:fs');
const path = require('node:path');
const { createStdioMcpClient } = require('./mcp-stdio');

// Everything Jarvis may ask the server to do. Read-only unless marked; writes only ever run
// from an approved card in premiere-tools.js.
const ALLOWED_TOOLS = [
  'verify_premiere_connection', 'get_project_info', 'get_timeline_summary', 'get_playhead_position',
  'get_clip_at_playhead', 'list_markers', 'get_encoder_presets',
  'set_playhead_position', 'play_timeline', 'stop_playback', 'move_playhead_to_edit', // playback (no project change)
  'add_marker', 'delete_marker', 'razor_all_tracks', 'ripple_delete', 'add_transition', 'adjust_audio_levels', // edits
  'export_sequence', 'undo',
];

function serverEntry(env = process.env) {
  return path.join(env.APPDATA || '', 'npm', 'node_modules', 'premiere-pro-mcp', 'dist', 'index.js');
}

/**
 * The tool's answer as { ok, data } from an MCP result; throws with the server's message.
 * The server sends the envelope ({ ok, tool, data, error }) as structuredContent and only the
 * bare data as text, so structuredContent comes first.
 */
function parseResult(result, tool) {
  const text = (result?.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  let body = result?.structuredContent;
  if (!body || typeof body !== 'object' || !('ok' in body)) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    body = parsed && typeof parsed === 'object' && 'ok' in parsed ? parsed : { ok: !result?.isError, data: parsed };
  }
  if (result?.isError || body.ok === false) {
    const err = body.error;
    const message = typeof err === 'string' ? err : err?.message || body.message || text.slice(0, 300) || 'failed';
    throw new Error(`Premiere (${tool}): ${message}`);
  }
  return body;
}

/**
 * @param {{ env?: object, clientFactory?: typeof createStdioMcpClient, exists?: (p: string) => boolean }} [options]
 */
function createPremiere({ env = process.env, clientFactory = createStdioMcpClient, exists = fs.existsSync } = {}) {
  let client = null;

  function getClient() {
    if (client) return client;
    const entry = serverEntry(env);
    if (!exists(entry)) {
      throw new Error('The Premiere Pro MCP server is not installed (npm install -g premiere-pro-mcp).');
    }
    client = clientFactory({
      command: 'node',
      args: [entry],
      env: { ...env, PREMIERE_MCP_TOOL_LIST: ALLOWED_TOOLS.join(',') },
      clientName: 'Premiere MCP',
    });
    return client;
  }

  return {
    /** Calls one allowed tool and returns its `data`. */
    async call(tool, args = {}, { timeoutMs } = {}) {
      if (!ALLOWED_TOOLS.includes(tool)) throw new Error(`Premiere tool not allowed: ${tool}`);
      const result = await getClient().callTool(tool, args, { timeoutMs });
      return parseResult(result, tool).data;
    },
    close: () => client?.close(),
  };
}

module.exports = { createPremiere, parseResult, serverEntry, ALLOWED_TOOLS };
