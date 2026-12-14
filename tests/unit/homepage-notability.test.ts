// Tests the pure homepage-notability rule that decides which off-Broadway shows
// surface on the Broadway homepage grid. Imports the REAL function (CLAUDE.md
// §15 — never re-implement logic in the test). Registered in the tsx unit batch
// in .github/workflows/test.yml.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isHomepageNotable,
  isCriticallyAcclaimed,
  isBroadwayTitleRevival,
  selectNotablePicks,
  notabilityRank,
  NOTABILITY_THRESHOLDS,
  type NotabilitySignals,
} from '../../src/lib/homepage-notability';

// Minimal eligible base: open, non-opera, no auto-qualifying signal yet.
function base(overrides: Partial<NotabilitySignals> = {}): NotabilitySignals {
  return {
    status: 'open',
    type: 'play',
    isRevival: false,
    tags: [],
    t1Count: 0,
    reviewCount: 0,
    curatedAudience: 0,
    ...overrides,
  };
}

test('Path A — T1 turnout at threshold qualifies, just below does not', () => {
  assert.equal(isHomepageNotable(base({ t1Count: NOTABILITY_THRESHOLDS.minT1 })), true);
  assert.equal(isHomepageNotable(base({ t1Count: NOTABILITY_THRESHOLDS.minT1 - 1 })), false);
});

test('Path A — broad coverage at review threshold qualifies, just below does not', () => {
  assert.equal(isHomepageNotable(base({ reviewCount: NOTABILITY_THRESHOLDS.minReviews })), true);
  assert.equal(isHomepageNotable(base({ reviewCount: NOTABILITY_THRESHOLDS.minReviews - 1 })), false);
});

test('Real case — Small (T1=3, rc=9, new play, no buzz) is NOT notable', () => {
  // User explicitly flagged this: a critics'-darling new play is not "big".
  assert.equal(isHomepageNotable(base({ t1Count: 3, reviewCount: 9, curatedAudience: 80 })), false);
});

test('Real case — Jerome (T1=2, rc=16, new play) is NOT notable', () => {
  assert.equal(isHomepageNotable(base({ t1Count: 2, reviewCount: 16, curatedAudience: 69 })), false);
});

test('Path B — known property (revival) with audience buzz qualifies', () => {
  // Spelling Bee: T1=1, rc=7, but a recognizable revival with big footprint.
  assert.equal(
    isHomepageNotable(base({ type: 'musical', isRevival: true, t1Count: 1, reviewCount: 7, curatedAudience: 2617 })),
    true,
  );
});

test('Path B — NEW play with the same audience footprint does NOT qualify', () => {
  // Same footprint as the revival above, but not a known property → out.
  assert.equal(
    isHomepageNotable(base({ isRevival: false, tags: [], curatedAudience: 2617 })),
    false,
  );
});

test('Path B — "classic"/"tony-winner" tags count as known property', () => {
  assert.equal(
    isHomepageNotable(base({ tags: ['classic'], curatedAudience: NOTABILITY_THRESHOLDS.minCuratedAudience })),
    true,
  );
  assert.equal(
    isHomepageNotable(base({ tags: ['Tony-Winner'], curatedAudience: NOTABILITY_THRESHOLDS.minCuratedAudience })),
    true,
  );
});

test('Path B — known property below the audience floor does NOT qualify', () => {
  assert.equal(
    isHomepageNotable(base({ isRevival: true, curatedAudience: NOTABILITY_THRESHOLDS.minCuratedAudience - 1 })),
    false,
  );
});

test('Path C — Henry VI (revival, rc=5, cs=86, thin audience) qualifies without buzz', () => {
  // NAATCO Shakespeare at the Public: 0 T1, 5 reviews, ~15 audience, but a
  // recognizable revival critics praised. Path B (250 audience) buries it; C saves it.
  assert.equal(
    isHomepageNotable(base({ isRevival: true, t1Count: 0, reviewCount: 5, criticScore: 86, curatedAudience: 15 })),
    true,
  );
});

test('Path C — strong score but NOT a known property does NOT qualify', () => {
  // A new play with cs=86, rc=5 is exactly the "critics darling but small" case
  // the homepage deliberately excludes — Path C is gated on known-property.
  assert.equal(
    isHomepageNotable(base({ isRevival: false, tags: [], reviewCount: 5, criticScore: 86, curatedAudience: 15 })),
    false,
  );
});

test('Path C — known property below score or review floor does NOT qualify', () => {
  // Weak score → out.
  assert.equal(
    isHomepageNotable(base({ isRevival: true, reviewCount: 5, criticScore: NOTABILITY_THRESHOLDS.minKnownPropertyScore - 1, curatedAudience: 15 })),
    false,
  );
  // Too few reviews → out (one rave can't carry it).
  assert.equal(
    isHomepageNotable(base({ isRevival: true, reviewCount: NOTABILITY_THRESHOLDS.minKnownPropertyReviews - 1, criticScore: 95, curatedAudience: 15 })),
    false,
  );
});

test('Path D — HOLE! (new play, rc=12, cs=83, T1=1) qualifies and is protected (BRO-9320)', () => {
  const hole = base({ isRevival: false, reviewCount: 12, criticScore: 83, t1Count: 1, curatedAudience: 20 });
  assert.equal(isHomepageNotable(hole), true);
  assert.equal(isCriticallyAcclaimed(hole), true);
});

test('Path D — just below score or review floor does NOT qualify; closed/opera/excluded never do', () => {
  const { minAcclaimedReviews: n, minAcclaimedScore: sc } = NOTABILITY_THRESHOLDS;
  assert.equal(isHomepageNotable(base({ reviewCount: n, criticScore: sc - 0.5 })), false);
  assert.equal(isHomepageNotable(base({ reviewCount: n - 1, criticScore: 95 })), false);
  assert.equal(isCriticallyAcclaimed(base({ status: 'closed', reviewCount: n, criticScore: 95 })), false);
  assert.equal(isCriticallyAcclaimed(base({ type: 'opera', reviewCount: n, criticScore: 95 })), false);
  assert.equal(isHomepageNotable(base({ homepageExclude: true, reviewCount: n, criticScore: 95 })), false);
});

test('Gate — opera is excluded even with heavy critic turnout', () => {
  assert.equal(isHomepageNotable(base({ type: 'opera', t1Count: 20, reviewCount: 50 })), false);
});

test('Gate — closed shows excluded; previews allowed', () => {
  assert.equal(isHomepageNotable(base({ status: 'closed', t1Count: 10 })), false);
  assert.equal(isHomepageNotable(base({ status: 'previews', t1Count: 10 })), true);
});

test('Override — homepageInclude forces in, even for an otherwise-ineligible show', () => {
  // A previews show with zero reviews (star-driven, pre-reviews) forced in.
  assert.equal(isHomepageNotable(base({ status: 'previews', t1Count: 0, reviewCount: 0, homepageInclude: true })), true);
});

test('Override — homepageExclude vetoes, even a strong auto-qualifier', () => {
  assert.equal(isHomepageNotable(base({ t1Count: 20, reviewCount: 50, homepageExclude: true })), false);
});

test('Override — exclude wins over include when both set', () => {
  assert.equal(isHomepageNotable(base({ homepageInclude: true, homepageExclude: true })), false);
});

test('notabilityRank orders critic turnout above coverage above audience', () => {
  const heavyT1 = base({ t1Count: 11, reviewCount: 20, curatedAudience: 9648 });
  const heavyReviews = base({ t1Count: 5, reviewCount: 21, curatedAudience: 81 });
  const heavyAudienceOnly = base({ t1Count: 1, reviewCount: 7, curatedAudience: 2617 });
  assert.ok(notabilityRank(heavyT1) > notabilityRank(heavyReviews));
  assert.ok(notabilityRank(heavyReviews) > notabilityRank(heavyAudienceOnly));
});

test('Path E — Spring Awakening (Broadway-title revival, rc=11, cs=59.7) qualifies whatever its score', () => {
  const sa = base({ type: 'musical', isRevival: true, playedBroadway: true, t1Count: 1, reviewCount: 11, criticScore: 59.7, curatedAudience: 0 });
  assert.equal(isBroadwayTitleRevival(sa), true);
  assert.equal(isHomepageNotable(sa), true);
});

test('Path E — needs 10+ reviews, a revival, and a Broadway title; honours the gates', () => {
  const ok = { isRevival: true, playedBroadway: true, reviewCount: 10, criticScore: 40 };
  assert.equal(isBroadwayTitleRevival(base(ok)), true);
  assert.equal(isBroadwayTitleRevival(base({ ...ok, reviewCount: 9 })), false);
  // "The Heart": a new play that shares a Broadway title is not a revival.
  assert.equal(isBroadwayTitleRevival(base({ ...ok, isRevival: false })), false);
  assert.equal(isBroadwayTitleRevival(base({ ...ok, playedBroadway: false })), false);
  assert.equal(isBroadwayTitleRevival(base({ ...ok, status: 'closed' })), false);
  assert.equal(isBroadwayTitleRevival(base({ ...ok, type: 'opera' })), false);
  assert.equal(isBroadwayTitleRevival(base({ ...ok, homepageExclude: true })), false);
});

// Selection (BRO-9320): protected Path C stays whole; Path D and Path E each keep
// at most their own cap; volume-ranked auto picks fill what is left of `limit`.
function entry(id: string, o: Partial<NotabilitySignals>) {
  return { show: { id }, signals: base(o) };
}
test('selectNotablePicks — Path E keeps only the 4 most-reviewed Broadway-title revivals', () => {
  const rev = (id: string, rc: number) => entry(id, { isRevival: true, playedBroadway: true, reviewCount: rc, criticScore: 50 });
  const e = [rev('e10', 10), rev('e30', 30), rev('e12', 12), rev('e20', 20), rev('e11', 11)];
  const ids = selectNotablePicks(e, NOTABILITY_THRESHOLDS.cap).map(s => s.id);
  // Protection order is reviewCount desc and Path E's cap is 4.
  assert.deepEqual(ids.slice(0, 4), ['e30', 'e20', 'e12', 'e11']);
  // The 5th still competes in the auto (volume) race for leftover slots...
  assert.ok(ids.includes('e10'));
  // ...but is not protected: with only 4 slots, the 4 protected picks fill them.
  assert.deepEqual(selectNotablePicks(e, 4).map(s => s.id), ['e30', 'e20', 'e12', 'e11']);
});
test('selectNotablePicks — protected picks beyond the cap squeeze out auto picks, never each other', () => {
  const manual = entry('manual', { homepageInclude: true });
  const c = entry('pathC', { isRevival: true, reviewCount: 4, criticScore: 85 });
  const d = entry('pathD', { reviewCount: 12, criticScore: 90 });
  const e = entry('pathE', { isRevival: true, playedBroadway: true, reviewCount: 11, criticScore: 55 });
  const autoA = entry('autoA', { t1Count: 9, reviewCount: 30 });
  const picks = selectNotablePicks([autoA, e, d, c, manual], 4).map(s => s.id);
  assert.deepEqual(picks, ['manual', 'pathC', 'pathD', 'pathE']);
  assert.deepEqual(selectNotablePicks([autoA, e, d, c, manual], 5).map(s => s.id), ['manual', 'pathC', 'pathD', 'pathE', 'autoA']);
});
test('selectNotablePicks — a show that is Path C is not double-counted in Path E', () => {
  const both = entry('both', { isRevival: true, playedBroadway: true, reviewCount: 12, criticScore: 85 });
  assert.deepEqual(selectNotablePicks([both], 8).map(s => s.id), ['both']);
});
