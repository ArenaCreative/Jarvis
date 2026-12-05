'use strict';

// Saving writing as a file: Jarvis's own text (save_document) or the conversation
// (export_conversation) becomes a .docx, .md or .txt in the user's Documents\Jarvis folder, after
// they approve a card. Only a file name comes from the model, never a path; an existing file is
// never overwritten; Undo moves the new file to the Recycle Bin.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { safeFileName, freeExportPath } = require('./premiere-tools');
const { textOf } = require('./dropbox-tools'); // strips BOM, CR and control characters
const { localDay } = require('./reflection');

const MAX_CONTENT_CHARS = 100_000;
const MAX_EXPORT_CHARS = 1_000_000; // a long chat is exported whole
const PREVIEW_CHARS = 800;
const LOG_REPLY_CHARS = 300; // reflection.js keeps this much of each reply
const LOG_USER_CHARS = 1500;
const FORMATS = { docx: 'Word document', md: 'Markdown file', txt: 'text file' };
const NUMBERS = 'jarvis-numbers';

// ---------- Markdown → Word: headings, bullets, numbered lists and bold; everything else is plain text ----------

/** "a **b** c" → [{ text: 'a ' }, { text: 'b', bold: true }, { text: ' c' }] */
function boldRuns(line) {
  return line.split(/\*\*(?=\S)(.+?)(?<=\S)\*\*/).map((text, i) => (i % 2 ? { text, bold: true } : { text })).filter((r) => r.text);
}

/** One block per non-empty line. A numbered list that starts at 1 again restarts its numbering. */
function parseMarkdown(text) {
  let list = 0;
  return text.split('\n').filter((line) => line.trim()).map((line) => {
    let m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) return { type: 'heading', level: m[1].length, runs: boldRuns(m[2]) };
    m = /^\s*[-*•]\s+(.*)$/.exec(line);
    if (m) return { type: 'bullet', runs: boldRuns(m[1]) };
    m = /^\s*(\d{1,3})[.)]\s+(.*)$/.exec(line);
    if (m) {
      if (m[1] === '1' || !list) list += 1;
      return { type: 'number', list, runs: boldRuns(m[2]) };
    }
    return { type: 'text', runs: boldRuns(line.trim()) };
  });
}

function toDocx(text) {
  const docx = require('docx'); // loaded only when a Word file is written
  const children = parseMarkdown(text).map((b) => new docx.Paragraph({
    children: b.runs.map((r) => new docx.TextRun(r)),
    ...(b.type === 'heading' ? { heading: docx.HeadingLevel[`HEADING_${b.level}`] } : {}),
    ...(b.type === 'bullet' ? { bullet: { level: 0 } } : {}),
    ...(b.type === 'number' ? { numbering: { reference: NUMBERS, level: 0, instance: b.list } } : {}),
  }));
  return docx.Packer.toBuffer(new docx.Document({
    styles: { default: { document: { paragraph: { spacing: { after: 120 } } } } },
    numbering: {
      config: [{
        reference: NUMBERS,
        levels: [{ level: 0, format: docx.LevelFormat.DECIMAL, text: '%1.', alignment: docx.AlignmentType.START, style: { paragraph: { indent: { left: 720, hanging: 360 } } } }],
      }],
    },
    sections: [{ children }],
  }));
}

// ---------- the save card ----------

const defaultDir = () => path.join(os.homedir(), 'Documents', 'Jarvis');

/** Shows the card; the file is written only on approval. Returns text for the model. */
function proposeSave({ title, content, format, maxChars = MAX_CONTENT_CHARS }, ctx) {
  const text = textOf(String(content || '')).trim();
  if (!text) throw new Error('There is no text to save. Pass the whole document as content.');
  if (text.length > maxChars) {
    return `That is too long to save (${text.length.toLocaleString('en-US')} characters; the limit is ${maxChars.toLocaleString('en-US')}). Nothing was saved.`;
  }
  const dir = ctx.documentsDir || defaultDir();
  const file = freeExportPath(safeFileName(title, 'Jarvis document'), format, fs.existsSync, dir);
  const name = path.basename(file);
  const words = text.split(/\s+/).length;
  ctx.proposeAction({
    heading: 'Save this document?',
    title: name,
    details: [
      `Folder: ${dir}`,
      `${FORMATS[format]}, ~${words} word${words === 1 ? '' : 's'}`,
      `Starts: ${text.slice(0, PREVIEW_CHARS)}${text.length > PREVIEW_CHARS ? '…' : ''}`,
    ],
    confirmLabel: 'Save',
    execute: async () => {
      const data = format === 'docx' ? await toDocx(text) : `${text}\n`;
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, data, { flag: 'wx' }); // fails rather than replace a file that appeared meanwhile
      return {
        doneTitle: `✓ Saved: ${name}`,
        spoken: 'Saved. It is in the Jarvis folder in your Documents.',
        memory: `Saved "${name}" in ${dir}.`,
        savedFile: file, // main.js lets the card's Open button open exactly this file
        undo: () => ctx.trashItem(file),
        undoneTitle: `Moved to the Recycle Bin: ${name}`,
      };
    },
  });
  return `Proposed saving "${name}" in ${dir}. It is NOT saved yet: the user is being asked to confirm.`;
}

// ---------- the conversation ----------

const ATTACH_NOTE = /\n\n\[Attached: (.*?)\. (?:Use )?look_at_file[^\]]*\]$/s; // renderer/attachments.js take()

/** The chat as the window holds it (before fitHistory trims the model's copy), without this request. */
function chatMarkdown(messages) {
  const turns = (messages || []).filter((m) => m.role === 'user' || m.role === 'assistant');
  if (turns.at(-1)?.role === 'user') turns.pop(); // the export request itself
  return turns.map((m) => `**${m.role === 'user' ? 'You' : 'Jarvis'}:**\n\n${String(m.content).replace(ATTACH_NOTE, '\n\n(Attached: $1)').trim()}`).join('\n\n');
}

/** Today from the local conversation log, which keeps only the start of each reply. */
function dayMarkdown(entries) {
  const cut = (text, max, note) => (text.length >= max ? `${text} (${note})` : text);
  return entries.map((e) => {
    const time = new Date(e.at).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
    return `**You** (${time}): ${cut(String(e.user), LOG_USER_CHARS, 'shortened')}\n\n**Jarvis:** ${cut(String(e.reply || ''), LOG_REPLY_CHARS, 'reply shortened')}`;
  }).join('\n\n');
}

const documentTools = {
  save_document: {
    label: (a) => `Preparing to save "${String(a.title || 'a document').slice(0, 40)}"`,
    spec: {
      description: 'Propose saving writing (a proposal, post, carousel copy, email, video script, notes) as a file in the '
        + 'user\'s Documents\\Jarvis folder. content is the WHOLE finished text in Markdown (headings with #, bullets, numbered '
        + 'lists, **bold**), not a summary. The user approves a card first.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Short title, used as the file name.' },
          content: { type: 'string', description: 'The whole text to save.' },
          format: { type: 'string', enum: Object.keys(FORMATS), description: 'Default docx (Word).' },
        },
        required: ['title', 'content'],
      },
    },
    run: async (a, ctx) => {
      const format = String(a.format || 'docx').toLowerCase().replace(/^\./, '');
      if (!Object.hasOwn(FORMATS, format)) return 'Jarvis can save docx, md or txt files only.';
      return proposeSave({ title: a.title, content: a.content, format }, ctx);
    },
  },
  export_conversation: {
    label: () => 'Preparing to export our conversation',
    spec: {
      description: 'Propose saving the conversation as a Markdown file in Documents\\Jarvis when the user asks to export or '
        + 'save the chat. "this chat": everything on screen. "today": all of today\'s chats from the local log (replies shortened).',
      parameters: {
        type: 'object',
        properties: { scope: { type: 'string', enum: ['this chat', 'today'], description: 'Default this chat.' } },
      },
    },
    run: async (a, ctx) => {
      const today = String(a.scope || '').toLowerCase() === 'today';
      const day = localDay();
      const body = today ? dayMarkdown(ctx.conversationLog.read(day)) : chatMarkdown(ctx.run?.messages);
      if (!body) return today ? 'Nothing is logged for today yet, so there is nothing to export.' : 'This chat has nothing to export yet.';
      const title = `Jarvis ${today ? 'conversations' : 'chat'} ${day}`;
      return proposeSave({ title, content: `# ${title}\n\n${body}`, format: 'md', maxChars: MAX_EXPORT_CHARS }, ctx);
    },
  },
};

module.exports = { documentTools, parseMarkdown, toDocx, chatMarkdown, dayMarkdown };
