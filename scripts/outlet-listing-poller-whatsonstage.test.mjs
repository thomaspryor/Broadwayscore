/**
 * BRO-9430: the first pass kept missing WhatsOnStage reviews (The Lives of Others, The Afronauts, One Day, all
 * found later by audit-aggregator-gap).
 *  1. The feed urlFilter was /-review_\d+/. The big London openings slug as "<show>-review-<standfirst>_NNN",
 *     so One Day ("one-day-musical-review-more-of-an-amiable-west-end-fling-..._1739399") never left the feed.
 *  2. The byline reader required a single region ("||London|"); a touring review ("||London,Tour|") filed as
 *     Unknown and could collide with a flagged <outlet>--unknown.json slot, the way The Afronauts did (BRO-7471).
 * Fixture: item structure, links and headlines from https://www.whatsonstage.com/news/feed/?paged=2 (2026-12-15);
 * descriptions are synthetic (byline + region shape only, no review text).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([{ id: 'one-day-the-musical-west-end-2026', title: 'One Day – The Musical', venue: 'Garrick Theatre', market: 'west-end', category: 'west-end', status: 'open', openingDate: '2026-12-11' }]));
const poller = require('./outlet-listing-poller.js');
const { parseRssFeed, feedItemCritic, findMatchingShows } = require('./lib/outlet-listing-helpers');

const cfg = poller.OUTLET_STRATEGY_CONFIG.whatsonstage;
const xml = fs.readFileSync(new URL('./fixtures/whatsonstage-feed.xml', import.meta.url), 'utf8');
const items = parseRssFeed(xml, new Date('2026-01-01'));

test('whatsonstage reads the WordPress news feed plus a free deep page', () => {
  assert.equal(cfg.strategy, 'rss');
  assert.match(cfg.url, /whatsonstage\.com\/news\/feed\/$/);
  assert.deepEqual(poller.configFeedUrls(cfg).slice(1), ['https://www.whatsonstage.com/news/feed/?paged=2']);
  assert.equal(cfg.extraUrls[0].noPaid, true, 'deep page must never spend paid fetches');
});

test('One Day review ("-review-<standfirst>_NNN") survives the feed filter, news on the same show does not', () => {
  assert.ok(items.some((i) => /see-footage/.test(i.url)), 'fixture must hold the same-show news negative');
  const kept = poller.applyRssFilters(items, cfg).map((i) => i.url);
  assert.ok(kept.some((u) => u.includes('one-day-musical-review-more-of-an-amiable-west-end-fling')), 'One Day review dropped');
  assert.ok(kept.some((u) => u.includes('matthew-bournes-cinderella-at-sadlers-wells-and-on-tour-review_1739405')), 'old-form review dropped');
  assert.ok(!kept.some((u) => /see-footage|first-look/.test(u)), 'news items must stay filtered out');
});

test('the kept One Day item matches the show', () => {
  const show = { id: 'one-day-the-musical-west-end-2026', title: 'One Day – The Musical', venue: 'Garrick Theatre', market: 'west-end', category: 'west-end', status: 'open', openingDate: '2026-12-11' };
  const item = poller.applyRssFilters(items, cfg).find((i) => i.url.includes('one-day-musical-review'));
  const slug = new URL(item.url).pathname;
  assert.deepEqual(findMatchingShows(item.headline, slug, [show], item.description, { publishDate: item.publishDate }).map((s) => s.id), [show.id]);
});

test('urlFilter keeps every later-found review and drops round-ups', () => {
  const f = poller.WHATSONSTAGE_REVIEW_URL_FILTER;
  for (const u of [
    'https://www.whatsonstage.com/news/the-lives-of-others-review-keira-knightley-luke-thompson-and-stephen-dillane-bring-the-surveillance-thriller-to-the-stage_1736290/',
    'https://www.whatsonstage.com/news/one-day-musical-review-more-of-an-amiable-west-end-fling-than-a-lasting-romance_1739399/',
    'https://www.whatsonstage.com/news/the-afronauts-at-the-royal-court-review_1738037/',
    'https://www.whatsonstage.com/news/lear-review-ian-mckellen-deconstructs-shakespeare-and-death-at-the-yard-theatre_1738772/',
    'https://www.whatsonstage.com/news/eurotrash-review-ben-whishaw-and-kathryn-hunter-on-a-merry-messy-road-trip_1737755/',
    'https://www.whatsonstage.com/news/the-rise-and-fall-of-little-voice-at-the-national-theatre-and-on-tour-review_1739532/?googsrc=ai-uk',
  ]) assert.match(u, f, u);
  for (const u of [
    'https://www.whatsonstage.com/news/review-round-up-did-lion-dent-nunns-pride_6232/',
    'https://www.whatsonstage.com/news/one-day-musical-see-footage-from-the-west-end-premiere_1739481/',
    'https://www.whatsonstage.com/news/five-reasons-you-need-to-see-the-afronauts-at-the-royal-court_1737279/',
    'https://www.whatsonstage.com/news/the-lives-of-others-reviews-what-did-the-critics-think_1736300/',
  ]) assert.doesNotMatch(u, f, u);
});

test('byline is read from single- and multi-region descriptions', () => {
  const byUrl = (s) => items.find((i) => i.url.includes(s));
  assert.equal(feedItemCritic('whatsonstage', byUrl('one-day-musical-review')), 'Theo Bosanquet');
  assert.equal(feedItemCritic('whatsonstage', byUrl('matthew-bournes-cinderella')), 'Alex Wood', '"||London,Tour|" region list');
});
