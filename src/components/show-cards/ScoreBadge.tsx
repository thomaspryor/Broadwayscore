import { getGoldThreshold, isCriticalGold, reviewsRemainingForScore } from '@/config/score-buckets';
import { RECOMMENDED_MIN, WORTH_SEEING_MIN, MIXED_MIN } from '../../../scripts/lib/score-tiers';

// Score tier labels and tooltips
export const SCORE_TIERS = {
  mustSee: {
    label: 'Critical Gold',
    tooltip: 'Drop-everything great. If you\'re seeing one show, make it this.',
    color: '#FFD700',
    glow: true,
  },
  recommended: {
    label: 'Recommended',
    tooltip: 'Strong choice. Most people will have a great time.',
    color: '#22c55e',
    glow: false,
  },
  worthSeeing: {
    label: 'Worth Seeing',
    tooltip: 'Good, with caveats. Best if the premise/cast/genre is your thing.',
    color: '#14b8a6',
    glow: false,
  },
  skippable: {
    label: 'Mixed',
    tooltip: 'Critics are split, but worth a look if the premise grabs you.',
    color: '#d97706',
    glow: false,
  },
  stayAway: {
    label: 'Critical Miss',
    tooltip: 'Not recommended. Save your time and money.',
    color: '#ef4444',
    glow: false,
  },
};

export type ScoreTier = typeof SCORE_TIERS.mustSee;
export type ScoreTierKey = keyof typeof SCORE_TIERS;

/** Score range for a tier legend, e.g. "83-100". Gold starts at 85 in London, so pass the market. */
export function getScoreTierRange(tier: ScoreTierKey, category?: string): string {
  const gold = getGoldThreshold(category);
  switch (tier) {
    case 'mustSee': return `${gold}-100`;
    case 'recommended': return `${RECOMMENDED_MIN}-${gold - 1}`;
    case 'worthSeeing': return `${WORTH_SEEING_MIN}-${RECOMMENDED_MIN - 1}`;
    case 'skippable': return `${MIXED_MIN}-${WORTH_SEEING_MIN - 1}`;
    case 'stayAway': return `<${MIXED_MIN}`;
  }
}

export function getScoreTier(score: number | null | undefined, category?: string): ScoreTier | null {
  if (score === null || score === undefined) return null;
  const rounded = Math.round(score);
  if (rounded >= getGoldThreshold(category)) return SCORE_TIERS.mustSee;
  if (rounded >= RECOMMENDED_MIN) return SCORE_TIERS.recommended;
  if (rounded >= WORTH_SEEING_MIN) return SCORE_TIERS.worthSeeing;
  if (rounded >= MIXED_MIN) return SCORE_TIERS.skippable;
  return SCORE_TIERS.stayAway;
}

const TIER_COLOR_CLASS: Record<string, string> = {
  'Critical Gold': 'score-must-see',
  'Recommended': 'score-great',
  'Worth Seeing': 'score-good',
  'Mixed': 'score-tepid',
  'Critical Miss': 'score-skip',
};

const TIER_TEXT_CLASS: Record<string, string> = {
  'Critical Gold': 'text-score-must-see',
  'Recommended': 'text-score-great',
  'Worth Seeing': 'text-score-good',
  'Mixed': 'text-score-tepid',
  'Critical Miss': 'text-score-skip',
};

export function getScoreColorClass(score: number, category?: string): string {
  const tier = getScoreTier(score, category);
  return tier ? TIER_COLOR_CLASS[tier.label] ?? 'score-skip' : 'score-skip';
}

export function getScoreTextColorClass(score: number, category?: string): string {
  const tier = getScoreTier(score, category);
  return tier ? TIER_TEXT_CLASS[tier.label] ?? 'text-score-skip' : 'text-score-skip';
}

function MustSeeCrown({ size }: { size: 'sm' | 'md' | 'lg' | 'mini' }) {
  // Simple flat crown matching native app — centered on top, no outline/base band
  const dims = { mini: { w: 9, h: 5, top: -4 }, sm: { w: 10, h: 5, top: -4 }, md: { w: 13, h: 6, top: -5 }, lg: { w: 15, h: 7, top: -6 } }[size];
  return (
    <svg
      className="absolute left-1/2 -translate-x-1/2 z-10 pointer-events-none"
      style={{ top: dims.top }}
      width={dims.w} height={dims.h} viewBox="0 0 24 14"
      aria-hidden="true"
    >
      <path d="M2,13 L5,5 L9,8 L12,1 L15,8 L19,5 L22,13 Z" fill="#FFD700" opacity="0.85"/>
    </svg>
  );
}

export { MustSeeCrown };

/**
 * Box size per badge size. Shared with AudienceGradeTile so a critic badge and an
 * audience grade shown together are the same size (BRO-9211).
 */
export const SCORE_BOX_SIZE_CLASSES = {
  xs: 'w-10 h-10 text-base rounded-lg flex-shrink-0 tabular-nums',
  sm: 'w-11 h-11 text-lg lg:w-[68px] lg:h-[68px] lg:text-3xl rounded-lg',
  md: 'w-14 h-14 text-2xl lg:w-[68px] lg:h-[68px] lg:text-3xl rounded-xl',
  lg: 'w-16 h-16 sm:w-20 sm:h-20 text-3xl rounded-xl',
} as const;
export type ScoreBoxSize = keyof typeof SCORE_BOX_SIZE_CLASSES;

export interface ScoreBadgeProps {
  score?: number | null;
  /**
   * xs: fixed 40px at every breakpoint, for dense list rows (Stats drill-down,
   * contrarian picks). sm/md grow to 68px at lg, which swamps a ~52px row.
   */
  size?: ScoreBoxSize;
  reviewCount?: number;
  status?: string;
  showCrown?: boolean;
  category?: string;
  tier1And2Count?: number;
  /** Show is in data/curated-historical-shows.json (lower Broadway minimum). */
  isCuratedHistorical?: boolean | number;
  /** Render a "Not Yet Rated" caption under TBD badges — for pages (guides)
   *  that don't already label the badge the way ShowListCard does. */
  labelTbd?: boolean;
}

/** "TBD" is three letters, so at the number's font size it runs to the box
 *  edges. Same box, smaller lettering. */
const TBD_TEXT_CLASSES: Record<ScoreBoxSize, string> = {
  xs: 'text-xs',
  sm: 'text-sm lg:text-xl',
  md: 'text-base lg:text-xl',
  lg: 'text-xl sm:text-2xl',
};

function TbdBadge({ size, labelTbd, caption }: { size: ScoreBoxSize; labelTbd?: boolean; caption: string }) {
  const boxClass = SCORE_BOX_SIZE_CLASSES[size].replace(/(^|\s)(?:[a-z]+:)?text-(?:xs|sm|base|lg|[2-9]?xl)(?=\s|$)/g, ' ').trim();
  const badge = (
    <div className={`score-badge ${boxClass} ${TBD_TEXT_CLASSES[size]} score-none font-bold text-gray-400`} title={caption}>
      TBD
    </div>
  );
  if (!labelTbd) return badge;
  return (
    <div className="flex flex-col items-center gap-1">
      {badge}
      <span className="text-xs font-semibold whitespace-nowrap text-fg-muted">
        Not Yet Rated
      </span>
    </div>
  );
}

export function ScoreBadge({ score, size = 'md', reviewCount, status, showCrown, category, tier1And2Count, isCuratedHistorical, labelTbd }: ScoreBadgeProps) {
  const sizeClass = SCORE_BOX_SIZE_CLASSES[size];

  // Show TBD for previews/upcoming shows
  if (status === 'previews' || status === 'upcoming') {
    return <TbdBadge size={size} labelTbd={labelTbd} caption="Score arrives once critics review this show after opening night" />;
  }

  // Show TBD below the site-wide display gate (scripts/lib/min-reviews.js via
  // score-buckets: market minimum, +2 if all T3, curated-historical carve-out).
  // An inline copy here lacked the curated carve-out, so curated shows' own
  // pages said "Not enough critic reviews" while lists showed a score (BRO-4312).
  if (reviewCount !== undefined && reviewsRemainingForScore(reviewCount, category, tier1And2Count, isCuratedHistorical) > 0) {
    return <TbdBadge size={size} labelTbd={labelTbd} caption="Not enough critic reviews yet to calculate a score" />;
  }

  if (score === undefined || score === null) {
    return (
      <div className={`score-badge ${sizeClass} score-none font-bold`}>
        –
      </div>
    );
  }

  const roundedScore = Math.round(score);
  const colorClass = getScoreColorClass(roundedScore, category);
  const tier = getScoreTier(roundedScore, category);
  const label = tier?.label ?? 'Critical Miss';

  const badge = (
    <div className={`score-badge ${sizeClass} ${colorClass} font-bold`}>
      {roundedScore}
    </div>
  );

  if (showCrown && isCriticalGold(roundedScore, category)) {
    return (
      <div className="relative overflow-visible">
        <MustSeeCrown size={size === 'xs' ? 'mini' : size} />
        {badge}
      </div>
    );
  }

  return badge;
}
