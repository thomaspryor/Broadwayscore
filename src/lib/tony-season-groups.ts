/**
 * Group a season's shows the way the Tony show-level categories are shaped:
 * musical vs play, new vs revival.
 *
 * Important distinction the owner already drew (2026-08-13): whether a show is
 * ELIGIBLE in a given Tony category is an Administration Committee ruling we do
 * not have and must not invent. Whether a show is a musical or a play, and
 * whether it is a revival, are facts we store in shows.json. This groups on the
 * facts only — the "eligibility not yet determined" disclaimer on the page still
 * covers the ruling.
 *
 * Generic over the show shape so the grouping logic can be unit-tested against
 * plain objects while the page passes ShowCardShow (CLAUDE.md rule 15 — the test
 * calls the real function, it does not re-implement it).
 */

export interface TonyShapeGroup<T> {
  /** Stable key for React and for tests */
  key: string;
  /** Section heading, e.g. "New Musicals" */
  title: string;
  shows: T[];
}

interface ShapeInput {
  type?: string | null;
  isRevival?: boolean | null;
}

/**
 * Order mirrors how the Tony show-level categories are presented on the rest of
 * the site: Best Musical, Best Play, Best Revival of a Musical, Best Revival of
 * a Play. Anything that is neither a musical nor a play (type 'special',
 * 'opera', or missing) lands in a trailing bucket rather than being dropped —
 * silently losing a show from a list titled "this season's Broadway shows" would
 * be worse than showing it under a vaguer heading.
 */
const GROUPS: Array<{ key: string; title: string; match: (s: ShapeInput) => boolean }> = [
  {
    key: 'new-musical',
    title: 'New Musicals',
    match: s => normalizeType(s.type) === 'musical' && s.isRevival !== true,
  },
  {
    key: 'new-play',
    title: 'New Plays',
    match: s => normalizeType(s.type) === 'play' && s.isRevival !== true,
  },
  {
    key: 'revival-musical',
    title: 'Musical Revivals',
    match: s => normalizeType(s.type) === 'musical' && s.isRevival === true,
  },
  {
    key: 'revival-play',
    title: 'Play Revivals',
    match: s => normalizeType(s.type) === 'play' && s.isRevival === true,
  },
];

const OTHER_GROUP = { key: 'other', title: 'Other Productions' };

function normalizeType(type?: string | null): string {
  return (type ?? '').trim().toLowerCase();
}

/**
 * Returns only non-empty groups, in Tony-category order. Input order is
 * preserved inside each group, so a caller that pre-sorted by opening date
 * keeps that sort within every section.
 */
export function groupShowsByTonyShape<T extends ShapeInput>(shows: T[]): Array<TonyShapeGroup<T>> {
  const buckets = new Map<string, T[]>();
  for (const show of shows) {
    const group = GROUPS.find(g => g.match(show));
    const key = group ? group.key : OTHER_GROUP.key;
    const existing = buckets.get(key);
    if (existing) existing.push(show);
    else buckets.set(key, [show]);
  }

  const ordered: Array<TonyShapeGroup<T>> = [];
  for (const g of [...GROUPS, OTHER_GROUP as { key: string; title: string }]) {
    const bucket = buckets.get(g.key);
    if (bucket && bucket.length > 0) {
      ordered.push({ key: g.key, title: g.title, shows: bucket });
    }
  }
  return ordered;
}

// --- Tony Administration Committee category rulings (BRO-9735) ---------------
//
// Before nominations, a show's Tony category comes from shows.json's type +
// isRevival, which is our guess. The committee rules on some shows during the
// season (e.g. Downstate, a Broadway premiere, was ruled a Best Revival of a
// Play on 2026-12-10 because it had been produced before). Those rulings live
// in data/tony-category-rulings.json and win over the guess everywhere the
// season is grouped, so a ruled show is never listed in the wrong category.

export type TonyShapeKey = 'new-musical' | 'new-play' | 'revival-musical' | 'revival-play';

export interface TonyCategoryRuling {
  /** The category the committee placed the show in. Absent when it named none. */
  category?: TonyShapeKey;
  /** Reviewed but no category named (e.g. a solo star show that may get a special award). Listed, not ranked. */
  uncertain?: boolean;
  ruledOn?: string;
  note?: string;
  source?: string;
}

const SHAPE_FACTS: Record<TonyShapeKey, { type: 'musical' | 'play'; isRevival: boolean }> = {
  'new-musical': { type: 'musical', isRevival: false },
  'new-play': { type: 'play', isRevival: false },
  'revival-musical': { type: 'musical', isRevival: true },
  'revival-play': { type: 'play', isRevival: true },
};

/**
 * Returns the show with type/isRevival replaced by the committee's ruling when
 * there is one. Without a category ruling the show comes back unchanged (same
 * object), so callers can compare by reference to tell ruled from guessed.
 */
export function applyCategoryRuling<T extends ShapeInput>(show: T, ruling?: TonyCategoryRuling | null): T {
  if (!ruling?.category) return show;
  const facts = SHAPE_FACTS[ruling.category];
  if (!facts) return show;
  return { ...show, type: facts.type, isRevival: facts.isRevival };
}

/**
 * Early-season contender score: the mean of the Critic Score and the audience
 * score where both exist, else whichever exists. Used only before nominations,
 * when the per-category model (which leans on precursor awards that haven't
 * happened yet) has nothing to work with. Null when neither score exists.
 * The audience score only counts when its sample meets the full-confidence
 * bar (audienceFullConfidence !== false), so a handful of audience reviews
 * can't move a show up the ranking.
 */
type EarlyScoreInput = { compositeScore: number | null; audienceCombinedScore: number | null; audienceFullConfidence?: boolean };
export function earlyContenderScore(show: EarlyScoreInput): number | null {
  const audience = show.audienceFullConfidence === false ? null : show.audienceCombinedScore;
  const parts = [show.compositeScore, audience].filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  if (parts.length === 0) return null;
  return parts.reduce((a, b) => a + b, 0) / parts.length;
}

/** Highest early score first; shows without one sort last, then by title. */
export function rankEarlyContenders<T extends EarlyScoreInput & { title: string }>(shows: T[]): T[] {
  return [...shows].sort((a, b) => {
    const sa = earlyContenderScore(a);
    const sb = earlyContenderScore(b);
    if (sa == null && sb == null) return a.title.localeCompare(b.title);
    if (sa == null) return 1;
    if (sb == null) return -1;
    return sb - sa || a.title.localeCompare(b.title);
  });
}
