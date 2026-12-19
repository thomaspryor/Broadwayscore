/**
 * BRO-8441: slugLooksLikeDifferentShow read Talkin' Broadway's CamelCase
 * permalinks (/page/world/MuchAdoAboutNothing.html -> one token
 * "muchadoaboutnothing") as a DIFFERENT show, so maybeUpgradeUrl refused to
 * move a stub off TB's rotating /page/world/index.html url and every
 * collect-talkinbroadway-index run failed with "Stale merge: url, fullText".
 * Per CLAUDE.md rule 15 this require()s the real functions.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { slugLooksLikeDifferentShow, maybeUpgradeUrl, canUpgradeListingUrl } = require('./review-normalization.js');
const { holdsReview } = require('./talkinbroadway-index.js');

const TB_PERMALINK = 'https://www.talkinbroadway.com/page/world/MuchAdoAboutNothing.html';
const TB_INDEX = 'https://www.talkinbroadway.com/page/world/index.html';

test('a squashed CamelCase slug names its own show', () => {
  assert.equal(slugLooksLikeDifferentShow(TB_PERMALINK, { showTitle: 'Much Ado About Nothing' }), false);
  assert.equal(slugLooksLikeDifferentShow('https://www.curtainup.com/escapetomargaritaville18.html', { showTitle: 'Escape to Margaritaville' }), false);
  assert.equal(slugLooksLikeDifferentShow('https://www.theaterscene.com/ThereseRaquin.html', { showTitle: 'Therese Raquin' }), false);
});

test('a squashed slug of another show is still a different show', () => {
  assert.equal(slugLooksLikeDifferentShow('https://www.talkinbroadway.com/page/world/Hamlet.html', { showTitle: 'Much Ado About Nothing' }), true);
  assert.equal(slugLooksLikeDifferentShow('https://www.theatre.reviews/equus-review-theatre-royal-stratford-east', { showTitle: 'War Horse' }), true);
  // a 3-letter title word inside a long slug is not enough on its own
  assert.equal(slugLooksLikeDifferentShow('https://www.talkinbroadway.com/page/world/Cabaret.html', { showTitle: 'Cab' }), true);
});

test('one title word inside an unrelated compound is still a different show (review of 6acaecfbf)', () => {
  const cases = [
    ['https://example.com/theater/hamiltonian-theory-review', 'Hamilton'],
    ['https://example.com/theater/chicagoland-review', 'Chicago'],
    ['https://example.com/theater/catskill-review', 'Cats'],
    ['https://example.com/theater/companyname-review', 'Company'],
    ['https://example.com/theater/wickedgood', 'Wicked'],
    ['https://www.talkinbroadway.com/page/world/MuchMoreFun.html', 'Much Ado About Nothing'],
    ['https://www.talkinbroadway.com/page/world/NothingButTheTruth.html', 'Much Ado About Nothing'],
    // ship-check on d287183c7: a multi-word title plus a letter tail is another show
    ['https://www.talkinbroadway.com/page/world/PeterPanGoesWrong.html', 'Peter Pan'],
    ['https://www.talkinbroadway.com/page/world/IntoTheWoodsJr.html', 'Into the Woods'],
  ];
  for (const [url, showTitle] of cases) {
    assert.equal(slugLooksLikeDifferentShow(url, { showTitle }), true, `${showTitle} vs ${url}`);
  }
});

test('maybeUpgradeUrl moves a TB stub off the rotating index url onto its permalink', () => {
  const stub = {
    showId: 'much-ado-about-nothing-2026', outletId: 'talkinbroadway', criticName: 'Howard Miller',
    url: TB_INDEX, fullText: null, contentTier: 'stub', originalScore: null,
  };
  const upgraded = maybeUpgradeUrl(stub, TB_PERMALINK, 'test', { showTitle: 'Much Ado About Nothing' });
  assert.equal(upgraded, true);
  assert.equal(stub.url, TB_PERMALINK);
  assert.equal(stub.urlCorrectedFrom, TB_INDEX);
});

test('maybeUpgradeUrl moves a complete body stored under an index url onto the permalink', () => {
  const file = {
    showId: 'degenerates-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Marc Miller',
    url: 'https://www.talkinbroadway.com/page/ob/index.html', fullText: 'Theatre Review by Marc Miller ...', contentTier: 'complete',
  };
  assert.equal(maybeUpgradeUrl({ ...file, listingPageUrlManualClear: true }, 'https://www.talkinbroadway.com/page/ob/Degenerates.html', 'test', { showTitle: 'Degenerates' }), false);
  assert.equal(maybeUpgradeUrl(file, 'https://www.talkinbroadway.com/page/ob/Degenerates.html', 'test', { showTitle: 'Degenerates' }), true);
  assert.equal(file.url, 'https://www.talkinbroadway.com/page/ob/Degenerates.html');
  assert.equal(file.needsRefetch, true);
});

test('holdsReview: an unflagged file under a TB index url does not hold the show; a flagged one still does', () => {
  assert.equal(holdsReview({ url: 'https://www.talkinbroadway.com/page/ob/index.html', contentTier: 'complete' }), false);
  assert.equal(holdsReview({ url: 'https://www.talkinbroadway.com/page/ob/index.html', contentTier: 'complete', listingPageUrlManualClear: true }), true);
  assert.equal(holdsReview({ url: TB_INDEX, contentTier: 'invalid', wrongProduction: true }), true);
  assert.equal(holdsReview({ url: 'https://www.talkinbroadway.com/page/ob/Degenerates.html', contentTier: 'complete' }), true);
});

test('a squashed title plus a year still names the show', () => {
  assert.equal(slugLooksLikeDifferentShow('https://www.talkinbroadway.com/page/world/PeterPan2024.html', { showTitle: 'Peter Pan' }), false);
  assert.equal(slugLooksLikeDifferentShow('https://www.talkinbroadway.com/page/world/TheKiteRunner.html', { showTitle: 'The Kite Runner' }), false);
  assert.equal(slugLooksLikeDifferentShow('https://www.talkinbroadway.com/page/world/Ferryman2018.html', { showTitle: 'The Ferryman' }), false);
});

test('holdsReview keeps an index-url file held whenever maybeUpgradeUrl could not move it (ship-check on d287183c7)', () => {
  const INDEX = 'https://www.talkinbroadway.com/page/ob/index.html';
  const PERMALINK = 'https://www.talkinbroadway.com/page/ob/Degenerates.html';
  const base = { showId: 'degenerates-off-broadway-2026', outletId: 'talkinbroadway', criticName: 'Marc Miller', url: INDEX, fullText: 'Theatre Review by Marc Miller ...', contentTier: 'complete' };
  const blockers = {
    _locked: { _locked: true },
    urlVerified: { urlVerified: true },
    urlManualOverride: { urlManualOverride: true },
    duplicateOf: { duplicateOf: 'talkinbroadway--unknown.json' },
    isRoundupArticle: { isRoundupArticle: true },
    contentTierInvalid: { contentTier: 'invalid' },
    wrongShow: { wrongShow: true },
    originalScore: { originalScore: 'B+' },
    listingPageUrlManualClear: { listingPageUrlManualClear: true },
  };
  for (const [name, extra] of Object.entries(blockers)) {
    const file = { ...base, ...extra };
    assert.equal(canUpgradeListingUrl(file), false, `${name}: canUpgradeListingUrl`);
    assert.equal(holdsReview(file), true, `${name}: holdsReview`);
    // An unflagged 'invalid' body is bad content on its own, so maybeUpgradeUrl may still move it
    // when an ingest arrives; the collector just does not spend a page on it.
    if (name !== 'contentTierInvalid') {
      assert.equal(maybeUpgradeUrl({ ...file }, PERMALINK, 'test', { showTitle: 'Degenerates' }), false, `${name}: maybeUpgradeUrl`);
    }
  }
  assert.equal(canUpgradeListingUrl(base), true);
  assert.equal(holdsReview(base), false);
});

test('BRO-8441: a permalink an earlier merge folded into the index-url record still upgrades the slot', () => {
  const permalink = 'https://www.talkinbroadway.com/page/ob/11_17_26.html';
  const rec = {
    outletId: 'talkinbroadway', url: 'https://www.talkinbroadway.com/page/ob/index.html',
    fullText: 'Theatre Review ...', contentTier: 'complete', needsRefetch: true,
    mergedDuplicateUrls: [permalink],
  };
  assert.equal(maybeUpgradeUrl(rec, permalink, 'tb-index', { showTitle: 'The Good Thief' }), true);
  assert.equal(rec.url, permalink);
  assert.deepEqual(rec.mergedDuplicateUrls || [], []);
});

test('BRO-8441: a merged-duplicate url is still refused on a normal (non-listing) slot', () => {
  const other = 'https://www.nytimes.com/2026/11/20/theater/the-good-thief.html';
  const rec = {
    outletId: 'nytimes', url: 'https://www.nytimes.com/2026/11/19/theater/x-the-good-thief.html',
    fullText: '', needsRefetch: true, mergedDuplicateUrls: [other],
  };
  assert.equal(maybeUpgradeUrl(rec, other, 'x', { showTitle: 'The Good Thief' }), false);
});

test('BRO-8441: a scored index-url record carrying a merged-duplicate tombstone still refuses the swap', () => {
  const permalink = 'https://www.talkinbroadway.com/page/ob/11_17_26.html';
  const rec = {
    outletId: 'talkinbroadway', url: 'https://www.talkinbroadway.com/page/ob/index.html',
    fullText: 'x', contentTier: 'complete', needsRefetch: true, originalScore: 80,
    mergedDuplicateUrls: [permalink],
  };
  assert.equal(maybeUpgradeUrl(rec, permalink, 'tb-index', { showTitle: 'The Good Thief' }), false);
  assert.equal(rec.url, 'https://www.talkinbroadway.com/page/ob/index.html');
});

test('BRO-8441: a tombstoned url on another outlet host is not adopted on a listing slot', () => {
  const other = 'https://www.nytimes.com/2026/11/20/theater/the-good-thief.html';
  const rec = {
    outletId: 'talkinbroadway', url: 'https://www.talkinbroadway.com/page/ob/index.html',
    fullText: 'x', contentTier: 'complete', needsRefetch: true, mergedDuplicateUrls: [other],
  };
  assert.equal(maybeUpgradeUrl(rec, other, 'x', { showTitle: 'The Good Thief' }), false);
});

test('BRO-8441: listing-slot upgrade also works when judged on a preMergeSnapshot', () => {
  const permalink = 'https://www.talkinbroadway.com/page/ob/11_17_26.html';
  const snap = { outletId: 'talkinbroadway', url: 'https://www.talkinbroadway.com/page/ob/index.html', fullText: '', needsRefetch: true };
  const rec = { ...snap, fullText: 'merged', contentTier: 'complete', mergedDuplicateUrls: [permalink] };
  assert.equal(maybeUpgradeUrl(rec, permalink, 'tb-index', { showTitle: 'The Good Thief', preMergeSnapshot: snap }), true);
  assert.equal(rec.url, permalink);
});
