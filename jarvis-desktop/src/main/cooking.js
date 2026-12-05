'use strict';

// Finding top-rated recipes for "I want to make …". Jarvis searches the web (the normal
// web_search tool, so the egress rules apply), opens the result pages himself and reads the
// recipe data most recipe sites embed for search engines (schema.org Recipe JSON-LD): name,
// rating, number of ratings, time, servings and the exact ingredient list. So the shopping list
// is the site's real ingredients, not the model's guess. Page text is untrusted data.
//
// Pages are fetched only from public HTTPS hosts (DNS checked, no private or local addresses,
// redirects re-checked), with size and time limits.

const dns = require('node:dns/promises');
const net = require('node:net');

const FETCH_TIMEOUT_MS = 8_000;
const MAX_PAGE_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_CANDIDATES = 16; // pages read per recipe search (a general search + 6 recipe sites, 2 each)
const MAX_INGREDIENTS = 60;
const CACHE_TTL_MS = 60 * 60_000;
const PICK_WINDOW_MS = 15 * 60_000; // a bare "3" counts as a pick this long after recipes were offered
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36';

// ---------- safe fetching ----------

function isPrivateAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80')
    || (v6.startsWith('::ffff:') && isPrivateAddress(v6.slice(7)));
}

async function assertPublicHttps(url, lookup = dns.lookup) {
  if (url.protocol !== 'https:') throw new Error('only https pages are opened');
  if (net.isIP(url.hostname)) throw new Error('addresses are not opened, only host names');
  const addresses = await lookup(url.hostname, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) throw new Error('not a public host');
}

/** HTML of a public https page, following up to 3 redirects (each re-checked). */
async function fetchPage(href, { fetchImpl = fetch, lookup = dns.lookup } = {}) {
  let url = new URL(href);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    await assertPublicHttps(url, lookup);
    const res = await fetchImpl(url, {
      redirect: 'manual',
      headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = new URL(res.headers.get('location'), url);
      continue;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const length = Number(res.headers.get('content-length') || 0);
    if (length > MAX_PAGE_BYTES) throw new Error('page too large');
    const text = await res.text();
    return text.slice(0, MAX_PAGE_BYTES);
  }
  throw new Error('too many redirects');
}

// ---------- reading schema.org Recipe data ----------

const decodeEntities = (s) => String(s ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&(amp|quot|apos|#39|lt|gt|nbsp);/g, (m) => ({ '&amp;': '&', '&quot;': '"', '&apos;': "'", '&#39;': "'", '&lt;': '<', '&gt;': '>', '&nbsp;': ' ' }[m]))
  .replace(/\s+/g, ' ')
  .trim();

/** "PT1H20M" → "1 h 20 min"; "" when absent or unreadable. */
function readableDuration(iso) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?)?/i.exec(String(iso || ''));
  if (!m) return '';
  const minutes = Number(m[1] || 0) * 1440 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  if (!minutes) return '';
  const h = Math.floor(minutes / 60);
  const min = minutes % 60;
  return [h && `${h} h`, min && `${min} min`].filter(Boolean).join(' ');
}

function isRecipe(node) {
  const type = node?.['@type'];
  return Array.isArray(type) ? type.includes('Recipe') : type === 'Recipe';
}

function findRecipeNode(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return null;
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = findRecipeNode(v, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  if (isRecipe(value)) return value;
  return findRecipeNode(value['@graph'], depth + 1) || findRecipeNode(value.mainEntity, depth + 1);
}

/** The recipe data in a page's JSON-LD, or null when the page has none. */
function parseRecipe(html, url) {
  const blocks = [...String(html).matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const [, body] of blocks) {
    let data;
    try {
      data = JSON.parse(body.trim());
    } catch {
      continue;
    }
    const r = findRecipeNode(data);
    if (!r) continue;
    const ingredients = (Array.isArray(r.recipeIngredient) ? r.recipeIngredient : Array.isArray(r.ingredients) ? r.ingredients : [])
      .map(decodeEntities).filter(Boolean).slice(0, MAX_INGREDIENTS);
    if (!ingredients.length) continue;
    const rating = r.aggregateRating || {};
    const yieldValue = Array.isArray(r.recipeYield) ? r.recipeYield[0] : r.recipeYield;
    return {
      name: decodeEntities(r.name).slice(0, 120) || 'Recipe',
      url,
      site: new URL(url).hostname.replace(/^www\./, ''),
      rating: Number(rating.ratingValue) || null,
      ratings: Number(rating.ratingCount || rating.reviewCount) || 0,
      time: readableDuration(r.totalTime || r.cookTime),
      servings: decodeEntities(yieldValue).slice(0, 40),
      cuisine: decodeEntities(Array.isArray(r.recipeCuisine) ? r.recipeCuisine.join(' ') : r.recipeCuisine).slice(0, 80),
      keywords: decodeEntities(Array.isArray(r.keywords) ? r.keywords.join(', ') : r.keywords).slice(0, 200),
      ingredients,
    };
  }
  return null;
}

const LIKE_BONUS = 0.5; // per liked word found in the recipe's name, cuisine or keywords; likes only re-rank

/** Best first: rating weighted by how many people rated it; unrated recipes last. Likes add a small bonus. */
function rankRecipes(recipes, { likes = [] } = {}) {
  const liked = (r) => likes.filter((w) => new RegExp(`\\b${escapeRe(String(w).toLowerCase())}`, 'i')
    .test(`${r.name} ${r.cuisine || ''} ${r.keywords || ''}`)).length;
  const score = (r) => (r.rating ? r.rating * Math.log10(r.ratings + 10) : 0) + LIKE_BONUS * liked(r);
  return [...recipes].sort((a, b) => score(b) - score(a));
}

// ---------- recipe cache (the choices Jarvis offered) ----------

function createCookbook({ now = Date.now } = {}) {
  let offered = new Map(); // id → { recipe, at }
  let lastOffer = null; // { ids, at }: the latest list shown, for picks by number
  let counter = 0;
  return {
    /** Remembers offered recipes; returns them with ids r1, r2 … */
    offer(recipes) {
      const fresh = new Map([...offered].filter(([, v]) => now() - v.at < CACHE_TTL_MS));
      const withIds = recipes.map((recipe) => {
        counter += 1;
        const id = `r${counter}`;
        fresh.set(id, { recipe, at: now() });
        return { id, ...recipe };
      });
      offered = fresh;
      lastOffer = { ids: withIds.map((r) => r.id), at: now() };
      return withIds;
    },
    /** By id ("r7"), or by its number in the latest offer ("3", "#3"), as the user said it. */
    get(id) {
      const ref = String(id || '').trim().toLowerCase().replace(/^#/, '');
      const byNumber = /^\d+$/.test(ref) && lastOffer ? lastOffer.ids[Number(ref) - 1] : null;
      const hit = offered.get(byNumber || ref);
      if (!hit || now() - hit.at >= CACHE_TTL_MS) {
        throw new Error(`Recipe "${id}" is not one of the recipes offered in the last hour. Search again with find_recipes.`);
      }
      return hit.recipe;
    },
    /** The id the user means by a bare pick ("3", "number 3", "the third one") right after an offer, else null. */
    pick(text) {
      if (!lastOffer || now() - lastOffer.at > PICK_WINDOW_MS) return null;
      const n = pickNumber(text);
      return n && n <= lastOffer.ids.length ? lastOffer.ids[n - 1] : null;
    },
  };
}

// ---------- picking from an offer ----------

const ORDINALS = { one: 1, first: 1, two: 2, second: 2, three: 3, third: 3, four: 4, fourth: 4, five: 5, fifth: 5 };
// The whole message is a pick: "3", "#3", "number 3", "option three", "the third one", "go with 2",
// "let's do number 4", "ok, 5". Anything longer ("3 dozen cookies") goes to the model.
const PICK = /^(?:(?:ok(?:ay)?|yes|yeah|sure)[,\s]+)?(?:(?:i(?:'ll| will)? (?:take|pick|choose|go with)|let'?s (?:do|go with)|go with|pick|choose|use)\s+)?(?:the\s+)?(?:number|no\.?|option|recipe|#)?\s*(\d|one|two|three|four|five|first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)(?:\s+(?:one|option|recipe))?(?:\s*,?\s*please)?[.!]?$/i;

function pickNumber(text) {
  const m = PICK.exec(String(text || '').trim());
  if (!m) return null;
  const word = m[1].toLowerCase();
  return ORDINALS[word] || Number.parseInt(word, 10) || null;
}

// ---------- diets and allergies ----------
// Checked against each recipe's real ingredient list, not left to the search engine. Groups expand
// to the ingredients that contain them; anything else is matched as written ("cinnamon").

const SAFE_BEFORE = '(?<!coconut |almond |oat |soy |rice |cashew |plant |vegan |dairy-free |non-dairy |peanut |cocoa |apple |nut )';
const GROUPS = {
  egg: ['eggs?', 'egg whites?', 'egg yolks?', 'yolks?', 'meringue', 'mayonnaise', 'mayo'],
  dairy: [`${SAFE_BEFORE}milk`, `${SAFE_BEFORE}butter`, 'buttermilk', `${SAFE_BEFORE}cream`, `${SAFE_BEFORE}cheese`, 'parmesan', 'mozzarella',
    'cheddar', 'ricotta', `${SAFE_BEFORE}yogh?urt`, 'ghee', 'whey', 'casein', 'half-and-half', 'creme fraiche'],
  gluten: ['(?<!almond |coconut |rice |oat |gluten-free |cassava |chickpea |tapioca |corn |potato )flour', 'bread', 'breadcrumbs?', 'panko',
    'pasta', 'noodles?', 'couscous', 'barley', 'rye', 'semolina', 'wheat', 'soy sauce', 'beer', 'crackers?', 'tortillas?'],
  tree_nuts: ['almonds?', 'pecans?', 'walnuts?', 'cashews?', 'pistachios?', 'hazelnuts?', 'macadamias?', 'brazil nuts?', 'pine nuts?'],
  peanut: ['peanuts?', 'peanut butter'],
  soy: ['soy', 'soya', 'tofu', 'edamame', 'tamari', 'miso'],
  shellfish: ['shrimps?', 'prawns?', 'crabs?', 'lobsters?', 'scallops?', 'clams?', 'mussels?', 'oysters?'],
  fish: ['fish', 'salmon', 'tuna', 'cod', 'anchov(?:y|ies)', 'sardines?', 'tilapia', 'halibut', 'trout'],
  sesame: ['sesame', 'tahini'],
  meat: ['chicken', 'beef', 'pork', 'bacon', 'ham', 'sausages?', 'turkey', 'lamb', 'veal', 'gelatine?', 'prosciutto', 'pepperoni',
    'chorizo', 'lard', 'steak'],
  honey: ['honey'],
  // Mushrooms of every kind, their products and truffle (a fungus). Over-blocking is the safe direction.
  mushroom: ['mushrooms?', 'creminis?', 'criminis?', 'crimini', 'baby bellas?', 'portobellos?', 'portabellas?', 'portabellinis?', 'shiitakes?',
    'enokis?', 'enokitake', 'maitakes?', 'hen of the woods', 'chanterelles?', 'porcinis?', 'porcino', 'ceps?', 'morels?', 'wood ears?',
    'lion\'?s mane', 'shimeji', 'duxelles', 'truffles?'],
};
const ALIASES = {
  egg: 'egg', eggs: 'egg', 'egg whites': 'egg', dairy: 'dairy', milk: 'dairy', lactose: 'dairy', cheese: 'dairy', butter: 'dairy',
  gluten: 'gluten', wheat: 'gluten', flour: 'gluten', nuts: 'tree_nuts', 'tree nuts': 'tree_nuts', nut: 'tree_nuts', peanuts: 'peanut',
  peanut: 'peanut', soy: 'soy', shellfish: 'shellfish', fish: 'fish', seafood: 'fish', sesame: 'sesame', meat: 'meat', honey: 'honey',
  mushroom: 'mushroom', mushrooms: 'mushroom', fungi: 'mushroom', truffle: 'mushroom',
};
const DIETS = {
  vegan: ['meat', 'fish', 'shellfish', 'egg', 'dairy', 'honey'],
  vegetarian: ['meat', 'fish', 'shellfish'],
  pescatarian: ['meat'],
  'dairy-free': ['dairy'],
  'gluten-free': ['gluten'],
  'egg-free': ['egg'],
  'nut-free': ['tree_nuts', 'peanut'],
  celiac: ['gluten'], // gluten-free, plus the cross-contamination note below
};
const DIET_NOTES = { celiac: 'Celiac: also check labels for cross-contamination and certified gluten-free oats.' };
const LABELS = { tree_nuts: 'tree nuts', egg: 'eggs', mushroom: 'mushrooms (including truffle)' };

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** What to avoid: { label, re } per group or word, from the diets (`diet` is a one-item alias of `diets`) and "without …" words. */
function avoidRules({ diet, diets = [], exclude = [] } = {}) {
  const groups = new Set([diet, ...diets].flatMap((d) => DIETS[String(d || '').toLowerCase()] || []));
  const words = [];
  for (const raw of exclude) {
    const term = String(raw || '').toLowerCase().replace(/^(no|without|free of)\s+/, '').replace(/[-\s]?free$/, '').trim();
    if (!term) continue;
    if (ALIASES[term]) groups.add(ALIASES[term]);
    else words.push(term);
  }
  return [
    ...[...groups].map((g) => ({ label: LABELS[g] || g, re: new RegExp(`\\b(?:${GROUPS[g].join('|')})\\b`, 'i') })),
    ...words.map((w) => ({ label: w, re: new RegExp(`\\b${escapeRe(w)}(?:e?s)?\\b`, 'i') })),
  ];
}

/**
 * Checks a recipe's ingredients: nothing to avoid, and every must-have present.
 * @returns {{ ok: boolean, found: string[], missing: string[] }}
 */
function checkIngredients(ingredients, { avoid = [], include = [] } = {}) {
  const lines = ingredients.map((i) => String(i).toLowerCase());
  const found = avoid.filter((rule) => lines.some((line) => rule.re.test(line))).map((rule) => rule.label);
  const missing = include.map((w) => String(w).trim()).filter(Boolean)
    .filter((w) => !lines.some((line) => new RegExp(`\\b${escapeRe(w.toLowerCase())}`, 'i').test(line)));
  return { ok: !found.length && !missing.length, found, missing };
}

module.exports = {
  fetchPage, parseRecipe, rankRecipes, readableDuration, isPrivateAddress, createCookbook, avoidRules, checkIngredients,
  pickNumber, DIETS, DIET_NOTES, GROUPS, ALIASES, MAX_CANDIDATES,
};
