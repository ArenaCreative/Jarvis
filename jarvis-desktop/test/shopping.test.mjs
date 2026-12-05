import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { fetchPage, parseRecipe, rankRecipes, readableDuration, isPrivateAddress, createCookbook } = require('../src/main/cooking.js');
const { shoppingTools, RECIPE_SITES } = require('../src/main/shopping-tools.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { WEB_TOOLS, PRIVATE_TOOLS } = require('../src/main/egress.js');

const page = (recipe) => `<html><head><script type="application/ld+json">${JSON.stringify(recipe)}</script></head><body>x</body></html>`;

test('recipe data is read from JSON-LD, including @graph pages and HTML entities', () => {
  const html = page({ '@context': 'https://schema.org', '@graph': [
    { '@type': 'WebPage', name: 'Page' },
    { '@type': ['Recipe'], name: 'Chicken &amp; Parm', totalTime: 'PT1H5M', recipeYield: ['6', '6 servings'],
      aggregateRating: { ratingValue: '4.8', ratingCount: '120' },
      recipeIngredient: ['2 <b>large</b> eggs', '1 cup panko', ''] },
  ] });
  const r = parseRecipe(html, 'https://www.example.com/r/1');
  assert.deepEqual(r, {
    name: 'Chicken & Parm', url: 'https://www.example.com/r/1', site: 'example.com', rating: 4.8, ratings: 120,
    time: '1 h 5 min', servings: '6', cuisine: '', keywords: '', ingredients: ['2 large eggs', '1 cup panko'],
  });
  assert.equal(parseRecipe('<html>no data</html>', 'https://x.com/'), null);
  assert.equal(parseRecipe(page({ '@type': 'Recipe', name: 'No ingredients' }), 'https://x.com/'), null);
});

test('durations, ranking by rating and how many rated it', () => {
  assert.equal(readableDuration('PT45M'), '45 min');
  assert.equal(readableDuration('P1DT2H'), '26 h');
  assert.equal(readableDuration('nonsense'), '');
  const ranked = rankRecipes([
    { name: 'few', rating: 5, ratings: 2 }, { name: 'many', rating: 4.8, ratings: 900 }, { name: 'none', rating: null, ratings: 0 },
  ]);
  assert.deepEqual(ranked.map((r) => r.name), ['many', 'few', 'none']);
});

test('pages are only fetched from public https hosts, redirects re-checked', async () => {
  assert.ok(isPrivateAddress('192.168.1.5') && isPrivateAddress('127.0.0.1') && isPrivateAddress('::1') && isPrivateAddress('::ffff:10.0.0.1'));
  assert.ok(!isPrivateAddress('93.184.216.34'));
  const publicLookup = async () => [{ address: '93.184.216.34' }];
  const ok = { ok: true, status: 200, headers: new Headers(), text: async () => '<html>ok</html>' };
  assert.equal(await fetchPage('https://food.example/r', { lookup: publicLookup, fetchImpl: async () => ok }), '<html>ok</html>');
  await assert.rejects(fetchPage('http://food.example/r', { lookup: publicLookup, fetchImpl: async () => ok }), /only https/);
  await assert.rejects(fetchPage('https://intranet.example/', { lookup: async () => [{ address: '10.0.0.7' }], fetchImpl: async () => ok }), /not a public host/);
  await assert.rejects(fetchPage('https://1.2.3.4/', { lookup: publicLookup, fetchImpl: async () => ok }), /only host names/);
  const redirectToPrivate = async () => ({ ok: false, status: 302, headers: new Headers({ location: 'https://router.local/' }) });
  const lookup = async (host) => [{ address: host === 'router.local' ? '192.168.0.1' : '93.184.216.34' }];
  await assert.rejects(fetchPage('https://food.example/r', { lookup, fetchImpl: redirectToPrivate }), /not a public host/);
});

test('the cookbook remembers offered recipes for an hour', () => {
  let t = 0;
  const book = createCookbook({ now: () => t });
  const [a, b] = book.offer([{ name: 'A' }, { name: 'B' }]);
  assert.deepEqual([a.id, b.id], ['r1', 'r2']);
  assert.equal(book.get('R2').name, 'B');
  t += 61 * 60_000;
  assert.throws(() => book.get('r1'), /not one of the recipes offered/);
});

function recipe(name, rating, ratings, ingredients = ['1 egg']) {
  return { '@type': 'Recipe', name, aggregateRating: { ratingValue: rating, ratingCount: ratings }, recipeIngredient: ingredients };
}

test('find_recipes searches the general web and the recipe sites, dedupes and offers the top 5', async () => {
  const queries = [];
  const pages = {
    'https://cafedelites.com/a': recipe('Crispy Chicken Parmesan', 5, 216, ['2 large eggs', '1 cup panko']),
    'https://www.recipetineats.com/b': recipe('Chicken Parmigiana', 4.99, 195),
    'https://www.recipetineats.com/b?amp': recipe('Chicken Parmigiana', 4.99, 195),
    'https://www.foodnetwork.com/c': recipe('Chicken Parmesan', 4.7, 658),
    'https://blocked.example/d': null,
  };
  const ctx = {
    callTool: async (name, { query }) => {
      queries.push(query);
      const site = query.startsWith('site:') ? query.split(' ')[0].slice(5).split('.')[0] : '';
      const urls = Object.keys(pages).filter((u) => !site || u.includes(site));
      return { result: urls.map((u) => `### Title\nSource: ${u}\nSummary: x`).join('\n\n') };
    },
    fetchPage: async (url) => { if (!pages[url]) throw new Error('HTTP 403'); return page(pages[url]); },
    cookbook: createCookbook(),
  };
  const out = await shoppingTools.find_recipes.run({ dish: 'chicken parmesan' }, ctx);
  assert.equal(queries[0], 'chicken parmesan recipe');
  assert.deepEqual(queries.slice(1), RECIPE_SITES.map((s) => `site:${s} chicken parmesan`));
  assert.match(out, /1\. \[r1\] Chicken Parmesan: 4\.7★ \(658 ratings\) · foodnetwork\.com/);
  assert.match(out, /2\. \[r2\] Crispy Chicken Parmesan: 5\.0★ \(216 ratings\)/);
  assert.equal((out.match(/Chicken Parmigiana/g) || []).length, 1, 'the same recipe is offered once');
  assert.deepEqual(ctx.cookbook.get('r2').ingredients, ['2 large eggs', '1 cup panko']);
});

function listCtx({ connected = true } = {}) {
  const cards = [];
  const calls = [];
  const book = createCookbook();
  book.offer([{ name: 'Crispy Chicken Parmesan', url: 'https://cafedelites.com/a', ingredients: ['2 large eggs', '1 cup panko'] }]);
  const ctx = {
    cookbook: book,
    proposeAction: (c) => cards.push(c),
    googleTasks: {
      status: async () => ({ googleConfigured: true, connected }),
      preview: async (input) => ({ list: { title: input.title, items: input.items, recipe: input.recipeUrl ? { title: input.recipeTitle, url: input.recipeUrl } : null } }),
      create: async (input) => { calls.push(['create', input]); return { listId: 'L1', title: input.title, count: input.items.length }; },
      removeList: async (id) => calls.push(['remove', id]),
    },
  };
  return { ctx, cards, calls };
}

test('a recipe list carries every ingredient and the link; nothing is written before approval; Undo deletes it', async () => {
  const { ctx, cards, calls } = listCtx();
  const out = await shoppingTools.shopping_list_create.run({ recipe: 'r1', items: ['Parmesan rind'] }, ctx);
  assert.match(out, /Nothing is added until the user approves/);
  assert.deepEqual(calls, []);
  const card = cards[0];
  assert.equal(card.title, 'Shopping – Crispy Chicken Parmesan (3 items)');
  assert.deepEqual(card.details.slice(0, 4), [
    'Recipe: Crispy Chicken Parmesan — https://cafedelites.com/a', '☐ 2 large eggs', '☐ 1 cup panko', '☐ Parmesan rind',
  ]);
  const done = await card.execute();
  assert.deepEqual(calls[0], ['create', { title: 'Shopping – Crispy Chicken Parmesan', items: ['2 large eggs', '1 cup panko', 'Parmesan rind'], recipeUrl: 'https://cafedelites.com/a', recipeTitle: 'Crispy Chicken Parmesan' }]);
  await done.undo();
  assert.deepEqual(calls[1], ['remove', 'L1']);
});

test('a plain list works without a recipe; not connected asks to connect first', async () => {
  const { ctx, cards } = listCtx();
  await shoppingTools.shopping_list_create.run({ items: ['Milk', 'Eggs'] }, ctx);
  assert.equal(cards[0].title, 'Shopping list (2 items)');
  const off = listCtx({ connected: false });
  assert.match(await shoppingTools.shopping_list_create.run({ items: ['Milk'] }, off.ctx), /not connected yet.*google_tasks_connect/);
  assert.equal(off.cards.length, 0);
  await assert.rejects(shoppingTools.shopping_list_create.run({ recipe: 'r9' }, listCtx().ctx), /not one of the recipes offered/);
});

test('picks: "3", "number 3", "the third one" … but not "3 dozen cookies"; numbers map to the latest offer', () => {
  const { pickNumber } = require('../src/main/cooking.js');
  for (const [text, n] of [['3', 3], ['#3', 3], ['number 3', 3], ['the third one', 3], ['go with 2', 2], ["let's do number 4", 4], ['ok, 5', 5], ['option three please', 3]]) {
    assert.equal(pickNumber(text), n, text);
  }
  for (const text of ['I want to make 3 dozen cookies', '3 eggs', 'what about 2 cups of sugar']) assert.equal(pickNumber(text), null, text);
  let t = 0;
  const book = createCookbook({ now: () => t });
  book.offer([{ name: 'Old' }]);
  book.offer([{ name: 'A' }, { name: 'B' }, { name: 'C' }]);
  assert.equal(book.get('3').name, 'C', 'a number means the latest list');
  assert.equal(book.pick('the second one'), 'r3');
  assert.equal(book.pick('number 9'), null, 'not on the list');
  t += 16 * 60_000;
  assert.equal(book.pick('2'), null, 'a bare number long after the offer is not a pick');
});

test('diets and allergies are checked against the real ingredient list', () => {
  const { avoidRules, checkIngredients } = require('../src/main/cooking.js');
  const eggs = avoidRules({ exclude: ['eggs'] });
  assert.deepEqual(checkIngredients(['1 egg white', '2 cups pecans'], { avoid: eggs }), { ok: false, found: ['eggs'], missing: [] });
  assert.ok(checkIngredients(['2 cups pecans', '1/2 cup sugar'], { avoid: eggs }).ok);
  assert.ok(checkIngredients(['1 cup coconut milk', '2 tbsp peanut butter'], { avoid: avoidRules({ diet: 'dairy-free' }) }).ok, 'coconut milk is not dairy');
  assert.ok(checkIngredients(['1 cup almond flour'], { avoid: avoidRules({ diet: 'gluten-free' }) }).ok, 'almond flour is not gluten');
  assert.deepEqual(checkIngredients(['2 tbsp butter', '1 tbsp honey'], { avoid: avoidRules({ diet: 'vegan' }) }).found, ['dairy', 'honey']);
  assert.deepEqual(checkIngredients(['1 tsp ground cinnamon'], { avoid: avoidRules({ exclude: ['no cinnamon'] }) }).found, ['cinnamon']);
  assert.deepEqual(checkIngredients(['sugar'], { include: ['maple syrup'] }), { ok: false, found: [], missing: ['maple syrup'] });
});

test('find_recipes drops recipes that break the diet or are off topic, and says what it checked', async () => {
  const { isAbout } = require('../src/main/shopping-tools.js');
  assert.ok(!isAbout('Churro Apple Pie Bowls', 'candied pecans'));
  assert.ok(isAbout('Fudgy Brownie', 'brownies') && isAbout('Stovetop Candied Pecans', 'candied pecans'));
  const queries = [];
  const pages = {
    'https://a.example/1': recipe('Candied Pecans', 5, 17, ['2 cups pecans', '1 egg white', '1 cup sugar']),
    'https://b.example/2': recipe('Stovetop Candied Pecans', 4.8, 14, ['2 cups pecans', '1/2 cup sugar', '2 tbsp butter']),
    'https://c.example/3': recipe('Churro Apple Pie Bowls', 5, 400, ['apples', 'sugar']),
  };
  const ctx = {
    callTool: async (name, { query }) => { queries.push(query); return { result: Object.keys(pages).map((u) => `### T\nSource: ${u}`).join('\n\n') }; },
    fetchPage: async (url) => page(pages[url]),
    cookbook: createCookbook(),
  };
  const out = await shoppingTools.find_recipes.run({ dish: 'candied pecans', exclude: ['eggs'] }, ctx);
  assert.equal(queries[0], 'candied pecans no eggs recipe', 'the diet words help the search');
  assert.match(out, /1\. \[r1\] Stovetop Candied Pecans/);
  assert.doesNotMatch(out, /\] Candied Pecans:|Churro/, 'the egg recipe and the off-topic page are left out');
  assert.match(out, /Ingredients checked: no eggs\. 1 recipe\(s\) were left out/);
  assert.match(out, /check product labels/);
  assert.equal(ctx.cookbook.get('1').dietNote, 'Ingredients checked: no eggs.');
});

test('a bare pick after the offer goes straight to the list card, without the model', async () => {
  const { runAgent } = require('../src/main/agent.js');
  const { ctx, cards } = listCtx();
  const events = [];
  await runAgent({
    baseUrl: 'http://127.0.0.1:9', model: 'none', messages: [{ role: 'user', content: 'number 1' }],
    onEvent: (e) => events.push(e), signal: AbortSignal.timeout(5000), toolContext: ctx,
  });
  assert.equal(cards.length, 1, 'the card was shown');
  assert.equal(cards[0].title, 'Shopping – Crispy Chicken Parmesan (2 items)');
  assert.ok(events.some((e) => e.kind === 'tool' && e.name === 'shopping_list_create'));
  assert.match(events.filter((e) => e.kind === 'content').map((e) => e.text).join(''), /Here's the list for Crispy Chicken Parmesan/);
});

test('shopping tools are registered; recipe search counts as a web tool', () => {
  const names = TOOL_SPECS.map((t) => t.function.name);
  for (const n of Object.keys(shoppingTools)) assert.ok(names.includes(n), n);
  assert.ok(WEB_TOOLS.has('find_recipes'));
  assert.ok(!PRIVATE_TOOLS.has('find_recipes'));
});
