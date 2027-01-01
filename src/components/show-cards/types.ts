/** Audience grade shape shared across all page client interfaces */
export interface AudienceGrade {
  grade: string;
  label: string;
  color: string;
  textColor: string;
  tooltip: string;
}

/**
 * Union type for show data passed to ShowListCard and MiniShowCard.
 * All 4 page clients (Home, OB, WE, Browse) pass objects conforming to this shape.
 * Optional fields cover market-specific data (isOffWestEnd for WE, performances for Browse).
 */
export interface ShowCardShow {
  id: string;
  slug: string;
  title: string;
  venue: string;
  /** Plays as a city hub's own production: run age reads 'in <town>', not 'in tryout' (BRO-6796). */
  hubProduction?: boolean;
  openingDate: string;
  closingDate?: string;
  /** BRO-7252: how many times the run has been extended; 1+ renders "Extended through" instead of "Closes". */
  closingExtensionCount?: number;
  previewsStartDate?: string;
  status: string;
  type: string;
  isRevival?: boolean;
  season?: string;
  reviewYearNote?: string;
  /** National tours: this build's current and next engagement (BRO-4601). */
  tourNowNext?: import('@/lib/tour-schedule').TourNowNext | null;
  images?: { thumbnail?: string; poster?: string; hero?: string };
  criticScore?: { score?: number; reviewCount?: number; tier1Count?: number; tier2Count?: number };
  /** The show page shows this score on fewer reviews than the minimum (BRO-10437). */
  scorePublic?: boolean;
  audienceCombinedScore: number | null;
  /** Graded on fewer reviews than the full-confidence bar: excluded from audience sort order. */
  audienceSmallSample?: boolean;
  /** Active audience reviews across platforms, for the panel's "Most audience reviews" sort (BRO-8901). */
  audienceReviewCount?: number;
  audienceGrade: AudienceGrade | null;
  category?: string; // undefined for legacy Broadway shows — defaults to 'broadway'
  genre?: string; // dance/magic/comedy/cabaret/concert/circus — drives GenrePill + OWE routing (see src/lib/genre.ts)
  offOffBroadway?: boolean; // BRO-9115: Off-Broadway show in a <100-seat venue; renders the "Off-Off-Broadway" label
  subtitle?: string; // e.g. "$10 lottery" — shown below title on shelf cards
  subtitleColor?: string; // Tailwind text color class (default: emerald-400)
  tags?: string[];
  ageRecommendation?: string;
  creativeTeam?: Array<{ name: string; role: string }>;
  /** Slim market-list payload: comma-joined creative team names, search only. */
  creativeTeamNames?: string;
  // Market-specific optional fields
  isOffWestEnd?: boolean; // West End only
  performances?: number; // Browse only
  runtime?: string; // Browse only
  ticketLinks?: { platform: string; url: string; priceFrom?: number | null }[];
}

export type ScoreModeParam = 'critics' | 'audience';
