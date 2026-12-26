// BRO-5077: prior-production URLs (rejected wrongProduction) must not look like a blackout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { assessShow } = createRequire(import.meta.url)('./uncollected-strand.js');

const nowMs = Date.parse('2026-10-11T22:00:00Z');
const wp = (note, extra = {}) => ({ url: 'https://x.test/' + note.length, fullText: '', wrongProduction: true, wrongProductionNote: note, contentTier: 'invalid', ...extra });
const files = (...rs) => rs.map((review, i) => ({ file: `f${i}.json`, review }));

const tour = { id: 't', status: 'open', openingDate: '2024-10-12', market: 'tour', category: 'tour' };
const bway = { id: 'b', status: 'open', openingDate: '2024-10-12', market: 'broadway', category: 'play' };

test('tour: NYC-run URLs (dated before the tour, or verdict names the earlier run) are not a blackout', () => {
  const r = assessShow(tour, files(
    wp('anticipatory', { publishDate: '2023-10-17' }),
    wp('Collector LLM: wrong production (high) — This review evaluates the original Broadway production at DR2 Theatre in New York, not the national tour'),
  ), { nowMs });
  assert.equal(r.discovered, 0);
  assert.equal(r.totalBlackout, false);
});

// BRO-5115: ordinal dates ("October 17th, 2023") are NaN to Date.parse; toDateMs reads them.
test('tour: an ordinal-dated pre-tour URL is still recognized as the earlier run', () => {
  const r = assessShow(tour, files(wp('anticipatory', { publishDate: 'October 17th, 2023' })), { nowMs });
  assert.equal(r.discovered, 0);
  assert.equal(r.totalBlackout, false);
});

test('tour: bare LLM wrongProduction on local reviews still pages (and-juliet / mrs-doubtfire shape)', () => {
  const r = assessShow(tour, files(
    wp('Collector LLM: wrong production (high) — different cast', { publishDate: '2025-02-01' }),
    wp('Collector LLM: wrong production (high) — wrong venue', { publishDate: '2025-02-03' }),
  ), { nowMs });
  assert.equal(r.discovered, 2);
  assert.equal(r.totalBlackout, true);
});

// BRO-7825: menopause-the-musical-tour-2026 paged as a blackout over two UK articles the tour-integrity pass had flagged.
test('tour: tour-integrity UK/overseas flags are not a blackout; a bare LLM flag or a non-tour still counts', () => {
  const ti = (n) => wp('x' + n, { url: 'https://x.test/ti' + n, publishDate: '2026-10-14', wrongProductionDetectedBy: 'tour-integrity',
    wrongProductionReason: 'UK or overseas production reviewed, not the North American tour; tour integrity (BRO-4656)' });
  const r = assessShow(tour, files(ti(1), ti(2)), { nowMs });
  assert.equal(r.discovered, 0);
  assert.equal(r.totalBlackout, false);
  const llm = (n) => ({ ...ti(n), url: 'https://x.test/llm' + n, wrongProductionDetectedBy: 'collector-llm' });
  assert.equal(assessShow(tour, files(llm(1), llm(2)), { nowMs }).totalBlackout, true);
  const n = assessShow(bway, files(ti(1), ti(2)), { nowMs });
  assert.equal(n.totalBlackout, true);
});

test('tour: a real decideTourIntegrity flag written by applyIntegrityFlag is discounted (end to end)', () => {
  const tb = createRequire(import.meta.url)('./tour-backfill.js');
  const row = { showId: 't', file: 'f.json', kind: 'uk-on-tour', reason: 'UK or overseas production reviewed, not the North American tour; tour integrity (BRO-4656)' };
  const flagged = tb.applyIntegrityFlag({ url: 'https://x.test/e2e', fullText: '' }, row);
  assert.equal(flagged.wrongProductionKind, 'uk-on-tour');
  assert.equal(assessShow(tour, files(flagged, { ...flagged, url: 'https://x.test/e2e2' }), { nowMs }).totalBlackout, false);
  // kind alone (reason reworded) still discounts
  const reworded = { ...flagged, wrongProductionReason: 'reworded' };
  assert.equal(assessShow(tour, files(reworded, { ...reworded, url: 'https://x.test/e2e3' }), { nowMs }).discovered, 0);
});

test('non-tour: deterministic date-guard rejections are discounted', () => {
  const r = assessShow(bway, files(
    wp('Pre-opening guard: pre-window date — review dated 2023-10-16 is 60+ days before show starts 2024-10-12'),
    wp('Auto-flagged: URL date 2023-10-17 is 361 days before show earliest date 2024-10-12. Likely prior production.'),
  ), { nowMs });
  assert.equal(r.totalBlackout, false);
});

test('non-tour: LLM-only wrongProduction still counts (wrongly flagged real set must still page)', () => {
  const r = assessShow(bway, files(wp('Collector LLM: wrong production (high)'), wp('Collector LLM: wrong production (high) b')), { nowMs });
  assert.equal(r.discovered, 2);
  assert.equal(r.totalBlackout, true);
});

// BRO-9665: fly-you-fools-off-broadway-2026 paged over a 2016 review, an Edinburgh Fringe review and one undated file.
const flyShow = { id: 'fly', status: 'open', openingDate: '2026-12-19', previewsStartDate: null, market: 'broadway', category: 'off-broadway' };
const flyNow = Date.parse('2026-12-21T20:00:00Z');
const old2016 = { url: 'http://stagebuddy.com/reviews/review-fly-fools', wrongProduction: true, publishDate: '2016-06-30',
  wrongProductionReason: 'anticipatory_pre_opening_post', incompleteDetail: 'anticipatory_pre_opening_post', contentTierReason: 'Wrong production' };
const fringe = { url: 'https://www.westendbestfriend.co.uk/news/fringe-review', wrongProduction: true, publishDate: null,
  wrongProductionNote: 'Cross-market: London outlet "west-end-best-friend" reviewing off-broadway show' };
const undated = { url: 'http://offoffonline.com/?p=20992', wrongProduction: true, wrongProductionReason: 'dateless-revival',
  wrongProductionNote: 'Dateless revival guard: no publishDate on multi-production title' };

test('non-tour: reviews of an earlier run and of a UK run are not a blackout on a return engagement', () => {
  const r = assessShow(flyShow, files(old2016, fringe, undated), { nowMs: flyNow, siteCount: 0 });
  assert.equal(r.discovered, 1); // the undated file proves nothing, so it still counts
  assert.equal(r.totalBlackout, false);
});

test('non-tour: near-opening, unflagged, prior-run and undated files still page', () => {
  const pages = (show, ...rs) => assessShow(show, files(...rs), { nowMs: flyNow, siteCount: 0 }).totalBlackout;
  assert.equal(pages(flyShow, { ...old2016, publishDate: '2026-12-18' }, undated), true);
  assert.equal(pages(flyShow, { ...old2016, publishDate: '2026-10-01' }, undated), true); // 79 days
  assert.equal(pages(flyShow, { ...old2016, wrongProduction: false }, undated), true);
  assert.equal(pages(flyShow, undated, { ...undated, url: 'https://b.test' }), true);
  const withRun = { ...flyShow, priorRuns: [{ venue: 'Peoples Improv Theater', openingDate: '2016-06-01', closingDate: '2016-08-01' }] };
  assert.equal(pages(withRun, old2016, undated), true);
  assert.equal(pages({ ...withRun, priorRuns: [{ ...withRun.priorRuns[0], inheritReviews: false }] }, old2016, undated), false);
  // an old date on an LLM-only flag may be a misread date on a real review
  assert.equal(pages(flyShow, { ...old2016, wrongProductionReason: undefined, wrongProductionNote: 'Collector LLM: wrong production (high)' }, undated), true);
  assert.equal(pages(flyShow, { ...old2016, publishDate: null }, undated), true); // date-gate flag, no date
  // misread old date, but Theatre Record places the review inside this run
  assert.equal(pages(flyShow, { ...old2016, theatreRecordUrl: 'https://www.theatrerecord.com/archive/2026/12/1-fly' }, undated), true);
  // no show dates to compare with: nothing is discounted
  assert.equal(assessShow({ ...flyShow, openingDate: null }, files(old2016, undated), { nowMs: flyNow, siteCount: 0 }).discovered, 2);
  assert.equal(pages(withRun, fringe, undated), true); // a UK review may belong to an inherited prior run
  // UK critics travel to Broadway openings, so the flag proves nothing there
  assert.equal(pages({ ...flyShow, category: 'broadway' }, fringe, undated), true);
  assert.equal(pages(flyShow, { ...fringe, url: 'https://www.theguardian.com/stage/2026/dec/20/fly' }, undated), true);
  // a US outlet mis-stamped London carries the same note on a non-UK host
  assert.equal(pages(flyShow, { ...fringe, url: 'https://observer.com/review' }, undated), true);
});

test('unflagged discovered URLs on a tour still count', () => {
  const r = assessShow(tour, files({ url: 'https://a.test', fullText: '' }, { url: 'https://b.test', fullText: '' }), { nowMs });
  assert.equal(r.totalBlackout, true);
});

test('staleBlackoutKeys: only open blackout keys for shows no longer in blackout', () => {
  const { staleBlackoutKeys } = createRequire(import.meta.url)('./uncollected-strand.js');
  const c = {
    'uncollected-blackout:a': { status: 'open' },
    'uncollected-blackout:b': { status: 'open' },
    'uncollected-blackout:c': { status: 'resolved' },
    'gap:x': { status: 'open' },
  };
  assert.deepEqual(staleBlackoutKeys(c, ['b']), ['uncollected-blackout:a']);
  assert.deepEqual(staleBlackoutKeys(null, []), []);
});
