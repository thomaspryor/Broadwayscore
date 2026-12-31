// Tests for opening-date-contradiction.js (BRO-5156): a stored openingDate
// later than the review cluster. Fixtures mirror the real shows the audit
// found: Hercules WE 2025, Mother Russia OB 2026 (collapsed previews date),
// Grey House 2023.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  reviewDay,
  countsAsRunReview,
  findOpeningDateContradiction,
  findOpeningDateTooEarly,
  isAcked,
  addAck,
} = require('./opening-date-contradiction.js');

function review(outletId, publishDate, extra = {}) {
  return { outletId, publishDate, url: `https://${outletId}.example/r`, ...extra };
}

const OUTLETS = ['guardian', 'telegraph', 'variety', 'whatsonstage', 'broadwayworld', 'standard', 'times-uk'];

test('Hercules shape: stored date two weeks after the press cluster is flagged', () => {
  const show = { id: 'hercules-west-end-2025', openingDate: '2025-07-10', previewsStartDate: '2025-06-03', openingDateSource: 'theatremonkey' };
  const files = OUTLETS.map((o, i) => review(o, i < 5 ? '2025-06-24' : '2025-06-25'));
  const f = findOpeningDateContradiction(show, files);
  assert.equal(f.pressNight, '2025-06-24');
  assert.equal(f.outlets, 7);
  assert.equal(f.earlyOutlets, 7);
  assert.equal(f.openingDateSource, 'theatremonkey');
});

test('after the date is corrected the same reviews no longer flag', () => {
  const show = { id: 'h', openingDate: '2025-06-24', previewsStartDate: '2025-06-03' };
  const files = OUTLETS.map((o) => review(o, '2025-06-24'));
  assert.equal(findOpeningDateContradiction(show, files), null);
});

test('anticipatory-gate victims count; other wrongProduction flags do not', () => {
  const show = { id: 'h', openingDate: '2025-07-10', previewsStartDate: '2025-06-03' };
  const victims = OUTLETS.slice(0, 5).map((o) => review(o, '2025-06-24', { wrongProduction: true, wrongProductionReason: 'anticipatory_pre_opening_post' }));
  assert.ok(findOpeningDateContradiction(show, victims));
  const otherRun = OUTLETS.slice(0, 5).map((o) => review(o, '2025-06-24', { wrongProduction: true, wrongProductionReason: 'cross-production-audit' }));
  assert.equal(findOpeningDateContradiction(show, otherRun), null);
  assert.equal(countsAsRunReview({ ...victims[0], isNonReview: true }), false);
});

test('fewer than five distinct outlets is not enough; duplicate files of one outlet count once', () => {
  const show = { id: 'h', openingDate: '2025-07-10' };
  const four = OUTLETS.slice(0, 4).map((o) => review(o, '2025-06-24'));
  assert.equal(findOpeningDateContradiction(show, four), null);
  const dupes = [...four, review('guardian', '2025-06-24'), review('guardian', '2025-06-25')];
  assert.equal(findOpeningDateContradiction(show, dupes), null);
});

test('a prior production before previews, or inside a declared priorRun, is ignored', () => {
  const beforePreviews = { id: 'blue-room', openingDate: '1998-12-13', previewsStartDate: '1998-11-27' };
  const london = OUTLETS.map((o) => review(o, '1998-09-23'));
  assert.equal(findOpeningDateContradiction(beforePreviews, london), null);
  const tryout = { id: 't', openingDate: '2019-07-10', priorRuns: [{ openingDate: '2019-04-25', closingDate: '2019-05-18', venue: 'Rose Kingston' }] };
  assert.equal(findOpeningDateContradiction(tryout, OUTLETS.map((o) => review(o, '2019-04-26'))), null);
});

test('reviews more than 90 days from the stored date are another run', () => {
  const show = { id: 'h', openingDate: '2025-07-10' };
  assert.equal(findOpeningDateContradiction(show, OUTLETS.map((o) => review(o, '2025-03-01'))), null);
});

test('previewsStartDate collapsed onto the wrong opening does not hide the cluster (Mother Russia)', () => {
  const show = { id: 'mother-russia-off-broadway-2026', openingDate: '2026-03-03', previewsStartDate: '2026-03-03' };
  const f = findOpeningDateContradiction(show, OUTLETS.map((o) => review(o, '2026-02-23')));
  assert.equal(f.pressNight, '2026-02-23');
});

test('one day-early outlet beside an on-time press cluster is not a contradiction', () => {
  const show = { id: 'h', openingDate: '2026-05-10' };
  const files = [review('talkinbroadway', '2026-05-08'), ...OUTLETS.slice(0, 6).map((o) => review(o, '2026-05-11'))];
  assert.equal(findOpeningDateContradiction(show, files), null);
});

test('text and timestamp dates parse; month-only dates are dropped (Grey House formats)', () => {
  assert.equal(reviewDay('June 1, 2023'), '2023-06-01');
  assert.equal(reviewDay('December 13th, 2021'), '2021-12-13');
  assert.equal(reviewDay('2023-06-01T20:03:03-04:00'), '2023-06-01');
  assert.equal(reviewDay('2023-06'), null);
  assert.equal(reviewDay('March 2015'), null);
  assert.equal(reviewDay('Sept. 2015'), null);
  const show = { id: 'grey-house-2023', openingDate: '2023-06-06', previewsStartDate: '2023-04-29' };
  const files = OUTLETS.map((o) => review(o, 'June 1, 2023'));
  assert.equal(findOpeningDateContradiction(show, files).pressNight, '2023-06-01');
  assert.equal(findOpeningDateContradiction(show, OUTLETS.map((o) => review(o, '2023-06'))), null);
});

test('an ack covers one stored date only', () => {
  const finding = { id: 'bedlams-othello', openingDate: '2026-05-10' };
  const acks = addAck([], finding, 'checked', '2026-10-12T00:00:00Z');
  assert.equal(isAcked(finding, acks), true);
  assert.equal(isAcked({ ...finding, openingDate: '2026-05-12' }, acks), false);
});

test('the health row has its own this-week playbook route, ahead of the generic Quality one', () => {
  const { getPlaybookEntry } = require('../health-check.js');
  const entry = getPlaybookEntry('Quality: opening date vs review dates');
  assert.equal(entry.urgency, 'this-week');
  assert.match(entry.ownerText, /opening date/);
  assert.match(entry.workerInstruction, /opening date/);
});

// BRO-7895 class guard: the scan must not fire before the press cluster lands.
// Christmas Carol WE 2026 shape: scanned on press night with only pre-opening
// noise from other productions of the same title in the corpus.
test('BRO-7895: opening within the grace window is not scanned (press night, cluster not landed)', () => {
  const show = { id: 'a-christmas-carol-west-end-2026', openingDate: '2026-11-24', previewsStartDate: '2026-10-20' };
  const noise = OUTLETS.slice(0, 5).map((o, i) => review(o, `2026-11-${String(5 + i).padStart(2, '0')}`, { wrongProduction: true, wrongProductionReason: 'anticipatory_pre_opening_post' }));
  const pressNight = Date.parse('2026-11-24T15:00:00Z');
  assert.equal(findOpeningDateContradiction(show, noise, { now: pressNight }), null);
  // Same corpus, a week after the opening: the contradiction is still reported (not hidden forever).
  const later = Date.parse('2026-12-01T15:00:00Z');
  assert.ok(findOpeningDateContradiction(show, noise, { now: later }));
});

test('BRO-7895: a still-future opening is not scanned', () => {
  const show = { id: 'f', openingDate: '2026-12-20', previewsStartDate: '2026-11-20' };
  const files = OUTLETS.slice(0, 5).map((o) => review(o, '2026-12-01'));
  assert.equal(findOpeningDateContradiction(show, files, { now: Date.parse('2026-12-05T00:00:00Z') }), null);
});

// BRO-8955: the too-EARLY mirror. Bigfoot Ripped My Dog In Half (SoHo Playhouse)
// stored openingDate 2026-11-20 = previewsStartDate with no openingDateSource;
// the real press night was 2026-12-02 (BRO-8948).
const BIGFOOT = { id: 'bigfoot-ripped-my-dog-in-half-off-broadway-2026', openingDate: '2026-11-20', previewsStartDate: '2026-11-20', discoverySource: 'manual-user-request' };
const NOW = Date.parse('2026-12-08T00:00:00Z');

test('BRO-8955: opening == previews start, reviews 12+ days later from 2 outlets, is flagged', () => {
  const files = [review('theatermania', '2026-12-02'), review('broadwayworld', '2026-12-03'), review('tdf', '2026-12-04')];
  const f = findOpeningDateTooEarly(BIGFOOT, files, { now: NOW });
  assert.equal(f.reason, 'previews-start');
  assert.equal(f.firstReview, '2026-12-02');
  assert.equal(f.gapDays, 12);
  assert.equal(f.outlets, 3);
});

test('BRO-8955: no openingDateSource alone also qualifies; a labelled source with a different previews date does not', () => {
  const files = [review('theatermania', '2026-12-02'), review('broadwayworld', '2026-12-03')];
  const noSource = { id: 'x', openingDate: '2026-11-22' };
  assert.equal(findOpeningDateTooEarly(noSource, files, { now: NOW }).reason, 'no-source');
  // unlabelled but a real earlier previews start: a normal press night, not suspect
  assert.equal(findOpeningDateTooEarly({ ...noSource, previewsStartDate: '2026-11-10' }, files, { now: NOW }), null);
  assert.equal(findOpeningDateTooEarly({ ...noSource, openingDateSource: 'playbill' }, files, { now: NOW }), null);
});

test('BRO-8955: a review before the stored date, one outlet only, or a gap under 5 days is not flagged', () => {
  const late = [review('theatermania', '2026-12-02'), review('broadwayworld', '2026-12-03')];
  assert.ok(findOpeningDateTooEarly(BIGFOOT, late, { now: NOW }));
  assert.equal(findOpeningDateTooEarly(BIGFOOT, [...late, review('variety', '2026-11-20')], { now: NOW }), null);
  assert.equal(findOpeningDateTooEarly(BIGFOOT, [{ ...review('theatermania', '2026-12-02'), url: 'https://a.example/1' }, { ...review('theatermania', '2026-12-05'), url: 'https://a.example/2' }], { now: NOW }), null);
  assert.equal(findOpeningDateTooEarly(BIGFOOT, [review('theatermania', '2026-11-24'), review('broadwayworld', '2026-11-25')], { now: NOW }), null);
});

test('BRO-8955: one-night / first-performance shows with no later reviews, and still-future openings, stay quiet', () => {
  assert.equal(findOpeningDateTooEarly(BIGFOOT, [], { now: NOW }), null);
  const future = { id: 'f', openingDate: '2026-12-20', previewsStartDate: '2026-12-20' };
  assert.equal(findOpeningDateTooEarly(future, [review('a', '2026-12-30'), review('b', '2026-12-31')], { now: NOW }), null);
});

test('BRO-8955: the too-early and too-late predicates never both fire on the same fixture', () => {
  const files = [review('theatermania', '2026-12-02'), review('broadwayworld', '2026-12-03'), ...OUTLETS.slice(0, 4).map((o) => review(o, '2026-12-03'))];
  assert.ok(findOpeningDateTooEarly(BIGFOOT, files, { now: NOW }));
  assert.equal(findOpeningDateContradiction(BIGFOOT, files, { now: NOW }), null);
});

test('BRO-8955: grace window, future-dated reviews, priorRuns and the 90-day window', () => {
  const files = [review('theatermania', '2026-12-02'), review('broadwayworld', '2026-12-03')];
  assert.equal(findOpeningDateTooEarly(BIGFOOT, files, { now: Date.parse('2026-11-25T00:00:00Z') }), null); // opened 5 days ago
  const future = [review('a', '2026-12-30'), review('b', '2026-12-31')];
  assert.equal(findOpeningDateTooEarly(BIGFOOT, future, { now: NOW }), null);
  const withRun = { ...BIGFOOT, priorRuns: [{ openingDate: '2026-11-30', closingDate: '2026-12-10', venue: 'v' }] };
  assert.equal(findOpeningDateTooEarly(withRun, files, { now: NOW }), null);
  assert.equal(findOpeningDateTooEarly(BIGFOOT, [review('a', '2027-03-01'), review('b', '2027-03-02')], { now: Date.parse('2027-04-01') }), null);
});

test('BRO-8955: acks are per finding kind; an advisory ack never hides a too-late finding', () => {
  const late = { id: 's', openingDate: '2026-11-20' };
  const early = { id: 's', openingDate: '2026-11-20', kind: 'too-early' };
  const acks = addAck([], early, 'checked', '2026-12-10T00:00:00Z');
  assert.equal(isAcked(early, acks), true);
  assert.equal(isAcked(late, acks), false);
  const both = addAck(acks, late, 'also', '2026-12-10T00:00:00Z');
  assert.equal(both.length, 2);
  assert.equal(isAcked(early, both), true);
  assert.equal(isAcked(late, both), true);
});

test('BRO-8955: scanOpeningDateTooEarly reads review files and honours acks', async (t) => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const { scanOpeningDateTooEarly } = require('./opening-date-contradiction.js');
  const { makeTmpDir } = require('./tmpdir-for-tests.js');
  const dir = makeTmpDir(t, 'odte-');
  fs.mkdirSync(path.join(dir, BIGFOOT.id));
  const body = Array(400).fill('word').join(' ');
  for (const [o, d] of [['theatermania', '2026-12-02'], ['broadwayworld', '2026-12-03']]) {
    fs.writeFileSync(path.join(dir, BIGFOOT.id, `${o}.json`), JSON.stringify({ outletId: o, publishDate: d, url: `https://${o}.example/r`, fullText: body, isFullReview: true }));
  }
  const r = scanOpeningDateTooEarly([BIGFOOT], dir, [], { now: NOW });
  assert.equal(r.flagged.length, 1);
  const acked = scanOpeningDateTooEarly([BIGFOOT], dir, addAck([], r.flagged[0], 'ok', 'x'), { now: NOW });
  assert.equal(acked.flagged.length, 0);
  assert.equal(acked.acked.length, 1);
});

// BRO-9125: a SOURCED press night that was later postponed. Imitation of Life
// (The Shed) stored 2026-12-03 from Playbill; it opened 2026-12-09 and every
// review landed that night. The sourced date needs 4+ outlets in one tight cluster.
test('BRO-9125: sourced date with a tight 4+ outlet cluster 5+ days later is flagged as postponed', () => {
  const show = { id: 'imitation-of-life-off-broadway-2026', openingDate: '2026-12-03', openingDateSource: 'playbill', previewsStartDate: '2026-11-21' };
  const files = ['thewrap', 'nysr', 'nytg', 'cititour', 'culturesauce'].map((o) => review(o, '2026-12-09'));
  const now = Date.parse('2026-12-20T00:00:00Z');
  const f = findOpeningDateTooEarly(show, files, { now });
  assert.equal(f.reason, 'postponed');
  assert.equal(f.gapDays, 6);
  // only 3 outlets: a sourced date stays trusted
  assert.equal(findOpeningDateTooEarly(show, files.slice(0, 3), { now }), null);
  // spread-out late reviews (no press-night cluster) are a normal slow trickle
  const spread = ['a', 'b', 'c', 'd'].map((o, i) => review(o, `2026-12-${String(9 + i * 3).padStart(2, '0')}`));
  assert.equal(findOpeningDateTooEarly(show, spread, { now }), null);
  // 3 clustered + 1 straggler passes 75% but has only 3 outlets in the cluster: not flagged
  assert.equal(findOpeningDateTooEarly(show, [...files.slice(0, 3), review('late', '2026-12-19')], { now }), null);
  // one review before the stored date: the stored date stands
  assert.equal(findOpeningDateTooEarly(show, [...files, review('early', '2026-12-02')], { now }), null);
  // gap under 5 days on the sourced path
  assert.equal(findOpeningDateTooEarly(show, files.map((r) => ({ ...r, publishDate: '2026-12-06' })), { now }), null);
  // no previews date, labelled source: still the postponed shape
  assert.equal(findOpeningDateTooEarly({ ...show, previewsStartDate: undefined }, files, { now }).reason, 'postponed');
  // unlabelled date with a different previews start gets its own label, never "postponed"
  assert.equal(findOpeningDateTooEarly({ ...show, openingDateSource: undefined }, files, { now }).reason, 'unlabelled-cluster');
  // too-late never fires on the same sourced input (BRO-8955 disjointness)
  assert.equal(findOpeningDateContradiction(show, files, { now }), null);
});

// ---- BRO-7895: a contradiction is corrected, or given its turn, before it is reported ----
const { strongOpeningCorrection, isSettling, scanOpeningDateContradictions: scanLate, addAck: ackRow, PLACEHOLDER_SOURCES, PLACEHOLDER_GRACE_DAYS, SETTLING_DAYS } = require('./opening-date-contradiction.js');
const at = (d) => Date.parse(`${d}T09:00:00Z`);
// Da Vinci's Laundry (Riverside Studios): the WhatsOnStage listing said 10-15; ten of ten outlets reviewed 10-08 to 10-10.
const DA_VINCI = { id: 'da-vincis-laundry-off-west-end-2025', title: "Da Vinci's Laundry", venue: 'Riverside Studios', category: 'off-west-end', previewsStartDate: '2025-10-06', openingDate: '2025-10-15', openingDateSource: 'whatsonstage', discoveredAt: '2026-12-24T21:51:49.477Z' };
const DA_VINCI_DAYS = ['2025-10-08', '2025-10-09', '2025-10-09', '2025-10-09', '2025-10-09', '2025-10-09', '2025-10-09', '2025-10-10', '2025-10-10', '2025-10-10'];
const daVinciReviews = (extra = {}) => DA_VINCI_DAYS.map((d, i) => review(`outlet-${i}`, d, extra));

test('BRO-7895: a date with a trusted label is corrected when the reviews disprove it', () => {
  assert.deepEqual(strongOpeningCorrection(DA_VINCI, daVinciReviews(), { now: at('2026-12-26') }), { openingDate: '2025-10-09', gapDays: 6 });
});

test('BRO-7895: no correction for a pin, an ack, a model-confirmed date, or weak or foreign reviews', () => {
  const now = at('2026-12-26');
  const fix = (show, rows = daVinciReviews(), opts = {}) => strongOpeningCorrection({ ...DA_VINCI, ...show }, rows, { now, ...opts });
  assert.equal(fix({ humanCorrectedOpeningDate: '2025-10-15' }), null);
  assert.equal(fix({}, daVinciReviews(), { acks: ackRow([], { id: DA_VINCI.id, openingDate: '2025-10-15' }, 'right', 'x') }), null);
  assert.equal(fix({ openingDateCheck: { value: '2025-10-15', result: 'confirmed', done: true } }), null);
  assert.equal(fix({ openingDateCheck: { value: '2025-10-15', result: 'moved', done: true } }), null, 'moved here by the model check: never moved back');
  assert.ok(fix({ openingDateCheck: { value: '2025-10-15', result: 'refused: would look like a duplicate row', done: true } }), 'a refusal confirms nothing');
  // Without a real previews date the early reviews may be a transfer's or a tour leg's (Mr Foote's Other Leg 2015).
  assert.equal(fix({ previewsStartDate: null }), null);
  assert.equal(fix({ previewsStartDate: '2025-10-15' }), null);
  assert.equal(fix({ previewsStartDate: '2025-10-14' }), null, 'too close to the opening to fence anything off');
  // Silver Manhattan: critics came during previews, 3 of 5 early, and the date was right.
  const silver = ['2026-02-20', '2026-02-20', '2026-02-21', '2026-03-05', '2026-03-06'].map((d, i) => review(`s${i}`, d));
  assert.equal(strongOpeningCorrection({ id: 's', previewsStartDate: '2026-02-18', openingDate: '2026-03-04', openingDateSource: 'tdf' }, silver, { now }), null);
});

test('BRO-7895: a stored first performance is not judged until its press night has had time to happen', () => {
  // Matthew Bourne's Cinderella: stored 12-01, tour-leg reviews from 11-25, London critics 12-10.
  const leg = ['2026-11-24', '2026-11-25', '2026-11-25', '2026-11-25', '2026-11-26'].map((d, i) => review(`c${i}`, d));
  const show = { id: 'c', previewsStartDate: '2026-12-01', openingDate: '2026-12-01', openingDateSource: 'previews-fallback' };
  assert.equal(findOpeningDateContradiction(show, leg, { now: at('2026-12-09') }), null);
  assert.ok(findOpeningDateContradiction({ ...show, openingDateSource: 'playbill' }, leg, { now: at('2026-12-09') }), 'other labels keep the 7-day wait');
  assert.ok(findOpeningDateContradiction(show, leg, { now: at('2026-12-01') + PLACEHOLDER_GRACE_DAYS * 864e5 }), 'judged once the wait is over');
  assert.ok(PLACEHOLDER_SOURCES.has('previews-fallback'));
});

test('BRO-7895: the health row reports a contradiction only after the corrections had their turn', async (t) => {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opening-settling-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, DA_VINCI.id));
  daVinciReviews({ firstSeenAt: '2026-12-25T04:00:00Z' }).forEach((r, i) => fs.writeFileSync(path.join(dir, DA_VINCI.id, `${i}.json`), JSON.stringify(r)));
  const scan = (now, show = DA_VINCI, splitSettling = true) => scanLate([show], dir, [], { now: at(now), splitSettling });
  assert.deepEqual([scan('2026-12-26').flagged.length, scan('2026-12-26').settling.length], [0, 1]);
  assert.deepEqual([scan('2026-12-31').flagged.length, scan('2026-12-31').settling.length], [1, 0], 'still there after 5 days: the corrector is not working');
  assert.equal(scan('2026-12-26', DA_VINCI, false).flagged.length, 1, 'the audit command shows it at once');
  const confirmed = { ...DA_VINCI, openingDateCheck: { value: DA_VINCI.openingDate, result: 'confirmed', done: true } };
  assert.equal(scan('2026-12-31', confirmed).acked.length, 1);
  const check = fs.readFileSync(new URL('../health-check.js', import.meta.url), 'utf8');
  assert.match(check, /scanOpeningDateContradictions\(shows, rtDir, acks, \{ splitSettling: true \}\)/);
});

test('BRO-7895: settling covers new reviews, a new show and a date just come due; no timestamp means old', () => {
  const old = { ...DA_VINCI, discoveredAt: '2025-09-01T00:00:00Z' };
  const now = at('2026-12-26');
  assert.ok(!isSettling(old, daVinciReviews(), { now }), 'missing firstSeenAt counts as old');
  assert.ok(!isSettling({ ...old, discoveredAt: undefined }, daVinciReviews({ firstSeenAt: 'bad' }), { now }));
  assert.ok(isSettling(old, daVinciReviews({ firstSeenAt: '2026-12-25T00:00:00Z' }), { now }));
  assert.ok(isSettling(old, daVinciReviews({ firstSeenAt: '2026-01-01T00:00:00Z', approvedFixes: [{ field: 'wrongProduction', at: '2026-12-25T00:00:00Z' }] }), { now }), 'released yesterday (BRO-10365)');
  assert.ok(!isSettling(old, daVinciReviews({ firstSeenAt: '2026-01-01T00:00:00Z', llmMetadata: { scoredAt: '2026-12-25T00:00:00Z' }, approvedFixes: [{ field: 'criticName', at: '2026-12-25T00:00:00Z' }] }), { now }), 'a rescore or a name fix restarts nothing');
  assert.ok(isSettling(DA_VINCI, daVinciReviews(), { now }), 'the show itself is 2 days old');
  assert.ok(isSettling(old, daVinciReviews(), { now: at('2025-10-23') }), 'judged for the first time yesterday');
  assert.ok(!isSettling(old, daVinciReviews(), { now: at('2025-10-23') + SETTLING_DAYS * 864e5 }));
});
