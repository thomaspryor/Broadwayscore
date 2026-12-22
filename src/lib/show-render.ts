// BRO-8056 phase 1b-iii: the one place a show page gets ITS show's data.
//
// The page body, generateMetadata, JSON-LD and reviews.json read the show,
// its critic consensus and its audience buzz from getShowForRender(), never
// from data-core / data-consensus / data-audience directly. eslint
// no-restricted-imports under src/app/show/** and src/components/show-page/**
// blocks the direct getters (getShowBySlug, getCriticConsensus,
// getAudienceBuzz*), at any relative depth and through the @/lib/data barrel. Today it returns the build's values (rev 'base'); the
// show-refresh reader (phase 2) swaps in a published slice here, so every
// surface of the page changes together or not at all.
//
// Lookups of OTHER shows (related shows, tour parent, transfers) stay on
// data-core: they are not this show's data.
//
// Known gaps the lint rule cannot see, to close in phase 2 before a slice can
// differ from the build: getShowRanks(show.id) reads every show's audience
// buzz to rank this one, getShowLastUpdated(show.id) reads the build's
// timestamps, and page.tsx's audience platform links call
// getAudiencePlatformUrl (module map); switch them to
// audiencePlatformUrlFrom(k, id, render.audienceBuzz), which matches it for
// all 3444 shows with buzz today (544 links, 0 differences). Both still reflect the build while the rest of the page could
// reflect a slice; phase 2 must take them from the slice (or accept and
// document the lag) before the reader is switched on.
import { cache } from 'react';
// '@/lib/...' specifiers, not './...': tests stub '@/lib/data-core' by that exact
// id (Module._load in show-og-poster-layout / live-in-hd tests), and a relative
// import would bypass the stub.
import { getShowBySlug, getBroadwayShows, getOffBroadwayShows, withVerifiedVenueAddress, withOffOffBroadway, type ComputedShow } from '@/lib/data-core';
import { withTodayTixTicketLinks } from '@/lib/data-tour-schedule';
import { getCriticConsensus, normalizeCriticConsensus } from '@/lib/data-consensus';
import { getAudienceBuzz, normalizeAudienceBuzz } from '@/lib/data-audience';
import type { AudienceBuzzData, CriticConsensus } from '@/lib/data-types';
import { computeOneShow } from '@/lib/compute-one-show';
import { isShowScoreTBD } from '@/lib/show-score-tbd';
import { versionedImagePath } from '@/lib/versioned-image-path';
import type { RawShow, RawReview, RawAudience, RawBuzzThread } from '@/lib/engine';
import { REV_BASE, REV_BASE_ERROR, showRefreshEnabled, type PublishedSlice, type RefreshDecision, type ListOverlayDecision } from '@/lib/show-refresh-core';

/* eslint-disable-next-line @typescript-eslint/no-require-imports */
const { coverageInputsFromSlice } = require('../../scripts/lib/show-refresh/slice') as {
  coverageInputsFromSlice(slice: PublishedSlice): Parameters<typeof computeOneShow>[2]['coverageFloorInputs'];
};

/** Marker value of a render that used the build's data (no published slice). */
export const BASE_REV = REV_BASE;
export { REV_BASE_ERROR };

export interface ShowRender {
  show: ComputedShow;
  consensus: CriticConsensus | undefined;
  audienceBuzz: AudienceBuzzData | undefined;
  /**
   * The page's refresh marker (plan row 10, R7): 'base' (the build's data on
   * purpose), 'base-error' (the build's data because the store or slice could
   * not be trusted; the publisher re-queues it), or the slice hash rendered.
   */
  rev: string;
}

function baselineRender(slug: string, rev: string = REV_BASE): ShowRender | null {
  const show = getShowBySlug(slug);
  if (!show) return null;
  return {
    show,
    consensus: getCriticConsensus(show.id),
    audienceBuzz: getAudienceBuzz(show.id),
    rev,
  };
}

/**
 * The render for a published slice, computed exactly as the build computes a
 * show (computeOneShow), with the build's instant as the clock (plan row 6) so
 * an unchanged slice renders like the build. Null => use the build: the show
 * would be TBD or score-less (held shows are never refreshed).
 */
export function renderFromSlice(slice: PublishedSlice, buildInstant: number, rev: string): ShowRender | null {
  const show = withTodayTixTicketLinks(withOffOffBroadway(withVerifiedVenueAddress(computeOneShow(slice.row as unknown as RawShow, slice.reviews as RawReview[], {
    blogReviews: slice.blogReviews as RawReview[],
    audience: slice.audience as RawAudience[],
    buzz: slice.buzz as RawBuzzThread[],
    coverageFloorInputs: coverageInputsFromSlice(slice),
    versionImage: versionedImagePath,
    now: buildInstant,
  }))), new Date(buildInstant).toISOString().slice(0, 10));
  // Stricter than the build's held rule (computeShowTBD): a slice that yields no
  // score at all also renders the build.
  if (isShowScoreTBD(show, buildInstant)) return null;
  const { category, status, closingDate, previewsStartDate, openingDate, transferOf } = slice.row as unknown as { category: string; status: string; closingDate?: string | null; previewsStartDate?: string | null; openingDate?: string | null; transferOf?: string | null };
  return {
    show,
    consensus: normalizeCriticConsensus(slice.consensus as CriticConsensus | null),
    audienceBuzz: slice.audienceBuzz
      ? normalizeAudienceBuzz(slice.audienceBuzz as AudienceBuzzData, { category, status, closingDate, previewsStartDate, openingDate, transferOf } as Parameters<typeof normalizeAudienceBuzz>[1])
      : undefined,
    rev,
  };
}

/** Pure: a reader decision -> this request's render. Exported for tests. */
export function renderForDecision(slug: string, decision: RefreshDecision, buildInstant: number | null): ShowRender | null {
  if (!('slice' in decision) || buildInstant == null) return baselineRender(slug, decision.rev);
  try {
    return renderFromSlice(decision.slice, buildInstant, decision.rev) ?? baselineRender(slug, REV_BASE);
  } catch {
    return baselineRender(slug, REV_BASE_ERROR);
  }
}

/**
 * This show's data for one render. Cached per request, so metadata, body and
 * JSON-LD of the same request can never see two different versions. With the
 * reader off (SHOW_REFRESH_READER unset) it resolves to the build's data
 * without touching the store.
 */
export const getShowForRender = cache(async (slug: string): Promise<ShowRender | null> => {
  // BRO-9787: made-up "unusual state" shows for /dev/show-states, on `next dev`
  // only. The literal NODE_ENV test lets the production build drop this branch
  // and never bundle the fixtures (scripts/check-dev-only-routes.js checks).
  if (process.env.NODE_ENV === 'development' && slug.startsWith('dev-state-')) {
    const { devStateRender } = await import('@/lib/dev-show-states/render');
    const devRender = devStateRender(slug);
    if (devRender) return devRender; // no such made-up state: read the slug normally
  }
  // Loaded lazily: show-refresh.ts is server-only and reads the manifest.
  if (!showRefreshEnabled()) return baselineRender(slug);
  try {
    const { readShowRefresh, buildManifest } = await import('@/lib/show-refresh');
    const decision = await readShowRefresh(slug);
    return renderForDecision(slug, decision, buildManifest()?.buildInstant ?? null);
  } catch {
    // Reader module failed to load or threw: never 5xx, render the build.
    return baselineRender(slug, REV_BASE_ERROR);
  }
});

/** A degraded list read: thrown so ISR keeps the page's last good copy instead of caching build data for a day. */
export class ListOverlayDegraded extends Error {
  constructor(reason: string) { super(`show-refresh list overlay degraded: ${reason}`); this.name = 'ListOverlayDegraded'; }
}

/**
 * Pure: a list decision -> replacement shows keyed by id, computed exactly as
 * the show page computes them (renderFromSlice). A slice that renders TBD or
 * score-less keeps the build's show (no entry). Throws ListOverlayDegraded on
 * 'degraded' or when a slice fails to compute. Exported for tests.
 */
export function overlayForDecision(decision: ListOverlayDecision, buildInstant: number | null): Map<string, ComputedShow> {
  const out = new Map<string, ComputedShow>();
  if (decision.kind === 'build') return out;
  if (decision.kind === 'degraded') throw new ListOverlayDegraded(decision.reason);
  if (buildInstant == null) throw new ListOverlayDegraded('no build instant');
  for (const [id, { hash, slice }] of decision.slices) {
    let r: ShowRender | null;
    try { r = renderFromSlice(slice, buildInstant, hash); } catch (e) { throw new ListOverlayDegraded(`${id}: ${e instanceof Error ? e.message : String(e)}`); }
    if (r) out.set(id, r.show);
  }
  return out;
}

/** Pure: the build's list with overlay shows swapped in by id. Same array back when nothing changes. */
export function applyOverlay<T extends { id: string }>(shows: T[], overlay: Map<string, T>): T[] {
  if (!overlay.size || !shows.some(s => overlay.has(s.id))) return shows;
  return shows.map(s => overlay.get(s.id) ?? s);
}

/**
 * The published shows a list page (homepage, rankings, browse) shows instead
 * of the build's, cached per request so every list on one page agrees and
 * shares one object per show (RSC dedupe). Empty with the reader off (zero
 * store reads, build phase included). THROWS ListOverlayDegraded when the
 * store could not be trusted: the page must fail this render so ISR keeps
 * its last good copy (a fresh deploy's prerender is always there).
 */
export const getListOverlay = cache(async (): Promise<Map<string, ComputedShow>> => {
  if (!showRefreshEnabled()) return new Map();
  const { readListOverlay, buildManifest } = await import('@/lib/show-refresh');
  // Only the shows the homepage can list (Broadway + Off-Broadway candidates).
  const only = new Set([...getBroadwayShows(), ...getOffBroadwayShows()].map(s => s.id));
  return overlayForDecision(await readListOverlay(only), buildManifest()?.buildInstant ?? null);
});
