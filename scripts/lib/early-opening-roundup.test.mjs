// BRO-9337 class guard (BRO-9320 Spring Awakening): a show that opened while shows.json still held a later
// openingDate / previews status must be detected from its own BWW Review Roundup, enter the poller window,
// and release dateless-revival holds on reviews listed in that roundup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { openingDateCorrectionFromRoundup, isEarlyOpeningPollCandidate } = require('./opening-signal.js');
const { shouldAutoClearDatelessRevival, listedInProductionRoundup } = require('./wrong-production-autoclear.js');

const URL_ = 'https://www.broadwayworld.com/article/Review-Roundup-SPRING-AWAKENING-Returns-Off-Broadway-20261214';
// The record as it stood before the fix: previews status, later date.
const stale = {
  id: 'spring-awakening-off-broadway-2026', title: 'Spring Awakening', status: 'previews',
  previewsStartDate: '2026-11-27', openingDate: '2026-12-20', openingDateSource: 'broadwayworld-opening-night',
  bwwRoundupUrl: URL_,
};
const now = new Date('2026-12-14T12:00:00Z');
const reached = (d) => Date.parse(d) <= now.getTime();

test('Spring Awakening dry run: roundup moves press night to 2026-12-13 and enters the poller window', () => {
  const fix = openingDateCorrectionFromRoundup(stale, reached);
  assert.equal(fix.date, '2026-12-13');
  assert.equal(fix.source, 'roundup-press-night');
  assert.equal(isEarlyOpeningPollCandidate(stale, now), true);
});

test('no correction when nothing is stale or evidence is wrong', () => {
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, openingDate: '2026-12-13' }, reached), null);
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, humanCorrectedOpeningDate: '2026-12-20' }, reached), null);
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, openingDateSource: 'ibdb' }, reached), null);
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, title: 'Hamilton' }, reached), null);
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, status: 'open' }, reached), null);
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, bwwRoundupUrl: URL_.replace('20261214', '20261230') }, reached), null);
  assert.equal(isEarlyOpeningPollCandidate({ ...stale, bwwRoundupUrl: undefined }, now), false);
});

test('dateless-revival hold releases for a review listed in this production roundup, not another show\'s', () => {
  const held = { wrongProduction: true, wrongProductionNote: 'Dateless revival guard: no usable date', bwwRoundupUrl: URL_ };
  assert.equal(shouldAutoClearDatelessRevival(held, { hasUsableDate: false }), false);
  assert.equal(shouldAutoClearDatelessRevival(held, { hasUsableDate: false, show: stale }), true);
  assert.equal(listedInProductionRoundup({ bwwRoundupUrl: 'https://www.broadwayworld.com/article/Review-Roundup-OTHER-20261214' }, stale), false);
  assert.equal(shouldAutoClearDatelessRevival({ ...held, humanReviewedWrongProduction: true }, { hasUsableDate: false, show: stale }), false);
});

test('review hardening: query string, upcoming status, whole-word title, invalid calendar date', () => {
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, bwwRoundupUrl: URL_ + '?utm=x#top' }, reached).date, '2026-12-13');
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, status: 'upcoming' }, reached).date, '2026-12-13');
  const am = { ...stale, title: 'America', bwwRoundupUrl: 'https://www.broadwayworld.com/article/Review-Roundup-AMERICAN-Buffalo-20261214' };
  assert.equal(openingDateCorrectionFromRoundup(am, reached), null); // substring only
  assert.equal(openingDateCorrectionFromRoundup({ ...stale, bwwRoundupUrl: URL_.replace('20261214', '20260230') }, () => true), null);
});

test('prior production roundup of the same show does not release a dateless hold', () => {
  const old = 'https://www.broadwayworld.com/article/Review-Roundup-SPRING-AWAKENING-Opens-20150101';
  const held = { wrongProduction: true, wrongProductionNote: 'Dateless revival guard: no usable date', bwwRoundupUrl: old };
  assert.equal(shouldAutoClearDatelessRevival(held, { hasUsableDate: false, show: { ...stale, bwwRoundupUrl: old } }), false);
});

test('accented title matches the unaccented roundup slug (diacritics folded)', () => {
  const cafe = { ...stale, title: 'Café Society', bwwRoundupUrl: 'https://www.broadwayworld.com/article/Review-Roundup-CAFE-SOCIETY-Opens-20261214' };
  assert.equal(openingDateCorrectionFromRoundup(cafe, reached)?.date, '2026-12-13');
});
