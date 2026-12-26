'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { extractStructure, buildChurnFilter, diffStructures, stripWayback } = require('./competitor-watch-core');

const OLD = `<html><head><title>Show-Score | Broadway Reviews</title><meta name="description" content="Reviews from critics and audiences"></head>
<body><nav><a>Broadway</a><a>Off-Broadway</a></nav><h2>Hamilton</h2><h2>Top Rated Shows</h2><button>Sign up</button><p>Audience Score 87%</p></body></html>`;
const NEW = `<html><head><title>Show-Score | Broadway & West End Reviews</title><meta name="description" content="Reviews from critics and audiences"></head>
<body><nav><a>Broadway</a><a>Off-Broadway</a><a>West End</a></nav><h2>Wicked</h2><h2>Top Rated Shows</h2><button>Download the app</button><p>Audience Score 87%</p></body></html>`;

test('extractStructure pulls title, nav, headings, buttons and product phrases', () => {
  const s = extractStructure(NEW);
  assert.deepStrictEqual(s.title, ['Show-Score | Broadway & West End Reviews']);
  assert.ok(s.nav.includes('West End'));
  assert.ok(s.buttons.includes('Download the app'));
  assert.ok(s.phrases.some((p) => /Audience Score/.test(p)));
});

test('diff reports product changes and drops show-name churn', () => {
  const isChurn = buildChurnFilter(['Hamilton', 'Wicked']);
  const d = diffStructures(extractStructure(OLD), extractStructure(NEW), isChurn);
  assert.deepStrictEqual(d.changes.nav, { added: ['West End'], removed: [] });
  assert.deepStrictEqual(d.changes.buttons, { added: ['Download the app'], removed: ['Sign up'] });
  assert.strictEqual(d.changes.headings, undefined, 'Hamilton -> Wicked is churn, not a product change');
  assert.ok(d.changes.title);
});

test('identical pages produce no changes', () => {
  const d = diffStructures(extractStructure(OLD), extractStructure(OLD));
  assert.strictEqual(d.total, 0);
});

test('stripWayback removes the toolbar and archive URL prefixes', () => {
  const html = '<!-- BEGIN WAYBACK TOOLBAR INSERT --><div>toolbar</div><!-- END WAYBACK TOOLBAR INSERT --><a href="https://web.archive.org/web/20261101id_/https://x.com/a">a</a>';
  const s = stripWayback(html);
  assert.ok(!s.includes('toolbar'));
  assert.ok(s.includes('href="https://x.com/a"'));
});

test('churn filter folds accents, so "Les Misérables" matches a plain-ASCII listing', () => {
  const isChurn = buildChurnFilter(['Les Misérables']);
  assert.ok(isChurn('Les Miserables tickets'));
  assert.ok(isChurn('LES MISÉRABLES'));
});

test('churn filter keeps product items that merely contain a show name', () => {
  const isChurn = buildChurnFilter(['Chicago', 'Company', 'Six', 'Hamilton']);
  assert.ok(isChurn('Chicago'));
  assert.ok(isChurn('Six'), 'short titles count when the item is the title');
  assert.ok(isChurn('Hamilton tickets'));
  assert.ok(!isChurn('Join Company Membership for 20% off all tickets'));
  assert.ok(!isChurn('Reviews 2026 Critic Score'));
});

test('looksBroken flags an empty or challenge render', () => {
  const { looksBroken } = require('./competitor-watch-core');
  assert.ok(looksBroken(extractStructure('<html><body>Just a moment...</body></html>')));
  assert.ok(!looksBroken({ title: ['x'], nav: ['a', 'b', 'c'], headings: ['d', 'e'] }));
});

test('a section missing from today is reported as removed', () => {
  const d = diffStructures({ nav: ['Broadway', 'West End'] }, {});
  assert.deepStrictEqual(d.changes.nav.removed, ['Broadway', 'West End']);
});

test('live competitor fetches are pinned to the US (a UK proxy exit once read as a West End launch)', () => {
  const { LIVE_FETCH_OPTS } = require('../competitor-watch');
  assert.strictEqual(LIVE_FETCH_OPTS.countryCode, 'us');
});

test('competitor-watch files reference no undefined names (a dropped https import once read as "no Wayback copy")', async () => {
  const { ESLint } = require('eslint');
  const eslint = new ESLint({
    cwd: require('path').join(__dirname, '..', '..'),
    overrideConfigFile: true,
    overrideConfig: { languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs', globals: Object.fromEntries(['require', 'module', '__dirname', 'process', 'console', 'fetch', 'AbortSignal', 'setTimeout', 'Buffer', 'URL', 'globalThis'].map((g) => [g, 'readonly'])) }, rules: { 'no-undef': 'error' } },
  });
  const results = await eslint.lintFiles(['scripts/competitor-watch.js', 'scripts/lib/competitor-watch-core.js']);
  const errs = results.flatMap((r) => r.messages.map((m) => `${r.filePath}:${m.line} ${m.message}`));
  assert.deepStrictEqual(errs, []);
});

test('run metadata on a structure (fetchedVia) is not diffed as a section', () => {
  const d = diffStructures({ nav: ['A'], fetchedVia: 'scrapingdog' }, { nav: ['A'], fetchedVia: 'playwright' });
  assert.deepStrictEqual(d, { changes: {}, total: 0 });
});

test('Wayback lookup: an archive.org error reply is a failure, a clean empty reply is "no copy"', async () => {
  const { waybackUrl } = require('../competitor-watch');
  const timeout = async () => ({ archived_snapshots: {}, error: { code: 'timeout', message: 'client timeout at 5.0 seconds' } });
  await assert.rejects(waybackUrl('https://x.test/', '20261108', timeout, 0), /archive\.org timeout/);
  assert.strictEqual(await waybackUrl('https://x.test/', '20261108', async () => ({ archived_snapshots: {} }), 0), null);
  const hit = await waybackUrl('https://x.test/', '20261108', async () => ({ archived_snapshots: { closest: { available: true, url: 'http://web.archive.org/web/20261101000000/https://x.test/', timestamp: '20261101000000' } } }), 0);
  assert.strictEqual(hit.url, 'https://web.archive.org/web/20261101000000id_/https://x.test/');
});
