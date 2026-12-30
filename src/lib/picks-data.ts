import { getAllLondonShows, getAllShows, getBroadwayShows, getOffBroadwayShows } from '@/lib/data-core';
import { getAudienceBuzz, hasEnoughAudienceReviews, hasFullConfidenceAudienceReviews } from '@/lib/data-audience';
import { getClosingExtensionCount } from '@/lib/closing-label';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { getMarketDate } from '@/lib/date-utils';
import { belongsOnWestEndListing } from '@/lib/genre';
import { addDays } from '@/lib/whats-playing';
import { MIN_DAYS_LEFT, type PastShow, type PickCity, type PickShow, type PicksCityFile } from '@/lib/picks';
import { chooseAnchors, LONDON, NY, titleKey } from '../../scripts/lib/taste-matches';
import { versionedImagePath } from '../../scripts/lib/versioned-image-path';
import tasteMatches from '../../data/taste-matches.json';

/** Only shows the critics liked are worth suggesting. */
const MIN_SCORE = 70;
/** How many of the best known titles can be found by search on the first-visit screen. */
export const SEARCHABLE = 320;
/** Posters offered there before anyone searches. */
const STARTERS = 24;
/** An unreviewed audience side counts as an average one. */
const TYPICAL_AUDIENCE = 82;

/** A score from a handful of critics moves toward this one in the order, as if this many more had given it. The page shows the real score. */
const TYPICAL_CRITICS = 76;
const TYPICAL_REVIEWS = 4;
const rankedCritics = (score: number, reviews: number) => (score * reviews + TYPICAL_CRITICS * TYPICAL_REVIEWS) / (reviews + TYPICAL_REVIEWS);

const matches = (tasteMatches as unknown as { shows: Record<string, { m: { t: string; s: number; why: string }[] }> }).shows;
const posterOf = (s: { images?: { poster?: string; thumbnail?: string } }) => {
  const p = s.images?.poster || s.images?.thumbnail;
  return p ? versionedImagePath(p) : undefined;
};

/**
 * One city's file for "Picked for you" (BRO-10298), written to
 * public/data/picks/<city>.json by scripts/generate-mobile-collections.js and
 * read by /my-shows/picks, the home page row and the iPhone app.
 */
export function buildPicksCityFile(city: PickCity, generatedAt = new Date().toISOString(), searchable = SEARCHABLE): PicksCityFile {
  const all = getAllShows();
  const productions = new Map<string, typeof all>();
  for (const s of all) {
    const key = titleKey(s.title);
    if (key) productions.set(key, [...(productions.get(key) ?? []), s]);
  }

  // A small audience sample still shows its grade, but never moves the order.
  const audience = (id: string) => {
    const buzz = getAudienceBuzz(id);
    if (!buzz || buzz.combinedScore == null) return { shown: null, ranked: TYPICAL_AUDIENCE };
    return {
      shown: hasEnoughAudienceReviews(buzz) ? buzz.combinedScore : null,
      ranked: hasFullConfidenceAudienceReviews(buzz) ? buzz.combinedScore : TYPICAL_AUDIENCE,
    };
  };
  // Closing too soon to suggest (picks.ts drops these too, but only after one production has stood in for the rest).
  const lastDay = addDays(getMarketDate(city === 'london' ? 'west-end' : 'broadway'), MIN_DAYS_LEFT);
  // London's parties, circus and concerts have their own section on the site, so they are not theater picks here either.
  const running = (city === 'london' ? getAllLondonShows().filter(belongsOnWestEndListing) : [...getBroadwayShows(), ...getOffBroadwayShows()])
    .filter((s) => (s.status === 'open' || s.status === 'previews') && displaysCriticScore(s) && (s.criticScore?.score ?? 0) >= MIN_SCORE && !(s.closingDate && s.closingDate < lastDay))
    .map((s) => {
      const heard = audience(s.id);
      // Critics and audiences count the same.
      return { s, heard, order: rankedCritics(s.criticScore!.score!, s.criticScore!.reviewCount ?? 0) + heard.ranked };
    })
    .sort((a, b) => b.order - a.order || a.s.title.localeCompare(b.s.title));

  // The best known titles, plus any older title a running show is matched with.
  const known = chooseAnchors(all, Object.fromEntries(all.map((s) => [s.id, getAudienceBuzz(s.id)])), searchable);
  const keys = known.map((a) => a.key);
  const matchedKeys = new Set(running.flatMap(({ s }) => (matches[s.id]?.m ?? []).map((m) => titleKey(m.t))));
  for (const key of matchedKeys) if (!keys.includes(key) && productions.has(key)) keys.push(key);

  const local = new Set<string>(city === 'london' ? LONDON : NY);
  let starters = 0;
  const past: PastShow[] = keys.map((key) => {
    const list = productions.get(key)!;
    const here = list.filter((s) => local.has(s.category ?? 'broadway'));
    const face = here.find(posterOf) ?? list.find(posterOf);
    // A tap has to lead somewhere, and the poster has to be one this city saw.
    const starter = starters < STARTERS && matchedKeys.has(key) && here.some(posterOf);
    if (starter) starters++;
    return { title: list.reduce((a, b) => (b.title.length < a.length ? b.title : a), list[0].title), ids: list.map((s) => s.id), here: here.map((s) => s.id), poster: face && posterOf(face), ...(starter ? { starter: true as const } : {}) };
  });

  const index = new Map(keys.map((k, i) => [k, i]));
  const listed = new Set<string>();
  const shows: PickShow[] = [];
  for (const { s, heard } of running) {
    const key = titleKey(s.title);
    if (listed.has(key)) continue; // two running productions of one title: the better one stands for both
    listed.add(key);
    const same = productions.get(key)!.filter((x) => x.id !== s.id).map((x) => x.id);
    shows.push({
      id: s.id,
      ...(same.length ? { same } : {}),
      slug: s.slug,
      title: s.title,
      venue: s.venue,
      poster: posterOf(s),
      thumbnail: s.images?.thumbnail && versionedImagePath(s.images.thumbnail),
      ...(s.isRevival ? { revival: true as const } : {}),
      genre: s.genre || undefined,
      ...(s.offOffBroadway ? { offOff: true as const } : {}),
      category: s.category ?? 'broadway',
      type: s.type,
      status: s.status,
      openingDate: s.openingDate || undefined,
      closingDate: s.closingDate || undefined,
      closingExtensionCount: getClosingExtensionCount(s) || undefined,
      score: s.criticScore!.score!,
      reviewCount: s.criticScore!.reviewCount ?? 0,
      t12: (s.criticScore!.tier1Count ?? 0) + (s.criticScore!.tier2Count ?? 0),
      audience: heard.shown ?? undefined,
      m: (matches[s.id]?.m ?? []).filter((m) => index.has(titleKey(m.t))).map((m) => [index.get(titleKey(m.t))!, m.s, m.why]),
    });
  }
  return { v: 1, generatedAt, city, shows, past };
}
