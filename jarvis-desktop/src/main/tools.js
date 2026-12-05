'use strict';

// The tools the Jarvis agent may call. They look things up and never run
// arbitrary commands, send mail or spend money; changes to outside accounts go
// through proposeAction. One fixed exception: refresh_monday_graph runs
// kg/refresh_monday.py (no model-supplied arguments), which only reads
// monday.com and rewrites the local knowledge graph. Results from the web are
// untrusted text and are handed back to the model as data.

const { spawn } = require('node:child_process');
const os = require('node:os');
const path = require('node:path');
const { readSettings } = require('./settings');
const { fetchWeather, formatWeather } = require('./weather');
const knowledge = require('./knowledge');
const egress = require('./egress');
const memoryLib = require('./memory');
const { hermesTools } = require('./hermes');
const { recipeTools } = require('./recipe-tools');
const { panelTools } = require('./panel-tools');
const { reminderTools } = require('./reminder-tools');
const { telegramTools } = require('./telegram-tools');
const { premiereTools } = require('./premiere-tools');
const { briefTools } = require('./daily-brief');
const { visionTools } = require('./vision-tools');
const { freebuffTools } = require('./freebuff-tools');
const { shoppingTools } = require('./shopping-tools');
const { foodTools } = require('./food-tools');
const { outlookTools } = require('./outlook-tools');
const { dropboxTools } = require('./dropbox-tools');
const { knowledgeTools } = require('./knowledge-tools');
const { documentTools } = require('./document-tools');
const { mediaTools } = require('./media-tools');
const { notesTools } = require('./notes-tools');
const { systemTools } = require('./system-tools');
const { focusTools } = require('./focus');
const { healthTools } = require('./health');
const { draftTools } = require('./draft-tools');
const { downloadsTools } = require('./downloads-tools');
const { moneyTools } = require('./money-tools');
const { clockifyTools } = require('./clockify-tools');
const { mondayPulseTools } = require('./monday-pulse');
const { freshenQuery } = require('./search-utils');

const { venvBin, venvPython } = require('./platform');
const OPENJARVIS_VENV = path.join(os.homedir(), 'OpenJarvis', '.venv');
const JARVIS_EXE = process.env.JARVIS_EXE || venvBin(OPENJARVIS_VENV, 'jarvis');
const OPENJARVIS_PYTHON = venvPython(path.dirname(path.dirname(JARVIS_EXE)));
const RUN_TOOL_SCRIPT = path.join(__dirname, 'run_tool.py');
const TOOL_TIMEOUT_MS = 45_000;
const MAX_RESULT_CHARS = 6000;

// ---------- web (OpenJarvis web_search: keyless You.com, DuckDuckGo fallback) ----------

function runWebTool(query, maxResults, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(OPENJARVIS_PYTHON, ['-I', RUN_TOOL_SCRIPT], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), TOOL_TIMEOUT_MS);
    const onAbort = () => child.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => reject(new Error(`Web tool unavailable: ${e.message}`)));
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('stopped'));
      try {
        const parsed = JSON.parse(out.trim().split(/\r?\n/).pop() || '{}');
        resolve(parsed.success ? parsed.content : `Search failed: ${parsed.content}`);
      } catch {
        reject(new Error(`Web tool failed (exit ${code}): ${err.trim().split(/\r?\n/).pop() || 'no output'}`));
      }
    });
    child.stdin.end(JSON.stringify({ query, max_results: maxResults }));
  });
}

// ---------- weather (Open-Meteo via weather.js) ----------

async function getWeather({ location } = {}, signal) {
  const where = (typeof location === 'string' && location.trim()) || readSettings().homeLocation;
  if (!where) return 'No location given and no home location set. Ask the user which city they mean.';
  return formatWeather(await fetchWeather(where, signal));
}

// ---------- calendar ----------

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

function formatCalendarEvent(e) {
  if (e.allDay) {
    const day = new Date(`${e.start}T12:00:00`).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
    return `${day}, all day: ${e.title}${e.location ? ` @ ${e.location}` : ''}`;
  }
  const start = new Date(e.start);
  const end = new Date(e.end);
  const day = start.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const time = (d) => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day}, ${time(start)}–${time(end)}: ${e.title}${e.location ? ` @ ${e.location}` : ''}`;
}

/** Event input in the jarvis-inbox format from the tool's arguments. */
function eventInput(a) {
  return {
    summary: String(a.title || ''),
    start: String(a.start || ''),
    ...(a.end ? { end: String(a.end) } : {}),
    ...(a.duration_minutes ? { durationMinutes: Number(a.duration_minutes) } : {}),
    ...(a.location ? { location: String(a.location) } : {}),
    ...(a.notes ? { description: String(a.notes) } : {}),
  };
}

// ---------- monday.com ----------

const MAX_TASK_LINES = 40;
const mondayNorm = (s) => String(s ?? '').trim().toLowerCase();

async function loadBoard(monday, boardRef) {
  const board = await monday.resolveBoard(boardRef);
  const full = await monday.getBoard(board.id);
  const items = full.items_page.items;
  return { board: full, items, summaries: items.map((i) => monday.summarizeItem(i, full.columns)) };
}

function taskLine(t) {
  return `[${t.id}] ${t.name} — ${t.status || 'no status'} — ${t.people || 'unassigned'}${t.due ? ` — due ${t.due}` : ''}${t.group ? ` (${t.group})` : ''}`;
}

const mondayTools = {
  monday_boards: {
    label: () => 'Looking at your monday.com boards',
    spec: {
      description: 'List the user\'s monday.com boards.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const boards = await ctx.monday.listBoards();
      if (!boards.length) return 'No monday.com boards found.';
      return ['monday.com boards:', ...boards.map((b) => `- ${b.name} (${b.items_count ?? '?'} items${b.workspace?.name ? `, ${b.workspace.name}` : ''})`)].join('\n');
    },
  },
  monday_tasks: {
    label: (a) => `Reading ${a.board || 'your'} board on monday.com`,
    spec: {
      description: 'List tasks on a monday.com board, optionally only those assigned to someone or with a given status. Each line starts with the task id.',
      parameters: {
        type: 'object',
        properties: {
          board: { type: 'string', description: 'Board name (or id). May be omitted if the user has one board.' },
          assigned_to: { type: 'string', description: '"me" or a person\'s name to filter by owner.' },
          status: { type: 'string', description: 'Only tasks with this status label, e.g. "Stuck".' },
        },
      },
    },
    run: async (a, ctx) => {
      const { board, summaries } = await loadBoard(ctx.monday, a.board || '');
      let tasks = summaries;
      if (a.assigned_to) {
        const who = await ctx.monday.resolveUser(a.assigned_to);
        tasks = tasks.filter((t) => mondayNorm(t.people).includes(mondayNorm(who.name)));
      }
      if (a.status) tasks = tasks.filter((t) => mondayNorm(t.status) === mondayNorm(a.status));
      if (!tasks.length) return `No matching tasks on "${board.name}".`;
      const shown = tasks.slice(0, MAX_TASK_LINES);
      return [`"${board.name}": ${tasks.length} matching task(s)${tasks.length > shown.length ? `, first ${shown.length} shown` : ''}:`, ...shown.map(taskLine)].join('\n');
    },
  },
  monday_create_task: {
    label: (a) => `Preparing task "${a.name || ''}" on monday.com`,
    spec: {
      description: 'Propose a new task on a monday.com board, optionally assigned to someone with a status and due date. The user must approve before it is created.',
      parameters: {
        type: 'object',
        properties: {
          board: { type: 'string', description: 'Board name (or id).' },
          name: { type: 'string', description: 'Task title.' },
          group: { type: 'string', description: 'Optional group (section) name on the board.' },
          assignee: { type: 'string', description: 'Optional: "me" or a teammate\'s name.' },
          status: { type: 'string', description: 'Optional status label that exists on the board.' },
          due_date: { type: 'string', description: 'Optional due date YYYY-MM-DD.' },
        },
        required: ['name'],
      },
    },
    run: async (a, ctx) => {
      const name = String(a.name || '').trim();
      if (!name) throw new Error('The task needs a name.');
      const { board } = await loadBoard(ctx.monday, a.board || '');
      const group = a.group ? ctx.monday.pickByName(board.groups.map((g) => ({ id: g.id, name: g.title })), a.group, 'group') : null;
      const assignee = a.assignee ? await ctx.monday.resolveUser(a.assignee) : null;
      const columnValues = ctx.monday.buildColumnValues(board.columns, {
        ...(a.status ? { status: String(a.status) } : {}),
        ...(assignee ? { assigneeIds: [assignee.id] } : {}),
        ...(a.due_date ? { dueDate: String(a.due_date) } : {}),
      });
      ctx.proposeAction({
        heading: 'Create a monday.com task?',
        title: name,
        details: [
          `Board: ${board.name}${group ? ` › ${group.name}` : ''}`,
          assignee && `Assign to: ${assignee.name}`,
          a.status && `Status: ${a.status}`,
          a.due_date && `Due: ${a.due_date}`,
        ],
        confirmLabel: 'Create',
        execute: async () => {
          const itemId = await ctx.monday.createItem({ boardId: board.id, groupId: group?.id, name, columnValues });
          return {
            doneTitle: `✓ Created: ${name}`,
            spoken: `Done. "${name}" is on ${board.name}${assignee ? `, assigned to ${assignee.name}` : ''}.`,
            memory: `Created monday.com task "${name}" (id ${itemId}) on board "${board.name}"${assignee ? `, assigned to ${assignee.name}` : ''}.`,
            link: await ctx.monday.itemLink(board.id, itemId),
            linkLabel: 'Open in monday.com',
            undo: () => ctx.monday.deleteItem(itemId),
            undoneTitle: `Deleted: ${name}`,
          };
        },
      });
      return `Proposed creating "${name}" on "${board.name}". Nothing is created yet: the user must approve it (button or "yes"). Briefly say what you are about to do and ask them to confirm.`;
    },
  },
  monday_update_task: {
    label: (a) => `Preparing a change to "${a.task || ''}" on monday.com`,
    spec: {
      description: 'Propose changes to an existing monday.com task: status, assignee (assign to someone), due date or name. The user must approve before anything changes.',
      parameters: {
        type: 'object',
        properties: {
          board: { type: 'string', description: 'Board name (or id).' },
          task: { type: 'string', description: 'Task id or name.' },
          status: { type: 'string' },
          assignee: { type: 'string', description: '"me" or a teammate\'s name. Replaces the current owner.' },
          due_date: { type: 'string', description: 'YYYY-MM-DD' },
          new_name: { type: 'string' },
        },
        required: ['task'],
      },
    },
    run: async (a, ctx) => {
      const { board, items, summaries } = await loadBoard(ctx.monday, a.board || '');
      const ref = String(a.task || '').trim();
      const target = /^\d+$/.test(ref) && summaries.find((t) => t.id === ref)
        ? summaries.find((t) => t.id === ref)
        : ctx.monday.pickByName(summaries, ref, 'task');
      const raw = items.find((i) => String(i.id) === target.id);
      const assignee = a.assignee ? await ctx.monday.resolveUser(a.assignee) : null;
      const columnValues = ctx.monday.buildColumnValues(board.columns, {
        ...(a.status ? { status: String(a.status) } : {}),
        ...(assignee ? { assigneeIds: [assignee.id] } : {}),
        ...(a.due_date ? { dueDate: String(a.due_date) } : {}),
      });
      const newName = String(a.new_name || '').trim();
      if (newName) columnValues.name = newName;
      if (!Object.keys(columnValues).length) throw new Error('Nothing to change: give a status, assignee, due date or new name.');

      // Undo restores the previous values, offered only when every one of them is known.
      const previous = {};
      for (const colId of Object.keys(columnValues)) {
        if (colId === 'name') {
          previous.name = target.name;
          continue;
        }
        const before = raw.column_values.find((v) => v.id === colId)?.value;
        previous[colId] = before ? JSON.parse(before) : undefined;
      }
      const canRestore = Object.values(previous).every((v) => v !== undefined);

      ctx.proposeAction({
        heading: 'Change this monday.com task?',
        title: target.name,
        details: [
          `Board: ${board.name}`,
          a.status && `Status: ${target.status || 'none'} → ${a.status}`,
          assignee && `Owner: ${target.people || 'unassigned'} → ${assignee.name}`,
          a.due_date && `Due: ${target.due || 'none'} → ${a.due_date}`,
          newName && `Rename to: ${newName}`,
        ],
        confirmLabel: 'Apply',
        execute: async () => {
          await ctx.monday.changeColumns({ boardId: board.id, itemId: target.id, columnValues });
          return {
            doneTitle: `✓ Updated: ${newName || target.name}`,
            spoken: assignee ? `Done. ${target.name} is now assigned to ${assignee.name}.` : `Done. ${target.name} is updated.`,
            memory: `Updated monday.com task "${target.name}" (id ${target.id}) on "${board.name}".`,
            link: await ctx.monday.itemLink(board.id, target.id),
            linkLabel: 'Open in monday.com',
            ...(canRestore ? {
              undo: () => ctx.monday.changeColumns({ boardId: board.id, itemId: target.id, columnValues: previous }),
              undoneTitle: `Restored: ${target.name}`,
            } : {}),
          };
        },
      });
      return `Proposed changes to "${target.name}". Nothing has changed yet: the user must approve it (button or "yes"). Briefly say what will change and ask them to confirm.`;
    },
  },
};

// ---------- Spotify ----------

const { pickByName } = require('./monday'); // generic name matcher (exact → prefix → contains)

const SPOTIFY_ACTIONS = ['pause', 'resume', 'next', 'previous', 'volume', 'shuffle_on', 'shuffle_off', 'repeat_track', 'repeat_all', 'repeat_off', 'seek'];
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/** A playlist of the user's own by name, or null. */
async function ownPlaylist(spotify, name) {
  try {
    return pickByName(await spotify.playlists(), name, 'playlist');
  } catch {
    return null;
  }
}

const spotifyTools = {
  spotify_now_playing: {
    label: () => 'Checking Spotify',
    spec: { description: 'What is playing on Spotify right now, on which device, volume, shuffle and repeat.', parameters: { type: 'object', properties: {} } },
    run: async (_a, ctx) => {
      const p = await ctx.spotify.nowPlaying();
      if (!p) return 'Nothing is playing on Spotify.';
      return `${p.isPlaying ? 'Playing' : 'Paused'}: ${p.what} (${mmss(p.progress)} of ${mmss(p.duration)}) on ${p.device}, volume ${p.volume}%, shuffle ${p.shuffle ? 'on' : 'off'}, repeat ${p.repeat}.`;
    },
  },
  spotify_search: {
    label: (a) => `Searching Spotify: ${a.query}`,
    spec: {
      description: 'Search Spotify for songs, artists, albums or playlists. Returns names with their Spotify URIs.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          type: { type: 'string', enum: ['track', 'artist', 'album', 'playlist'], description: 'Default track.' },
        },
        required: ['query'],
      },
    },
    run: async (a, ctx) => {
      const results = await ctx.spotify.search(String(a.query || ''), a.type || 'track', 8);
      if (!results.length) return `No Spotify results for "${a.query}".`;
      return results.map((r) => `- ${ctx.spotify.describe(r)} — ${r.uri}`).join('\n');
    },
  },
  spotify_play: {
    label: (a) => (a.query ? `Playing ${a.query} on Spotify` : 'Resuming Spotify'),
    spec: {
      description: 'Play music on Spotify: a song, artist, album or playlist by name (the user\'s own playlists are checked first), or a Spotify URI. With no query, resumes playback. Opens the Spotify app if needed.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to play, e.g. "Get Lucky", "Daft Punk", "my Chill playlist".' },
          type: { type: 'string', enum: ['track', 'artist', 'album', 'playlist'], description: 'What kind of thing the query is. Default track.' },
          uri: { type: 'string', description: 'A spotify: URI from spotify_search, if known.' },
        },
      },
    },
    run: async (a, ctx) => {
      const query = String(a.query || '').replace(/^my\s+/i, '').replace(/\s+playlist$/i, '').trim();
      let uri = a.uri ? String(a.uri) : undefined;
      if (!uri && query && (a.type === 'playlist' || /playlist/i.test(String(a.query)))) {
        const mine = await ownPlaylist(ctx.spotify, query);
        if (mine) uri = mine.uri;
      }
      const { playing, device } = await ctx.spotify.play({ query: uri ? undefined : query || undefined, type: a.type, uri });
      return `Now playing ${playing} on ${device}.`;
    },
  },
  spotify_control: {
    label: (a) => `Spotify: ${String(a.action || '').replace(/_/g, ' ')}${a.value !== undefined ? ` ${a.value}` : ''}`,
    spec: {
      description: 'Control Spotify playback: pause, resume, next, previous, volume (value 0-100), shuffle_on/off, repeat_track, repeat_all, repeat_off, seek (value = seconds).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: SPOTIFY_ACTIONS },
          value: { type: 'number', description: 'Volume percent for "volume", seconds for "seek".' },
        },
        required: ['action'],
      },
    },
    run: async (a, ctx) => `Spotify ${String(a.action).replace(/_/g, ' ')}: ${await ctx.spotify.control(String(a.action), a.value)}.`,
  },
  spotify_queue: {
    label: (a) => `Queueing ${a.query} on Spotify`,
    spec: {
      description: 'Add a song to the Spotify queue (plays after the current one).',
      parameters: { type: 'object', properties: { query: { type: 'string', description: 'Song name, optionally with artist.' } }, required: ['query'] },
    },
    run: async (a, ctx) => {
      const [track] = await ctx.spotify.search(String(a.query || ''), 'track', 1);
      if (!track) return `No song on Spotify matches "${a.query}".`;
      await ctx.spotify.queue(track.uri);
      return `Queued ${ctx.spotify.describe(track)}.`;
    },
  },
  spotify_playlists: {
    label: () => 'Reading your Spotify playlists',
    spec: { description: 'List the user\'s own Spotify playlists.', parameters: { type: 'object', properties: {} } },
    run: async (_a, ctx) => {
      const lists = await ctx.spotify.playlists();
      return lists.length ? lists.map((p) => `- ${p.name} (${p.tracks?.total ?? '?'} songs)`).join('\n') : 'No playlists.';
    },
  },
  spotify_launch: {
    label: () => 'Opening Spotify',
    spec: { description: 'Open the Spotify app.', parameters: { type: 'object', properties: {} } },
    run: async (_a, ctx) => {
      ctx.spotify.launch();
      return 'Opened Spotify.';
    },
  },
  spotify_like: {
    label: () => 'Preparing to like this song',
    spec: { description: 'Propose saving the currently playing song to the user\'s Liked Songs. The user approves first.', parameters: { type: 'object', properties: {} } },
    run: async (_a, ctx) => {
      const p = await ctx.spotify.nowPlaying();
      if (!p?.id) return 'Nothing is playing to like.';
      ctx.proposeAction({
        heading: 'Add to your Liked Songs?',
        title: p.what,
        details: [],
        confirmLabel: 'Like',
        execute: async () => {
          await ctx.spotify.saveTrack(p.id);
          return {
            doneTitle: `✓ Liked: ${p.what}`,
            spoken: 'Done, it\'s in your Liked Songs.',
            undo: () => ctx.spotify.unsaveTrack(p.id),
            undoneTitle: `Removed from Liked Songs: ${p.what}`,
          };
        },
      });
      return `Proposed liking ${p.what}. Not saved yet: ask the user to confirm.`;
    },
  },
  spotify_add_to_playlist: {
    label: (a) => `Preparing to add to "${a.playlist}"`,
    spec: {
      description: 'Propose adding a song (the current one if no song is given) to one of the user\'s playlists. The user approves first.',
      parameters: {
        type: 'object',
        properties: {
          playlist: { type: 'string', description: 'Name of one of the user\'s playlists.' },
          song: { type: 'string', description: 'Song to add; omit for the one playing now.' },
        },
        required: ['playlist'],
      },
    },
    run: async (a, ctx) => {
      const list = pickByName(await ctx.spotify.playlists(), String(a.playlist || ''), 'playlist');
      let track;
      if (a.song) {
        [track] = await ctx.spotify.search(String(a.song), 'track', 1);
        if (!track) return `No song on Spotify matches "${a.song}".`;
      }
      const p = track ? null : await ctx.spotify.nowPlaying();
      const uri = track?.uri || p?.uri;
      const what = track ? ctx.spotify.describe(track) : p?.what;
      if (!uri) return 'Nothing is playing; say which song to add.';
      ctx.proposeAction({
        heading: `Add to "${list.name}"?`,
        title: what,
        details: [],
        confirmLabel: 'Add',
        execute: async () => {
          const snapshot = await ctx.spotify.addToPlaylist(list.id, uri);
          return {
            doneTitle: `✓ Added to ${list.name}: ${what}`,
            spoken: `Done, added to ${list.name}.`,
            undo: () => ctx.spotify.removeFromPlaylist(list.id, uri, snapshot),
            undoneTitle: `Removed from ${list.name}: ${what}`,
          };
        },
      });
      return `Proposed adding ${what} to "${list.name}". Not added yet: ask the user to confirm.`;
    },
  },
};

// ---------- memory (rules, personality, facts about the user) ----------

const MEMORY_KIND_PARAM = {
  type: 'string',
  enum: ['rule', 'fact', 'personality'],
  description: 'rule = standing instruction for how Jarvis behaves; fact = something about the user; personality = how Jarvis talks (replaces the whole personality).',
};

function proposePersonality(text, ctx) {
  const current = ctx.memory.read();
  const clean = memoryLib.setPersonality(current, text).memory.personality; // validates
  if (!clean) throw new Error('Tell me what the new personality should be.');
  ctx.proposeAction({
    heading: 'Change my personality?',
    title: clean,
    details: [`Replaces: ${current.personality || 'the default personality'}`],
    confirmLabel: 'Change',
    execute: async () => {
      const previous = ctx.memory.setPersonality(clean);
      return {
        doneTitle: '✓ Personality updated',
        spoken: 'Done. That\'s who I am from now on.',
        memory: `Jarvis's personality is now: ${clean}`,
        undo: async () => { ctx.memory.setPersonality(previous); },
        undoneTitle: 'Personality restored',
      };
    },
  });
  return 'Proposed the new personality. It is NOT saved yet: the user is being asked to confirm. Tell them briefly and ask them to confirm.';
}

function proposeMemoryItem(kind, text, ctx) {
  const { item } = memoryLib.addItem(ctx.memory.read(), kind, text); // validates: empty, duplicate, full, secrets
  const what = kind === 'rule' ? 'rule' : 'fact about the user';
  ctx.proposeAction({
    heading: kind === 'rule' ? 'Remember this rule?' : 'Remember this about you?',
    title: item.text,
    details: [],
    confirmLabel: 'Remember',
    execute: async () => {
      const saved = ctx.memory.add(kind, item.text);
      return {
        doneTitle: `✓ Remembered: ${saved.text}`,
        spoken: 'Got it. I\'ll remember that.',
        memory: `Jarvis now remembers this ${what}: ${saved.text}`,
        undo: async () => { ctx.memory.remove(kind, saved.id); },
        undoneTitle: `Forgotten: ${saved.text}`,
      };
    },
  });
  return `Proposed remembering this ${what}: "${item.text}". It is NOT saved yet: the user is being asked to confirm.`;
}

function proposeForget(kind, what, ctx) {
  if (kind === 'personality') {
    const { personality } = ctx.memory.read();
    if (!personality) return 'The personality is already the default.';
    ctx.proposeAction({
      heading: 'Reset my personality?',
      title: 'Back to the default personality',
      details: [`Removes: ${personality}`],
      confirmLabel: 'Reset',
      execute: async () => {
        const previous = ctx.memory.setPersonality('');
        return { doneTitle: '✓ Personality reset', spoken: 'Done. Back to my usual self.', memory: 'Jarvis\'s personality was reset to the default.', undo: async () => { ctx.memory.setPersonality(previous); }, undoneTitle: 'Personality restored' };
      },
    });
    return 'Proposed resetting the personality; the user must confirm.';
  }
  const matches = memoryLib.findItems(ctx.memory.read(), kind, what);
  if (!matches.length) return `No remembered ${kind} matches "${what}".`;
  if (matches.length > 1) return `Several ${kind}s match "${what}": ${matches.map((m) => `"${m.text}"`).join('; ')}. Ask the user which one.`;
  const [item] = matches;
  ctx.proposeAction({
    heading: 'Forget this?',
    title: item.text,
    details: [],
    confirmLabel: 'Forget',
    execute: async () => {
      ctx.memory.remove(kind, item.id);
      return {
        doneTitle: `✓ Forgotten: ${item.text}`,
        spoken: 'Okay, forgotten.',
        memory: `Jarvis forgot: ${item.text}`,
        undo: async () => { ctx.memory.add(kind, item.text, { id: item.id, at: item.at, restore: true }); },
        undoneTitle: `Remembered again: ${item.text}`,
      };
    },
  });
  return `Proposed forgetting "${item.text}"; the user must confirm.`;
}

const memoryTools = {
  remember: {
    label: (a) => (a.kind === 'personality' ? 'Preparing a personality change' : `Preparing to remember a ${a.kind || 'note'}`),
    spec: {
      description: 'Save something to Jarvis\'s long-term memory, after the user approves: a standing rule ("from now on…", "when you…, always/never…"), '
        + 'a fact about the user ("remember that my daughter is Mia", their job, preferences), or a new personality. '
        + 'Write it as one short, self-contained sentence. Combine related details into one. Never store passwords, card numbers or other secrets.',
      parameters: {
        type: 'object',
        properties: { kind: MEMORY_KIND_PARAM, text: { type: 'string', description: 'What to remember, as one clear sentence.' } },
        required: ['kind', 'text'],
      },
    },
    run: async (a, ctx) => {
      const kind = String(a.kind || '');
      const text = String(a.text || '');
      if (kind === 'personality') return proposePersonality(text, ctx);
      return proposeMemoryItem(kind, text, ctx);
    },
  },
  review_learnings: {
    label: () => 'Gathering what I picked up from our conversations',
    spec: {
      description: 'Show the memories Jarvis suggested from recent conversations (facts about the user, rules for Jarvis) '
        + 'on one approval card. Use when the user asks what you learned, to review your suggestions or learnings.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => ctx.reviewLearnings(),
  },
  forget: {
    label: () => 'Preparing to forget something',
    spec: {
      description: 'Remove something from long-term memory after the user approves: a rule or fact (matched by its words), or reset the personality.',
      parameters: {
        type: 'object',
        properties: { kind: MEMORY_KIND_PARAM, what: { type: 'string', description: 'Words from the rule or fact to forget. Not needed for personality.' } },
        required: ['kind'],
      },
    },
    run: async (a, ctx) => proposeForget(String(a.kind || ''), String(a.what || ''), ctx),
  },
};

// ---------- tool table ----------

/**
 * Each tool: OpenAI function spec, a short label for the UI, and its implementation.
 * `run(args, ctx)` returns text for the model.
 * ctx = { signal, inboxBrief, calendar: { ensureConnected, list, preview, add, remove }, monday, proposeAction }.
 * Anything that changes the user's data must go through ctx.proposeAction (see actions.js).
 */
const TOOLS = {
  web_search: {
    label: (a) => `Searching the web: ${a.query}`,
    spec: {
      description: 'Search the internet for current information: news, facts, prices, sports, businesses, how-to answers. Returns titles, URLs and summaries. '
        + 'If one of the user\'s recipes matches the request (e.g. they ask to search Google or YouTube), run that recipe instead.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'What to search for, as you would type it into a search engine.' } },
        required: ['query'],
      },
    },
    // Runs before the label and the egress check, so both see the query that is actually searched.
    prepare: (a, ctx) => ({ ...a, query: freshenQuery(a.query, ctx.run?.userText) }),
    run: (a, ctx) => runWebTool(String(a.query || ''), 5, ctx.signal),
  },
  read_webpage: {
    label: (a) => `Reading ${String(a.url || '').replace(/^https?:\/\//, '').slice(0, 60)}`,
    spec: {
      description: 'Open a web page and read its text. Use after web_search when the summaries are not enough.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string', description: 'Full http(s) URL of the page.' } },
        required: ['url'],
      },
    },
    run: (a, ctx) => {
      const url = String(a.url || '');
      if (!/^https?:\/\/\S+$/i.test(url)) return Promise.resolve('That is not a valid http(s) URL.');
      return runWebTool(url, 1, ctx.signal);
    },
  },
  get_weather: {
    label: (a) => `Checking the weather${a.location ? ` in ${a.location}` : ''}`,
    spec: {
      description: 'Current conditions and a 3-day forecast. Leave location empty for the user\'s home location.',
      parameters: {
        type: 'object',
        properties: { location: { type: 'string', description: 'City, optionally with state or country, e.g. "Austin, TX". Empty for home.' } },
      },
    },
    run: (a, ctx) => getWeather(a, ctx.signal),
  },
  get_calendar: {
    label: (a) => `Checking your calendar${a.from ? ` from ${a.from}` : ''}`,
    spec: {
      description: 'List the user\'s Google Calendar events for a date range. Use for "what\'s my day", "am I free Friday", "what\'s next".',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: 'First day, YYYY-MM-DD. Empty for today.' },
          days: { type: 'integer', description: 'How many days to include, 1-14. Default 1.' },
        },
      },
    },
    run: async (a, ctx) => {
      await ctx.calendar.ensureConnected();
      const from = DATE_ONLY.test(String(a.from || '')) ? String(a.from) : null;
      const days = Math.max(1, Math.min(14, Number(a.days) || 1));
      const { events } = await ctx.calendar.list({ from, days });
      if (!events.length) return `No events ${from ? `from ${from}` : 'today'} for ${days} day(s).`;
      return [`Calendar (${events.length} event${events.length === 1 ? '' : 's'}):`, ...events.map(formatCalendarEvent)].join('\n');
    },
  },
  add_calendar_event: {
    label: (a) => `Preparing "${a.title || 'appointment'}" for your calendar`,
    spec: {
      description: 'Propose a new Google Calendar appointment. The user sees it and must confirm before it is added. '
        + 'Resolve relative dates ("next Tuesday at 3") into exact local times using the current date. '
        + 'If the time or day is unclear, ask the user instead of guessing.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'What the appointment is, e.g. "Dentist".' },
          start: { type: 'string', description: 'Local start, YYYY-MM-DDTHH:MM (24h), or YYYY-MM-DD for an all-day event.' },
          end: { type: 'string', description: 'Optional local end in the same format.' },
          duration_minutes: { type: 'integer', description: 'Optional length if no end is given. Default 60.' },
          location: { type: 'string' },
          notes: { type: 'string' },
        },
        required: ['title', 'start'],
      },
    },
    run: async (a, ctx) => {
      await ctx.calendar.ensureConnected();
      const input = eventInput(a);
      const { when } = await ctx.calendar.preview(input); // throws a readable error if invalid
      const title = input.summary;
      ctx.proposeAction({
        heading: 'Add to your calendar?',
        title,
        // Everything that will be written must be visible before approval, notes included.
        details: [when, input.location, input.description ? `Notes: ${input.description}` : ''],
        confirmLabel: 'Add',
        execute: async () => {
          const { event } = await ctx.calendar.add(input);
          return {
            doneTitle: `✓ Added: ${title}`,
            spoken: `Done. ${title} is on your calendar.`,
            memory: `Added "${title}" to the user's Google Calendar for ${when}.`,
            link: event.link,
            linkLabel: 'Open in Calendar',
            undo: () => ctx.calendar.remove(event.id),
            undoneTitle: `Removed: ${title}`,
          };
        },
      });
      return `Proposed "${title}" for ${when}. It is NOT on the calendar yet: the user is being asked to confirm it `
        + '(they can click Add or say "yes"). Tell them briefly what you are about to add and ask them to confirm.';
    },
  },
  ...mondayTools,
  ...mondayPulseTools,
  ...memoryTools,
  ...hermesTools,
  ...recipeTools,
  ...panelTools,
  ...reminderTools,
  ...telegramTools,
  ...premiereTools,
  ...briefTools,
  ...visionTools,
  ...freebuffTools,
  ...shoppingTools,
  ...foodTools,
  ...outlookTools,
  ...dropboxTools,
  ...knowledgeTools,
  ...documentTools,
  ...mediaTools,
  ...notesTools,
  ...systemTools,
  ...focusTools,
  ...healthTools,
  ...draftTools,
  ...downloadsTools,
  ...moneyTools,
  ...clockifyTools,
  launch_app: {
    label: (a) => `Opening ${a.name || 'an app'}`,
    spec: {
      description: 'Open a program installed on the user\'s PC by its name ("open Excel", "launch Battle.net", "start OBS"). '
        + 'Only apps from the Start menu (and a few the user added) can be opened; command prompts, PowerShell, scripts and installers cannot. '
        + 'Do not use this for Spotify (spotify_launch) or for websites (open_website opens a site directly).',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'The app\'s name, e.g. "Excel", "World of Warcraft", "OBS Studio".' } },
        required: ['name'],
      },
    },
    run: async (a, ctx) => {
      const opened = await ctx.apps.launch(String(a.name || ''), pickByName);
      return `Opened ${opened}.`;
    },
  },
  refresh_monday_graph: {
    label: () => 'Refreshing your knowledge graph from monday.com',
    spec: {
      description: 'Refresh the user\'s local knowledge graph from monday.com: re-import all boards, tasks and people, '
        + 're-embed what changed and regroup tasks into topics. Use when the user asks to refresh, sync or update '
        + 'their monday tasks or knowledge graph. Takes about a minute. Changes nothing on monday.com. '
        + 'Not needed for listing tasks: monday_tasks always reads live data.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => knowledge.describeRefresh(await knowledge.refreshMondayGraph(ctx.signal)),
  },
  knowledge_search: {
    label: (a) => `Looking up "${String(a.query || '').slice(0, 40)}" in your knowledge graph`,
    spec: {
      description: `Search the user's personal knowledge graph (read-only): emails (Gmail, Outlook), meetings, monday.com tasks, Dropbox files and folders (kind file/folder), documents the user added (what they say: kind section), topics and people, and how they connect. Use it for "who is Sam", "what have I discussed with Dana", "what do I know about the trade show". Pass a short query (a name, topic or subject). Updated nightly: for live data prefer monday_tasks, outlook_summary or check_inbox.`,
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'A name, topic or subject, e.g. "Sam Lee" or "trade show booth".' },
          kind: { type: 'string', enum: ['any', 'email', 'meeting', 'task', 'person', 'file', 'folder', 'document', 'section'], description: 'Only this kind of item (default any: a mix).' },
          mailbox: { type: 'string', enum: ['any', 'personal', 'work'], description: 'For emails: personal = Gmail, work = Outlook. Default any.' },
        },
        required: ['query'],
      },
    },
    run: async (a, ctx) => knowledge.describeSearch(a.query, await knowledge.searchGraph(a.query, ctx.signal, a.kind, a.mailbox)),
  },
  ...spotifyTools,
  check_inbox: {
    label: () => 'Checking your inbox',
    spec: {
      description: 'The user\'s PERSONAL email (Gmail, read-only): lists the emails that need action (bills, deadlines, replies, '
        + 'security alerts). Not for work or Outlook mail: use outlook_summary for that.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const briefing = await ctx.inboxBrief();
      if (!briefing.items.length) return `Inbox checked (${briefing.scanned} emails): nothing needs attention.`;
      return [`Inbox checked (${briefing.scanned} emails). Items needing action:`, ...briefing.items.slice(0, 10).map((i) =>
        `- [${i.priority}] ${i.title} — from ${i.from}${i.amount ? `, ${i.amount}` : ''}${i.dueDate ? `, due ${i.dueDate}` : ''}. ${i.why} Suggested: ${i.action}`)].join('\n');
    },
  },
};

const TOOL_SPECS = Object.entries(TOOLS).map(([name, t]) => ({ type: 'function', function: { name, ...t.spec } }));

function parseArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw || '{}'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * One approval card per request: a second proposal in the same run (for example one
 * steered by text inside a tool result) would replace the card the user is about to
 * say "yes" to, so it is refused.
 */
function withOneProposal(ctx) {
  if (!ctx.run || !ctx.proposeAction) return ctx;
  return {
    ...ctx,
    proposeAction: (action) => {
      if (ctx.run.proposed) throw new Error('NOT proposed: only one approval card per request. Tell the user this item was not added and that they can ask again after answering the current card.');
      ctx.run.proposed = true;
      return ctx.proposeAction(action);
    },
  };
}

/** Runs one tool call; never throws (errors become text the model can react to). */
async function runTool(name, rawArgs, ctx) {
  const tool = TOOLS[name];
  if (!tool) return { label: `Unknown tool ${name}`, result: `There is no tool named "${name}".` };
  const parsed = parseArgs(rawArgs);
  const args = tool.prepare ? tool.prepare(parsed, ctx) : parsed;
  const label = tool.label(args);
  const blocked = egress.blockReason(name, args, ctx.run);
  if (blocked) return { label, result: blocked };
  try {
    // callTool lets a recipe step run another tool with the same checks (egress, one proposal).
    const toolCtx = { ...withOneProposal(ctx), callTool: (stepName, stepArgs) => runTool(stepName, stepArgs, ctx) };
    const result = String(await tool.run(args, toolCtx));
    egress.recordResult(name, result, ctx.run);
    return { label, result: result.length > MAX_RESULT_CHARS ? `${result.slice(0, MAX_RESULT_CHARS)}\n[truncated]` : result };
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    return { label, result: `Tool error: ${err.message}` };
  }
}

module.exports = { TOOL_SPECS, runTool, toolLabel: (name, raw) => TOOLS[name]?.label(parseArgs(raw)) ?? name };
