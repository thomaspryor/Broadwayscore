// BRO-9329: published-review-index decides whether a review-text file IS the published review (a real gap)
// or its review is already on the site under another file (not a gap). Requires the real functions.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('./published-review-index.js');
const GT = require('./gap-terminal.js');

const idx = P.buildPublishedIndex([
  { showId: 'wolf-hall-parts-one-and-two-2015', outletId: 'vulture', criticName: 'Jesse Green', url: 'https://www.vulture.com/2015/04/wolf-hall.html' },
  { showId: 'suffs-2024', outletId: 'usatoday', criticName: 'Patrick Ryan', url: 'https://www.usatoday.com/suffs' },
  { showId: 'suffs-2024', outletId: 'nytimes', criticName: 'Jesse Green', url: 'https://www.nytimes.com/suffs' },
  { showId: 'x-2026', outletId: 'nytimes', criticName: 'Ben Brantley', url: 'https://www.nytimes.com/x' },
]);
const st = (showId, r) => P.publishedStatus(idx, showId, r);

test('the published file itself is "published" (its missing text is a real gap)', () => {
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Ben Brantley', url: 'https://www.nytimes.com/x' }).status, 'published');
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Ben Brantley', url: null }).status, 'published');
});

test('owner-batch misattributions (2026-12-13) are superseded', () => {
  assert.deepEqual(st('wolf-hall-parts-one-and-two-2015', { outletId: 'guardian', criticName: 'Jesse Green', url: null }), { status: 'superseded', how: 'critic_under_other_outlet' });
  assert.equal(st('suffs-2024', { outletId: 'usatoday', criticName: 'Charles Isherwood' }).status, 'absent', 'a different named critic at the same outlet is a possible second review: stays');
});

test('unnamed stub, byline spelling variant, other file, same url', () => {
  // a different url is "another file" only when another file of the show holds the published url
  const sib = { siblingUrls: new Set([require('./review-guards.js').canonicalizeUrlForDedup('https://www.nytimes.com/x')]) };
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Unknown' }).how, 'unknown_beside_published');
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Ben Brantly' }).how, 'critic_spelling_variant');
  assert.equal(P.publishedStatus(idx, 'x-2026', { outletId: 'nytimes', criticName: 'Ben Brantley', url: 'https://www.nytimes.com/other' }, sib).how, 'same_critic_other_file');
  // no sibling holds it: the url was just corrected and reviews.json is a rebuild behind (review finding)
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Ben Brantley', url: 'https://www.nytimes.com/other' }).status, 'published');
  assert.equal(P.publishedStatus(idx, 'x-2026', { outletId: 'nyt-blog', criticName: 'Someone Else', url: 'https://www.nytimes.com/x' }, sib).how, 'same_url');
  // no other file holds the url: the published row is this file under a byline the rebuild rewrote
  // (real shape: brief-encounter-2010/newyorker--uncredited.json published with criticName null)
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Uncredited', url: 'https://www.nytimes.com/x' }).status, 'published');
  assert.equal(st('no-reviews-show', { outletId: 'nytimes', criticName: 'Ben Brantley' }).status, 'absent');
  assert.equal(st('x-2026', { outletId: 'guardian', criticName: 'Unknown' }).status, 'absent');
  // a freelancer's own linked review at a second outlet is not superseded (review finding)
  assert.equal(st('wolf-hall-parts-one-and-two-2015', { outletId: 'guardian', criticName: 'Jesse Green', url: 'https://www.theguardian.com/stage/wolf-hall' }).status, 'absent');
  // "Staff" is a byline to the rebuild, not an unnamed stub
  assert.equal(st('x-2026', { outletId: 'nytimes', criticName: 'Staff' }).status, 'absent');
  // an unnamed stub beside an unnamed published row only: the rebuild keeps both (only a named one supersedes)
  const idx2 = P.buildPublishedIndex([{ showId: 's', outletId: 'nytimes', criticName: 'Unknown', url: 'https://a.example/1' }]);
  assert.equal(P.publishedStatus(idx2, 's', { outletId: 'nytimes', criticName: 'Unknown', url: 'https://a.example/1' }).status, 'published');
});

test('owner batch skip: only on-site or no-score-yet reviews are askable', () => {
  assert.equal(P.ownerBatchSkipReason({ onSite: 'published', exclusionRule: 'rejectionReason' }), null);
  assert.equal(P.ownerBatchSkipReason({ onSite: 'absent', exclusionRule: null, hasScore: false }), null);
  assert.equal(P.ownerBatchSkipReason({ onSite: 'absent', exclusionRule: 'noTextOrScoreSignal' }), null);
  assert.equal(P.ownerBatchSkipReason({ onSite: 'absent', exclusionRule: 'unverifiableWebSearchRow' }), 'off_site:unverifiableWebSearchRow');
  assert.equal(P.ownerBatchSkipReason({ onSite: 'absent', exclusionRule: null, hasScore: true }), 'off_site:scored_but_unpublished');
  assert.equal(P.ownerBatchSkipReason({ onSite: 'superseded', exclusionRule: null }), 'off_site:superseded_by_published');
  assert.equal(P.ownerBatchSkipReason({ exclusionRule: 'x' }), null, 'older plan rows without onSite stay askable');
});

test('groupTerminalCandidates never puts an ownerSkip row in the owner batch', () => {
  const row = { reviewKey: '13-2008/broadway-space--ben-brantley.json', recency: 'historic', strategy: null, skipped: [], gapClass: 'NO_URL', subclass: 'BARE', outletId: 'nytimes', ownerSkip: 'off_site:rejectionReason' };
  const g = GT.groupTerminalCandidates([row], new Map(), {});
  assert.equal(Object.values(g.owner).flat().length, 0);
  assert.equal(g.open['off_site:rejectionReason'], 1);
});

test('unpublishedDespiteScore: historic, scored by the LLM, show published, still off the site', () => {
  const r = { outletId: 'standard', criticName: 'Nick Curtis', llmScore: { score: 70 }, ensembleData: { models: 3 } };
  const ctx = { status: 'absent', exclusionRule: null, recency: 'historic', dateKnown: true };
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', r, ctx), true);
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', r, { ...ctx, recency: 'recent' }), false, 'recent: may be waiting for a rebuild');
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', { ...r, llmScore: null, aggregatorStars: 4 }, ctx), false, 'aggregator star alone: a text may score it');
  assert.equal(P.unpublishedDespiteScore(idx, 'no-reviews-show', r, ctx), false);
  // a failed score object or a single-model score (the rebuild blocks it) is not "scored" (review finding)
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', { ...r, llmScore: { score: null, error: 'x' } }, ctx), false);
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', { ...r, ensembleData: undefined }, ctx), false);
  assert.equal(P.hasScoreSignal({ llmScore: { score: null } }), false);
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', r, { ...ctx, exclusionRule: 'noTextOrScoreSignal' }), false);
  assert.equal(P.unpublishedDespiteScore(idx, 'x-2026', r, { ...ctx, status: 'published' }), false);
});
