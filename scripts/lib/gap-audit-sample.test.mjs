// BRO-9489: fixtures from the BRO-9446 30-row hand audit (data/audit/bro9446-classifier-audit-2026-12-16.json,
// rows by 1-based index). The audit found whole reviews left open as TRUNCATED_OTHER, GARBAGE_PAGE garbage_content
// and URL_WRONG_PAGE because the end-marker test only ran for "Short text" tiers. Review text is copyrighted and
// lives in the private repo, so each fixture is synthetic prose with the audited row's SHAPE (class, tier reason,
// signals, length and its real last line's form). Requires the real classifier; no logic is copied here.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('./shows-json-fixture.js');
process.on('exit', useShowsFixture([])); // validateTerminal looks shows up by id; never the live file
const { classifyTextGap, endMarkerComplete } = require('./text-gap-classify.js');

const NOW = Date.parse('2026-12-16T00:00:00Z');
const PROSE = 'The company sings well and the second act moves quickly, though the book sags in places and the staging never quite earns its final image. ';
const body = (words) => PROSE.repeat(30).split(' ').filter(Boolean).slice(0, words).join(' ').replace(/[,.]?$/, '.');

const SHOW = { id: 'the-lantern-keeper-2022', title: 'The Lantern Keeper', openingDate: '2022-08-01' };
const review = (over = {}) => ({
  showId: SHOW.id, outletId: 'example', criticName: 'A Critic', url: 'https://example.com/review',
  contentTier: 'truncated', contentTierReason: 'Missing proper ending or other signals',
  fetchMethod: 'scrapingbee', textFetchedAt: '2026-10-01T00:00:00Z', ...over,
});
const ff = (failureReason) => ({ reviewId: `${SHOW.id}/example--a-critic.json`, failureReason, failureCount: 3 });
const classify = (r, entry = null, show = SHOW) => classifyTextGap(r, entry, { nowMs: NOW, show });

// ---- positives: audit false gaps now parked as probably complete --------------------------------------------

test('row 6 shape (thestage, GARBAGE_PAGE garbage_content): whole review that names its show and ends with a run listing is probably complete', () => {
  const r = review({ outletId: 'thestage', fullText: `The Lantern Keeper: compelling drama. ${body(400)} Until May 19, then at Dumfries and Galloway Arts Festival May 28-June 1 dgartsfestival.org.uk` });
  const g = classify(r, ff('garbage_content'));
  assert.equal(g.gapClass, 'FALSE_TRUNCATION_SUSPECT', JSON.stringify(g));
  assert.equal(g.subclass, 'end_marker:run_dates');
  assert.equal(g.open, true); // parked (probably_complete), still counted open
  // the real row 6 never names its show (The Stage keeps the title in the headline, not the body): a garbage page
  // that does not name its show cannot be told from another show's review, so it stays open by design (ship-check)
  const unnamed = { ...r, fullText: r.fullText.replace('The Lantern Keeper: compelling drama. ', '') };
  assert.equal(classify(unnamed, ff('garbage_content')).gapClass, 'GARBAGE_PAGE');
});

test('row 17 (media-mikes, TRUNCATED_OTHER): star-rating + ticket ending behind a WordPress "Filed Under" line', () => {
  const r = review({
    outletId: 'media-mikes',
    fullText: `${body(330)} “The Lantern Keeper” receives a total of three out of five stars. It plays at Starlight through Sunday. For tickets to see this or future shows, please click HERE . Filed Under: Theatre Reviews Tagged With:`,
  });
  const g = classify(r);
  assert.equal(g.gapClass, 'FALSE_TRUNCATION_SUSPECT', JSON.stringify(g));
  assert.equal(g.subclass, 'end_marker:stars');
});

test('TRUNCATED_OTHER with a "Tags:" tail and a run-dates listing (chicagostageandscreen shape) is probably complete', () => {
  const r = review({ fullText: `${body(300)} Through April 2 at Writers Theatre, Glencoe. For tickets go to https://www.writerstheatre.org/once Tags: Rosie Roche Once Raves Theater Musical` });
  assert.equal(classify(r).subclass, 'end_marker:run_dates');
});

test('rows 19/25 shape (URL_WRONG_PAGE): a whole review that names its own show and ends with a listing is probably complete', () => {
  const r = review({ fullText: `The Lantern Keeper arrives in town. ${body(400)} ★★★★☆ To January 26, nationaltheatre.org.uk` });
  const g = classify(r, ff('url_content_mismatch'));
  assert.equal(g.gapClass, 'FALSE_TRUNCATION_SUSPECT', JSON.stringify(g));
  assert.equal(g.subclass, 'end_marker:run_dates');
});

// ---- negatives: audit real gaps of the same classes stay open --------------------------------------------------

test('row 1 (GARBAGE_PAGE): a 51-word cancellation notice ending "Share:" stays GARBAGE_PAGE', () => {
  const r = review({ contentTierReason: 'Short text (51 words)', fullText: 'Assassins cancels remaining performances due to Covid. All ticket holders will be refunded. Please email the box office with any questions. Share:' });
  assert.equal(classify(r, ff('garbage_content')).gapClass, 'GARBAGE_PAGE');
});

test('row 27 (GARBAGE_PAGE): nav and ad copy ending in a section label stays GARBAGE_PAGE', () => {
  const r = review({ contentTierReason: 'Short text (116 words)', fullText: `${body(110)} Cascais is calling! Your next escape starts here. Malik Haddington-Ahmed • Travel` });
  assert.equal(classify(r, ff('garbage_content')).gapClass, 'GARBAGE_PAGE');
});

test('row 18 (TRUNCATED_OTHER): ticket-seller blurb ending "Read more" with a paywall reason stays TRUNCATED_OTHER', () => {
  const r = review({
    contentTierReason: 'Truncation detected: paywall_or_login_prompt, has_footer_junk', truncationSignals: ['no_ending_punctuation'],
    fullText: `${body(160)} Booking until May 3 2026, this is a show that will leave the West End breathless. Read more`,
  });
  assert.equal(classify(r).gapClass, 'TRUNCATED_OTHER');
  assert.equal(endMarkerComplete(r), null);
});

test('rows 13/14/15/30 (uncertain tail junk): no end-of-review line, so they stay TRUNCATED_OTHER', () => {
  for (const tail of [
    'Rev. Stan’s theatre likes and dislikes', // sidebar
    'developed fresh, shareable content across both print and digital…', // author bio ellipsis
    'A Delicate Balance Broadway Edward Albee Glenn Close John Lithgow Review Revival Stage', // footer tags
    'Best beauty buys under £10 that rival high-end alternatives', // shopping links
  ]) assert.equal(classify(review({ fullText: `${body(400)} ${tail}` })).gapClass, 'TRUNCATED_OTHER', tail);
});

test('rows 22/23/24 (URL_WRONG_PAGE real gaps): a 91-word lede or an empty stub stays open', () => {
  assert.equal(endMarkerComplete(review({ contentTierReason: 'Short text (91 words)', fullText: `${body(91)} Until May 9.` })), null);
  assert.equal(endMarkerComplete(review({ contentTier: 'stub', contentTierReason: 'No text content', fullText: '' })), null);
});

test('URL_WRONG_PAGE: a listing-ended page that never names its show stays URL_WRONG_PAGE (wrong page guard)', () => {
  const r = review({ fullText: `${body(400)} ★★★★☆ To January 26, nationaltheatre.org.uk` });
  assert.equal(classify(r, ff('url_content_mismatch')).gapClass, 'URL_WRONG_PAGE');
  assert.equal(classify(r, ff('url_content_mismatch'), { ...SHOW, title: undefined }).gapClass, 'URL_WRONG_PAGE'); // no title: no
  assert.equal(classify({ ...r, fullText: `The Lantern Keeper opens. ${r.fullText}` }, ff('url_content_mismatch')).gapClass, 'FALSE_TRUNCATION_SUSPECT');
});

test('rows 5/26 (whole short blog reviews with no end-of-review line) are NOT covered: prose-only endings stay open', () => {
  // A prose-only rule parked Newsday/AP ledes, cookie banners and a fabricated "[Review continues...]" body in the
  // BRO-9489 precision read, so these two stay GARBAGE_PAGE by design.
  const r = review({ contentTierReason: 'Short text (161 words)', fullText: `${body(160)} Go see it. Be enchanted, moved and uplifted.` });
  assert.equal(classify(r, ff('garbage_content')).gapClass, 'GARBAGE_PAGE');
});

// ---- guards in isolation (ship-check: each must fail on its own, not only alongside another) -------------------

const LISTING = '★★★★☆ To January 26, nationaltheatre.org.uk';
const named = (tail, over = {}) => review({ fullText: `The Lantern Keeper opens. ${body(300)} ${tail}`, ...over });

test('a non-trailer signal named only in the tier reason vetoes the marker (empty truncationSignals)', () => {
  const r = named(LISTING, { contentTierReason: 'Truncation detected: mid_sentence_cut', truncationSignals: [] });
  assert.equal(endMarkerComplete(r), null);
  assert.equal(endMarkerComplete(named(LISTING)), 'run_dates'); // same text without the reason signal
});

test('a "Read more" prompt vetoes the marker on its own, also when a taxonomy line follows it', () => {
  assert.equal(endMarkerComplete(named(`Until May 9. Read more`)), null);
  assert.equal(endMarkerComplete(named(`Until May 9, example.co.uk Read more. Filed Under: Reviews`)), null);
});

test('taxonomy strip: does not rescue a mid-sentence cut, and its words do not count toward 150', () => {
  assert.equal(endMarkerComplete(named(`Until May 9 at the Almeida, and the second act Tags: Reviews, Almeida`)), null);
  const thin = review({ fullText: `${body(140)} Until May 9, example.co.uk Tags: ${'Theatre Reviews London Almeida '.repeat(5).trim()}` });
  assert.equal(endMarkerComplete(thin), null);
  assert.equal(endMarkerComplete(named(`Until May 9, example.co.uk Tags: Reviews, Almeida`)), 'run_dates');
});

test('GARBAGE_PAGE and URL_WRONG_PAGE: one passing mention of the show is not enough (another show reviewed)', () => {
  // another show's review comparing it once, mid-body, ending with ITS listing
  const half = body(200);
  const passing = review({ fullText: `${half} Unlike The Lantern Keeper, it never sags. ${half} ${LISTING}` });
  assert.equal(classify(passing, ff('garbage_content')).gapClass, 'GARBAGE_PAGE');
  assert.equal(classify(passing, ff('url_content_mismatch')).gapClass, 'URL_WRONG_PAGE');
  // named in both halves: about this show
  const about = review({ fullText: `${half} The Lantern Keeper never sags. ${half} The Lantern Keeper lands. ${LISTING}` });
  assert.equal(classify(about, ff('garbage_content')).gapClass, 'FALSE_TRUNCATION_SUSPECT');
});
