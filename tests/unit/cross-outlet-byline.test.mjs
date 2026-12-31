// BRO-10359: a review credited to another outlet's critic is settled by the page's own printed name, in the run before
// the morning check. Before, the row only listed them and a session had to look each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const B = require('../../scripts/lib/cross-outlet-byline.js');
const { pageAuthor } = require('../../scripts/settle-cross-outlet-bylines.js');
const { isTriagedOut } = require('../../scripts/lib/cross-outlet-triage.js');
const { REPAIRS } = require('../../scripts/lib/morning-repairs.js');

const URL_ = 'https://www.newyorktheatreguide.com/reviews/review-of-lobby-hero';
const body = 'Kenneth Lonergan returns to a quiet lobby where a guard cannot keep a secret from the police officers upstairs. '.repeat(8);
const review = (over = {}) => ({ showId: 'lobby-hero-2018', outletId: 'nytg', criticName: 'William Wolf', url: URL_, fullText: body, ...over });
const show = { id: 'lobby-hero-2018', title: 'Lobby Hero', cast: [{ name: 'Michael Cera' }] };
const page = (author, text = body, title = 'Lobby Hero') => `<html><head><title>${title}</title><script type="application/ld+json">{"@type":"NewsArticle","author":{"@type":"Person","name":"${author}"}}</script></head><body><article><h1>${title}</h1><p>${text}</p></article></body></html>`;
const fetching = (html) => async () => ({ content: html });
const NOW = '2026-12-31T03:00:00Z';

test('the page confirms or corrects the name; without a page a doubtful name goes after two separate days', () => {
  assert.equal(B.decide(review(), 'William Wolf', true), 'confirm');
  assert.equal(B.decide(review(), 'Kathleen Campion', true), 'correct');
  assert.equal(B.decide(review(), null, true), 'retry');
  const tried = B.apply(review(), 'retry', NOW);
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 3_600_000), true, 'an hour later is the same failure');
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 24 * 3_600_000), false);
  assert.equal(B.decide(tried, null, true), 'unname');
  assert.equal(B.decide({ ...tried, url: 'https://x.com/other' }, null, true), 'retry', 'a new link starts again');
  assert.equal(B.decide(tried, null, false), 'keep', 'an accepted credit is never removed for an unreadable page');
});

test('a settled review no longer counts as a suspect, and keeps the name it had on record', () => {
  const none = () => null;
  assert.equal(isTriagedOut(review(), none), false);
  assert.equal(isTriagedOut(B.apply(review(), 'confirm', NOW), none), true);
  const c = B.corrected(review(), 'Kathleen Campion', NOW);
  assert.equal(isTriagedOut(c, none), true);
  assert.equal(c.crossOutletOriginalCritic, 'William Wolf');
  assert.equal(B.unnamed(review(), NOW).criticName, 'Unknown'); // the audit skips Unknown, the backfill looks for the name
  assert.equal(B.unnamed(review(), NOW).crossOutletOriginalCritic, 'William Wolf');
  assert.equal(isTriagedOut(B.apply(review(), 'retry', NOW), none), false, 'an unread page stays listed');
});

test('each accepted credit gets one read of its page', () => {
  const ok = review({ crossOutletVerified: true });
  assert.equal(B.verifiedUnread(ok), true);
  assert.equal(B.verifiedUnread(B.apply(ok, 'keep', NOW)), false);
  assert.equal(B.verifiedUnread({ ...ok, duplicateOf: 'x.json' }), false);
  assert.equal(B.verifiedUnread(review()), false);
});

test('the name is read off this review\'s page only', async () => {
  assert.equal(await pageAuthor(review(), show, { fetchPage: fetching(page('Kathleen Campion')) }), 'Kathleen Campion');
  // Cult of Love, Hollywood Reporter: the link opens a film still credited to a photo editor.
  assert.equal(await pageAuthor(review(), show, { fetchPage: fetching(page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6')) }), null);
  assert.equal(await pageAuthor(review({ fullText: '' }), show, { fetchPage: fetching(page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6')) }), null);
  assert.equal(await pageAuthor(review({ url: 'https://www.broadwayworld.com/article/Review-Roundup-LOBBY-HERO-20180326' }), show, { fetchPage: fetching(page('A.A. Cristi')) }), null, 'a roundup names its compiler');
  assert.equal(await pageAuthor(review(), show, { fetchPage: async () => { throw new Error('blocked'); } }), null);
});

test('a copy of a review already filed under its real critic points at it', () => {
  const real = review({ criticName: 'Kathleen Campion' });
  assert.equal(B.copyOf(review(), 'Kathleen Campion', [['nytg--kathleen-campion.json', real]]), 'nytg--kathleen-campion.json');
  for (const over of [{ url: `${URL_}-2` }, { outletId: 'variety' }, { duplicateOf: 'y.json' }, { wrongShow: true }, { criticName: 'Gillian Russo' }]) {
    assert.equal(B.copyOf(review(), 'Kathleen Campion', [['a.json', { ...real, ...over }]]), null, JSON.stringify(over));
  }
});

test('it runs before the Unknown-critic backfill, and the morning repairs name its row', () => {
  const yml = readFileSync(new URL('../../.github/workflows/enrich-reviews.yml', import.meta.url), 'utf8');
  const at = yml.indexOf('node scripts/settle-cross-outlet-bylines.js --apply');
  assert.ok(at > 0 && at < yml.indexOf('node scripts/backfill-unknown-critics.js'));
  assert.ok(REPAIRS.find((r) => r.workflow === 'enrich-reviews.yml').rows.includes('Data quality: cross-outlet attribution drift'));
});
