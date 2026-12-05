'use strict';

// Outlook (Microsoft 365) for Jarvis via Microsoft Graph, READ-ONLY: Mail.Read and Calendars.Read
// only, never send/modify/delete. Sign-in uses the user's own Entra app registration
// (OUTLOOK_CLIENT_ID, optional OUTLOOK_TENANT_ID in jarvis-desktop/.env) as a public client with
// PKCE and a loopback redirect, so there is no client secret. Tokens live in
// jarvis-desktop/.jarvis/outlook-token.json (gitignored, mode 0600).

const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const util = require('node:util');

const GRAPH = 'https://graph.microsoft.com/v1.0';
// 8765 Google, 8766 Spotify, 8770 Jarvis server. Register "http://127.0.0.1" (Mobile and desktop) in Entra.
const AUTH_PORT = 8767;
const REDIRECT_URI = `http://127.0.0.1:${AUTH_PORT}`;
const SCOPES = ['offline_access', 'User.Read', 'Mail.Read', 'Calendars.Read'];
const ROOT = path.join(__dirname, '..', '..');
const { ENV_PATH, statePath } = require('./paths');
const TOKEN_PATH = statePath('outlook-token.json');
const AUTH_TIMEOUT_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function readEnv(file = ENV_PATH) {
  try {
    return util.parseEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

/** Client id and tenant (a GUID, or "organizations" for any work account). */
function settings(env = { ...readEnv(), ...process.env }) {
  const clientId = String(env.OUTLOOK_CLIENT_ID || '').trim();
  const tenant = String(env.OUTLOOK_TENANT_ID || 'organizations').trim();
  return {
    clientId: GUID.test(clientId) ? clientId : '',
    tenant: GUID.test(tenant) || ['organizations', 'common'].includes(tenant) ? tenant : 'organizations',
  };
}

const authority = (tenant) => `https://login.microsoftonline.com/${tenant}/oauth2/v2.0`;

function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function readToken(file = TOKEN_PATH) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function saveToken(token, file = TOKEN_PATH) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(token, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

class OutlookError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {{ openUrl(url: string): void, tokenFile?: string, env?: object, fetchImpl?: typeof fetch }} host
 */
function createOutlook({ openUrl, tokenFile = TOKEN_PATH, env, fetchImpl = fetch }) {
  const conf = () => settings(env ?? { ...readEnv(), ...process.env });
  let signingIn = null;

  async function tokenRequest(form) {
    const { tenant } = conf();
    const res = await fetchImpl(`${authority(tenant)}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form).toString(),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new OutlookError(`Microsoft sign-in failed: ${body.error_description?.split('\r\n')[0] || body.error || res.status}`, 'AUTH');
    return body;
  }

  function storeTokenResponse(body, previousRefresh) {
    const token = {
      access_token: body.access_token,
      refresh_token: body.refresh_token || previousRefresh,
      expires_at: Date.now() + Number(body.expires_in || 3600) * 1000,
    };
    saveToken(token, tokenFile);
    return token;
  }

  /** Browser sign-in (PKCE, loopback). One at a time; resolves when the user has approved. */
  function signIn() {
    if (signingIn) return signingIn;
    const { clientId, tenant } = conf();
    if (!clientId) {
      return Promise.reject(new OutlookError('Outlook is not set up yet. Add OUTLOOK_CLIENT_ID (the app\'s Application ID) to jarvis-desktop/.env.', 'SETUP'));
    }
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(16).toString('base64url');
    const url = new URL(`${authority(tenant)}/authorize`);
    url.search = new URLSearchParams({
      client_id: clientId, response_type: 'code', redirect_uri: REDIRECT_URI, response_mode: 'query',
      scope: SCOPES.join(' '), state, code_challenge_method: 'S256', code_challenge: challenge, prompt: 'select_account',
    }).toString();

    signingIn = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { server.close(); reject(new OutlookError('Outlook sign-in timed out.', 'AUTH')); }, AUTH_TIMEOUT_MS);
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, REDIRECT_URI);
        if (u.pathname !== '/') return res.writeHead(404).end();
        const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' })
          .end(ok ? '<body style="font-family:system-ui;padding:3rem;background:#0b1020;color:#dbe7ff"><h2>Jarvis is connected to Outlook (read-only).</h2><p>You can close this tab.</p></body>'
            : '<h2>Outlook sign-in was cancelled or failed.</h2>');
        clearTimeout(timer);
        server.close();
        if (!ok) {
          reject(new OutlookError(`Outlook sign-in failed: ${u.searchParams.get('error_description') || u.searchParams.get('error') || 'state mismatch'}`, 'AUTH'));
          return;
        }
        tokenRequest({
          grant_type: 'authorization_code', code: u.searchParams.get('code'), redirect_uri: REDIRECT_URI,
          client_id: clientId, code_verifier: verifier, scope: SCOPES.join(' '),
        }).then((body) => resolve(storeTokenResponse(body))).catch(reject);
      });
      server.on('error', (err) => { clearTimeout(timer); reject(new OutlookError(`Could not start Outlook sign-in on port ${AUTH_PORT}: ${err.message}`, 'AUTH')); });
      server.listen(AUTH_PORT, '127.0.0.1', () => openUrl(url.toString()));
    }).finally(() => { signingIn = null; });
    return signingIn;
  }

  /** A valid access token; never opens a browser (background polling must not). */
  async function accessToken() {
    const token = readToken(tokenFile);
    if (!token?.refresh_token) throw new OutlookError('Outlook is not connected. Say "connect Outlook".', 'NOT_CONNECTED');
    if (Date.now() < token.expires_at - 60_000) return token.access_token;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: conf().clientId, scope: SCOPES.join(' ') });
    return storeTokenResponse(body, token.refresh_token).access_token;
  }

  /** GET a Graph path (or a full nextLink/deltaLink URL from Graph). Read-only by design. */
  async function graph(pathOrUrl, { headers = {} } = {}) {
    const url = pathOrUrl.startsWith('https://graph.microsoft.com/') ? pathOrUrl : `${GRAPH}${pathOrUrl}`;
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${await accessToken()}`, ...headers },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    if (res.ok) return body;
    if (res.status === 401) {
      fs.rmSync(tokenFile, { force: true }); // sign in again
      throw new OutlookError('Outlook sign-in expired. Say "connect Outlook" to sign in again.', 'NOT_CONNECTED');
    }
    if (res.status === 429) throw new OutlookError('Outlook asked Jarvis to slow down; trying again later.', 'THROTTLED');
    if (res.status === 410) throw new OutlookError('Outlook sync expired; starting over.', 'RESYNC');
    throw new OutlookError(`Outlook: ${body?.error?.message || `HTTP ${res.status}`}`, body?.error?.code || 'GRAPH');
  }

  return {
    signIn,
    graph,
    isConfigured: () => Boolean(conf().clientId),
    isConnected: () => Boolean(readToken(tokenFile)?.refresh_token),
    disconnect: () => fs.rmSync(tokenFile, { force: true }),
  };
}

module.exports = { createOutlook, settings, OutlookError, AUTH_PORT, REDIRECT_URI, SCOPES };
