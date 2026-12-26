// Notability gate for surfacing off-Broadway shows on the Broadway homepage grid.
//
// The default homepage is Broadway-only (getBroadwayShows), which goes stale when
// few Broadway shows are opening. This picks a small, high-signal subset of
// off-Broadway shows to mix in — measured by ATTENTION, not score (a heavily
// reviewed pan is still notable).
//
// Independent paths in, because notability comes from different places
// (C and D, score-based, and E, Broadway-title revivals, are below):
//   A) Critics showed up — a major-critic turnout (T1) or broad coverage. This
//      is what the NYT/Vulture/Variety reviewing an OB show signals.
//   B) Known property with audience buzz — a recognizable revival/title that
//      critics didn't re-review heavily but audiences are actually attending.
// A single review-count threshold gets these backwards: it over-rewards small
// critics'-darling new plays and misses recognizable revivals. Hence two paths.
//
// Plus a manual editorial override for star-driven shows in previews before any
// reviews land (auto-scoring can't see those yet).
//
// Pure module — no data imports — so it unit-tests cleanly and the data
// orchestration stays in src/lib/data-core.ts (getNotableOffBroadwayShows).

export interface NotabilitySignals {
  status: string;                 // 'open' | 'previews' | 'closed' | ...
  type?: string;                  // 'musical' | 'play' | 'opera' | ...
  isRevival?: boolean;
  /** A revival whose title has also had a Broadway production (Path E). */
  playedBroadway?: boolean;
  tags?: string[];
  /** Tier-1 (NYT/Vulture/Variety etc.) scored review count. */
  t1Count: number;
  /** Total scored critic reviews. */
  reviewCount: number;
  /** Composite CriticScore (0–100), 0 when not yet scored. */
  criticScore?: number;
  /**
   * Curated audience footprint: sum of reviewCounts across ticket-buyer
   * platforms (Show Score + Mezzanine + Theatr + BroadwayBox). Reddit is
   * EXCLUDED on purpose — its volume is conversation noise, not attendance.
   */
  curatedAudience: number;
  /** Manual editorial force-in (e.g. star-driven previews show, pre-reviews). */
  homepageInclude?: boolean;
  /** Manual editorial veto — wins over everything. */
  homepageExclude?: boolean;
}

export const NOTABILITY_THRESHOLDS = {
  /** Path A — major-critic turnout. */
  minT1: 4,
  /** Path A — broad coverage regardless of tier. */
  minReviews: 18,
  /** Path B — curated audience footprint for a known property. */
  minCuratedAudience: 250,
  /** Path C — a critically-praised known-property revival, even with thin
   *  audience tracking (small nonprofit revivals get few ticket-platform
   *  reviews). Requires a real critic sample + a strong score, so a lone rave
   *  can't game it. */
  minKnownPropertyReviews: 4,
  minKnownPropertyScore: 80,
  /** Path D — any critically acclaimed show (owner rule, BRO-9320): a strong
   *  score over a real review sample, revival or not. Protected like Path C. */
  minAcclaimedReviews: 10,
  minAcclaimedScore: 83,
  /** Most Path D shows protected at once (best score first), so a run of raves
   *  cannot crowd out the rest of the grid. */
  maxAcclaimedPicks: 4,
  /** Path E — a revival of a title that played Broadway (owner rule 2026-12-14,
   *  BRO-9320): a big title is news whatever its score, once the critics have
   *  turned out for it. */
  minBroadwayRevivalReviews: 10,
  /** Most Path E shows protected at once (most-reviewed first). */
  maxBroadwayRevivalPicks: 4,
  /** Cap on how many notable OB shows reach the homepage grid. */
  cap: 8,
} as const;

const KNOWN_PROPERTY_TAGS = new Set(['revival', 'classic', 'tony-winner']);

/** A recognizable title: a revival, or tagged classic/tony-winner. */
function isKnownProperty(s: NotabilitySignals): boolean {
  if (s.isRevival) return true;
  const tags = s.tags?.map(t => t.toLowerCase()) ?? [];
  return tags.some(t => KNOWN_PROPERTY_TAGS.has(t));
}

/**
 * Decide whether an off-Broadway show is "notable" enough to surface on the
 * Broadway homepage grid. Caller is responsible for having already restricted
 * to category === 'off-broadway'.
 */
export function isHomepageNotable(s: NotabilitySignals): boolean {
  // Manual flags win, exclude over include.
  if (s.homepageExclude) return false;
  if (s.homepageInclude) return true;
  // Gate: only currently-playing, non-opera shows (opera has its own shelf).
  if (s.status !== 'open' && s.status !== 'previews') return false;
  if (s.type === 'opera') return false;
  // Path A — critics showed up.
  if (s.t1Count >= NOTABILITY_THRESHOLDS.minT1) return true;
  if (s.reviewCount >= NOTABILITY_THRESHOLDS.minReviews) return true;
  // Path B — known property with real audience buzz.
  if (isKnownProperty(s) && s.curatedAudience >= NOTABILITY_THRESHOLDS.minCuratedAudience) return true;
  // Path C — known property critics praised, even with thin audience tracking.
  if (isAcclaimedKnownPropertyRevival(s)) return true;
  // Path D — critically acclaimed, whatever the property.
  if (isCriticallyAcclaimed(s)) return true;
  // Path E — a revival of a Broadway title, whatever its score.
  if (isBroadwayTitleRevival(s)) return true;
  return false;
}

/**
 * Path D predicate (owner rule 2026-12-14, BRO-9320): any open off-Broadway
 * show critics loved (score >= 83 over 10+ reviews) earns a protected homepage
 * slot, so a small new-play rave is not lost to higher-volume shows in the cap race.
 */
export function isCriticallyAcclaimed(s: NotabilitySignals): boolean {
  if (s.homepageExclude) return false;
  if (s.status !== 'open' && s.status !== 'previews') return false;
  if (s.type === 'opera') return false;
  return (
    s.reviewCount >= NOTABILITY_THRESHOLDS.minAcclaimedReviews &&
    (s.criticScore ?? 0) >= NOTABILITY_THRESHOLDS.minAcclaimedScore
  );
}

/**
 * Path E predicate (owner rule 2026-12-14, BRO-9320): a revival of a title that
 * has played Broadway (Spring Awakening, A View from the Bridge) is a big show
 * whatever its score, so it earns a protected slot once 10+ critics reviewed it.
 * Needs both isRevival and playedBroadway: a title match alone is not enough,
 * because an unrelated new play can share a Broadway title ("The Heart").
 */
export function isBroadwayTitleRevival(s: NotabilitySignals): boolean {
  if (s.homepageExclude) return false;
  if (s.status !== 'open' && s.status !== 'previews') return false;
  if (s.type === 'opera') return false;
  return (
    !!s.isRevival &&
    !!s.playedBroadway &&
    s.reviewCount >= NOTABILITY_THRESHOLDS.minBroadwayRevivalReviews
  );
}

/**
 * Path C predicate: a recognizable revival/classic that critics praised, even
 * with thin audience tracking. Small nonprofit revivals (e.g. a NAATCO
 * Shakespeare at the Public) draw few ticket-platform reviews, so Path B's
 * audience gate wrongly buries them; a strong critic score over a real review
 * sample is enough on its own. Exposed separately because these shows also earn
 * a PROTECTED homepage slot (see getNotableOffBroadwayShows) — their low
 * review-volume rank would otherwise lose the cap race to higher-volume but
 * lower-quality shows, which defeats the whole point of the path.
 */
export function isAcclaimedKnownPropertyRevival(s: NotabilitySignals): boolean {
  if (s.homepageExclude) return false;
  if (s.status !== 'open' && s.status !== 'previews') return false;
  if (s.type === 'opera') return false;
  return (
    isKnownProperty(s) &&
    s.reviewCount >= NOTABILITY_THRESHOLDS.minKnownPropertyReviews &&
    (s.criticScore ?? 0) >= NOTABILITY_THRESHOLDS.minKnownPropertyScore
  );
}

/**
 * Rank score for ordering eligible shows before the cap is applied — decides
 * "which 8 if more than 8 qualify." Weights critic turnout heavily, then
 * coverage breadth, then audience footprint. Never displayed to users.
 */
export function notabilityRank(s: NotabilitySignals): number {
  return s.t1Count * 1000 + s.reviewCount * 10 + Math.min(s.curatedAudience, 1_000_000) / 1000;
}

/**
 * Choose the homepage picks from shows that already pass isHomepageNotable, in
 * display order (BRO-9320). Pure, so the protected-path caps are unit-tested;
 * getNotableOffBroadwayShows (src/lib/data-core.ts) supplies the shows.
 */
export function selectNotablePicks<T extends { id: string }>(
  eligible: Array<{ show: T; signals: NotabilitySignals }>,
  limit: number = NOTABILITY_THRESHOLDS.cap,
): T[] {
  // Protected picks bypass the volume-ranked cap race. Manual homepageInclude and
  // Path C (acclaimed known-property revivals) are kept whole, as before: they rank
  // low on review volume and would otherwise lose the cap to higher-volume,
  // lower-quality shows. Path D (any show at 83+ over 10+ reviews, owner rule
  // BRO-9320) is protected too, best score first, capped at its own
  // maxAcclaimedPicks so it can never push out a Path C revival and grows the grid
  // by at most that many. Owner priority: a D rave outranks the volume-ranked
  // (Path A/B) picks.
  const manual = eligible.filter(({ signals }) => signals.homepageInclude);
  const pathC = eligible.filter(({ signals }) => !signals.homepageInclude && isAcclaimedKnownPropertyRevival(signals));
  const pathD = eligible
    .filter(({ signals }) => !signals.homepageInclude && !isAcclaimedKnownPropertyRevival(signals) && isCriticallyAcclaimed(signals))
    .sort((a, b) => (b.signals.criticScore ?? 0) - (a.signals.criticScore ?? 0))
    .slice(0, NOTABILITY_THRESHOLDS.maxAcclaimedPicks);
  // Path E (a revival of a title that played Broadway, 10+ reviews, any score;
  // owner rule BRO-9320) is protected too, most-reviewed first, capped at its own
  // maxBroadwayRevivalPicks so a run of big revivals cannot take over the grid.
  const takenCD = new Set([...pathC, ...pathD].map(e => e.show.id));
  const pathE = eligible
    .filter(({ show, signals }) => !signals.homepageInclude && !takenCD.has(show.id) && isBroadwayTitleRevival(signals))
    .sort((a, b) => b.signals.reviewCount - a.signals.reviewCount)
    .slice(0, NOTABILITY_THRESHOLDS.maxBroadwayRevivalPicks);
  const forced = [...manual, ...pathC, ...pathD, ...pathE];
  const forcedIds = new Set(forced.map(e => e.show.id));
  const auto = eligible
    .filter(({ show }) => !forcedIds.has(show.id))
    .sort((a, b) => notabilityRank(b.signals) - notabilityRank(a.signals));

  const remaining = Math.max(0, limit - forced.length);
  return [...forced, ...auto.slice(0, remaining)].map(e => e.show);
}
