'use strict';

// Settings > Connections. Describes every service Jarvis can use, reports whether each is set up and
// connected, saves the user's OWN keys (encrypted, see secrets.js), and runs sign-in, test and disconnect.
// Nothing here ships a key: every account is the user's own. Secret values never go to the window; it only
// learns whether one is set.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const util = require('node:util');

const G_CLOUD = 'https://console.cloud.google.com/';

/** The services, in the order the window shows them. `steps` are plain text; `code` is shown in a code font. */
const DEFINITIONS = [
  {
    id: 'google', name: 'Google', sub: 'Gmail (read only), Calendar, Tasks', group: 'launch', icon: 'mail',
    action: 'Sign in with Google',
    can: 'Jarvis can read your Gmail, read and add Calendar events (you approve each one), and read and add Google Tasks. It can never send or delete email.',
    steps: [
      { text: 'Open Google Cloud Console and create a project named "Jarvis".', link: { label: 'Open Google Cloud Console', url: G_CLOUD } },
      { text: 'Enable three APIs for it: Gmail API, Google Calendar API and Google Tasks API.' },
      { text: 'Set up the OAuth consent screen as "External" and add your own Google address as a test user.' },
      { text: 'Create credentials: OAuth client ID, application type "Desktop app". Copy the two values it shows into the boxes below, then press Save.' },
      { text: 'Press Sign in with Google. Your browser opens three times (Gmail, Calendar, Tasks). Approve each.' },
    ],
    note: 'While the app is in Google\'s testing mode, sign-ins expire after 7 days. Jarvis will tell you when to sign in again.',
    fields: [
      { key: 'GOOGLE_CLIENT_ID', label: 'Client ID', secret: false, placeholder: '123456789-abc.apps.googleusercontent.com' },
      { key: 'GOOGLE_CLIENT_SECRET', label: 'Client secret', secret: true, placeholder: 'GOCSPX-\u2026' },
    ],
  },
  {
    id: 'spotify', name: 'Spotify', sub: 'Playback, playlists and likes', group: 'launch', icon: 'music',
    action: 'Sign in with Spotify',
    can: 'Jarvis can play, pause, skip, search, queue, manage playlists and like songs. Playback control needs Spotify Premium.',
    steps: [
      { text: 'Open the Spotify Developer Dashboard and create an app.', link: { label: 'Open Spotify Developer Dashboard', url: 'https://developer.spotify.com/dashboard' } },
      { text: 'Set the redirect URI to', code: '{spotifyRedirect}', after: 'and tick "Web API".' },
      { text: 'Copy the Client ID below and press Save, then Sign in with Spotify.' },
    ],
    fields: [{ key: 'SPOTIFY_CLIENT_ID', label: 'Client ID', secret: false, placeholder: 'Client ID' }],
  },
  {
    id: 'outlook', name: 'Outlook / Microsoft 365', sub: 'Work mail and meetings (read only)', group: 'optional', icon: 'mail',
    action: 'Sign in with Microsoft',
    can: 'Jarvis can read your work mail and calendar. It cannot send, move or delete anything.',
    steps: [
      { text: 'Open the Azure portal, App registrations, and choose New registration (personal and work accounts).', link: { label: 'Open Azure App registrations', url: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' } },
      { text: 'Under Authentication add a "Mobile and desktop" redirect:', code: '{outlookRedirect}', after: 'and allow public client flows.' },
      { text: 'Copy the Application (client) ID below and press Save, then sign in.' },
    ],
    fields: [
      { key: 'OUTLOOK_CLIENT_ID', label: 'Client ID', secret: false, placeholder: 'Application (client) ID' },
      { key: 'OUTLOOK_TENANT_ID', label: 'Tenant', secret: false, placeholder: 'Optional. Leave empty for "common".' },
    ],
  },
  {
    id: 'telegram', name: 'Telegram', sub: 'Talk to Jarvis from your phone', group: 'optional', icon: 'send',
    action: 'Pair my phone',
    can: 'Reminders, approvals and chat from your phone. Messages pass through Telegram\'s servers while this is on.',
    steps: [
      { text: 'In Telegram, message @BotFather and send /newbot. Follow the prompts.' },
      { text: 'Paste the bot token it gives you below and press Save.' },
      { text: 'Press Pair my phone, then send the 6-digit code to your new bot as "/start 123456". Jarvis locks to that one chat.' },
    ],
    fields: [{ key: 'TELEGRAM_BOT_TOKEN', label: 'Bot token', secret: true, placeholder: '123456:ABC-DEF\u2026' }],
  },
  {
    id: 'neo4j', name: 'Knowledge graph (Neo4j)', sub: 'Search people, projects and topics across your data', group: 'optional', icon: 'graph',
    action: null,
    can: 'Optional. Jarvis works fine without it. Turn it on to search across mail, meetings and documents.',
    steps: [
      { text: 'Install Neo4j Desktop and create a local database.', link: { label: 'Get Neo4j Desktop', url: 'https://neo4j.com/download/' } },
      { text: 'Set a password, start the database, then enter the connection below and press Save, then Test.' },
    ],
    fields: [
      { key: 'NEO4J_URI', label: 'Address', secret: false, placeholder: 'neo4j://127.0.0.1:7687' },
      { key: 'NEO4J_USER', label: 'User', secret: false, placeholder: 'neo4j' },
      { key: 'NEO4J_PASSWORD', label: 'Password', secret: true, placeholder: 'Database password' },
    ],
  },
  {
    id: 'dropbox', name: 'Dropbox', sub: 'Read-only file search', group: 'optional', icon: 'box',
    action: 'Sign in with Dropbox',
    can: 'Jarvis can search and read your files. It cannot change them.',
    steps: [
      { text: 'Open the Dropbox App Console and create an app with "Scoped access".', link: { label: 'Open Dropbox App Console', url: 'https://www.dropbox.com/developers/apps' } },
      { text: 'Enable the read-only file permissions and add the redirect URI', code: '{dropboxRedirect}' },
      { text: 'Copy the App key below and press Save, then sign in.' },
    ],
    fields: [{ key: 'DROPBOX_APP_KEY', label: 'App key', secret: false, placeholder: 'App key' }],
  },
  {
    id: 'clockify', name: 'Clockify', sub: 'Start and stop timers, see hours', group: 'optional', icon: 'clock',
    action: null,
    can: 'Jarvis can start and stop your timers and tell you your hours.',
    steps: [
      { text: 'In Clockify open Profile settings, then API, and generate a key.', link: { label: 'Open Clockify', url: 'https://app.clockify.me/user/preferences' } },
      { text: 'Paste it below, press Save, then Test.' },
    ],
    fields: [
      { key: 'CLOCKIFY_API_KEY', label: 'API key', secret: true, placeholder: 'Clockify API key' },
      { key: 'CLOCKIFY_REGION', label: 'Region', secret: false, placeholder: 'Leave empty for global, or eu / use / uk / au' },
    ],
  },
  {
    id: 'monday', name: 'monday.com', sub: 'Tasks and the Monday Pulse', group: 'optional', icon: 'board',
    action: null,
    can: 'Jarvis can read your tasks and create or update them (you approve changes).',
    steps: [
      { text: 'In monday.com click your picture, then Developers, then My access tokens.', link: { label: 'Open monday.com', url: 'https://monday.com/' } },
      { text: 'Copy your personal API token, paste it below, press Save, then Test.' },
    ],
    fields: [{ key: 'MONDAY_API_TOKEN', label: 'API token', secret: true, placeholder: 'monday.com API token' }],
  },
];

function parseEnvFile(file) {
  try { return util.parseEnv(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/**
 * @param {object} deps
 * @param {object} deps.secrets     secrets.js store
 * @param {string} deps.envPath     legacy jarvis-desktop .env (still honoured, never written)
 * @param {string} deps.inboxStateDir folder with the Google token files
 * @param {object} deps.services    { inbox, calendar, googleTasks, spotify, outlook, dropbox, telegram, clockify, monday }
 * @param {object} deps.redirects   { spotify, outlook, dropbox } redirect URIs to show in the steps
 * @param {object} [deps.env]       process.env (tests pass their own)
 */
function createConnections({ secrets, envPath, inboxStateDir, services, redirects = {}, env = process.env, tcpCheck = checkPort }) {
  const byId = (id) => DEFINITIONS.find((d) => d.id === id) || (() => { throw new Error('Unknown connection.'); })();
  const fileEnv = () => parseEnvFile(envPath);

  const valueOf = (key) => String(env[key] || fileEnv()[key] || '').trim();
  const sourceOf = (key) => (secrets.has(key) && secrets.get(key) ? 'encrypted' : env[key] ? 'environment' : fileEnv()[key] ? 'env file' : '');

  const describeStep = (step) => ({
    text: step.text,
    link: step.link,
    code: step.code ? step.code.replace(/\{(\w+)\}/g, (_m, k) => redirects[k.replace(/Redirect$/, '')] || '') : undefined,
    after: step.after,
  });

  async function googleParts() {
    const ask = (fn) => Promise.race([fn(), new Promise((_r, rej) => setTimeout(() => rej(new Error('timeout')), 20_000))]);
    const [gmail, cal, tasks] = await Promise.allSettled([ask(services.inbox.status), ask(services.calendar.status), ask(services.googleTasks.status)]);
    const ok = (r) => r.status === 'fulfilled' && r.value?.connected === true;
    return [{ name: 'Gmail', connected: ok(gmail) }, { name: 'Calendar', connected: ok(cal) }, { name: 'Tasks', connected: ok(tasks) }];
  }

  async function stateOf(def) {
    const fields = def.fields.map((f) => ({
      key: f.key, label: f.label, secret: f.secret, placeholder: f.placeholder,
      set: Boolean(valueOf(f.key)), source: sourceOf(f.key),
      value: f.secret ? '' : valueOf(f.key), // a secret's value never leaves this process
    }));
    const required = def.fields.filter((f) => !/TENANT|REGION|USER|URI/.test(f.key));
    const configured = required.every((f) => valueOf(f.key));
    let connected = null;
    let detail = '';
    let parts;
    try {
      switch (def.id) {
        case 'google': parts = configured ? await googleParts() : []; connected = parts.length > 0 && parts.every((p) => p.connected); detail = parts.some((p) => p.connected) && !connected ? 'Partly connected' : ''; break;
        case 'spotify': connected = configured && services.spotify.isConnected(); break;
        case 'outlook': connected = configured && services.outlook.isConnected(); break;
        case 'dropbox': connected = configured && services.dropbox.isConnected(); break;
        case 'telegram': connected = configured && services.telegram.isPaired(); detail = configured && !connected ? 'Token saved, phone not paired' : ''; break;
        default: connected = configured ? null : false; // key-only services: "Saved" until tested
      }
    } catch (err) { detail = err.message; }
    return { id: def.id, name: def.name, sub: def.sub, group: def.group, icon: def.icon, action: def.action, can: def.can, note: def.note || '', steps: def.steps.map(describeStep), fields, configured, connected, detail, parts };
  }

  return {
    encrypted: () => secrets.encrypted(),
    async list() {
      return Promise.all(DEFINITIONS.map(stateOf));
    },

    /** values: { KEY: 'text' } sets, { KEY: null } removes, a key left out is unchanged. Only this service's keys count. */
    save(id, values) {
      const def = byId(id);
      for (const f of def.fields) {
        if (!values || !Object.prototype.hasOwnProperty.call(values, f.key)) continue;
        const v = values[f.key];
        if (v === null) { secrets.delete(f.key); delete env[f.key]; continue; }
        const text = String(v).trim();
        if (!text) continue; // an empty box means "leave it as it is"
        secrets.set(f.key, text);
        env[f.key] = text;
      }
    },

    async connect(id) {
      const def = byId(id);
      switch (def.id) {
        case 'google': {
          const done = [];
          await services.inbox.connect(); done.push('Gmail');
          await services.calendar.connect(); done.push('Calendar');
          await services.googleTasks.connect(); done.push('Tasks');
          return { message: `Connected ${done.join(', ')}.` };
        }
        case 'spotify': await services.spotify.connect(); return { message: 'Connected Spotify.' };
        case 'outlook': await services.outlook.signIn(); return { message: 'Connected Outlook.' };
        case 'dropbox': await services.dropbox.signIn(); return { message: 'Connected Dropbox.' };
        case 'telegram': {
          const { code, minutes } = services.telegram.createPairingCode();
          return { message: `Send this to your bot in Telegram within ${minutes} minutes: /start ${code}`, code };
        }
        default: throw new Error('This one needs no sign-in. Save the key, then press Test.');
      }
    },

    async disconnect(id) {
      const def = byId(id);
      switch (def.id) {
        case 'google':
          for (const f of ['token.json', 'calendar-token.json', 'tasks-token.json']) fs.rmSync(path.join(inboxStateDir, f), { force: true });
          break;
        case 'spotify': services.spotify.disconnect(); break;
        case 'outlook': services.outlook.disconnect(); break;
        case 'dropbox': services.dropbox.disconnect(); break;
        case 'telegram': await services.telegram.unpair(); break;
        default: break;
      }
      return { message: `Disconnected ${def.name}.` };
    },

    /** Removes the saved keys of one service (and signs it out). */
    async forget(id) {
      const def = byId(id);
      await this.disconnect(id);
      for (const f of def.fields) { secrets.delete(f.key); delete env[f.key]; }
      return { message: `Removed the saved ${def.name} details.` };
    },

    async test(id) {
      const def = byId(id);
      switch (def.id) {
        case 'clockify': { const u = await services.clockify.user(); return { message: `Clockify works${u?.name ? `: signed in as ${u.name}` : ''}.` }; }
        case 'monday': { const me = await services.monday.me(); return { message: `monday.com works${me?.name ? `: signed in as ${me.name}` : ''}.` }; }
        case 'neo4j': {
          const uri = valueOf('NEO4J_URI') || 'neo4j://127.0.0.1:7687';
          const m = /^[a-z][a-z0-9+]*:\/\/([^:/]+)(?::(\d+))?/i.exec(uri);
          if (!m) throw new Error('That address does not look right. Try neo4j://127.0.0.1:7687');
          const port = Number(m[2]) || 7687;
          if (!(await tcpCheck(m[1], port))) throw new Error(`Nothing is listening at ${m[1]}:${port}. Start your Neo4j database first.`);
          if (!valueOf('NEO4J_PASSWORD')) throw new Error('Neo4j is running, but no password is saved yet.');
          return { message: `Neo4j is running at ${m[1]}:${port}.` };
        }
        default: {
          const s = await stateOf(def);
          if (!s.configured) throw new Error('Save your details first.');
          return { message: s.connected ? `${def.name} is connected.` : `${def.name} details are saved. Press "${def.action}" to connect.` };
        }
      }
    },
  };
}

function checkPort(host, port, timeoutMs = 2500) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

module.exports = { createConnections, DEFINITIONS };
