// BRO-7894: the daily "cv-wrongproduction lifetime sweep" row kept re-firing on reviews the
// pipeline was still settling. Pins the three causes found by replaying every past case:
// (1) a fresh row queued for the 6-hourly live vote is 'awaiting-live-vote' for 36h, then a
//     violation again; (2) a freshly re-verified review of an OLDER show is in the vote's scope;
// (3) a show-id or byline rename of a known violation is not "new".
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const check = require('../../scripts/lib/opening-night-checks/cv-wrongproduction-unhandled.check.js');
const S = require('../../scripts/lib/live-wrong-production-settlement.js');
const { computeCvIsStale } = require('../../scripts/lib/review-guards.js');
const { newViolationKeysSince, waitingContext, MAX_SNAPSHOT_AGE_HOURS } = require('../../scripts/lib/cv-lifetime-snapshot-mode.js');

const H = 3600000;
const NOW = Date.parse('2026-12-21T09:10:00Z');
const show = { id: 'jack-test-off-west-end-2026', title: 'Jack and The Beanstalk', openingDate: '2026-12-03', status: 'open', category: 'off-west-end', venue: 'Hackney Empire' };
const oldShow = { ...show, id: 'angry-test-off-broadway-2025', openingDate: '2025-06-11', status: 'closed', category: 'off-broadway', venue: 'Lucille Lortel Theatre' };
const URL = 'https://southlondon.co.uk/lifestyle/review-jack-the-beanstalk-greenwich-theatre/';
const rec = (over = {}) => ({
  showId: show.id, outletId: 'south-london', outlet: 'South London', criticName: 'Michael Holland',
  url: URL, publishDate: '2026-12-05', contentTier: 'complete', isFullReview: true,
  fullText: 'Jack and the Beanstalk at Greenwich Theatre is a riot of a panto with a fine dame and great songs. '.repeat(40),
  llmScore: { score: 82, confidence: 'high' }, assignedScore: 82,
  firstSeenAt: new Date(NOW - 3 * H).toISOString(),
  contentVerification: { isValid: true, wrongProduction: true, confidence: 'low', reviewedVenue: 'Greenwich Theatre', issues: ['Reviewed venue is Greenwich Theatre, not Hackney Empire'], verifiedAt: new Date(NOW - 3 * H).toISOString() },
  ...over,
});

test('a fresh row queued for the live vote is awaiting-live-vote, not a violation', () => {
  assert.equal(check.awaitingLiveVote(rec(), show, NOW), true);
});

test('the bare 3-flag verdict (no confidence, no verifiedAt) from the 2026-12-21 case is covered by firstSeenAt', () => {
  const d = rec({ contentVerification: { wrongProduction: true, wrongArticle: false, isFilmTv: false } });
  assert.equal(check.awaitingLiveVote(d, show, NOW), true);
});

test('past the grace window it is a violation again, so a stalled vote still alarms', () => {
  const t = new Date(NOW - (check.AWAITING_VOTE_GRACE_HOURS + 1) * H).toISOString();
  const d = rec({ firstSeenAt: t, contentVerification: { ...rec().contentVerification, verifiedAt: t } });
  assert.equal(check.awaitingLiveVote(d, show, NOW), false);
});

test('a row the vote keeps failing on, or already ruled on, is not awaiting', () => {
  const failing = rec();
  failing[S.STAMP] = { failures: S.MAX_FAILURES, boundTo: S.binding(failing) };
  assert.equal(check.awaitingLiveVote(failing, show, NOW), false);
  assert.equal(check.awaitingLiveVote(rec({ wrongProductionManualClear: true }), show, NOW), false);
});

test('with a day window, an older show is in scope only while its verdict is fresh (re-verification)', () => {
  const fresh = rec({ showId: oldShow.id, firstSeenAt: '2026-10-25T09:27:52Z' });
  assert.equal(S.rowInScope(oldShow, fresh, { now: NOW }), true);
  assert.equal(check.awaitingLiveVote(fresh, oldShow, NOW), true);
  const stale = rec({ showId: oldShow.id, firstSeenAt: '2026-07-30T00:00:00Z', contentVerification: { ...rec().contentVerification, verifiedAt: '2026-07-30T00:00:00Z' } });
  assert.equal(S.rowInScope(oldShow, stale, { recentDays: 90, now: NOW }), false);
  assert.equal(check.awaitingLiveVote(stale, oldShow, NOW), false);
});

test('the settler queues a freshly re-verified review of an older show (and still skips a stale one)', () => {
  const { collectRows } = require('../../scripts/settle-live-wrong-production.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-'));
  const rt = path.join(tmp, 'review-texts');
  fs.mkdirSync(path.join(rt, oldShow.id), { recursive: true });
  fs.writeFileSync(path.join(rt, oldShow.id, 'south-london--michael-holland.json'), JSON.stringify(rec({ showId: oldShow.id })));
  fs.writeFileSync(path.join(rt, oldShow.id, 'guardian--stale.json'), JSON.stringify(rec({ showId: oldShow.id, outletId: 'guardian', url: 'https://example.com/g', contentVerification: { ...rec().contentVerification, verifiedAt: '2026-07-30T00:00:00Z' } })));
  const showsPath = path.join(tmp, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [oldShow] }));
  const { rows } = collectRows({ reviewDir: rt, showsPath, recentDays: 90, now: NOW });
  assert.deepEqual(rows.map((r) => r.file), [`${oldShow.id}/south-london--michael-holland.json`]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a show-id or byline rename of a known violation is not new; a new url, or the same url misfiled on another show, is', () => {
  const prev = { violationKeys: ['derren-west-end-2026::tw--greg.json', 'kings-2026::pi--unknown.json'], hits: [
    { showId: 'derren-west-end-2026', violations: [{ filename: 'tw--greg.json', url: 'https://a.example/derren' }] },
    { showId: 'kings-2026', violations: [{ filename: 'pi--unknown.json', url: 'https://c.example/kings' }] },
  ] };
  const hits = [
    { showId: 'derren-off-west-end-2026', violations: [{ filename: 'tw--greg.json', url: 'https://a.example/derren' }] }, // show-id rename
    { showId: 'kings-2026', violations: [{ filename: 'pi--neil-dowden.json', url: 'https://c.example/kings' }] }, // byline rename
    { showId: 'new-2026', violations: [{ filename: 'x--y.json', url: 'https://b.example/new' }] }, // new
    { showId: 'other-2026', violations: [{ filename: 'g--h.json', url: 'https://a.example/derren' }] }, // misfiled on a 2nd show
  ];
  assert.deepEqual(newViolationKeysSince(hits, prev), ['new-2026::x--y.json', 'other-2026::g--h.json']);
  assert.equal(newViolationKeysSince(hits, null).length, 4, 'first run: everything is new');
});

test('a fresh verdict the rebuild will act on is awaiting-rebuild; stale after the window', () => {
  const { cvWrongProductionPromotion } = require('../../scripts/lib/cv-wrongproduction-promotion.js');
  const d = rec({ contentVerification: { ...rec().contentVerification, confidence: 'high', issues: ['Reviews the Greenwich Theatre panto, a different production'] } });
  assert.equal(cvWrongProductionPromotion(d, show, { cvLowButStrong: false, laneHolds: false }).promote, true, 'fixture: rebuild promotes');
  assert.equal(check.awaitingSettlement(d, show, NOW), 'awaiting-rebuild');
  assert.equal(check.awaitingSettlement(d, show, NOW + (check.AWAITING_VOTE_GRACE_HOURS + 4) * H), null);
});

test('the window is the verdict\'s age: a re-touched textFetchedAt does not reopen it, a refetch does not reset it', () => {
  const old = new Date(NOW - 72 * H).toISOString();
  const touched = rec({ firstSeenAt: old, textFetchedAt: new Date(NOW - 80 * H).toISOString(), contentVerification: { ...rec().contentVerification, verifiedAt: old } });
  touched.textFetchedAt = new Date(NOW - 75 * H).toISOString();
  assert.equal(check.awaitingSettlement(touched, show, NOW), null, 'verdict 72h old stays a violation');
});

test('BRO-9988: text refetched after the check still waits for the vote, on the check\'s own clock, and never for the rebuild', () => {
  const refetched = (over = {}) => rec({ textFetchedAt: new Date(NOW - 1 * H).toISOString(), ...over });
  assert.equal(computeCvIsStale(refetched()), true, 'fixture: the check is older than the text');
  assert.equal(check.awaitingSettlement(refetched(), show, NOW), 'awaiting-live-vote');
  const at = new Date(NOW - (check.AWAITING_VOTE_GRACE_HOURS + 1) * H).toISOString();
  assert.equal(check.awaitingSettlement(refetched({ firstSeenAt: at, contentVerification: { ...rec().contentVerification, verifiedAt: at } }), show, NOW), null, 'a refetch does not reopen the window');
  // The rebuild ignores a stale verdict, so a high-confidence one is not on its way out.
  const high = { ...rec().contentVerification, confidence: 'high', issues: ['Reviews the Greenwich Theatre panto, a different production'] };
  assert.notEqual(check.awaitingSettlement(refetched({ contentVerification: high }), show, NOW), 'awaiting-rebuild');
  // Not in the vote's queue (it keeps failing): alarms.
  const failing = refetched();
  failing[S.STAMP] = { failures: S.MAX_FAILURES, boundTo: S.binding(failing), at: new Date(NOW - H).toISOString() };
  assert.equal(check.awaitingSettlement(failing, show, NOW), null);
});

test('BRO-9988: a review the vote just took down waits for the rebuild; still live after the window, it alarms', () => {
  const flagged = (hoursAgo, over = {}) => {
    const d = rec({ firstSeenAt: '2026-10-01T00:00:00Z', ...over });
    const at = NOW - hoursAgo * H;
    return S.applyPlan(d, S.planRow(d, { tally: { outcome: 'decided', verdict: 'other_production', counts: { other_production: 3 }, answered: 3 }, now: at }), at);
  };
  const read = (d) => check.handledReason(d, show, '/x/south-london--michael-holland.json', { exactShipped: true, now: NOW });
  assert.equal(flagged(1).wrongProduction, true);
  assert.equal(read(flagged(1)), 'awaiting-rebuild');
  assert.equal(read(flagged(check.AWAITING_VOTE_GRACE_HOURS + 1)), null, 'the flag did not work');
  const byHand = rec({ wrongProduction: true });
  assert.equal(read(byHand), null, 'a flag with no date is not waiting for anything known');
});

// Dec 31 2026: the collector took a 2015 review off The Tempest (2023) at 13:04; the 13:10 sweep read the older site data.
test('BRO-10359: a review any check took down hours ago waits for the rebuild too, and alarms after the window', () => {
  const read = (over) => check.handledReason(rec({ firstSeenAt: '2026-10-01T00:00:00Z', wrongProduction: true,
    contentVerification: { isValid: false, wrongProduction: true, confidence: 'high', verifiedAt: '2026-10-01T00:00:00Z' }, ...over }),
  show, '/x/south-london--michael-holland.json', { exactShipped: true, now: NOW });
  const at = (h) => new Date(NOW - h * H).toISOString();
  const late = check.AWAITING_VOTE_GRACE_HOURS + 1;
  assert.equal(read({ wrongProductionDetectedAt: at(0.1), wrongProductionDetectedBy: 'ingest-anticipatory-gate' }), 'awaiting-rebuild');
  assert.equal(read({ approvedFixes: [{ field: 'wrongProduction', newValue: true, at: at(2) }] }), 'awaiting-rebuild');
  assert.equal(read({ wrongProductionFlaggedAt: at(2) }), 'awaiting-rebuild');
  assert.equal(read({ wrongProductionDetectedAt: at(late), approvedFixes: [{ field: 'isNonReview', newValue: true, at: at(1) }] }), null,
    'a fix on a flag that was lifted again does not excuse the old one');
  assert.equal(read({ wrongProductionDetectedAt: at(late) }), null, 'still on the site after the window: the flag did not work');
  assert.equal(read({ wrongProduction: false, wrongProductionDetectedAt: at(1) }), null, 'a lifted flag waits for nothing');
  assert.notEqual(read({ wrongProductionDetectedAt: at(1), wrongProductionManualClear: true }), 'awaiting-rebuild', 'the rebuild ships it, so nothing is pending');
});

test('BRO-9988: a vote that failed three times is asked again a day later, and alarms in between', () => {
  const d = rec();
  const at = (h) => ({ failures: S.MAX_FAILURES, boundTo: S.binding(d), at: new Date(NOW - h * H).toISOString() });
  const why = () => S.whyNotRow(d, { live: true, promotion: { promote: false, reason: 'cv-advisory' }, now: NOW });
  d[S.STAMP] = at(6);
  assert.equal(why(), 'settler-failing');
  d[S.STAMP] = at(24);
  assert.equal(why(), null);
});

test('BRO-9988: Claude has room to reason before its verdict', () => {
  assert.ok(require('../../scripts/lib/model-vote.js').CLAUDE_MAX_TOKENS >= 1000);
});

test('a fresh low-confidence verdict the rebuild will NOT act on goes to the vote, not awaiting-rebuild', () => {
  const { cvWrongProductionPromotion } = require('../../scripts/lib/cv-wrongproduction-promotion.js');
  // No confident ensemble score: the helper answers promote:true, the rebuild ignores a low verdict.
  const d = rec({ llmScore: { score: 70, confidence: 'low' }, contentVerification: { ...rec().contentVerification, confidence: 'low', reviewedVenue: undefined, issues: ['minor doubt'] } });
  assert.equal(cvWrongProductionPromotion(d, show, { cvLowButStrong: false, laneHolds: false }).promote, true, 'fixture: helper says promote');
  assert.deepEqual(S.rebuildEffectivePromotion(d, { promote: true, reason: null }, false), { promote: false, reason: 'cv-advisory' });
  assert.equal(check.awaitingSettlement(d, show, NOW), 'awaiting-live-vote');
  const { collectRows } = require('../../scripts/settle-live-wrong-production.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-'));
  fs.mkdirSync(path.join(tmp, 'rt', show.id), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'rt', show.id, 'south-london--michael-holland.json'), JSON.stringify(d));
  fs.writeFileSync(path.join(tmp, 'shows.json'), JSON.stringify({ shows: [show] }));
  assert.equal(collectRows({ reviewDir: path.join(tmp, 'rt'), showsPath: path.join(tmp, 'shows.json'), now: NOW }).rows.length, 1, 'the settler queues it');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('a row the vote already stamped stays in scope after its verdict ages (rechecks, --stuck)', () => {
  const t = '2026-07-30T00:00:00Z';
  const d = rec({ showId: oldShow.id, firstSeenAt: t, contentVerification: { ...rec().contentVerification, verifiedAt: t } });
  assert.equal(S.rowInScope(oldShow, d, { recentDays: 90, now: NOW }), false);
  d[S.STAMP] = { failures: 1, boundTo: S.binding(d) };
  assert.equal(S.rowInScope(oldShow, d, { now: NOW }), true);
});

test('an older show\'s never-checked kept copy borrows a FRESH duplicate verdict and is queued', () => {
  const { collectRows } = require('../../scripts/settle-live-wrong-production.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-'));
  const rt = path.join(tmp, 'review-texts');
  fs.mkdirSync(path.join(rt, oldShow.id), { recursive: true });
  const kept = rec({ showId: oldShow.id });
  delete kept.contentVerification;
  fs.writeFileSync(path.join(rt, oldShow.id, 'south-london--michael-holland.json'), JSON.stringify(kept));
  fs.writeFileSync(path.join(rt, oldShow.id, 'south-london--unknown.json'), JSON.stringify(rec({ showId: oldShow.id, criticName: 'Unknown', duplicateOf: 'south-london--michael-holland.json' })));
  const showsPath = path.join(tmp, 'shows.json');
  fs.writeFileSync(showsPath, JSON.stringify({ shows: [oldShow] }));
  const { rows } = collectRows({ reviewDir: rt, showsPath, now: NOW });
  assert.deepEqual(rows.map((r) => [r.file, r.verdictFrom]), [[`${oldShow.id}/south-london--michael-holland.json`, 'south-london--unknown.json']]);
  fs.rmSync(tmp, { recursive: true, force: true });
});

// Replay of all 333 listings from 2026-10-10 to 2026-12-31: 85 would still have alarmed on 32 days, because every grace
// was timed from a stamp on the file and these ways into the queue stamp nothing.
const OLD = new Date(NOW - 45 * H).toISOString();
const oldRow = (over = {}) => rec({ firstSeenAt: OLD, contentVerification: { ...rec().contentVerification, verifiedAt: OLD }, ...over });
const sweep = (data, pendingSince, now = NOW, { isOpen, kept } = {}) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-'));
  try {
    fs.mkdirSync(path.join(tmp, show.id));
    fs.writeFileSync(path.join(tmp, show.id, 'south-london--michael-holland.json'), JSON.stringify(data));
    if (kept) fs.writeFileSync(path.join(tmp, show.id, data.duplicateOf), JSON.stringify(kept));
    const next = {};
    const r = check.run(show, {
      reviewTextsRoot: tmp, setAsideHandled: true, now, pendingSince, isOpen, onPending: (k, v) => { next[k] = v; },
      reviewsDoc: { [show.id]: [{ url: data.url, outletId: data.outletId, criticName: data.criticName }] },
    });
    return { alarm: r.severity === 'error', handled: Object.keys((r.details && r.details.handledCounts) || {})[0], next };
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
};
const KEY = `${show.id}::south-london--michael-holland.json`;
const waits = (data, settler) => {
  const first = sweep(data, {});
  assert.deepEqual([first.alarm, first.handled], [false, settler]);
  const at = new Date(NOW).toISOString();
  assert.deepEqual(first.next[KEY], { settler, since: at, first: at }, 'its clock starts');
  const later = sweep(data, first.next, NOW + 20 * H);
  assert.deepEqual([later.alarm, later.next], [false, first.next], 'the clock is not reset by a later sweep');
  const past = sweep(data, first.next, NOW + (check.AWAITING_VOTE_GRACE_HOURS + 1) * H);
  assert.equal(past.alarm, true, 'a stalled step still alarms');
  assert.deepEqual(past.next, first.next, 'and keeps alarming on the next sweep');
  assert.equal(sweep(data, undefined).alarm, true, 'no last snapshot: loud, not quiet');
  assert.equal(sweep(data, {}, NOW, { isOpen: (k) => k === KEY }).alarm, true, 'nor quiet on the run after it');
};

test('BRO-7894: a text clean-up voided the vote (Mans Best Friend, Dec 31): the row waits for the next vote', () => {
  const d = oldRow();
  d[S.STAMP] = { verdict: 'review', votes: { review: 3 }, boundTo: 'the text before the clean-up', at: OLD };
  waits(d, 'awaiting-live-vote');
});

test('BRO-7894: a file already flagged, with no stamp of when, waits for the rebuild that drops its row', () => {
  waits(oldRow({ wrongProduction: true, wrongProductionReason: 'x' }), 'awaiting-rebuild');
});

test('BRO-7894: the verdict-age grace and the first-seen grace do not add up', () => {
  const first = sweep(rec(), {});
  assert.equal(first.handled, 'awaiting-live-vote');
  assert.equal(first.next[KEY].since, new Date(NOW).toISOString());
  assert.equal(sweep(rec(), first.next, NOW + 40 * H).alarm, true);
});

test('BRO-7894: a row no step will settle alarms at once', () => {
  assert.equal(sweep(oldRow({ fullText: '' }), {}).alarm, true, 'the vote cannot read a missing text');
  const failing = oldRow();
  failing[S.STAMP] = { failures: S.MAX_FAILURES, boundTo: S.binding(failing), at: new Date(NOW - H).toISOString() };
  assert.equal(sweep(failing, {}).alarm, true, 'the vote keeps failing');
  failing[S.STAMP].at = new Date(NOW - 22 * H).toISOString();
  assert.equal(sweep(failing, {}).alarm, true, 'also while its daily retry is due');
  const fresh = rec({ [S.STAMP]: failing[S.STAMP] });
  assert.equal(sweep(fresh, {}).alarm, true, 'and while its verdict is fresh');
});

test('BRO-7894: a confident verdict on a replaced text goes to the vote; the rebuild skips it (Sherlock Holmes, Nov 5)', () => {
  const cv = { ...rec().contentVerification, verifiedAt: OLD, confidence: 'high', issues: ['Reviews the Greenwich Theatre panto, a different production'] };
  const d = oldRow({ textFetchedAt: new Date(NOW - 5 * H).toISOString(), contentVerification: cv });
  const promote = { promote: true, reason: null };
  assert.deepEqual(S.rebuildEffectivePromotion(d, promote), { promote: false, reason: 'cv-advisory' });
  waits(d, 'awaiting-live-vote');
  assert.equal(S.rebuildEffectivePromotion(oldRow({ contentVerification: cv }), promote), promote, 'a current verdict is still the rebuild\'s');
  const other = { ...cv, wrongArticle: true, issues: ['This is a review of a completely different show'] };
  assert.equal(S.rebuildEffectivePromotion({ ...d, contentVerification: other }, promote), promote, 'the rebuild trusts this one stale');
});

test('BRO-7894: a vote that takes a review down hands over to the rebuild, and two windows is the most any row gets', () => {
  const clock = { [KEY]: { settler: 'awaiting-live-vote', since: new Date(NOW - 35 * H).toISOString(), first: new Date(NOW - 35 * H).toISOString() } };
  const down = oldRow({ wrongProduction: true, wrongProductionReason: 'x' });
  const r = sweep(down, clock, NOW + 2 * H);
  assert.deepEqual([r.alarm, r.next[KEY].since], [false, new Date(NOW + 2 * H).toISOString()]);
  assert.equal(sweep(down, r.next, NOW + 36 * H).alarm, false);
  assert.equal(sweep(down, r.next, NOW + 38 * H).alarm, true);
});

test('BRO-7894: a duplicate copy waits only while the vote step still has to check the kept copy', () => {
  const dup = oldRow({ duplicateOf: 'south-london--mike-holland.json' });
  const kept = rec({ contentVerification: undefined, criticName: 'Mike Holland' });
  const other = { ...kept, url: 'https://southlondon.co.uk/another-address' };
  const ask = (k, d = dup) => { const r = sweep(d, {}, NOW, { kept: k }); return r.alarm ? 'alarm' : r.handled; };
  assert.equal(ask(kept), 'awaiting-live-vote', 'same url: the vote borrows this doubt');
  assert.equal(ask(other), 'awaiting-live-vote', 'another url: the kept copy gets its first check');
  // Nothing is coming: alarm at once, whichever of the two would have taken it, and also while the doubt is fresh.
  for (const k of [kept, other]) {
    assert.equal(ask({ ...k, fullText: '' }), 'alarm', 'no text to check');
    assert.equal(ask({ ...k, wrongShow: true, wrongShowReason: 'x' }), 'alarm', 'the rebuild leaves the kept copy out');
    assert.equal(ask({ ...k, fullText: '' }, { ...dup, contentVerification: rec().contentVerification }), 'alarm', 'fresh doubt');
  }
  const failing = { ...kept };
  failing[S.STAMP] = { failures: S.MAX_FAILURES, boundTo: S.binding(kept), at: new Date(NOW - 24 * H).toISOString() };
  assert.equal(ask(failing), 'alarm', 'the vote keeps failing on the kept copy');
});

test('BRO-7894: a row already reported stays listed until settled, also after a rename or a re-check', () => {
  const prev = { updatedAt: new Date(NOW - 24 * H).toISOString(), violationKeys: [`${show.id}::south-london--unknown.json`],
    hits: [{ showId: show.id, violations: [{ filename: 'south-london--unknown.json', url: URL }] }] };
  const { pendingSince, isOpen } = waitingContext(prev, NOW);
  assert.equal(sweep(oldRow(), pendingSince, NOW, { isOpen }).alarm, true, 'renamed since: no new grace');
  assert.equal(sweep(rec(), pendingSince, NOW, { isOpen }).alarm, true, 're-checked 3 hours ago: still listed');
  assert.equal(sweep(rec({ wrongProductionManualClear: true }), pendingSince, NOW, { isOpen }).alarm, false, 'settled: gone');
  assert.equal(sweep(oldRow({ url: 'https://example.com/other-review' }), pendingSince, NOW, { isOpen }).alarm, false, 'another review waits');
});

test('BRO-7894: clocks that are never saved cannot hide a stuck row for good', () => {
  const prev = { updatedAt: new Date(NOW).toISOString(), violationKeys: [], hits: [], pendingSince: {} };
  const at = (h) => sweep(oldRow(), waitingContext(prev, NOW + h * H).pendingSince, NOW + h * H).alarm;
  assert.equal(at(24), false);
  assert.equal(at(MAX_SNAPSHOT_AGE_HOURS + 1), true, 'the committed snapshot has stopped moving');
  for (const bad of [null, {}, { ...prev, updatedAt: 'soon' }]) assert.equal(waitingContext(bad, NOW).pendingSince, undefined);
});

test('BRO-7894: the audit script loads the last snapshot, saves the clocks, and stays loud on a reported row', () => {
  const { spawnSync } = require('node:child_process');
  const { fileURLToPath } = require('node:url');
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/audit-cv-wrongproduction-lifetime.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro7894-cli-'));
  try {
    const p = (f) => path.join(tmp, f);
    const ago = (h) => new Date(Date.now() - h * H).toISOString();
    const d = rec({ firstSeenAt: ago(60), contentVerification: { ...rec().contentVerification, verifiedAt: ago(60) } });
    fs.mkdirSync(path.join(p('rt'), show.id), { recursive: true });
    fs.writeFileSync(path.join(p('rt'), show.id, 'south-london--michael-holland.json'), JSON.stringify(d));
    fs.writeFileSync(p('shows.json'), JSON.stringify({ shows: [show] }));
    fs.writeFileSync(p('reviews.json'), JSON.stringify({ reviews: [{ showId: show.id, url: d.url, outletId: d.outletId, criticName: d.criticName }] }));
    const run = (prev) => {
      if (prev) fs.writeFileSync(p('snap.json'), JSON.stringify(prev)); else fs.rmSync(p('snap.json'), { force: true });
      const r = spawnSync(process.execPath, [script, '--json', `--review-texts-dir=${p('rt')}`, `--shows-path=${p('shows.json')}`, `--reviews-path=${p('reviews.json')}`, `--snapshot-path=${p('snap.json')}`],
        { encoding: 'utf8', env: { ...process.env, SHOWS_JSON_PATH: p('shows.json') } });
      return { status: r.status, snap: JSON.parse(fs.readFileSync(p('snap.json'), 'utf8')), err: r.stderr };
    };
    const base = { updatedAt: ago(24), violationKeys: [], hits: [] };
    const first = run(base);
    assert.equal(first.status, 0, first.err);
    assert.equal(first.snap.pendingSince[KEY].settler, 'awaiting-live-vote');
    const clock = { settler: 'awaiting-live-vote', since: ago(30), first: ago(30) };
    const second = run({ ...base, pendingSince: { [KEY]: clock } });
    assert.deepEqual([second.status, second.snap.pendingSince[KEY]], [0, clock], 'the saved clock is kept');
    const over = run({ ...base, pendingSince: { [KEY]: { ...clock, since: ago(37), first: ago(37) } } });
    assert.deepEqual([over.status, over.snap.newSinceLastRun], [1, 1]);
    const lost = run(null);
    assert.deepEqual([lost.status, lost.snap.newSinceLastRun], [1, 1], 'no last snapshot');
    const after = run(lost.snap);
    assert.deepEqual([after.status, after.snap.newSinceLastRun], [1, 0], 'still listed, not new');
    assert.equal(run({ ...base, updatedAt: ago(60), pendingSince: {} }).status, 1, 'an old snapshot gives no grace');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('BRO-7894: a file re-stamped every day cannot outwait its clock', () => {
  const stamped = (h) => rec({ contentVerification: { ...rec().contentVerification, verifiedAt: new Date(NOW + h * H).toISOString() } });
  let clocks = {};
  const alarms = [];
  for (let h = 0; h <= 96; h += 12) {
    const r = sweep(stamped(h), clocks, NOW + h * H);
    clocks = r.next;
    if (r.alarm) alarms.push(h);
  }
  assert.deepEqual(alarms, [48, 60, 72, 84, 96], 'every sweep after 36 hours, though the verdict is always minutes old');
  // The same for a takedown stamped again: at most two windows from when the row was first seen.
  const down = (h) => oldRow({ wrongProduction: true, wrongProductionDetectedAt: new Date(NOW + h * H).toISOString() });
  const first = new Date(NOW).toISOString();
  const clock = { [KEY]: { settler: 'awaiting-live-vote', since: first, first } };
  assert.equal(sweep(down(70), clock, NOW + 70 * H).alarm, false, 'just handed over to the rebuild');
  assert.equal(sweep(down(74), clock, NOW + 74 * H).alarm, true);
});

test('BRO-7894: one lost save restarts a clock once, never for good', () => {
  const save = (h, pendingSince) => ({ updatedAt: new Date(NOW + h * H).toISOString(), violationKeys: [], hits: [], pendingSince });
  let saved = save(-1, {}); // the last save before the row existed
  const at = (h, ok) => {
    const r = sweep(oldRow(), waitingContext(saved, NOW + h * H).pendingSince, NOW + h * H);
    if (ok) saved = save(h, r.next);
    return r.alarm;
  };
  assert.deepEqual([at(0, false), at(24, true), at(48, false), at(61, false)], [false, false, false, true]);
});
