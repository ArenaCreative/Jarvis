import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
// Point OpenJarvis's Python at a missing path so tests never search the real web.
process.env.JARVIS_EXE = 'C:\\nonexistent-jarvis-for-tests\\jarvis.exe';
const { freshenQuery } = require('../src/main/search-utils.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState } = require('../src/main/egress.js');

const NOW = new Date(2026, 11, 1);

test('stale years in a search become the current year', () => {
  assert.equal(freshenQuery('best laptops 2024', 'what are the best laptops', NOW), 'best laptops 2026');
  assert.equal(freshenQuery('AI news 2023 2025', '', NOW), 'AI news 2026 2026');
});

test('years the user asked about, older years, links and plain queries stay', () => {
  assert.equal(freshenQuery('best laptops 2024', 'best laptops of 2024', NOW), 'best laptops 2024');
  assert.equal(freshenQuery('1998 world cup', '', NOW), '1998 world cup');
  assert.equal(freshenQuery('2022 and 2027 forecast', '', NOW), '2022 and 2027 forecast');
  assert.equal(freshenQuery('see https://x.test/2024/a prices', '', NOW), 'see https://x.test/2024/a prices');
  assert.equal(freshenQuery('weather in Austin', '', NOW), 'weather in Austin');
  assert.equal(freshenQuery('part 120245', '', NOW), 'part 120245');
});

test('web_search shows the query that actually runs', async () => {
  const lastYear = new Date().getFullYear() - 1;
  const { label } = await runTool('web_search', { query: `best laptops ${lastYear}` }, { run: createRunState('best laptops') });
  assert.equal(label, `Searching the web: best laptops ${lastYear + 1}`);
});
