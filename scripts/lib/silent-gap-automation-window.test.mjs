// BRO-7472 class guard: the "T1/T2 silent review gaps" digest row must not warn
// (and so must not mint a card) for a tier-2 gap automation is still retrying.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { isAutomationStillWorking, gapReleasedAt, gapWaitStart } = require('./t1-silent-gap.js');
const { silentGapBacklogResults } = require('../health-check.js');

const NOW = new Date('2026-11-14T12:00:00Z');
const daysAgo = (d) => new Date(NOW.getTime() - d * 86400000).toISOString();
// Real shape of the 2026-11-14 rope/talkinbroadway gap in data/audit/t1-silent-gaps.json.
const forumStub = (over = {}) => ({
  showId: 'rope-off-broadway-2026', outletId: 'talkinbroadway', tier: 2, type: 'empty-body',
  url: 'https://www.talkinbroadway.com/allthatchat_new/d.php?id=2655466',
  recoverable: true, forumLinkRecoveryCount: 6, firstSeen: daysAgo(4), gapSeenAt: daysAgo(4),
  needsManualRecovery: false, ...over,
});

test('tier-2 gap with automation left stays quiet inside the 7-day window', () => {
  assert.equal(isAutomationStillWorking(forumStub(), NOW), true);
  assert.deepEqual(silentGapBacklogResults({ gaps: [forumStub()] }, NOW), []);
});

test('same gap warns once automation has had 7 days and still has not recovered it', () => {
  const g = forumStub({ firstSeen: daysAgo(8) });
  assert.equal(isAutomationStillWorking(g, NOW), false);
  assert.equal(silentGapBacklogResults({ gaps: [g] }, NOW)[0].status !== undefined, true);
});

test('tier 1, rejected-unscoreable, unstamped and spent-automation gaps are never given the window', () => {
  assert.equal(isAutomationStillWorking(forumStub({ tier: 1 }), NOW), false);
  assert.equal(isAutomationStillWorking(forumStub({ type: 'rejected-unscoreable' }), NOW), false);
  assert.equal(isAutomationStillWorking(forumStub({ firstSeen: undefined }), NOW), false);
  const spent = { tier: 2, type: 'empty-body', url: 'https://www.theatermania.com/x', recoverable: false, firstSeen: daysAgo(4) };
  assert.equal(isAutomationStillWorking(spent, NOW), false);
});

test('a T1 gap still warns at 24h', () => {
  const r = silentGapBacklogResults({ gaps: [forumStub({ tier: 1, url: 'https://www.theguardian.com/a', recoverable: true, forumLinkRecoveryCount: 0, firstSeen: daysAgo(2) })] }, NOW);
  assert.equal(r.length, 1);
});

test('unscored, tier-less and rejected gaps get no window; hidden gaps still count as in flight', () => {
  const uns = { tier: 2, type: 'unscored', dispatchable: true, firstSeen: daysAgo(2) };
  assert.equal(isAutomationStillWorking(uns, NOW), false);
  assert.equal(isAutomationStillWorking(forumStub({ tier: undefined }), NOW), false);
  const other = forumStub({ showId: 'x', firstSeen: daysAgo(9), outletId: 'theatermania', url: 'https://www.theatermania.com/x' });
  const r = silentGapBacklogResults({ gaps: [forumStub(), other] }, NOW);
  assert.match(r[0].message, /1 newer still in flight/);
});

test('a review put back from a hold waits from its release, not from the day its file was made (2027-01-02, Cinderella at the Lyceum)', () => {
  const at = '2027-01-02T06:31:58.349Z';
  const file = { firstSeenAt: '2026-12-05T19:03:27.639Z', approvedFixes: [
    { field: 'wrongProduction', newValue: false, at }, { field: 'wrongProductionManualClear', newValue: true, at },
    { field: 'criticName', newValue: 'Velda Harris', at: '2027-01-02T08:00:00.000Z' },
  ] };
  assert.equal(gapReleasedAt(file), at);
  assert.equal(gapReleasedAt({ approvedFixes: [{ field: 'wrongProduction', newValue: true, at }] }), null);
  assert.equal(gapReleasedAt({}), null);
  const gap = { showId: 'cinderella-lyceum-sheffield-regional-2026', outletId: 'british-theatre', tier: 2, type: 'unscored', dispatchable: true, firstSeen: file.firstSeenAt };
  const released = { ...gap, releasedAt: at };
  assert.deepEqual(silentGapBacklogResults({ gaps: [released] }, new Date('2027-01-02T08:25:12Z')), []);
  // Still warns a day after the release, and at once for a file that was never held out.
  const nextDay = silentGapBacklogResults({ gaps: [released] }, new Date('2027-01-03T06:32:00Z'));
  assert.deepEqual(nextDay.map((r) => r.status), ['warn']); // one day waited, not four weeks
  assert.equal(silentGapBacklogResults({ gaps: [gap] }, new Date('2027-01-02T08:25:12Z')).length, 1);
  assert.equal(gapWaitStart({ releasedAt: at }), Date.parse(at));
  assert.equal(Number.isNaN(gapWaitStart({})), true);
  // Retries could not run while it was held out either.
  assert.equal(isAutomationStillWorking(forumStub({ firstSeen: daysAgo(30), releasedAt: daysAgo(2) }), NOW), true);
  assert.equal(isAutomationStillWorking(forumStub({ firstSeen: daysAgo(30), releasedAt: daysAgo(8) }), NOW), false);
  // The hourly audit has to write the stamp the row reads.
  assert.match(readFileSync(new URL('../audit-t1-silent-gaps.js', import.meta.url), 'utf8'), /releasedAt: gapReleasedAt\(d\)/);
  // A release older than the file never makes the wait longer.
  assert.equal(gapWaitStart({ firstSeen: at, releasedAt: '2026-01-01T00:00:00Z' }), Date.parse(at));
});
