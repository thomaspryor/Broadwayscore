// Lottery & Rush data module
// Imports: lottery-rush.json (~3 KB) + shows.json (~1.3 MB for slug→id lookup)

import type { ShowLotteryRush } from './data-types';
import lotteryRushData from '../../data/lottery-rush.json';
import showsData from '../../data/shows.json';
import { partitionShowRows } from '../../scripts/lib/show-row-guard';
import { dropOnlineTwin, programLabel } from '../../scripts/lib/special-lottery';
import { ticketPolicyCheckedAt } from './lottery-rush-freshness';

interface LotteryRushFile {
  lastUpdated: string;
  /** Last successful scrape, stamped even when no policy changed (BRO-5261). */
  lastCheckedAt?: string;
  source: string;
  shows: Record<string, ShowLotteryRush>;
}

/** Ticket options the pages can show. An option scraped without a usable price
 *  rendered as a bare "$" on the lottery/rush card (the-rocky-horror-show-2026
 *  studentRush, BRO-6851), so it is dropped here, once, for every reader. */
const PRICED_OPTION_KEYS = ['lottery', 'rush', 'digitalRush', 'studentRush', 'standingRoom', 'specialLottery'] as const;
export function dropUnpricedOptions(entry: ShowLotteryRush): ShowLotteryRush {
  const out = { ...entry } as Record<string, unknown>;
  for (const key of PRICED_OPTION_KEYS) {
    const opt = out[key] as { price?: unknown } | null | undefined;
    if (opt && !(typeof opt.price === 'number' && Number.isFinite(opt.price) && opt.price > 0)) out[key] = null;
  }
  return out as unknown as ShowLotteryRush;
}

/** Load-time safety net (BRO-6862): the bwayrush scraper used to write a raw
 *  `special` ({name, price}); the card only reads `specialLottery`. The scraper
 *  and data now map it, this keeps any stray row visible. */
export function mapLegacySpecial(entry: ShowLotteryRush): ShowLotteryRush {
  const legacy = (entry as unknown as { special?: { name?: string; price?: number } }).special;
  if (legacy && !entry.specialLottery && legacy.name && typeof legacy.price === 'number') {
    return { ...entry, specialLottery: { name: legacy.name, platform: '', url: '', price: legacy.price, instructions: '' } };
  }
  return entry;
}

/** A TodayTix page scraped under another name ("show website") lost its label
 *  and its commission: links are recognised by platform name (BRO-9845). */
export function nameTodayTixOptions(entry: ShowLotteryRush): ShowLotteryRush {
  const out = { ...entry } as Record<string, unknown>;
  for (const key of PRICED_OPTION_KEYS) {
    const opt = out[key] as { url?: string; platform?: string } | null | undefined;
    if (opt?.url && /^https?:\/\/([a-z0-9-]+\.)*todaytix\.com\//i.test(opt.url)) out[key] = { ...opt, platform: 'TodayTix' };
  }
  return out as unknown as ShowLotteryRush;
}

/** Every reader prints the price beside the name, so the name drops its own. */
export function labelSpecial(entry: ShowLotteryRush): ShowLotteryRush {
  const sl = entry.specialLottery;
  return sl ? { ...entry, specialLottery: { ...sl, name: programLabel(sl.name) } } : entry;
}

const lotteryRushRaw = lotteryRushData as unknown as LotteryRushFile;
const lotteryRush: LotteryRushFile = {
  ...lotteryRushRaw,
  shows: Object.fromEntries(Object.entries(lotteryRushRaw.shows).map(([id, e]) => [id, labelSpecial(dropOnlineTwin(nameTodayTixOptions(dropUnpricedOptions(mapLegacySpecial(e)))))])),
};
const rawShows = partitionShowRows(showsData.shows).valid as Array<{ id: string; slug: string }>;

/**
 * Get lottery/rush data for a specific show by ID
 */
export function getLotteryRush(showId: string): ShowLotteryRush | undefined {
  return lotteryRush.shows[showId];
}

/**
 * Get lottery/rush data by slug (looks up show ID first)
 */
export function getLotteryRushBySlug(slug: string): ShowLotteryRush | undefined {
  const show = rawShows.find(s => s.slug === slug);
  if (!show) return undefined;
  return lotteryRush.shows[show.id];
}

/**
 * Check if a show has any lottery/rush options
 */
export function hasLotteryOrRush(showId: string): { hasLottery: boolean; hasRush: boolean; hasSRO: boolean } {
  const data = lotteryRush.shows[showId];
  if (!data) return { hasLottery: false, hasRush: false, hasSRO: false };

  return {
    hasLottery: !!data.lottery || !!data.specialLottery,
    hasRush: !!data.rush || !!data.digitalRush || !!data.studentRush,
    hasSRO: !!data.standingRoom,
  };
}

/**
 * When the lottery/rush data was last confirmed current: the last successful
 * scrape (lastCheckedAt), falling back to the last change (lastUpdated).
 * Drives the pages' "Updated" line and the staleness banner (BRO-901/5261).
 */
export function getLotteryRushLastUpdated(): string {
  return ticketPolicyCheckedAt(lotteryRush);
}

/**
 * Get all show IDs that have lottery programs
 */
function getAllLotteryShowIds(): string[] {
  return Object.entries(lotteryRush.shows)
    .filter(([_, data]) => data.lottery || data.specialLottery)
    .map(([id]) => id);
}

/**
 * Get all show IDs that have rush programs
 */
function getAllRushShowIds(): string[] {
  return Object.entries(lotteryRush.shows)
    .filter(([_, data]) => data.rush || data.digitalRush || data.studentRush)
    .map(([id]) => id);
}

/**
 * Get count of shows with lottery programs
 */
export function getLotteryShowCount(): number {
  return getAllLotteryShowIds().length;
}

/**
 * Get count of shows with rush programs
 */
export function getRushShowCount(): number {
  return getAllRushShowIds().length;
}
