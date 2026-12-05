'use strict';

// "take meeting notes" / "stop notes" (meeting-notes.js). Starting only shows the consent card;
// recording begins when the user approves it. Stopping hands the audio to the local transcriber.
// Wording is kept tiny: the chat-history budget test (agent.test.mjs) has almost no room left.

const none = { type: 'object', properties: {} };

const notesTools = {
  meeting_notes_start: {
    label: () => 'Preparing to take meeting notes',
    spec: { description: 'Start meeting notes (mic + computer sound) after the user approves a card. For "take meeting notes".', parameters: none },
    run: async (_a, ctx) => ctx.notes.requestStart(),
  },
  meeting_notes_stop: {
    label: () => 'Stopping the meeting recording',
    spec: { description: 'Stop the meeting recording and write the notes. For "stop notes".', parameters: none },
    run: async (_a, ctx) => ctx.notes.stop(),
  },
  meeting_notes_redo: {
    label: () => 'Redoing the meeting notes',
    spec: { description: 'Redo notes from the last kept meeting recording.', parameters: none },
    run: async (_a, ctx) => ctx.notes.redo(),
  },
};

module.exports = { notesTools };
