'use strict';

// Dropbox for Jarvis, READ-ONLY: the token is asked for with read scopes only, and api()/download()
// refuse every endpoint not in READ_ENDPOINTS, so nothing can upload, move, share or delete even if
// the Dropbox app itself has write permissions ticked. Sign-in uses the user's own Dropbox app
// (DROPBOX_APP_KEY in jarvis-desktop/.env) with PKCE and a loopback redirect, so there is no app
// secret. Tokens live in jarvis-desktop/.jarvis/dropbox-token.json (gitignored, mode 0600).

const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const util = require('node:util');

const API = 'https://api.dropboxapi.com/2';
const CONTENT = 'https://content.dropboxapi.com/2';
const TOKEN_URL = 'https://api.dropboxapi.com/oauth2/token';
// 8765 Google, 8766 Spotify, 8767 Outlook, 8770 Jarvis server. Register this exact URI in the Dropbox app console.
const AUTH_PORT = 8768;
const SCOPES = ['account_info.read', 'files.metadata.read', 'files.content.read'];
const READ_ENDPOINTS = new Set([
  'users/get_current_account', 'files/search_v2', 'files/search/continue_v2',
  'files/list_folder', 'files/list_folder/continue', 'files/get_metadata', 'files/download',
]);
const ROOT = path.join(__dirname, '..', '..');
const { ENV_PATH, statePath } = require('./paths');
const TOKEN_PATH = statePath('dropbox-token.json');
const AUTH_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const APP_KEY = /^[a-z0-9]{8,40}$/i;

function readEnv(file = ENV_PATH) {
  try {
    return util.parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

function settings(env = { ...readEnv(), ...process.env }) {
  const appKey = String(env.DROPBOX_APP_KEY || '').trim();
  return { appKey: APP_KEY.test(appKey) ? appKey : '' };
}

/** JSON for the Dropbox-API-Arg header: HTTP headers must be ASCII, so escape the rest. */
const apiArg = (arg) => JSON.stringify(arg).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

const WEB_HOME = 'https://www.dropbox.com/home';

/**
 * The file or folder on dropbox.com (the user must be signed in; nothing is shared or created).
 * Files open as a preview inside their folder.
 */
function webLink(pathDisplay, { folder = false } = {}) {
  const parts = String(pathDisplay || '').split('/').filter(Boolean);
  if (!parts.length) return WEB_HOME;
  // Also !'()*: a link ending in ")" or "!" would lose it when links are tidied (sources.js cleanUrl).
  const strict = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const encode = (list) => list.map(strict).join('/');
  if (folder) return `${WEB_HOME}/${encode(parts)}`;
  const name = parts.pop();
  return `${WEB_HOME}${parts.length ? `/${encode(parts)}` : ''}?preview=${strict(name)}`;
}

function readToken(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveToken(token, file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(token, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

class DropboxError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function assertReadOnly(endpoint) {
  if (!READ_ENDPOINTS.has(endpoint)) throw new DropboxError(`Dropbox access is read-only; "${endpoint}" is not allowed.`, 'READ_ONLY');
}

const signInPage = (ok) => (ok
  ? '<body style="font-family:system-ui;padding:3rem;background:#0b1020;color:#dbe7ff"><h2>Jarvis is connected to Dropbox (read-only).</h2><p>You can close this tab.</p></body>'
  : '<h2>Dropbox sign-in was cancelled or failed.</h2>');

/**
 * @param {{ openUrl(url: string): void, tokenFile?: string, env?: object, fetchImpl?: typeof fetch, authPort?: number }} host
 */
function createDropbox({ openUrl, tokenFile = TOKEN_PATH, env, fetchImpl = fetch, authPort = AUTH_PORT }) {
  const conf = () => settings(env ?? { ...readEnv(), ...process.env });
  const redirectUri = `http://127.0.0.1:${authPort}/callback`;
  let signingIn = null;

  async function tokenRequest(form) {
    const res = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new DropboxError(`Dropbox sign-in failed: ${body.error_description || body.error || res.status}`, 'AUTH');
    return body;
  }

  function storeTokenResponse(body, previousRefresh) {
    const token = {
      access_token: body.access_token,
      refresh_token: body.refresh_token || previousRefresh,
      expires_at: Date.now() + Number(body.expires_in || 14_400) * 1000,
    };
    saveToken(token, tokenFile);
    return token;
  }

  function exchangeCode(code, verifier) {
    return tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: conf().appKey, code_verifier: verifier })
      .then((body) => storeTokenResponse(body));
  }

  /** Browser sign-in (PKCE, loopback). One at a time; resolves once the user approved. */
  function signIn() {
    if (signingIn) return signingIn;
    const { appKey } = conf();
    if (!appKey) return Promise.reject(new DropboxError('Dropbox is not set up yet. Add DROPBOX_APP_KEY to jarvis-desktop/.env.', 'SETUP'));
    const verifier = randomBytes(48).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const url = new URL('https://www.dropbox.com/oauth2/authorize');
    url.search = new URLSearchParams({
      client_id: appKey, response_type: 'code', redirect_uri: redirectUri, state, token_access_type: 'offline',
      scope: SCOPES.join(' '), code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();

    signingIn = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { server.close(); reject(new DropboxError('Dropbox sign-in timed out.', 'AUTH')); }, AUTH_TIMEOUT_MS);
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, redirectUri);
        if (u.pathname !== '/callback') return res.writeHead(404).end();
        const ok = u.searchParams.get('state') === state && Boolean(u.searchParams.get('code'));
        // connection: close, so a keep-alive browser socket cannot hold the one-shot server open.
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', connection: 'close' }).end(signInPage(ok));
        clearTimeout(timer);
        server.close();
        if (!ok) {
          reject(new DropboxError(`Dropbox sign-in failed: ${u.searchParams.get('error_description') || u.searchParams.get('error') || 'state mismatch'}`, 'AUTH'));
          return;
        }
        pathRoot = undefined; // maybe another account now
        exchangeCode(u.searchParams.get('code'), verifier).then(resolve, reject);
      });
      server.on('error', (err) => { clearTimeout(timer); reject(new DropboxError(`Could not start Dropbox sign-in on port ${authPort}: ${err.message}`, 'AUTH')); });
      server.listen(authPort, '127.0.0.1', () => openUrl(url.toString()));
    }).finally(() => { signingIn = null; });
    return signingIn;
  }

  /** A valid access token; never opens a browser. */
  async function accessToken() {
    const token = readToken(tokenFile);
    if (!token?.refresh_token) throw new DropboxError('Dropbox is not connected. Say "connect Dropbox".', 'NOT_CONNECTED');
    if (Date.now() < token.expires_at - 60_000) return token.access_token;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: conf().appKey });
    return storeTokenResponse(body, token.refresh_token).access_token;
  }

  async function failure(res) {
    const body = await res.json().catch(() => null);
    if (res.status === 401) {
      fs.rmSync(tokenFile, { force: true }); // sign in again
      return new DropboxError('Dropbox sign-in expired. Say "connect Dropbox" to sign in again.', 'NOT_CONNECTED');
    }
    if (res.status === 429) return new DropboxError('Dropbox asked Jarvis to slow down; try again in a minute.', 'THROTTLED');
    const summary = String(body?.error_summary || '').replace(/\/\.*$/, '');
    if (/not_found/.test(summary)) return new DropboxError('That file or folder is not in Dropbox (or was moved).', 'NOT_FOUND');
    return new DropboxError(`Dropbox: ${summary || `HTTP ${res.status}`}`, 'API');
  }

  // Team (Business) accounts keep their files in the team space; without this header Dropbox
  // lists only the member's own, often empty, home folder. Looked up once per sign-in.
  let pathRoot; // undefined = not looked up yet, null = personal account (no header)

  async function rootHeaders(token) {
    if (pathRoot === undefined) {
      const res = await fetchImpl(`${API}/users/get_current_account`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: 'null',
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) throw await failure(res);
      const info = (await res.json()).root_info || {};
      pathRoot = info.root_namespace_id && info.root_namespace_id !== info.home_namespace_id
        ? JSON.stringify({ '.tag': 'root', root: String(info.root_namespace_id) }) : null;
    }
    return pathRoot ? { 'Dropbox-API-Path-Root': pathRoot } : {};
  }

  /** One read-only RPC call (Dropbox uses POST even for reads). */
  async function api(endpoint, arg) {
    assertReadOnly(endpoint);
    const token = await accessToken();
    const res = await fetchImpl(`${API}/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(await rootHeaders(token)) },
      body: JSON.stringify(arg ?? null),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw await failure(res);
    return res.json();
  }

  /** A file's bytes. */
  async function download(filePath, { endpoint = 'files/download', timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
    assertReadOnly(endpoint);
    const token = await accessToken();
    const res = await fetchImpl(`${CONTENT}/${endpoint}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Dropbox-API-Arg': apiArg({ path: filePath }), ...(await rootHeaders(token)) },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw await failure(res);
    return Buffer.from(await res.arrayBuffer());
  }

  return {
    signIn,
    api,
    download,
    isConfigured: () => Boolean(conf().appKey),
    isConnected: () => Boolean(readToken(tokenFile)?.refresh_token),
    disconnect: () => { pathRoot = undefined; fs.rmSync(tokenFile, { force: true }); },
  };
}

module.exports = { createDropbox, settings, apiArg, webLink, WEB_HOME, DropboxError, AUTH_PORT, SCOPES, READ_ENDPOINTS };
