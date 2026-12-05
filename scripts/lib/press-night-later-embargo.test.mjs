// LIVE-DATA-LANE: reads data/shows.json (untracked core data) and data/audit/test-bench ledgers (bot ledger). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const require = createRequire(import.meta.url);
const R = require('./press-night-record');
const C = require('./press-night-clock');
const A = require('./press-night-audit-note');
const L = require('./opening-night-lane/lane-only-markets');
const F = require('./opening-night-lane/auto-fallback');
const D = require('./data-edit-action');
const show = { id: 'imitation-of-life-off-broadway-2026', category: 'off-broadway', openingDate: '2026-12-03', reviewEmbargoAt: '2026-12-09' };

test('date evidence uses the later night with an explicitly assumed hour', () => {
  assert.equal(R.embargoOverrideProblem(show), null);
  assert.equal(R.pressNightDate(show), '2026-12-09');
  assert.deepEqual(R.embargoInfo(show), { at: '2026-12-10T03:00:00.000Z', source: 'override', assumed: true, problem: null });
  assert.equal(R.embargoOverrideReachWarning(show), null);
  assert.equal(R.classifyEmbargo(show, R.defaultEmbargoAt(show)), 'override-date');
  for (const explicit of [null, R.defaultEmbargoAt(show)]) {
    assert.deepEqual(R.probeEmbargo(show, '2026-12-09', explicit), { at: '2026-12-10T03:00:00.000Z', source: 'override-date' });
  }
  assert.equal(R.probeEmbargo(show, show.openingDate).at, null);
  assert.equal(R.probeDue(show, Date.parse('2026-12-04T02:00Z')), null);
  assert.equal(R.probeDue(show, Date.parse('2026-12-10T02:00Z')).night, '2026-12-09');
});

test('later-night provenance survives the lane writer, publisher and rebuild guards', () => {
  const trust = require('./opening-night-lane/trust-model');
  const s = { ...show, id: 'later-night-fixture-2026', title: 'Later Night Fixture' };
  const row = { ...trust.buildLaneReview({ showId: s.id, night: '2026-12-09', source: 'aggregator', seenAt: '2026-12-10T03:05:00Z',
    outletId: 'nytimes', outlet: 'The New York Times', criticName: 'Ada Critic', url: 'https://example.com/later-night-fixture-review',
    publishDate: '2026-12-09', fullText: 'Later Night Fixture is a play. '.repeat(300), aggregator: {} }), assignedScore: 72 };
  assert.equal(trust.isLaneReview(row, s), true);
  assert.equal(trust.isLaneReview(row, { ...s, reviewEmbargoAt: '2026-12-08' }), false);
  assert.equal(trust.isLaneReview({ ...row, laneRevoked: true }, s), false);
  assert.equal(trust.laneBypasses(row, 'wrongProduction', s), true);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'later-night-writer-'));
  try {
    const writer = require('./opening-night-lane/persist').createLaneReviewWriter({ reviewTextsDir: root, show: s, night: '2026-12-09' });
    assert.equal(writer(row).row.openingNightLane.night, '2026-12-09');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  const merged = require('./opening-night-lane/publish').mergeShowRows({ reviews: [] }, s.id, [row], { openingDate: s.openingDate, show: s });
  assert.equal(merged.added, 1);
  const floor = require('./opening-night-lane/lane-row-floor').laneRowsToKeep([row], [], { shows: [s], now: '2026-12-10T04:00Z', textFiles: () => [], canonicalUrl: x => x });
  assert.equal(floor.length, 1);
  assert.deepEqual(require('./opening-night-lane/lease-guard').tonightShows([s], '2026-12-10T02:00Z'), [s]);
  assert.deepEqual(require('./opening-night-lane/lease-guard').tonightShows([s], '2026-12-04T02:00Z'), []);
});

test('later ISO embargo uses market-local night, including DST and after midnight', () => {
  for (const [category, openingDate, at, night] of [
    ['broadway', '2026-10-29', '2026-11-09T06:00:00Z', '2026-11-08'],
    ['west-end', '2026-10-20', '2026-10-29T00:30:00Z', '2026-10-28'],
    ['off-broadway', '2026-12-03', '2026-12-09T15:00:00Z', '2026-12-09'],
    ['off-west-end', '2026-06-01', '2026-06-30T20:00:00Z', '2026-06-30'],
  ]) {
    const s = { ...show, category, openingDate, reviewEmbargoAt: at };
    assert.equal(R.embargoOverrideProblem(s), null);
    assert.equal(R.pressNightDate(s), night);
    assert.equal(R.embargoInfo(s).assumed, false);
    assert.equal(L.embargoForNight(s, night), new Date(at).toISOString());
    assert.equal(L.embargoInfoForNight(s, night).assumed, false);
    const kicks = C.planKicks([s], Date.parse(at) - 7200000);
    assert.ok(kicks.some(k => k.kind === 'kick' && k.night === night));
    assert.ok(kicks.every(k => k.night === night));
  }
});

test('invalid and earlier overrides still fall back, and normal shows keep their date', () => {
  for (const reviewEmbargoAt of ['2026-12-02', '2026-02-30', '2026-12-09T22:00', 'junk']) {
    const s = { ...show, reviewEmbargoAt };
    assert.ok(R.embargoOverrideProblem(s));
    assert.equal(R.pressNightDate(s), show.openingDate);
  }
  assert.equal(R.pressNightDate({ ...show, reviewEmbargoAt: undefined }), show.openingDate);
});

// RULE21: a mistyped later date must not postpone scheduling or suppress a failed opening-night record.
test('later embargo cannot move a press night past closing or more than 30 calendar days', () => {
  for (const category of ['broadway', 'off-broadway', 'west-end', 'off-west-end']) {
    for (const reviewEmbargoAt of ['2027-12-09', '2027-01-03', '2027-12-09T22:00:00Z']) {
      const s = { ...show, category, reviewEmbargoAt };
      assert.match(R.embargoOverrideProblem(s), /30 days/);
      assert.equal(R.pressNightDate(s), show.openingDate);
      assert.equal(R.embargoInfo(s).source, 'market-default');
      const rec = R.emptyRecord({ showId: s.id, night: s.openingDate, market: category, embargoAt: R.marketEmbargoAt(s) });
      assert.notEqual(R.evaluateCheck(rec, { show: s }).verdict, 'EMBARGO-LATER');
    }
    const lastDay = { ...show, category, reviewEmbargoAt: '2027-01-02' };
    assert.equal(R.embargoOverrideProblem(lastDay), null, 'day 30 is inclusive');
    assert.equal(R.pressNightDate(lastDay), '2027-01-02');
    const closed = { ...show, category, closingDate: '2026-12-08' };
    assert.match(R.embargoOverrideProblem(closed), /closingDate/);
    assert.equal(R.pressNightDate(closed), show.openingDate);
    assert.equal(R.embargoOverrideProblem({ ...closed, closingDate: '2026-12-09' }), null);
  }
});

test('upper bounds use the market-local night, including after midnight and DST', () => {
  for (const [category, openingDate, closingDate, lastInstant, nextNight] of [
    ['off-broadway', '2026-12-03', '2027-01-02', '2027-01-03T03:59:59-05:00', '2027-01-03T04:00:00-05:00'],
    ['broadway', '2026-10-10', '2026-11-09', '2026-11-10T03:59:59-05:00', '2026-11-10T04:00:00-05:00'],
    ['west-end', '2026-10-01', '2026-10-31', '2026-11-01T03:59:59Z', '2026-11-01T04:00:00Z'],
    ['off-west-end', '2026-03-01', '2026-03-31', '2026-04-01T03:59:59+01:00', '2026-04-01T04:00:00+01:00'],
  ]) {
    const s = { ...show, category, openingDate, closingDate, reviewEmbargoAt: lastInstant };
    assert.equal(R.embargoOverrideProblem(s), null);
    assert.equal(R.pressNightDate(s), closingDate);
    assert.ok(R.embargoOverrideProblem({ ...s, reviewEmbargoAt: nextNight }));
    assert.equal(R.pressNightDate({ ...s, reviewEmbargoAt: nextNight }), openingDate);
    assert.match(R.embargoOverrideProblem({ ...s, closingDate: openingDate }), /closingDate/);
  }
});

test('lane starter and coverage model use the later night', () => {
  const args = { show, onlyMarkets: { ok: true, value: 'off-broadway' }, standdown: { ok: true, value: '' }, armed: true, seenTitles: [], dropProfiles: null };
  assert.equal(F.planNightStart({ ...args, now: '2026-12-04T02:00Z' }).start, false);
  const later = F.planNightStart({ ...args, now: '2026-12-10T02:00Z' });
  assert.equal(later.start, true);
  assert.equal(later.night, '2026-12-09');
  const coverage = require('./press-night-coverage').collectorsFor(show);
  assert.equal(coverage.times.embargoMs, Date.parse('2026-12-10T03:00Z'));
});

test('opening-party record is embargo-later, never PASS; real night remains accountable', () => {
  const rec = R.emptyRecord({ showId: show.id, night: show.openingDate, market: show.category, embargoAt: R.marketEmbargoAt(show) });
  const result = R.evaluateCheck(rec, { show });
  assert.equal(result.verdict, 'EMBARGO-LATER');
  assert.equal(result.gates[0].name, 'embargo-later');
  assert.match(A.formatSummary([{ showId: show.id, night: show.openingDate, ...result }]), /^Press-night record: EMBARGO-LATER/);
  assert.equal(R.evaluateCheck({ ...rec, night: '2026-12-09' }, { show }).verdict, 'UNKNOWN');
  assert.equal(R.evaluateCheck(rec, { show: { ...show, reviewEmbargoAt: 'bad' } }).verdict, 'UNKNOWN');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'later-embargo-'));
  try {
    fs.writeFileSync(path.join(dir, `${show.id}-${show.openingDate}.json`), JSON.stringify(rec));
    assert.equal(A.pressNightResults({ nights: [show.openingDate], dir, shows: [show] })[0].verdict, 'EMBARGO-LATER');
    const missing = A.pressNightResults({ nights: ['2026-12-09'], dir, shows: [show] });
    assert.equal(missing[0].verdict, 'UNKNOWN');
    const note = A.annotateAuditText('Opening-night audit 2026-12-04', 'No fixes needed', { dir, shows: [show] });
    assert.doesNotMatch(note.text, /FAIL\/UNKNOWN/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('digest and scoreboard do not count opening-party records as failed press nights', () => {
  const D = require('./press-night-digest');
  const rec = R.emptyRecord({ showId: show.id, night: show.openingDate, market: show.category, embargoAt: R.marketEmbargoAt(show) });
  rec.probe.endedAt = '2026-12-04T09:00:00Z';
  const records = [{ showId: show.id, rec }];
  const section = D.buildSection({ night: show.openingDate, records, shows: [show], nowMs: Date.parse('2026-12-04T15:00Z'), readNumbers: () => null });
  assert.equal(section.entries[0].verdict, 'EMBARGO-LATER');
  assert.deepEqual(section.entries[0].misses, []);
  assert.deepEqual(D.sectionCounts(section), { total: 1, passed: 0, failed: 0, notGraded: 1 });
  const emails = D.gradeEmails({ show: { ...show, category: 'broadway' }, nowMs: Date.parse('2026-12-10T12:00Z'), readNumbers: () => ({ score: 80, reviewCount: 10 }) });
  assert.ok(emails.every(e => e.status !== 'miss'), 'draft deadline follows the later press night');
  assert.deepEqual(D.scoreboard(records, Date.parse('2026-12-04T15:00Z'), [show]), { graded: 0, passed: 0, passedOnOwn: 0 });
});

test('pending fixes accept valid embargo evidence and reject invalid dates before writing', () => {
  const data = { shows: [{ ...show, reviewEmbargoAt: undefined }] };
  const action = { type: 'data-edit', file: 'shows.json', showId: show.id, field: 'reviewEmbargoAt', oldValue: null, newValue: '2026-12-09' };
  assert.equal(D.applyDataEdit(data, action).ok, true);
  assert.equal(data.shows[0].reviewEmbargoAt, '2026-12-09');
  assert.equal(D.applyDataEdit(data, { ...action, oldValue: '2026-12-09', newValue: '2026-02-30' }).ok, false);
  assert.equal(D.applyDataEdit(data, { ...action, oldValue: '2026-12-09', newValue: '2027-12-09' }).ok, false);
  assert.equal(data.shows[0].reviewEmbargoAt, '2026-12-09', 'rejected edit must not change the stored value');
});
