/**
 * App feed for the native curated-collection screens (BRO-9116 Phase 2):
 * public/data/browse/index.json + public/data/browse/<slug>.json, written by
 * scripts/generate-mobile-collections.js.
 *
 * Three kinds of list, each built from the SAME functions its web page calls:
 *   browse  /browse/<slug>      getBrowseList + the page's first-render order (browse-display-order.ts)
 *   best    /best/<category>    getBestOfList + BrowseListClient's Critics order   -> slug best-<category>
 *   guide   /guides/<slug>      getGuideList, ranked (sort: score) guides only     -> slug guide-<slug>
 * The prefixes keep the three slug spaces from colliding in one directory;
 * assertUniqueCollectionSlugs() refuses a build where they would.
 *
 * Rows are [id, title, img, score, note]: show id, title, thumbnail (poster
 * fallback; null past ROWS_WITH_IMAGE), the fallback CriticScore (null while the site shows TBD) and the
 * list-specific line the web row shows (section heading, performances, opening
 * or closing date, price, runtime) or null. The app prefers the show feed's
 * current score when it has the show, so a list never disagrees with the show page.
 */
import { getBrowseList, getAllBrowseSlugs, getBestOfList, getAllBestOfCategories, getShowById } from './data-core';
import { getShowGrosses } from './data-grosses';
import { getGuideList, buildTemplateVars } from './data-guides';
import { getAllGuideSlugs, interpolateTemplate, parseGuideSlug } from '@/config/guide-pages';
import type { BrowsePageConfig } from '@/config/browse-pages';
import { displaysCriticScore } from './critic-score-display';
import { formatShowDate } from './date-utils';
import { formatClosingLabel } from './closing-label';
import { sortTicketLinks } from './ticket-utils';
import { isLondonMarket } from './venue-classification';
import { sectionLabelsContiguous } from './browse-sections';
import { browseDisplayOrder, browsePageDefaultSort, type BrowseOrderShow } from './browse-display-order';
import { feedShowImage, type FeedShow } from './mobile-box-office';
import type { ComputedShow } from './engine';

/** Bump when a file's shape changes; the app rejects versions it does not know. */
export const COLLECTIONS_MOBILE_VERSION = 1;

export type CollectionKind = 'browse' | 'best' | 'guide';
export type CollectionMarket = 'nyc' | 'london';
/** [id, title, img, score, note] */
export type CollectionRow = [string, string, string | null, number | null, string | null];

export interface CollectionFile {
  v: number;
  generatedAt: string;
  slug: string;
  title: string;
  description: string | null;
  kind: CollectionKind;
  market: CollectionMarket;
  rows: CollectionRow[];
}

export interface CollectionsIndexEntry {
  slug: string;
  title: string;
  kind: CollectionKind;
  market: CollectionMarket;
  count: number;
}

export interface CollectionsIndex {
  v: number;
  generatedAt: string;
  lists: CollectionsIndexEntry[];
}

export const bestCollectionSlug = (category: string): string => `best-${category}`;
export const guideCollectionSlug = (slug: string): string => `guide-${slug}`;

/** London for West End / Off-West End lists, New York for Broadway, Off-Broadway and tours; null (left out) otherwise. */
export function collectionMarketForSource(source: string | undefined): CollectionMarket | null {
  if (source === 'west-end' || source === 'off-west-end' || source === 'london-events') return 'london';
  if (!source || source === 'broadway' || source === 'off-broadway' || source === 'tour') return 'nyc';
  return null;
}

export interface RowShow extends FeedShow, BrowseOrderShow {
  id: string;
  previewsStartDate?: string | null;
  closingExtensionCount?: number | null;
  closingExtensions?: ReadonlyArray<unknown> | null;
  runtime?: string | null;
  ticketLinks?: Array<{ platform: string; url: string; priceFrom?: number | null }> | null;
}

/** The fallback score: the rounded CriticScore when the site shows one, else null (TBD). */
export function collectionRowScore(show: RowShow): number | null {
  const score = show.criticScore?.score;
  if (typeof score !== 'number' || !Number.isFinite(score)) return null;
  // The web ScoreBadge reads TBD for a show in previews or not yet open, whatever its reviews.
  if (show.status === 'previews' || show.status === 'upcoming') return null;
  return displaysCriticScore(show as Parameters<typeof displaysCriticScore>[0]) ? Math.round(score) : null;
}

/**
 * Rows past this place carry img null; the app draws those from the show feed it
 * has loaded by then. It is the web's own first render (INITIAL_RENDER_LIMIT on
 * /browse/<slug>), and keeps the longest list (west-end-shows, ~960 rows) inside
 * the 30 KB gzip budget: 30.0 KB gz with every thumbnail, 19.5 KB with 100.
 */
export const ROWS_WITH_IMAGE = 100;

export function collectionRow(show: RowShow, note: string | null, imagePath?: (p: string) => string, index = 0): CollectionRow {
  return [show.id, show.title, index < ROWS_WITH_IMAGE ? feedShowImage(show, imagePath) : null, collectionRowScore(show), note || null];
}

/** The compact browse card's date line for a show not yet open ("Opens …", "Previews …"). */
export function opensNote(show: RowShow): string | null {
  const preOpen = show.status === 'previews' || show.status === 'upcoming' || show.status === 'announced';
  if (!preOpen) return null;
  if (show.openingDate) return `Opens ${formatShowDate(show.openingDate)}`;
  if (show.previewsStartDate) return `Previews ${formatShowDate(show.previewsStartDate)}`;
  return show.status === 'announced' ? 'Announced, dates TBA' : null;
}

/** The closing line the browse card and guide row print for an open show with a closing date. */
export function closingNote(show: RowShow): string | null {
  if (show.status !== 'open' || !show.closingDate) return null;
  return formatClosingLabel(show as Parameters<typeof formatClosingLabel>[0], formatShowDate(show.closingDate));
}

export function performancesNote(n: number | null | undefined): string | null {
  return typeof n === 'number' && n > 0 ? `${n.toLocaleString('en-US')} performances` : null;
}

type BrowseConfig = Pick<BrowsePageConfig, 'slug' | 'sort' | 'source' | 'customSort' | 'sectionGroup'>;

/**
 * One note per ordered row. A page whose section headings show on first load
 * (sectionGroup labels in one contiguous run each, as BrowseListClient draws
 * them) gets the heading (price band, age band, runtime band, closing month);
 * otherwise the longest-running pages get the performance count, upcoming pages
 * the opening date and closing pages the closing line.
 */
export function browseRowNotes<S extends RowShow>(
  config: BrowseConfig,
  ordered: readonly S[],
  deps: { sectionLabel?: (show: S) => string; performancesOf?: (show: S) => number | null | undefined },
): Array<string | null> {
  if (config.sectionGroup && config.source !== 'tour' && deps.sectionLabel) {
    const labels = ordered.map((s) => deps.sectionLabel!(s));
    if (sectionLabelsContiguous(labels)) return labels;
  }
  if (config.sort === 'performances') return ordered.map((s) => performancesNote(deps.performancesOf?.(s)));
  if (config.sort === 'opening-date-asc') return ordered.map((s) => opensNote(s));
  if (config.sort === 'closing-date') return ordered.map((s) => closingNote(s));
  return ordered.map(() => null);
}

/** A ranked guide's row note: the price on the under-$100 guide, the runtime on the short-shows guide. */
export function guideRowNote(guideSlug: string, show: RowShow): string | null {
  const { baseSlug } = parseGuideSlug(guideSlug);
  if (baseSlug === 'broadway-shows-under-100') {
    const primary = sortTicketLinks((show.ticketLinks ?? []).filter(Boolean) as Parameters<typeof sortTicketLinks>[0])[0];
    return primary?.priceFrom ? `From ${isLondonMarket(show.category ?? undefined) ? '£' : '$'}${primary.priceFrom}` : null;
  }
  if (baseSlug === 'short-broadway-shows') return show.runtime || null;
  return null;
}

/** Throws when two lists would write the same browse/<slug>.json. */
export function assertUniqueCollectionSlugs(entries: ReadonlyArray<Pick<CollectionsIndexEntry, 'slug' | 'kind'>>): void {
  const seen = new Map<string, string>([['index', 'the index file']]);
  for (const e of entries) {
    const prior = seen.get(e.slug);
    if (prior) throw new Error(`[mobile-collections] slug collision: ${e.kind} "${e.slug}" already written by a ${prior} list`);
    seen.set(e.slug, e.kind);
  }
}

export interface CollectionsBuild {
  index: CollectionsIndex;
  /** slug -> file, in index order */
  files: Map<string, CollectionFile>;
}

export interface CollectionsInput {
  generatedAt: string;
  /** Maps an image path to the URL the app loads (the generator adds ?v=). */
  imagePath?: (p: string) => string;
}

function performancesFor(show: ComputedShow): number | undefined {
  return getShowGrosses(show.slug)?.allTime?.performances ?? undefined;
}

/** One /browse/<slug> list as the page draws it on first load, or null when the page does not exist or has no app market. */
export function buildBrowseCollection(slug: string, input: CollectionsInput): CollectionFile | null {
  const list = getBrowseList(slug);
  if (!list) return null;
  const { config } = list;
  const market = collectionMarketForSource(config.source);
  if (!market) return null;
  const hasPerformanceData = config.sort === 'performances';
  const ordered = browseDisplayOrder(list.shows, {
    defaultSort: browsePageDefaultSort(config),
    statusFilter: config.source === 'tour',
    performancesOf: hasPerformanceData ? performancesFor : undefined,
  });
  const notes = browseRowNotes(config, ordered, {
    sectionLabel: config.sectionGroup ? (s) => config.sectionGroup!(s, getShowById, { getShowGrosses }) : undefined,
    performancesOf: performancesFor,
  });
  return {
    v: COLLECTIONS_MOBILE_VERSION,
    generatedAt: input.generatedAt,
    slug,
    title: config.title,
    description: config.metaDescription || null,
    kind: 'browse',
    market,
    rows: ordered.map((s, i) => collectionRow(s as RowShow, notes[i], input.imagePath, i)),
  };
}

/** One /best/<category> list: getBestOfList in BrowseListClient's Critics order (the page passes defaultSort="score"). */
export function buildBestCollection(category: string, input: CollectionsInput): CollectionFile | null {
  const list = getBestOfList(category as Parameters<typeof getBestOfList>[0]);
  if (!list) return null;
  const ordered = browseDisplayOrder(list.shows, { defaultSort: 'score' });
  return {
    v: COLLECTIONS_MOBILE_VERSION,
    generatedAt: input.generatedAt,
    slug: bestCollectionSlug(category),
    title: list.title,
    description: list.description || null,
    kind: 'best',
    market: 'nyc',
    rows: ordered.map((s, i) => collectionRow(s as RowShow, null, input.imagePath, i)),
  };
}

/** One ranked /guides/<slug> list, in the page's order (it maps getGuideList().shows straight to rows). */
export function buildGuideCollection(slug: string, input: CollectionsInput): CollectionFile | null {
  const guide = getGuideList(slug);
  if (!guide || guide.config.sort !== 'score') return null;
  const { config, shows, metadata } = guide;
  const { year } = parseGuideSlug(slug);
  const dropNow = (s: string) => (year ? s.replace(/ right now in /i, ' in ').replace(/ Right Now/, '') : s);
  return {
    v: COLLECTIONS_MOBILE_VERSION,
    generatedAt: input.generatedAt,
    slug: guideCollectionSlug(slug),
    // The page's breadcrumb title: "Best Broadway Shows 2024" for a year page.
    title: year ? `${config.title} ${year}` : config.title,
    description: shows.length > 0 ? dropNow(interpolateTemplate(config.metaDescriptionTemplate, buildTemplateVars(metadata))) : null,
    kind: 'guide',
    market: 'nyc',
    rows: shows.map((s, i) => collectionRow(s as RowShow, guideRowNote(slug, s as RowShow), input.imagePath, i)),
  };
}

/** Every list: browse pages, then best-of, then ranked guides, each in the site's own enumeration order. */
export function buildCollectionsMobile(input: CollectionsInput): CollectionsBuild {
  const built: CollectionFile[] = [];
  for (const slug of getAllBrowseSlugs()) {
    const f = buildBrowseCollection(slug, input);
    if (f) built.push(f);
  }
  for (const category of getAllBestOfCategories()) {
    const f = buildBestCollection(category, input);
    if (f) built.push(f);
  }
  for (const slug of getAllGuideSlugs()) {
    const f = buildGuideCollection(slug, input);
    if (f) built.push(f);
  }
  // A colliding slug (or one named "index") drops that one list with a warning, so a
  // single bad config entry never costs the app every list.
  const taken = new Set(['index']);
  const kept = built.filter((f) => {
    if (taken.has(f.slug)) { console.warn(`[mobile-collections] skipped ${f.kind} "${f.slug}": slug already used`); return false; }
    taken.add(f.slug);
    return true;
  });
  const lists = kept.map(({ slug, title, kind, market, rows }): CollectionsIndexEntry => ({ slug, title, kind, market, count: rows.length }));
  assertUniqueCollectionSlugs(lists);
  return {
    index: { v: COLLECTIONS_MOBILE_VERSION, generatedAt: input.generatedAt, lists },
    files: new Map(kept.map((f) => [f.slug, f])),
  };
}
