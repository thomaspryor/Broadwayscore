/**
 * BRO-4795: the West End sweep must not archive a page the archive-integrity
 * audit rejects. Real case: The Stage's 2021 Lloyd Webber "Cinderella" round-up
 * filed under the 2026 Palladium panto (same title, same market).
 *
 * Run: node --test scripts/lib/sweep-page-verdict.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const PANTO = {
  id: 'cinderella-west-end-2026', title: 'Cinderella', category: 'west-end',
  venue: 'London Palladium', previewsStartDate: '2026-12-05', openingDate: '2026-12-17',
};
const ALW_2021 = {
  id: 'cinderella-west-end-2021', title: 'Cinderella', category: 'west-end',
  venue: 'Gillian Lynne Theatre', openingDate: '2021-08-18', closingDate: '2022-06-12',
};
// The archive guard's containing-title check reads shows.json: fix it to these two.
const { useShowsFixture } = require_('./shows-json-fixture.js');
process.on('exit', useShowsFixture([PANTO, ALW_2021]));
const { sweepPageVerdict, quarantineArchive } = require_('./sweep-page-verdict.js');
const { verifyAggregatorUrl } = require_('./show-match-verifier.js');

const url = 'https://www.thestage.co.uk/review-round-ups/andrew-lloyd-webbers-cinderella-starring-carrie-hope-fletcher--review-round-up';
const page = (date) => `<html><head>
<title>Andrew Lloyd Webber’s Cinderella starring Carrie Hope Fletcher – review round-up | The Stage</title>
<meta property="article:published_time" content="${date}T10:00:00Z"></head>
<body><article class="aos-FeatureArticle"><h1>Cinderella review round-up</h1><p>Cinderella ★★★★</p></article></body></html>`;

test('a same-title page from an earlier production is refused for The Stage', () => {
  const html = page('2021-08-20');
  // The gap being closed: the URL verifier on its own accepts this page.
  assert.equal(verifyAggregatorUrl({ url, html, show: PANTO }).isValid, true);
  const v = sweepPageVerdict({ aggregator: 'thestage', url, html, show: PANTO });
  assert.deepEqual([v.ok, v.by, v.reason], [false, 'archive-guard', 'roundup-page-date-outside-run']);
});

test('the same page is accepted for the production it is about', () => {
  assert.equal(sweepPageVerdict({ aggregator: 'thestage', url, html: page('2021-08-20'), show: ALW_2021 }).ok, true);
});

test('a source the audit does not scan keeps the verifier verdict', () => {
  assert.equal(sweepPageVerdict({ aggregator: 'westendtheatre', url, html: page('2021-08-20'), show: PANTO }).ok, true);
});

test('a poisoned cached page is moved out of the audited .html set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-verdict-'));
  const file = path.join(dir, 'cinderella-west-end-2026.html');
  fs.writeFileSync(file, 'x');
  assert.equal(quarantineArchive(file), true);
  assert.deepEqual(fs.readdirSync(dir), ['cinderella-west-end-2026.html.mismatch']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sweep-we-aggregators.js gates its pages through sweepPageVerdict', () => {
  const src = fs.readFileSync(new URL('../sweep-we-aggregators.js', import.meta.url), 'utf8')
    .replace(/^\s*\/\/.*$/gm, '');
  const fn = src.slice(src.indexOf('function verifyPage('), src.indexOf('async function serpDiscoverAggregator('));
  assert.match(fn, /sweepPageVerdict\(\{[\s\S]*siblingCategoriesByShowId\(\)\[show\.id\][\s\S]*if \(!verdict\.ok\)[\s\S]*return false/);
  assert.match(fn, /cachedPath && !DRY_RUN\) \{\s*quarantineArchive\(cachedPath\)/);
  assert.equal((src.match(/cachedPath: archivePath/g) || []).length, 2, 'both cache reads must name the cached file');
  // Every archive write in the two HTML sweeps sits after a verifyPage call.
  for (const name of ['sweepTheatreReviews', 'sweepTheStage']) {
    const start = src.indexOf(`async function ${name}(`);
    assert.ok(start > -1, `${name} not found`);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const writes = [...body.matchAll(/writeFileSync\(archivePath/g)];
    assert.ok(writes.length >= 2, `${name}: expected archive writes`);
    for (const w of writes) {
      assert.ok(body.slice(Math.max(0, w.index - 1500), w.index).includes('verifyPage('), `${name}: ungated archive write`);
    }
  }
});
