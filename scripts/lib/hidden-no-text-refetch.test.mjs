import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { needsHiddenTextFetch, applyHiddenTextFetch, hiddenFetchRunAllowed } = require('./hidden-no-text-refetch');
const { storedBody, isHiddenAsOtherRun } = require('./hidden-sibling-refile');

const NOW = Date.parse('2026-12-30T12:00:00Z');
const show = { id: 'x-west-end-2024', title: 'X', openingDate: '2024-03-10', closingDate: '2024-06-01', status: 'closed' };
const review = (extra = {}) => ({
  url: 'https://www.thereviewshub.com/x/', publishDate: '2024-03-12', wrongProduction: true,
  wrongProductionReason: 'Date guard: review predates the run', ...extra,
});
const body = 'A review of the show at this theatre. '.repeat(40);

test('a hidden review dated inside its own run with no article is fetched', () => {
  assert.equal(needsHiddenTextFetch(review(), show, NOW), true);
  assert.equal(needsHiddenTextFetch(review({ fullText: 'short stub' }), show, NOW), true);
  assert.equal(needsHiddenTextFetch(review({ fullText: 'x'.repeat(250) }), show, NOW), false);
});

test('left alone: text stored, wrong show, judged by a person, dated elsewhere, no url', () => {
  for (const extra of [
    { fullText: body }, { wrongFullText: body }, { wrongShow: true }, { wrongProduction: false },
    { wrongProductionReason: 'manual audit: the 2019 run' }, { publishDate: '2019-03-12' }, { publishDate: null }, { url: null },
  ]) assert.equal(needsHiddenTextFetch(review(extra), show, NOW), false, JSON.stringify(Object.keys(extra)));
});

test('a failed fetch waits 30 days', () => {
  const d = review();
  assert.equal(applyHiddenTextFetch(d, { why: 'fetch-failed' }, NOW), false);
  assert.equal(needsHiddenTextFetch(d, show, NOW + 29 * 86400000), false);
  assert.equal(needsHiddenTextFetch(d, show, NOW + 31 * 86400000), true);
});

test('a fetch held back by a spend cap is asked again next run', () => {
  const d = review();
  applyHiddenTextFetch(d, { why: 'capped' }, NOW);
  assert.equal(needsHiddenTextFetch(d, show, NOW + 1000), false);
  assert.equal(needsHiddenTextFetch(d, show, NOW + 2 * 86400000), true);
});

test('a stored fetch parks the text where the vote reads it and keeps the review hidden', () => {
  const d = review({ fullText: 'short stub' });
  assert.equal(applyHiddenTextFetch(d, { text: body, method: 'plain' }, NOW), true);
  assert.equal(storedBody(d), body.trim());
  assert.equal(d.fullText, 'short stub');
  assert.equal(d.wrongProduction, true);
  assert.equal(d.wrongProductionReason, 'Date guard: review predates the run');
  assert.equal(isHiddenAsOtherRun(d), true);
  assert.deepEqual(Object.keys(d).sort(), [...Object.keys(review({ fullText: 1 })), 'hiddenTextFetch', 'quarantinedWordCount', 'wrongFullText'].sort());
});

test('nothing is written when the flag was cleared meanwhile', () => {
  const d = review({ wrongProduction: false });
  assert.equal(applyHiddenTextFetch(d, { text: body }, NOW), false);
  assert.equal(d.wrongFullText, undefined);
});

test('a guessed date is not fetched for, and a stored stamp whose text was lost is', () => {
  assert.equal(needsHiddenTextFetch(review({ dateSource: 'archive-first-capture' }), show, NOW), false);
  assert.equal(needsHiddenTextFetch(review({ hiddenTextFetch: { at: new Date(NOW).toISOString(), outcome: 'stored' } }), show, NOW), true);
});

test('only ordinary and named-file runs queue them', () => {
  assert.equal(hiddenFetchRunAllowed({ priority: 'all' }), true);
  for (const no of [{ disabled: true }, { showFiltered: true }, { reasonFilters: 1 }, { contentTierFilter: 'stub' }, { priority: 'tier1' }, { outletTier: 'tier2' }]) {
    assert.equal(hiddenFetchRunAllowed(no), false, JSON.stringify(no));
  }
});

test('the collector sends these down the text-only path, never the ordinary write path', () => {
  const src = readFileSync(new URL('../collect-review-texts.js', import.meta.url), 'utf8');
  assert.match(src, /\(review\._hiddenTextFetch \? fetchHiddenText\(review\) : processReviewInner\(review\)\)/);
  const fn = src.slice(src.indexOf('async function fetchHiddenText'), src.indexOf('// BROWSER SETUP'));
  assert.doesNotMatch(fn, /updateReviewJson|discoverCorrectUrl|verifyFetchedContent|wrongProduction/);
});
