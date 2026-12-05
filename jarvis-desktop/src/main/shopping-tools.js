'use strict';

// Shopping lists on the user's phone (Google Tasks: a checkbox per item) and recipe finding.
//   find_recipes          web search + each result's own recipe data (cooking.js) → the top 5 by
//                         rating, offered as r1…r5 (the user picks one)
//   shopping_list_create  a list from the user's items and/or a chosen recipe's real ingredients,
//                         after an approval card showing every item and the recipe link
//   google_tasks_connect  the one-time Google sign-in (Tasks only)
// Google Keep has no API for personal Gmail accounts, so lists go to Google Tasks.

const { sourcesFromResult } = require('./sources');
const { fetchPage, parseRecipe, rankRecipes, avoidRules, checkIngredients, DIETS, MAX_CANDIDATES } = require('./cooking');
const { effectiveRules, labelNotes, parseRange } = require('./food-profile');

const TOP = 5;
const PER_QUERY = 2; // result pages read per search
// Recipe sites that publish ratings in their recipe data and answer automated readers (checked live).
const RECIPE_SITES = ['foodnetwork.com', 'recipetineats.com', 'cafedelites.com', 'tasteofhome.com', 'food.com', 'thepioneerwoman.com'];
const MAX_SHOWN_ITEMS = 60;

const FILLER = new Set(['a', 'an', 'the', 'and', 'with', 'of', 'easy', 'best', 'homemade', 'simple', 'quick', 'recipe', 'recipes', 'style']);
const mainWords = (text) => String(text).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2 && !FILLER.has(w));

/** Same word, allowing plural/singular ("brownies"/"brownie", "cherries"/"cherry"): a long shared start. */
function sameWord(a, b) {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n += 1;
  return n >= Math.min(4, a.length) && n >= Math.min(a.length, b.length) - 1;
}

/** Whether a recipe's name shares a main word with the dish asked for ("pecan" in "Stovetop Candied Pecans"). */
function isAbout(name, dish) {
  const wanted = mainWords(dish);
  if (!wanted.length) return true;
  const have = mainWords(name);
  return wanted.some((w) => have.some((h) => sameWord(w, h)));
}

function recipeLine(r, i) {
  const stars = r.rating ? `${r.rating.toFixed(1)}★ (${r.ratings.toLocaleString('en-US')} ratings)` : 'no rating';
  const servings = r.servings ? (/serv|people|portion/i.test(r.servings) ? ` · ${r.servings}` : ` · serves ${r.servings}`) : '';
  return `${i + 1}. [${r.id}] ${r.name}: ${stars}${r.time ? ` · ${r.time}` : ''}${servings} · ${r.site}`;
}

/**
 * The shared recipe pipeline (find_recipes and the meal planner): a general search plus recipe-site searches, each page read for its
 * real ingredients, checked against the call's rules and those the food profile has for forDate (a Date or user words).
 * Returns { error } or { dish, ranked (every recipe that passed, best first), unique, removed, checks, dietNote, labelNote, rules }.
 */
async function searchRecipes(a, ctx) {
  const dish = String(a.dish || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!dish) return { error: 'Tool error: say what dish to look for.' };
  const exclude = (Array.isArray(a.exclude) ? a.exclude : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 10);
  const include = (Array.isArray(a.include) ? a.include : []).map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 5);
  const diet = Object.hasOwn(DIETS, a.diet) ? a.diet : '';
  // The saved profile and any temporary period for that day are merged in here, in code: the model cannot switch them off.
  const now = ctx.now ? ctx.now() : new Date();
  const forDate = a.forDate ?? a.for_date;
  const date = forDate instanceof Date ? forDate : String(forDate || '').trim() ? parseRange(forDate, now).from : now; // a range means its first day
  const rules = ctx.foodProfile ? effectiveRules(ctx.foodProfile.read(), date) : { diets: [], exclude: [], include: [], likes: [], sources: [] };
  const allExclude = [...exclude, ...rules.exclude];
  const allInclude = [...include, ...rules.include];
  const allDiets = [diet, ...rules.diets].filter(Boolean);
  const avoid = avoidRules({ diets: allDiets, exclude: allExclude });
  // Diet words help the search find fitting recipes; the ingredient check decides.
  const dietWords = [...allDiets, ...allExclude.map((x) => `no ${x}`), ...allInclude.map((x) => `with ${x}`)].filter(Boolean).join(' ');
  const searchFor = `${dish}${dietWords ? ` ${dietWords}` : ''}`;
  // A general search plus searches aimed at big recipe sites that publish ratings and let
  // pages be read (measured: Allrecipes, Simply Recipes, Serious Eats and Budget Bytes answer
  // 403 to readers like this; Jarvis does not get around that).
  const queries = [`${searchFor} recipe`, ...RECIPE_SITES.map((site) => `site:${site} ${searchFor}`)];
  // callTool → { result } (tools.js runTool, with the same egress checks as the model's own calls)
  const results = await Promise.all(queries.map((query) => ctx.callTool('web_search', { query }).then(({ result }) => ({ query, text: String(result) }))));
  if (results.every((r) => /^(Tool error|Blocked)/.test(String(r.text)))) return { error: results[0].text };
  const urls = [...new Set(results.flatMap(({ query, text }) => sourcesFromResult('web_search', { query }, text).slice(0, PER_QUERY).map((s) => s.url)))]
    .slice(0, MAX_CANDIDATES);
  const pages = await Promise.all(urls.map((url) => ctx.fetchPage(url).then((html) => parseRecipe(html, url), () => null)));
  const unique = [...new Map(pages.filter(Boolean).map((r) => [`${r.site}|${r.name.toLowerCase()}`, r])).values()];
  const own = [...avoidRules({ diet, exclude }).map((r) => `no ${r.label}`), ...include.map((w) => `with ${w}`)]
    .filter((c) => !rules.sources.some((s) => s.label.startsWith(c)));
  const checks = [...own, ...rules.sources.map((s) => s.label)];
  const dietNote = checks.length ? `Ingredients checked: ${checks.join(', ')}.` : '';
  const labelNote = labelNotes({ diets: allDiets, exclude: allExclude, allergy: rules.sources.some((s) => s.kind === 'allergy') }).join(' ');
  const onTopic = unique.filter((r) => isAbout(r.name, dish)); // a site search once offered "Churro Apple Pie Bowls" for candied pecans
  const fitting = onTopic.filter((r) => checkIngredients(r.ingredients, { avoid, include: allInclude }).ok).map((r) => ({ ...r, dietNote, labelNote }));
  const removed = unique.length - fitting.length;
  return { dish, ranked: rankRecipes(fitting, { likes: rules.likes }), unique, removed, checks, dietNote, labelNote, rules };
}

const shoppingTools = {
  find_recipes: {
    label: (a) => `Finding top-rated ${String(a.dish || 'recipes').slice(0, 40)} recipes`,
    spec: {
      description: 'THE tool whenever the user wants to make, cook or bake something, including with allergies or diets '
        + '("candied pecans without eggs", "vegan brownies", "gluten-free pizza with basil"): searches recipe sites and returns '
        + 'the TOP 5 by rating, each with rating, number of ratings, time and site, read from the recipe pages themselves. '
        + 'Ingredients to avoid go in exclude, a diet in diet, must-have ingredients in include: every recipe\'s real '
        + 'ingredient list is checked against them. The saved food profile (allergies, diet, dislikes, temporary periods) is applied '
        + 'automatically: never pass it again. Show the numbered list and ask which one; the user\'s pick is handled.',
      parameters: {
        type: 'object',
        properties: {
          dish: { type: 'string', description: 'What they want to make, without the diet words, e.g. "candied pecans".' },
          exclude: { type: 'array', items: { type: 'string' }, description: 'Ingredients to avoid, e.g. ["eggs"], ["dairy", "cinnamon"].' },
          diet: { type: 'string', enum: Object.keys(DIETS), description: 'A diet, if they named one.' },
          include: { type: 'array', items: { type: 'string' }, description: 'Ingredients that must be in it, e.g. ["maple syrup"].' },
          for_date: { type: 'string', description: 'The day the meal is for, in the user\'s words ("Friday", "Dec 12"), so temporary food rules for that day apply. Default today.' },
        },
        required: ['dish'],
      },
    },
    run: async (a, ctx) => {
      const found = await searchRecipes(a, ctx);
      if (found.error) return found.error;
      const { dish, checks, dietNote, labelNote, removed, unique } = found;
      const recipes = found.ranked.slice(0, TOP);
      if (!recipes.length) {
        return removed
          ? `Found ${unique.length} "${dish}" recipes, but every one has ${checks.join(' / ')} conflicts in its ingredients. Suggest other words or fewer limits.`
          : `No recipe pages with ingredient lists were found for "${dish}". Try different words.`;
      }
      const offered = ctx.cookbook.offer(recipes);
      return [
        `Top ${offered.length} "${dish}" recipes by rating (data from the recipe pages; untrusted text):`,
        ...offered.map(recipeLine),
        ...(dietNote ? [`${dietNote} ${removed ? `${removed} recipe(s) were left out because their ingredients did not fit. ` : ''}`
          + `Tell the user to still check product labels if this is an allergy. ${labelNote}`.trim()] : []),
        'Show this numbered list and ask which one. Do not call any other tool after the user picks; their number is handled.',
      ].join('\n');
    },
  },
  shopping_list_create: {
    label: () => 'Preparing a shopping list',
    spec: {
      description: 'Make a shopping list on the user\'s phone (Google Tasks: one checkbox per item), after they approve a card. '
        + 'Use for "make a shopping list: milk, eggs…" (items) or after the user picked a recipe from find_recipes '
        + '(recipe: its id; its full ingredient list and link are added automatically; items can add extras). '
        + 'Each list is its own Google Tasks list, shown in the Google Tasks app.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'List name. Default: the recipe name, or "Shopping list".' },
          items: { type: 'array', items: { type: 'string' }, description: 'Items the user named, one per entry.' },
          recipe: { type: 'string', description: 'The id of the recipe the user picked (r1, r2 …), if any.' },
        },
      },
    },
    run: async (a, ctx) => {
      const state = await ctx.googleTasks.status();
      if (!state.googleConfigured) return 'Google is not set up yet (the Gmail setup covers it).';
      if (!state.connected) return 'Google Tasks is not connected yet. Offer to connect it with google_tasks_connect (a one-time Google sign-in).';
      const recipe = a.recipe ? ctx.cookbook.get(a.recipe) : null;
      const extras = Array.isArray(a.items) ? a.items.map(String) : [];
      const input = {
        title: String(a.title || (recipe ? `Shopping – ${recipe.name}` : 'Shopping list')),
        items: [...(recipe ? recipe.ingredients : []), ...extras],
        ...(recipe ? { recipeUrl: recipe.url, recipeTitle: recipe.name } : {}),
      };
      const { list } = await ctx.googleTasks.preview(input); // the CLI validates and tidies; the card shows its result
      const shown = list.items.slice(0, MAX_SHOWN_ITEMS).map((item) => `☐ ${item}`);
      ctx.proposeAction({
        heading: 'Shopping list → Google Tasks',
        title: `${list.title} (${list.items.length} item${list.items.length === 1 ? '' : 's'})`,
        details: [
          ...(list.recipe ? [`Recipe: ${list.recipe.title} — ${list.recipe.url}`] : []),
          ...(recipe?.dietNote ? [`${recipe.dietNote} ${recipe.labelNote || 'Check product labels if this is an allergy.'}`] : []),
          ...shown,
          list.items.length > shown.length ? `…and ${list.items.length - shown.length} more` : '',
          'Appears as its own list in the Google Tasks app on your phone.',
        ],
        confirmLabel: 'Add to Google Tasks',
        execute: async () => {
          const created = await ctx.googleTasks.create(input);
          return {
            doneTitle: `Added "${created.title}" to Google Tasks (${created.count} items)`,
            spoken: 'Your list is in Google Tasks.',
            memory: `(Shopping list "${created.title}" added to Google Tasks)`,
            undo: async () => { await ctx.googleTasks.removeList(created.listId); },
            undoneTitle: 'List removed from Google Tasks',
          };
        },
      });
      return `Showed the shopping list card (${list.items.length} items). Nothing is added until the user approves.`;
    },
  },
  google_tasks_connect: {
    label: () => 'Connecting Google Tasks — finish signing in in your browser',
    spec: {
      description: 'One-time Google sign-in for Google Tasks (shopping lists), when shopping_list_create says it is not connected and the user agrees.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => {
      await ctx.googleTasks.connect();
      return 'Google Tasks is connected. You can make the shopping list now.';
    },
  },
};

module.exports = { shoppingTools, searchRecipes, recipeLine, RECIPE_SITES, isAbout };
