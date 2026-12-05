import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildMailto, parseRecipients, createDraftRegistry, cleanBody, oneLine, MAX_MAILTO_CHARS } = require('../src/main/draft-tools.js');
const { runTool, TOOL_SPECS } = require('../src/main/tools.js');
const { createRunState, PRIVATE_TOOLS, WEB_TOOLS } = require('../src/main/egress.js');
const { systemPrompt } = require('../src/main/agent.js');

/** Reads a mailto: link back: { to, subject, body } decoded the way a mail app does. */
function readMailto(url) {
  const [head, query = ''] = url.slice('mailto:'.length).split('?');
  const fields = Object.fromEntries(query.split('&').filter(Boolean).map((pair) => {
    const [key, ...value] = pair.split('=');
    return [key, decodeURIComponent(value.join('='))];
  }));
  return { to: head.split(',').filter(Boolean).map(decodeURIComponent), ...fields };
}

test('the mail link carries recipients, subject and body, encoded so nothing can add a field', () => {
  const body = 'Hi Dana,\n\nTuesday & Thursday work (100% sure) #1 choice?\nThanks — Jeff ✓';
  const url = buildMailto({ to: ['dana@example.com', 'sam+x@example.org'], subject: 'Re: Q3 budget & plan', body });
  assert.match(url, /^mailto:dana@example\.com,sam%2Bx@example\.org\?subject=Re%3A%20Q3%20budget%20%26%20plan&body=/);
  assert.equal(url.includes('\n'), false);
  assert.equal(url.includes(' '), false);
  assert.match(url, /Hi%20Dana%2C%0D%0A%0D%0ATuesday/, 'line breaks are CRLF, as mail apps expect');
  assert.deepEqual(readMailto(url), { to: ['dana@example.com', 'sam+x@example.org'], subject: 'Re: Q3 budget & plan', body: body.replace(/\n/g, '\r\n') });
  assert.equal(buildMailto({ body: 'Just a note' }), 'mailto:?body=Just%20a%20note');
  assert.equal(buildMailto({ to: ['a@b.co'], body: 'x' }), 'mailto:a@b.co?body=x');
  assert.equal(buildMailto({ to: ['a@b.co'] }), 'mailto:a@b.co');
});

test('a mail link of 1800 characters or more is not offered; the edge is exact', () => {
  assert.equal(MAX_MAILTO_CHARS, 1800);
  const just = buildMailto({ body: 'a'.repeat(1786) });
  assert.equal(just.length, 1799);
  assert.equal(buildMailto({ body: 'a'.repeat(1787) }), '', '1800 characters is too long');
  assert.equal(buildMailto({ body: 'é'.repeat(300) }), '', 'encoding is counted: each é is 6 characters');
});

test('only plain addresses are accepted as recipients', () => {
  assert.deepEqual(parseRecipients('Dana@Example.com; sam@example.org, dana@example.com'), ['Dana@Example.com', 'sam@example.org', 'dana@example.com']);
  assert.deepEqual(parseRecipients(''), []);
  assert.deepEqual(parseRecipients(undefined), []);
  for (const bad of ['Dana Fox <dana@example.com>', 'a@b.com?bcc=evil@x.com', 'a@b.com&cc=evil', '"a"@b.com', 'a@b', 'a b@c.com', 'javascript:x@y.com',
    'a@b.com\r\nBcc: x@y.com', 'a@b.com%0D%0ABcc:x@y.com', 'a@@b.com', '@b.com', 'a@b.c']) {
    assert.throws(() => parseRecipients(bad), /not a plain email address/, bad);
  }
  assert.throws(() => parseRecipients('a@b.com, c@d.com, e@f.com, g@h.com, i@j.com, k@l.com'), /Too many recipients \(6\)/);
});

test('control characters and line breaks cannot slip into a subject or the body', () => {
  assert.equal(oneLine('Hi\r\nBcc: evil@x.com\u0007  there', 200), 'Hi Bcc: evil@x.com there');
  assert.equal(oneLine('x'.repeat(300), 200).length, 200);
  assert.equal(cleanBody('  Line one\r\nLine\u0007 two\r  '), 'Line one\nLine two');
  const url = buildMailto({ to: ['a@b.com'], subject: oneLine('Hi\r\nBcc: evil@x.com', 200), body: 'x' });
  assert.deepEqual(readMailto(url), { to: ['a@b.com'], subject: 'Hi Bcc: evil@x.com', body: 'x' });
  assert.equal(/[\r\n]/.test(url), false);
});

function context() {
  const shown = [];
  return { shown, ctx: { run: createRunState('draft a reply'), showDraft: (draft) => shown.push(draft) } };
}
const run = (args, ctx) => runTool('draft_reply', args, ctx).then((r) => r.result);

test('draft_reply shows the whole draft once, sends nothing, and says so', async () => {
  const { ctx, shown } = context();
  const result = await run({ text: 'Hi Dana,\r\n\r\nTuesday works.\u0007\r\n\r\nJeff', to: 'dana@example.com', subject: 'Re:\nPlanning' }, ctx);
  assert.equal(shown.length, 1);
  assert.deepEqual({ to: shown[0].to, subject: shown[0].subject, body: shown[0].body }, { to: ['dana@example.com'], subject: 'Re: Planning', body: 'Hi Dana,\n\nTuesday works.\n\nJeff' });
  assert.deepEqual(readMailto(shown[0].mailto), { to: ['dana@example.com'], subject: 'Re: Planning', body: 'Hi Dana,\r\n\r\nTuesday works.\r\n\r\nJeff' });
  assert.match(result, /Copy and Open in mail app/);
  assert.match(result, /Nothing is sent/);
  assert.doesNotMatch(result, /!/);
});

test('draft_reply: a draft without recipient or subject is fine; bad input is refused with no card', async () => {
  const { ctx, shown } = context();
  await run({ text: 'Thanks, sounds good.' }, ctx);
  assert.deepEqual({ to: shown[0].to, subject: shown[0].subject }, { to: [], subject: '' });
  assert.match(await run({ text: '   ' }, ctx), /Tool error: The draft is empty/);
  assert.match(await run({ text: 'x', to: 'Dana <dana@example.com>' }, ctx), /Tool error: .*not a plain email address/);
  assert.match(await run({ text: 'x'.repeat(20_001) }, ctx), /too long \(20,001 characters; the limit is 20,000\)/);
  assert.equal(shown.length, 1);
});

test('draft_reply: a draft too long for a mail link is shown with Copy only', async () => {
  const { ctx, shown } = context();
  const result = await run({ text: 'word '.repeat(600), to: 'dana@example.com' }, ctx);
  assert.equal(shown[0].mailto, '');
  assert.equal(shown[0].body.length, 2999);
  assert.match(result, /too long for a mail link, so only Copy is offered/);
});

test('the window can open only mail links this process built, and only the newest 20', () => {
  const registry = createDraftRegistry();
  const first = registry.add('mailto:a@b.co');
  assert.equal(registry.get(first), 'mailto:a@b.co');
  assert.equal(registry.get('not-an-id'), '');
  assert.equal(registry.get(undefined), '');
  const ids = Array.from({ length: 20 }, (_, i) => registry.add(`mailto:n${i}@b.co`));
  assert.equal(registry.get(first), '', 'the oldest is dropped');
  assert.equal(registry.get(ids[0]), 'mailto:n0@b.co');
  assert.equal(registry.get(ids[19]), 'mailto:n19@b.co');
});

test('main.js opens drafts by id only and keeps mailto: off the general link allowlist', () => {
  const source = fs.readFileSync(new URL('../src/main/main.js', import.meta.url), 'utf8');
  assert.match(source, /ipcMain\.handle\('draft:open'/);
  assert.match(source, /drafts\.get\(id\)/);
  const start = source.indexOf('EXTERNAL_URL_ALLOWLIST = [');
  assert.doesNotMatch(source.slice(start, source.indexOf('];', start)), /mailto/);
});

test('draft_reply is a plain tool: in the prompt, not private data, not a web tool', () => {
  assert.ok(TOOL_SPECS.some((t) => t.function.name === 'draft_reply'));
  assert.equal(PRIVATE_TOOLS.has('draft_reply'), false);
  assert.equal(WEB_TOOLS.has('draft_reply'), false);
  assert.match(systemPrompt(), /draft_reply/);
  assert.match(systemPrompt(), /You cannot send mail/);
  assert.match(systemPrompt(), /reply_to_email true/);
});

const lastEmailHolder = (value = null) => ({ get: () => value, set: (v) => { value = v; } });

test('reply_to_email: the address and "Re:" subject come from the email just read, never from the model', async () => {
  const { ctx, shown } = context();
  ctx.lastEmail = lastEmailHolder({ name: 'Dana Fox', address: 'dana@example.com', subject: 'Planning meeting' });
  const result = await run({ text: 'Tuesday works.', reply_to_email: true, to: '[REDACTED:email]' }, ctx);
  assert.deepEqual({ to: shown[0].to, subject: shown[0].subject }, { to: ['dana@example.com'], subject: 'Re: Planning meeting' });
  assert.match(shown[0].mailto, /^mailto:dana@example\.com\?subject=Re%3A%20Planning%20meeting&body=/);
  assert.doesNotMatch(result, /dana@example\.com/, 'the model is not shown the address');

  ctx.lastEmail.set({ address: 'sam@example.org', subject: 'RE: Budget' });
  await run({ text: 'x', reply_to_email: true }, ctx);
  assert.equal(shown[1].subject, 'RE: Budget', 'a subject that already starts with Re: is not doubled');
  await run({ text: 'x', reply_to_email: 'true', subject: 'My own subject' }, ctx);
  assert.equal(shown[2].subject, 'My own subject', 'a subject the model wrote is kept');
  await run({ text: 'x', reply_to_email: true, subject: '[REDACTED:email] stuff' }, ctx);
  assert.equal(shown[3].subject, 'RE: Budget', 'a hidden-address subject falls back to the email\'s');
  ctx.lastEmail.set({ address: 'a@b.co', subject: '' });
  await run({ text: 'x', reply_to_email: true }, ctx);
  assert.equal(shown[4].subject, '', 'no subject at all stays empty');
});

test('without reply_to_email a draft never borrows the last sender, and a hidden address is explained', async () => {
  const { ctx, shown } = context();
  ctx.lastEmail = lastEmailHolder({ address: 'dana@example.com', subject: 'Planning' });
  await run({ text: 'Hi Sam, are you free Friday?' }, ctx);
  assert.deepEqual({ to: shown[0].to, subject: shown[0].subject }, { to: [], subject: '' }, 'a note to someone else is not addressed to Dana');
  assert.match(await run({ text: 'x', to: '[REDACTED:email]' }, ctx), /Tool error: Email addresses are hidden from you.*reply_to_email true/);
  await run({ text: 'x', subject: '[REDACTED:email]' }, ctx);
  assert.equal(shown[1].subject, '');
  assert.equal(shown.length, 2);
  const none = context();
  assert.match(await run({ text: 'x', reply_to_email: true }, none.ctx), /Tool error: No email has been read yet/);
  assert.equal(none.shown.length, 0);
});

test('outlook_read_email keeps the sender and subject in code for draft_reply', async () => {
  const lastEmail = lastEmailHolder();
  const ctx = {
    run: createRunState('reply to Dana'), lastEmail,
    outlook: {
      isConnected: () => true,
      graph: async () => ({ subject: 'Planning', from: { emailAddress: { name: 'Dana Fox', address: 'dana@example.com' } }, toRecipients: [], receivedDateTime: '2026-12-01T15:00:00Z', body: { content: 'Can we meet Tuesday?' } }),
    },
    outlookWatch: { recent: () => [{ id: 'm1', from: 'Dana Fox', fromAddress: 'dana@example.com', subject: 'Planning', received: Date.parse('2026-12-01T15:00:00Z') }] },
  };
  const text = await runTool('outlook_read_email', { email: 'Dana' }, ctx).then((r) => r.result);
  assert.match(text, /Can we meet Tuesday\?/);
  assert.deepEqual(lastEmail.get(), { name: 'Dana Fox', address: 'dana@example.com', subject: 'Planning' });
  delete ctx.lastEmail; // other callers (tests, recipes) have no holder
  await runTool('outlook_read_email', { email: 'Dana' }, ctx);
});
