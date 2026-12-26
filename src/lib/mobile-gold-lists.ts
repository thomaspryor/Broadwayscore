/**
 * App feed for the native Gold Lists screens (BRO-9116 Phase 2):
 * public/data/gold/index.json + public/data/gold/<type>.json, written by
 * scripts/generate-mobile-collections.js AFTER scripts/compute-gold-lists.js
 * (prebuild.sh runs it later on the full path; the fast path reads the
 * committed data/gold-lists-computed.json).
 *
 * Entries come from the SAME pre-computed lists the /lists/<type>/all-time and
 * /lists/<type>/<season> pages map straight to rows (getComputedGoldList), in
 * that order, with the page's own rank (ties share one). Types are in the
 * /lists page's order (market, then venue tier). Seasons are keyed
 * "all-time", then "2025-26" style, newest first; the web URL spells a season
 * in full ("/lists/<type>/2025-2026").
 *
 * Rows are [id, title, img, score, rank, note]. score is the CriticScore on the
 * critic lists and null on the others (an audience grade, a gross or a
 * capacity is not a score); note is the value the web row's badge shows on
 * those lists ("Audience grade A+", "$487,643 Gross/Perf", "103.0% Avg
 * Capacity") and the web row's date line on the critic lists.
 */
import {
  GOLD_LIST_MAP,
  getListTypesForVenueTier,
  getVenueTiersForMarket,
  type GoldListMarket,
  type GoldListType,
} from '@/config/gold-lists';
import { getAudienceGrade } from './audience-grade-utils';
import { formatClosingLabel } from './closing-label';
import { formatGoldListDate } from '@/components/gold-list/GoldListCards';
import type { ComputedGoldListEntry } from './data-gold-list-badges';

/** Bump when a file's shape changes; the app rejects versions it does not know. */
export const GOLD_MOBILE_VERSION = 1;
export const GOLD_ALL_TIME = 'all-time';

/** [id, title, img, score, rank, note] */
export type GoldRow = [string, string, string | null, number | null, number, string | null];

export interface GoldIndex {
  v: number;
  generatedAt: string;
  types: Array<{ type: string; title: string; seasons: string[] }>;
}

export interface GoldTypeFile {
  v: number;
  generatedAt: string;
  type: string;
  title: string;
  seasons: Record<string, GoldRow[]>;
}

/** The /lists page's order: New York then London, each venue tier's types in turn. */
export function goldTypeOrder(markets: GoldListMarket[] = ['new-york', 'london']): GoldListType[] {
  const out: GoldListType[] = [];
  for (const market of markets) {
    for (const tier of getVenueTiersForMarket(market)) {
      for (const t of getListTypesForVenueTier(tier)) if (!out.includes(t)) out.push(t);
    }
  }
  return out;
}

/** "2025-2026" -> "2025-26"; "all-time" unchanged. */
export function goldSeasonKey(season: string): string {
  const m = /^(\d{4})-(\d{4})$/.exec(season);
  return m ? `${m[1]}-${m[2].slice(2)}` : season;
}

/** The date line under the title on /lists/<type>/<season> rows. */
export function goldDateNote(entry: ComputedGoldListEntry, closingExtensionCount?: number | null): string | null {
  if ((entry.status === 'previews' || entry.status === 'upcoming') && entry.openingDate) return `Opens ${formatGoldListDate(entry.openingDate)}`;
  if (entry.closingDate) {
    const closing = entry.status === 'closed'
      ? `Closed ${formatGoldListDate(entry.closingDate)}`
      : formatClosingLabel({ closingDate: entry.closingDate, closingExtensionCount: closingExtensionCount ?? undefined }, formatGoldListDate(entry.closingDate));
    return entry.openingDate ? `${closing} · Opened ${formatGoldListDate(entry.openingDate)}` : closing;
  }
  if (entry.openingDate) return `Opened ${formatGoldListDate(entry.openingDate)}`;
  return entry.venue || null;
}

export interface GoldRowDeps {
  /** Maps an image path to the URL the app loads (the generator adds ?v=). */
  imagePath?: (p: string) => string;
  /** The show's closing extension count (the page reads it from getShowById for the closing label). */
  closingExtensionCountFor?: (showId: string) => number | null | undefined;
}

export function goldRow(type: GoldListType, entry: ComputedGoldListEntry, deps: GoldRowDeps = {}): GoldRow {
  const img = entry.thumbnail ? (deps.imagePath ? deps.imagePath(entry.thumbnail) : entry.thumbnail) : null;
  const value = typeof entry.value === 'number' && Number.isFinite(entry.value) ? entry.value : null;
  let score: number | null = null;
  let note: string | null;
  if (type.startsWith('critical-gold')) {
    // TBD on the web season page while the show is in previews or not yet open.
    const preOpen = entry.status === 'previews' || entry.status === 'upcoming';
    score = value === null || preOpen ? null : Math.round(value);
    note = goldDateNote(entry, deps.closingExtensionCountFor?.(entry.showId));
  } else if (type.startsWith('audience-gold')) {
    note = value === null ? null : `Audience grade ${getAudienceGrade(value).grade}`;
  } else {
    note = entry.displayValue ? `${entry.displayValue} ${GOLD_LIST_MAP[type].metricLabel}` : null;
  }
  return [entry.showId, entry.title, img, score, entry.rank, note];
}

export interface GoldInput extends GoldRowDeps {
  generatedAt: string;
  /** getComputedGoldList */
  listFor: (type: string, season: string) => ComputedGoldListEntry[];
  /** getSeasonsForList: the type's seasons, newest first, without all-time */
  seasonsFor: (type: string) => string[];
  types?: GoldListType[];
}

export interface GoldBuild {
  index: GoldIndex;
  files: Map<string, GoldTypeFile>;
}

export function buildGoldListsMobile(input: GoldInput): GoldBuild {
  const files = new Map<string, GoldTypeFile>();
  const types: GoldIndex['types'] = [];
  for (const type of input.types ?? goldTypeOrder()) {
    const config = GOLD_LIST_MAP[type];
    if (!config) continue;
    const seasons: Record<string, GoldRow[]> = {};
    for (const season of [GOLD_ALL_TIME, ...input.seasonsFor(type)]) {
      const entries = input.listFor(type, season);
      // The all-time page renders even when empty; season pages exist only for seasons with data.
      if (season !== GOLD_ALL_TIME && entries.length === 0) continue;
      seasons[goldSeasonKey(season)] = entries.map((e) => goldRow(type, e, input));
    }
    files.set(type, { v: GOLD_MOBILE_VERSION, generatedAt: input.generatedAt, type, title: config.title, seasons });
    types.push({ type, title: config.title, seasons: Object.keys(seasons) });
  }
  return { index: { v: GOLD_MOBILE_VERSION, generatedAt: input.generatedAt, types }, files };
}
