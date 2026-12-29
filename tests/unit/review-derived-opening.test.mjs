// BRO-10192: a press night worked out from the days critics published is an estimate for every reader and writer, and in
// London it is the night before the busiest review day, not that day.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { REVIEW_WAVE_SOURCES, isEstimatedOpening } = require('../../scripts/lib/uk-regional-opening-date');
const { isUnconfirmedDateSource } = require('../../scripts/lib/date-source-confidence');
const S = require('../../scripts/lib/opening-date-settlement');
const { pressNightFromReviewDay, openingDateFixForOpenShow, openingDateCorrectionFromCluster, chooseOpeningDateBackfill, REVIEW_DERIVED_SOURCES } = require('../../scripts/lib/opening-signal');
const { decideOpeningRefresh } = require('../../scripts/lib/ibdb-opening-refresh');
const { MODE_INFERENCE_SOURCE } = require('../../scripts/lib/we-historical-dates');
const { heldEvidence, anchorDay, fallbackNight } = require('../../scripts/settle-opening-dates');
const { inferPressNightFromReviews } = require('../../scripts/lib/infer-press-night-from-reviews');

const on = (day) => (d) => d <= day;
const wave = (day, outlets = ['a', 'b', 'c']) => outlets.map((outlet) => ({ date: day, outlet }));

test('every label for a date worked out from reviews is an estimate for writers, settler and pages', () => {
  for (const label of ['inferred-from-reviews', 'review-derived-press-night', ...REVIEW_DERIVED_SOURCES, MODE_INFERENCE_SOURCE]) {
    assert.ok(REVIEW_WAVE_SOURCES.has(label), label);
    const show = { category: 'west-end', openingDate: '2026-03-04', openingDateSource: label };
    assert.ok(isUnconfirmedDateSource(show), `${label} counts as confirmed`);
    assert.equal(S.estimateKind(show), 'review', label);
    assert.ok(S.isCandidate(show, '2026-12-29'), label);
    assert.ok(isEstimatedOpening(show), label);
    assert.ok(!isEstimatedOpening({ ...show, humanCorrectedOpeningDate: '2026-03-04' }), 'a date a person set is shown in full');
  }
});

test('the night is the day before the reviews in London and the same day in New York', () => {
  const day = '2026-03-05'; // a Thursday
  assert.equal(pressNightFromReviewDay({ category: 'west-end' }, day), '2026-03-04');
  assert.equal(pressNightFromReviewDay({ category: 'off-west-end' }, day), '2026-03-04');
  for (const category of ['broadway', 'off-broadway', 'regional', undefined]) assert.equal(pressNightFromReviewDay({ category }, day), day);
  assert.equal(pressNightFromReviewDay({ category: 'west-end' }, '2026-03-09'), '2026-03-09', 'no London press night on a Sunday');
  assert.equal(pressNightFromReviewDay({ category: 'west-end', previewsStartDate: day }, day), day, 'never before the first performance');
  assert.equal(pressNightFromReviewDay({ category: 'west-end' }, null), null);
});

test('no writer stores the review day itself for a London show', () => {
  const base = { category: 'west-end', previewsStartDate: '2026-02-20' };
  const day = '2026-03-05';
  const night = '2026-03-04';
  assert.equal(openingDateFixForOpenShow({ ...base, status: 'open', openingDate: null }, wave(day), on('2026-03-06')).date, night);
  assert.equal(chooseOpeningDateBackfill({ ...base, status: 'previews' }, [], on('2026-03-06'), wave(day)).date, night);
  const files = ['guardian', 'timeout', 'thestage'].map((outletId) => ({ outletId, outlet: outletId, publishDate: day, url: `https://${outletId}.example/r` }));
  const fix = openingDateCorrectionFromCluster({ ...base, status: 'previews', openingDate: '2026-03-20' }, files, on('2026-03-06'));
  assert.equal(fix.date, night);
  assert.equal(fix.reviewDay, day, 'the caller still sees that reviews came out that day');
  // Stored as the night: the next run leaves it alone.
  assert.equal(openingDateFixForOpenShow({ ...base, status: 'open', openingDate: night, openingDateSource: 'review-derived-press-night' }, wave(day), on('2026-03-06')), null);
});

test('weekend papers do not outvote the morning-after reviews behind a stored London night', () => {
  const show = { category: 'west-end', status: 'open', previewsStartDate: '2026-09-20', openingDate: '2026-10-06', openingDateSource: 'review-derived-press-night' };
  const items = [...wave('2026-10-07', ['a', 'b', 'c', 'd']), ...wave('2026-10-11', ['e', 'f', 'g', 'h', 'i'])];
  assert.equal(openingDateFixForOpenShow(show, items, on('2026-10-12')), null);
  assert.equal(openingDateFixForOpenShow({ ...show, openingDate: '2026-10-01' }, wave('2026-10-08'), on('2026-10-07')), null, 'a wave dated tomorrow moves nothing');
});

test('reverse inference counts outlets inside the wave it validated, not copies or the days after', () => {
  const show = { id: 'r', title: 'R', slug: 'r', category: 'west-end', openingDate: '2025-11-28', previewsStartDate: '2025-11-28', openingDateSource: 'todaytix' };
  const reviews = [['2025-11-11', 'a'], ['2025-11-12', 'b'], ['2025-11-12', 'c'], ['2025-11-12', 'd'], ['2025-11-13', 'e'], ['2025-11-13', 'e'], ['2025-11-13', 'e'], ['2025-11-13', 'e']]
    .map(([publishDate, outlet]) => ({ showId: 'r', publishDate, outlet }));
  const [fix] = inferPressNightFromReviews({ candidateShows: [show], reviews, now: Date.parse('2026-01-01') });
  assert.equal(fix.changes.find((c) => c.field === 'openingDate').new, '2025-11-11');
});

test('with no stated night the settler moves a London review day to the night before, once', () => {
  const show = { id: 'x-west-end-2026', title: 'X', category: 'west-end', previewsStartDate: '2026-02-20', openingDate: '2026-03-05', openingDateSource: 'inferred-from-reviews' };
  const run = wave('2026-03-05');
  assert.equal(S.nightBeforeWave(show, run), '2026-03-04');
  assert.equal(S.nightBeforeWave({ ...show, openingDate: '2026-03-03' }, run), '2026-03-04', 'the first straggler day gives way to the wave');
  assert.equal(S.nightBeforeWave({ ...show, openingDate: '2026-03-04' }, run), null);
  assert.equal(S.nightBeforeWave({ ...show, openingDate: '2026-02-01' }, run), null, 'a far wave may be another run');
  const late = [...wave('2026-03-05', ['a', 'b']), ...wave('2026-03-11')];
  assert.equal(S.nightBeforeWave(show, late), null, 'never a night days after reviews already out');
  assert.equal(fallbackNight(show, new Map([[show.id, '2026-02-25']]), '2026-12-29', S), null, 'two early write-ups do not outweigh a wave');
  assert.equal(S.nightBeforeWave(show, wave('2026-03-05', ['a'])), null, 'one outlet is no wave');
  assert.equal(S.nightBeforeWave({ ...show, category: 'off-broadway' }, run), null);
  assert.equal(S.nightBeforeWave({ ...show, openingDateSource: 'theatremonkey' }, run), null);
  assert.equal(S.applyOpening(show, '2026-03-04', [show], S.WAVE_SOURCE), null);
  assert.equal(show.openingDateSource, MODE_INFERENCE_SOURCE);
  assert.ok(isEstimatedOpening(show));
  assert.equal(S.nightBeforeWave(show, wave('2026-03-04')), null, 'never walks back a second day');
});

test('heldEvidence hands the settler the days of this run', () => {
  const contradiction = require('../../scripts/lib/opening-date-contradiction');
  const file = (outletId, publishDate) => ({ outletId, publishDate, url: `https://${outletId}.example/r`, fullText: 'x '.repeat(200) });
  const { run, firstReview } = heldEvidence({ id: 'x', title: 'X', venue: 'Y Theatre', openingDate: '2026-03-05' }, [file('a', '2026-03-05'), file('b', '2026-03-05'), file('c', '2024-03-05')], contradiction);
  assert.deepEqual(run, [{ date: '2026-03-05', outlet: 'a' }, { date: '2026-03-05', outlet: 'b' }]);
  assert.equal(firstReview, '2026-03-05');
});

test('IBDB still cannot replace a Broadway press wave with its schedule', () => {
  const show = { category: 'broadway', status: 'open', openingDate: '2026-10-08', previewsStartDate: '2026-09-10', openingDateSource: 'review-derived-press-night' };
  assert.equal(decideOpeningRefresh(show, '2026-10-15', Date.parse('2026-10-10')).refresh, false);
});

test('one preview-week blog neither vetoes a stated night nor hides a date stored too early', () => {
  const c = require('../../scripts/lib/opening-date-contradiction');
  const outlets = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  const run = [{ date: '2026-10-13', outlet: 'blog' }, ...wave('2026-10-21', outlets)];
  assert.equal(c.reviewsBegan(run), '2026-10-21');
  assert.equal(c.reviewsBegan([...wave('2026-10-13', ['x', 'y', 'z']), ...wave('2026-10-21', outlets)]), '2026-10-13', 'a quarter of the outlets is a start');
  assert.equal(c.reviewsBegan([{ date: '2026-10-13', outlet: 'blog' }, ...wave('2026-10-21', ['a', 'b'])]), '2026-10-13', 'too few outlets to discount one');
  assert.equal(c.reviewsBegan([]), null);
  const show = { id: 'hsm', openingDate: '2026-10-12', previewsStartDate: '2026-10-12', openingDateSource: 'previews-fallback', venue: 'Troubadour Theatre' };
  assert.equal(S.dateProblem(show, '2026-10-20', c.reviewsBegan(run)), null);
  assert.ok(S.dateProblem(show, '2026-10-20', '2026-10-13'), 'the blog alone did veto it');
  const files = run.map((r) => ({ outletId: r.outlet, publishDate: r.date, url: `https://${r.outlet}.example/r`, fullText: 'x '.repeat(200) }));
  assert.equal(c.findOpeningDateTooEarly(show, files, { now: '2026-12-01' }).firstReview, '2026-10-21');
  const held = heldEvidence(show, files, c);
  assert.equal(anchorDay(show, held, ['2026-10-12']), '2026-10-21');
  assert.equal(anchorDay(show, { run: run.slice(0, 5), firstReview: '2026-10-13' }, ['2026-10-12', null]), '2026-10-12', 'few outlets: the earliest sign counts');
  const seeded = { ...show, openingDate: '2026-10-21', openingDateSource: 'tic-first-review' };
  const early = new Map([[show.id, '2026-10-13']]);
  assert.equal(fallbackNight(seeded, early, '2026-12-29', S, held), null, 'nor does the fallback go back to the blog');
  assert.equal(fallbackNight(seeded, early, '2026-12-29', S, { run: run.slice(0, 3), firstReview: '2026-10-13' }), '2026-10-13');
  const london = { id: 'w', category: 'west-end', previewsStartDate: '2026-10-05', openingDate: '2026-10-19', openingDateSource: 'inferred-from-reviews' };
  assert.equal(S.nightBeforeWave(london, run), '2026-10-20');
  // No first performance on record: moving past the blog would hide it, so it still counts.
  assert.equal(S.nightBeforeWave({ ...london, previewsStartDate: null }, run), null);
  assert.equal(heldEvidence({ ...show, previewsStartDate: null }, files, c).firstReview, '2026-10-13');
  assert.equal(heldEvidence({ ...show, previewsStartDate: '2026-10-15' }, files, c).firstReview, '2026-10-13', 'a review before previews says the previews date is wrong');
});

test('a review cluster never moves a date a person set', () => {
  const files = ['guardian', 'timeout', 'thestage'].map((outletId) => ({ outletId, outlet: outletId, publishDate: '2026-03-05', url: `https://${outletId}.example/r` }));
  const show = { category: 'west-end', status: 'previews', previewsStartDate: '2026-02-20', openingDate: '2026-03-20' };
  assert.ok(openingDateCorrectionFromCluster(show, files, on('2026-03-06')));
  assert.equal(openingDateCorrectionFromCluster({ ...show, humanCorrectedOpeningDate: '2026-03-20' }, files, on('2026-03-06')), null);
});
