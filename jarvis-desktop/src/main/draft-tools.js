'use strict';

// draft_reply: Jarvis writes an email reply, the window shows it on a card with two buttons the user
// presses themselves: Copy, and Open in mail app (a mailto: link that fills in a new message).
// Nothing is sent by Jarvis, ever: no mail scope was added, and the user presses Send in their own mail
// app. The tool changes nothing until a button is clicked, so it needs no approval card; both buttons
// act on the draft main.js holds, and the window can open only links built here (createDraftRegistry).

const { randomUUID } = require('node:crypto');

const MAX_BODY_CHARS = 20_000;
const MAX_SUBJECT_CHARS = 200;
const MAX_RECIPIENTS = 5;
const MAX_MAILTO_CHARS = 1800; // longer links are not reliable in every mail app, so only Copy is offered
const KEEP_DRAFTS = 20;
// Plain addresses only: no display names, quotes or anything that could add a header or a second field.
const ADDRESS = /^[A-Za-z0-9._%+'-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/** The body: control characters out, line breaks as \n, trimmed. */
const cleanBody = (text) => String(text ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();

/** One line: every run of whitespace, line breaks included, becomes a space. */
const oneLine = (text, max) => String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** "a@x.com, b@y.org" → ['a@x.com', 'b@y.org']; anything that is not a plain address is refused. */
function parseRecipients(raw) {
  const list = String(raw ?? '').split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (list.length > MAX_RECIPIENTS) throw new Error(`Too many recipients (${list.length}); the limit is ${MAX_RECIPIENTS}.`);
  const bad = list.find((a) => !ADDRESS.test(a));
  if (bad) throw new Error(`"${bad.slice(0, 80)}" is not a plain email address. Use only the address, like name@example.com, or leave "to" empty.`);
  return [...new Set(list)];
}

// OpenJarvis's guardrails replace email addresses with this marker in everything the model reads and
// writes, so the model can never supply a recipient itself; the code fills it in from the email it read.
const REDACTED = /\[REDACTED[:\]]/i;
const replySubject = (subject) => (/^re:\s/i.test(subject) ? subject : `Re: ${subject}`);

/**
 * Who the draft is for. reply_to_email true: the sender of the email outlook_read_email read last (address
 * and "Re:" subject come from code, shown on the card). Otherwise only a plain address the model knew.
 */
function resolveReply(args, ctx) {
  const wantsReply = args.reply_to_email === true || args.reply_to_email === 'true';
  const given = String(args.to ?? '').trim();
  if (wantsReply) {
    const last = ctx.lastEmail?.get();
    if (!last?.address) throw new Error('No email has been read yet. Read it first with outlook_read_email, or leave reply_to_email off and the user fills in the recipient.');
    const own = oneLine(args.subject, MAX_SUBJECT_CHARS);
    const fallback = last.subject ? oneLine(replySubject(last.subject), MAX_SUBJECT_CHARS) : '';
    return { to: parseRecipients(last.address), subject: own && !REDACTED.test(own) ? own : fallback };
  }
  if (REDACTED.test(given)) {
    throw new Error('Email addresses are hidden from you, so never type one. To answer the email you just read, call again with reply_to_email true; '
      + 'for anyone else leave "to" empty and the user fills it in in their mail app.');
  }
  const subject = oneLine(args.subject, MAX_SUBJECT_CHARS);
  return { to: parseRecipients(given), subject: REDACTED.test(subject) ? '' : subject };
}

/** The mailto: link for a draft, or '' when it would be 1800 characters or more (Copy only then). */
function buildMailto({ to = [], subject = '', body = '' }) {
  const enc = encodeURIComponent;
  const fields = [subject && `subject=${enc(subject)}`, body && `body=${enc(body.replace(/\n/g, '\r\n'))}`].filter(Boolean);
  const url = `mailto:${to.map((a) => enc(a).replace(/%40/g, '@')).join(',')}${fields.length ? `?${fields.join('&')}` : ''}`;
  return url.length < MAX_MAILTO_CHARS ? url : '';
}

/** The drafts the window may open: id → mailto link, the newest 20. */
function createDraftRegistry() {
  const links = new Map();
  return {
    add(mailto) {
      const id = randomUUID();
      links.set(id, mailto);
      if (links.size > KEEP_DRAFTS) links.delete(links.keys().next().value);
      return id;
    },
    get: (id) => links.get(id) || '',
  };
}

const draftTools = {
  draft_reply: {
    label: (a) => `Drafting a reply${a.to ? ` to ${String(a.to).slice(0, 40)}` : ''}`,
    spec: {
      description: 'Show a draft email reply the user can copy or open in their mail app, after you wrote it (usually after reading the '
        + 'email with outlook_read_email). text is the WHOLE reply, ready to send, in the user\'s voice. Jarvis cannot send mail: '
        + 'the user presses Send themselves in their own mail app. Nothing happens until they click a button.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'The whole reply, greeting to sign-off.' },
          reply_to_email: { type: 'boolean', description: 'true when this answers the email you just read with outlook_read_email: Jarvis fills in the sender\'s address and the "Re:" subject itself (email addresses are hidden from you, so never type one).' },
          to: { type: 'string', description: 'Rarely needed: a plain recipient address you know. Leave empty otherwise; the user can fill it in.' },
          subject: { type: 'string', description: 'Optional subject; with reply_to_email it defaults to "Re: …" of that email.' },
        },
        required: ['text'],
      },
    },
    run: async (a, ctx) => {
      const body = cleanBody(a.text);
      if (!body) throw new Error('The draft is empty. Pass the whole reply as text.');
      if (body.length > MAX_BODY_CHARS) return `That draft is too long (${body.length.toLocaleString('en-US')} characters; the limit is ${MAX_BODY_CHARS.toLocaleString('en-US')}). Shorten it and call draft_reply again.`;
      const { to, subject } = resolveReply(a, ctx);
      const mailto = buildMailto({ to, subject, body });
      ctx.showDraft({ to, subject, body, mailto });
      return 'Showed the draft on a card with Copy'
        + `${mailto ? ' and Open in mail app' : ' (it is too long for a mail link, so only Copy is offered)'}. `
        + 'Nothing is sent: the user copies it or opens it in their mail app and presses Send themselves. Tell them that in one short sentence.';
    },
  },
};

module.exports = { draftTools, buildMailto, parseRecipients, createDraftRegistry, cleanBody, oneLine, MAX_MAILTO_CHARS, MAX_RECIPIENTS };
