'use strict';

// The saved food profile and temporary rule periods (food-profile.js), as tools:
//   food_profile          what is saved and what applies today (read-only)
//   food_profile_update   add / remove allergies, dislikes, likes or set the standing diet (one card per call)
//   food_period_set       temporary rules for a date range ("my friend is celiac, here Dec 10 to 14")
//   food_period_end       end a period today (a card too: it relaxes the rules)
// Every change is an approval card with Undo: a wrong allergy entry is a safety problem. find_recipes
// (shopping-tools.js) applies the rules by itself; the model has no parameter that switches them off.
// food_profile is NOT in egress PRIVATE_TOOLS: these are food words that go into recipe searches
// anyway, and marking it private would block the find_recipes call that usually follows.

const { DIETS, DIET_NOTES, ALIASES } = require('./cooking');
const {
  describeProfile, describeRange, updateProfile, makePeriod, addPeriod, removePeriod, restorePeriod, findPeriodToEnd, endPeriod,
  labelNotes, dietText, ruleName, isoOf, parseRange,
} = require('./food-profile');
const { searchRecipes } = require('./shopping-tools');
const mealPlan = require('./meal-plan');

const KINDS = ['allergy', 'diet', 'dislike', 'like'];
const MUSHROOM_DETAIL = 'Mushrooms of every kind, mushroom soups, stocks and powders, and truffle all count.';

const andList = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const nowOf = (ctx) => (ctx.now ? ctx.now() : new Date());
const needStore = (ctx) => {
  if (!ctx.foodProfile) throw new Error('The food profile is not available.');
  return ctx.foodProfile;
};

/** { title, details } of the approval card for one profile change. */
function updateCard({ op, kind, changed, previous }) {
  const names = changed.map((w) => (kind === 'allergy' || kind === 'dislike' ? ruleName(w) : w));
  const list = andList(names);
  const many = changed.length > 1;
  const hasMushroom = kind === 'allergy' && changed.some((w) => ALIASES[w] === 'mushroom');
  const notes = kind === 'allergy' ? labelNotes({ exclude: changed, allergy: true }) : [];
  const extra = [...(hasMushroom ? [MUSHROOM_DETAIL] : []), ...notes];
  if (kind === 'diet') {
    if (op === 'remove') return { title: `Remove your standing diet (${previous})?`, details: ['Recipes will no longer be checked for it.'] };
    const extraNote = DIET_NOTES[changed[0]] ? [DIET_NOTES[changed[0]]] : [];
    return {
      title: `Set your standing diet to ${changed[0]}?`,
      details: [`Every recipe will be checked: ${dietText(changed[0])}.`, ...(previous ? [`This replaces ${previous}.`] : []), ...extraNote],
    };
  }
  if (kind === 'allergy') {
    return op === 'add'
      ? { title: `Add ${list} to your allergies?`, details: [`Every recipe will be checked for ${list} and products that contain ${many ? 'them' : 'it'}.`, ...extra] }
      : { title: `Remove the ${list} ${many ? 'allergies' : 'allergy'}?`, details: [`Recipes will no longer be checked for ${list}.`, 'This turns an allergy check off. Say so only if it is really gone.'] };
  }
  if (kind === 'dislike') {
    return op === 'add'
      ? { title: `Add ${list} to the foods you dislike?`, details: ['Recipes that contain it are left out.'] }
      : { title: `Remove ${list} from the foods you dislike?`, details: ['Recipes that contain it can be offered again.'] };
  }
  return op === 'add'
    ? { title: `Add ${list} to the foods you like?`, details: ['Matching recipes rank higher. None is left out because of a like.'] }
    : { title: `Remove ${list} from the foods you like?`, details: [] };
}

const phrase = (p) => [...p.diets.map((d) => (d === 'celiac' ? 'celiac (no gluten)' : d)), ...p.exclude.map((e) => `no ${ruleName(e)}`), ...p.include.map((w) => `with ${w}`)];

const foodTools = {
  food_profile: {
    label: () => 'Reading your food profile',
    spec: {
      description: 'The user\'s saved food profile: allergies, standing diet, dislikes, likes and temporary periods, plus the rules in force today. '
        + 'Use for "what are my food restrictions?". find_recipes already applies all of it; no need to call this before a search.',
      parameters: { type: 'object', properties: {} },
    },
    run: async (_a, ctx) => describeProfile(needStore(ctx).read(), nowOf(ctx)),
  },
  food_profile_update: {
    label: () => 'Preparing a food profile change',
    spec: {
      description: 'Add or remove an allergy, the standing diet, a dislike or a like ("I\'m allergic to mushrooms", "I don\'t like cilantro", '
        + '"I\'m vegetarian now", "I love spicy food"). Shows ONE approval card; nothing changes before the user approves. Several items in one '
        + 'request go in ONE call: value as an array. A diet add replaces the old diet. Allergies and dislikes are always excluded from recipe searches; likes only rank.',
      parameters: {
        type: 'object',
        properties: {
          op: { type: 'string', enum: ['add', 'remove'] },
          kind: { type: 'string', enum: KINDS },
          value: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }], description: 'The word(s), e.g. "peanuts" or ["shellfish", "sesame"]. For a diet: one of ' + Object.keys(DIETS).join(', ') + '. Not needed to remove the diet.' },
        },
        required: ['op', 'kind'],
      },
    },
    run: async (a, ctx) => {
      const store = needStore(ctx);
      const op = String(a.op || '').toLowerCase();
      const kind = String(a.kind || '').toLowerCase();
      if (!KINDS.includes(kind)) throw new Error('kind must be allergy, diet, dislike or like.');
      const values = Array.isArray(a.value) ? a.value.slice(0, 10) : [a.value];
      const plan = updateProfile(store.read(), { op, kind, values });
      if (!plan.changed.length) return kind === 'diet' ? `Your standing diet is already ${plan.profile.diet}. Nothing to change.` : 'Already saved. Nothing to change.';
      const card = updateCard({ op, kind, changed: plan.changed, previous: plan.previous });
      ctx.proposeAction({
        heading: 'Food profile',
        title: card.title,
        details: card.details,
        confirmLabel: op === 'add' ? 'Save' : 'Remove',
        execute: async () => {
          const done = store.update((p) => updateProfile(p, { op, kind, values: plan.changed, lenient: true }));
          const inverse = { op: op === 'add' ? 'remove' : 'add', kind, values: plan.changed, lenient: true };
          return {
            doneTitle: `${op === 'add' ? 'Saved' : 'Removed'}: ${plan.changed.join(', ')}`,
            spoken: op === 'add' ? 'Saved.' : 'Removed.',
            memory: `(Food profile: ${op === 'add' ? 'added' : 'removed'} ${plan.changed.join(', ')} ${kind === 'diet' ? 'as the standing diet' : `${op === 'add' ? 'to' : 'from'} ${kind === 'like' ? 'likes' : kind === 'dislike' ? 'dislikes' : 'allergies'}`})`,
            undo: async () => {
              if (kind === 'diet') {
                store.update((p) => updateProfile(p, done.previous ? { op: 'add', kind, values: [done.previous] } : { op: 'remove', kind, lenient: true }));
              } else {
                store.update((p) => updateProfile(p, inverse));
              }
            },
            undoneTitle: 'Food profile change undone',
          };
        },
      });
      return 'Showed the food profile card. Nothing changes until the user approves.';
    },
  },
  food_period_set: {
    label: (a) => `Preparing temporary food rules${a.label ? ` for "${String(a.label).slice(0, 30)}"` : ''}`,
    spec: {
      description: 'Temporary food rules for a date range, e.g. "my friend is celiac, she is here Dec 10 to 14" → label "Friend in town", when "Dec 10 to 14", diets ["celiac"]. '
        + 'Every recipe search that day (find_recipes) follows them, on top of the saved profile; allergies never switch off. Shows an approval card. '
        + 'when = the user\'s own words (this week, next week, this weekend, until Friday, Dec 10 to 14, for 5 days, tomorrow); at most 60 days. '
        + 'An overlapping period with the same label is replaced.',
      parameters: {
        type: 'object',
        properties: {
          label: { type: 'string', description: 'A short name, e.g. "Friend in town".' },
          when: { type: 'string', description: 'The dates, in the user\'s words.' },
          diets: { type: 'array', items: { type: 'string', enum: Object.keys(DIETS) }, description: 'Diets in force during the period.' },
          exclude: { type: 'array', items: { type: 'string' }, description: 'Ingredients to avoid during the period.' },
          include: { type: 'array', items: { type: 'string' }, description: 'Ingredients every recipe must contain during the period.' },
          note: { type: 'string', description: 'Why, e.g. "celiac".' },
        },
        required: ['label', 'when'],
      },
    },
    run: async (a, ctx) => {
      const store = needStore(ctx);
      const now = nowOf(ctx);
      const period = makePeriod(a, now);
      const { replaced } = addPeriod(store.read(), period);
      const rules = phrase(period);
      const when = describeRange(period.from, period.to);
      ctx.proposeAction({
        heading: 'Food profile',
        title: `For "${period.label}", ${when}: every recipe ${rules.join(', ')}${period.note ? ` (${period.note})` : ''}.`,
        details: [
          ...(replaced ? [`Replaces your earlier "${replaced.label}" period (${describeRange(replaced.from, replaced.to)}).`] : []),
          'Your allergies stay on during this period.',
          ...labelNotes({ diets: period.diets, exclude: period.exclude }),
        ],
        confirmLabel: 'Save',
        execute: async () => {
          const done = store.update((p) => ({ ...addPeriod(p, period) }));
          return {
            doneTitle: `Saved "${period.label}", ${when}`,
            spoken: 'Saved.',
            memory: `(Food profile: temporary rules "${period.label}", ${when}: ${rules.join(', ')})`,
            undo: async () => {
              store.update((p) => ({ profile: done.replaced ? restorePeriod(removePeriod(p, period.id), done.replaced) : removePeriod(p, period.id) }));
            },
            undoneTitle: `Removed "${period.label}"`,
          };
        },
      });
      return 'Showed the temporary rules card. Nothing changes until the user approves.';
    },
  },
  food_period_end: {
    label: () => 'Preparing to end temporary food rules',
    spec: {
      description: 'End a temporary food period today ("my friend left", "ignore the gluten-free thing from now on"). With no label it ends the newest period in force. '
        + 'Shows an approval card because it relaxes the rules. This is the ONLY way to stop a temporary rule; allergies are changed with food_profile_update.',
      parameters: { type: 'object', properties: { label: { type: 'string', description: 'The period\'s name, if the user named it.' } } },
    },
    run: async (a, ctx) => {
      const store = needStore(ctx);
      const today = nowOf(ctx);
      const period = findPeriodToEnd(store.read(), a.label, today);
      if (!period) return a.label ? `No current or coming temporary period matches "${a.label}".` : 'There is no current or coming temporary period to end.';
      const started = period.from <= isoOf(today);
      ctx.proposeAction({
        heading: 'Food profile',
        title: `End "${period.label}" today?`,
        details: [
          `Recipes will no longer be checked for: ${phrase(period).join(', ')}${started ? ' from today on' : ''}.`,
          ...(started ? [] : [`It had not started yet (${describeRange(period.from, period.to)}); it will be removed.`]),
        ],
        confirmLabel: 'End it',
        execute: async () => {
          store.update((p) => ({ profile: endPeriod(p, period, today) }));
          return {
            doneTitle: `Ended "${period.label}"`,
            spoken: 'Ended.',
            memory: `(Food profile: ended the temporary rules "${period.label}")`,
            undo: async () => { store.update((p) => ({ profile: restorePeriod(p, period) })); },
            undoneTitle: `Restored "${period.label}"`,
          };
        },
      });
      return 'Showed the card. The rules stay on until the user approves.';
    },
  },
};

// ---------- meal plans (meal-plan.js) ----------

const needPlanStore = (ctx) => {
  if (!ctx.mealPlan) throw new Error('Meal plans are not available.');
  return ctx.mealPlan;
};
const currentPlan = (ctx) => {
  const plan = needPlanStore(ctx).read().current;
  if (!plan) throw new Error('There is no meal plan yet. Offer to make one with meal_plan_create.');
  return plan;
};
/** The shared recipe pipeline for one dish on one plan date: that date's rules apply, in code. */
const searcher = (ctx) => (dish, iso) => searchRecipes({ dish, forDate: mealPlan.dateOf(iso) }, ctx);
// Last plan's recipes are not repeated: when creating, that is the stored current plan (about to be replaced); when swapping, the stored previous one.
const previousUrls = (ctx, which) => (needPlanStore(ctx).read()[which]?.slots || []).map((s) => s.recipe?.url).filter(Boolean);
const wordsOf = (v, n) => mealPlan.clean(v, n);
const slotIndex = (plan, a, ctx) => {
  const index = mealPlan.findSlot(plan, a.day, String(a.meal || '').toLowerCase(), nowOf(ctx), parseRange);
  if (index < 0) throw new Error(`No slot for "${wordsOf(a.day, 40)}" in the plan (${mealPlan.planTitle(plan)}).`);
  return index;
};

const mealTools = {
  meal_plan_create: {
    label: (a) => `Planning ${Math.min(Math.max(Number(a.days) || 7, 1), 7)} days of meals`,
    spec: {
      description: 'Plan meals for several days ("plan dinners for next week, I want turkey"). YOU give dish IDEAS in dishes: one per slot (days x meals, in date order) plus 3 spares. '
        + 'CODE finds a real recipe per slot and checks it against the rules of that day; a slot stays empty rather than relax a rule. Slow (~3 s per slot). Present it day by day; name empty slots.',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 7 },
          start: { type: 'string', description: 'First day, user words. Default today.' },
          meals: { type: 'array', items: { type: 'string', enum: mealPlan.MEALS } },
          wants: { type: 'string', description: 'What they want, e.g. turkey.' },
          dishes: { type: 'array', items: { type: 'string' } },
        },
        required: ['dishes'],
      },
    },
    run: async (a, ctx) => {
      const store = needPlanStore(ctx);
      const now = nowOf(ctx);
      const days = Math.min(Math.max(Math.trunc(Number(a.days)) || mealPlan.MAX_DAYS, 1), mealPlan.MAX_DAYS);
      const start = String(a.start || '').trim() ? isoOf(parseRange(a.start, now).from) : isoOf(now); // unreadable words throw: Jarvis asks
      const meals = (Array.isArray(a.meals) ? a.meals : []).map((m) => String(m).toLowerCase()).filter((m) => mealPlan.MEALS.includes(m));
      const slots = mealPlan.slotList({ start, days, meals: meals.length ? meals : ['dinner'] });
      const dishes = [...new Set((Array.isArray(a.dishes) ? a.dishes : []).map((d) => wordsOf(d, 80)).filter(Boolean))].slice(0, 30);
      if (dishes.length < slots.length) throw new Error(`Give at least ${slots.length} dish ideas (one per slot, plus 3 spares); got ${dishes.length}.`);
      const { slots: filled, notes } = await mealPlan.planMeals({
        slots, dishes, search: searcher(ctx), avoidUrls: previousUrls(ctx, 'current'), progress: (label) => ctx.progress?.(label), signal: ctx.signal,
      });
      const plan = { createdAt: now.toISOString(), start, wants: wordsOf(a.wants, 200), notes, slots: filled };
      store.save(plan);
      ctx.showMealPlan?.(mealPlan.cardOf(plan));
      return mealPlan.formatPlan(plan);
    },
  },
  meal_plan_show: {
    label: () => 'Reading the meal plan',
    spec: {
      description: 'The current meal plan, or one day of it ("what\'s for dinner Thursday?", "what\'s the plan?"). Local data, no search.',
      parameters: {
        type: 'object',
        properties: {
          day: { type: 'string' },
          meal: { type: 'string', enum: mealPlan.MEALS },
        },
      },
    },
    run: async (a, ctx) => {
      const plan = currentPlan(ctx);
      if (!String(a.day || '').trim()) {
        ctx.showMealPlan?.(mealPlan.cardOf(plan));
        return mealPlan.formatPlan(plan);
      }
      return mealPlan.formatPlan(plan, { only: [slotIndex(plan, a, ctx)] });
    },
  },
  meal_plan_swap: {
    label: (a) => `Swapping ${String(a.day || 'a meal').slice(0, 30)} in the meal plan`,
    spec: {
      description: 'Change one meal in the plan ("swap Wednesday for something with salmon"). YOU give the new dish idea in dish. CODE finds a real recipe '
        + 'with that day\'s rules and no repeat. No card (local data); say what changed. If nothing fits, the old meal stays and the reason is returned.',
      parameters: {
        type: 'object',
        properties: {
          day: { type: 'string', description: 'The day in the user\'s words.' },
          meal: { type: 'string', enum: mealPlan.MEALS, description: 'Default dinner.' },
          dish: { type: 'string', description: 'The new dish idea, e.g. "salmon with lemon rice".' },
        },
        required: ['day', 'dish'],
      },
    },
    run: async (a, ctx) => {
      const plan = currentPlan(ctx);
      const dish = wordsOf(a.dish, 80);
      if (!dish) throw new Error('Say what dish to swap in.');
      const index = slotIndex(plan, a, ctx);
      const before = plan.slots[index];
      const result = await mealPlan.swapSlot({ plan, index, dish, search: searcher(ctx), avoidUrls: previousUrls(ctx, 'previous') });
      if (!result.changed) return `Nothing was changed: ${result.reason}. The ${mealPlan.slotName(before)} stays ${before.recipe ? before.recipe.name : 'empty'}.`;
      needPlanStore(ctx).replace(result.plan);
      ctx.showMealPlan?.(mealPlan.cardOf(result.plan));
      return `Changed ${mealPlan.slotName(before)} from ${before.recipe ? before.recipe.name : 'nothing'}.\n${mealPlan.formatPlan(result.plan, { only: [index] })}`;
    },
  },
  meal_plan_shopping: {
    label: () => 'Preparing a shopping list for the meal plan',
    spec: {
      description: 'A shopping list for the current meal plan\'s recipes (shows the usual Google Tasks card). The same ingredient from several recipes is listed once, '
        + 'with the first recipe\'s amount. A list over 100 items is split in parts; only ONE card per request, so ask for the next part after the user answers.',
      parameters: {
        type: 'object',
        properties: {
          days: { type: 'integer', minimum: 1, maximum: 7, description: 'Only the first N days of the plan. Default all.' },
          part: { type: 'integer', minimum: 1, description: 'Which part of a split list. Default 1.' },
        },
      },
    },
    run: async (a, ctx) => {
      const plan = currentPlan(ctx);
      const days = Math.trunc(Number(a.days)) || 0;
      const items = mealPlan.shoppingItems(plan, days > 0 ? mealPlan.plusDays(plan.start, days - 1) : undefined);
      if (!items.length) return 'The plan has no recipes with ingredients to shop for.';
      const lists = mealPlan.splitLists(items);
      const part = Math.min(Math.max(Math.trunc(Number(a.part)) || 1, 1), lists.length);
      const title = `${mealPlan.planTitle(plan)}${lists.length > 1 ? ` (part ${part} of ${lists.length})` : ''}`;
      const { result } = await ctx.callTool('shopping_list_create', { title, items: lists[part - 1] });
      const more = lists.length > 1
        ? ` The plan has ${items.length} ingredients, over the 100-item list limit, so it is split into ${lists.length} lists; this is part ${part}.`
          + `${part < lists.length ? ` After the user answers the card, call meal_plan_shopping with part ${part + 1}.` : ''}`
        : '';
      return `${result}${more}`;
    },
  },
};

module.exports = { foodTools: { ...foodTools, ...mealTools } };
