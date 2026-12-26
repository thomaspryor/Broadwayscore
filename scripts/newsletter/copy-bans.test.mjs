import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { findCopyBanViolations, MASKS } from './copy-bans.mjs';
const require = createRequire(import.meta.url);
const { buildPreSendBanner } = require('../lib/pre-send-banner.js');

test('the no-image placeholder with the masks emoji is a hard failure (2026-12-07 WE draft)', () => {
  const { hard } = findCopyBanViolations(`<a href="x"><div style="width:64px">${MASKS}</div></a><div>Dickens' Christmas</div>`);
  assert.equal(hard.length, 1);
  assert.match(hard[0], /masks/);
});

test('an entity-encoded masks emoji is caught too', () => {
  assert.equal(findCopyBanViolations('<div>&#x1F3AD;</div>').hard.length, 1);
  assert.equal(findCopyBanViolations('<div>&#127917;</div>').hard.length, 1);
});

test('masks emoji in a comment or CSS is ignored', () => {
  assert.deepEqual(findCopyBanViolations(`<!-- ${MASKS} --><style>/* ${MASKS} */</style><p>ok</p>`), { hard: [], soft: [] });
});

test('badge alt text with an em dash is flagged; the fixed form is clean', () => {
  assert.equal(findCopyBanViolations('<img src="b.png" alt="68 — Worth Seeing">').soft.length, 1);
  assert.deepEqual(findCopyBanViolations('<img src="b.png" alt="68, Worth Seeing">'), { hard: [], soft: [] });
});

test('em dashes next to inline tags and as entities are flagged, never hard', () => {
  const r = findCopyBanViolations('<p><a href="x">Rope</a> &mdash; one of 6 closing.</p><p>Hamlet&#8212;again</p>');
  assert.equal(r.hard.length, 0);
  assert.equal(r.soft.length, 2);
});

test('critic quote em dash (entity quotes) is noted as a quote, and an unclosed quote does not leak into the next cell', () => {
  const r = findCopyBanViolations('<td>&ldquo;A wild ride&mdash;and then some.&rdquo;</td><td>&ldquo;Cut off...</td><td>Ours &mdash; here</td>');
  assert.match(r.soft[0], /inside a quote/);
  assert.match(r.soft[1], /in email text/);
});

test('comments, CSS, the pre-send banner and a lone placeholder dash are ignored', () => {
  const banner = buildPreSendBanner(['Lede contains em dash — use comma']);
  const html = `<head><style>/* hints — Apple Mail */</style></head><body>${banner}<!-- note — x --><td>$1.2M</td><td>—</td><td>Hamilton</td></body>`;
  assert.deepEqual(findCopyBanViolations(html), { hard: [], soft: [] });
});

test('findBlankImageTiles lists each show with a blank tile once (BRO-9285)', async () => {
  const { findBlankImageTiles } = await import('./copy-bans.mjs');
  const html = `<div data-no-image="Dickens&#39; Christmas" style="x">&nbsp;</div><img src="a.jpg" alt="Hamilton"><div data-no-image="Dickens&#39; Christmas">&nbsp;</div><div data-no-image="Mojo">&nbsp;</div>`;
  assert.deepEqual(findBlankImageTiles(html), ["Dickens' Christmas", 'Mojo']);
  assert.deepEqual(findBlankImageTiles('<img src="a.jpg">'), []);
});

test('findBlankImageTiles ignores the injected pre-send banner and decodes escaped titles', async () => {
  const { findBlankImageTiles } = await import('./copy-bans.mjs');
  const { buildPreSendBanner } = require('../lib/pre-send-banner.js');
  const body = `<html><body><div data-no-image="Ben &amp; Jerry&quot;s &lt;Show&gt;">&nbsp;</div></body></html>`;
  assert.deepEqual(findBlankImageTiles(body), ['Ben & Jerry"s <Show>']);
  const withBanner = body.replace('<body>', '<body>' + buildPreSendBanner(['No picture for data-no-image="Ghost"']));
  assert.ok(withBanner.includes('Ghost'));
  assert.deepEqual(findBlankImageTiles(withBanner), ['Ben & Jerry"s <Show>']);
});
