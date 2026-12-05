// Images and PDFs dropped onto the window or pasted (Ctrl+V) into the chat. Each file goes to the
// main process (vision.js keeps it in memory, never on disk) and shows as a chip above the input;
// the next message says which files are attached, so Jarvis can use look_at_file.
// Text is set with textContent only.

const ACCEPTED = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp', 'application/pdf']);
// Audio and video are recognised by extension (Windows reports no type for some, e.g. .mkv); main.js re-checks.
const MEDIA_EXT = /\.(mp3|m4a|wav|mp4|mov|mkv|webm)$/i;
const isAccepted = (file) => ACCEPTED.has(file.type) || MEDIA_EXT.test(file.name || '');
const ICONS = { pdf: '📄', media: '🎞' };

export function createAttachments({ onError }) {
  const box = document.getElementById('attachments');
  let pending = []; // { id, name, kind }

  function draw() {
    box.hidden = pending.length === 0;
    box.replaceChildren(...pending.map((a) => {
      const chip = document.createElement('span');
      chip.className = 'attachment-chip';
      const name = document.createElement('span');
      name.textContent = `${ICONS[a.kind] || '🖼'} ${a.name}`;
      name.title = a.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = 'Remove';
      remove.addEventListener('click', () => {
        pending = pending.filter((p) => p !== a);
        draw();
      });
      chip.append(name, remove);
      return chip;
    }));
  }

  async function addFiles(files) {
    for (const file of files) {
      if (!isAccepted(file)) {
        onError(`${file.name || 'That file'}: only images, PDFs, and audio or video files (MP3, M4A, WAV, MP4, MOV, MKV, WebM) can be attached.`);
        continue;
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      const res = await window.jarvis.attachments.add({ name: file.name || `pasted.${file.type.split('/')[1]}`, type: file.type, bytes });
      if (res.ok) pending = [...pending, res.attachment];
      else onError(res.error);
    }
    draw();
  }

  // Dropping a file must never open it in the window (main also blocks navigation).
  window.addEventListener('dragover', (e) => {
    e.preventDefault();
    document.body.classList.add('dropping');
  });
  window.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) document.body.classList.remove('dropping');
  });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dropping');
    if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]);
  });
  document.getElementById('input').addEventListener('paste', (e) => {
    const files = [...(e.clipboardData?.files || [])].filter(isAccepted);
    if (!files.length) return; // plain text pastes as usual
    e.preventDefault();
    addFiles(files);
  });

  return {
    /** Takes the pending files for the message being sent: a note for the model and a label for the bubble. */
    take() {
      if (!pending.length) return { note: '', label: '' };
      const list = pending;
      pending = [];
      draw();
      return {
        note: `\n\n[Attached: ${list.map((a) => `"${a.name}" (${a.kind}, ${a.id})`).join(', ')}. look_at_file shows images and PDFs, transcribe_media transcribes audio and video, knowledge_add_document keeps a PDF or image in your knowledge if asked.]`,
        label: ` 📎 ${list.map((a) => a.name).join(', ')}`,
      };
    },
  };
}
