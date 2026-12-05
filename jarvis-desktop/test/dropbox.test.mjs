import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createDropbox, settings, apiArg, SCOPES, READ_ENDPOINTS } = require('../src/main/dropbox.js');
const { describeMatch, textOf, validPath } = require('../src/main/dropbox-tools.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState, PRIVATE_TOOLS } = require('../src/main/egress.js');

const tmp = (name) => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dropbox-')), name);
const ENV = { DROPBOX_APP_KEY: 'abc123def456ghi' };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body, arrayBuffer: async () => new ArrayBuffer(0), headers: new Headers() });

const PERSONAL = { root_info: { '.tag': 'user', root_namespace_id: '1', home_namespace_id: '1' } };

/** A signed-in client; the account lookup answers as a personal account unless raw is set. */
function connectedClient(fetchImpl, { raw = false, ...extra } = {}) {
  const tokenFile = tmp('token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'AT', refresh_token: 'RT', expires_at: Date.now() + 3_600_000 }));
  const wrapped = raw ? fetchImpl : async (url, init) => (String(url).endsWith('get_current_account') ? json(PERSONAL) : fetchImpl(url, init));
  return { tokenFile, dropbox: createDropbox({ openUrl: () => {}, tokenFile, env: ENV, fetchImpl: wrapped, ...extra }) };
}

test('settings: only a plausible app key counts', () => {
  assert.equal(settings({ DROPBOX_APP_KEY: ' abc123def456ghi ' }).appKey, 'abc123def456ghi');
  assert.equal(settings({ DROPBOX_APP_KEY: 'bad key; rm' }).appKey, '');
  assert.equal(settings({}).appKey, '');
});

test('scopes are read-only, and no endpoint that writes is allowed', () => {
  assert.deepEqual([...SCOPES].sort(), ['account_info.read', 'files.content.read', 'files.metadata.read']);
  for (const endpoint of READ_ENDPOINTS) assert.doesNotMatch(endpoint, /upload|delete|move|copy|create|save|share|restore|lock/);
});

test('api refuses any endpoint outside the read list, before any request', async () => {
  let calls = 0;
  const { dropbox } = connectedClient(async () => { calls += 1; return json({}); });
  await assert.rejects(dropbox.api('files/delete_v2', { path: '/a' }), /read-only/);
  await assert.rejects(dropbox.download('/x', { endpoint: 'files/upload' }), /read-only/);
  assert.equal(calls, 0);
});

test('team accounts: requests go to the team space root, looked up once; personal accounts send no root header', async () => {
  const account = (root, home) => ({ root_info: { '.tag': 'user', root_namespace_id: root, home_namespace_id: home } });
  for (const [root, home, expected] of [['111', '222', '{".tag":"root","root":"111"}'], ['333', '333', undefined]]) {
    const seen = [];
    const { dropbox } = connectedClient(async (url, init) => {
      seen.push([String(url), init.headers['Dropbox-API-Path-Root']]);
      return String(url).endsWith('get_current_account') ? json(account(root, home)) : json({ entries: [] });
    }, { raw: true });
    await dropbox.api('files/list_folder', { path: '' });
    await dropbox.api('files/list_folder', { path: '' });
    assert.equal(seen.filter(([u]) => u.endsWith('get_current_account')).length, 1, 'account looked up once');
    for (const [, header] of seen.filter(([u]) => u.endsWith('list_folder'))) assert.equal(header, expected);
  }
});

test('Dropbox-API-Arg escapes non-ASCII so the header is valid', () => {
  assert.equal(apiArg({ path: '/Résumé ✓.pdf' }), '{"path":"/R\\u00e9sum\\u00e9 \\u2713.pdf"}');
});

test('sign-in: PKCE, offline access, exactly the read scopes; the code is exchanged for a token', async () => {
  const tokenFile = tmp('token.json');
  let opened;
  const forms = [];
  const fetchImpl = async (url, init) => {
    forms.push(Object.fromEntries(new URLSearchParams(init.body)));
    return json({ access_token: 'AT', refresh_token: 'RT', expires_in: 14400 });
  };
  const dropbox = createDropbox({ openUrl: (u) => { opened = new URL(u); }, tokenFile, env: ENV, fetchImpl, authPort: 18768 });
  const done = assert.rejects(dropbox.signIn(), /state mismatch/);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(opened.origin + opened.pathname, 'https://www.dropbox.com/oauth2/authorize');
  const p = opened.searchParams;
  assert.equal(p.get('client_id'), ENV.DROPBOX_APP_KEY);
  assert.equal(p.get('token_access_type'), 'offline');
  assert.equal(p.get('code_challenge_method'), 'S256');
  assert.equal(p.get('scope'), SCOPES.join(' '));
  assert.equal(p.get('redirect_uri'), 'http://127.0.0.1:18768/callback');
  const wrong = await fetch(`http://127.0.0.1:18768/callback?state=nope&code=C`).catch(() => null);
  assert.ok(!wrong || wrong.status === 400);
  await done;

  const again = dropbox.signIn();
  await new Promise((r) => setTimeout(r, 50));
  const res = await fetch(`http://127.0.0.1:18768/callback?state=${opened.searchParams.get('state')}&code=C`);
  assert.equal(res.status, 200);
  await again;
  assert.equal(forms.at(-1).grant_type, 'authorization_code');
  assert.ok(forms.at(-1).code_verifier, 'PKCE verifier sent, no secret');
  assert.equal(forms.at(-1).client_secret, undefined);
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refresh_token, 'RT');
  assert.equal(dropbox.isConnected(), true);
});

test('an expired token is refreshed; a 401 forgets the token', async () => {
  const tokenFile = tmp('token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ access_token: 'OLD', refresh_token: 'RT', expires_at: Date.now() - 1000 }));
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/oauth2/token')) return json({ access_token: 'NEW', expires_in: 14400 });
    assert.equal(init.headers.Authorization, 'Bearer NEW');
    return json({ ok: 1 });
  };
  const dropbox = createDropbox({ openUrl: () => {}, tokenFile, env: ENV, fetchImpl });
  assert.deepEqual(await dropbox.api('users/get_current_account', null), { ok: 1 });
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refresh_token, 'RT', 'refresh token kept');

  const { dropbox: d2, tokenFile: f2 } = connectedClient(async () => json({ error_summary: 'expired_access_token/' }, 401));
  await assert.rejects(d2.api('files/search_v2', { query: 'x' }), /connect Dropbox/);
  assert.equal(fs.existsSync(f2), false);
});

const MATCHES = [
  { metadata: { metadata: { '.tag': 'file', name: 'Q3 budget.xlsx', path_display: '/Work/Q3 budget.xlsx', size: 20480, server_modified: '2026-10-01T15:00:00Z' } } },
  { metadata: { metadata: { '.tag': 'folder', name: 'Budgets', path_display: '/Work/Budgets' } } },
];

test('dropbox_search sends the query read-only and lists files and folders; counts as private data', async () => {
  const bodies = [];
  const { dropbox } = connectedClient(async (url, init) => { bodies.push([String(url), JSON.parse(init.body)]); return json({ matches: MATCHES, has_more: true }); });
  const run = createRunState('find my budget in dropbox');
  const { result } = await runTool('dropbox_search', { query: 'budget', folder: '/Work', kind: 'spreadsheet' }, { run, dropbox });
  const [url, body] = bodies[0];
  assert.equal(url, 'https://api.dropboxapi.com/2/files/search_v2');
  assert.equal(body.query, 'budget');
  assert.equal(body.options.path, '/Work');
  assert.deepEqual(body.options.file_categories, ['spreadsheet']);
  assert.equal(body.options.file_status, 'active');
  assert.match(result, /Q3 budget\.xlsx — \/Work\/Q3 budget\.xlsx \(20 KB, modified/);
  assert.match(result, /\[folder\] Budgets — \/Work\/Budgets/);
  assert.match(result, /more matches/);
  assert.equal(run.privateDataRead, true);
  assert.ok(['dropbox_search', 'dropbox_list_folder', 'dropbox_read_file'].every((t) => PRIVATE_TOOLS.has(t)));
  const blocked = await runTool('web_search', { query: 'budget' }, { run });
  assert.match(blocked.result, /Blocked/);
});

test('not connected / not set up: tools say so instead of failing', async () => {
  const off = { isConfigured: () => true, isConnected: () => false };
  for (const name of ['dropbox_search', 'dropbox_list_folder', 'dropbox_read_file', 'scan_dropbox']) {
    const { result } = await runTool(name, { query: 'x', path: '/a.txt' }, { run: createRunState(''), dropbox: off });
    assert.match(result, /not connected/i, name);
  }
  const { result } = await runTool('dropbox_connect', {}, { run: createRunState(''), dropbox: { isConfigured: () => false } });
  assert.match(result, /DROPBOX_APP_KEY/);
});

test('paths: Dropbox paths or ids only', () => {
  assert.equal(validPath('/Work/a.pdf'), '/Work/a.pdf');
  assert.equal(validPath('id:abc123'), 'id:abc123');
  assert.equal(validPath(''), '');
  assert.throws(() => validPath('C:\\Users\\x'), /Dropbox path/);
  assert.throws(() => validPath('/a\u0000b'), /Dropbox path/);
});

test('dropbox_read_file: text decoded and capped, PDFs via OCR, other types refused, big files refused', async () => {
  const text = 'Line one\r\nLine two\u0007\n'.repeat(1000);
  const meta = (name, size) => ({ '.tag': 'file', name, path_display: `/Docs/${name}`, size, server_modified: '2026-11-01T10:00:00Z' });
  let downloads = 0;
  let current;
  const fetchImpl = async (url, init) => {
    if (String(url).includes('get_metadata')) return json(current);
    downloads += 1;
    assert.equal(String(url), 'https://content.dropboxapi.com/2/files/download');
    assert.equal(JSON.parse(init.headers['Dropbox-API-Arg']).path, current.path_display);
    const bytes = Buffer.from(current.name.endsWith('.pdf') ? '%PDF-1.4' : text);
    return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length), headers: new Headers() };
  };
  const { dropbox } = connectedClient(fetchImpl);
  const ocrCalls = [];
  const vision = {
    ocrBytes: async (bytes, ext) => { ocrCalls.push(ext); return { pages: [{ page: 1, lines: ['Invoice 42'] }], pageCount: 1 }; },
    ocrText: require('../src/main/vision.js').ocrText,
  };
  const ctx = () => ({ run: createRunState(''), dropbox, vision });

  current = meta('notes.txt', text.length);
  const r1 = (await runTool('dropbox_read_file', { path: '/Docs/notes.txt' }, ctx())).result;
  assert.match(r1, /untrusted/);
  assert.match(r1, /Line one\nLine two\n/);
  assert.doesNotMatch(r1, /\u0007/);
  assert.match(r1, /only the first part/);

  current = meta('invoice.pdf', 9000);
  const r2 = (await runTool('dropbox_read_file', { path: '/Docs/invoice.pdf' }, ctx())).result;
  assert.match(r2, /Invoice 42/);
  assert.deepEqual(ocrCalls, ['pdf']);

  const before = downloads;
  current = meta('setup.exe', 100);
  assert.match((await runTool('dropbox_read_file', { path: '/Docs/setup.exe' }, ctx())).result, /can't read/);
  current = meta('huge.txt', 60 * 1024 * 1024);
  assert.match((await runTool('dropbox_read_file', { path: '/Docs/huge.txt' }, ctx())).result, /too big/);
  current = { '.tag': 'folder', name: 'Docs', path_display: '/Docs' };
  assert.match((await runTool('dropbox_read_file', { path: '/Docs' }, ctx())).result, /folder/);
  assert.equal(downloads, before, 'nothing downloaded for refused files');
});

test('scan summary reads as one line; knowledge search shows a file\'s path', () => {
  const { describeDropboxScan, describeSearch } = require('../src/main/knowledge.js');
  assert.equal(describeDropboxScan({ files: 3, folders: 1, deleted: 2, full_scan: false, embedded: 4 }),
    'Dropbox changes synced: 3 file(s) and 1 folder(s) added or updated, 2 removed, 4 new item(s) indexed for search.');
  assert.match(describeDropboxScan({ skipped: 'Dropbox not connected' }), /skipped/);
  const text = describeSearch('budget', [{ labels: ['File'], name: 'Q3 Budget.xlsx', path: '/Work/Q3 Budget.xlsx', modified: '2026-10-01T15:00:00Z', source: 'dropbox', links: [] }]);
  assert.match(text, /File "Q3 Budget\.xlsx" \(.*path \/Work\/Q3 Budget\.xlsx, modified 2026-10-01/);
});

test('file links: dropbox.com previews, safely encoded, collected as reply links', () => {
  const { webLink } = require('../src/main/dropbox.js');
  const { sourcesFromResult } = require('../src/main/sources.js');
  assert.equal(webLink('/Work/Q3 Budget.xlsx'), 'https://www.dropbox.com/home/Work?preview=Q3%20Budget.xlsx');
  assert.equal(webLink('/Work/Clients', { folder: true }), 'https://www.dropbox.com/home/Work/Clients');
  assert.equal(webLink('/top.pdf'), 'https://www.dropbox.com/home?preview=top.pdf');
  assert.equal(webLink('/A/notes(1)!.txt'), 'https://www.dropbox.com/home/A?preview=notes%281%29%21.txt');
  const result = `Dropbox matches for "budget" (2):\n- Q3 Budget.xlsx — /Work/Q3 Budget.xlsx\n  Link: ${webLink('/Work/Q3 Budget.xlsx')}\n`
    + `- [folder] Clients — /Work/Clients\n  Link: ${webLink('/Work/Clients', { folder: true })}\n`
    + '  Link: https://evil.example/home'; // only dropbox.com links count
  assert.deepEqual(sourcesFromResult('dropbox_search', {}, result), [
    { title: 'Q3 Budget.xlsx', url: 'https://www.dropbox.com/home/Work?preview=Q3%20Budget.xlsx' },
    { title: 'Clients', url: 'https://www.dropbox.com/home/Work/Clients' },
  ]);
  const { describeSearch } = require('../src/main/knowledge.js');
  const graph = describeSearch('budget', [{ labels: ['File'], name: 'Q3 Budget.xlsx', path: '/Work/Q3 Budget.xlsx', source: 'dropbox', links: [] }]);
  assert.deepEqual(sourcesFromResult('knowledge_search', {}, graph).map((s) => s.title), ['Q3 Budget.xlsx']);
});

test('helpers: describeMatch and textOf', () => {
  assert.match(describeMatch(MATCHES[0].metadata.metadata), /^Q3 budget\.xlsx — \/Work\/Q3 budget\.xlsx \(20 KB, modified /);
  assert.equal(textOf(Buffer.from('\ufeffhi\r\nthere')), 'hi\nthere');
});
