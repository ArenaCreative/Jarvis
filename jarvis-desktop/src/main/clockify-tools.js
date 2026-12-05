'use strict';

// Clockify tools. Reading (status, hours) runs right away; starting or stopping a timer changes
// the user's time records, so it is proposed on an approval card first (actions.js). Each call is
// a few API requests out of the Free plan's 30 per hour (see clockify.js).

const { entryMs } = require('./clockify');

function hm(ms) {
  const mins = Math.round(ms / 60_000);
  return `${Math.floor(mins / 60)}:${String(mins % 60).padStart(2, '0')}`;
}

/** Start/end of a named range in local time. */
function rangeOf(range, now = new Date()) {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const add = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const monday = add(day, -((day.getDay() + 6) % 7));
  switch (range) {
    case 'yesterday': return { from: add(day, -1), to: day, label: 'yesterday' };
    case 'week': return { from: monday, to: now, label: 'this week' };
    case 'last_week': return { from: add(monday, -7), to: monday, label: 'last week' };
    default: return { from: day, to: now, label: 'today' };
  }
}

/** Total and the biggest items (by project, else description). */
function summarizeEntries(entries, now = Date.now()) {
  const groups = new Map();
  let total = 0;
  for (const e of entries) {
    const ms = entryMs(e, now);
    total += ms;
    const key = e.project?.name || e.description || '(no description)';
    groups.set(key, (groups.get(key) || 0) + ms);
  }
  const top = [...groups.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
  return { total, top };
}

const describe = (e) => `${e.description || '(no description)'}${e.project?.name ? ` · ${e.project.name}` : ''}`;

const clockifyTools = {
  clockify_status: {
    label: () => 'Checking Clockify',
    spec: {
      description: 'Whether a Clockify timer is running (what, for how long) and the hours tracked today. '
        + 'Use for "am I clocked in", "what am I tracking", "how long have I been working on this".',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      if (!ctx.clockify.isConfigured()) return 'Clockify is not set up. The user needs to add CLOCKIFY_API_KEY to jarvis-desktop/.env.';
      const timer = await ctx.clockify.running();
      const { from, to } = rangeOf('today');
      const { total } = summarizeEntries(await ctx.clockify.entries(from, to));
      const now = Date.now();
      return `${timer ? `Running: ${describe(timer)} for ${hm(entryMs(timer, now))}.` : 'No Clockify timer is running.'} Today so far: ${hm(total)} h.`;
    },
  },
  clockify_hours: {
    label: (a) => `Checking Clockify hours (${String(a.range || 'today').replace('_', ' ')})`,
    spec: {
      description: 'Hours tracked in Clockify for today, yesterday, this week or last week, with the biggest items. '
        + 'Use for "how many hours did I work this week".',
      parameters: {
        type: 'object',
        properties: { range: { type: 'string', enum: ['today', 'yesterday', 'week', 'last_week'] } },
      },
    },
    run: async (a, ctx) => {
      if (!ctx.clockify.isConfigured()) return 'Clockify is not set up. The user needs to add CLOCKIFY_API_KEY to jarvis-desktop/.env.';
      const { from, to, label } = rangeOf(a.range);
      const { total, top } = summarizeEntries(await ctx.clockify.entries(from, to));
      if (!total) return `No time tracked in Clockify ${label}.`;
      return [`Clockify ${label}: ${hm(total)} h in total.`, ...top.map(([name, ms]) => `- ${name}: ${hm(ms)}`)].join('\n');
    },
  },
  clockify_start: {
    label: (a) => `Preparing a Clockify timer${a.description ? `: ${a.description}` : ''}`,
    spec: {
      description: 'Start a Clockify timer ("clock me in", "start tracking client work in Clockify"). The user approves it first. '
        + 'Give a short description and, if the user named one, a project.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'What the time is for, e.g. "Client call".' },
          project: { type: 'string', description: 'Optional Clockify project name.' },
        },
      },
    },
    run: async (a, ctx) => {
      if (!ctx.clockify.isConfigured()) return 'Clockify is not set up. The user needs to add CLOCKIFY_API_KEY to jarvis-desktop/.env.';
      const description = String(a.description || '').trim().slice(0, 300);
      const [running, project] = await Promise.all([ctx.clockify.running(), a.project ? ctx.clockify.findProject(a.project) : null]);
      if (a.project && !project) return `There is no Clockify project called "${a.project}". Ask which project, or start without one.`;
      const now = Date.now();
      ctx.proposeAction({
        heading: 'Start a Clockify timer?',
        title: description || '(no description)',
        details: [
          project ? `Project: ${project.name}` : 'No project',
          running ? `Stops the running timer first: ${describe(running)} (${hm(entryMs(running, now))})` : '',
        ],
        confirmLabel: 'Start',
        execute: async () => {
          if (running) await ctx.clockify.stop();
          const entry = await ctx.clockify.start({ description, projectId: project?.id });
          return {
            doneTitle: `✓ Clockify running: ${description || 'timer'}`,
            spoken: 'Clock is running.',
            memory: `(Started a Clockify timer: ${description || 'no description'}${project ? `, project ${project.name}` : ''}.)`,
            undo: async () => { await ctx.clockify.remove(entry.id); },
            undoneTitle: 'Removed that Clockify entry',
          };
        },
      });
      return 'Proposed starting the Clockify timer. It is NOT running yet: the user must approve (Start or "yes"). Tell them in one sentence.';
    },
  },
  clockify_stop: {
    label: () => 'Preparing to stop the Clockify timer',
    spec: {
      description: 'Stop the running Clockify timer ("clock me out", "stop the timer in Clockify"). The user approves it first.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      if (!ctx.clockify.isConfigured()) return 'Clockify is not set up. The user needs to add CLOCKIFY_API_KEY to jarvis-desktop/.env.';
      const running = await ctx.clockify.running();
      if (!running) return 'No Clockify timer is running, so there is nothing to stop.';
      ctx.proposeAction({
        heading: 'Stop the Clockify timer?',
        title: describe(running),
        details: [`Running for ${hm(entryMs(running))}`],
        confirmLabel: 'Stop',
        execute: async () => {
          const stopped = await ctx.clockify.stop();
          const total = stopped ? hm(entryMs(stopped)) : hm(entryMs(running));
          return { doneTitle: `✓ Clockify stopped: ${total}`, spoken: `Stopped at ${total}.`, memory: `(Stopped the Clockify timer after ${total}.)` };
        },
      });
      return 'Proposed stopping the Clockify timer. It is NOT stopped yet: the user must approve. Tell them in one sentence.';
    },
  },
};

module.exports = { clockifyTools, rangeOf, summarizeEntries, hm };
