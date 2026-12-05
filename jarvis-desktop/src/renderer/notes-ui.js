// Meeting notes in the window: the recorders main starts and stops (main calls window.__jarvisNotes
// with a user gesture, because getDisplayMedia needs one), and the title-bar Notes button, which is
// also the red-dot + clock indicator while recording.

import { describe } from './titlebar-tips.js';
import { createCapture } from './notes-capture.mjs';

const pad = (n) => String(n).padStart(2, '0');
export function formatClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  return `${h ? `${h}:${pad(Math.floor((total % 3600) / 60))}` : String(Math.floor(total / 60))}:${pad(total % 60)}`;
}

export function startNotes() {
  const api = window.jarvis.notes;
  const capture = createCapture({ api, mediaDevices: navigator.mediaDevices, Recorder: MediaRecorder, Stream: MediaStream, AudioContext });
  window.__jarvisNotes = Object.freeze({ start: capture.start, stop: capture.stop });

  const button = document.getElementById('notes-btn');
  let tick = null;
  const clock = document.createElement('span'); // the red dot and m:ss, shown only while recording
  clock.className = 'rec-clock';
  button.append(clock);
  const draw = ({ recording, startedAt, processing }) => {
    clearInterval(tick);
    button.classList.toggle('recording', Boolean(recording));
    button.disabled = Boolean(processing) && !recording;
    if (recording) {
      const show = () => {
        clock.textContent = `● ${formatClock(Date.now() - startedAt)}`;
        button.setAttribute('aria-label', `Stop meeting notes, recording for ${formatClock(Date.now() - startedAt)}`);
      };
      show();
      tick = setInterval(show, 1000);
      describe(button, 'Recording', 'Recording the meeting. Click to stop and write the notes.', button.getAttribute('aria-label'));
    } else {
      clock.textContent = '';
      describe(button, processing ? 'Notes: writing' : 'Notes', processing ? 'Writing the meeting notes.' : 'Record the meeting (your mic and the computer sound) and write notes.', processing ? 'Writing meeting notes' : 'Take meeting notes');
    }
  };
  button.addEventListener('click', async () => {
    button.disabled = true;
    await (button.classList.contains('recording') ? api.stop() : api.request()); // request only shows the consent card
    button.disabled = false;
  });
  window.jarvis.onNotesState(draw);
  api.state().then((res) => res.ok && draw(res));
}
