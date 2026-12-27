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
const THIEF = { id: 'the-lightning-thief-2019', title: 'The Lightning Thief', type: 'musical', category: 'broadway', previewsStartDate: '2019-09-20', openingDate: '2019-10-16', closingDate: '2020-01-05' };
const THIEF_LONDON = { id: 'the-lightning-thief-the-percy-jackson-musical-off-west-end-2024', title: 'The Lightning Thief: The Percy Jackson Musical', category: 'off-west-end', openingDate: '2024-11-28' };
const CAROL = { id: 'a-christmas-carol-2022', title: 'A Christmas Carol', category: 'broadway', openingDate: '2022-11-21' };
const CAROL_WRONG = { id: 'christmas-carol-goes-wrong-west-end-2025', title: 'Christmas Carol Goes Wrong', category: 'west-end', openingDate: '2025-12-14' };
const CATS = { id: 'cats-2016', title: 'Cats', type: 'musical', category: 'broadway', openingDate: '2016-07-31' };
const CATS_BALL = { id: 'cats-the-jellicle-ball-2026', title: 'Cats: The Jellicle Ball', category: 'broadway', openingDate: '2026-04-07' };
// Same title twice: the validator must still find the 2019 show by category + year.
const THIEF_OB = { ...THIEF, id: 'the-lightning-thief-off-broadway-2017', category: 'off-broadway', openingDate: '2017-04-04', previewsStartDate: null, closingDate: '2017-05-06' };
const DIRTY = { id: 'dirty-dancing-west-end-2026', title: 'Dirty Dancing', type: 'musical', category: 'west-end', openingDate: '2026-03-01' };
const DIRTY_OWE = { id: 'dirty-dancing-off-west-end-2023', title: 'Dirty Dancing: The Stage Musical', type: 'musical', category: 'off-west-end', openingDate: '2023-02-01' };
const OTHELLO = { id: 'othello-2025', title: 'Othello', type: 'play', category: 'broadway', openingDate: '2025-03-23' };
const REMIX = { id: 'othello-the-remix-off-broadway-2016', title: 'Othello: The Remix', category: 'off-broadway', openingDate: '2016-11-16' };
const OBAMA = { id: '44-off-broadway-2025', title: '44', type: 'musical', category: 'off-broadway', openingDate: '2025-11-06' };
const OBAMA_REG = { id: '44-the-obama-musical-regional-2024', title: '44: The Obama Musical', category: 'regional', openingDate: '2024-03-01' };
const THIEF_RETURNS = { id: 'the-lightning-thief-returns-regional-2022', title: 'The Lightning Thief Returns', category: 'regional', openingDate: '2022-03-01' };
const WINK = { id: 'wink-west-end-2024', title: 'Wink', type: 'musical', category: 'west-end', openingDate: '2024-05-01' };
const WINK_BWAY = { id: 'wink-the-pat-musical-2025', title: 'Wink: The Pat Musical', category: 'broadway', openingDate: '2025-05-01' };
const shows = [WINK, WINK_BWAY, THIEF_RETURNS, OBAMA, OBAMA_REG, THIEF, THIEF_LONDON, THIEF_OB, CAROL, CAROL_WRONG, CATS, CATS_BALL, DIRTY, DIRTY_OWE, OTHELLO, REMIX];
const { useShowsFixture } = require_('./shows-json-fixture.js');
process.on('exit', useShowsFixture(shows));

const { checkArchiveCategory } = require_('./archive-cache-guard.js');
const { quickTitleCheck } = require_('./quick-title-check.js');
const { validatePageMatchesShow } = require_('./page-validator.js');
const { isMusicalSubtitleForm } = require_('./same-work-other-market.js');

const PLAYBILL = 'Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical | Playbill';
const page = (title, date) => `<html><head><title>${title}</title>${date ? `<meta property="article:published_time" content="${date}T21:36:47-04:00">` : ''}</head><body></body></html>`;
const reason = (html, show) => { const c = checkArchiveCategory(html, show, []); return c.ok ? 'ok' : c.reason; };

test('all three guards accept the show\'s own page under the longer title', async () => {
  const html = page(PLAYBILL, '2019-10-16');
  assert.equal(reason(page('The Verdict: Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical | Playbill', '2019-10-16'), THIEF), 'ok');
  assert.equal(reason(html, THIEF), 'ok');
  assert.equal(quickTitleCheck(html, THIEF.title, { log() {}, shows, showId: THIEF.id }), true);
  const v = await validatePageMatchesShow(html, THIEF.title, { openingYear: 2019, category: 'broadway', shows, skipLlm: true });
  assert.equal(v.valid, true, v.reason);
});

test('numeric apostrophe entities and Off-Broadway wording are read too', async () => {
  for (const e of ['&#8217;', '&#x2019;', '&#39;']) assert.equal(reason(page(PLAYBILL.replace('’', e), '2019-10-16'), THIEF), 'ok', e);
  for (const t of ['Review Roundup: 44: THE OBAMA MUSICAL Opens Off-Broadway', 'Review Roundup: 44: The Obama Musical Opens Off-Broadway | Broadway World', '\n  Review Roundup: 44: The Obama Musical Opens Off-Broadway | Talkin&#39; Broadway\n', 'Read Reviews for Off-Broadway’s 44: The Obama Musical | Playbill']) {
    assert.equal(reason(page(t, '2025-11-07'), OBAMA), 'ok', t);
    assert.equal(quickTitleCheck(page(t, '2025-11-07'), '44', { log() {}, shows, showId: OBAMA.id }), true, t);
    const v = await validatePageMatchesShow(page(t, '2025-11-07'), '44', { targetShow: OBAMA, shows, skipLlm: true });
    assert.deepEqual([v.valid, v.confidence], [true, 1], 'decided without the LLM tiebreaker');
  }
});

test('another title or another market on the page still rejects it', async () => {
  assert.equal(reason(page('Off-Broadway’s 44: The Obama Musical Transfers to Broadway', '2025-12-20'), OBAMA), 'containing-title-sibling');
  const w = (t) => reason(page(t, '2024-05-02'), WINK);
  for (const t of ['Wink: The Pat Musical (West End) Reviews', 'Review Roundup: WINK: THE PAT MUSICAL Opens in the West End']) assert.equal(w(t), 'ok', t);
  assert.equal(w('Wink: The Pat Musical (West End) Transfers to Broadway'), 'containing-title-sibling');
  const both = page('Review Roundup: 44: THE OBAMA MUSICAL, Off-Broadway Hit, Opens on Broadway', '2025-12-20');
  assert.equal(reason(both, OBAMA), 'containing-title-sibling');
  const valid = async (title, h2) => (await validatePageMatchesShow(page(title, '2019-10-16').replace('<body>', `<body><h2>${h2}</h2>`), THIEF.title, { targetShow: THIEF, shows, skipLlm: true })).valid;
  assert.equal(await valid('Some Other Show (Broadway) Reviews', 'The Lightning Thief: The Percy Jackson Musical'), false);
  assert.equal(await valid(PLAYBILL, 'The Lightning Thief Returns'), false);
  assert.equal(await valid(PLAYBILL, 'Read the reviews'), true);
  assert.equal(await valid('The Lightning Thief - The Percy Jackson Musical on Broadway - Reviews', ''), true);
  assert.equal(await valid(PLAYBILL, 'The Lightning Thief: The Percy Jackson Musical National Tour'), false);
  assert.equal(reason(page('Off-Broadway’s 44: The Obama Musical Transfers to Broadway Direct From Its Sold-Out Run', '2025-11-20'), OBAMA), 'containing-title-sibling');
});

test('targetShow settles a title that repeats within one year', async () => {
  const twins = [...shows, { ...THIEF, id: 'the-lightning-thief-off-broadway-2019', category: 'off-broadway' }];
  const run = (extra) => validatePageMatchesShow(page(PLAYBILL, '2019-10-16'), THIEF.title, { openingYear: 2019, shows: twins, skipLlm: true, ...extra });
  assert.equal((await run({})).valid, false);
  assert.equal((await run({ targetShow: THIEF })).valid, true);
});

test('each missing signal keeps the page rejected', async () => {
  const rejected = {
    undated: page(PLAYBILL),
    'dated in another run': page(PLAYBILL, '2024-11-29'),
    'no market named': page(PLAYBILL.replace('Broadway’s ', ''), '2019-10-16'),
    'Off-Broadway named': page(PLAYBILL.replace('Broadway’s', 'Off-Broadway’s'), '2019-10-16'),
    'possessive names a performer': page('Reviews of The Lightning Thief: The Percy Jackson Musical, Starring Broadway’s Jane Doe | Playbill', '2019-10-16'),
    'tour headed to Broadway': page('Review Roundup: The Lightning Thief: The Percy Jackson Musical National Tour, Before It Lands on Broadway', '2019-09-01'),
    'moved Off-Broadway': page(PLAYBILL.replace(' | Playbill', ' Opens Off-Broadway'), '2019-12-01'),
    'U.K.': page('Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical Heads to the U.K. | Playbill', '2019-10-17'),
    'tours': page('Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical Launches National Tours | Playbill', '2019-10-17'),
    'film': page('Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical Movie Announced | Playbill', '2019-10-17'),
    'album': page('Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical Releases Cast Album | Playbill', '2019-10-17'),
    'off-market West End': page('Review Roundup: The Lightning Thief: The Percy Jackson Musical Opens in the West End', '2019-10-17'),
    'regional city': page('Read Reviews for Broadway’s The Lightning Thief: The Percy Jackson Musical Opens in Chicago | Playbill', '2019-10-17'),
    'also names London': page(PLAYBILL.replace(' | Playbill', ', Now in the West End | Playbill'), '2019-10-17'),
    'Show Score /broadway-shows/ URL only': page('The Lightning Thief: The Percy Jackson Musical', '2019-10-16').replace('</head>', '<link rel="canonical" href="https://www.show-score.com/broadway-shows/the-lightning-thief"></head>'),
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
  assert.equal(reason(page('Reviews for Othello: The Remix on Broadway', '2025-03-24'), OTHELLO), 'containing-title-sibling');
  assert.equal(reason(page('Dirty Dancing: The Stage Musical (West End) Reviews', '2026-03-02'), DIRTY), 'containing-title-sibling');
});

test('isMusicalSubtitleForm needs the short title, whole, before the punctuation', () => {
  assert.equal(isMusicalSubtitleForm('The Lightning Thief: The Percy Jackson Musical', 'The Lightning Thief'), true);
  assert.equal(isMusicalSubtitleForm('Tina – The Tina Turner Musical', 'Tina'), true);
  assert.equal(isMusicalSubtitleForm('Christmas Carol Goes Wrong', 'A Christmas Carol'), false);
  assert.equal(isMusicalSubtitleForm('Fun Home: A Musical', 'Home'), false);
  assert.equal(isMusicalSubtitleForm('Othello: The Remix', 'Othello'), false);
});
