/**
 * BRO-9865: adding another market's production under a longer, subtitled title must
 * not make the guards reject the shorter-titled show's own page. Real case: the 2024
 * London "The Lightning Thief: The Percy Jackson Musical" entry made Playbill's 2019
 * Broadway roundup read as poisoned, and the scraper deletes pages that fail.
 *
 * Run: node --test scripts/lib/same-work-other-market.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
const THIEF = { id: 'the-lightning-thief-2019', title: 'The Lightning Thief', category: 'broadway', previewsStartDate: '2019-09-20', openingDate: '2019-10-16', closingDate: '2020-01-05' };
const THIEF_LONDON = { id: 'the-lightning-thief-the-percy-jackson-musical-off-west-end-2024', title: 'The Lightning Thief: The Percy Jackson Musical', category: 'off-west-end', openingDate: '2024-11-28' };
const CAROL = { id: 'a-christmas-carol-2022', title: 'A Christmas Carol', category: 'broadway', openingDate: '2022-11-21' };
const CAROL_WRONG = { id: 'christmas-carol-goes-wrong-west-end-2025', title: 'Christmas Carol Goes Wrong', category: 'west-end', openingDate: '2025-12-14' };
const CATS = { id: 'cats-2016', title: 'Cats', category: 'broadway', openingDate: '2016-07-31' };
const CATS_BALL = { id: 'cats-the-jellicle-ball-2026', title: 'Cats: The Jellicle Ball', category: 'broadway', openingDate: '2026-04-07' };
const shows = [THIEF, THIEF_LONDON, CAROL, CAROL_WRONG, CATS, CATS_BALL];
const { useShowsFixture } = require_('./shows-json-fixture.js');
process.on('exit', useShowsFixture(shows));

const { checkArchiveCategory } = require_('./archive-cache-guard.js');
const { quickTitleCheck } = require_('./quick-title-check.js');
const { validatePageMatchesShow } = require_('./page-validator.js');
const { isSubtitledForm } = require_('./same-work-other-market.js');

const PLAYBILL = 'Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical | Playbill';
const page = (title, date) => `<html><head><title>${title}</title>${date ? `<meta property="article:published_time" content="${date}T21:36:47-04:00">` : ''}</head><body></body></html>`;
const reason = (html, show) => { const c = checkArchiveCategory(html, show, []); return c.ok ? 'ok' : c.reason; };

test('all three guards accept the show\'s own page under the longer title', async () => {
  const html = page(PLAYBILL, '2019-10-16');
  assert.equal(reason(html, THIEF), 'ok');
  assert.equal(quickTitleCheck(html, THIEF.title, { log() {}, shows, showId: THIEF.id }), true);
  const v = await validatePageMatchesShow(html, THIEF.title, { openingYear: 2019, category: 'broadway', shows, skipLlm: true });
  assert.equal(v.valid, true, v.reason);
});

test('each missing signal keeps the page rejected', async () => {
  const rejected = {
    undated: page(PLAYBILL),
    'dated in another run': page(PLAYBILL, '2024-11-29'),
    'no market named': page(PLAYBILL.replace('Broadway’s ', ''), '2019-10-16'),
    'Off-Broadway named': page(PLAYBILL.replace('Broadway’s', 'Off-Broadway’s'), '2019-10-16'),
    'page-type boilerplate only': page('The Lightning Thief: The Percy Jackson Musical Broadway Reviews', '2019-10-16'),
  };
  for (const [name, html] of Object.entries(rejected)) {
    assert.equal(reason(html, THIEF), 'containing-title-sibling', name);
    assert.equal(quickTitleCheck(html, THIEF.title, { log() {}, shows, showId: THIEF.id }), false, name);
    const v = await validatePageMatchesShow(html, THIEF.title, { category: 'broadway', shows, skipLlm: true });
    assert.equal(v.valid, false, name);
  }
});

test('a different work, or a longer title in the same market, stays rejected', () => {
  assert.equal(reason(page('Reviews for Christmas Carol Goes Wrong on Broadway', '2022-11-22'), CAROL), 'containing-title-sibling');
  assert.equal(reason(page('Reviews for Cats: The Jellicle Ball on Broadway', '2016-08-01'), CATS), 'containing-title-sibling');
});

test('isSubtitledForm needs the short title, whole, before the punctuation', () => {
  assert.equal(isSubtitledForm('The Lightning Thief: The Percy Jackson Musical', 'The Lightning Thief'), true);
  assert.equal(isSubtitledForm('Tina – The Tina Turner Musical', 'Tina'), true);
  assert.equal(isSubtitledForm('Christmas Carol Goes Wrong', 'A Christmas Carol'), false);
  assert.equal(isSubtitledForm('Fun Home: A Memoir', 'Home'), false);
});
