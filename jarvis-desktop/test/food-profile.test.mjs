import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { avoidRules, checkIngredients, createCookbook, rankRecipes, parseRecipe } = require('../src/main/cooking.js');
const fp = require('../src/main/food-profile.js');
const { foodTools } = require('../src/main/food-tools.js');
const { shoppingTools } = require('../src/main/shopping-tools.js');
const { TOOL_SPECS } = require('../src/main/tools.js');
const { PRIVATE_TOOLS } = require('../src/main/egress.js');

const WED = new Date(2026, 11, 2, 9, 0); // Wed Dec 2 2026
const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'food-')), 'food-profile.json');
const profile = (extra = {}) => fp.normalize({ allergies: [], diet: '', dislikes: [], likes: [], periods: [], ...extra });
const period = (extra = {}) => ({ id: 'p1', label: 'Friend in town', from: '2026-12-10', to: '2026-12-14', diets: ['gluten-free'], exclude: [], include: [], note: 'celiac', at: '2026-12-02T09:00:00Z', ...extra });

// ---------- mushroom group ----------

test('mushrooms: every variety and product is caught in the real ingredient list, truffle too', () => {
  const avoid = avoidRules({ exclude: ['mushrooms'] });
  const hit = (line) => !checkIngredients([line], { avoid }).ok;
  for (const line of ['8 oz cremini, sliced', '1 can cream of mushroom soup', '1 tsp truffle oil', '2 portobello caps', '1 cup shiitake', 'baby bella mushrooms',
    'oyster mushrooms', 'a handful of enoki', '1 lb maitake', 'chanterelles', 'dried porcini', '4 morels', 'wood ear', 'lion\'s mane', 'beech mushrooms',
    'mushroom broth', 'mushroom powder', 'duxelles', 'truffle salt', 'truffle butter', 'king oyster mushroom', 'chestnut mushrooms', 'mushroom ketchup']) {
    assert.ok(hit(line), line);
  }
  assert.ok(checkIngredients(['1 lb beef', '2 cups rice', '1 onion'], { avoid }).ok, 'no mushrooms passes');
  // a title that says "mushroom-free" does not matter: only the ingredient list decides
  const recipe = parseRecipe(`<script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name: 'Mushroom-Free Stroganoff', recipeIngredient: ['1 lb beef', '8 oz cremini'] })}</script>`, 'https://x.example/r');
  assert.ok(!checkIngredients(recipe.ingredients, { avoid }).ok);
  assert.deepEqual(avoid.map((r) => r.label), ['mushrooms (including truffle)']);
});

test('celiac is gluten-free; avoidRules takes several diets and keeps diet as an alias', () => {
  const flour = ['2 cups flour'];
  assert.ok(!checkIngredients(flour, { avoid: avoidRules({ diet: 'celiac' }) }).ok);
  assert.ok(!checkIngredients(flour, { avoid: avoidRules({ diets: ['celiac'] }) }).ok);
  assert.deepEqual(checkIngredients(['milk', 'flour'], { avoid: avoidRules({ diets: ['dairy-free', 'gluten-free'] }) }).found, ['dairy', 'gluten']);
  assert.deepEqual(checkIngredients(['milk'], { avoid: avoidRules({ diet: 'dairy-free', diets: ['vegan'] }) }).found, ['dairy']);
});

// ---------- effectiveRules ----------

test('effectiveRules: allergies always, a period only inside its dates, several together, labelled sources', () => {
  const p = profile({ allergies: ['peanuts', 'nuts'], diet: 'vegetarian', dislikes: ['cilantro'], likes: ['spicy'],
    periods: [period(), period({ id: 'p2', label: 'Diet week', from: '2026-12-12', to: '2026-12-20', diets: [], exclude: ['dairy'], include: ['rice'], note: '' })] });
  const before = fp.effectiveRules(p, '2026-12-09');
  assert.deepEqual(before.exclude, ['peanut', 'tree nuts', 'cilantro']);
  assert.deepEqual(before.diets, ['vegetarian']);
  assert.deepEqual(before.sources.map((s) => s.label), ['no peanuts (allergy)', 'no tree nuts (allergy)', 'vegetarian (diet)', 'no cilantro (you don\'t like it)']);
  const inside = fp.effectiveRules(p, '2026-12-10');
  assert.deepEqual(inside.diets, ['vegetarian', 'gluten-free']);
  assert.ok(inside.sources.some((s) => s.label === 'no gluten (Friend in town, Dec 10–14)' && s.kind === 'period'));
  const both = fp.effectiveRules(p, new Date(2026, 11, 13));
  assert.deepEqual(both.exclude, ['peanut', 'tree nuts', 'cilantro', 'dairy']);
  assert.deepEqual(both.include, ['rice']);
  assert.ok(both.sources.some((s) => s.label === 'with rice (Diet week, Dec 12–20)'));
  const after = fp.effectiveRules(p, '2026-12-15');
  assert.deepEqual(after.diets, ['vegetarian']);
  assert.deepEqual(after.likes, ['spicy']);
  assert.deepEqual(fp.effectiveRules(profile(), WED).sources, []);
});

test('celiac in force adds the cross-contamination note; an allergy adds the label notes; mushrooms add the hidden-sources line', () => {
  const rules = fp.effectiveRules(profile({ periods: [period({ diets: ['celiac'] })] }), '2026-12-11');
  assert.deepEqual(rules.diets, ['celiac']);
  assert.ok(rules.notes.includes('Celiac: also check labels for cross-contamination and certified gluten-free oats.'));
  assert.ok(rules.notes.includes('Check product labels.'));
  const mush = fp.effectiveRules(profile({ allergies: ['mushrooms'] }), WED);
  assert.deepEqual(mush.exclude, ['mushroom']);
  assert.ok(mush.notes.some((n) => /mushroom extract or powder can hide in stocks, sauces and seasoning blends/.test(n)));
  assert.deepEqual(fp.effectiveRules(profile({ dislikes: ['cilantro'] }), WED).notes, []);
});

// ---------- parseRange ----------

test('parseRange: the supported phrasings', () => {
  const r = (words, now = WED) => fp.parseRange(words, now);
  assert.deepEqual(r('this week'), { from: '2026-12-02', to: '2026-12-06' });
  assert.deepEqual(r('next week'), { from: '2026-12-07', to: '2026-12-13' });
  assert.deepEqual(r('this weekend'), { from: '2026-12-05', to: '2026-12-06' });
  assert.deepEqual(r('this weekend', new Date(2026, 11, 5)), { from: '2026-12-05', to: '2026-12-06' }, 'on a Saturday');
  assert.deepEqual(r('this weekend', new Date(2026, 11, 6)), { from: '2026-12-06', to: '2026-12-06' }, 'on a Sunday: today');
  assert.deepEqual(r('until Friday'), { from: '2026-12-02', to: '2026-12-04' });
  assert.deepEqual(r('through Dec 9'), { from: '2026-12-02', to: '2026-12-09' });
  assert.deepEqual(r('Dec 10 to 14'), { from: '2026-12-10', to: '2026-12-14' });
  assert.deepEqual(r('December 10th through December 14th'), { from: '2026-12-10', to: '2026-12-14' });
  assert.deepEqual(r('12/10-12/14'), { from: '2026-12-10', to: '2026-12-14' });
  assert.deepEqual(r('2026-12-10 to 2026-12-14'), { from: '2026-12-10', to: '2026-12-14' });
  assert.deepEqual(r('2026-12-10'), { from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(r('for 5 days'), { from: '2026-12-02', to: '2026-12-06' });
  assert.deepEqual(r('for three days'), { from: '2026-12-02', to: '2026-12-04' });
  assert.deepEqual(r('tomorrow'), { from: '2026-12-03', to: '2026-12-03' });
  assert.deepEqual(r('Dec 10'), { from: '2026-12-10', to: '2026-12-10' });
  assert.deepEqual(r('Friday to Monday'), { from: '2026-12-04', to: '2026-12-07' });
  assert.deepEqual(r('Dec 28 to Jan 3', new Date(2026, 11, 20)), { from: '2026-12-28', to: '2027-01-03' }, 'across a month and year end');
  assert.deepEqual(r('Dec 28 to Jan 3', new Date(2026, 11, 20)), r('12/28-1/3', new Date(2026, 11, 20)));
  assert.deepEqual(r('Jan 3 to 5', new Date(2026, 11, 28)), { from: '2027-01-03', to: '2027-01-05' }, 'a date far behind means next year');
  assert.deepEqual(r('Feb 27 to Mar 2', new Date(2027, 1, 1)), { from: '2027-02-27', to: '2027-03-02' }, 'across a month end');
});

test('parseRange: over 60 days, the past, reversed ranges and nonsense throw', () => {
  assert.throws(() => fp.parseRange('for 90 days', WED), /60 days at most/);
  assert.throws(() => fp.parseRange('Dec 10 to Feb 20', WED), /60 days at most/);
  assert.doesNotThrow(() => fp.parseRange('for 60 days', WED));
  assert.throws(() => fp.parseRange('Dec 14 to Dec 10', WED), /ends before it starts|60 days/);
  assert.throws(() => fp.parseRange('Dec 1', WED), /already in the past/);
  for (const bad of ['', 'whenever', 'banana', 'Dec 40', '2026-02-31', 'some day soon']) assert.throws(() => fp.parseRange(bad, WED), /couldn't read|already|ends before/, bad);
});

// ---------- store ----------

test('the store writes atomically, keeps the shape, drops long-ended periods and survives a corrupt file', () => {
  const file = tmp();
  const store = fp.createFoodStore(file, { now: () => WED });
  assert.deepEqual(store.read(), { allergies: [], diet: '', dislikes: [], likes: [], periods: [] }, 'starts empty');
  store.update((p) => ({ profile: { ...p, allergies: ['mushroom'], periods: [period({ id: 'old', to: '2026-10-01', from: '2026-09-28' }), period()] } }));
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(saved.allergies, ['mushroom']);
  assert.deepEqual(saved.periods.map((x) => x.id), ['p1'], 'a period that ended over 30 days ago is dropped on write');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['food-profile.json'], 'no temp file left');
  fs.writeFileSync(file, '{not json');
  assert.deepEqual(store.read(), { allergies: [], diet: '', dislikes: [], likes: [], periods: [] });
});

test('limits: 30 items per list, 40 chars each, 10 periods; words go through the aliases', () => {
  const full = profile({ dislikes: Array.from({ length: 30 }, (_, i) => `food${i}x`) });
  assert.equal(full.dislikes.length, 30);
  assert.throws(() => fp.updateProfile(full, { op: 'add', kind: 'dislike', values: ['one more'] }), /full \(30\)/);
  assert.equal(fp.updateProfile(profile(), { op: 'add', kind: 'dislike', values: ['x'.repeat(90)] }).profile.dislikes[0].length, 40);
  assert.deepEqual(fp.updateProfile(profile(), { op: 'add', kind: 'allergy', values: ['nuts', 'Eggs', 'no peanut', 'peanuts'] }).profile.allergies, ['tree nuts', 'egg', 'peanut']);
  const many = profile({ periods: Array.from({ length: 10 }, (_, i) => period({ id: `p${i}`, label: `L${i}` })) });
  assert.equal(many.periods.length, 10);
  assert.throws(() => fp.addPeriod(many, period({ id: 'extra', label: 'Eleven' })), /already 10/);
});

// ---------- tools ----------

function toolCtx({ initial = {}, now = WED } = {}) {
  const store = fp.createFoodStore(tmp(), { now: () => now });
  if (Object.keys(initial).length) store.update((p) => ({ profile: fp.normalize({ ...p, ...initial }) }));
  const cards = [];
  return { ctx: { foodProfile: store, now: () => now, proposeAction: (c) => cards.push(c) }, store, cards };
}

test('food_profile_update: card text for add / remove / replace-diet, and Undo restores', async () => {
  const { ctx, store, cards } = toolCtx();
  await foodTools.food_profile_update.run({ op: 'add', kind: 'allergy', value: 'peanuts' }, ctx);
  assert.equal(cards[0].title, 'Add peanuts to your allergies?');
  assert.match(cards[0].details[0], /^Every recipe will be checked for peanuts and products that contain it\.$/);
  assert.deepEqual(store.read().allergies, [], 'nothing is saved before approval');
  const added = await cards[0].execute();
  assert.deepEqual(store.read().allergies, ['peanut']);
  await added.undo();
  assert.deepEqual(store.read().allergies, []);

  store.update((p) => ({ profile: { ...p, allergies: ['peanut'] } }));
  await foodTools.food_profile_update.run({ op: 'remove', kind: 'allergy', value: 'peanut' }, ctx);
  assert.equal(cards[1].title, 'Remove the peanuts allergy?');
  assert.match(cards[1].details[0], /Recipes will no longer be checked for peanuts\./);
  const removed = await cards[1].execute();
  assert.deepEqual(store.read().allergies, []);
  await removed.undo();
  assert.deepEqual(store.read().allergies, ['peanut'], 'Undo puts the allergy back');

  await foodTools.food_profile_update.run({ op: 'add', kind: 'diet', value: 'vegetarian' }, ctx);
  assert.equal(cards[2].title, 'Set your standing diet to vegetarian?');
  const set = await cards[2].execute();
  await foodTools.food_profile_update.run({ op: 'add', kind: 'diet', value: 'gluten free' }, ctx);
  assert.equal(cards[3].title, 'Set your standing diet to gluten-free?');
  assert.ok(cards[3].details.includes('This replaces vegetarian.'));
  const replaced = await cards[3].execute();
  assert.equal(store.read().diet, 'gluten-free');
  await replaced.undo();
  assert.equal(store.read().diet, 'vegetarian');
  await set.undo();
  assert.equal(store.read().diet, '');
});

test('a mushroom allergy card says truffle counts and shows the label lines; likes and dislikes get plain cards', async () => {
  const { ctx, cards, store } = toolCtx();
  await foodTools.food_profile_update.run({ op: 'add', kind: 'allergy', value: 'mushrooms' }, ctx);
  assert.equal(cards[0].title, 'Add mushrooms to your allergies?');
  assert.ok(cards[0].details.some((d) => /truffle/.test(d)));
  assert.ok(cards[0].details.some((d) => /mushroom extract or powder can hide in stocks, sauces and seasoning blends/.test(d)));
  await cards[0].execute();
  assert.deepEqual(store.read().allergies, ['mushroom']);
  await foodTools.food_profile_update.run({ op: 'add', kind: 'like', value: 'spicy' }, ctx);
  assert.equal(cards[1].title, 'Add spicy to the foods you like?');
  await foodTools.food_profile_update.run({ op: 'add', kind: 'dislike', value: 'cilantro' }, ctx);
  assert.equal(cards[2].title, 'Add cilantro to the foods you dislike?');
  assert.match(await foodTools.food_profile_update.run({ op: 'add', kind: 'allergy', value: 'mushroom' }, ctx), /Already saved/);
  assert.equal(cards.length, 3, 'an already-saved word shows no card');
});

test('a batch of two allergies is ONE card', async () => {
  const { ctx, cards, store } = toolCtx();
  await foodTools.food_profile_update.run({ op: 'add', kind: 'allergy', value: ['shellfish', 'sesame'] }, ctx);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, 'Add shellfish and sesame to your allergies?');
  await cards[0].execute();
  assert.deepEqual(store.read().allergies, ['shellfish', 'sesame']);
});

test('allergies cannot be removed without a card, and unknown words are refused', async () => {
  const { ctx, store, cards } = toolCtx({ initial: { allergies: ['peanut'] } });
  await foodTools.food_profile_update.run({ op: 'remove', kind: 'allergy', value: 'peanut' }, ctx);
  assert.deepEqual(store.read().allergies, ['peanut'], 'still there until the card is approved');
  assert.equal(cards.length, 1);
  await assert.rejects(foodTools.food_profile_update.run({ op: 'remove', kind: 'allergy', value: 'dairy' }, ctx), /"dairy" is not in your allergies/);
  await assert.rejects(foodTools.food_profile_update.run({ op: 'add', kind: 'diet', value: 'keto' }, ctx), /not a diet I check/);
  // there is no tool or parameter that switches allergies off
  for (const spec of TOOL_SPECS.filter((t) => /^(find_recipes|food_)/.test(t.function.name))) {
    assert.doesNotMatch(Object.keys(spec.function.parameters.properties).join(' '), /ignore|disable|skip|override/i, spec.function.name);
  }
});

test('food_period_set and food_period_end: cards, replace, Undo', async () => {
  const { ctx, store, cards } = toolCtx({ initial: { allergies: ['mushroom'] } });
  await foodTools.food_period_set.run({ label: 'Friend in town', when: 'Dec 10 to 14', diets: ['gluten-free'], note: 'celiac' }, ctx);
  assert.equal(cards[0].title, 'For "Friend in town", Dec 10–14: every recipe gluten-free (celiac).');
  assert.deepEqual(store.read().periods, []);
  const set = await cards[0].execute();
  assert.equal(store.read().periods.length, 1);
  assert.ok(!/!/.test(cards[0].title + cards[0].details.join(' ')));

  await foodTools.food_period_set.run({ label: 'friend in town', when: 'Dec 12 to 16', diets: ['celiac'] }, ctx);
  assert.ok(cards[1].details[0].startsWith('Replaces your earlier "Friend in town" period (Dec 10–14).'));
  assert.ok(cards[1].details.some((d) => /Celiac: also check labels/.test(d)));
  const second = await cards[1].execute();
  assert.deepEqual(store.read().periods.map((p) => [p.label, p.from, p.to]), [['friend in town', '2026-12-12', '2026-12-16']]);
  await second.undo();
  assert.deepEqual(store.read().periods.map((p) => [p.label, p.to]), [['Friend in town', '2026-12-14']], 'Undo brings the replaced period back');
  await set.undo();
  assert.deepEqual(store.read().periods, []);

  await assert.rejects(foodTools.food_period_set.run({ label: 'x', when: 'next week' }, ctx), /needs a diet/);
  await assert.rejects(foodTools.food_period_set.run({ label: 'x', when: 'sometime', diets: ['vegan'] }, ctx), /couldn't read/);

  // end: a card, and the rules relax only on approval
  const live = toolCtx({ now: new Date(2026, 11, 11) });
  live.store.update((p) => ({ profile: { ...p, periods: [fp.normalize({ periods: [period()] }).periods[0]] } }));
  await foodTools.food_period_end.run({}, live.ctx);
  assert.equal(live.cards[0].title, 'End "Friend in town" today?');
  assert.deepEqual(fp.effectiveRules(live.store.read(), '2026-12-11').diets, ['gluten-free'], 'unchanged before the card is approved');
  const ended = await live.cards[0].execute();
  assert.deepEqual(fp.effectiveRules(live.store.read(), '2026-12-11').diets, []);
  assert.deepEqual(fp.effectiveRules(live.store.read(), '2026-12-10').diets, ['gluten-free'], 'earlier days keep the rule');
  await ended.undo();
  assert.deepEqual(fp.effectiveRules(live.store.read(), '2026-12-11').diets, ['gluten-free']);
  assert.match(await foodTools.food_period_end.run({ label: 'nothing' }, toolCtx().ctx), /No current or coming/);
});

test('food_profile lists everything and the rules in force; it is not private data for egress', async () => {
  const { ctx } = toolCtx({ initial: { allergies: ['mushroom'], likes: ['spicy'], periods: [period()] }, now: new Date(2026, 11, 11) });
  const out = await foodTools.food_profile.run({}, ctx);
  assert.match(out, /Allergies: mushroom/);
  assert.match(out, /"Friend in town", Dec 10–14 \(in force today\): no gluten \(celiac\)/);
  assert.match(out, /In force today: no mushrooms \(allergy\); no gluten \(Friend in town, Dec 10–14\)/);
  assert.match(await foodTools.food_profile.run({}, toolCtx().ctx), /Allergies: none/);
  assert.ok(!PRIVATE_TOOLS.has('food_profile'));
  const names = TOOL_SPECS.map((t) => t.function.name);
  for (const n of Object.keys(foodTools)) assert.ok(names.includes(n), n);
});

// ---------- find_recipes ----------

function recipeLd(name, rating, ratings, ingredients, extra = {}) {
  return `<script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name, aggregateRating: { ratingValue: rating, ratingCount: ratings }, recipeIngredient: ingredients, ...extra })}</script>`;
}

function searchCtx(pages, { foodProfile, now = WED } = {}) {
  const queries = [];
  return {
    queries,
    ctx: {
      now: () => now,
      foodProfile,
      callTool: async (name, { query }) => { queries.push(query); return { result: Object.keys(pages).map((u) => `### T\nSource: ${u}`).join('\n\n') }; },
      fetchPage: async (url) => pages[url],
      cookbook: createCookbook(),
    },
  };
}

const stroganoff = {
  'https://a.example/1': recipeLd('Beef Stroganoff', 4.9, 900, ['1 lb beef', '8 oz cremini', '1 cup sour cream']),
  'https://b.example/2': recipeLd('Easy Beef Stroganoff', 4.5, 300, ['1 lb beef', '1 onion', '1 cup sour cream', '2 cups egg noodles']),
  'https://c.example/3': recipeLd('Classic Beef Stroganoff', 4.7, 500, ['1 lb beef', '1 can cream of mushroom soup', '1 tbsp truffle oil']),
};

test('find_recipes applies the saved allergy by itself and names the check; labels are mentioned', async () => {
  const { store } = toolCtx({ initial: { allergies: ['mushroom'] } });
  const { ctx, queries } = searchCtx(stroganoff, { foodProfile: store });
  const out = await shoppingTools.find_recipes.run({ dish: 'beef stroganoff' }, ctx);
  assert.match(out, /\[r1\] Easy Beef Stroganoff/);
  assert.doesNotMatch(out, /\] (Beef|Classic Beef) Stroganoff/, 'recipes with mushroom, cremini or truffle are left out');
  assert.match(out, /Ingredients checked: no mushrooms \(allergy\)\./);
  assert.match(out, /1 recipe\(s\) were left out/);
  assert.match(out, /check product labels/i);
  assert.match(out, /mushroom extract or powder can hide in stocks, sauces and seasoning blends/);
  assert.match(queries[0], /no mushroom/);
  assert.match(ctx.cookbook.get('r1').labelNote, /Check labels: mushroom/);
});

test('find_recipes with a period in force filters a recipe containing flour, and the result names the period', async () => {
  const pages = {
    'https://a.example/1': recipeLd('Turkey Pot Pie', 5, 800, ['1 lb turkey', '2 cups flour']),
    'https://b.example/2': recipeLd('Turkey Rice Bowl', 4.2, 100, ['1 lb turkey', '2 cups rice']),
  };
  const { store } = toolCtx({ initial: { periods: [period({ diets: ['celiac'] })] } });
  const inside = searchCtx(pages, { foodProfile: store });
  const out = await shoppingTools.find_recipes.run({ dish: 'turkey', for_date: 'Dec 11' }, inside.ctx);
  assert.match(out, /\[r1\] Turkey Rice Bowl/);
  assert.doesNotMatch(out, /Pot Pie/);
  assert.match(out, /no gluten, celiac \(Friend in town, Dec 10–14\)/);
  assert.match(out, /Celiac: also check labels for cross-contamination/);
  // outside the dates (today is Dec 2) the flour recipe is fine
  const outside = searchCtx(pages, { foodProfile: store });
  const free = await shoppingTools.find_recipes.run({ dish: 'turkey' }, outside.ctx);
  assert.match(free, /\[r1\] Turkey Pot Pie/);
  assert.doesNotMatch(free, /Friend in town/);
  await assert.rejects(shoppingTools.find_recipes.run({ dish: 'turkey', for_date: 'whenever soon-ish' }, outside.ctx), /couldn't read the dates/);
});

test('without a profile find_recipes behaves as before (notes empty)', async () => {
  const { ctx } = searchCtx({ 'https://a.example/1': recipeLd('Turkey Chili', 4, 10, ['1 lb turkey']) });
  const out = await shoppingTools.find_recipes.run({ dish: 'turkey chili' }, ctx);
  assert.doesNotMatch(out, /Ingredients checked/);
  assert.match(out, /\[r1\] Turkey Chili/);
});

test('a like re-ranks but never filters; likes never go into the search words', async () => {
  const rated = [{ name: 'Plain Chili', rating: 4.6, ratings: 100 }, { name: 'Spicy Chili', rating: 4.5, ratings: 100 }];
  assert.deepEqual(rankRecipes(rated).map((r) => r.name), ['Plain Chili', 'Spicy Chili']);
  assert.deepEqual(rankRecipes(rated, { likes: ['spicy'] }).map((r) => r.name), ['Spicy Chili', 'Plain Chili'], '+0.5 per like');
  assert.deepEqual(rankRecipes([{ name: 'A', rating: 4, ratings: 1, cuisine: 'Mexican', keywords: 'spicy, quick' }, { name: 'B', rating: 4.1, ratings: 1 }], { likes: ['mexican', 'spicy'] }).map((r) => r.name), ['A', 'B']);
  const pages = {
    'https://a.example/1': recipeLd('Turkey Chili', 4.6, 100, ['1 lb turkey'], { recipeCuisine: 'American' }),
    'https://b.example/2': recipeLd('Turkey Tacos', 4.5, 100, ['1 lb turkey'], { recipeCuisine: ['Mexican'], keywords: 'spicy, tacos' }),
  };
  const { store } = toolCtx({ initial: { likes: ['mexican', 'spicy'] } });
  const { ctx, queries } = searchCtx(pages, { foodProfile: store });
  const out = await shoppingTools.find_recipes.run({ dish: 'turkey' }, ctx);
  assert.match(out, /1\. \[r1\] Turkey Tacos/);
  assert.match(out, /2\. \[r2\] Turkey Chili/, 'the recipe without the liked words is still offered');
  assert.ok(queries.every((q) => !/mexican|spicy/i.test(q)), 'likes are not search words');
});

test('the shopping list card carries the label note of the recipe', async () => {
  const { store } = toolCtx({ initial: { allergies: ['mushroom'] } });
  const { ctx } = searchCtx({ 'https://b.example/2': stroganoff['https://b.example/2'] }, { foodProfile: store });
  await shoppingTools.find_recipes.run({ dish: 'beef stroganoff' }, ctx);
  const cards = [];
  await shoppingTools.shopping_list_create.run({ recipe: 'r1' }, {
    ...ctx, proposeAction: (c) => cards.push(c),
    googleTasks: { status: async () => ({ googleConfigured: true, connected: true }), preview: async (i) => ({ list: { title: i.title, items: i.items, recipe: null } }) },
  });
  assert.ok(cards[0].details.some((d) => /Ingredients checked: no mushrooms \(allergy\)\. Check product labels\. Check labels: mushroom/.test(d)));
});
