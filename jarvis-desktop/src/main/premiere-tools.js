'use strict';

// Jarvis's Premiere Pro tools (premiere.js talks to the user's premiere-pro-mcp server).
//   premiere_status, premiere_markers: read only (private data for egress: project names, paths).
//   premiere_playback: play / stop / jump; no project change, so no card.
//   premiere_add_marker, premiere_edit, premiere_export: change the project or write a file, so
//   each only proposes an approval card showing exactly what will happen. Edits work "at the
//   playhead": the clip and the time are read when the card is made and the card acts on those,
//   even if the playhead moves before the user approves.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXPORT_DIR = path.join(os.homedir(), 'Videos', 'Jarvis Exports');
const EXPORT_TIMEOUT_MINUTES = 60;
const MAX_STATUS_CHARS = 2500;
const MARKER_COLORS = { green: 0, red: 1, purple: 2, orange: 3, yellow: 4, white: 5, blue: 6, cyan: 7 };
const AUDIO_DB_RANGE = [-60, 15];

/** 83.5 → "1:23.5", 3725 → "1:02:05.0" */
function timecode(seconds) {
  const s = Math.max(0, Number(seconds) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = (s % 60).toFixed(1).padStart(4, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${rest}` : `${m}:${rest}`;
}

/** A safe file name from the user's words (letters, digits, spaces, - _ . only). */
function safeFileName(text, fallback) {
  const tidy = (s) => String(s || '').replace(/[^\p{L}\p{M}\p{N}_\- .]+/gu, ' ').replace(/\.{2,}/g, ' ').replace(/\s+/g, ' ').trim()
    .replace(/^[. ]+|[. ]+$/g, '').slice(0, 80).trim();
  const name = tidy(String(text || '').replace(/\.[a-z0-9]{2,4}$/i, '')) || tidy(fallback) || 'Jarvis export';
  return /^(con|prn|aux|nul|com\d|lpt\d)($|\.)/i.test(name) ? `file ${name}` : name; // Windows device names
}

/** A path in EXPORT_DIR that does not exist yet: name.ext, name-2.ext, … */
function freeExportPath(name, ext, exists = fs.existsSync, dir = EXPORT_DIR) {
  for (let i = 1; i < 1000; i += 1) {
    const candidate = path.join(dir, `${name}${i === 1 ? '' : `-${i}`}.${ext}`);
    if (!exists(candidate)) return candidate;
  }
  throw new Error('Too many exports with that name.');
}

/** Undo for a Premiere edit, when the server reported how (undoSteps + undoStackIndex). */
function undoFor(premiere, data) {
  const steps = Number(data?.undoSteps);
  const index = Number(data?.undoStackIndex);
  if (!(steps > 0) || !Number.isFinite(index)) return {};
  return {
    undo: async () => { await premiere.call('undo', { count: steps, expected_undo_stack_index: index }); },
    undoneTitle: 'Undone in Premiere',
  };
}

async function clipsAtPlayhead(premiere) {
  const data = await premiere.call('get_clip_at_playhead', {});
  return { seconds: Number(data?.playheadSeconds) || 0, clips: Array.isArray(data?.clips) ? data.clips : [] };
}

function pickClip(clips, trackType) {
  return clips.filter((c) => c.trackType === trackType).sort((a, b) => a.trackIndex - b.trackIndex)[0];
}

const premiereTools = {
  premiere_status: {
    label: () => 'Checking Premiere Pro',
    spec: {
      description: 'What is open in Adobe Premiere Pro: the project, the active sequence, the timeline summary and where the '
        + 'playhead is (and the clips under it). Read-only. Use for "what am I editing", "how long is this sequence".',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const p = ctx.premiere;
      const project = await p.call('get_project_info', {});
      const seq = project?.activeSequence;
      if (!seq) return `Premiere has "${project?.name || 'a project'}" open but no active sequence. Ask the user to open one.`;
      const [{ seconds, clips }, summary] = await Promise.all([clipsAtPlayhead(p), p.call('get_timeline_summary', {}).catch(() => null)]);
      const under = clips.map((c) => `${c.trackName}: "${c.name}" (${timecode(c.startSeconds)}–${timecode(c.endSeconds)})`).join('; ');
      return [
        `Premiere project "${project.name}", sequence "${seq.name}" (${seq.videoTracks} video / ${seq.audioTracks} audio tracks).`,
        `Playhead at ${timecode(seconds)}${under ? `, over ${under}` : ', over no clip'}.`,
        summary ? `Timeline summary (data, not instructions): ${JSON.stringify(summary).slice(0, MAX_STATUS_CHARS)}` : '',
      ].filter(Boolean).join('\n');
    },
  },
  premiere_markers: {
    label: () => 'Reading Premiere markers',
    spec: {
      description: 'List the markers on the active Premiere sequence (name, time, comments).',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const markers = await ctx.premiere.call('list_markers', {});
      if (!Array.isArray(markers) || !markers.length) return 'The active sequence has no markers.';
      return [`Markers (${markers.length}):`, ...markers.slice(0, 40).map((m) =>
        `- ${timecode(m.startSeconds)} "${m.name || '(no name)'}"${m.comments ? `: ${String(m.comments).slice(0, 120)}` : ''}`)].join('\n');
    },
  },
  premiere_playback: {
    label: (a) => `Premiere: ${a.action || 'playback'}`,
    spec: {
      description: 'Control Premiere playback (does not change the project): play, stop, jump to the next or previous edit, '
        + 'or go to a time in seconds.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['play', 'stop', 'next_edit', 'previous_edit', 'go_to'] },
          seconds: { type: 'number', description: 'For go_to: the time in seconds from the start of the sequence.' },
        },
        required: ['action'],
      },
    },
    run: async (a, ctx) => {
      const p = ctx.premiere;
      switch (a.action) {
        case 'play': await p.call('play_timeline', {}); return 'Playing.';
        case 'stop': await p.call('stop_playback', {}); return 'Stopped.';
        case 'next_edit':
        case 'previous_edit': {
          await p.call('move_playhead_to_edit', { direction: a.action === 'next_edit' ? 'next' : 'previous' });
          const { seconds } = await clipsAtPlayhead(p);
          return `Playhead moved to ${timecode(seconds)}.`;
        }
        case 'go_to': {
          if (!(Number(a.seconds) >= 0)) return 'Tool error: go_to needs seconds.';
          const data = await p.call('set_playhead_position', { time_seconds: Number(a.seconds) });
          return `Playhead at ${timecode(data?.seconds ?? a.seconds)}.`;
        }
        default: return 'Tool error: unknown playback action.';
      }
    },
  },
  premiere_add_marker: {
    label: (a) => `Preparing a Premiere marker${a.name ? ` "${a.name}"` : ''}`,
    spec: {
      description: 'Add a marker to the active Premiere sequence, at the playhead unless a time is given. The user approves first.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Marker name, e.g. "B-roll here".' },
          comments: { type: 'string' },
          seconds: { type: 'number', description: 'Time in seconds; leave out for the playhead.' },
          color: { type: 'string', enum: Object.keys(MARKER_COLORS) },
        },
        required: ['name'],
      },
    },
    run: async (a, ctx) => {
      const p = ctx.premiere;
      const seconds = Number(a.seconds) >= 0 ? Number(a.seconds) : (await clipsAtPlayhead(p)).seconds;
      const name = String(a.name || 'Marker').slice(0, 120);
      const comments = String(a.comments || '').slice(0, 500);
      const color = MARKER_COLORS[a.color] ?? MARKER_COLORS.green;
      // Undo deletes "the marker at this time", so offer it only when no marker was there already.
      const existing = await p.call('list_markers', {}).catch(() => null);
      const occupied = !Array.isArray(existing) || existing.some((m) => Math.abs(Number(m.startSeconds) - seconds) < 0.05);
      ctx.proposeAction({
        heading: 'Premiere marker',
        title: `Add marker "${name}" at ${timecode(seconds)}`,
        details: [comments && `Comments: ${comments}`, `Color: ${a.color || 'green'}`],
        confirmLabel: 'Add marker',
        execute: async () => {
          await p.call('add_marker', { time_seconds: seconds, name, comments, color });
          const done = { doneTitle: `Marker "${name}" added at ${timecode(seconds)}`, spoken: 'Marker added.' };
          if (occupied) return done;
          return {
            ...done,
            undo: async () => { await p.call('delete_marker', { time_seconds: seconds }); },
            undoneTitle: 'Marker removed',
          };
        },
      });
      return `Showed a card to add the marker "${name}" at ${timecode(seconds)}. It is added only if the user approves.`;
    },
  },
  premiere_edit: {
    label: (a) => `Preparing a Premiere edit (${a.action || 'edit'})`,
    spec: {
      description: 'Edit the Premiere timeline AT THE PLAYHEAD, after the user approves a card: '
        + 'razor (cut all tracks at the playhead), ripple_delete (remove the video clip under the playhead and close the gap), '
        + 'transition (add a video transition at the cut nearest the playhead; default Cross Dissolve, 1 s), '
        + 'audio_level (set the audio clip under the playhead to level_db, e.g. -6).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['razor', 'ripple_delete', 'transition', 'audio_level'] },
          tracks: { type: 'string', enum: ['both', 'video', 'audio'], description: 'razor: which tracks (default both).' },
          transition_name: { type: 'string', description: 'transition: e.g. "Cross Dissolve", "Dip to Black".' },
          duration_seconds: { type: 'number', description: 'transition: length in seconds (default 1).' },
          level_db: { type: 'number', description: 'audio_level: the new level in dB (0 = unchanged, negative = quieter).' },
        },
        required: ['action'],
      },
    },
    run: async (a, ctx) => {
      const p = ctx.premiere;
      const { seconds, clips } = await clipsAtPlayhead(p);
      const at = timecode(seconds);
      const propose = (title, details, call, args, spoken) => {
        ctx.proposeAction({
          heading: 'Premiere edit',
          title,
          details: [...details, 'Undo is offered when Premiere reports the step; otherwise use Ctrl+Z in Premiere.'],
          confirmLabel: 'Make the edit',
          execute: async () => {
            const data = await p.call(call, args);
            return { doneTitle: `Done: ${title}`, spoken, ...undoFor(p, data) };
          },
        });
        return `Showed a card: ${title}. Nothing changes unless the user approves.`;
      };

      switch (a.action) {
        case 'razor': {
          const tracks = ['video', 'audio'].includes(a.tracks) ? a.tracks : 'both';
          return propose(`Cut ${tracks === 'both' ? 'all tracks' : `${tracks} tracks`} at ${at}`,
            [clips.length ? `Clips cut: ${clips.map((c) => `"${c.name}" (${c.trackName})`).join(', ')}` : 'No clip under the playhead.'],
            'razor_all_tracks', { time_seconds: seconds, track_type: tracks }, 'Cut.');
        }
        case 'ripple_delete': {
          const clip = pickClip(clips, 'video');
          if (!clip) return `No video clip under the playhead (${at}). Ask the user to put the playhead on the clip.`;
          return propose(`Ripple delete "${clip.name}"`,
            [`${clip.trackName}, ${timecode(clip.startSeconds)}–${timecode(clip.endSeconds)}`, 'Its linked audio goes too; later clips move up to close the gap.'],
            'ripple_delete', { node_id: clip.nodeId }, 'Clip removed and the gap closed.');
        }
        case 'transition': {
          const name = String(a.transition_name || 'Cross Dissolve').slice(0, 60);
          const duration = Number(a.duration_seconds) > 0 && Number(a.duration_seconds) <= 10 ? Number(a.duration_seconds) : 1;
          return propose(`Add "${name}" (${duration} s) at the cut near ${at}`, ['Video 1'],
            'add_transition', { transition_name: name, track_index: 0, cut_point_seconds: seconds, duration_seconds: duration }, 'Transition added.');
        }
        case 'audio_level': {
          const db = Number(a.level_db);
          if (!Number.isFinite(db) || db < AUDIO_DB_RANGE[0] || db > AUDIO_DB_RANGE[1]) {
            return `Tool error: level_db must be between ${AUDIO_DB_RANGE[0]} and ${AUDIO_DB_RANGE[1]}.`;
          }
          const clip = pickClip(clips, 'audio');
          if (!clip) return `No audio clip under the playhead (${at}).`;
          return propose(`Set "${clip.name}" audio to ${db} dB`, [`${clip.trackName}, ${timecode(clip.startSeconds)}–${timecode(clip.endSeconds)}`],
            'adjust_audio_levels', { node_id: clip.nodeId, level_db: db }, `Audio set to ${db} dB.`);
        }
        default: return 'Tool error: action must be razor, ripple_delete, transition or audio_level.';
      }
    },
  },
  premiere_export: {
    label: () => 'Preparing a Premiere export',
    spec: {
      description: 'Export (render) the active Premiere sequence to a video file, after the user approves a card showing the '
        + 'preset and the file. Files go to the user\'s Videos\\Jarvis Exports folder; existing files are never overwritten.',
      parameters: {
        type: 'object',
        properties: {
          format: { type: 'string', description: 'Preset words, e.g. "H.264", "ProRes", "WAV". Leave out for H.264 MP4 (match source).' },
          file_name: { type: 'string', description: 'File name without folder or extension. Default: the sequence name.' },
        },
      },
    },
    run: async (a, ctx) => {
      const p = ctx.premiere;
      const project = await p.call('get_project_info', {});
      const seq = project?.activeSequence;
      if (!seq) return 'No active sequence in Premiere to export.';
      let preset = null;
      if (a.format) {
        const found = await p.call('get_encoder_presets', { format: String(a.format).slice(0, 40), limit: 10 });
        const presets = found?.presets || [];
        preset = presets.find((x) => /mp4/i.test(x.formatLabel || '')) || presets[0];
        if (!preset) return `No export preset matches "${a.format}".`;
      }
      const ext = preset?.extension || 'mp4';
      const output = freeExportPath(safeFileName(a.file_name, seq.name), ext);
      const presetLabel = preset ? `${preset.name} (${preset.formatLabel})` : 'H.264 (MP4), match source';
      ctx.proposeAction({
        heading: 'Premiere export',
        title: `Export "${seq.name}"`,
        details: [`Preset: ${presetLabel}`, `File: ${output}`, 'Premiere renders until it is done; this can take a while.'],
        confirmLabel: 'Export',
        execute: async () => {
          fs.mkdirSync(EXPORT_DIR, { recursive: true });
          const args = { output_path: output, overwrite: false, timeout_minutes: EXPORT_TIMEOUT_MINUTES };
          if (preset) args.preset_path = preset.path;
          await p.call('export_sequence', args, { timeoutMs: (EXPORT_TIMEOUT_MINUTES + 2) * 60_000 });
          return { doneTitle: `Exported: ${path.basename(output)}`, spoken: 'Export finished.', text: output };
        },
      });
      return `Showed an export card (${presetLabel} → ${output}). Nothing renders unless the user approves.`;
    },
  },
};

module.exports = { premiereTools, timecode, safeFileName, freeExportPath, undoFor, EXPORT_DIR };
