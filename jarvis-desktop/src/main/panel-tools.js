'use strict';

// Tools for the two panels at the top: today's tasks (date panel, tasks.js) and the timer
// (clock panel, clock-timer.js). Both are local, visible and easy to undo by hand, so they
// act right away without an approval card (like playback controls); the panel updates live.

const { pickByName } = require('./monday'); // generic name matcher (exact → prefix → contains)
const { formatDuration } = require('./clock-timer');

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function findTask(ctx, name) {
  const tasks = ctx.tasks.visible().concat(ctx.tasks.all().filter((t) => !t.done)).map((t) => ({ ...t, name: t.title }));
  const unique = [...new Map(tasks.map((t) => [t.id, t])).values()];
  return pickByName(unique, name, 'task');
}

function describeTask(t) {
  const status = t.done ? 'done' : t.tracking ? `tracking now, ${formatDuration(t.trackedMs)} so far` : 'open';
  return `- ${t.label || t.title} (${status}${!t.tracking && t.trackedMs ? `, ${formatDuration(t.trackedMs)} tracked` : ''})`;
}

function describeTimer(s) {
  if (s.status === 'idle') return 'The timer is not running.';
  const shown = s.mode === 'countdown' ? `${formatDuration(s.durationMs - s.elapsedMs)} left` : `${formatDuration(s.elapsedMs)} elapsed`;
  return `${s.mode === 'countdown' ? 'Countdown' : 'Stopwatch'}${s.label ? ` "${s.label}"` : ''} ${s.status === 'paused' ? 'paused' : 'running'}: ${shown}.`;
}

const panelTools = {
  task_list: {
    label: () => 'Checking your tasks',
    spec: {
      description: 'List today\'s tasks from the task panel: open ones, the one being tracked, and the last one completed.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const open = ctx.tasks.all().filter((t) => !t.done);
      const shown = ctx.tasks.visible();
      if (!shown.length) return 'No tasks today.';
      const hidden = open.length - shown.filter((t) => !t.done).length;
      return [`Tasks (${open.length} open):`, ...shown.map(describeTask), hidden > 0 ? `(${hidden} more open, not shown in the panel)` : ''].filter(Boolean).join('\n');
    },
  },
  task_add: {
    label: (a) => `Adding the task ${a.title || ''}`.trim(),
    spec: {
      description: 'Add a task to today\'s task list ("add a task: call the vet", "put the report on my list"). '
        + 'Not for "remind me …": use reminder_add for reminders. '
        + 'It appears in the task panel right away. Use time only when the user gives one.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short task name, e.g. "Call the vet".' },
          time: { type: 'string', description: 'Optional time today, HH:MM 24-hour, e.g. "14:00".' },
          link: { type: 'string', description: 'Optional https link shown under the task, e.g. the monday.com board it belongs to.' },
          link_label: { type: 'string', description: 'Optional short name for the link, e.g. the board name.' },
        },
        required: ['title'],
      },
    },
    run: async (a, ctx) => {
      const time = TIME.test(String(a.time || '')) ? a.time : undefined;
      const task = ctx.tasks.add({ title: a.title, time, link: a.link, linkLabel: a.link_label });
      return `Added "${task.title}"${time ? ` at ${time}` : ''} to today's tasks.`;
    },
  },
  task_update: {
    label: (a) => `Updating the task ${a.task || ''}`.trim(),
    spec: {
      description: 'Change a task by name: done (complete it), reopen, track (start timing it; it moves to the top and is highlighted), '
        + 'stop (stop timing), remove (delete it).',
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The task\'s name (or the start of it).' },
          action: { type: 'string', enum: ['done', 'reopen', 'track', 'stop', 'remove'] },
        },
        required: ['task', 'action'],
      },
    },
    run: async (a, ctx) => {
      const task = findTask(ctx, String(a.task || ''));
      switch (a.action) {
        case 'done': ctx.tasks.complete(task.id); return `Marked "${task.title}" done.`;
        case 'reopen': ctx.tasks.reopen(task.id); return `Reopened "${task.title}".`;
        case 'track': ctx.tasks.track(task.id); return `Now tracking "${task.title}".`;
        case 'stop': {
          const t = ctx.tasks.stop(task.id);
          return `Stopped tracking "${task.title}" (${formatDuration(t.trackedMs)} in total).`;
        }
        case 'remove': ctx.tasks.remove(task.id); return `Removed "${task.title}".`;
        default: return 'Unknown action. Use done, reopen, track, stop or remove.';
      }
    },
  },
  overlay_toggle: {
    label: (a) => `${a.show ? 'Showing' : 'Hiding'} the ${a.which === 'performance' ? 'performance overlay' : 'tracking widget'}`,
    spec: {
      description: 'Show or hide a small always-on-top desktop widget. which "tracking" (default): the "Jarvis Tracking" widget (timer + tasks), '
        + 'also called the overlay or widget ("show the overlay", "hide the widget"). which "performance": the click-through stats overlay '
        + '(FPS, CPU, GPU, RAM; "show the stats overlay", "hide the performance widget").',
      parameters: {
        type: 'object',
        properties: {
          show: { type: 'boolean', description: 'true to show it, false to hide it.' },
          which: { type: 'string', enum: ['tracking', 'performance'], description: 'Which one; tracking when not given.' },
        },
        required: ['show'],
      },
    },
    run: async (a, ctx) => {
      const performance = a.which === 'performance';
      (performance ? ctx.perfWidget : ctx.widget).set(a.show === true);
      const name = performance ? 'performance overlay' : 'tracking widget';
      return a.show === true ? `The ${name} is on screen.` : `The ${name} is hidden.`;
    },
  },
  timer_control: {
    label: (a) => (a.action === 'start' && a.minutes ? `Setting a ${a.minutes}-minute timer` : `Timer: ${a.action || 'status'}`),
    spec: {
      description: 'The timer in the clock panel, only when the user asks for a timer or stopwatch. Never for "remind me …" (use reminder_add). '
        + 'start: a countdown when minutes are given ("timer for 10 minutes"; it rings when done), '
        + 'otherwise a stopwatch. pause, resume, reset, or status (how much time is left/elapsed).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'pause', 'resume', 'reset', 'status'] },
          minutes: { type: 'number', description: 'Countdown length in minutes (0.5 = 30 seconds). Leave out for a stopwatch.' },
          label: { type: 'string', description: 'Optional name, e.g. "pizza".' },
        },
        required: ['action'],
      },
    },
    run: async (a, ctx) => {
      const timer = ctx.clockTimer;
      switch (a.action) {
        case 'start': return describeTimer(timer.start({ minutes: a.minutes, label: a.label || '' }));
        case 'pause': return describeTimer(timer.pause());
        case 'resume': return describeTimer(timer.resume());
        case 'reset': timer.reset(); return 'Timer reset.';
        default: return describeTimer(timer.state());
      }
    },
  },
};

module.exports = { panelTools, describeTimer };
