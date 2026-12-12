/**
 * App feeds for theaters and tour cities (BRO-9116 Round 1).
 *
 * Both are lists of shows, so each file uses the collection file shape the app
 * already draws (CollectionFile rows [id, title, img, score, note]) plus a
 * `place` header (address, capacity, photo, the web page's path). The app opens
 * them in its existing list screen with the header card on top.
 *
 *   public/data/theaters/index.json + <key>.json   key = b-<slug> | ob-<slug> | we-<slug>
 *   public/data/tours/index.json    + <city>.json   city = the /tours/<city> slug
 *
 * Pure: the data loaders are passed in (scripts/generate-mobile-collections.js
 * wires the real ones), so tests/unit/mobile-places.test.ts runs on fixtures.
 */

import { formatShowDate } from './date-utils';
import type { CollectionRow, RowShow } from './mobile-collections';

/**
 * Builds one row (the generator passes mobile-collections' collectionRow). Taken
 * as input so this module imports no data loaders and its test stays on fixtures.
 */
export type PlaceRowOf = (show: RowShow, note: string | null, index: number) => CollectionRow;

export const PLACES_MOBILE_VERSION = 1;

export type TheaterGroup = 'broadway' | 'off-broadway' | 'west-end';
export type PlaceKind = 'theater' | 'tour-city';
export type PlaceMarket = 'nyc' | 'london';

export interface PlaceHeader {
  /** Web page path, the app's "Open on website" fallback. */
  path: string;
  address: string | null;
  capacity: number | null;
  yearBuilt: number | null;
  /** Exterior photo path (site-relative, versioned) or null. */
  img: string | null;
  /** Photo credit the web page prints under the photo. */
  credit: string | null;
}

export interface PlaceFile {
  v: number;
  generatedAt: string;
  slug: string;
  title: string;
  description: string | null;
  kind: PlaceKind;
  market: PlaceMarket;
  group: TheaterGroup | 'tour';
  place: PlaceHeader;
  rows: CollectionRow[];
}

export interface PlaceIndexEntry {
  slug: string;
  title: string;
  group: TheaterGroup | 'tour';
  market: PlaceMarket;
  /** Shows listed in the file. */
  count: number;
  /** One short line under the name: what is playing now, or how many tours are coming. */
  sub: string | null;
}

export interface PlaceIndex {
  v: number;
  generatedAt: string;
  places: PlaceIndexEntry[];
}

export interface PlacesBuild {
  index: PlaceIndex;
  files: Map<string, PlaceFile>;
}

// ---------------------------------------------------------------- theaters

export interface TheaterLike {
  name: string;
  slug: string;
  address?: string;
  capacity?: number;
  yearBuilt?: number;
  nowKnownAs?: { name: string; slug: string };
  images?: { exterior?: string; attribution?: string };
  allShows: RowShow[];
}

const GROUP_PREFIX: Record<TheaterGroup, string> = { broadway: 'b', 'off-broadway': 'ob', 'west-end': 'we' };
const GROUP_MARKET: Record<TheaterGroup, PlaceMarket> = { broadway: 'nyc', 'off-broadway': 'nyc', 'west-end': 'london' };
const GROUP_PATH: Record<TheaterGroup, string> = { broadway: '/theater', 'off-broadway': '/off-broadway/theater', 'west-end': '/west-end/theater' };

export const theaterKey = (group: TheaterGroup, slug: string): string => `${GROUP_PREFIX[group]}-${slug}`;
export const theaterPath = (group: TheaterGroup, slug: string): string => `${GROUP_PATH[group]}/${slug}`;

const STATUS_RANK: Record<string, number> = { open: 0, previews: 1, upcoming: 2, announced: 3, closed: 4 };

const year = (d: string | null | undefined): string | null => (d && /^\d{4}/.test(d) ? d.slice(0, 4) : null);

/** The row note: "Now playing", "In previews", "Opens Mar 3, 2027", or the run's years ("2019" / "2019–2023"). */
export function theaterRowNote(show: RowShow): string | null {
  if (show.status === 'open') return 'Now playing';
  if (show.status === 'previews') return 'In previews';
  if (show.status === 'upcoming' || show.status === 'announced') {
    const d = show.openingDate || show.previewsStartDate;
    return d ? `Opens ${formatShowDate(d)}` : 'Coming soon';
  }
  const from = year(show.openingDate || show.previewsStartDate);
  const to = year(show.closingDate);
  if (!from) return to;
  return to && to !== from ? `${from}–${to}` : from;
}

/** Playing now first, then coming, then past runs newest first. */
export function theaterRowOrder(shows: readonly RowShow[]): RowShow[] {
  const start = (s: RowShow) => s.openingDate || s.previewsStartDate || '';
  return [...shows].sort((a, b) =>
    ((STATUS_RANK[a.status ?? ''] ?? 5) - (STATUS_RANK[b.status ?? ''] ?? 5))
    || (start(b).localeCompare(start(a)))
    || a.title.localeCompare(b.title));
}

export interface TheatersInput {
  generatedAt: string;
  groups: ReadonlyArray<{ group: TheaterGroup; theaters: readonly TheaterLike[] }>;
  rowOf: PlaceRowOf;
  /** Broadway exterior photos live at /images/theaters/<slug>.jpg; the loader says which exist. */
  theaterPhoto?: (group: TheaterGroup, t: TheaterLike) => string | null;
}

export function buildTheatersMobile(input: TheatersInput): PlacesBuild {
  const files = new Map<string, PlaceFile>();
  const places: PlaceIndexEntry[] = [];
  for (const { group, theaters } of input.groups) {
    const market = GROUP_MARKET[group];
    for (const t of theaters) {
      const key = theaterKey(group, t.slug);
      if (files.has(key)) throw new Error(`duplicate theater key ${key}`);
      const ordered = theaterRowOrder(t.allShows);
      const rows = ordered.map((s, i) => input.rowOf(s, theaterRowNote(s), i));
      const now = ordered.find(s => s.status === 'open' || s.status === 'previews');
      const img = input.theaterPhoto ? input.theaterPhoto(group, t) : null;
      files.set(key, {
        v: PLACES_MOBILE_VERSION,
        generatedAt: input.generatedAt,
        slug: key,
        title: t.name,
        description: t.nowKnownAs ? `Now known as ${t.nowKnownAs.name}.` : null,
        kind: 'theater',
        market,
        group,
        place: {
          path: theaterPath(group, t.slug),
          address: t.address || null,
          capacity: typeof t.capacity === 'number' ? t.capacity : null,
          yearBuilt: typeof t.yearBuilt === 'number' ? t.yearBuilt : null,
          img,
          credit: img ? (t.images?.attribution || null) : null,
        },
        rows,
      });
      places.push({ slug: key, title: t.name, group, market, count: rows.length, sub: now ? now.title : null });
    }
  }
  places.sort((a, b) => a.title.localeCompare(b.title));
  return { index: { v: PLACES_MOBILE_VERSION, generatedAt: input.generatedAt, places }, files };
}

// ---------------------------------------------------------------- tour cities

export interface TourStopLike {
  venue?: string | null;
  start?: string | null;
  end?: string | null;
  show: RowShow;
}

export interface TourCityLike {
  slug: string;
  city: string;
  stops: readonly TourStopLike[];
  upcomingListed: number;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})/;

/** "Jan 6 – 18, 2026", "Dec 21, 2026 – Jan 3, 2027", "Mar 3, 2026"; read from the string, so no time zone can move a day. */
export function stopDates(start: string | null | undefined, end: string | null | undefined): string | null {
  const a = start ? ISO_DAY.exec(start) : null;
  if (!a) return null;
  const b = end && end !== start ? ISO_DAY.exec(end) : null;
  const md = (m: RegExpExecArray) => `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}`;
  if (!b) return `${md(a)}, ${a[1]}`;
  if (a[1] !== b[1]) return `${md(a)}, ${a[1]} – ${md(b)}, ${b[1]}`;
  if (a[2] === b[2]) return `${md(a)} – ${Number(b[3])}, ${a[1]}`;
  return `${md(a)} – ${md(b)}, ${a[1]}`;
}

/** "Boston Opera House · Jan 6 – 18, 2026". */
export function tourStopNote(stop: Pick<TourStopLike, 'venue' | 'start' | 'end'>): string | null {
  const dates = stopDates(stop.start, stop.end);
  const parts = [stop.venue || null, dates].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

export interface ToursInput {
  generatedAt: string;
  cities: readonly TourCityLike[];
  /** YYYY-MM-DD: stops that ended before it are left out of the file (the web lists them as "recently played"). */
  today: string;
  rowOf: PlaceRowOf;
}

export function buildToursMobile(input: ToursInput): PlacesBuild {
  const files = new Map<string, PlaceFile>();
  const places: PlaceIndexEntry[] = [];
  for (const c of input.cities) {
    const coming = c.stops
      .filter(s => !s.end || s.end >= input.today)
      .slice()
      .sort((a, b) => (a.start || '').localeCompare(b.start || ''));
    const rows = coming.map((s, i) => input.rowOf(s.show, tourStopNote(s), i));
    files.set(c.slug, {
      v: PLACES_MOBILE_VERSION,
      generatedAt: input.generatedAt,
      slug: c.slug,
      title: c.city,
      description: null,
      kind: 'tour-city',
      market: 'nyc',
      group: 'tour',
      place: { path: `/tours/${c.slug}`, address: null, capacity: null, yearBuilt: null, img: null, credit: null },
      rows,
    });
    places.push({
      slug: c.slug, title: c.city, group: 'tour', market: 'nyc', count: rows.length,
      sub: rows.length ? `${rows.length} ${rows.length === 1 ? 'stop' : 'stops'} coming` : 'No stops booked yet',
    });
  }
  // Busiest cities first (the ones readers look up most), then A-Z.
  places.sort((a, b) => (b.count - a.count) || a.title.localeCompare(b.title));
  return { index: { v: PLACES_MOBILE_VERSION, generatedAt: input.generatedAt, places }, files };
}
