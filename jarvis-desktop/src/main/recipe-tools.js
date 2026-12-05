'use strict';

// Tools for recipes (see recipes.js): run an approved recipe, and propose adding,
// changing or deleting one. Adding or changing always goes through an approval card
// that lists every step; running an approved recipe needs no card (its own steps still
// follow the normal rules, e.g. a calendar event asks every time).

const { ACTIONS, validateRecipe, describeRecipe, runRecipe, proposeOpenSite, MAX_STEPS } = require('./recipes');

/** How to write a recipe, for Hermes or the model (kept next to the schema it describes). */
const RECIPE_GUIDE = [
  'A Jarvis recipe is JSON data, never code:',
  '{ "name": "YouTube search", "when": "the user wants to search YouTube for something",',
  '  "slots": [{ "name": "query", "description": "what to search for" }],',
  '  "steps": [{ "action": "open_url", "url": "https://www.youtube.com/results?search_query={query}", "browser": "firefox" }] }',
  `Rules: 1-${MAX_STEPS} steps; at most 5 slots (lower_case names) written as {slot} inside text; every slot must be used.`,
  'Allowed actions and their fields:',
  '- open_url: url (http/https, the site must be fixed; slots only after the site), browser ("default" or "firefox")',
  '- open_site: site (a single slot such as {site}, filled with the site the user names, e.g. "amazon.com"), browser. Use it for',
  '  "open my browser and go to <any site>"; Jarvis only opens a site the user named in that same request, and shows',
  '  the exact address for the user to confirm first. If the user did not say which site, ask them; never guess.',
  '- launch_app: name (an installed app, fixed text)',
  '- spotify_play: query, type (track|artist|album|playlist)',
  '- spotify_control: action (pause|resume|next|previous|volume|shuffle_on|shuffle_off|repeat_track|repeat_all|repeat_off), value (0-100 for volume)',
  '- web_search: query',
  '- get_weather: location (optional; empty = home)',
  '- get_calendar: days (1-14)',
  '- add_calendar_event: title, start (YYYY-MM-DDTHH:MM or a slot), duration_minutes, location, notes (the user approves it every time)',
  '- say: text (what Jarvis says)',
  '- open_folder: path (a fixed full Windows path)',
  '- open_file: path (a fixed full path to a document, picture or media file)',
  '- timer: minutes (1-1440 or a slot), label',
  '- clipboard_copy: text',
  '- media_key: key (play_pause|next|previous|mute)',
  '- system_volume: percent (0-100 or a slot)',
  '- ask_model: prompt (sent to the local model; the answer is shown)',
  'The special slot {clipboard} (the clipboard text) may be used only in say, clipboard_copy and ask_model.',
].join('\n');

/** The recipe JSON in a model's answer: the last ```json block, else the outermost {...}. */
function extractRecipeJson(text) {
  const blocks = [...String(text).matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map((m) => m[1]);
  const candidates = [...blocks.reverse()];
  const first = String(text).indexOf('{');
  const last = String(text).lastIndexOf('}');
  if (first >= 0 && last > first) candidates.push(String(text).slice(first, last + 1));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch { /* try the next candidate */ }
  }
  return null;
}

/**
 * Shows the "Add this recipe?" card. Throws with the list of problems when the draft
 * does not fit the schema, so the model (or Hermes) can fix it.
 */
function proposeRecipe(draft, { propose, store }) {
  const { recipe, problems } = validateRecipe(draft);
  if (!recipe) throw new Error(`The recipe is not valid:\n- ${problems.join('\n- ')}`);
  const existing = store.get(recipe.name);
  propose({
    heading: existing ? 'Update this recipe?' : 'Add this recipe?',
    title: recipe.name,
    details: describeRecipe(recipe),
    confirmLabel: existing ? 'Update' : 'Add',
    execute: async () => {
      const previous = store.save(recipe);
      return {
        doneTitle: `✓ Recipe saved: ${recipe.name}`,
        spoken: `Done. I can now run ${recipe.name} whenever you ask.`,
        memory: `(The user approved the recipe "${recipe.name}". Run it with run_recipe.)`,
        undo: async () => {
          store.remove(recipe.name);
          if (previous) store.save(previous);
        },
        undoneTitle: previous ? `Restored the old ${recipe.name}` : `Removed: ${recipe.name}`,
      };
    },
  });
  return recipe;
}

const recipeTools = {
  // Built in (no recipe needed): the same guarded path as the recipe step open_site.
  open_website: {
    label: (a) => `Preparing to open ${a.site || 'a website'}`,
    spec: {
      description: 'Open a website the user names in their browser ("open amazon.com", "go to reddit", "pull up youtube"). '
        + 'Pass the site address, e.g. "amazon.com" (add .com if the user gave only a name). Only the site\'s front page opens, '
        + 'and only after the user confirms the exact address on a card. If they did not say which site, ask; never guess. '
        + 'Use this instead of launch_app for anything on the web.',
      parameters: {
        type: 'object',
        properties: {
          site: { type: 'string', description: 'The site address, e.g. "amazon.com".' },
          browser: { type: 'string', enum: ['default', 'firefox'], description: 'Default: the user\'s default browser.' },
        },
        required: ['site'],
      },
    },
    run: async (a, ctx) => proposeOpenSite(String(a.site || ''), a.browser === 'firefox' ? 'firefox' : 'default', {
      privateDataRead: () => Boolean(ctx.run?.privateDataRead),
      userText: () => ctx.run?.userText || '',
      propose: ctx.proposeAction,
      desktop: ctx.desktop,
    }),
  },
  run_recipe: {
    label: (a) => `Running ${a.name || 'a recipe'}`,
    spec: {
      description: 'Run one of the user\'s approved recipes (listed in the system prompt) right away. '
        + 'Give its name and a value for each of its fill-ins (slots).',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'The recipe\'s name.' },
          slots: { type: 'object', description: 'Fill-in values, e.g. {"query": "lo-fi beats"}.', additionalProperties: { type: 'string' } },
        },
        required: ['name'],
      },
    },
    run: async (a, ctx) => {
      const recipe = ctx.recipes.get(a.name);
      if (!recipe) {
        const names = ctx.recipes.list().map((r) => r.name);
        return `There is no recipe named "${a.name}". ${names.length ? `Recipes: ${names.join(', ')}.` : 'The user has no recipes yet.'}`;
      }
      return runRecipe(recipe, a.slots && typeof a.slots === 'object' ? a.slots : {}, {
        callTool: ctx.callTool,
        desktop: ctx.desktop,
        askModel: ctx.askModel,
        privateDataRead: () => Boolean(ctx.run?.privateDataRead),
        userText: () => ctx.run?.userText || '',
        propose: ctx.proposeAction, // open_site asks before opening (one card per request)
      });
    },
  },
  create_recipe: {
    label: (a) => `Preparing the recipe ${a.recipe?.name || ''}`.trim(),
    spec: {
      description: `Propose a new recipe (a reusable shortcut run later with run_recipe); the user approves it first. Use for "learn how to…", "make a shortcut/routine for…". To have Hermes design it, use hermes_task with make_recipe.
Recipe JSON, never code: { name, when, slots: [{ name, description }], steps: [{ action, ... }] }; 1-6 steps, at most 5 lower_case slots, each used as {slot} in text.
Actions (fields): open_url(url, browser default|firefox; fixed site, slots only after it), open_site(site "{site}", browser; the user must name the site in that request, never guess), launch_app(name), spotify_play(query, type track|artist|album|playlist), spotify_control(action pause|resume|next|previous|volume|shuffle_on|shuffle_off|repeat_track|repeat_all|repeat_off, value 0-100), web_search(query), get_weather(location?), get_calendar(days 1-14), add_calendar_event(title, start, duration_minutes, location, notes), say(text), open_folder(path), open_file(path), timer(minutes, label), clipboard_copy(text), media_key(key play_pause|next|previous|mute), system_volume(percent), ask_model(prompt). {clipboard} only in say, clipboard_copy, ask_model.`,
      parameters: {
        type: 'object',
        properties: { recipe: { type: 'object', description: 'The recipe JSON as described.' } },
        required: ['recipe'],
      },
    },
    run: async (a, ctx) => {
      const recipe = proposeRecipe(a.recipe, { propose: ctx.proposeAction, store: ctx.recipes });
      return `Proposed the recipe "${recipe.name}". It is NOT saved yet: the user must approve the card (Add or "yes"). `
        + 'Tell them in one sentence what it will do.';
    },
  },
  delete_recipe: {
    label: (a) => `Preparing to delete the recipe ${a.name || ''}`.trim(),
    spec: {
      description: 'Propose deleting one of the user\'s recipes. The user approves first.',
      parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
    },
    run: async (a, ctx) => {
      const recipe = ctx.recipes.get(a.name);
      if (!recipe) return `There is no recipe named "${a.name}".`;
      ctx.proposeAction({
        heading: 'Delete this recipe?',
        title: recipe.name,
        details: describeRecipe(recipe),
        confirmLabel: 'Delete',
        execute: async () => {
          ctx.recipes.remove(recipe.name);
          return {
            doneTitle: `✓ Deleted: ${recipe.name}`,
            spoken: `Deleted ${recipe.name}.`,
            memory: `(The user deleted the recipe "${recipe.name}".)`,
            undo: async () => { ctx.recipes.save(recipe); },
            undoneTitle: `Restored: ${recipe.name}`,
          };
        },
      });
      return `Proposed deleting "${recipe.name}". It is NOT deleted yet: the user must approve.`;
    },
  },
};

module.exports = { recipeTools, proposeRecipe, extractRecipeJson, RECIPE_GUIDE, ACTION_NAMES: Object.keys(ACTIONS) };
