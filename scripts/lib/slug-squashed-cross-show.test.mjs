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
const { slugLooksLikeDifferentShow, maybeUpgradeUrl } = require('./review-normalization.js');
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
