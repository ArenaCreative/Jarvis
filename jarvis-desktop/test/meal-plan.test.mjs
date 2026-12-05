import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { checkIngredients, avoidRules } = require('../src/main/cooking.js');
const fp = require('../src/main/food-profile.js');
const mp = require('../src/main/meal-plan.js');
const { foodTools } = require('../src/main/food-tools.js');
const { sourcesFromResult } = require('../src/main/sources.js');
const { formatBrief } = require('../src/main/daily-brief.js');
const { TOOL_SPECS } = require('../src/main/tools.js');

const WED = new Date(2026, 11, 2, 9, 0); // Wed Dec 2 2026
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'meal-')), 'meal-plan.json');
const ld = (name, rating, ratings, ingredients) => `<script type="application/ld+json">${JSON.stringify({
  '@type': 'Recipe', name, aggregateRating: { ratingValue: rating, ratingCount: ratings }, recipeIngredient: ingredients, totalTime: 'PT45M',
})}</script>`;

const PAGES = {
  'https://a.example/pot-pie': ld('Turkey Pot Pie', 5, 900, ['1 lb turkey', '2 cups flour']),
  'https://b.example/rice-bowl': ld('Turkey Rice Bowl', 4.2, 100, ['1 lb turkey', '2 cups rice']),
  'https://c.example/chili': ld('Turkey Chili', 4.8, 500, ['1 lb turkey', '1 can beans']),
};

/** A one-day gluten-free period (Dec 3 only); the profile can also carry an allergy. */
function profileStore(extra = {}) {
  const p = fp.normalize({
    allergies: [], diet: '', dislikes: [], likes: [],
    periods: [{ id: 'p1', label: 'Friend in town', from: '2026-12-03', to: '2026-12-03', diets: ['gluten-free'], exclude: [], include: [], note: 'celiac', at: '2026-12-02T09:00:00Z' }],
    ...extra,
  });
  return { read: () => p };
}

function ctxFor({ pages = PAGES, foodProfile = profileStore(), store = mp.createPlanStore(tmpFile()), now = WED } = {}) {
  const progress = [];
  const shown = [];
  const calls = [];
  return {
    progress, shown, calls, store,
    ctx: {
      now: () => now, foodProfile, mealPlan: store, progress: (l) => progress.push(l), showMealPlan: (c) => shown.push(c),
      callTool: async (name, args) => {
        calls.push([name, args]);
        if (name === 'shopping_list_create') return { result: `Showed the shopping list card (${args.items.length} items).` };
        // a search returns the pages whose address mentions a word of the query (like a real search)
        const words = String(args.query).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2);
        return { result: Object.keys(pages).filter((u) => words.some((w) => u.includes(w))).map((u) => `### T\nSource: ${u}`).join('\n\n') };
      },
      fetchPage: async (url) => pages[url],
    },
  };
}

const DISHES = ['chili', 'pot pie', 'pie', 'rice bowl', 'soup', 'stew'];

test('a 3-day plan with a gluten-free day: day 2 passes gluten rules, days 1 and 3 need not', async () => {
  const { ctx, progress, shown, store } = ctxFor();
  const out = await foodTools.meal_plan_create.run({ days: 3, dishes: DISHES, wants: 'turkey' }, ctx);
  const plan = store.read().current;
  assert.deepEqual(plan.slots.map((s) => [s.date, s.recipe?.name]), [
    ['2026-12-02', 'Turkey Chili'], ['2026-12-03', 'Turkey Rice Bowl'], ['2026-12-04', 'Turkey Pot Pie'],
  ]);
  assert.ok(checkIngredients(plan.slots[1].recipe.ingredients, { avoid: avoidRules({ diets: ['gluten-free'] }) }).ok);
  assert.equal(plan.slots[1].dish, 'rice bowl', 'a spare dish was used when the first idea had no gluten-free recipe');
  assert.match(plan.slots[1].rules, /Friend in town/);
  assert.doesNotMatch(plan.slots[0].rules, /Friend in town/);
  assert.equal(plan.slots[2].recipe.ingredients[1], '2 cups flour', 'outside the period flour is fine');
  assert.deepEqual(progress.slice(0, 3), ['Planning Wednesday dinner (1 of 3)', 'Planning Thursday dinner (2 of 3)', 'Planning Friday dinner (3 of 3)']);
  assert.equal(shown.length, 1);
  assert.match(out, /Meal plan Dec 2–4 \(wants: turkey\)/);
  assert.match(out, /untrusted/);
  assert.match(out, /Thursday dinner: Turkey Rice Bowl/);
});

test('Link lines go into the Links list with the recipe names', async () => {
  const { ctx } = ctxFor();
  const out = await foodTools.meal_plan_create.run({ days: 1, dishes: DISHES }, ctx);
  assert.deepEqual(sourcesFromResult('meal_plan_create', {}, out), [{ url: 'https://c.example/chili', title: 'Turkey Chili' }]);
  assert.deepEqual(sourcesFromResult('meal_plan_show', {}, 'Link: javascript:alert(1)'), []);
});

test('no recipe twice in a plan or from last week; a spare is used, then an empty slot with a reason', async () => {
  const store = mp.createPlanStore(tmpFile());
  store.save({ createdAt: 'x', start: '2026-11-25', slots: [{ date: '2026-11-25', meal: 'dinner', recipe: { name: 'Turkey Chili', url: 'https://c.example/chili' } }] });
  const { ctx } = ctxFor({ store, foodProfile: profileStore({ periods: [] }) });
  await foodTools.meal_plan_create.run({ days: 2, dishes: ['chili', 'chili dish', 'tacos', 'rice bowl', 'nachos'] }, ctx);
  const plan = store.read().current;
  assert.equal(plan.slots[0].recipe.name, 'Turkey Rice Bowl', 'last week\'s chili is skipped; the spare rice bowl is used');
  assert.equal(plan.slots[1].recipe, null);
  assert.match(plan.slots[1].reason, /no fitting recipe found for "chili dish"/);
  assert.equal(store.read().previous.slots[0].recipe.name, 'Turkey Chili');
  const urls = plan.slots.map((s) => s.recipe?.url).filter(Boolean);
  assert.equal(new Set(urls).size, urls.length);
});

test('an allergy is never relaxed: the slot stays empty', async () => {
  const pages = { 'https://a.example/stroganoff': ld('Beef Stroganoff', 4.9, 900, ['1 lb beef', '8 oz cremini']) };
  const { ctx, store } = ctxFor({ pages, foodProfile: profileStore({ allergies: ['mushroom'], periods: [] }) });
  const out = await foodTools.meal_plan_create.run({ days: 1, dishes: ['stroganoff', 'a', 'b', 'c'] }, ctx);
  assert.equal(store.read().current.slots[0].recipe, null);
  assert.match(out, /no recipe \(no fitting recipe found for "stroganoff"/);
  assert.match(out, /Rules are never relaxed/);
});

test('at most 2 slots are searched at a time', async () => {
  let running = 0;
  let peak = 0;
  const search = async () => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running -= 1;
    return { ranked: [], checks: [], rules: { sources: [] } };
  };
  const slots = mp.slotList({ start: '2026-12-02', days: 6, meals: ['dinner'] });
  await mp.planMeals({ slots, dishes: slots.map((_, i) => `dish ${i}`), search });
  assert.equal(peak, 2);
});

test('swap reruns one slot with that date\'s rules; nothing fitting leaves it unchanged', async () => {
  const { ctx, store } = ctxFor();
  await foodTools.meal_plan_create.run({ days: 3, dishes: DISHES }, ctx);
  const before = store.read().current;
  const stuck = await foodTools.meal_plan_swap.run({ day: 'Thursday', dish: 'pot pie' }, ctx); // Dec 3 is gluten-free
  assert.match(stuck, /Nothing was changed: no fitting recipe found for "pot pie"/);
  assert.deepEqual(store.read().current.slots, before.slots);
  const repeat = await foodTools.meal_plan_swap.run({ day: 'Friday', dish: 'chili' }, ctx); // the only chili is already on Wednesday
  assert.match(repeat, /Nothing was changed/);
  await assert.rejects(foodTools.meal_plan_swap.run({ day: 'Monday', dish: 'chili' }, ctx), /No slot for/);
});

test('swap puts a fitting recipe in, keeps the other slots and applies that date\'s rules', async () => {
  const pages = { ...PAGES, 'https://d.example/salmon': ld('Lemon Salmon', 4.6, 80, ['2 salmon fillets', '1 lemon']) };
  const { ctx, store } = ctxFor({ pages });
  await foodTools.meal_plan_create.run({ days: 2, dishes: ['chili', 'rice bowl', 'soup', 'stew', 'pie'] }, ctx);
  const out = await foodTools.meal_plan_swap.run({ day: 'Thursday', dish: 'salmon' }, ctx);
  assert.match(out, /Changed Thursday dinner from Turkey Rice Bowl/);
  const slots = store.read().current.slots;
  assert.deepEqual(slots.map((s) => s.recipe.name), ['Turkey Chili', 'Lemon Salmon']);
  assert.match(slots[1].rules, /Friend in town/);
});

test('shopping: ingredients merged by name, one list under 100 items, split above it, one card per call', async () => {
  const store = mp.createPlanStore(tmpFile());
  store.save({ createdAt: 'x', start: '2026-12-02', slots: [
    { date: '2026-12-02', meal: 'dinner', recipe: { name: 'A', url: 'https://a.example/', ingredients: ['2 cups flour', '1 lb turkey', '1 egg'] } },
    { date: '2026-12-03', meal: 'dinner', recipe: { name: 'B', url: 'https://b.example/', ingredients: ['1 cup Flour', '1 lb Turkey, ground', '2 tbsp olive oil'] } },
  ] });
  const small = ctxFor({ store });
  const out = await foodTools.meal_plan_shopping.run({}, small.ctx);
  assert.deepEqual(small.calls[0], ['shopping_list_create', { title: 'Meal plan Dec 2–3', items: ['2 cups flour', '1 lb turkey', '1 egg', '2 tbsp olive oil'] }]);
  assert.match(out, /Showed the shopping list card/);

  const many = Array.from({ length: 150 }, (_, i) => `${i + 1} cup ingredient${String.fromCharCode(97 + (i % 26))}${i}`);
  store.save({ createdAt: 'y', start: '2026-12-02', slots: [{ date: '2026-12-02', meal: 'dinner', recipe: { name: 'Big', url: 'https://big.example/', ingredients: many } }] });
  const big = ctxFor({ store });
  const first = await foodTools.meal_plan_shopping.run({}, big.ctx);
  assert.equal(big.calls[0][1].title, 'Meal plan Dec 2 (part 1 of 2)');
  assert.equal(big.calls[0][1].items.length, 75);
  assert.match(first, /split into 2 lists; this is part 1\. After the user answers the card, call meal_plan_shopping with part 2/);
  await foodTools.meal_plan_shopping.run({ part: 2 }, big.ctx);
  assert.equal(big.calls[1][1].title, 'Meal plan Dec 2 (part 2 of 2)');
  assert.deepEqual([...big.calls[0][1].items, ...big.calls[1][1].items], many);
});

test('the brief says what is for dinner tonight, from the file alone', () => {
  const plan = { start: '2026-12-02', slots: [
    { date: '2026-12-02', meal: 'dinner', recipe: { name: 'Turkey Chili', time: '45 min' } },
    { date: '2026-12-03', meal: 'dinner', recipe: { name: 'Rice Bowl', time: '' } },
  ] };
  assert.equal(mp.dinnerTonight(plan, WED), 'Dinner tonight: Turkey Chili (45 min)');
  assert.equal(mp.dinnerTonight(plan, new Date(2026, 11, 9)), '');
  assert.equal(mp.dinnerTonight(null, WED), '');
  const ok = (value) => ({ ok: true, value });
  const brief = { date: '2026-12-02', gmail: ok({ items: [] }), google: ok([]), outlookMail: ok([]), outlookMeetings: ok([]), monday: ok({ tasks: [] }), arriving: null, dinner: ok(mp.dinnerTonight(plan, WED)) };
  assert.match(formatBrief(brief), /Dinner tonight: Turkey Chili \(45 min\)/);
  assert.doesNotMatch(formatBrief({ ...brief, dinner: ok('') }), /Dinner tonight/);
});

test('the plan file: written, read back, previous kept; a corrupt file means no plan', () => {
  const file = tmpFile();
  const store = mp.createPlanStore(file);
  assert.deepEqual(store.read(), { current: null, previous: null });
  const one = { createdAt: 'a', start: '2026-12-02', slots: [{ date: '2026-12-02', meal: 'dinner', recipe: null }] };
  const two = { ...one, createdAt: 'b' };
  store.save(one);
  store.save(two);
  assert.deepEqual(store.read(), { current: two, previous: one });
  fs.writeFileSync(file, '{ not json');
  assert.deepEqual(store.read(), { current: null, previous: null });
  fs.writeFileSync(file, JSON.stringify({ current: { start: 5, slots: 'x' }, previous: null }));
  assert.deepEqual(store.read(), { current: null, previous: null });
});

test('create refuses too few dish ideas; show finds a day; the tools are exposed', async () => {
  const { ctx } = ctxFor();
  await assert.rejects(foodTools.meal_plan_create.run({ days: 3, dishes: ['chili'] }, ctx), /at least 3 dish ideas/);
  await assert.rejects(foodTools.meal_plan_show.run({}, ctx), /no meal plan yet/);
  await foodTools.meal_plan_create.run({ days: 2, dishes: DISHES }, ctx);
  const day = await foodTools.meal_plan_show.run({ day: 'Thursday' }, ctx);
  assert.match(day, /Thursday dinner: Turkey Rice Bowl/);
  assert.doesNotMatch(day, /Wednesday dinner/);
  const names = TOOL_SPECS.map((t) => t.function.name);
  for (const n of ['meal_plan_create', 'meal_plan_show', 'meal_plan_swap', 'meal_plan_shopping']) assert.ok(names.includes(n), n);
});
