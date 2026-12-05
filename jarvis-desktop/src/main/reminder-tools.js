'use strict';

// Jarvis's reminder tools (reminders.js). Separate from timer_control (countdowns/stopwatch) and
// from Clockify: "remind me …" never starts a timer. Like the task tools they act without an
// approval card: local, visible in the Reminders panel, and easy to undo.

const { describeRepeat, upcoming, fmtDay, isValidRule } = require('./repeat');

const MAX_LISTED = 15;

function describe(r) {
  const state = r.ringing ? ' (ringing now)' : r.paused ? ' (paused)' : r.snoozes ? ` (snoozed ${r.snoozes}×)` : '';
  if (!isValidRule(r.repeat)) return `- "${r.text}": ${r.when}${state}`;
  return `- ↻ "${r.text}": ${describeRepeat(r.repeat)}, next ${fmtDay(Date.parse(r.at))}${state}`;
}

/** The rule in words plus the next 3 dates, so a wrong reading is visible at once. */
function series(r, now) {
  return `"${r.text}", ${describeRepeat(r.repeat)}. Next: ${upcoming(r.repeat, now, 3, r.anchor).map(fmtDay).join(', ')}.`;
}

const reminderTools = {
  reminder_add: {
    label: (a) => `Setting a reminder${a.when ? ` for ${String(a.when).slice(0, 30)}` : ''}`,
    spec: {
      description: 'Set a reminder ("remind me to call Ana tomorrow", "remind me later"). Shown in the Reminders panel; rings at its time. '
        + 'Not a timer: use timer_control only for "set a timer for …". Put their time words in `when` ("later", "tomorrow at 3pm", '
        + '"in 20 minutes", "Friday morning") or YYYY-MM-DD[THH:MM]; empty if none. Repeating: their repeat words in `repeat`.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'What to remind them about.' },
          when: { type: 'string', description: 'The user\'s time words, e.g. "tomorrow" (10 AM), "later" (in 1 hour), "at 5pm". Empty = no time.' },
          repeat: { type: 'string', description: 'e.g. "every tuesday", "before the 15th and 30th of every month".' },
        },
        required: ['text'],
      },
    },
    run: async (a, ctx) => {
      const r = ctx.reminders.add({ text: a.text, when: a.when, repeat: a.repeat });
      if (r.repeat) return `Repeating reminder set: ${series(r, ctx.reminders.nowMs())}`;
      return r.at ? `Reminder set: "${r.text}" for ${r.when}.` : `Reminder added without a time: "${r.text}". It stays in the Reminders panel.`;
    },
  },
  reminder_list: {
    label: () => 'Checking your reminders',
    spec: {
      description: 'List the user\'s open reminders with their times ("what are my reminders", "what did I ask you to remind me").',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      const all = ctx.reminders.all();
      if (!all.length) return 'No open reminders.';
      const more = all.length > MAX_LISTED ? `\n(${all.length - MAX_LISTED} more)` : '';
      return [`Open reminders (${all.length}):`, ...all.slice(0, MAX_LISTED).map(describe)].join('\n') + more;
    },
  },
  reminder_update: {
    label: (a) => `Reminder: ${a.action || 'update'}`,
    spec: {
      description: 'Change a reminder: done, snooze (10 minutes unless told how long), reschedule (new time or repeat words), '
        + 'skip (next one of a repeating reminder), pause, resume, remove (all of a repeating one). Empty `reminder` = the ringing one.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['done', 'snooze', 'reschedule', 'remove', 'skip', 'pause', 'resume'] },
          reminder: { type: 'string', description: 'Words from the reminder\'s text. Empty = the ringing one.' },
          minutes: { type: 'number', description: 'snooze minutes.' },
          when: { type: 'string', description: 'snooze/reschedule: the user\'s time words, e.g. "in an hour", "tomorrow at 9".' },
          repeat: { type: 'string', description: 'reschedule: new repeat words.' },
        },
        required: ['action'],
      },
    },
    run: async (a, ctx) => {
      const store = ctx.reminders;
      switch (a.action) {
        case 'done': {
          const r = store.done(a.reminder);
          return r.repeat ? `Done: "${r.text}". Next: ${fmtDay(Date.parse(r.at))}.` : `Done: "${r.text}".`;
        }
        case 'skip': return `Skipped. Next: ${fmtDay(Date.parse(store.skip(a.reminder).at))}.`;
        case 'pause': return `Paused "${store.pause(a.reminder).text}".`;
        case 'resume': return `Resumed ${series(store.resume(a.reminder), store.nowMs())}`;
        case 'snooze': {
          const r = store.snooze(a.reminder, { minutes: a.minutes, when: a.when });
          return `Snoozed "${r.text}" until ${r.when}.`;
        }
        case 'reschedule': {
          const r = store.reschedule(a.reminder, a.when, a.repeat);
          if (a.repeat) return `Now repeating: ${series(r, store.nowMs())}`;
          return `Moved "${r.text}" to ${r.when}.`;
        }
        case 'remove': {
          const r = store.remove(a.reminder);
          return `Removed ${r.repeat ? 'the repeating ' : ''}reminder "${r.text}".`;
        }
        default: return 'Tool error: unknown action.';
      }
    },
  },
};

module.exports = { reminderTools };
