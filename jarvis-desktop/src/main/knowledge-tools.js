'use strict';

// "Add this to your knowledge": attached PDFs/images or Dropbox files become Documents with
// Sections in the local knowledge graph (kg/import_document.py), after the user approves ONE card.
// The text is read with the same code as look_at_file and dropbox_read_file. It is private data
// (egress.js) and never goes back to the model here; knowledge_search returns it later as data.

const { createHash } = require('node:crypto');
const knowledge = require('./knowledge');
const { validPath, downloadReadable, tidyText, NOT_CONNECTED } = require('./dropbox-tools');

const MAX_DOCUMENT_CHARS = 200_000; // import_document.py MAX_TEXT_CHARS
const MAX_PAGES = 100;
const PREVIEW_CHARS = 300;
const MAX_FILES = 10;
const MAX_BATCH_CHARS = 1_000_000;
const ATTACHMENT_ID = /\batt-\d+\b/g;
const DROPBOX_REF = /^(\/|id:)/;

/** The text of a PDF or image. A document is added whole or not at all, so extra pages refuse it. */
async function readPages(bytes, ext, name, ctx) {
  const ocr = await ctx.vision.ocrBytes(bytes, ext, { maxPages: MAX_PAGES });
  if (ocr.pageCount > ocr.pages.length) {
    throw new Error(`"${name}" has ${ocr.pageCount} pages; the limit for your knowledge is ${MAX_PAGES}.`);
  }
  const blank = ocr.pages.every((p) => !p.lines.length); // else the page markers alone would count as text
  return { text: blank ? '' : ctx.vision.ocrText(ocr, Infinity), pages: ocr.pages.length };
}

/** { key, name, source, path, text, pages? } for a reference, or a string saying why not. */
async function loadDocument(ref, ctx) {
  if (ref === 'last-transcript') { // from transcribe_media (media-tools.js)
    const last = ctx.vision.lastTranscript();
    if (!last) return 'There is no transcript yet. Transcribe a recording first (transcribe_media).';
    return { key: `upload:${createHash('sha256').update(last.text).digest('hex')}`, name: `Transcript of ${last.name}`, source: 'upload', path: null, text: last.text };
  }
  if (!DROPBOX_REF.test(ref)) {
    const file = ctx.vision.attachments.find(ref); // refuses anything that is not an attachment
    if (file.kind === 'media') return `"${file.name}" is audio or video. Transcribe it first (transcribe_media), then add file "last-transcript".`;
    const ext = file.kind === 'pdf' ? 'pdf' : file.type === 'image/jpeg' ? 'jpg' : file.type.split('/')[1];
    const key = `upload:${createHash('sha256').update(file.bytes).digest('hex')}`;
    return { key, name: file.name, source: 'upload', path: null, ...(await readPages(file.bytes, ext, file.name, ctx)) };
  }
  const filePath = validPath(ref);
  if (!filePath) return 'Which file? Search Dropbox first and pass its path.';
  if (!ctx.dropbox.isConnected()) return NOT_CONNECTED;
  const meta = await ctx.dropbox.api('files/get_metadata', { path: filePath });
  if (meta['.tag'] !== 'file') return `${meta.path_display || filePath} is a folder; only single files can be added.`;
  const file = await downloadReadable(meta, ctx);
  if (typeof file === 'string') return file;
  const content = file.kind === 'text' ? { text: tidyText(file.bytes) } : await readPages(file.bytes, file.ext, meta.name, ctx);
  return { key: meta.path_lower, name: meta.name, source: 'dropbox', path: meta.path_display, ...content };
}

const count = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const num = (n) => n.toLocaleString('en-US');
const wordsOf = (doc) => doc.text.split(/\s+/).filter(Boolean).length;
const sizeOf = (doc) => [doc.pages && count(doc.pages, 'page'), `~${count(wordsOf(doc), 'word')}`].filter(Boolean).join(', ');

// The card still waiting for an answer. A second request merges into it, because the renderer
// closes an unanswered card when a new one arrives. Memory only; the card's expiry bounds it.
let waiting = null; // { id, docs }

/** A loaded document, or a string saying why it cannot be added. */
async function loadChecked(ref, ctx) {
  const doc = await loadDocument(ref, ctx);
  if (typeof doc === 'string') return doc;
  if (!doc.text.trim()) return `No text could be read from "${doc.name}", so there is nothing to add.`;
  if (doc.text.length > MAX_DOCUMENT_CHARS) {
    return `"${doc.name}" is too long for your knowledge (${num(doc.text.length)} characters; `
      + `the limit is ${num(MAX_DOCUMENT_CHARS)}). Nothing was added.`;
  }
  return doc;
}

/** files, else file, else every attachment id in the user's message, else the newest attachment (''). */
function referencesFor(a, ctx) {
  const given = [...(Array.isArray(a.files) ? a.files : []), a.file].map((r) => String(r || '').trim()).filter(Boolean);
  const refs = given.length ? given : String(ctx.run?.userText || '').match(ATTACHMENT_ID) || [];
  return [...new Set(refs.length ? refs : [''])];
}

async function saveAll(docs) {
  const results = [];
  for (const doc of docs) { // one at a time: two import scripts must never embed at once
    try { const { pages, ...record } = doc; results.push({ doc, saved: await knowledge.saveDocument(record) }); } catch (err) { results.push({ doc, error: err.message }); }
  }
  return results;
}

function describeResults(results) {
  const added = results.filter((r) => r.saved);
  const failed = results.filter((r) => r.error);
  const single = results.length === 1 && added.length === 1;
  const names = (list) => list.map((r) => `"${r.doc.name}"`).join(', ');
  const lines = results.map((r) => (r.error ? `${r.doc.name}: not added (${r.error})`
    : r.saved.embed_error ? `${r.doc.name}: not indexed for search yet (${r.saved.embed_error})` : `${r.doc.name}: added`));
  const unindexed = added.some((r) => r.saved.embed_error);
  let text = lines.join('\n');
  if (single) text = unindexed ? `Not indexed for search yet: ${added[0].saved.embed_error}` : undefined;
  return {
    doneTitle: single ? `✓ ${added[0].saved.replaced ? 'Replaced' : 'Added'} in your knowledge: ${added[0].doc.name}`
      : failed.length ? `Added ${added.length} of ${results.length}; ${failed.length} failed`
        : `✓ Added ${added.length} of ${results.length} to your knowledge`,
    spoken: failed.length ? `${added.length} of ${results.length} were added; ${failed.length} failed.`
      : unindexed ? 'It is saved, but it cannot be searched by content until the next knowledge update finishes it.'
        : results.length === 1 ? 'Done. It is in your knowledge now.' : 'Done. They are in your knowledge now.',
    text,
    memory: (added.length ? `Added to the user's knowledge graph: ${names(added)}. Look things up in it with knowledge_search, kind section. `
      : 'Nothing was added to the knowledge graph. ') + (failed.length ? `NOT added (failed): ${names(failed)}.` : ''),
    undo: added.length ? async () => { for (const r of added) await knowledge.deleteDocument(r.doc.key); } : undefined,
    undoneTitle: added.length === 1 ? `Removed from your knowledge: ${added[0].doc.name}` : `Removed ${added.length} documents from your knowledge`,
  };
}

function propose(docs, skipped, ctx) {
  const one = docs.length === 1;
  const preview = docs[0].text.slice(0, PREVIEW_CHARS) + (docs[0].text.length > PREVIEW_CHARS ? '…' : '');
  const line = (d) => `• ${d.name} — ${sizeOf(d)} — ${d.path ? `from Dropbox: ${d.path}` : 'attached'}`;
  const pages = docs.reduce((n, d) => n + (d.pages || 0), 0);
  const words = docs.reduce((n, d) => n + wordsOf(d), 0);
  const total = [pages && count(pages, 'page'), `~${count(words, 'word')}`].filter(Boolean).join(', ');
  const id = ctx.proposeAction({
    heading: 'Add to your knowledge?',
    title: one ? `Add "${docs[0].name}" (${sizeOf(docs[0])}) to your knowledge base?` : `Add ${docs.length} documents (${total}) to your knowledge base?`,
    details: [
      ...(one ? [docs[0].path ? `From Dropbox: ${docs[0].path}` : 'From the file you attached', `Starts: ${preview}`] : docs.map(line)),
      ...skipped.map((s) => `Skipped: ${s.name} — ${s.reason}`),
    ],
    confirmLabel: one ? 'Add' : `Add all ${docs.length}`,
    execute: async () => {
      if (waiting?.id === id) waiting = null;
      return describeResults(await saveAll(docs));
    },
  });
  waiting = { id, docs };
  const left = skipped.length ? ` (skipped: ${skipped.map((s) => `${s.name} — ${s.reason}`).join('; ')})` : '';
  return one && !skipped.length
    ? `Proposed adding "${docs[0].name}" (${sizeOf(docs[0])}) to the knowledge base. It is NOT added yet: the user is being asked to confirm.`
    : `Proposed adding ${count(docs.length, 'document')}: ${docs.map((d) => d.name).join(', ')}${left}. NOT added yet: the user must approve the card.`;
}

const knowledgeTools = {
  knowledge_add_document: {
    label: (a) => `Reading ${String((a.files && a.files[0]) || a.file || 'the attached file').split('/').pop().slice(0, 40)} for your knowledge`,
    spec: {
      description: 'Propose adding documents to the user\'s knowledge base, when they ask to add, save or learn a file '
        + '("add this PDF to your knowledge"). Takes attached PDFs or images, or Dropbox files (text, PDF, image). '
        + 'Pass ALL files the user wants added in ONE call (files); one card covers them all and the user approves it first. '
        + 'Later, find what it says with knowledge_search (kind section).',
      parameters: {
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'string' }, description: `Up to ${MAX_FILES}: attachment ids (e.g. att-2), Dropbox paths or ids from dropbox_search, or "last-transcript". Empty = every attachment named in this message, else the newest.` },
          file: { type: 'string', description: 'One file, same forms as files.' },
        },
      },
    },
    run: async (a, ctx) => {
      const refs = referencesFor(a, ctx);
      const skipped = refs.slice(MAX_FILES).map((name) => ({ name, reason: `too many in one call (the limit is ${MAX_FILES}); add these in a second batch` }));
      const docs = [];
      const seen = new Set();
      const take = (doc) => { if (!seen.has(doc.key)) { seen.add(doc.key); docs.push(doc); } };
      if (waiting && ctx.actionPending?.(waiting.id)) waiting.docs.forEach(take);
      else waiting = null;
      const before = docs.length;
      let chars = docs.reduce((n, d) => n + d.text.length, 0);
      let lastError = null;
      for (const ref of refs.slice(0, MAX_FILES)) {
        const name = ref || 'the newest attachment';
        let doc;
        try { doc = await loadChecked(ref, ctx); } catch (err) { lastError = err; skipped.push({ name, reason: err.message }); continue; }
        if (typeof doc === 'string') { skipped.push({ name, reason: doc }); continue; }
        if (seen.has(doc.key)) continue;
        if (chars + doc.text.length > MAX_BATCH_CHARS) { skipped.push({ name: doc.name, reason: 'would make the batch too large; add these in a second batch' }); continue; }
        chars += doc.text.length;
        take(doc);
      }
      if (docs.length === before) { // nothing new to add: say why, never propose
        if (skipped.length === 1 && lastError) throw lastError;
        if (skipped.length === 1) return skipped[0].reason;
        if (!skipped.length) return 'Those documents are already waiting on the card.';
        return `Nothing was added. ${skipped.map((s) => `${s.name} — ${s.reason}`).join(' ')}`;
      }
      return propose(docs, skipped, ctx);
    },
  },
};

module.exports = { knowledgeTools, MAX_DOCUMENT_CHARS, MAX_PAGES };
