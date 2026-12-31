// BRO-10359: a review credited to another outlet's critic is settled by the page's own printed name, in the run before
// the morning check. Before, the row only listed them and a session had to look each time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const B = require('../../scripts/lib/cross-outlet-byline.js');
const { readPage } = require('../../scripts/settle-cross-outlet-bylines.js');
const { isTriagedOut } = require('../../scripts/lib/cross-outlet-triage.js');
const { REPAIRS } = require('../../scripts/lib/morning-repairs.js');

const URL_ = 'https://www.newyorktheatreguide.com/reviews/review-of-lobby-hero';
const body = 'Kenneth Lonergan returns to a quiet lobby where a guard cannot keep a secret from the police officers upstairs. '.repeat(8);
const review = (over = {}) => ({ showId: 'lobby-hero-2018', outletId: 'nytg', criticName: 'William Wolf', url: URL_, fullText: body, ...over });
const show = { id: 'lobby-hero-2018', title: 'Lobby Hero', cast: [{ name: 'Michael Cera' }] };
const page = (author, text = body, title = 'Lobby Hero') => `<html><head><title>${title}</title><script type="application/ld+json">{"@type":"NewsArticle","author":{"@type":"Person","name":"${author}"}}</script></head><body><article><h1>${title}</h1><p>${text}</p></article></body></html>`;
const fetching = (html) => async () => ({ content: html });
const NOW = new Date().toISOString(); // the real clock: isUnverifiable lapses after 30 days, so a fixed date would fail in a month

const names = (only, ...more) => ({ names: [only, ...more].filter(Boolean), only });
const none = () => null;

test('the page confirms or corrects the name; an unreadable page never takes a name away', () => {
  assert.equal(B.decide(review(), names('William Wolf'), true), 'confirm');
  assert.equal(B.decide(review(), names('Kathleen Campion'), true), 'correct');
  assert.equal(B.decide(review(), names('Kathleen Campion', 'William Wolf'), true), 'confirm', 'any author on the page counts');
  assert.equal(B.decide(review(), { names: ['Kathleen Campion'], only: null }, true), 'retry', 'a page that may not correct');
  assert.equal(B.decide(review(), null, true), 'retry');
  const tried = B.apply(review(), 'retry', NOW, 'the page did not open');
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 3_600_000), true, 'an hour later is the same failure');
  assert.equal(B.tooSoon(tried, Date.parse(NOW) + 24 * 3_600_000), false);
  assert.equal(B.decide(tried, null, true), 'unverifiable');
  for (const other of [{ url: 'https://x.com/other' }, { criticName: 'Gillian Russo' }]) {
    assert.equal(B.decide({ ...tried, ...other }, null, true), 'retry', 'a new link or name starts again');
    assert.equal(B.tooSoon({ ...tried, ...other }, Date.parse(NOW)), false);
  }
  assert.equal(B.decide(tried, null, false), 'keep');
  assert.equal(B.apply(tried, 'unverifiable', NOW).criticName, 'William Wolf');
  assert.equal(B.decide(B.apply(review(), 'refused', NOW), null, true), 'retry', 'a refused correction is not a page without a name');
});

test('a settled review no longer counts as a suspect, and keeps the name it had on record', () => {
  assert.equal(isTriagedOut(review(), none), false);
  assert.equal(isTriagedOut(B.apply(review(), 'confirm', NOW), none), true);
  const c = B.corrected(review(), 'Kathleen Campion', NOW);
  assert.equal(isTriagedOut(c, none), true);
  assert.equal(c.crossOutletOriginalCritic, 'William Wolf');
  assert.equal(isTriagedOut(B.copy(review(), 'nytg--kathleen-campion.json', 'Kathleen Campion', NOW), none), true);
  const gone = B.apply(review(), 'unverifiable', NOW);
  assert.equal(isTriagedOut(gone, none), true);
  assert.equal(isTriagedOut({ ...gone, criticName: 'Gillian Russo' }, none), false, 'a later name is a new question');
  assert.equal(isTriagedOut({ ...gone, url: `${URL_}-2` }, none), false);
  assert.equal(isTriagedOut(B.apply(review(), 'retry', NOW), none), false, 'an unread page stays listed');
  assert.equal(isTriagedOut(B.apply(review(), 'refused', NOW), none), false, 'a name the page contradicts stays listed');
  assert.equal(isTriagedOut(review({ criticNameManual: true }), none), true);
});

test('each accepted credit gets one read of its page; hand-set and locked ones none', () => {
  const ok = review({ crossOutletVerified: true });
  assert.equal(B.verifiedUnread(ok), true);
  assert.equal(B.verifiedUnread(B.apply(ok, 'keep', NOW)), false);
  assert.equal(B.verifiedUnread({ ...ok, duplicateOf: 'x.json' }), false);
  assert.equal(B.verifiedUnread({ ...ok, criticNameManual: true }), false);
  assert.equal(B.verifiedUnread({ ...ok, _locked: true }), false);
  assert.equal(B.verifiedUnread(review()), false);
});

test('page data never overrides what the outlet rule or the printed credit says', () => {
  assert.deepEqual(B.namesOnPage({ criticName: null, source: 'outlet-rule-none' }, ['David Gordon']), { names: [], only: null }, 'TheaterMania posting editor');
  assert.deepEqual(B.namesOnPage({ criticName: 'Zachary Stewart', source: 'outlet-rule' }, ['David Gordon']), names('Zachary Stewart'));
  assert.deepEqual(B.namesOnPage({ criticName: null, source: null }, ['Kenneth Lonergan'], ['Kenneth Lonergan']), names(null), 'the playwright did not review it');
  assert.equal(B.namesOnPage({ criticName: null, source: null }, ['A Person', 'B Person']).only, null);
  assert.equal(B.namesOnPage({ criticName: 'A Person', source: 'markup', bylineConflict: { visible: 'B Person' } }, []).only, null);
});

test('the name is read off this review\'s page only', async () => {
  const registry = { outlets: { nytg: { domain: 'newyorktheatreguide.com' } } };
  const read = (over, html, opts = {}) => readPage(review(over), show, { registry, fetchPage: fetching(html), ...opts });
  assert.equal((await read({}, page('Kathleen Campion'))).page.only, 'Kathleen Campion');
  // Cult of Love, Hollywood Reporter: the link opens a film still credited to a photo editor.
  assert.equal((await read({}, page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6'))).page, null);
  assert.equal((await read({ fullText: '' }, page('Peter Tomka', 'The Beekeeper Everett H 2024', 'Still 6'))).page, null);
  // Nothing stored to compare: a news item names the show too, so it may confirm and never correct.
  const news = (await read({ fullText: '' }, page('Kathleen Campion'))).page;
  assert.deepEqual([news.only, news.names.includes('Kathleen Campion')], [null, true]);
  assert.equal((await read({ url: 'https://www.broadwayworld.com/article/Review-Roundup-LOBBY-HERO-20180326' }, page('A.A. Cristi'))).page, null, 'a roundup names its compiler');
  assert.equal((await read({ url: 'https://variety.com/2018/lobby-hero' }, page('William Wolf'))).page, null, "another outlet's page says nothing about this one");
});

test('only a page that did not open is worth a paid try', async () => {
  const registry = { outlets: { nytg: { domain: 'newyorktheatreguide.com' } } };
  const blocked = async (fetchPage) => (await readPage(review(), show, { registry, fetchPage })).blocked;
  assert.equal(await blocked(async () => { throw new Error('blocked'); }), true);
  assert.equal(await blocked(fetching(page('Peter Tomka', 'A gallery of film stills from the year, chosen by our photo desk for readers. '.repeat(12), 'Stills'))), false);
  assert.equal(await blocked(fetching(page('Staff'))), false);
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

// BRO-7391: the reviews behind the row in November and December 2026 (BRO-6860, 6976, 7038, 10147), each settled by
// hand at the time. On 2026-12-31 the same reader named the right critic on three pages and could not read the others.
const PAST = [
  ['theatrely', 'Christian Lewis', true], ['dctheatrescene', 'Richard Seff', true], ['newsday', 'Joe Dziemianowicz', true],
  ['theatermania', 'Iris Fanger'], ['cervelli-on-stage', 'Joseph Cervelli'], ['curtainup', 'Elizabeth Ahlfors'], ['howlround', 'Jonathan Mandell'],
  ['dailybeast', 'Janice Kaplan'], ['washpost', 'Mark Kennedy'], ['nytg', 'Diandra Rivera'],
];
test('BRO-7391: every past case leaves the list by itself, at the latest on the second night', () => {
  const nights = [new Date(Date.parse(NOW) - 86_400_000).toISOString(), NOW];
  for (const [outletId, criticName, readable] of PAST) {
    const page = readable ? names(criticName) : null;
    let d = review({ outletId, criticName });
    assert.equal(isTriagedOut(d, none), false, `${outletId} starts on the list`);
    let reads = 0;
    for (const at of nights) {
      if (isTriagedOut(d, none)) break;
      assert.equal(B.tooSoon(d, Date.parse(at)), false);
      d = B.apply(d, B.decide(d, page, true), at);
      reads++;
    }
    assert.equal(isTriagedOut(d, none), true, `${outletId}--${criticName} is still listed`);
    assert.equal(reads, readable ? 1 : 2);
    assert.equal(d.criticName, criticName, 'the credit is never lost on the way');
  }
});
