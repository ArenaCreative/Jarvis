'use strict';

// Recipes: shortcuts the user approved once and Jarvis then runs by itself
// ("search YouTube for lo-fi", "gaming mode"). A recipe is data, never code: a few
// steps from a fixed list of actions, with {slot} placeholders filled in at run time.
// Hermes (or Jarvis's own model) may draft one, but it is only stored after the user
// approves a card that lists every step (recipe-tools.js). Anything outside the
// schema below is rejected: no commands, no scripts, no paths or hosts from slots.
//
// Stored in jarvis-desktop/.jarvis/recipes.json (gitignored).

const fs = require('node:fs');
const path = require('node:path');
const { OPENABLE_FILES } = require('./desktop');

const { statePath } = require('./paths');
const { addressSuffix } = require('./user-profile');
const RECIPES_PATH = statePath('recipes.json');
const MAX_RECIPES = 50;
const MAX_STEPS = 6;
const MAX_SLOTS = 5;
const MAX_SLOT_VALUE = 300;
const MAX_CLIPBOARD = 4000;
const SLOT_NAME = /^[a-z][a-z0-9_]{0,23}$/;
const PLACEHOLDER = /\{([a-z][a-z0-9_]{0,23})\}/g;
const CLIPBOARD_SLOT = 'clipboard'; // built in: the clipboard text, only where the text stays on this PC

// ---------- field kinds ----------

/** Text with {slot} placeholders. allowClipboard: {clipboard} may be used (text that stays local). */
const text = (max, { optional = false, allowClipboard = false } = {}) => ({ kind: 'text', max, optional, allowClipboard });
/** Fixed text: no placeholders. */
const fixed = (max) => ({ kind: 'fixed', max });
const oneOf = (values, fallback) => ({ kind: 'enum', values, fallback });
/** A number, or one whole "{slot}" filled with a number at run time. */
const number = (min, max, { optional = false } = {}) => ({ kind: 'number', min, max, optional });
const windowsPath = (kind) => ({ kind: 'path', pathKind: kind });

/**
 * The actions a recipe step can use. `tool`: runs that existing Jarvis tool (same checks,
 * egress rules and approval cards as when the model calls it). The others are local
 * desktop actions (desktop.js).
 */
const ACTIONS = {
  open_url: { fields: { url: { kind: 'url', max: 400 }, browser: oneOf(['default', 'firefox'], 'default') },
    describe: (s) => `Open in ${s.browser === 'firefox' ? 'Firefox' : 'the browser'}: ${s.url}` },
  // The site comes from a slot, so it is only opened when the user named it in the same request (see siteToOpen).
  open_site: { fields: { site: { kind: 'siteSlot' }, browser: oneOf(['default', 'firefox'], 'default') },
    describe: (s) => `Open the site you name (${s.site}) in ${s.browser === 'firefox' ? 'Firefox' : 'the browser'}, after you confirm the address` },
  launch_app: { tool: 'launch_app', fields: { name: fixed(80) }, describe: (s) => `Open the app "${s.name}"` },
  spotify_play: { tool: 'spotify_play', fields: { query: text(200), type: oneOf(['track', 'artist', 'album', 'playlist'], 'track') },
    describe: (s) => `Play on Spotify (${s.type}): ${s.query}` },
  spotify_control: {
    tool: 'spotify_control',
    fields: { action: oneOf(['pause', 'resume', 'next', 'previous', 'volume', 'shuffle_on', 'shuffle_off', 'repeat_track', 'repeat_all', 'repeat_off']),
      value: number(0, 100, { optional: true }) },
    describe: (s) => `Spotify: ${s.action.replace(/_/g, ' ')}${s.value !== undefined ? ` ${s.value}` : ''}`,
  },
  web_search: { tool: 'web_search', fields: { query: text(200) }, describe: (s) => `Search the web: ${s.query}` },
  get_weather: { tool: 'get_weather', fields: { location: text(100, { optional: true }) },
    describe: (s) => `Check the weather${s.location ? ` in ${s.location}` : ''}` },
  get_calendar: { tool: 'get_calendar', fields: { days: number(1, 14, { optional: true }) },
    describe: (s) => `Read your calendar (${s.days ?? 1} day${(s.days ?? 1) === 1 ? '' : 's'})` },
  add_calendar_event: {
    tool: 'add_calendar_event',
    fields: { title: text(120), start: text(40), duration_minutes: number(5, 1440, { optional: true }),
      location: text(200, { optional: true }), notes: text(500, { optional: true }) },
    describe: (s) => `Propose a calendar event "${s.title}" at ${s.start} (you approve it each time)`,
  },
  say: { fields: { text: text(500, { allowClipboard: true }) }, describe: (s) => `Say: "${s.text}"` },
  open_folder: { fields: { path: windowsPath('folder') }, describe: (s) => `Open the folder ${s.path}` },
  open_file: { fields: { path: windowsPath('file') }, describe: (s) => `Open the file ${s.path}` },
  timer: { fields: { minutes: number(1, 1440), label: text(100, { optional: true }) },
    describe: (s) => `Start a ${s.minutes}-minute timer${s.label ? ` "${s.label}"` : ''}` },
  clipboard_copy: { fields: { text: text(1000, { allowClipboard: true }) }, describe: (s) => `Copy to the clipboard: "${s.text}"` },
  media_key: { fields: { key: oneOf(['play_pause', 'next', 'previous', 'mute']) }, describe: (s) => `Press the media key: ${s.key.replace('_', '/')}` },
  system_volume: { fields: { percent: number(0, 100) }, describe: (s) => `Set the Windows volume to ${s.percent}%` },
  ask_model: { fields: { prompt: text(1000, { allowClipboard: true }) }, describe: (s) => `Ask the local model: "${s.prompt}"` },
};

// ---------- validation ----------

const placeholdersIn = (value) => [...String(value).matchAll(PLACEHOLDER)].map((m) => m[1]);
const hasBraces = (value) => /[{}]/.test(String(value));

/** Problems with one field value, as readable strings (empty = fine). */
function fieldProblems(where, spec, value, slotNames) {
  if (value === undefined || value === null || value === '') {
    if (spec.optional || (spec.kind === 'enum' && spec.fallback !== undefined)) return [];
    return [`${where} is required`];
  }
  const problems = [];
  const checkPlaceholders = (allowClipboard) => {
    for (const name of placeholdersIn(value)) {
      if (name === CLIPBOARD_SLOT ? !allowClipboard : !slotNames.has(name)) problems.push(`${where} uses an unknown slot {${name}}`);
    }
    if (hasBraces(String(value).replace(PLACEHOLDER, ''))) problems.push(`${where} has a stray { or }`);
  };
  switch (spec.kind) {
    case 'text':
      if (typeof value !== 'string' || value.length > spec.max) return [`${where} must be text up to ${spec.max} characters`];
      checkPlaceholders(spec.allowClipboard);
      break;
    case 'fixed':
      if (typeof value !== 'string' || !value.trim() || value.length > spec.max) return [`${where} must be text up to ${spec.max} characters`];
      if (hasBraces(value)) problems.push(`${where} cannot use slots`);
      break;
    case 'enum':
      if (!spec.values.includes(value)) problems.push(`${where} must be one of: ${spec.values.join(', ')}`);
      break;
    case 'number':
      if (typeof value === 'string') {
        if (!/^\{[a-z][a-z0-9_]{0,23}\}$/.test(value)) return [`${where} must be a number or a single {slot}`];
        checkPlaceholders(false);
      } else if (!Number.isFinite(value) || value < spec.min || value > spec.max) {
        problems.push(`${where} must be between ${spec.min} and ${spec.max}`);
      }
      break;
    case 'url':
      problems.push(...urlProblems(where, value, slotNames));
      break;
    case 'siteSlot':
      if (typeof value !== 'string' || !/^\{[a-z][a-z0-9_]{0,23}\}$/.test(value)) return [`${where} must be a single slot like {site}`];
      checkPlaceholders(false);
      break;
    case 'path':
      problems.push(...pathProblems(where, value, spec.pathKind));
      break;
    default:
      problems.push(`${where}: unknown field kind`);
  }
  return problems;
}

/** The site is fixed when the recipe is approved: slots may only fill the path or query. */
function urlProblems(where, value, slotNames) {
  if (typeof value !== 'string' || value.length > 400) return [`${where} must be a URL up to 400 characters`];
  if (!/^https?:\/\/[^/{}?#\s]+([/?#]|$)/i.test(value)) return [`${where} must be an http(s) address with a fixed site (no slot in the site name; to open a site the user names, use the open_site action)`];
  const problems = [];
  for (const name of placeholdersIn(value)) {
    if (!slotNames.has(name)) problems.push(`${where} uses an unknown slot {${name}}`); // {clipboard} never goes to a website
  }
  try {
    new URL(value.replace(PLACEHOLDER, 'x'));
  } catch {
    problems.push(`${where} is not a valid address`);
  }
  return problems;
}

function pathProblems(where, value, pathKind) {
  if (typeof value !== 'string' || value.length > 260) return [`${where} must be a full path up to 260 characters`];
  if (!/^[A-Za-z]:\\/.test(value) || hasBraces(value) || /(^|\\)\.\.(\\|$)/.test(value)) {
    return [`${where} must be a fixed full Windows path like C:\\Users\\Name\\Documents (no slots, no ..)`];
  }
  if (pathKind === 'file' && !OPENABLE_FILES.has(path.extname(value).toLowerCase())) {
    return [`${where} must be a document, picture or media file (${[...OPENABLE_FILES].join(' ')})`];
  }
  return [];
}

/**
 * Checks a recipe drafted by a model. Returns { recipe, problems }: a clean copy with
 * only known fields and defaults filled in, or the list of problems to fix.
 */
function validateRecipe(input) {
  const problems = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { recipe: null, problems: ['The recipe must be a JSON object.'] };
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > 60 || hasBraces(name)) problems.push('name must be 1-60 characters');
  const when = typeof input.when === 'string' ? input.when.trim() : '';
  if (!when || when.length > 200) problems.push('when must say in up to 200 characters when to use the recipe');

  const slots = [];
  const rawSlots = input.slots === undefined ? [] : input.slots;
  if (!Array.isArray(rawSlots) || rawSlots.length > MAX_SLOTS) problems.push(`slots must be a list of at most ${MAX_SLOTS}`);
  else {
    for (const [i, slot] of rawSlots.entries()) {
      const slotName = String(slot?.name || '');
      if (!SLOT_NAME.test(slotName) || slotName === CLIPBOARD_SLOT) problems.push(`slots[${i}].name must be lower_case letters/digits (not "clipboard")`);
      else if (slots.some((s) => s.name === slotName)) problems.push(`slot "${slotName}" is listed twice`);
      else slots.push({ name: slotName, description: String(slot?.description || '').trim().slice(0, 100) });
    }
  }
  const slotNames = new Set(slots.map((s) => s.name));

  const steps = [];
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > MAX_STEPS) {
    problems.push(`steps must be a list of 1-${MAX_STEPS} steps`);
  } else {
    for (const [i, step] of input.steps.entries()) {
      const action = ACTIONS[step?.action];
      if (!action) {
        problems.push(`steps[${i}].action "${step?.action}" is not allowed (use one of: ${Object.keys(ACTIONS).join(', ')})`);
        continue;
      }
      const clean = { action: step.action };
      for (const [field, spec] of Object.entries(action.fields)) {
        problems.push(...fieldProblems(`steps[${i}].${field}`, spec, step[field], slotNames));
        const value = step[field] ?? (spec.kind === 'enum' ? spec.fallback : undefined);
        if (value !== undefined && value !== '') clean[field] = typeof value === 'string' ? value.trim() : value;
      }
      const unknown = Object.keys(step).filter((k) => k !== 'action' && !(k in action.fields));
      if (unknown.length) problems.push(`steps[${i}] has unknown fields: ${unknown.join(', ')}`);
      steps.push(clean);
    }
  }
  const used = new Set(steps.flatMap((s) => Object.values(s).flatMap((v) => (typeof v === 'string' ? placeholdersIn(v) : []))));
  for (const slot of slots) if (!used.has(slot.name)) problems.push(`slot "${slot.name}" is never used`);

  return problems.length ? { recipe: null, problems } : { recipe: { name, when, slots, steps }, problems: [] };
}

/** Card lines: every step exactly as it will run. */
function describeRecipe(recipe) {
  const lines = [`When: ${recipe.when}`];
  if (recipe.slots.length) lines.push(`Fill-ins: ${recipe.slots.map((s) => `{${s.name}}${s.description ? ` = ${s.description}` : ''}`).join('; ')}`);
  recipe.steps.forEach((step, i) => lines.push(`${i + 1}. ${ACTIONS[step.action].describe(step)}`));
  return lines;
}

// ---------- store ----------

function createRecipeStore(file = RECIPES_PATH) {
  function list() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      if (err.code !== 'ENOENT') console.warn(`recipes: could not read ${file}: ${err.message}`);
      return [];
    }
    // Re-validated on every read, so a hand-edited or corrupted file cannot add unchecked steps.
    return (Array.isArray(data?.recipes) ? data.recipes : []).map((r) => validateRecipe(r).recipe).filter(Boolean);
  }

  function write(recipes) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, recipes }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  const key = (name) => String(name || '').trim().toLowerCase();
  const get = (name) => list().find((r) => key(r.name) === key(name)) || null;

  /** Adds or replaces (same name). Returns the recipe it replaced, if any. */
  function save(recipe) {
    const all = list();
    const previous = all.find((r) => key(r.name) === key(recipe.name)) || null;
    if (!previous && all.length >= MAX_RECIPES) throw new Error(`You already have ${MAX_RECIPES} recipes. Delete one first.`);
    write([...all.filter((r) => r !== previous), recipe]);
    return previous;
  }

  function remove(name) {
    const all = list();
    const found = all.find((r) => key(r.name) === key(name)) || null;
    if (found) write(all.filter((r) => r !== found));
    return found;
  }

  return { list, get, save, remove };
}

/** System-prompt lines listing the approved recipes. */
function promptSection(recipes) {
  if (!recipes.length) return '';
  return ['Recipes the user approved (run them with run_recipe; they run right away, no confirmation needed).',
    'RULE: recipes come first. When a request matches a recipe below, run that recipe instead of a similar tool '
      + '(for example, a request that names Google or YouTube uses that recipe, not web_search).',
    ...recipes.map((r) => `- "${r.name}"${r.slots.length ? ` (fill-ins: ${r.slots.map((s) => s.name).join(', ')})` : ''}: ${r.when}`)].join('\n');
}

// ---------- running ----------

const cleanValue = (value) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, MAX_SLOT_VALUE);

function fill(template, values, encode = (v) => v) {
  return String(template).replace(PLACEHOLDER, (_m, name) => encode(values[name] ?? ''));
}

/**
 * Runs a recipe step by step; stops at the first failing step.
 * env = {
 *   callTool(name, args) → Promise<{ result: string }>   (tools.js runTool: same checks as the model's calls)
 *   desktop: { openUrl, openPath, copyText, readClipboard, startTimer, mediaKey, setVolume }   (desktop.js)
 *   askModel(prompt) → Promise<string>
 *   privateDataRead() → boolean   (egress: no websites opened after private data in this request)
 * }
 * @returns {Promise<string>} what happened, for the model to report
 */
async function runRecipe(recipe, rawValues, env) {
  const values = {};
  const missing = [];
  for (const slot of recipe.slots) {
    const value = cleanValue(rawValues?.[slot.name]);
    if (!value) missing.push(slot.description ? `${slot.name} (${slot.description})` : slot.name);
    values[slot.name] = value;
  }
  if (missing.length) return `The recipe "${recipe.name}" needs: ${missing.join(', ')}. Ask the user, then run it again.`;
  const usesClipboard = recipe.steps.some((s) => Object.values(s).some((v) => typeof v === 'string' && placeholdersIn(v).includes(CLIPBOARD_SLOT)));
  if (usesClipboard) values[CLIPBOARD_SLOT] = String(env.desktop.readClipboard() || '').slice(0, MAX_CLIPBOARD);

  const out = [];
  for (const [i, step] of recipe.steps.entries()) {
    try {
      out.push(`${i + 1}. ${await runStep(step, values, env)}`);
    } catch (err) {
      out.push(`${i + 1}. Failed: ${err.message}`, 'Stopped here; later steps did not run.');
      break;
    }
  }
  return [`Ran the recipe "${recipe.name}":`, ...out].join('\n');
}

const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
const NOT_A_NAME = new Set(['www', 'com', 'org', 'net', 'co', 'io', 'gov', 'edu']);

/**
 * The site for open_site: a plain domain ("amazon.com", "https://www.reddit.com/"), with no
 * path or query, and only one the user named in this request, so text inside a tool result
 * cannot send Jarvis to a site of its choosing.
 */
function siteToOpen(value, userText) {
  const host = String(value).trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (!HOST.test(host)) throw new Error(`"${value}" is not a site address like amazon.com (no paths or searches)`);
  // Punycode names can imitate real sites with look-alike letters (xn--pple-43d.com for "аpple.com").
  if (host.split('.').some((label) => label.startsWith('xn--'))) throw new Error(`Blocked: ${host} uses look-alike letters`);
  const said = String(userText).toLowerCase().replace(/[\s-]+/g, '');
  const names = host.split('.').filter((label) => label.length >= 3 && !NOT_A_NAME.has(label));
  if (!names.some((name) => said.includes(name.replace(/-/g, '')))) {
    throw new Error(`Blocked: open_site only opens a site the user named in this request (${host} was not mentioned)`);
  }
  return host;
}

/**
 * Opening a site the user named (recipe step open_site and the open_website tool): every
 * check in siteToOpen, nothing after private data, and a card with the exact address;
 * the site opens only on the user's yes.
 * env = { privateDataRead(), userText(), propose(card), desktop: { openUrl } }
 */
function proposeOpenSite(site, browser, env) {
  if (env.privateDataRead()) throw new Error('Blocked: no websites are opened after private data was read in this request.');
  const host = siteToOpen(site, env.userText());
  const url = `https://${host}/`;
  const where = browser === 'firefox' ? 'Firefox' : 'your browser';
  env.propose({
    heading: 'Open this website?',
    title: url,
    details: [`In ${where}. Check the address is the site you meant.`],
    confirmLabel: 'Open',
    execute: async () => {
      await env.desktop.openUrl(url, browser);
      return { doneTitle: `✓ Opened ${host}`, spoken: openedLine(host), memory: `(Opened ${url} for the user.)` };
    },
  });
  // Two random examples each time, so the model's wording varies instead of copying one fixed line.
  return `A card asks the user to confirm ${url}. It is NOT open yet. Reply in at most six words asking them to confirm ${host}, `
    + `in your own words, different from your earlier replies (styles like "${confirmLine(host)}" or "${confirmLine(host)}"). `
    + 'Do not explain the card.';
}

/** A random line from `lines`, never the same one twice in a row, so spoken replies do not sound canned. */
function createLinePicker(lines) {
  let last = -1;
  return (value, random = Math.random) => {
    let i = Math.floor(random() * lines.length);
    if (i === last) i = (i + 1) % lines.length;
    last = i;
    return lines[i](value);
  };
}

// While a site card is up. Used as is on the direct "open <site>" path (agent.js, no model call)
// and as style examples for the model.
const confirmLine = createLinePicker([
  (h) => `${h}${addressSuffix()}?`, (h) => `Shall I open ${h}?`, (h) => `Open ${h}?`, (h) => `${h}. Confirm?`,
  (h) => `Ready for ${h}${addressSuffix()}?`, (h) => `Just say yes for ${h}.`, (h) => `${h}, on your word.`,
]);

// Spoken once the user approved and the site is opening.
const openedLine = createLinePicker([
  (h) => `Opening ${h}.`, (h) => `${h}, coming up.`, (h) => `Right away${addressSuffix()}.`, (h) => `On screen now.`,
  (h) => `Here's ${h}.`, (h) => `Done. ${h} is up.`, (h) => `Pulling up ${h}.`, (h) => `There you go${addressSuffix()}.`,
]);

function numberField(value, spec, values) {
  const n = typeof value === 'string' ? Number(fill(value, values)) : value;
  if (!Number.isFinite(n) || n < spec.min || n > spec.max) throw new Error(`needs a number from ${spec.min} to ${spec.max}`);
  return n;
}

async function runStep(step, values, env) {
  const action = ACTIONS[step.action];
  const args = {};
  for (const [field, spec] of Object.entries(action.fields)) {
    const value = step[field];
    if (value === undefined) continue;
    if (spec.kind === 'number') args[field] = numberField(value, spec, values);
    else if (spec.kind === 'text') args[field] = fill(value, values);
    else if (spec.kind !== 'url') args[field] = value;
  }

  if (action.tool) {
    const { result } = await env.callTool(action.tool, args);
    if (/^(Blocked|Tool error)/.test(result)) throw new Error(result);
    return result;
  }
  const { desktop } = env;
  switch (step.action) {
    case 'open_url': {
      if (env.privateDataRead()) throw new Error('Blocked: no websites are opened after private data was read in this request.');
      const url = fill(step.url, values, encodeURIComponent);
      const site = new URL(step.url.replace(PLACEHOLDER, 'x')).host;
      if (new URL(url).host !== site) throw new Error('the address changed site'); // belt and braces
      await desktop.openUrl(url, args.browser);
      return `Opened ${url}`;
    }
    case 'open_site':
      return proposeOpenSite(fill(step.site, values), args.browser, env);
    case 'say': return `Say to the user: ${args.text}`;
    case 'open_folder': await desktop.openPath(args.path, 'folder'); return `Opened the folder ${args.path}`;
    case 'open_file': await desktop.openPath(args.path, 'file'); return `Opened ${args.path}`;
    case 'timer': desktop.startTimer(args.minutes, args.label || ''); return `Timer set for ${args.minutes} minute(s)${args.label ? `: ${args.label}` : ''}`;
    case 'clipboard_copy': desktop.copyText(args.text); return 'Copied to the clipboard.';
    case 'media_key': desktop.mediaKey(args.key); return `Pressed ${args.key.replace('_', '/')}`;
    case 'system_volume': desktop.setVolume(args.percent); return `Windows volume set to ${args.percent}%`;
    case 'ask_model': return `Local model answer: ${await env.askModel(args.prompt)}`;
    default: throw new Error(`unknown action ${step.action}`);
  }
}

module.exports = {
  ACTIONS, validateRecipe, describeRecipe, createRecipeStore, promptSection, runRecipe, proposeOpenSite, confirmLine, openedLine, RECIPES_PATH, MAX_STEPS,
};
