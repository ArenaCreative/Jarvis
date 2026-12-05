'use strict';

// Hand a complex task to the Freebuff desktop app (installed on this PC; Start-menu shortcut
// "Freebuff"). Freebuff cannot take tasks from another program: the app and its command-line
// tool are interactive only. So Jarvis writes a task brief, shows it on an approval card, and on
// "yes" copies it to the clipboard and opens the app; the user pastes it (Ctrl+V) and presses
// Enter. Jarvis never types into Freebuff (no keystroke injection).
// Freebuff runs its AI models in the cloud, so the brief, and any files Freebuff later reads, leave
// the PC; the card says so and shows the exact text. Not a web tool in egress.js: it reads nothing back
// and sends nothing without that approval, and Premiere hand-offs need the (private) project status
// first, which would otherwise always block it.

const { pickByName } = require('./monday'); // generic name matcher, as launch_app uses

const MAX_BRIEF_CHARS = 4000;
const KINDS = { coding: 'Coding', premiere: 'Premiere Pro editing', other: 'Complex task' };

/** The text that goes to Freebuff: a heading for the kind of work, the brief, and a folder if given. */
function buildBrief({ task, kind, folder }) {
  const brief = String(task || '').replace(/\r\n?/g, '\n').trim().slice(0, MAX_BRIEF_CHARS);
  if (!brief) throw new Error('Write the task brief first: what Freebuff should do, in full.');
  const lines = [`${KINDS[kind] || KINDS.other} (from Jarvis):`, '', brief];
  const where = String(folder || '').trim().slice(0, 300);
  if (where) lines.push('', `Work in: ${where}`);
  if (kind === 'premiere') lines.push('', 'Use the premiere-pro MCP tools. Work on the active sequence unless told otherwise.');
  return lines.join('\n');
}

const freebuffTools = {
  freebuff_handoff: {
    label: () => 'Preparing a hand-off to Freebuff',
    spec: {
      description: `THE tool for ANY request to write, build, fix or change code, a script or an app, and for complex multi-step Premiere Pro editing (tighten pauses, rough cuts, captions, chapter markers). ONLY for code and Premiere editing, never for writing (proposals, posts, emails, scripts: write those yourself). After the user approves a card it copies the brief and opens the Freebuff app; the user pastes it (Ctrl+V) and presses Enter. Write \`task\` as a complete self-contained brief: goal, details they gave, what "done" looks like. Not for simple things your own tools do, nor for research or files (hermes_task).`,
      parameters: {
        type: 'object',
        properties: {
          task: { type: 'string', description: 'The full task brief for Freebuff.' },
          kind: { type: 'string', enum: ['coding', 'premiere'] },
          folder: { type: 'string', description: 'Optional: the project folder the user named, as they said it.' },
        },
        required: ['task', 'kind'],
      },
    },
    run: async (a, ctx) => {
      const brief = buildBrief({ task: a.task, kind: a.kind, folder: a.folder });
      ctx.proposeAction({
        heading: 'Hand off to Freebuff',
        title: `${KINDS[a.kind] || KINDS.other} → Freebuff`,
        details: [
          brief,
          'Freebuff runs its AI in the cloud: this text, and any files it reads, leave your PC.',
          'Approve to copy it and open Freebuff, then press Ctrl+V and Enter there.',
        ],
        confirmLabel: 'Copy & open Freebuff',
        execute: async () => {
          ctx.clipboard.writeText(brief);
          await ctx.apps.launch('Freebuff', pickByName);
          return {
            doneTitle: 'Brief copied; Freebuff is open',
            spoken: 'Freebuff is open. Press Control V and Enter to start it.',
            memory: `(Handed to Freebuff: ${brief.slice(0, 200)})`,
          };
        },
      });
      return 'Showed the Freebuff hand-off card with the brief. Nothing is copied or opened until the user approves. '
        + 'Tell the user in one short sentence that this one goes to Freebuff.';
    },
  },
};

module.exports = { freebuffTools, buildBrief };
