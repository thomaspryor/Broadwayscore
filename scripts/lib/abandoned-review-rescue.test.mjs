// BRO-7131: abandoned "found but never fetched" reviews are retried, then escalated, never dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const r = require('./abandoned-review-rescue.js');

const show = { id: 'tosca-x', title: 'Tosca' };
const row = { file: 'tosca-x/bachtrack--a.json', show: 'tosca-x', outletId: 'bachtrack', recent: true, bucket: 'url_content_mismatch' };
const good = 'https://bachtrack.com/review-tosca-miskimmon-english-national-opera-london-october-2026';

test('stored non-review verdicts exclude link cards and film indexes', () => {
  const linkCard = { url: good, outlet: 'OpeningNight.Online', criticName: 'Edward A Kliszus', publishDate: '2026-10-16', isNonReview: true };
  const filmIndex = { url: 'https://example.com/wuthering-heights-reviews', outlet: 'letterboxd', criticName: 'Unknown', isNonReview: true };
  for (const data of [linkCard, filmIndex, { ...linkCard, isNonReview: false, headline: 'Film reviews index' }, { ...linkCard, isNonReview: false, wrongProduction: true }]) {
    assert.notEqual(r.candidate({ row, data, show, tier: 3 }), null);
  }
});

test('a real blocked review with stored metadata and show evidence, or a manually sourced record, remains eligible', () => {
  const review = { url: 'https://example.com/opaque', outlet: 'Bachtrack', criticName: 'Roy Westbrook', publishDate: '2026-11-30', source: 'google-news-rss' };
  assert.equal(r.candidate({ row, data: review, show, tier: 3 }).reason, 'no-show-evidence');
  for (const evidence of [{ outletHeadline: 'Tosca review: Miskimmon\'s ENO staging' }, { dtliExcerpt: 'A gripping night.' }, { sources: ['site-search', 'westendtheatre'] },
    { incompleteDetail: 'show mentioned 0× (below 1 threshold for 1049-char text, titleMatch=true)' }]) {
    assert.equal(r.candidate({ row, data: { ...review, ...evidence }, show, tier: 3 }), null, JSON.stringify(evidence));
  }
  assert.equal(r.candidate({ row, data: { url: good, outlet: 'Weekend Notes', criticName: 'Unknown', ingestOrigin: 'manual' }, show, tier: 3 }), null);
  assert.notEqual(r.candidate({ row, data: { url: good, outlet: 'site', criticName: 'Unknown' }, show, tier: 3 }), null);
});

// BRO-8696: the cards kept coming because nothing tied a search hit to the show but URL words.
test('a blocked URL for another production from the same outlet is never retried (Bachtrack site-search noise)', () => {
  const other = {
    url: 'https://bachtrack.com/review-nozze-figaro-pountney-conta-bucharest-national-opera-october-2026',
    outlet: 'Bachtrack', criticName: 'Peter Quantrill', publishDate: '2026-10-20', source: 'site-search',
    fullText: 'Le nozze di Figaro in Bucharest: Pountney stages the Mozart comedy with wit and a sure ensemble.',
  };
  assert.equal(r.candidate({ row, data: other, show, tier: 3 }).reason, 'no-show-evidence');
  const otherTitle = { ...other, incompleteDetail: 'show mentioned 0× (below 3 threshold for 3057-char text)' };
  assert.equal(r.candidate({ row, data: otherTitle, show, tier: 3 }).reason, 'no-show-evidence');
  // Even a slug that names the show is not evidence: unflagged link cards and film review indexes stay out.
  const linkCard = { url: good, outlet: 'OpeningNight.Online', criticName: 'Edward A Kliszus', publishDate: '2026-10-16', source: 'opening-night-discovery' };
  assert.equal(r.candidate({ row, data: linkCard, show, tier: 3 }).reason, 'no-show-evidence');
});

test('showEvidence ignores wrong-text fields and names what it found', () => {
  assert.equal(r.showEvidence({ wrongFullText: 'Tosca at ENO', garbageFullText: 'Tosca' }, show), null);
  assert.equal(r.showEvidence({ ingestOrigin: 'manual' }, show), 'manual');
  assert.equal(r.showEvidence({ fullText: 'ENO revives Tosca.' }, show), 'text:fullText');
  assert.equal(r.showEvidence({ source: 'playbill-verdict' }, show), 'aggregator:playbill-verdict');
});

test('tier 1-2, counted outlets, old shows and dead URLs are left to other paths', () => {
  assert.equal(r.candidate({ row, data: { url: good }, show, tier: 1 }).reason, 'tier-1-2-has-own-sweep');
  assert.equal(r.candidate({ row, data: { url: good }, show, tier: 3, countedOutlets: new Set(['bachtrack']) }).reason, 'outlet-already-counted');
  assert.equal(r.candidate({ row: { ...row, recent: false }, data: { url: good }, show, tier: 3 }).reason, 'not-recent');
  assert.equal(r.candidate({ row: { ...row, bucket: 'url_dead' }, data: { url: good }, show, tier: 3 }).reason, 'bucket:url_dead');
});

test('retry twice, spaced, then escalate once', () => {
  const now = Date.parse('2026-11-08T00:00:00Z');
  const ledger = {};
  assert.equal(r.decide(ledger.u, now), 'retry');
  r.recordAttempt(ledger, 'u', { show: 's' }, now);
  assert.equal(r.decide(ledger.u, now + 864e5), 'wait');
  assert.equal(r.decide(ledger.u, now + 30 * 864e5, 'bot_blocked'), 'escalate'); // block pages: one retry
  assert.equal(r.decide(ledger.u, now + r.RETRY_SPACING_DAYS * 864e5), 'retry');
  r.recordAttempt(ledger, 'u', {}, now + r.RETRY_SPACING_DAYS * 864e5);
  assert.equal(ledger.u.attempts, r.MAX_ATTEMPTS);
  assert.equal(ledger.u.show, 's');
  assert.equal(r.decide(ledger.u, now + 30 * 864e5), 'escalate');
  ledger.u.escalatedAt = '2026-12-01T00:00:00Z';
  assert.equal(r.decide(ledger.u, now + 30 * 864e5), 'escalated');
});
