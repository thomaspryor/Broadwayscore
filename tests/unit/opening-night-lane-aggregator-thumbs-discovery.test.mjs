// BRO-9088: BRO-6626 made inline-score forward fetchedReview.aggregator.bwwThumb/dtliThumb to the scorer, but nothing in
// discovery set them. These tests pin the whole path: the thumb image beside a cited link (BWW <p><img>, DTLI review-item
// BigThumbs_*) -> extractCitedLinks -> the adapters' candidate (aggregatorThumbs) -> the admitted row -> the fetched
// review's aggregator -> the scorer's context. Markup is the real shape (see opening-night-lane-excerpt-fallback.test.mjs,
// lane-dtli-excerpt-header.test.mjs, tests/fixtures/bww-roundup).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const d = require('../../scripts/lib/opening-night-lane/discovery.js');
const inl = require('../../scripts/lib/opening-night-lane/inline-score.js');

const NYT = 'https://www.nytimes.com/2026/10/22/theater/imaginary-invalid-review-bill-irwin-moliere.html';
const WSJ = 'https://www.wsj.com/arts-culture/theater/the-imaginary-invalid-review-bill-irwin-2026';
const VULTURE = 'https://www.vulture.com/article/broadway-review-bill-irwin-rachel-bloom-the-imaginary-invalid.html';
const NYP = 'https://nypost.com/2026/10/22/entertainment/the-imaginary-invalid-review-x/';
const QUOTE = 'A long enough quote about the evening, written by the critic, to clear the excerpt floor easily.';
const BWW_PAGE = 'https://www.broadwayworld.com/article/Review-Roundup-THE-IMAGINARY-INVALID';
const DTLI_PAGE = 'https://didtheylikeit.com/shows/the-imaginary-invalid/';
const link = (list, frag) => list.find((l) => l.url.includes(frag));

const BWW_ROUNDUP = `<html><body><article><div class="disnep-area">
  <p><img src="https://cloudimages.broadwayworld.com/uptrans2.png">Helen Shaw, <a href="${NYT}">The New York Times:</a> ${QUOTE}</p>
  <p><img src="https://cloudimages.broadwayworld.com/middletrans2.png">Charles Isherwood, <a href="${WSJ}">Wall Street Journal:</a> ${QUOTE}</p>
  <p><img src="https://cloudimages.broadwayworld.com/downtrans2.png" alt="Thumbs Down">Sarah Crompton, <a href="${VULTURE}">Vulture:</a> ${QUOTE}</p>
  <p><img src="https://cloudimages.broadwayworld.com/like-button-icon.png" alt="Thumbs Up"> Pat Doe, <a href="${NYP}">Post:</a> ${QUOTE}</p>
</div></article></body></html>`;

const dtliCard = (thumb, url, quote = QUOTE) => `<div class="review-item"><div class="review-item-header">
  <img src="https://didtheylikeit.com/wp-content/themes/didthey/images/BigThumbs_${thumb}.png" alt="BigThumbs_${thumb}">
  <h2 class="review-item-critic-name"><a href="/?s=Helen Shaw&searchfor=critics">Helen<br />Shaw</a></h2></div>
  <h3 class="review-item-date">October 22, 2026</h3><p class="paragraph">${quote}</p>
  <a href="${url}" class="button-pink review-item-button">READ THE REVIEW</a></div>`;
const DTLI_HTML = `<html><body><section class="section-review-page">${dtliCard('UP', NYT)}${dtliCard('MEH', WSJ)}${dtliCard('DOWN', VULTURE)}</section></body></html>`;

test('BWW roundup: the thumb image in each critic paragraph is read, in the old and the new icon formats', () => {
  const links = d.extractCitedLinks(BWW_ROUNDUP, BWW_PAGE);
  assert.equal(link(links, 'nytimes.com').thumb, 'Up');
  assert.equal(link(links, 'wsj.com').thumb, 'Meh');
  assert.equal(link(links, 'vulture.com').thumb, 'Down');
  assert.equal(link(links, 'nypost.com').thumb, 'Up');
});

test('DTLI cards: BigThumbs_UP / MEH / DOWN in the card header', () => {
  const links = d.extractCitedLinks(DTLI_HTML, DTLI_PAGE);
  assert.deepEqual(['nytimes.com', 'wsj.com', 'vulture.com'].map((f) => link(links, f).thumb), ['Up', 'Meh', 'Down']);
});

test('no thumb image, an unrelated image, or a listing that cites two reviews: no thumb (never a guess)', () => {
  const html = `<article>
    <p>Helen Shaw, <a href="${NYT}">The New York Times:</a> ${QUOTE}</p>
    <p><img src="https://cdn.example.com/ny-times-logo.png" alt="NEW YORK TIMES">Charles Isherwood, <a href="${WSJ}">WSJ:</a> ${QUOTE}</p>
    <p><img src="https://cloudimages.broadwayworld.com/uptrans2.png"><a href="${VULTURE}">Vulture</a> and <a href="${NYP}">Post</a>, both worth a look.</p>
  </article>`;
  const links = d.extractCitedLinks(html, BWW_PAGE);
  for (const f of ['nytimes.com', 'wsj.com', 'vulture.com', 'nypost.com']) assert.equal(link(links, f).thumb, null, f);
});

test('a block with two different thumbs gives nothing', () => {
  const html = `<article><p><img src="x/uptrans2.png"><img src="x/downtrans2.png">Helen Shaw, <a href="${NYT}">The New York Times:</a> ${QUOTE}</p></article>`;
  assert.equal(d.extractCitedLinks(html, BWW_PAGE)[0].thumb, null);
});

const SHOW = { id: 'the-imaginary-invalid-2026', title: 'The Imaginary Invalid', openingDate: '2026-10-22', slug: 'the-imaginary-invalid' };
test('the DTLI adapter puts the verdict in dtliThumb, the BWW adapter in bwwThumb, and the pass merges and carries both to the admitted row', async () => {
  const home = 'https://didtheylikeit.com/';
  const pages = { [home]: `<html><body><a href="${DTLI_PAGE}">The Imaginary Invalid</a></body></html>`, [DTLI_PAGE]: DTLI_HTML };
  const fetchText = async (u) => { if (!(u in pages)) throw new Error(`404 ${u}`); return pages[u]; };
  const fromDtli = await d.dtliAdapter().discover({ show: SHOW, fetchText });
  assert.deepEqual(fromDtli.find((c) => c.url.includes('nytimes.com')).aggregatorThumbs, { dtliThumb: 'Up' });
  assert.deepEqual(fromDtli.find((c) => c.url.includes('wsj.com')).aggregatorThumbs, { dtliThumb: 'Meh' });

  const bwwLinks = d.extractCitedLinks(BWW_ROUNDUP, BWW_PAGE);
  const bwwCands = bwwLinks.map((l) => ({ url: l.url, fetchUrl: l.rawUrl, source: 'aggregator', aggregatorCited: true, via: BWW_PAGE, ...(l.thumb ? { aggregatorThumbs: { bwwThumb: l.thumb } } : {}) }));
  const first = { name: 'first', phase: 'cheap', discover: async () => fromDtli };
  const second = { name: 'second', phase: 'cheap', discover: async () => bwwCands };
  const now = Date.parse('2026-10-22T23:30:00Z');
  const pass = await d.runDiscoveryPass({ show: SHOW, night: '2026-10-22', now, startedAt: now, fetchText, adapters: [first, second] });
  const nyt = pass.admitted.find((a) => a.url.includes('nytimes.com'));
  assert.deepEqual(nyt.aggregatorThumbs, { dtliThumb: 'Up', bwwThumb: 'Up' });
  const wsj = pass.admitted.find((a) => a.url.includes('wsj.com'));
  assert.deepEqual(wsj.aggregatorThumbs, { dtliThumb: 'Meh', bwwThumb: 'Meh' });
});

test('the real BWW roundup adapter reads the thumb off the roundup page', async () => {
  const night = '2026-10-22';
  const RR = `https://www.broadwayworld.com/article/Review-Roundup-THE-IMAGINARY-INVALID-Opens-On-Broadway-${night.replace(/-/g, '')}`;
  const home = `<html><body><a href="${RR}">Review Roundup: THE IMAGINARY INVALID</a></body></html>`;
  const fetchText = async (u) => (u === 'https://www.broadwayworld.com/' ? home : u === RR ? BWW_ROUNDUP : '<html></html>');
  const out = await d.bwwRoundupAdapter().discover({ show: SHOW, fetchText, timeZone: 'America/New_York' });
  const byHost = (f) => out.find((c) => c.url.includes(f));
  assert.deepEqual(byHost('nytimes.com').aggregatorThumbs, { bwwThumb: 'Up' });
  assert.deepEqual(byHost('wsj.com').aggregatorThumbs, { bwwThumb: 'Meh' });
  assert.deepEqual(byHost('vulture.com').aggregatorThumbs, { bwwThumb: 'Down' });
});

test('the fetched review carries the thumbs in aggregator, and the scorer sees them as context (not as the trust model `thumb` key)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9088-'));
  const long = 'The production is a delight from first scene to last. '.repeat(40);
  const seen = [];
  const scoring = inl.createInlineScoring({
    show: SHOW, night: '2026-10-22', ledgerDir: dir, now: () => Date.parse('2026-10-22T23:30:00Z'), retryMs: [1000],
    fetchPage: async () => ({ content: `<html><body>${long}</body></html>` }), extractArticle: () => long,
    scoreText: async (text, ctx) => { seen.push(ctx); return { score: 80, confidence: 'high', label: 'positive' }; },
  });
  const cand = { url: NYT, key: d.canonicalUrl(NYT), aggregatorThumbs: { bwwThumb: 'Up', dtliThumb: 'Meh' }, excerpts: { bwwExcerpt: QUOTE } };
  const fetched = await scoring.fetchReview(cand);
  assert.equal(fetched.aggregator.bwwThumb, 'Up');
  assert.equal(fetched.aggregator.dtliThumb, 'Meh');
  assert.equal(fetched.aggregator.thumb, undefined, 'the paywall stand-in key stays unset: an excerpt scores better than a thumb');
  await scoring.scoreReview({ showId: SHOW.id, url: NYT, outletId: 'nytimes', outlet: 'The New York Times', fullText: long }, fetched);
  assert.equal(seen.length, 1, 'the scorer was called once');
  assert.equal(seen[0].bwwThumb, 'Up');
  assert.equal(seen[0].dtliThumb, 'Meh');
});
