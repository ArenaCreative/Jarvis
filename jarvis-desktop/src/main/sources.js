'use strict';

// Links to what Jarvis referenced: the pages his web tools returned in a request, narrowed to
// the ones his answer actually mentions, shown as a "Sources" list under the reply (never read
// aloud). Only links shown this way can be opened from it (createSourceRegistry).

const MAX_SOURCES = 25; // every page found; a request rarely sees more than ~15
const FALLBACK_SOURCES = 3;
const MAX_TITLE = 120;
const MAX_REGISTERED = 300;
// Words too common to show that the answer used a particular page.
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'best', 'review', 'reviews',
  'guide', 'what', 'how', 'news', 'official', 'site', 'home', 'page', 'top', 'new', 'about', 'are', 'you', 'all']);

function cleanUrl(raw) {
  try {
    const url = new URL(String(raw).trim().replace(/[.,;:!?)\]]+$/, ''));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

const hostOf = (url) => new URL(url).hostname.replace(/^www\./, '');

/**
 * Pages a web tool returned. web_search text is "### Title\nSource: URL\nSummary: …" per result;
 * read_webpage is the page that was opened.
 * @returns {{ title: string, url: string, read?: boolean }[]}
 */
// Dropbox tools (and knowledge_search on Dropbox files) print "Link: https://www.dropbox.com/home…".
const DROPBOX_LINK = /^\s*Link:\s*(https:\/\/www\.dropbox\.com\/home\S*)/gm;
const LINK_TOOLS = new Set(['dropbox_search', 'dropbox_list_folder', 'dropbox_read_file', 'knowledge_search']);

/** A Dropbox link's title: the file (preview=) or the folder's last part. */
function dropboxTitle(url) {
  const u = new URL(url);
  const name = u.searchParams.get('preview') || decodeURIComponent(u.pathname.split('/').pop() || '') || 'Dropbox';
  return name.slice(0, MAX_TITLE);
}

// deliveries_list prints "Link: <carrier tracking page>" (money-tools.js); only these three fixed hosts count.
const TRACK_LINK = /^\s*Link:\s*(https:\/\/(?:www\.ups\.com\/track\?tracknum=|tools\.usps\.com\/go\/TrackConfirmAction\?tLabels=|www\.fedex\.com\/fedextrack\/\?trknbr=)\S*)/gm;

function trackTitle(url) {
  const u = new URL(url);
  const carrier = u.hostname === 'www.ups.com' ? 'UPS' : u.hostname === 'tools.usps.com' ? 'USPS' : 'FedEx';
  const number = u.searchParams.get('tracknum') || u.searchParams.get('tLabels') || u.searchParams.get('trknbr') || '';
  return `${carrier} tracking ${number}`.trim().slice(0, MAX_TITLE);
}

// Meal plan tools print "Link: <recipe url> — <recipe name>" (meal-plan.js formatPlan); the pages came from web search in this request.
const MEAL_LINK = /^\s*Link:\s*(https?:\/\/\S+)(?:\s+—\s+(.+))?$/gm;
const MEAL_TOOLS = new Set(['meal_plan_create', 'meal_plan_show', 'meal_plan_swap']);

function sourcesFromResult(name, args, result) {
  if (MEAL_TOOLS.has(name)) {
    return [...String(result).matchAll(MEAL_LINK)].map((m) => ({ url: cleanUrl(m[1]), title: (m[2] || '').trim().slice(0, MAX_TITLE) }))
      .filter((s) => s.url).map((s) => ({ ...s, title: s.title || hostOf(s.url) }));
  }
  if (name === 'deliveries_list') {
    return [...String(result).matchAll(TRACK_LINK)].map((m) => cleanUrl(m[1])).filter(Boolean).map((url) => ({ title: trackTitle(url), url }));
  }
  if (LINK_TOOLS.has(name)) {
    return [...String(result).matchAll(DROPBOX_LINK)].map((m) => cleanUrl(m[1])).filter(Boolean).map((url) => ({ title: dropboxTitle(url), url }));
  }
  if (name === 'read_webpage') {
    const url = cleanUrl(args?.url);
    return url && !/^Tool error|^Blocked/.test(String(result)) ? [{ title: hostOf(url), url, read: true }] : [];
  }
  if (name !== 'web_search') return [];
  const out = [];
  const blocks = String(result).split(/^###\s+/m).slice(1);
  for (const block of blocks) {
    const title = block.split('\n')[0].trim().slice(0, MAX_TITLE);
    const url = cleanUrl(block.match(/^Source:\s*(\S+)/m)?.[1]);
    if (url) out.push({ title: title || hostOf(url), url });
  }
  return out;
}

/** Distinctive words of a page: its site name and the longer words of its title. */
function markersOf(source) {
  const host = hostOf(source.url);
  const siteName = host.split('.').slice(-2, -1)[0] || host;
  const words = source.title.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 5 && !STOP_WORDS.has(w));
  return { host, siteName, words };
}

/**
 * Every page found in the request, once each: the ones the answer refers to first (pages
 * Jarvis opened, then search results whose site or title words appear in the answer), marked
 * `cited`; then the rest in search order. If none match, the first few count as cited.
 * @returns {{ title: string, url: string, site: string, cited: boolean }[]}
 */
function pickCited(sources, answer, max = MAX_SOURCES) {
  // One entry per link: an opened page keeps the title its search result had.
  const byUrl = new Map();
  for (const s of sources) {
    const seen = byUrl.get(s.url);
    byUrl.set(s.url, seen
      ? { ...seen, read: seen.read || s.read, title: seen.title !== hostOf(s.url) ? seen.title : s.title }
      : s);
  }
  const unique = [...byUrl.values()];
  if (!unique.length) return [];
  const text = String(answer).toLowerCase();
  const compact = text.replace(/[^a-z0-9]+/g, ''); // "Tom's Guide" → "tomsguide"
  const scored = unique.map((source, index) => {
    const { host, siteName, words } = markersOf(source);
    let score = source.read ? 3 : 0;
    if (text.includes(host) || (siteName.length >= 4 && compact.includes(siteName))) score += 2;
    score += Math.min(2, words.filter((w) => text.includes(w)).length);
    return { source, score, index };
  });
  // Pages he opened first, then search order (the search engine's ranking).
  const cited = scored.filter((s) => s.score >= 1).sort((a, b) => Number(Boolean(b.source.read)) - Number(Boolean(a.source.read)) || a.index - b.index);
  const chosen = cited.length ? cited : scored.slice(0, FALLBACK_SOURCES);
  const rest = scored.filter((s) => !chosen.includes(s));
  const entry = (cite) => ({ source }) => ({ title: source.title, url: source.url, site: hostOf(source.url), cited: cite });
  return [...chosen.map(entry(true)), ...rest.map(entry(false))].slice(0, max);
}

/** Links Jarvis showed as sources; the only ones the "open source" IPC will open. */
function createSourceRegistry(max = MAX_REGISTERED) {
  const urls = new Set();
  return {
    add(list) {
      for (const { url } of list) {
        urls.delete(url);
        urls.add(url);
      }
      while (urls.size > max) urls.delete(urls.values().next().value);
    },
    has: (url) => urls.has(cleanUrl(url)),
  };
}

module.exports = { sourcesFromResult, pickCited, createSourceRegistry };
