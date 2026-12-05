import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createStdioMcpClient } = require('../src/main/mcp-stdio.js');
const { createPremiere, parseResult, ALLOWED_TOOLS } = require('../src/main/premiere.js');
const { premiereTools, timecode, safeFileName, freeExportPath, undoFor } = require('../src/main/premiere-tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');
const { TOOL_SPECS } = require('../src/main/tools.js');

// A tiny stdio MCP server: answers initialize and echoes tools/call back as structuredContent.
const FAKE_SERVER = `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
  if (m.method === 'initialize') return reply({ protocolVersion: m.params.protocolVersion, capabilities: {}, serverInfo: { name: 'fake' } });
  const data = { tool: m.params.name, args: m.params.arguments, list: process.env.PREMIERE_MCP_TOOL_LIST };
  reply({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { ok: true, tool: m.params.name, data } });
});`;

test('the stdio client handshakes, calls tools and closes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-'));
  const script = path.join(dir, 'server.js');
  fs.writeFileSync(script, FAKE_SERVER);
  const client = createStdioMcpClient({ command: process.execPath, args: [script], env: { ...process.env, PREMIERE_MCP_TOOL_LIST: 'a,b' }, clientName: 'fake' });
  const result = await client.callTool('get_project_info', { x: 1 });
  assert.deepEqual(result.structuredContent.data, { tool: 'get_project_info', args: { x: 1 }, list: 'a,b' });
  assert.equal(client.running, true);
  client.close();
  assert.equal(client.running, false);
});

test('parseResult prefers the envelope in structuredContent and surfaces errors', () => {
  assert.deepEqual(parseResult({ content: [{ type: 'text', text: '{"name":"P"}' }], structuredContent: { ok: true, data: { name: 'P' } } }, 't').data, { name: 'P' });
  assert.deepEqual(parseResult({ content: [{ type: 'text', text: '{"name":"P"}' }] }, 't').data, { name: 'P' }, 'bare data as text');
  assert.throws(() => parseResult({ structuredContent: { ok: false, error: { message: 'No active sequence' } } }, 't'), /Premiere \(t\): No active sequence/);
  assert.throws(() => parseResult({ isError: true, content: [{ type: 'text', text: 'boom' }] }, 't'), /boom/);
});

test('Jarvis can only call the allowed Premiere tools, and the server is told to list only those', async () => {
  let opts;
  const premiere = createPremiere({
    env: { APPDATA: 'C:\\fake' },
    exists: () => true,
    clientFactory: (o) => { opts = o; return { callTool: async (name) => ({ structuredContent: { ok: true, data: name } }), close() {} }; },
  });
  assert.equal(await premiere.call('get_project_info'), 'get_project_info');
  await assert.rejects(premiere.call('delete_project_item', {}), /not allowed/);
  await assert.rejects(premiere.call('execute_extendscript', {}), /not allowed/);
  assert.equal(opts.env.PREMIERE_MCP_TOOL_LIST, ALLOWED_TOOLS.join(','));
  assert.match(opts.args[0], /premiere-pro-mcp[\\/]dist[\\/]index\.js$/);
  for (const name of ALLOWED_TOOLS) assert.doesNotMatch(name, /script|delete_project|close_project|save_project|import/, `${name} is not a risky tool`);

  const missing = createPremiere({ env: { APPDATA: 'C:\\fake' }, exists: () => false });
  await assert.rejects(missing.call('get_project_info'), /not installed/);
});

test('helpers: timecode, safe export names, never overwriting, undo only when reported', async () => {
  assert.equal(timecode(83.5), '1:23.5');
  assert.equal(timecode(3725), '1:02:05.0');
  assert.equal(safeFileName('..\\..\\Windows\\evil.mp4', 'Seq'), 'Windows evil');
  assert.equal(safeFileName('', 'My/Sequence'), 'My Sequence');
  const taken = new Set([path.join('D', 'Cut.mp4'), path.join('D', 'Cut-2.mp4')]);
  assert.equal(freeExportPath('Cut', 'mp4', (p) => taken.has(p), 'D'), path.join('D', 'Cut-3.mp4'));
  assert.deepEqual(undoFor({}, { undoSteps: null }), {});
  const calls = [];
  const { undo } = undoFor({ call: async (...a) => calls.push(a) }, { undoSteps: 2, undoStackIndex: 41 });
  await undo();
  assert.deepEqual(calls, [['undo', { count: 2, expected_undo_stack_index: 41 }]]);
});

function fakePremiere(extra = {}) {
  const calls = [];
  const data = {
    get_project_info: { name: 'Shoot.prproj', activeSequence: { name: 'Main Cut', videoTracks: 2, audioTracks: 2 } },
    get_clip_at_playhead: { playheadSeconds: 12.5, clips: [
      { nodeId: 'v1', name: 'Interview', trackType: 'video', trackIndex: 0, trackName: 'Video 1', startSeconds: 10, endSeconds: 20 },
      { nodeId: 'a1', name: 'Interview', trackType: 'audio', trackIndex: 0, trackName: 'Audio 1', startSeconds: 10, endSeconds: 20 },
    ] },
    get_timeline_summary: { duration: 300 },
    list_markers: [{ name: 'Old', startSeconds: 50 }],
    get_encoder_presets: { presets: [{ name: 'High bitrate', path: 'C:\\presets\\h264.epr', formatLabel: 'H.264 (MP4)', extension: 'mp4' }] },
    razor_all_tracks: { undoSteps: 1, undoStackIndex: 7 },
    ...extra,
  };
  return { calls, call: async (tool, args) => { calls.push([tool, args]); return data[tool] ?? {}; } };
}

test('edits, markers and exports only propose a card; approving runs exactly what the card showed', async () => {
  const premiere = fakePremiere();
  const cards = [];
  const ctx = { premiere, proposeAction: (c) => cards.push(c) };

  assert.match(await premiereTools.premiere_status.run({}, ctx), /"Main Cut".*\n.*Playhead at 0:12\.5, over Video 1: "Interview"/);
  assert.match(await premiereTools.premiere_markers.run({}, ctx), /0:50\.0 "Old"/);

  await premiereTools.premiere_edit.run({ action: 'razor' }, ctx);
  assert.equal(cards.at(-1).title, 'Cut all tracks at 0:12.5');
  assert.ok(!premiere.calls.some(([t]) => t === 'razor_all_tracks'), 'nothing cut before approval');
  const done = await cards.at(-1).execute();
  assert.deepEqual(premiere.calls.find(([t]) => t === 'razor_all_tracks')[1], { time_seconds: 12.5, track_type: 'both' });
  assert.equal(typeof done.undo, 'function', 'Premiere reported the undo step');

  await premiereTools.premiere_edit.run({ action: 'ripple_delete' }, ctx);
  await cards.at(-1).execute();
  assert.deepEqual(premiere.calls.find(([t]) => t === 'ripple_delete')[1], { node_id: 'v1' });

  await premiereTools.premiere_edit.run({ action: 'audio_level', level_db: -6 }, ctx);
  await cards.at(-1).execute();
  assert.deepEqual(premiere.calls.find(([t]) => t === 'adjust_audio_levels')[1], { node_id: 'a1', level_db: -6 });
  assert.match(await premiereTools.premiere_edit.run({ action: 'audio_level', level_db: 40 }, ctx), /between -60 and 15/);

  await premiereTools.premiere_add_marker.run({ name: 'B-roll', color: 'blue' }, ctx);
  const marker = await cards.at(-1).execute();
  assert.deepEqual(premiere.calls.find(([t]) => t === 'add_marker')[1], { time_seconds: 12.5, name: 'B-roll', comments: '', color: 6 });
  assert.equal(typeof marker.undo, 'function', 'no marker was at 12.5 s, so Undo can delete it');

  await premiereTools.premiere_export.run({ format: 'H.264', file_name: 'final cut' }, ctx);
  const card = cards.at(-1);
  assert.match(card.details.join('\n'), /Preset: High bitrate \(H\.264 \(MP4\)\)/);
  assert.match(card.details.join('\n'), /Jarvis Exports[\\/]final cut(-\d+)?\.mp4/);
  assert.ok(!premiere.calls.some(([t]) => t === 'export_sequence'), 'nothing renders before approval');
});

test('a marker at a time that already has one gets no Undo (it would delete the old marker)', async () => {
  const premiere = fakePremiere({ list_markers: [{ name: 'Old', startSeconds: 12.5 }] });
  const cards = [];
  await premiereTools.premiere_add_marker.run({ name: 'New' }, { premiere, proposeAction: (c) => cards.push(c) });
  const done = await cards[0].execute();
  assert.equal(done.undo, undefined);
});

test('Premiere tools are registered; reads count as private data', () => {
  const names = TOOL_SPECS.map((t) => t.function.name);
  for (const n of Object.keys(premiereTools)) assert.ok(names.includes(n), n);
  assert.ok(PRIVATE_TOOLS.has('premiere_status'));
  assert.ok(PRIVATE_TOOLS.has('premiere_markers'));
});
