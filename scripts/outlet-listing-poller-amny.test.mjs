/**
 * BRO-9429 cousin: amNY labels its reviews in the headline ("Review | 'Seven Guitars' gives August Wilson a bigger
 * sound") and only sometimes in the URL. The old /\/review-/ URL filter dropped Seven Guitars and Much Ado.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./lib/shows-json-fixture.js');
process.on('exit', useShowsFixture([]));
const { OUTLET_STRATEGY_CONFIG, applyRssFilters } = require('./outlet-listing-poller.js');

const c = OUTLET_STRATEGY_CONFIG.amny;
const B = 'https://www.amny.com';
const keeps = (headline, path) => applyRssFilters([{ headline, url: B + path }], c).length === 1;

test('amNY reviews are kept by headline label or by slug', () => {
  assert.ok(keeps("Review | \u2018Seven Guitars\u2019 gives August Wilson a bigger sound in a smaller room", '/entertainment/theater/seven-guitars-gives-august-wilson-a-bigger-sound/'));
  assert.ok(keeps("Review | \u2018Much Ado\u2019 with Hiddleston and Atwell is a confetti-filled blast", '/entertainment/theater/much-ado-hiddleston-atwell/'));
  assert.ok(keeps('Billy Crystal comes home', '/entertainment/broadway/review-billy-crystal-860/'));
});

test('amNY news, features and the year in review are dropped', () => {
  assert.ok(!keeps('2026 YEAR IN REVIEW: These are the 10 best Broadway and Off-Broadway shows this year', '/entertainment/broadway/best-broadway-off-broadway-shows-2026/'));
  assert.ok(!keeps("At 30, \u2018Chicago\u2019 remains a Broadway institution", '/entertainment/theater/at-30-chicago-remains-a-broadway-institution/'));
  assert.ok(!keeps("What\u2019s new on Broadway this winter, from \u2018Dolly\u2019 to \u2018Evita\u2019", '/news/new-broadway-shows-dolly-evita-winter-2026-2027/'));
});
