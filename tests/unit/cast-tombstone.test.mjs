// Unit tests for the cast backfill tombstone decision.
// Per feedback_test_extraction_pattern.md — tests the real module via require().

import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

const { shouldTombstone, shouldAbortMassWipe, parseIbdbProductionYear, isProductionYearMismatch } = require('../../scripts/lib/cast-tombstone');

describe('cast-tombstone shouldTombstone', () => {
  it('tombstones a GENUINE empty (page loaded, production has no IBDB cast)', () => {
    // extractCastFromIBDBPage parsed the page fine but found no OpeningNightCast.
    assert.equal(shouldTombstone({ found: false, openingNightCast: [], fetchFailed: false }), true);
  });

  it('does NOT tombstone a TRANSIENT fetch failure (page did not load)', () => {
    assert.equal(shouldTombstone({ found: false, openingNightCast: [], fetchFailed: true }), false);
  });

  it('does NOT tombstone a thrown-error / network failure', () => {
    // lookupIBDBCast catch path returns fetchFailed:true.
    assert.equal(shouldTombstone({ found: false, openingNightCast: [], fetchFailed: true }), false);
  });

  it('treats a missing fetchFailed flag as genuine empty (back-compat, tombstone)', () => {
    // Old result shape with no fetchFailed key → behave as before (tombstone).
    assert.equal(shouldTombstone({ found: false, openingNightCast: [] }), true);
  });

  it('handles a null/undefined result defensively (tombstone)', () => {
    assert.equal(shouldTombstone(null), true);
    assert.equal(shouldTombstone(undefined), true);
  });
});

// Dec 30 2026: the weekly refresh replaced MJ's 21 names and Billy Crystal's with an empty file.
describe('a stored cast is never replaced by an empty answer', () => {
  const stored = { openingNightCast: [{ name: 'Myles Frost', role: 'MJ' }] };
  it('keeps the stored names when the lookup refused the title or found nothing', () => {
    assert.equal(shouldTombstone({ found: false, openingNightCast: [], titleMismatch: true }, stored), false);
    assert.equal(shouldTombstone({ found: false, openingNightCast: [], fetchFailed: false }, stored), false);
  });
  it('keeps a tour or long-run cast that has only current names', () => {
    assert.equal(shouldTombstone({ found: false, openingNightCast: [] }, { openingNightCast: [], currentCast: [{ name: 'A' }] }), false);
  });
  it('still marks a show that never had a cast', () => {
    assert.equal(shouldTombstone({ found: false, openingNightCast: [] }, { openingNightCast: [] }), true);
    assert.equal(shouldTombstone({ found: false, openingNightCast: [] }, null), true);
  });
  it('both writers pass the stored cast to the decision', () => {
    for (const f of ['backfill-cast.js', 'backfill-cast-web.js']) {
      const calls = readFileSync(new URL(`../../scripts/${f}`, import.meta.url), 'utf8').match(/shouldTombstone\(result[^)]*\)/g) || [];
      assert.ok(calls.length > 0, f);
      for (const c of calls) assert.match(c, /shouldTombstone\(result, \w+\)/, `${f}: ${c} would overwrite a stored cast`);
    }
  });
  it('a stored page that opened the same night is this production, whatever its title', () => {
    const { isStoredPageOfSameNight } = require('../../scripts/lib/ibdb-cast.js');
    const mj = { ibdbUrl: 'https://www.ibdb.com/broadway-production/mj-524797', openingDate: '2022-02-01' };
    const T = 'MJ The Musical';
    assert.equal(isStoredPageOfSameNight(mj, '2022-02-01', T, 'MJ'), true);
    assert.equal(isStoredPageOfSameNight(mj, '2022-02-01', 'Billy Crystal 860', '860'), true);
    assert.equal(isStoredPageOfSameNight(mj, '2022-02-01', T, 'Plaza Suite'), false, 'two shows can open on one night');
    assert.equal(isStoredPageOfSameNight(mj, '1998-02-01', T, 'MJ'), false, 'another run is still title-checked');
    assert.equal(isStoredPageOfSameNight({ openingDate: '2022-02-01' }, '2022-02-01', T, 'MJ'), false, 'a searched page is still title-checked');
    assert.equal(isStoredPageOfSameNight({ ibdbUrl: mj.ibdbUrl }, null, T, 'MJ'), false);
  });
});

describe('cast-tombstone shouldAbortMassWipe', () => {
  it('does not abort under the 30% threshold', () => {
    assert.equal(shouldAbortMassWipe(30, 8), false); // ~26.7%
  });

  it('aborts once wiped share crosses the 30% threshold', () => {
    assert.equal(shouldAbortMassWipe(30, 10), true); // exactly 33.3%
  });

  it('matches the task #712 incident shape (29-30 shows, all wiped)', () => {
    assert.equal(shouldAbortMassWipe(29, 29), true);
  });

  it('does not abort with zero wipes', () => {
    assert.equal(shouldAbortMassWipe(29, 0), false);
  });

  it('never aborts when nothing was populated beforehand (nothing to protect)', () => {
    assert.equal(shouldAbortMassWipe(0, 0), false);
  });

  it('respects a custom threshold', () => {
    assert.equal(shouldAbortMassWipe(10, 2, 0.1), true); // 20% > 10%
    assert.equal(shouldAbortMassWipe(10, 1, 0.1), false); // 10% is not > 10%
  });
});

describe('cast-tombstone production-year guard (BRO-4171)', () => {
  it('parses the production year from an IBDB <title>', () => {
    assert.equal(parseIbdbProductionYear('The Imaginary Invalid \u2013 Broadway Play \u2013 1967 Revival | IBDB'), 1967);
    assert.equal(parseIbdbProductionYear('Hamilton \u2013 Broadway Musical \u2013 Original | IBDB'), null);
    assert.equal(parseIbdbProductionYear(''), null);
    assert.equal(parseIbdbProductionYear(undefined), null);
  });
  it('rejects the 1967 revival for a 2026 show (the real bug)', () => {
    assert.equal(isProductionYearMismatch(1967, 2026), true);
  });
  it('accepts same/adjacent year and unknown years', () => {
    assert.equal(isProductionYearMismatch(2026, 2026), false);
    assert.equal(isProductionYearMismatch(2025, 2026), false);
    assert.equal(isProductionYearMismatch(null, 2026), false);
    assert.equal(isProductionYearMismatch(1967, null), false);
  });
});

// BRO-5809: announced shows have no openingDate, so a past-run IBDB cast slipped through.
describe('expectedOpeningYear / castFileMismatchReason (BRO-5809)', () => {
  const { expectedOpeningYear, castFileMismatchReason } = require('../../scripts/lib/cast-tombstone.js');
  const announced = { id: 'private-lives-2025', status: 'announced', openingDate: null };
  it('falls back to previews year, then the id year', () => {
    assert.equal(expectedOpeningYear({ openingDate: '2026-03-01', id: 'x-2020' }), 2026);
    assert.equal(expectedOpeningYear({ previewsStartDate: '2026-02-01', id: 'x' }), 2026);
    assert.equal(expectedOpeningYear(announced), 2025);
    assert.equal(expectedOpeningYear({ id: 'hamilton' }), null);
  });
  it('rejects the 1948 Private Lives cast for the 2025 announced show', () => {
    assert.equal(castFileMismatchReason({ ibdbUrl: 'u', productionYear: 1948 }, announced), 'year-mismatch');
  });
  it('rejects an unverifiable IBDB file on an unopened show, accepts web-search and matching years', () => {
    assert.equal(castFileMismatchReason({ ibdbUrl: 'u' }, announced), 'unverified-ibdb');
    assert.equal(castFileMismatchReason({ source: 'web-search' }, announced), null);
    assert.equal(castFileMismatchReason({ ibdbUrl: 'u', productionYear: 2025 }, announced), null);
    assert.equal(castFileMismatchReason({ ibdbUrl: 'u' }, { id: 'a-2025', status: 'open', openingDate: '2025-04-01' }), null);
  });
});

describe('BRO-5809 review follow-ups', () => {
  const { shouldTombstone, expectedOpeningYear, castFileMismatchReason } = require('../../scripts/lib/cast-tombstone.js');
  it('never tombstones a wrong-production result', () => {
    assert.equal(shouldTombstone({ productionMismatch: true }), false);
    assert.equal(shouldTombstone({}), true);
  });
  it('ignores the id year for shows that already opened or are running', () => {
    assert.equal(expectedOpeningYear({ id: 'harry-potter-2021', status: 'open' }), null);
    assert.equal(expectedOpeningYear({ id: 'x-2026', status: 'upcoming' }), 2026);
  });
  it('covers upcoming shows in the unverified-ibdb rule', () => {
    assert.equal(castFileMismatchReason({ ibdbUrl: 'u' }, { id: 'x-2026', status: 'upcoming' }), 'unverified-ibdb');
  });
});

describe('BRO-7665 cast-not-applicable shows', () => {
  const { classifyCastCoverage, CAST_NOT_APPLICABLE_SHOW_IDS } = require('../../scripts/lib/cast-tombstone.js');
  const empty = { openingNightCast: [], scrapedAt: '2026-09-24T13:56:13.096Z' };
  it('never reports an anonymous-performer show as a coverage gap', () => {
    const show = { id: 'blue-man-group-a-new-holiday-surprise-2026', status: 'open', openingDate: '2026-11-17' };
    assert.equal(classifyCastCoverage(show, empty, Date.parse('2026-12-30')), 'not-applicable');
    assert.equal(classifyCastCoverage(show, null, Date.parse('2026-12-30')), 'not-applicable');
  });
  it('still flags an ordinary show with the same empty file', () => {
    const show = { id: 'ordinary-2026', status: 'open', openingDate: '2026-11-17' };
    assert.equal(classifyCastCoverage(show, empty, Date.parse('2026-12-30')), 'exhausted');
    assert.equal(CAST_NOT_APPLICABLE_SHOW_IDS.has('ordinary-2026'), false);
  });
});

describe('BRO-7665 backfill does not re-scrape cast-not-applicable shows', () => {
  const { shouldRetryTombstone } = require('../../scripts/lib/cast-tombstone.js');
  it('skips the daily tombstone retry', () => {
    const show = { id: 'blue-man-group-a-new-holiday-surprise-2026', status: 'open', openingDate: '2026-11-17' };
    assert.equal(shouldRetryTombstone({ openingNightCast: [], scrapedAt: '2026-09-24T00:00:00Z' }, show, Date.parse('2026-11-18')), false);
  });
});

describe('shouldRetryTombstone: IBDB page appeared after an empty scrape (Dirty Dancing 2027, feedback #1192)', () => {
  const { shouldRetryTombstone } = require('../../scripts/lib/cast-tombstone.js');
  const now = Date.parse('2026-11-19');
  const upcoming = { id: 'dirty-dancing-2027', status: 'upcoming', openingDate: '2027-03-14', ibdbUrl: 'https://www.ibdb.com/broadway-production/dirty-dancing-the-musical-548291' };
  it('retries an upcoming show whose empty tombstone predates its IBDB url', () => {
    assert.equal(shouldRetryTombstone({ ibdbUrl: null, openingNightCast: [], scrapedAt: '2026-10-07T13:50:30Z' }, upcoming, now), true);
  });
  it('is one-shot: once the tombstone carries the url, an upcoming show is not retried', () => {
    assert.equal(shouldRetryTombstone({ ibdbUrl: upcoming.ibdbUrl, openingNightCast: [], scrapedAt: '2026-11-19T00:00:00Z' }, upcoming, now), false);
  });
  it('does not retry when the show still has no IBDB url', () => {
    assert.equal(shouldRetryTombstone({ ibdbUrl: null, openingNightCast: [], scrapedAt: '2026-10-07T13:50:30Z' }, { ...upcoming, ibdbUrl: null }, now), false);
  });
  it('never retries a populated cast file', () => {
    assert.equal(shouldRetryTombstone({ ibdbUrl: null, openingNightCast: [{ name: 'X' }], scrapedAt: '2026-10-07T13:50:30Z' }, upcoming, now), false);
  });
});

describe('ibdbPageAppearedSinceTombstone (daily --open-only pass must include it)', () => {
  const { ibdbPageAppearedSinceTombstone } = require('../../scripts/lib/cast-tombstone.js');
  it('true for an empty tombstone without url when the show now has one', () => {
    assert.equal(ibdbPageAppearedSinceTombstone({ ibdbUrl: null, openingNightCast: [] }, { ibdbUrl: 'https://www.ibdb.com/x' }), true);
  });
  it('false once stamped, or when populated', () => {
    assert.equal(ibdbPageAppearedSinceTombstone({ ibdbUrl: 'https://www.ibdb.com/x', openingNightCast: [] }, { ibdbUrl: 'https://www.ibdb.com/x' }), false);
    assert.equal(ibdbPageAppearedSinceTombstone({ ibdbUrl: null, openingNightCast: [{ name: 'A' }] }, { ibdbUrl: 'https://www.ibdb.com/x' }), false);
  });
});

describe('closed shows and runs in the same year (BRO-10182)', () => {
  const { shouldRetryTombstone, parseIbdbOpeningDate } = require('../../scripts/lib/cast-tombstone');
  const { ibdbWrongProduction } = require('../../scripts/lib/ibdb-year-guard');
  const ibdbUrl = 'https://www.ibdb.com/broadway-production/x-4756';
  const empty = { openingNightCast: [], ibdbUrl, scrapedAt: '2026-02-19T00:00:00Z' };
  const closed = { id: 'x-1997', status: 'closed', openingDate: '1997-10-23', ibdbUrl };

  it('looks again at a closed show stamped empty half a year ago, not at a recent stamp', () => {
    assert.equal(shouldRetryTombstone(empty, closed, Date.parse('2026-12-29')), true);
    assert.equal(shouldRetryTombstone(empty, closed, Date.parse('2026-04-01')), false);
    assert.equal(shouldRetryTombstone({ ...empty, openingNightCast: [{ name: 'A' }] }, closed, Date.parse('2026-12-29')), false);
    assert.equal(shouldRetryTombstone(empty, { ...closed, ibdbUrl: null }, Date.parse('2026-12-29')), false);
  });

  it('refuses the April Macbeth for the November one, keeps a small date disagreement', () => {
    const nov = { id: 'macbeth-2013', status: 'closed', openingDate: '2013-11-21' };
    assert.equal(ibdbWrongProduction(nov, { openingDate: '2013-04-21' }), true);
    assert.equal(ibdbWrongProduction(nov, { openingDate: '2013-11-21' }), false);
    assert.equal(ibdbWrongProduction({ id: 'into-the-woods-2022', status: 'closed', openingDate: '2022-07-10' }, { openingDate: '2022-08-06' }), false);
    assert.equal(ibdbWrongProduction({ id: 'new-2026', status: 'previews', openingDate: '2026-03-01' }, { openingDate: '2026-05-20' }), false, 'a new show may carry its first preview as its opening');
  });

  it('re-reads a populated cast file once the show link points at another page', () => {
    const file = { openingNightCast: [{ name: 'Tommy Tune' }], ibdbUrl: ibdbUrl + '9', scrapedAt: new Date().toISOString() };
    assert.equal(shouldRetryTombstone(file, closed), true);
    assert.equal(shouldRetryTombstone({ ...file, ibdbUrl }, closed), false);
  });

  it('backfill-cast.js and the lookup are wired to these checks', async () => {
    const fs = await import('node:fs');
    const job = fs.readFileSync(new URL('../../scripts/backfill-cast.js', import.meta.url), 'utf8');
    assert.match(job, /openingDate: show\.openingDate \|\| null,\s*status: show\.status,/);
    assert.match(job, /castFileNeedsReread\(JSON\.parse/);
    const lookup = fs.readFileSync(new URL('../../scripts/lib/ibdb-cast.js', import.meta.url), 'utf8');
    assert.ok(lookup.indexOf('openedOnAnotherRun(options') > 0 && lookup.indexOf('openedOnAnotherRun(options') < lookup.indexOf('No OBC extracted'));
  });

  it('removes the stored page and cast of another run, so the show is not asked daily forever', () => {
    const { shouldPurgeWrongProduction } = require('../../scripts/lib/cast-tombstone');
    const r = { productionMismatch: true, rejectReason: 'opened-on-another-date', rejectedUrl: ibdbUrl };
    assert.equal(shouldPurgeWrongProduction(r, closed, true, 0, ibdbUrl), true);
    assert.equal(shouldPurgeWrongProduction({ ...r, rejectedUrl: ibdbUrl + '1' }, closed, true, 0, ibdbUrl), false);
  });

  it('reads the opening date printed on the page', () => {
    assert.equal(parseIbdbOpeningDate('Opening Date  Apr 21, 2013 Closing'), '2013-04-21');
    assert.equal(parseIbdbOpeningDate('Opening Date TBA'), null);
  });
});
