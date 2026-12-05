import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sourcesFromResult, pickCited, createSourceRegistry } = require('../src/main/sources.js');

const SEARCH = [
  '### The 3 Best Standing Desks in 2026 | Reviews by Wirecutter',
  'Source: https://www.nytimes.com/wirecutter/reviews/best-standing-desk/',
  'Summary: The Uplift V3 Standing Desk offers the best combination of features.',
  '',
  '### Uplift V3 Standing Desk review - Tom\'s Guide',
  'Source: https://www.tomsguide.com/reviews/uplift-v3',
  'Summary: Sturdy and customizable.',
  '',
  '### Standing desk deals today',
  'Source: https://deals.example.com/desks',
  'Summary: Sales.',
].join('\n');

test('search results and opened pages become sources', () => {
  const found = sourcesFromResult('web_search', { query: 'desks' }, SEARCH);
  assert.deepEqual(found.map((s) => s.url), [
    'https://www.nytimes.com/wirecutter/reviews/best-standing-desk/',
    'https://www.tomsguide.com/reviews/uplift-v3',
    'https://deals.example.com/desks',
  ]);
  assert.equal(found[0].title, 'The 3 Best Standing Desks in 2026 | Reviews by Wirecutter');
  assert.deepEqual(sourcesFromResult('read_webpage', { url: 'https://example.org/a#top' }, 'page text'),
    [{ title: 'example.org', url: 'https://example.org/a', read: true }]);
  assert.deepEqual(sourcesFromResult('read_webpage', { url: 'https://example.org/a' }, 'Blocked: nope'), []);
  assert.deepEqual(sourcesFromResult('get_weather', {}, 'Source: https://x.example/'), []);
  assert.deepEqual(sourcesFromResult('web_search', {}, '### Bad\nSource: javascript:alert(1)\n'), []);
});

test('every page is listed once; the ones the answer cites come first and are marked', () => {
  const found = sourcesFromResult('web_search', {}, SEARCH);
  const links = pickCited([...found, ...found], 'According to Wirecutter, the Uplift V3 is the top pick. Tom\'s Guide agrees.');
  assert.deepEqual(links.map((s) => `${s.site}:${s.cited}`), ['nytimes.com:true', 'tomsguide.com:true', 'deals.example.com:false']);
  const none = pickCited(found, 'Here is what I found.');
  assert.equal(none.length, 3, 'all pages listed');
  assert.ok(none.every((s) => s.cited), 'fallback: the first results count as cited');
  const read = [...found, ...sourcesFromResult('read_webpage', { url: 'https://deals.example.com/desks' }, 'text')];
  const withRead = pickCited(read, 'Desks are on sale.');
  assert.equal(withRead[0].url, 'https://deals.example.com/desks', 'a page he opened comes first');
  assert.equal(withRead[0].title, 'Standing desk deals today', 'and keeps its search title');
  assert.equal(withRead.length, 3);
  assert.deepEqual(pickCited([], 'anything'), []);
});

test('only links shown as sources can be opened', () => {
  const links = createSourceRegistry(2);
  links.add([{ url: 'https://a.example/' }, { url: 'https://b.example/' }]);
  assert.ok(links.has('https://a.example/'));
  assert.ok(!links.has('https://evil.example/'));
  assert.ok(!links.has('javascript:alert(1)'));
  links.add([{ url: 'https://c.example/' }]);
  assert.ok(!links.has('https://a.example/'), 'oldest dropped past the cap');
});
