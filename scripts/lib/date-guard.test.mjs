/**
 * Unit tests for evaluatePreWindowInclusion (scripts/lib/date-guard.js).
 *
 * The pre-window inclusion predicate is the single source of truth for the
 * rebuild-all-reviews.js inclusion pass, its duplicate-reference replica, the
 * flag pass, the scoring-delta.js sim, and validate-data.js's US-on-WE error
 * tier (card 386637c5). Tests require() the real function per CLAUDE.md §15.
 *
 * Colocated in scripts/lib/ — CI runs every scripts/lib/*.test.mjs via glob
 * (test.yml "Run scripts/lib tests" step), no batch registration needed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  evaluatePreWindowInclusion,
  evaluateDateGuard,
  isArticleOutsideProductionWindow,
  PRE_WINDOW_DAYS,
  PRE_WINDOW_DAYS_BROADWAY,
} = require('./date-guard.js');

const D = (s) => new Date(s + 'T00:00:00Z');

test('thresholds: flex = 60d, Broadway = 14d (card 386637c5 tightened flex from 90)', () => {
  assert.equal(PRE_WINDOW_DAYS, 60);
  assert.equal(PRE_WINDOW_DAYS_BROADWAY, 14);
});

test('flex category: review 61d before earliest date is excluded as pre-window', () => {
  const r = evaluatePreWindowInclusion({
    pubDate: D('2026-01-01'),
    showEarliest: D('2026-03-03'), // 61 days later
    isFlexCategory: true,
    priorRuns: null,
  });
  assert.equal(r.exclude, true);
  assert.equal(r.reason, 'pre-window date');
  assert.equal(r.threshold, 60);
  assert.equal(r.daysBefore, 61);
});

test('flex category: review 59d before earliest date is included (in window)', () => {
  const r = evaluatePreWindowInclusion({
    pubDate: D('2026-01-03'),
    showEarliest: D('2026-03-03'), // 59 days later
    isFlexCategory: true,
    priorRuns: null,
  });
  assert.equal(r.exclude, false);
  assert.equal(r.reason, null);
});

test('regression (was 90d): a 75d-early flex review is now excluded', () => {
  // Under the pre-2026-07 90d threshold this review passed inclusion.
  const r = evaluatePreWindowInclusion({
    pubDate: D('2025-12-18'),
    showEarliest: D('2026-03-03'), // 75 days later
    isFlexCategory: true,
    priorRuns: null,
  });
  assert.equal(r.exclude, true);
});

test('priorRuns window covering the date exempts the review (legitimate return engagement)', () => {
  // Mirrors sexual-misconduct-of-the-middle-classes-off-broadway-2026: reviews
  // dated 2025-05-08 (~313d before the 2026 entry) fall inside the declared
  // 2025 Minetta Lane priorRun — legitimate prior-run coverage, never excluded.
  const r = evaluatePreWindowInclusion({
    pubDate: D('2025-05-08'),
    showEarliest: D('2026-03-17'),
    isFlexCategory: true,
    priorRuns: [{ openingDate: '2025-05-01', closingDate: '2025-07-15', venue: "Audible's Minetta Lane Theatre" }],
  });
  assert.equal(r.exclude, false);
  assert.equal(r.reason, 'prior-run window');
});

test('pre-window date OUTSIDE every priorRun is still excluded', () => {
  const r = evaluatePreWindowInclusion({
    pubDate: D('2024-05-08'), // a year before the declared run
    showEarliest: D('2026-03-17'),
    isFlexCategory: true,
    priorRuns: [{ openingDate: '2025-05-01', closingDate: '2025-07-15' }],
  });
  assert.equal(r.exclude, true);
  assert.equal(r.reason, 'pre-window date');
});

test('Broadway category: 15d early excluded, 13d early included (14d embargo grace)', () => {
  const base = { showEarliest: D('2026-03-03'), isFlexCategory: false, priorRuns: null };
  assert.equal(evaluatePreWindowInclusion({ ...base, pubDate: D('2026-02-16') }).exclude, true);  // 15d
  assert.equal(evaluatePreWindowInclusion({ ...base, pubDate: D('2026-02-18') }).exclude, false); // 13d
});

test('abstains (never excludes) on missing or invalid dates', () => {
  assert.equal(evaluatePreWindowInclusion({ pubDate: null, showEarliest: D('2026-03-03'), isFlexCategory: true }).exclude, false);
  assert.equal(evaluatePreWindowInclusion({ pubDate: D('2026-01-01'), showEarliest: null, isFlexCategory: true }).exclude, false);
  assert.equal(evaluatePreWindowInclusion({ pubDate: new Date('garbage'), showEarliest: D('2026-03-03'), isFlexCategory: true }).exclude, false);
});

test('reviews published on or after the earliest date are always included', () => {
  const r = evaluatePreWindowInclusion({
    pubDate: D('2026-04-01'),
    showEarliest: D('2026-03-03'),
    isFlexCategory: true,
    priorRuns: null,
  });
  assert.equal(r.exclude, false);
});

// BRO-222: evaluateDateGuard() itself must be priorRuns-aware, not just its
// callers. Before this fix, a review dated inside a declared priorRun window
// but outside the CURRENT run's grace window was still flagged 'before_preview'
// by this pure function — every downstream caller had to remember to bolt on
// its own isWithinPriorRun() check (and the reverse cross-market guard in
// rebuild-all-reviews.js never did).
test('evaluateDateGuard: review dated inside a declared priorRun window is NOT date-guarded', () => {
  const show = {
    previewsStartDate: '2026-07-15',
    openingDate: '2026-07-22',
    // Edinburgh Fringe prior run, well outside the current show's 21d grace window.
    priorRuns: [{ openingDate: '2025-08-01', closingDate: '2025-08-10', venue: 'Edinburgh Festival Fringe (Assembly)' }],
  };
  const r = evaluateDateGuard({
    pubDate: D('2025-08-05'), // inside the declared priorRun window
    show,
    outletId: 'neurodiversereview',
    priorRuns: show.priorRuns,
  });
  assert.equal(r.flag, false);
  assert.equal(r.issue, null);
});

test('evaluateDateGuard: same pubDate WITHOUT priorRuns passed is still flagged (proves the fix, not a tautology)', () => {
  const show = { previewsStartDate: '2026-07-15', openingDate: '2026-07-22' };
  const r = evaluateDateGuard({
    pubDate: D('2025-08-05'),
    show,
    outletId: 'neurodiversereview',
    // priorRuns omitted — mirrors current-guard-logic-before-the-fix behavior
  });
  assert.equal(r.flag, true);
  assert.equal(r.issue, 'before_preview');
});

test('evaluateDateGuard: a date OUTSIDE every declared priorRun is still flagged', () => {
  const show = {
    previewsStartDate: '2026-07-15',
    openingDate: '2026-07-22',
    priorRuns: [{ openingDate: '2025-08-01', closingDate: '2025-08-10', venue: 'Edinburgh Festival Fringe (Assembly)' }],
  };
  const r = evaluateDateGuard({
    pubDate: D('2024-01-01'), // nowhere near the declared run
    show,
    outletId: 'neurodiversereview',
    priorRuns: show.priorRuns,
  });
  assert.equal(r.flag, true);
  assert.equal(r.issue, 'before_preview');
});

// ── evaluateLlmYearMisdate (BRO-4185) ─────────────────────────────────────
{
  const { evaluateLlmYearMisdate } = require('./date-guard.js');
  // Real shape: delirium-off-broadway-2026 / this-week-in-new-york (2026-09-27).
  const show = { id: 'delirium-off-broadway-2026', previewsStartDate: '2026-09-08', openingDate: '2026-09-24', closingDate: '2026-11-07' };
  const review = { publishDate: '2025-09-25', dateSource: 'llm-scoring', textFetchedAt: '2026-09-27T14:29:00Z' };

  test('evaluateLlmYearMisdate: corrects a scoring-model guess one year early on a single-production title', () => {
    assert.deepEqual(evaluateLlmYearMisdate({ review, show, isMultiProductionTitle: false }), { corrected: '2026-09-25', original: '2025-09-25' });
  });

  test('evaluateLlmYearMisdate: never touches a date read from the page/URL/JSON-LD', () => {
    for (const dateSource of [undefined, 'url', 'json-ld', 'text-llm', 'html-meta']) {
      assert.equal(evaluateLlmYearMisdate({ review: { ...review, dateSource }, show, isMultiProductionTitle: false }), null, String(dateSource));
    }
  });

  test('evaluateLlmYearMisdate: revival titles and shows with prior runs/tour legs are left alone', () => {
    assert.equal(evaluateLlmYearMisdate({ review, show, isMultiProductionTitle: true }), null);
    assert.equal(evaluateLlmYearMisdate({ review, show: { ...show, priorRuns: [{ start: '2025-06-01', end: '2025-07-01' }] }, isMultiProductionTitle: false }), null);
    assert.equal(evaluateLlmYearMisdate({ review, show: { ...show, tourLegs: [{ start: '2025-06-01' }] }, isMultiProductionTitle: false }), null);
  });

  test('evaluateLlmYearMisdate: requires the corrected date in window, fetched in window, and not after the fetch', () => {
    // +1y lands after the fetch (fetched before the "real" date could exist)
    assert.equal(evaluateLlmYearMisdate({ review: { ...review, textFetchedAt: '2026-09-20T00:00:00Z' }, show, isMultiProductionTitle: false }), null);
    // fetched long after the run closed
    assert.equal(evaluateLlmYearMisdate({ review: { ...review, textFetchedAt: '2027-06-01T00:00:00Z' }, show, isMultiProductionTitle: false }), null);
    // two years early: +1y still before the window
    assert.equal(evaluateLlmYearMisdate({ review: { ...review, publishDate: '2024-09-25' }, show, isMultiProductionTitle: false }), null);
    // no fetch timestamp at all
    assert.equal(evaluateLlmYearMisdate({ review: { publishDate: '2025-09-25', dateSource: 'llm-scoring' }, show, isMultiProductionTitle: false }), null);
  });

  test('evaluateLlmYearMisdate: an in-window date is not "corrected"', () => {
    assert.equal(evaluateLlmYearMisdate({ review: { ...review, publishDate: '2026-09-25' }, show, isMultiProductionTitle: false }), null);
  });

  test('evaluateLlmYearMisdate: Feb 29 has no next-year twin', () => {
    const s = { previewsStartDate: '2025-02-10', openingDate: '2025-02-20', closingDate: '2025-06-01' };
    assert.equal(evaluateLlmYearMisdate({ review: { publishDate: '2024-02-29', dateSource: 'llm-scoring', textFetchedAt: '2025-03-05T00:00:00Z' }, show: s, isMultiProductionTitle: false }), null);
  });
}

// BRO-4473: an LLM-guessed publishDate must never be the sole basis for a
// wrongProduction stamp, revival title or not.
{
  const { guardPublishDate } = require('./date-guard.js');
  const show = { previewsStartDate: '2026-09-02', openingDate: '2026-10-01', closingDate: '2027-01-30' };
  const review = { publishDate: '2024-10-01', dateSource: 'llm-scoring', textFetchedAt: '2026-10-01T13:36:00Z' };

  test('guardPublishDate: revival title, llm-scoring date 2y early, fetched in window -> fetch date, no wrongProduction', () => {
    // Raw guess trips the guard (the bug)...
    assert.equal(evaluateDateGuard({ pubDate: new Date('2024-10-01'), show, outletId: 'west-end-best-friend' }).flag, true);
    // ...the guard-facing date does not.
    const g = guardPublishDate(review, show);
    assert.equal(g.substituted, true);
    assert.equal(g.publishDate, '2026-10-01');
    assert.equal(evaluateDateGuard({ pubDate: new Date(g.publishDate), show, outletId: 'west-end-best-friend' }).flag, false);
    assert.equal(evaluatePreWindowInclusion({ pubDate: new Date(g.publishDate), showEarliest: new Date('2026-09-02'), isFlexCategory: true }).exclude, false);
  });

  test('guardPublishDate: real (non-llm) dates are never replaced', () => {
    for (const dateSource of ['url', 'json-ld', 'page', undefined, 'llm-scoring-year-corrected']) {
      const g = guardPublishDate({ ...review, dateSource }, show);
      assert.equal(g.substituted, false, String(dateSource));
      assert.equal(g.publishDate, '2024-10-01');
    }
  });

  test('guardPublishDate: no substitution when fetch is outside window, missing, or date already in window', () => {
    assert.equal(guardPublishDate({ ...review, textFetchedAt: '2025-01-01T00:00:00Z' }, show).substituted, false);
    assert.equal(guardPublishDate({ ...review, textFetchedAt: '2027-06-01T00:00:00Z' }, show).substituted, false);
    assert.equal(guardPublishDate({ publishDate: '2024-10-01', dateSource: 'llm-scoring' }, show).substituted, false);
    assert.equal(guardPublishDate({ ...review, publishDate: '2026-09-20' }, show).substituted, false);
    assert.equal(guardPublishDate(review, {}).substituted, false);
  });

  test('guardPublishDate: falls back to firstSeenAt', () => {
    const { textFetchedAt, ...rest } = review;
    assert.equal(guardPublishDate({ ...rest, firstSeenAt: '2026-10-02T00:00:00Z' }, show).publishDate, '2026-10-02');
  });
}

// BRO-4884: Show Score's "For a previous production" date sentinel.
const { evaluateShowScorePreviousProduction } = require('./date-guard.js');

test('evaluateShowScorePreviousProduction: flags the Show Score sentinel on a show with no prior runs', () => {
  const show = { id: 'a-view-from-the-bridge-west-end-2024', openingDate: '2024-11-04' };
  for (const pd of ['For a previous production', ' for a previous production ']) {
    assert.deepEqual(evaluateShowScorePreviousProduction({ review: { publishDate: pd }, show }),
      { flag: true, reason: 'show_score_previous_production' });
  }
});

test('evaluateShowScorePreviousProduction: abstains when the show declares priorRuns or tourLegs', () => {
  const review = { publishDate: 'For a previous production' };
  assert.equal(evaluateShowScorePreviousProduction({ review, show: { priorRuns: [{ venue: 'Young Vic' }] } }).flag, false);
  assert.equal(evaluateShowScorePreviousProduction({ review, show: { tourLegs: [{ city: 'Leeds' }] } }).flag, false);
});

test('evaluateShowScorePreviousProduction: ignores real dates, nulls and text that only mentions a previous production', () => {
  const show = {};
  for (const pd of ['2024-11-05', 'November 5, 2024', null, undefined, 'Compared with a previous production, 2014']) {
    assert.equal(evaluateShowScorePreviousProduction({ review: { publishDate: pd }, show }).flag, false);
  }
  assert.equal(evaluateShowScorePreviousProduction({ review: null, show }).flag, false);
});

// BRO-4884: callers that pass only the show still honour its declared runs.
test("a show's own priorRuns apply when the caller passes none (Amélie, The Other Palace 2019)", () => {
  const amelie = {
    id: 'amelie-west-end-2021', category: 'west-end',
    previewsStartDate: '2021-06-17', openingDate: '2021-06-17', closingDate: '2021-09-25',
    priorRuns: [{ openingDate: '2019-11-29', closingDate: '2020-02-01', venue: 'The Other Palace' }],
  };
  const inPrior = evaluateDateGuard({ pubDate: new Date('2019-12-04'), show: amelie, outletId: 'telegraph' });
  assert.equal(inPrior.flag, false);
  // Outside both windows it still flags.
  const before = evaluateDateGuard({ pubDate: new Date('2019-05-26'), show: amelie, outletId: 'telegraph' });
  assert.equal(before.flag, true);
  // An explicit argument still wins over the show's field.
  const explicit = evaluateDateGuard({ pubDate: new Date('2019-12-04'), show: amelie, outletId: 'telegraph', priorRuns: [] });
  assert.equal(explicit.flag, true);
});

test('guardPublishDate: widget date copied by the model loses to an in-window byline (BRO-4198)', () => {
  const { guardPublishDate } = require('./date-guard.js');
  const show = { openingDate: '2026-09-17', previewsStartDate: '2026-09-10' };
  const review = {
    publishDate: '2024-07-09', dateSource: 'llm-scoring', textFetchedAt: '2026-09-27T21:50:06Z',
    fullText: '18:00 - The Wonderful World Of Musicals (Adrian & Fizz) 09 JUL 2024\n\nDeep Heat review 18/09/2026\n\nForget Strictly.',
  };
  const g = guardPublishDate(review, show);
  assert.equal(g.publishDate, '2026-09-18');
  assert.equal(g.bylineFromText, true);
  // no in-window byline: the old dateline behaviour is unchanged
  const g2 = guardPublishDate({ ...review, fullText: 'Tuesday, August 7 2018\n\nbody' }, show);
  assert.equal(g2.publishDate, '2018-08-07');
});

test('guardPublishDate: BRO-4198 byline ignores run dates, updated stamps, ambiguous dd/mm', () => {
  const { guardPublishDate } = require('./date-guard.js');
  const show = { openingDate: '2026-09-17', previewsStartDate: '2026-09-10', closingDate: '2026-12-31' };
  const mk = fullText => guardPublishDate({ publishDate: '2008-03-12', dateSource: 'llm-scoring', textFetchedAt: '2026-09-27T00:00:00Z', fullText }, show).publishDate;
  assert.equal(mk('Wednesday, March 12 2008\nReview. Now playing 10/09/2026 - 31/12/2026'), '2008-03-12');
  assert.equal(mk('March 12, 2008\nUpdated 2026-09-20\nOld review'), '2008-03-12');
  assert.equal(mk('March 12, 2008\nReview posted 10/09/2026'), '2008-03-12');
  assert.equal(mk('March 12, 2008\nTickets on sale 18/09/2026'), '2008-03-12');
});

// BRO-4884 retro-review: the tourLegs fallback, and null as an explicit opt-out.
test("a show's own tourLegs apply when the caller passes none; null opts out of both fallbacks", () => {
  const tour = {
    id: 'example-uk-tour-2025', category: 'west-end',
    previewsStartDate: '2025-09-01', openingDate: '2025-09-10', closingDate: '2025-12-20',
    tourLegs: [{ city: 'Leeds', startDate: '2025-03-01', endDate: '2025-04-15' }],
  };
  const inLeg = evaluateDateGuard({ pubDate: new Date('2025-03-20'), show: tour, outletId: 'telegraph' });
  assert.equal(inLeg.flag, false);
  const legOptOut = evaluateDateGuard({ pubDate: new Date('2025-03-20'), show: tour, outletId: 'telegraph', priorRuns: null, tourLegs: null });
  assert.equal(legOptOut.flag, true);
  const amelie = {
    id: 'amelie-west-end-2021', category: 'west-end',
    previewsStartDate: '2021-06-17', openingDate: '2021-06-17', closingDate: '2021-09-25',
    priorRuns: [{ openingDate: '2019-11-29', closingDate: '2020-02-01', venue: 'The Other Palace' }],
  };
  const runOptOut = evaluateDateGuard({ pubDate: new Date('2019-12-04'), show: amelie, outletId: 'telegraph', priorRuns: null, tourLegs: null });
  assert.equal(runOptOut.flag, true);
});

test('textNumericDates: whole-word reject list, dash is a range only after a date (BRO-5261 S11)', () => {
  const { textNumericDates } = require('./date-guard.js');
  assert.deepEqual(textNumericDates('By Jane Doe \u2013 18/09/2026'), ['2026-09-18']);
  assert.deepEqual(textNumericDates('Charing Cross Theatre, London - 18/08/2026'), ['2026-08-18']);
  assert.deepEqual(textNumericDates('Deep Heat, Toronto 18/09/2026'), ['2026-09-18']);
  assert.deepEqual(textNumericDates('Now playing 10/09/2026 - 31/12/2026'), []);
  assert.deepEqual(textNumericDates('runs to 18/09/2026'), []);
  assert.deepEqual(textNumericDates('10 Sept \u2013 18/09/2026'), []);
  assert.deepEqual(textNumericDates('September \u2014 18/09/2026'), []);
  assert.deepEqual(textNumericDates('Now playing 10/09/2026 \u2014 31/12/2026'), []);
});

// BRO-8133: press reviews a run during previews. Off Off Online reviewed
// Bedlam's spring Othello on 2026-05-02, the day before it opened (2026-05-03);
// a window starting at openingDate flagged the run's own review wrongProduction.
test('priorRun previewsStartDate opens the window (BRO-8133)', () => {
  const run = { previewsStartDate: '2026-04-19', openingDate: '2026-05-03', closingDate: '2026-05-31', venue: 'West End Theatre' };
  const r = evaluatePreWindowInclusion({ pubDate: D('2026-05-02'), showEarliest: D('2026-11-07'), isFlexCategory: true, priorRuns: [run] });
  assert.equal(r.exclude, false);
  assert.equal(r.reason, 'prior-run window');
  // Before the previews start is still another production.
  const early = evaluatePreWindowInclusion({ pubDate: D('2026-04-10'), showEarliest: D('2026-11-07'), isFlexCategory: true, priorRuns: [run] });
  assert.equal(early.exclude, true);
  // Without previewsStartDate the old opening-date start is unchanged.
  const { previewsStartDate, ...noPrev } = run; // eslint-disable-line no-unused-vars
  assert.equal(evaluatePreWindowInclusion({ pubDate: D('2026-05-02'), showEarliest: D('2026-11-07'), isFlexCategory: true, priorRuns: [noPrev] }).exclude, true);
  // A previewsStartDate AFTER the opening never narrows the window.
  const odd = { ...run, previewsStartDate: '2026-05-20' };
  assert.equal(evaluatePreWindowInclusion({ pubDate: D('2026-05-04'), showEarliest: D('2026-11-07'), isFlexCategory: true, priorRuns: [odd] }).exclude, false);
});

test('prior-runs LLM note shows the same previews-opened window (BRO-8133)', () => {
  const { buildPriorRunsNote } = require('./prior-runs-note.js');
  const note = buildPriorRunsNote([{ previewsStartDate: '2026-04-19', openingDate: '2026-05-03', closingDate: '2026-05-31', venue: 'West End Theatre' }]);
  assert.match(note, /review window 2026-04-19 to 2026-06-07/);
});

test('BRO-8973: an old article is outside an announced show that has no dates', () => {
  const now = Date.parse('2026-12-30T00:00:00Z');
  const show = { id: 'michael-off-west-end-2026', title: 'Michael', status: 'announced', market: 'west-end' };
  assert.equal(isArticleOutsideProductionWindow(show, '2022-01-02', { now }), true);
  // Recent: the dates may simply not be filled in yet.
  assert.equal(isArticleOutsideProductionWindow(show, '2026-12-20', { now }), false);
  // Undated but running, and a declared earlier run, still abstain.
  assert.equal(isArticleOutsideProductionWindow({ ...show, status: 'open' }, '2022-01-02', { now }), false);
  const priorRuns = [{ openingDate: '2021-12-20', closingDate: '2022-01-30' }];
  assert.equal(isArticleOutsideProductionWindow({ ...show, priorRuns }, '2022-01-02', { now }), false);
});
