/**
 * Input Builder Module
 *
 * Builds rich context for LLM scoring prompts.
 * Adds aggregator data ONLY for truncated texts (with explicit caveat).
 */

import { getOutletTier } from './config';

// Import text quality functions - use require for JS module
const textQuality = require('../lib/text-quality.js');
const { isLegacyWebSearchOnly, withoutInventedText } = require('../lib/legacy-web-search');
// Canonical opera discriminator — single source of truth shared with
// classify-wrong-production.js and classify-wrong-show.js. Ship-check P1-C
// (2026-05-17): previously this file inlined `review.type === 'opera'` and
// scripts/lib/opera-prompt-context.js exported its own check; both did the
// same thing but could drift on the first time someone broadens opera
// detection (e.g. to non-Met houses).
const { isOperaShow, getOperaHouse } = require('../lib/opera-prompt-context');
const { getMarketLabel, isNonMetroMarket, getRegionalPromptContext, isTourMarket, getTourPromptContext, isUkTourVenue } = require('../lib/market-label');
// A renamed house is the same venue (BRO-4956: Rent at the Duke of York's,
// reviewed as the Tom Stoppard Theatre, was rejected as wrong_production).
const { otherVenueNames, buildParentBuildingNote } = require('../lib/venue-aliases');
const { isShortPartialReview } = require('../lib/scorable-text');
const { buildPriorRunsNote } = require('../lib/prior-runs-note');
const { buildSplitExcerptNote } = require('../lib/split-excerpt-note');
const { EXCERPT_FIELDS } = require('../lib/excerpt-fields');

// Every excerpt field the scorer can be shown, labelled by where it came from (BRO-10129). The first four keep their
// order so existing prompts do not change; the rest follow the shared list, so a new field can never be left out.
const EXCERPT_LABELS: Record<string, string> = {
  showScoreExcerpt: 'Show Score', dtliExcerpt: 'DTLI', bwwExcerpt: 'BWW', lboRoundupExcerpt: 'LBO Roundup',
  nycTheatreExcerpt: 'NYC Theatre', westEndTheatreExcerpt: 'West End Theatre', theatreReviewsExcerpt: 'theatre.reviews',
  theStageExcerpt: 'The Stage roundup', stagedoorExcerpt: 'Stagedoor', playbillVerdictExcerpt: 'Playbill Verdict',
  metaExcerpt: 'Review page headline and standfirst',
};
const EXCERPT_CONTEXT_LABELS: [string, string][] = Array.from(new Set<string>(['showScoreExcerpt', 'dtliExcerpt', 'bwwExcerpt', 'lboRoundupExcerpt', ...EXCERPT_FIELDS])) // excerpt-subset-ok: display order only, the full list follows
  .map(field => [field, EXCERPT_LABELS[field] || field]);
const EXACT_MATCH_FIELDS = new Set(['showScoreExcerpt', 'dtliExcerpt', 'bwwExcerpt']); // excerpt-subset-ok: the oldest fields' duplicate rule

// ========================================
// TYPES
// ========================================

export interface ReviewInputData {
  // Review metadata
  showId?: string;
  showTitle?: string;
  outletId?: string;
  outlet?: string;
  criticName?: string;
  publishDate?: string;

  // Show context (for cross-market detection)
  category?: string;   // 'broadway' | 'west-end' | 'off-broadway' | 'off-west-end'
  venue?: string;      // e.g. 'Lyric Theatre' or 'Broadhurst Theatre'
  type?: string;       // 'musical' | 'play' | 'special' | 'opera' — opera shows
                       // are stored as category='off-broadway' but framed
                       // separately so the wrong_show check doesn't reject
                       // opera reviews as "not theater"
  priorRuns?: Array<{ openingDate?: string; closingDate?: string; previewsStartDate?: string; venue?: string; note?: string }>;
                       // Declared earlier runs/tour legs of the SAME production.
                       // Without this the scoreability check rejects tour-venue
                       // reviews as wrong_production (The Car Man, 2026-08-02:
                       // 5 legit tour reviews rejected against Sadler's Wells).

  // Content tier ('complete' | 'truncated' | ...). getBestTextForScoring trusts a
  // 'complete' tier over the missing final punctuation a page footer causes (BRO-4804).
  contentTier?: string;
  isShortCompleteCopy?: boolean; // BRO-10439: isShortCompleteReview(reviewFile), set by the ensemble scorer
  source?: string;    // collector that wrote the file ('theatre-record' capsules, BRO-5227)
  // Multi-show split markers (BRO-6000): the text is one show's section of a joint article.
  multiShowSplitChild?: boolean;
  multiShowSplitParent?: boolean;

  // Text sources
  fullText?: string | null;
  bwwExcerpt?: string | null;
  dtliExcerpt?: string | null;
  showScoreExcerpt?: string | null;
  nycTheatreExcerpt?: string | null;
  lboRoundupExcerpt?: string | null;
  westEndTheatreExcerpt?: string | null;
  theatreReviewsExcerpt?: string | null;
  theStageExcerpt?: string | null;
  stagedoorExcerpt?: string | null;
  playbillVerdictExcerpt?: string | null;
  // Allow dynamic excerpt fields from EXCERPT_FIELDS
  [key: string]: any;

  // Aggregator thumbs
  bwwThumb?: string | null;
  dtliThumb?: string | null;

  // BWW editorial score (1-10, assigned by BWW staff)
  bwwScore?: number | null;

  // Original rating (if present)
  originalScore?: string | null;
  originalRating?: string | null;
}

export interface ScoringInput {
  text: string;
  context: string;
  textQuality: 'complete' | 'truncated' | 'corrupted' | 'excerpt-only';
  confidence: 'high' | 'medium' | 'low';
  reasoning: string;
  includesAggregatorContext: boolean;
  /** BRO-5318: curated excerpts were appended to a short fullText (text-quality 2A). */
  excerptsAppended?: boolean;
}

// ========================================
// HELPER FUNCTIONS
// ========================================

/**
 * Map thumbs to consistent format
 */
function normalizeThumb(thumb: string | null | undefined): 'Up' | 'Flat' | 'Down' | null {
  if (!thumb) return null;

  const thumbMap: Record<string, 'Up' | 'Flat' | 'Down'> = {
    'Up': 'Up',
    'Rave': 'Up',
    'Positive': 'Up',
    'Fresh': 'Up',
    'Flat': 'Flat',
    'Mixed': 'Flat',
    'Meh': 'Flat',
    'Down': 'Down',
    'Pan': 'Down',
    'Negative': 'Down',
    'Rotten': 'Down'
  };

  return thumbMap[thumb] || null;
}

/**
 * Get tier display name
 */
function getTierName(tier: number): string {
  switch (tier) {
    case 1: return 'Tier 1 (major publication)';
    case 2: return 'Tier 2 (notable outlet)';
    case 3: return 'Tier 3 (smaller outlet)';
    default: return 'Unknown tier';
  }
}

// ========================================
// MAIN FUNCTION
// ========================================

/**
 * Build rich context for LLM scoring
 *
 * For complete fullText: Uses just the text
 * For truncated/corrupted fullText: Adds aggregator context with caveat
 * For excerpt-only: Uses excerpts with appropriate framing
 */
/**
 * BRO-9045: a legacy web-search row's excerpt fields were invented by that step
 * (BRO-5081; 0 of 34 reachable pages contained them). getBestTextForScoring
 * already ignores them (BRO-5318); the prompt context below reads the same
 * fields separately, so blank them here once for every later read.
 */
export function withoutInventedExcerpts<T extends ReviewInputData>(review: T): T {
  const clean = withoutInventedText(review); // BRO-10533: also the copy stored as fullText, and rows another list names
  if (!isLegacyWebSearchOnly(review)) return clean;
  const copy: any = { ...clean };
  for (const { field } of textQuality.EXCERPT_FIELDS) copy[field] = null;
  return copy as T;
}

export function buildScoringInput(rawReview: ReviewInputData): ScoringInput {
  const review = withoutInventedExcerpts(rawReview);
  // Use text-quality module to find best text source
  const textResult = textQuality.getBestTextForScoring(review);

  // Early exit if no usable text
  if (!textResult.text || textResult.status === 'insufficient') {
    return {
      text: '',
      context: '',
      textQuality: 'excerpt-only',
      confidence: 'none' as any,
      reasoning: 'No usable text found',
      includesAggregatorContext: false
    };
  }

  // Determine text quality status
  let textQualityStatus: 'complete' | 'truncated' | 'corrupted' | 'excerpt-only';
  if (textResult.type === 'fullText') {
    textQualityStatus = textResult.status as 'complete' | 'truncated' | 'corrupted';
  } else {
    textQualityStatus = 'excerpt-only';
  }

  // Build context parts
  const contextParts: string[] = [];

  // 1. Metadata context
  if (review.outlet || review.outletId) {
    const tier = review.outletId ? getOutletTier(review.outletId) : 3;
    contextParts.push(`## Outlet: ${review.outlet || review.outletId} (${getTierName(tier)})`);
  }

  if (review.criticName) {
    contextParts.push(`Critic: ${review.criticName}`);
  }

  if (review.showTitle) {
    // Opera takes precedence over category — Met opera productions are stored
    // with category='off-broadway' but reviews legitimately describe opera, not
    // theater. Framing them as theater causes the ensemble's wrong_show gate
    // to reject every opera review as "not the specified venue/category".
    const isOpera = isOperaShow(review);
    // Market label comes from the shared table (scripts/lib/market-label.js) —
    // the old inline ternary ended in a bare `: 'Broadway'`, so regional
    // tryouts were announced to the model as Broadway productions and both
    // ensemble legs correctly rejected them as wrong_production (2026-07-30).
    // venue is passed so a UK regional house (RSC, Chichester) is not announced
    // as "Regional (US, outside New York)" — card #1405.
    const marketLabel = isOpera ? `Opera (${getOperaHouse(review).full})`
      : getMarketLabel(review.category, review.venue);
    // A tour's venue is "North American Tour", not a theater; the tour note
    // below says every stop counts (BRO-4211).
    const isTour = !isOpera && isTourMarket(review.category);
    // A UK tour is filed at its first theatre; naming it reads as "only this stop" (BRO-10023).
    const onTheRoad = isTour || (!isOpera && isNonMetroMarket(review.category) && isUkTourVenue(review.venue));
    const formerly = review.venue && !onTheRoad ? otherVenueNames(review.venue, review.category) : [];
    const venueInfo = review.venue && !onTheRoad
      ? ` at ${review.venue}${formerly.length ? ` (same building, also called ${formerly.join(' / ')})` : ''}`
      : '';
    contextParts.push(`Show: ${review.showTitle}${venueInfo} (${marketLabel})`);
    // A show filed at a stage inside a bigger building (The Maria / Young Vic,
    // Lyttelton / National Theatre): the critic names the building (BRO-6923).
    const buildingNote = review.venue && !onTheRoad ? buildParentBuildingNote(review.venue, review.category) : '';
    if (buildingNote) contextParts.push(`NOTE: ${buildingNote}.`);
    if (!isOpera && isNonMetroMarket(review.category)) {
      contextParts.push(getRegionalPromptContext(review.venue));
    }
    if (isTour) {
      contextParts.push(getTourPromptContext());
    }
    if (isOpera) {
      contextParts.push(`NOTE: This is an opera production at the ${getOperaHouse(review).full}. Reviews discussing opera, ${getOperaHouse(review).short === 'Met' ? 'the Met' : getOperaHouse(review).short}, conductors, sopranos/tenors/bass voices, libretto, arias, and musical performance ARE valid for this show — do NOT flag the review as wrong_show or wrong_production for being about opera at the ${getOperaHouse(review).short}.`);
    }
    // Note text lives in scripts/lib/prior-runs-note.js (pure, unit-tested; BRO-5299
    // added the return-engagement clause).
    const priorRunsNote = buildPriorRunsNote(review.priorRuns);
    if (priorRunsNote) {
      contextParts.push(priorRunsNote);
      if (review.publishDate) {
        contextParts.push(`Review published: ${review.publishDate}`);
      }
    }
  }

  // A section cut from a multi-show article loses the paragraphs its first
  // sentences refer back to (BRO-6000: an opening that advised against
  // another production's approach was read as a pan of this one). Say so once; every ensemble leg gets this context.
  const splitNote = buildSplitExcerptNote(review, review.showTitle);
  if (splitNote) contextParts.push(splitNote);

  // 2. Original rating (if present)
  const originalRating = review.originalRating || review.originalScore;
  if (originalRating) {
    contextParts.push(`\n## Original Rating: ${originalRating}`);
    contextParts.push('NOTE: The critic\'s own rating should heavily influence the bucket classification.');
  }

  // 3. Text quality warning (for non-complete texts)
  if (textQualityStatus !== 'complete') {
    contextParts.push(`\n## Text Quality Warning`);

    if (textQualityStatus === 'truncated') {
      contextParts.push('IMPORTANT: This review text appears to be TRUNCATED (cut off before the end).');
      contextParts.push('The critic\'s final verdict may be missing. Be cautious about assigning negative scores.');
      contextParts.push(`Assessment reason: ${textResult.reasoning}`);
    } else if (textQualityStatus === 'corrupted') {
      contextParts.push('IMPORTANT: This review text contains artifacts or corruption.');
      contextParts.push('Some content may be website navigation, photo credits, or other non-review text.');
      contextParts.push(`Assessment reason: ${textResult.reasoning}`);
    } else if (textQualityStatus === 'excerpt-only') {
      contextParts.push('IMPORTANT: Only curated excerpts are available (no full review text).');
      contextParts.push('These are selected quotes from the review and may not represent the full verdict.');

      // 2D: Count available unique excerpts for single-excerpt warning
      const availableExcerpts = textQuality.EXCERPT_FIELDS.map((ef: {field: string}) => (review as any)[ef.field])
        .filter((e: string) => e && e.length >= 30);
      const uniqueExcerpts = new Set(availableExcerpts);
      if (uniqueExcerpts.size === 1) {
        contextParts.push('\n## Single Excerpt Warning');
        contextParts.push('CAUTION: Only ONE excerpt is available from this review. A single curated quote may be cherry-picked and not representative of the overall review sentiment. If the excerpt sounds clearly positive, use the upper end of the bucket (80-84 for Positive). If mildly positive, use the lower end (70-74). Avoid defaulting to 77-78.');
      }
    }
  }

  // 4. Aggregator context (ONLY for non-complete texts)
  const includesAggregatorContext = textQualityStatus !== 'complete' &&
    !!(review.bwwThumb || review.dtliThumb || review.bwwScore != null || textQuality.EXCERPT_FIELDS.some((ef: {field: string}) => (review as any)[ef.field]));

  if (includesAggregatorContext) {
    contextParts.push(`\n## Aggregator Context (for reference only)`);
    contextParts.push('NOTE: Use this context to help identify the likely verdict, but make your own independent assessment based on the review text.');

    // Aggregator thumbs
    const bwwThumb = normalizeThumb(review.bwwThumb);
    const dtliThumb = normalizeThumb(review.dtliThumb);

    if (bwwThumb || dtliThumb || review.bwwScore != null) {
      const thumbsInfo: string[] = [];
      if (dtliThumb) thumbsInfo.push(`Did They Like It: ${dtliThumb}`);
      if (bwwThumb || review.bwwScore != null) {
        const bwwParts: string[] = [];
        if (bwwThumb) bwwParts.push(bwwThumb);
        if (review.bwwScore != null) bwwParts.push(`${review.bwwScore}/10`);
        thumbsInfo.push(`BroadwayWorld: ${bwwParts.join(', ')}`);
      }
      contextParts.push(`Aggregator verdicts: ${thumbsInfo.join(', ')}`);
    }

    // Additional excerpts (if we're not already using them as main text)
    if (textQualityStatus === 'truncated' || textQualityStatus === 'corrupted') {
      const excerpts: string[] = [];

      const shown: string[] = [];
      for (const [field, label] of EXCERPT_CONTEXT_LABELS) {
        const quote = (review as any)[field];
        if (!quote || quote === textResult.text || shown.includes(quote)) continue;
        // A quote that only repeats part of one already listed adds nothing (the three oldest fields keep their exact-match rule).
        if (!EXACT_MATCH_FIELDS.has(field) && shown.some(s => s.includes(quote))) continue;
        shown.push(quote);
        excerpts.push(`${label} excerpt: "${quote}"`);
      }

      if (excerpts.length > 0) {
        contextParts.push('\nAdditional curated excerpts from this review:');
        contextParts.push(excerpts.join('\n'));
      }
    }
  }

  // Determine confidence based on text quality
  let confidence: 'high' | 'medium' | 'low';
  if (textQualityStatus === 'complete') {
    confidence = 'high';
  } else if (textQualityStatus === 'excerpt-only' || (textQualityStatus === 'truncated' && includesAggregatorContext)) {
    confidence = 'medium';
  } else {
    confidence = 'low';
  }

  // 2D: Force low confidence for single-excerpt scoring
  if (textQualityStatus === 'excerpt-only') {
    const availableExcerpts = textQuality.EXCERPT_FIELDS.map((ef: {field: string}) => (review as any)[ef.field])
      .filter((e: string) => e && e.length >= 30);
    const uniqueExcerpts = new Set(availableExcerpts);
    if (uniqueExcerpts.size <= 1) {
      confidence = 'low';
    }
  }

  // 2E: Force low confidence for SHORT excerpt-only text (DoaS Apr 9-10 #14)
  // Even when multiple excerpts are present, if the actual text being scored is
  // a tiny aggregator fragment (<200 chars from a *Excerpt field), the score
  // is unreliable. Variety was scored 73/Positive from a 180-char BWW excerpt;
  // the full text was actually Mixed (66).
  if (textQualityStatus === 'excerpt-only' && textResult.text && textResult.text.length < 200) {
    confidence = 'low';
  }

  // 2F (BRO-5227): a short partial (300-999 chars, exempt from the body
  // gate) is always low confidence. A lede that happens to end on a full stop
  // is labelled 'complete' above and would otherwise score as 'high'.
  // BRO-10439: same for a short text tiered 'complete' (isShortCompleteReview, decided on the full record by the scorer).
  if (textResult.type === 'fullText' && (isShortPartialReview(review) || review.isShortCompleteCopy === true)) {
    confidence = 'low';
  }

  return {
    text: textResult.text,
    context: contextParts.join('\n'),
    textQuality: textQualityStatus,
    confidence,
    reasoning: textResult.reasoning,
    includesAggregatorContext,
    excerptsAppended: textResult.augmented === true
  };
}

/**
 * Build combined excerpts from multiple sources
 */
export function combineExcerpts(rawReview: ReviewInputData): string {
  const review = withoutInventedExcerpts(rawReview);
  const excerpts: string[] = [];

  for (const [field] of EXCERPT_CONTEXT_LABELS) {
    const quote = (review as any)[field];
    if (field !== 'metaExcerpt' && quote && !excerpts.includes(quote)) excerpts.push(quote);
  }

  return excerpts.join('\n\n');
}
