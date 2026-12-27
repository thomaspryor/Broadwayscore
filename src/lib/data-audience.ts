// Audience Buzz data module — imports ~4.4MB of JSON.
// WARNING: Client components ('use client') must NEVER import from this file.
// Use '@/lib/audience-grade-utils' for pure grade/score functions instead.

import type { AudienceBuzzDesignation, AudienceBuzzData } from './data-types';
import audienceBuzzData from '../../data/audience-buzz.json';
import showsData from '../../data/shows.json';
import { partitionShowRows } from '../../scripts/lib/show-row-guard';
import showScoreUrlsData from '../../data/show-score-urls.json';
import { isBroadwayComMarket, isRedditMarket, calculateCombinedScore, getDesignation } from '../../scripts/lib/audience-weighting';

// Re-export pure functions from lightweight module for backward compat
export { getAudienceGrade, getAudienceGradeClasses, getTotalAudienceReviews, hasEnoughAudienceReviews, hasFullConfidenceAudienceReviews, MIN_AUDIENCE_REVIEWS, FULL_CONFIDENCE_AUDIENCE_REVIEWS } from './audience-grade-utils';

interface AudienceBuzzFile {
  _meta: {
    lastUpdated: string;
    sources: string[];
    designationThresholds: Record<string, string>;
    notes: string;
  };
  shows: Record<string, AudienceBuzzData>;
}

const audienceBuzzRaw = audienceBuzzData as unknown as AudienceBuzzFile;
const rawShows = partitionShowRows(showsData.shows).valid as Array<{ id: string; slug: string; category?: string; status?: string; closingDate?: string | null; previewsStartDate?: string | null; openingDate?: string | null; transferOf?: string | null }>;
const showScoreUrls = (showScoreUrlsData as Record<string, unknown>).shows as Record<string, string> | undefined;

/**
 * Drop suppressed sources (generic-title Reddit contamination, flagged by
 * neutralize-contaminated-reddit-buzz.js) from a buzz entry. combinedScore is
 * already recomputed without them, but the source object lingers — so any
 * consumer that iterates sources (grade tiles, review-count totals, the
 * sortable table's per-source columns) would otherwise still count/show the
 * inflated Reddit numbers. Excluding them once here keeps every reader
 * consistent with the score. Clones only when a suppressed source exists.
 */
function stripSuppressedSources(buzz: AudienceBuzzData): AudienceBuzzData {
  const sources = buzz.sources || {};
  if (!Object.values(sources).some(s => s?.suppressed)) return buzz;
  const clean: Record<string, typeof sources[string]> = {};
  for (const [key, data] of Object.entries(sources)) {
    if (data?.suppressed) continue;
    clean[key] = data;
  }
  // Defense in depth: neutralize/recalculate already null the combinedScore
  // when suppression leaves no scoreable source, but if that pipeline ever
  // drifts (suppressed flag written without the recompute), a lingering
  // non-null score would render a grade with zero visible sources behind it.
  // Force it to null here so score and sources can never disagree.
  const hasScoreable = Object.values(clean).some(s => s && s.score != null);
  if (!hasScoreable) {
    return { ...buzz, sources: clean, combinedScore: null as unknown as number, designation: null as unknown as AudienceBuzzDesignation };
  }
  return { ...buzz, sources: clean };
}

/**
 * Drop sources that can only be another market's data: Broadway.com on a
 * tour, regional or London show, Reddit on a tour (isBroadwayComMarket /
 * isRedditMarket, shared with the scrapers and the blend). The scrape step can
 * re-merge them into the file after the recompute nulls the grade, which left
 * the Broadway run's review counts behind the tour's audience tiles (BRO-4601).
 */
function stripWrongMarketSources(buzz: AudienceBuzzData, category: string | undefined): AudienceBuzzData {
  const sources = buzz.sources || {};
  const drop = (key: string) => (key === 'broadwayCom' && !isBroadwayComMarket(category)) || (key === 'reddit' && !isRedditMarket(category));
  if (!Object.keys(sources).some(k => sources[k] && drop(k))) return buzz;
  const clean: Record<string, typeof sources[string]> = {};
  for (const [key, data] of Object.entries(sources)) if (!drop(key)) clean[key] = data;
  // The stored combinedScore was blended from the dropped sources: recompute.
  const { score } = calculateCombinedScore(clean, { ...buzz.showInfo, category });
  return {
    ...buzz,
    sources: clean,
    combinedScore: score as unknown as number,
    designation: (score == null ? null : getDesignation(score)) as unknown as AudienceBuzzDesignation,
  };
}

export interface AudienceShowInfo { category?: string; status?: string; closingDate?: string | null; previewsStartDate?: string | null; openingDate?: string | null; transferOf?: string | null }

/**
 * One show's raw audience-buzz.json entry as every reader sees it. Pure: the
 * module-load map below and show-refresh (BRO-8056, which carries the raw
 * entry in a show's slice) both call it, so an overlay render matches the build.
 */
export function normalizeAudienceBuzz(buzz: AudienceBuzzData, showInfo: AudienceShowInfo | undefined): AudienceBuzzData {
  return stripSuppressedSources(stripWrongMarketSources({ ...buzz, showInfo } as AudienceBuzzData, showInfo?.category));
}

// Normalize once at module load so every accessor sees clean sources.
const showInfoById = new Map(rawShows.map(({ id, category, status, closingDate, previewsStartDate, openingDate, transferOf }) => [id, { category, status, closingDate, previewsStartDate, openingDate, transferOf }]));
const normalizedShows: Record<string, AudienceBuzzData> = {};
for (const [id, buzz] of Object.entries(audienceBuzzRaw.shows)) {
  normalizedShows[id] = normalizeAudienceBuzz(buzz, showInfoById.get(id));
}
const audienceBuzz: AudienceBuzzFile = { ...audienceBuzzRaw, shows: normalizedShows };

/**
 * Get audience buzz data for a specific show by ID
 */
export function getAudienceBuzz(showId: string): AudienceBuzzData | undefined {
  return audienceBuzz.shows[showId];
}

/**
 * Get audience buzz by slug (looks up show ID first)
 */
export function getAudienceBuzzBySlug(slug: string): AudienceBuzzData | undefined {
  const show = rawShows.find(s => s.slug === slug);
  if (!show) return undefined;
  return audienceBuzz.shows[show.id];
}

/**
 * Get all shows sorted by audience buzz score
 */
export function getShowsByAudienceBuzz(limit = 10): Array<{ showId: string; data: AudienceBuzzData }> {
  const results: Array<{ showId: string; data: AudienceBuzzData }> = [];

  for (const [showId, data] of Object.entries(audienceBuzz.shows)) {
    results.push({ showId, data });
  }

  return results
    .sort((a, b) => b.data.combinedScore - a.data.combinedScore)
    .slice(0, limit);
}

/**
 * Get audience buzz designation color class
 * @deprecated Use getAudienceGradeClasses instead
 */
export function getAudienceBuzzColor(designation: AudienceBuzzDesignation): {
  bgClass: string;
  textClass: string;
  borderClass: string;
} {
  switch (designation) {
    case 'Loving':
      return {
        bgClass: 'bg-gradient-to-r from-rose-500/20 to-pink-500/20',
        textClass: 'text-rose-400',
        borderClass: 'border-rose-500/30',
      };
    case 'Liking':
      return {
        bgClass: 'bg-emerald-500/15',
        textClass: 'text-emerald-400',
        borderClass: 'border-emerald-500/25',
      };
    case 'Shrugging':
      return {
        bgClass: 'bg-amber-500/15',
        textClass: 'text-amber-400',
        borderClass: 'border-amber-500/25',
      };
    case 'Disliking':
      return {
        bgClass: 'bg-red-500/15',
        textClass: 'text-red-400',
        borderClass: 'border-red-500/25',
      };
    case 'Loathing':
      return {
        bgClass: 'bg-gray-500/15',
        textClass: 'text-gray-400',
        borderClass: 'border-white/10',
      };
  }
}

/**
 * Get the correct Show Score URL for a show (from show-score-urls.json lookup)
 */
export function getShowScoreUrl(showId: string): string | undefined {
  return showScoreUrls?.[showId] || undefined;
}

/**
 * Get the audience review page URL for a platform.
 * Returns stored URL from audience-buzz.json (populated by scrapers/backfill).
 * Show Score uses a separate curated URL map.
 */
export function getAudiencePlatformUrl(
  sourceKey: string,
  showId: string,
  _showTitle: string,
): string | undefined {
  return audiencePlatformUrlFrom(sourceKey, showId, audienceBuzz.shows[showId]);
}

/**
 * Same as getAudiencePlatformUrl, but reads the buzz the caller already has
 * (BRO-8056: a show page passes getShowForRender().audienceBuzz so the links
 * come from the same data as the rest of the page).
 */
export function audiencePlatformUrlFrom(
  sourceKey: string,
  showId: string,
  buzz: AudienceBuzzData | undefined,
): string | undefined {
  // Show Score uses curated URL map
  if (sourceKey === 'showScore') {
    return getShowScoreUrl(showId);
  }
  // Use scraper-stored URL (no fallback generation — avoids 404s)
  const sourceData = buzz?.sources?.[sourceKey];
  return sourceData?.url || undefined;
}

/**
 * Get audience buzz data last updated timestamp
 */
export function getAudienceBuzzLastUpdated(): string {
  return audienceBuzz._meta.lastUpdated;
}
