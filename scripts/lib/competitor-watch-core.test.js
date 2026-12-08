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
