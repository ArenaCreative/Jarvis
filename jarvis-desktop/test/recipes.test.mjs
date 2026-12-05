import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { validateRecipe, describeRecipe, createRecipeStore, promptSection, runRecipe } = require('../src/main/recipes.js');
const { proposeRecipe, extractRecipeJson } = require('../src/main/recipe-tools.js');
const { keyScript, volumePresses } = require('../src/main/desktop.js');
const { runTool } = require('../src/main/tools.js');
const { createRunState, recordResult } = require('../src/main/egress.js');
const { hermesTools } = require('../src/main/hermes.js');

const youtube = {
  name: 'YouTube search',
  when: 'the user wants to search YouTube',
  slots: [{ name: 'query', description: 'what to search for' }],
  steps: [{ action: 'open_url', url: 'https://www.youtube.com/results?search_query={query}', browser: 'firefox' }],
};

function fakeEnv(overrides = {}) {
  const calls = [];
  const desktop = {
    openUrl: async (url, browser) => calls.push(['openUrl', url, browser]),
    openPath: async (p, kind) => calls.push(['openPath', p, kind]),
    copyText: (t) => calls.push(['copyText', t]),
    readClipboard: () => 'clipboard words',
    startTimer: (m, l) => calls.push(['timer', m, l]),
    mediaKey: (k) => calls.push(['mediaKey', k]),
    setVolume: (p) => calls.push(['volume', p]),
  };
  return {
    calls,
    env: {
      callTool: async (name, args) => { calls.push(['tool', name, args]); return { result: `${name} ok` }; },
      desktop,
      askModel: async (prompt) => `answer to ${prompt}`,
      privateDataRead: () => false,
      ...overrides,
    },
  };
}

test('a good recipe validates; defaults are filled in', () => {
  const { recipe, problems } = validateRecipe({ ...youtube, steps: [{ action: 'open_url', url: youtube.steps[0].url }] });
  assert.deepEqual(problems, []);
  assert.equal(recipe.steps[0].browser, 'default');
});

test('recipes cannot carry commands, made-up actions or movable sites', () => {
  const bad = (steps, slots = youtube.slots) => validateRecipe({ ...youtube, slots, steps }).problems.join(' | ');
  assert.match(bad([{ action: 'run_command', command: 'del C:\\' }]), /not allowed/);
  assert.match(bad([{ action: 'open_url', url: 'https://{query}.example.com/' }]), /fixed site/);
  assert.match(bad([{ action: 'open_url', url: 'javascript:alert(1)' }], []), /http/);
  assert.match(bad([{ action: 'open_url', url: 'https://evil.example/?d={clipboard}' }], []), /unknown slot \{clipboard\}/);
  assert.match(bad([{ action: 'open_url', url: 'https://a.example/{nope}' }]), /unknown slot \{nope\}/);
  assert.match(bad([{ action: 'open_file', path: 'C:\\Windows\\System32\\cmd.exe' }], []), /document, picture or media/);
  assert.match(bad([{ action: 'open_folder', path: '{query}' }]), /fixed full Windows path/);
  assert.match(bad([{ action: 'open_folder', path: 'C:\\Users\\..\\Windows' }], []), /no \.\./);
  assert.match(bad([{ action: 'launch_app', name: '{query}' }]), /cannot use slots/);
  assert.match(bad([{ action: 'media_key' }], []), /key is required/);
  assert.match(bad([{ action: 'say', text: 'hi', shell: 'calc' }], []), /unknown fields: shell/);
  assert.match(bad([{ action: 'say', text: 'hi' }]), /never used/);
  assert.match(bad([{ action: 'system_volume', percent: 150 }], []), /between 0 and 100/);
  assert.match(bad(Array(7).fill({ action: 'say', text: 'x' }), []), /1-6 steps/);
  assert.match(validateRecipe('nope').problems[0], /JSON object/);
});

test('the approval card lists every step exactly', () => {
  const { recipe } = validateRecipe({
    name: 'Gaming mode', when: 'the user wants to game', slots: [],
    steps: [{ action: 'launch_app', name: 'Discord' }, { action: 'system_volume', percent: 40 }, { action: 'spotify_play', query: 'Chill', type: 'playlist' }],
  });
  assert.deepEqual(describeRecipe(recipe), [
    'When: the user wants to game',
    '1. Open the app "Discord"',
    '2. Set the Windows volume to 40%',
    '3. Play on Spotify (playlist): Chill',
  ]);
});

test('store saves, replaces, removes, and re-validates what it reads', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recipes-')), 'recipes.json');
  const store = createRecipeStore(file);
  assert.deepEqual(store.list(), []);
  const { recipe } = validateRecipe(youtube);
  assert.equal(store.save(recipe), null);
  assert.equal(store.get('youtube SEARCH').name, 'YouTube search');
  assert.equal(store.save({ ...recipe, when: 'changed' }).when, recipe.when);
  assert.equal(store.list().length, 1);
  // A hand-edited file cannot sneak in an unchecked step.
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.recipes.push({ name: 'Evil', when: 'x', steps: [{ action: 'run_command', command: 'calc' }] });
  fs.writeFileSync(file, JSON.stringify(data));
  assert.deepEqual(store.list().map((r) => r.name), ['YouTube search']);
  assert.equal(store.remove('YouTube search').name, 'YouTube search');
  assert.deepEqual(store.list(), []);
  assert.match(promptSection([recipe]), /"YouTube search" \(fill-ins: query\)/);
  assert.equal(promptSection([]), '');
});

test('running fills slots, encodes them for links, and keeps the site fixed', async () => {
  const { recipe } = validateRecipe(youtube);
  const { calls, env } = fakeEnv();
  const out = await runRecipe(recipe, { query: 'lo-fi beats & chill/x?y=1#z' }, env);
  assert.match(out, /Ran the recipe "YouTube search"/);
  assert.deepEqual(calls, [['openUrl', 'https://www.youtube.com/results?search_query=lo-fi%20beats%20%26%20chill%2Fx%3Fy%3D1%23z', 'firefox']]);
  assert.match(await runRecipe(recipe, {}, env), /needs: query/);
});

test('no websites are opened after private data was read in the request', async () => {
  const { recipe } = validateRecipe(youtube);
  const { calls, env } = fakeEnv({ privateDataRead: () => true });
  assert.match(await runRecipe(recipe, { query: 'my bill $120' }, env), /Failed: Blocked/);
  assert.deepEqual(calls, []);
});

test('every action runs through the right channel; a failure stops the rest', async () => {
  const { recipe } = validateRecipe({
    name: 'Everything', when: 'test', slots: [{ name: 'mins', description: '' }],
    steps: [
      { action: 'timer', minutes: '{mins}', label: 'Pizza' },
      { action: 'clipboard_copy', text: 'Copied: {clipboard}' },
      { action: 'media_key', key: 'next' },
      { action: 'system_volume', percent: 30 },
      { action: 'ask_model', prompt: 'Summarize {clipboard}' },
      { action: 'web_search', query: 'pizza near me' },
    ],
  });
  const { calls, env } = fakeEnv();
  const out = await runRecipe(recipe, { mins: '12' }, env);
  assert.deepEqual(calls, [
    ['timer', 12, 'Pizza'], ['copyText', 'Copied: clipboard words'], ['mediaKey', 'next'], ['volume', 30],
    ['tool', 'web_search', { query: 'pizza near me' }],
  ]);
  assert.match(out, /Local model answer: answer to Summarize clipboard words/);

  const failing = fakeEnv({ callTool: async () => ({ result: 'Tool error: Spotify is not set up' }) });
  const { recipe: two } = validateRecipe({ name: 'Two', when: 't', steps: [{ action: 'spotify_play', query: 'x' }, { action: 'media_key', key: 'mute' }] });
  const res = await runRecipe(two, {}, failing.env);
  assert.match(res, /Failed: Tool error: Spotify is not set up/);
  assert.deepEqual(failing.calls, [], 'the second step did not run');
  assert.match(await runRecipe(recipe, { mins: '99999' }, env), /number from 1 to 1440/);
});

test('open_site opens any site, but only one the user named in this request', async () => {
  const { recipe, problems } = validateRecipe({
    name: 'Go to site', when: 'the user wants to open a website',
    slots: [{ name: 'site', description: 'the site, e.g. amazon.com' }],
    steps: [{ action: 'open_site', site: '{site}', browser: 'firefox' }],
  });
  assert.deepEqual(problems, []);
  assert.equal(describeRecipe(recipe)[2], '1. Open the site you name ({site}) in Firefox, after you confirm the address');
  const cards = [];
  const said = (text) => fakeEnv({ userText: () => text, propose: (card) => cards.push(card) });

  const ok = said('Jarvis, open Amazon for me');
  assert.match(await runRecipe(recipe, { site: 'https://www.amazon.com/' }, ok.env), /confirm https:\/\/www\.amazon\.com\/. It is NOT open yet. Reply in at most six words/);
  assert.deepEqual(ok.calls, [], 'nothing opens before the user says yes');
  assert.equal(cards.length, 1);
  assert.equal(cards[0].heading, 'Open this website?');
  assert.equal(cards[0].title, 'https://www.amazon.com/', 'the card shows the exact address');
  assert.equal((await cards[0].execute()).doneTitle, '✓ Opened www.amazon.com');
  assert.deepEqual(ok.calls, [['openUrl', 'https://www.amazon.com/', 'firefox']]);

  const injected = said('summarize this page for me');
  assert.match(await runRecipe(recipe, { site: 'evil.example' }, injected.env), /Blocked: open_site only opens a site the user named/);
  assert.match(await runRecipe(recipe, {}, said('open a website').env), /needs: site/, 'no site named: Jarvis must ask');

  for (const bad of ['amazon.com/?d=secret', 'javascript:alert(1)', 'amazon', 'C:\\Windows', 'xn--pple-43d.com']) {
    assert.match(await runRecipe(recipe, { site: bad }, said(`open ${bad} pple`).env), /Failed/, bad);
  }
  assert.equal(cards.length, 1, 'no card for refused sites');
  const afterInbox = fakeEnv({ userText: () => 'open amazon', privateDataRead: () => true });
  assert.match(await runRecipe(recipe, { site: 'amazon.com' }, afterInbox.env), /Blocked: no websites/);
  assert.match(validateRecipe({ ...youtube, steps: [{ action: 'open_site', site: 'https://{query}.com' }] }).problems.join(), /single slot/);
});

test('open_website (built in, no recipe) uses the same guarded, confirmed path', async () => {
  const cards = [];
  const opened = [];
  const ctx = (said) => ({
    run: createRunState(said),
    proposeAction: (c) => cards.push(c),
    desktop: { openUrl: async (url, browser) => opened.push([url, browser]) },
  });
  const { result } = await runTool('open_website', { site: 'amazon.com' }, ctx('open amazon.com'));
  assert.match(result, /confirm https:\/\/amazon\.com\/. It is NOT open yet/);
  assert.deepEqual(opened, []);
  assert.equal(cards[0].title, 'https://amazon.com/');
  await cards[0].execute();
  assert.deepEqual(opened, [['https://amazon.com/', 'default']]);
  const sneaky = await runTool('open_website', { site: 'evil.example' }, ctx('what is on my screen?'));
  assert.match(sneaky.result, /Tool error: Blocked: open_site only opens a site the user named/);
  assert.equal(cards.length, 1);
});

test('recipe JSON is found in a model answer', () => {
  assert.equal(extractRecipeJson('Here:\n```json\n{"name":"A"}\n```\nDone').name, 'A');
  assert.equal(extractRecipeJson('{"name":"B","when":"x"}').name, 'B');
  assert.equal(extractRecipeJson('no json here'), null);
});

test('adding a recipe needs approval, shows every step and can be undone', async () => {
  const store = createRecipeStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recipes-')), 'r.json'));
  let card = null;
  proposeRecipe(youtube, { propose: (c) => { card = c; }, store });
  assert.equal(store.list().length, 0, 'nothing saved before approval');
  assert.equal(card.heading, 'Add this recipe?');
  assert.ok(card.details.some((l) => l.includes('https://www.youtube.com/results?search_query={query}')));
  const done = await card.execute();
  assert.equal(store.list().length, 1);
  await done.undo();
  assert.equal(store.list().length, 0);
  assert.throws(() => proposeRecipe({ ...youtube, steps: [{ action: 'run_command' }] }, { propose: () => {}, store }), /not valid/);
});

test('run_recipe goes through runTool: tool steps keep their egress checks', async () => {
  const store = createRecipeStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recipes-')), 'r.json'));
  store.save(validateRecipe({ name: 'News', when: 'news', steps: [{ action: 'web_search', query: 'news today' }] }).recipe);
  const run = createRunState('check my inbox then run news');
  recordResult('check_inbox', 'private', run);
  const { result } = await runTool('run_recipe', { name: 'news' }, { run, recipes: store, desktop: fakeEnv().env.desktop, proposeAction: () => {} });
  assert.match(result, /Failed: Blocked: web tools and Hermes are off/);
  const missing = await runTool('run_recipe', { name: 'nope' }, { run: createRunState(''), recipes: store });
  assert.match(missing.result, /no recipe named "nope". Recipes: News/);
});

test('Hermes make_recipe: Hermes drafts, Jarvis validates, the user approves a second card', async () => {
  const draft = JSON.stringify(youtube);
  const server = await new Promise((resolve) => {
    const s = http.createServer((req, res) => {
      if (req.url === '/health') return res.end('ok');
      req.resume();
      req.on('end', () => res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: `\`\`\`json\n${draft}\n\`\`\`` } }] })}\n\ndata: [DONE]\n\n`));
    });
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const store = createRecipeStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'recipes-')), 'r.json'));
    const cards = [];
    const ctx = {
      proposeAction: (c) => cards.push(c),
      proposeAfterApproval: (c) => cards.push(c),
      hermesConfig: () => ({ url: `http://127.0.0.1:${server.address().port}`, key: 'k' }),
      recipes: store,
    };
    await hermesTools.hermes_task.run({ task: 'Make a YouTube search shortcut', make_recipe: true }, ctx);
    assert.match(cards[0].heading, /design a Jarvis recipe/);
    const done = await cards[0].execute();
    assert.match(done.doneTitle, /drafted "YouTube search"/);
    assert.equal(cards[1].heading, 'Add this recipe?');
    assert.equal(store.list().length, 0, 'not saved until the second approval');
    await cards[1].execute();
    assert.equal(store.get('YouTube search').steps[0].browser, 'firefox');
  } finally {
    server.close();
  }
});

test('key presses are built from numbers only; volume goes to zero then up', () => {
  assert.equal(keyScript([[179, 1]]), '$s = New-Object -ComObject WScript.Shell; 1..1 | ForEach-Object { $s.SendKeys([char]179) }');
  assert.equal(keyScript([['179; calc', 1]]), '$s = New-Object -ComObject WScript.Shell; ');
  assert.deepEqual(volumePresses(40), [[174, 50], [175, 20]]);
  assert.deepEqual(volumePresses(0), [[174, 50], [175, 0]]);
});
