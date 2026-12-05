'use strict';

// Spotify for Jarvis via the Spotify Web API. Sign-in uses the user's own
// Spotify developer app (SPOTIFY_CLIENT_ID in jarvis-desktop/.env) with PKCE,
// so no client secret exists. Tokens live in jarvis-desktop/.jarvis/ (gitignored).
// Remote playback control needs Spotify Premium; without it, play/pause/skip
// fall back to the system media keys.

const { spawn } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const util = require('node:util');

const API = 'https://api.spotify.com/v1';
const AUTH_URL = 'https://accounts.spotify.com/authorize';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';
// 8765 = Google sign-in, 8770 = Jarvis server.
const AUTH_PORT = 8766;
const REDIRECT_URI = `http://127.0.0.1:${AUTH_PORT}/callback`;
const SCOPES = [
  'user-read-playback-state', 'user-modify-playback-state', 'user-read-currently-playing',
  'playlist-read-private', 'playlist-read-collaborative', 'playlist-modify-private', 'playlist-modify-public',
  'user-library-read', 'user-library-modify', 'user-read-recently-played',
];
const ROOT = path.join(__dirname, '..', '..');
const { ENV_PATH, statePath } = require('./paths');
const TOKEN_PATH = statePath('spotify-token.json');
const AUTH_TIMEOUT_MS = 5 * 60_000;
const DEVICE_WAIT_MS = 15_000;
const SEARCH_TYPES = ['track', 'artist', 'album', 'playlist'];
// Windows virtual-key codes for the media keys, used when Premium is missing.
const MEDIA_KEYS = { pause: 179, resume: 179, next: 176, previous: 177 };

// ---------- pure helpers (unit-tested) ----------

/** One Spotify control action → the Web API request. */
function controlRequest(action, value) {
  switch (action) {
    case 'pause': return { method: 'PUT', path: '/me/player/pause' };
    case 'resume': return { method: 'PUT', path: '/me/player/play' };
    case 'next': return { method: 'POST', path: '/me/player/next' };
    case 'previous': return { method: 'POST', path: '/me/player/previous' };
    case 'volume': {
      const v = Math.round(Number(value));
      if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error('Volume must be 0 to 100.');
      return { method: 'PUT', path: `/me/player/volume?volume_percent=${v}` };
    }
    case 'shuffle_on': return { method: 'PUT', path: '/me/player/shuffle?state=true' };
    case 'shuffle_off': return { method: 'PUT', path: '/me/player/shuffle?state=false' };
    case 'repeat_track': return { method: 'PUT', path: '/me/player/repeat?state=track' };
    case 'repeat_all': return { method: 'PUT', path: '/me/player/repeat?state=context' };
    case 'repeat_off': return { method: 'PUT', path: '/me/player/repeat?state=off' };
    case 'seek': {
      const s = Number(value);
      if (!Number.isFinite(s) || s < 0) throw new Error('Seek needs a number of seconds.');
      return { method: 'PUT', path: `/me/player/seek?position_ms=${Math.round(s * 1000)}` };
    }
    default: throw new Error(`Unknown Spotify action "${action}".`);
  }
}

const SPOTIFY_URI = /^spotify:(track|album|artist|playlist|episode|show):[A-Za-z0-9]+$/;

/**
 * Body for PUT /me/player/play. Albums, artists and playlists play as a context.
 * A track plays inside its album when `contextUri` is given (so skip/previous
 * keep going), otherwise on its own.
 */
function playBody(uri, contextUri) {
  if (!SPOTIFY_URI.test(String(uri))) throw new Error(`Not a Spotify URI: ${uri}`);
  if (!/^spotify:(track|episode):/.test(uri)) return { context_uri: uri };
  if (contextUri && SPOTIFY_URI.test(String(contextUri))) return { context_uri: contextUri, offset: { uri } };
  return { uris: [uri] };
}

/** Short human label for a search result or the current item. */
function describe(item) {
  if (!item) return 'nothing';
  const by = (item.artists || []).map((a) => a.name).join(', ');
  if (item.type === 'track') return `"${item.name}" by ${by}`;
  if (item.type === 'album') return `the album "${item.name}" by ${by}`;
  if (item.type === 'artist') return item.name;
  if (item.type === 'playlist') return `the playlist "${item.name}"`;
  return item.name || 'unknown';
}

function pkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

// ---------- token storage ----------

function clientId() {
  if (process.env.SPOTIFY_CLIENT_ID) return process.env.SPOTIFY_CLIENT_ID.trim();
  try {
    return (util.parseEnv(fs.readFileSync(ENV_PATH, 'utf8')).SPOTIFY_CLIENT_ID || '').trim();
  } catch {
    return '';
  }
}

function readToken() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveToken(token) {
  fs.mkdirSync(path.dirname(TOKEN_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_PATH, JSON.stringify(token, null, 2));
}

async function tokenRequest(form) {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Spotify sign-in failed: ${body.error_description || body.error || res.status}`);
  return body;
}

function storeTokenResponse(body, previousRefresh) {
  const token = {
    access_token: body.access_token,
    refresh_token: body.refresh_token || previousRefresh,
    expires_at: Date.now() + Number(body.expires_in || 3600) * 1000,
  };
  saveToken(token);
  return token;
}

// ---------- client ----------

class SpotifyError extends Error {
  constructor(message, reason) {
    super(message);
    this.reason = reason;
  }
}

/**
 * @param {{ openUrl(url: string): void, launchApp(): void }} host  Electron hooks (browser, spotify: URI)
 */
function createSpotify({ openUrl, launchApp }) {
  /** Browser sign-in (PKCE, loopback redirect). */
  async function authorize() {
    const id = clientId();
    if (!id) throw new Error('Spotify is not set up yet. Add SPOTIFY_CLIENT_ID to jarvis-desktop/.env.');
    const { verifier, challenge } = pkcePair();
    const state = randomBytes(16).toString('base64url');
    const url = new URL(AUTH_URL);
    url.search = new URLSearchParams({
      client_id: id, response_type: 'code', redirect_uri: REDIRECT_URI, scope: SCOPES.join(' '),
      state, code_challenge_method: 'S256', code_challenge: challenge,
    }).toString();

    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { server.close(); reject(new Error('Spotify sign-in timed out.')); }, AUTH_TIMEOUT_MS);
      const server = http.createServer((req, res) => {
        const u = new URL(req.url, REDIRECT_URI);
        if (u.pathname !== '/callback') return res.writeHead(404).end();
        const ok = u.searchParams.get('state') === state && u.searchParams.get('code');
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' })
          .end(ok ? '<body style="font-family:system-ui;padding:3rem;background:#0b1020;color:#dbe7ff"><h2>Jarvis is connected to Spotify.</h2><p>You can close this tab.</p></body>'
            : '<h2>Spotify sign-in was cancelled or failed.</h2>');
        clearTimeout(timer);
        server.close();
        if (ok) resolve(u.searchParams.get('code'));
        else reject(new Error(`Spotify sign-in failed: ${u.searchParams.get('error') || 'state mismatch'}`));
      });
      server.on('error', (err) => { clearTimeout(timer); reject(new Error(`Could not start Spotify sign-in on port ${AUTH_PORT}: ${err.message}`)); });
      server.listen(AUTH_PORT, '127.0.0.1', () => openUrl(url.toString()));
    });

    storeTokenResponse(await tokenRequest({
      grant_type: 'authorization_code', code, redirect_uri: REDIRECT_URI, client_id: id, code_verifier: verifier,
    }));
  }

  async function accessToken() {
    let token = readToken();
    if (!token) {
      await authorize();
      token = readToken();
    }
    if (Date.now() < token.expires_at - 60_000) return token.access_token;
    const body = await tokenRequest({ grant_type: 'refresh_token', refresh_token: token.refresh_token, client_id: clientId() });
    return storeTokenResponse(body, token.refresh_token).access_token;
  }

  async function api(method, apiPath, body) {
    const res = await fetch(`${API}${apiPath}`, {
      method,
      headers: { Authorization: `Bearer ${await accessToken()}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    if (res.status === 204 || res.status === 202) return null;
    const text = await res.text();
    // Player commands can answer 200 with a bare id instead of JSON; only the status matters then.
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (res.ok) return data;
    const reason = data?.error?.reason || '';
    if (reason === 'PREMIUM_REQUIRED') throw new SpotifyError('Controlling playback remotely needs Spotify Premium.', reason);
    if (reason === 'NO_ACTIVE_DEVICE' || res.status === 404) throw new SpotifyError('Spotify is not playing on any device.', 'NO_ACTIVE_DEVICE');
    if (res.status === 401) {
      fs.rmSync(TOKEN_PATH, { force: true }); // next call signs in again
      throw new SpotifyError('Spotify sign-in expired. Ask again and sign in.', 'AUTH');
    }
    throw new SpotifyError(`Spotify: ${data?.error?.message || `HTTP ${res.status}`}`, reason);
  }

  /** Presses a media key (works with free Spotify, any player). */
  function mediaKey(action) {
    if (process.platform === 'darwin') {
      const verb = { pause: 'pause', resume: 'play', next: 'next track', previous: 'previous track' }[action];
      if (verb) spawn('osascript', ['-e', `tell application "Spotify" to ${verb}`], { stdio: 'ignore' }).on('error', () => {});
      return;
    }
    const vk = MEDIA_KEYS[action];
    spawn('powershell', ['-NoProfile', '-Command', `(New-Object -ComObject WScript.Shell).SendKeys([char]${vk})`], { windowsHide: true });
  }

  /** An available device, launching the Spotify app and waiting for it if none is open. */
  async function ensureDevice() {
    const pick = async () => {
      const { devices = [] } = (await api('GET', '/me/player/devices')) || {};
      return devices.find((d) => d.is_active) || devices.find((d) => d.type === 'Computer') || devices[0] || null;
    };
    let device = await pick();
    if (!device) {
      launchApp();
      const deadline = Date.now() + DEVICE_WAIT_MS;
      while (!device && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        device = await pick();
      }
    }
    if (!device) throw new SpotifyError('Spotify did not open. Start the Spotify app and try again.', 'NO_DEVICE');
    if (!device.is_active) await api('PUT', '/me/player', { device_ids: [device.id], play: false });
    return device;
  }

  async function search(query, type = 'track', limit = 5) {
    const t = SEARCH_TYPES.includes(type) ? type : 'track';
    const data = await api('GET', `/search?type=${t}&limit=${limit}&q=${encodeURIComponent(query)}`);
    return (data?.[`${t}s`]?.items || []).filter(Boolean);
  }

  /** Plays a URI, the best match for a search, or resumes when given neither. */
  async function play({ query, type, uri }) {
    let target = uri ? { uri, name: uri } : null;
    if (!target && query) {
      [target] = await search(query, type || 'track', 1);
      if (!target) throw new SpotifyError(`Nothing on Spotify matches "${query}".`, 'NOT_FOUND');
    }
    const device = await ensureDevice();
    await api('PUT', `/me/player/play?device_id=${device.id}`, target ? playBody(target.uri, target.album?.uri) : undefined);
    return { playing: target ? describe(target) : 'your music', device: device.name };
  }

  async function control(action, value) {
    const { method, path: p } = controlRequest(action, value);
    try {
      await api(method, p);
      return `done`;
    } catch (err) {
      if (err.reason === 'PREMIUM_REQUIRED' && MEDIA_KEYS[action]) {
        mediaKey(action);
        return 'done with the media keys (no Premium)';
      }
      if (err.reason === 'NO_ACTIVE_DEVICE' && action === 'resume') {
        await play({});
        return 'done';
      }
      // Spotify refuses commands that don't apply right now (pausing while paused, skipping past the end).
      if (/restriction violated/i.test(err.message)) {
        if (action === 'pause') return 'it was already paused';
        if (action === 'resume') return 'it was already playing';
        if (action === 'next' || action === 'previous') {
          throw new SpotifyError(`There is no ${action === 'next' ? 'next' : 'previous'} song to go to from here.`, 'RESTRICTED');
        }
      }
      throw err;
    }
  }

  async function nowPlaying() {
    const p = await api('GET', '/me/player');
    if (!p || !p.item) return null;
    return {
      what: describe(p.item),
      isPlaying: p.is_playing,
      device: p.device?.name,
      volume: p.device?.volume_percent,
      shuffle: p.shuffle_state,
      repeat: p.repeat_state,
      progress: Math.round((p.progress_ms || 0) / 1000),
      duration: Math.round((p.item.duration_ms || 0) / 1000),
      uri: p.item.uri,
      id: p.item.id,
    };
  }

  const queue = (uri) => api('POST', `/me/player/queue?uri=${encodeURIComponent(uri)}`);
  const playlists = async () => ((await api('GET', '/me/playlists?limit=50'))?.items || []).filter(Boolean);
  const saveTrack = (id) => api('PUT', '/me/tracks', { ids: [id] });
  const unsaveTrack = (id) => api('DELETE', '/me/tracks', { ids: [id] });
  const addToPlaylist = async (playlistId, uri) => (await api('POST', `/playlists/${playlistId}/tracks`, { uris: [uri] }))?.snapshot_id;
  const removeFromPlaylist = (playlistId, uri, snapshotId) =>
    api('DELETE', `/playlists/${playlistId}/tracks`, { tracks: [{ uri }], ...(snapshotId ? { snapshot_id: snapshotId } : {}) });

  return {
    configured: () => Boolean(clientId()),
    isConnected: () => Boolean(readToken()?.refresh_token),
    connect: () => authorize(),
    disconnect: () => fs.rmSync(TOKEN_PATH, { force: true }),
    launch: launchApp,
    search, play, control, nowPlaying, queue, playlists, saveTrack, unsaveTrack, addToPlaylist, removeFromPlaylist, describe,
  };
}

module.exports = { createSpotify, controlRequest, playBody, describe, SCOPES, REDIRECT_URI };
