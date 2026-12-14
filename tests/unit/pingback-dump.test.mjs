// BRO-9281 follow-up: pingbackDump tells a stored WordPress pingback list from an article (with or without a pingback
// tail). Five held Front Mezz Junkies files stored only the pingback list, so the model vote had nothing to judge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pingbackDump } = require('../../scripts/lib/pingback-dump.js');

// The real shape: each item's excerpt ends in "[…]" and the next item's excerpt opens right after one.
const snippet = (i) => `[…] the lead in this show, played by Jane Doe (Broadway’s Show ${i}), near the end […]`;
const list = (n) => Array.from({ length: n }, (_, i) => snippet(i)).join(' ');
const article = 'The revival at the Walter Kerr is fierce, funny and beautifully sung, and the cast is superb. '.repeat(25);

test('a page that is only a pingback list is a dump', () => {
  const r = pingbackDump(list(30));
  assert.equal(r.dump, true);
  assert.ok(r.markers >= 60);
});

test('an article followed by a pingback list is not a dump (its long run is the review)', () => {
  assert.equal(pingbackDump(`${article} ${list(30)}`).dump, false);
});

test('an article with a few elisions, or no text, is not a dump', () => {
  assert.equal(pingbackDump(`${article.slice(0, 900)} [...] ${article.slice(0, 900)} [...] end`).dump, false);
  assert.equal(pingbackDump('').dump, false);
  assert.equal(pingbackDump(null).dump, false);
  assert.equal(pingbackDump(list(2)).dump, false, 'too few markers');
});

test('sparse markers in a long text are not a dump', () => {
  const sparse = Array.from({ length: 8 }, () => `${article.slice(0, 1400)} […]`).join(' ');
  assert.equal(pingbackDump(sparse).dump, false);
});

test('a short review that trims many quotes with single "[…]" markers is not a dump (ship-check)', () => {
  const para = 'The star is luminous, and the score soars: "a night [...] of pure joy," one line goes. ';
  const review = Array.from({ length: 30 }, (_, i) => `${para} Scene ${i} lands. `).join('');
  const r = pingbackDump(review);
  assert.ok(r.markers >= 6, 'the fixture is dense with markers');
  assert.equal(r.dump, false);
});
