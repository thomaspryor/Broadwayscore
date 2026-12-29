/**
 * Which production of a title did the person see? Shared by both import
 * matchers: this file is the same in the website (src/lib/run-choice.ts) and
 * the iPhone app (lib/run-choice.ts). Change one, copy it to the other.
 *
 * BRO-9879: a Show Score import put "Guys & Dolls" (no date, no venue) on the
 * 2009 Broadway run because it was first in the catalog, and put preview-period
 * dates (Chess, Glengarry Glen Ross, Swept Away) on regional tryouts because
 * the Broadway run had not officially opened yet on that date.
 */
export interface RunCandidate {
  /** undefined = Broadway (search-shows.json leaves it out). */
  category?: string | null;
  openingDate?: string | null;
  closingDate?: string | null;
  /** From the unscored diary catalog, which carries no closing dates. */
  diaryOnly?: boolean;
  /** Known to be over. With no closing date on file, when it ended is unknown. */
  closed?: boolean;
  /** Chicago local production: ranks after a same-title Broadway/West End run. */
  localOnly?: boolean;
  ratingsCount?: number;
}

export type ImportMarket = 'broadway' | 'off-broadway' | 'west-end' | 'tour';

export interface RunHints {
  /** The date the person saw it. */
  dateSeen?: string | null;
  /** For a row with no date in a newest-first history: it was seen no later than this. */
  notAfter?: string | null;
  /** The market the source printed beside the title ("Broadway"). */
  market?: ImportMarket | null;
  /** The production year the source printed ("Broadway 2022"). */
  year?: number | null;
  /** A "want to see" row: a run still ahead or still open beats a finished one. */
  planned?: boolean;
}

const DAY = 24 * 3600 * 1000;
/** Previews before press night: most runs preview under 10 weeks. */
const PREVIEW_DAYS = 75;
/** Few runs preview longer than this. */
const USUAL_PREVIEW_DAYS = 45;
const AFTER_CLOSE_DAYS = 30;
/** A diary-only production with this many ratings was a major run, not a local staging. */
const NOTABLE_RATINGS = 50;

const time = (d?: string | null): number | null => {
  if (!d) return null;
  const t = Date.parse(d);
  return Number.isNaN(t) ? null : t;
};

const yearOf = (d?: string | null): number | null => {
  const t = time(d);
  return t === null ? null : new Date(t).getUTCFullYear();
};

/** No closing date normally means still running. On a finished run, or a diary-catalog one not known to be open, it means nobody recorded it. */
const endUnknown = (c: RunCandidate) => !time(c.closingDate) && (c.closed ?? !!c.diaryOnly);

/** A run nobody recorded the end of is taken to be over a year after it opened. */
const LONGEST_UNRECORDED_DAYS = 365;

/**
 * BRO-10189: was this run surely over by `date`? The diary catalog has no closing dates, so a
 * London run from February 2024 claimed a San Francisco visit in September 2025.
 */
export function endedLongBefore(c: RunCandidate, date: string): boolean {
  const od = time(c.openingDate);
  const at = time(date);
  return endUnknown(c) && od !== null && at !== null && at > od + LONGEST_UNRECORDED_DAYS * DAY;
}

export function inMarket(c: RunCandidate, market: ImportMarket): boolean {
  const cat = c.category || 'broadway';
  if (market === 'west-end') return cat === 'west-end' || cat === 'off-west-end';
  return cat === market;
}

/** Could anyone have seen this production by `date`? Unknown dates pass. */
export function openedBy(c: RunCandidate, date: string): boolean {
  const od = time(c.openingDate);
  const at = time(date);
  return od === null || at === null || od - PREVIEW_DAYS * DAY <= at;
}

/** 0 = running that day, 1 = in previews or just closed, 2 = anything else (nearest wins). */
function fit(c: RunCandidate, at: number): { tier: number; gap: number } {
  const od = time(c.openingDate);
  if (od === null) return { tier: 2, gap: 3650 * DAY };
  const cd = time(c.closingDate);
  const known = cd !== null || !endUnknown(c);
  const end = cd ?? Number.POSITIVE_INFINITY;
  if (known && at >= od && at <= end) return { tier: 0, gap: 0 };
  if (at < od && at >= od - PREVIEW_DAYS * DAY) return { tier: 1, gap: 0 };
  if (cd !== null && at > cd && at <= cd + AFTER_CLOSE_DAYS * DAY) return { tier: 1, gap: 0 };
  return { tier: 2, gap: cd !== null && at > cd ? at - cd : Math.abs(at - od) };
}

const isMinor = (c: RunCandidate) => !!c.diaryOnly || !!c.localOnly;

const isNotable = (c: RunCandidate) => {
  if (c.category?.endsWith('regional') || c.localOnly) return false; // us-regional, uk-regional
  return !c.diaryOnly || (c.ratingsCount ?? 0) >= NOTABLE_RATINGS;
};

/** A show page of ours. Unscored ones arrive through the diary catalog, whose own rows never have a closing date. */
export const hasPage = (c: RunCandidate) => !c.diaryOnly || !!c.closingDate;

const isMajor = (c: RunCandidate) => isNotable(hasPage(c) ? { ...c, diaryOnly: false } : c);

function playedIn(c: RunCandidate, year: number): boolean {
  const from = yearOf(c.openingDate);
  if (from === null) return false;
  // A run still open covers every year since it opened (Wicked, "Broadway 2024").
  const to = yearOf(c.closingDate) ?? (endUnknown(c) ? from : Number.POSITIVE_INFINITY);
  return year >= from && year <= to;
}

/** Candidates that agree with the printed market and year; all of them when none do. */
export function narrowByHints<T extends RunCandidate>(candidates: T[], hints: RunHints): T[] {
  let out = candidates;
  if (hints.market) {
    const market = hints.market;
    const hit = out.filter(c => inMarket(c, market));
    if (hit.length > 0) out = hit;
  }
  if (hints.year) {
    const year = hints.year;
    const hit = out.filter(c => playedIn(c, year));
    if (hit.length > 0) out = hit;
  }
  return out;
}

/** "Doubt: A Parable" is Doubt; "2:22" and "The (Very Gay) Christmas Prince" have no subtitle. The Kit Kat Club is spelled out because "at the" can't be a rule ("Picnic at Hanging Rock" isn't Picnic). */
export const withoutSubtitle = (title: string): string =>
  title.replace(/ at the kit kat club$/i, '').split(/:(?!\d)| \((?=[^)]*\)?$)| [–—-] /)[0].trim();

/**
 * BRO-10230: a source says "Cats" for the show we list as "CATS: The Jellicle Ball", and the exact-title
 * lookup sent it to a Skokie staging. Productions that differ only by a subtitle join the choice, unless
 * a major run of the title as written already fits the row. At the source's theater (`atTheater`) any of
 * them may; elsewhere only a major run whose own dates agree with the row, since the title alone proves nothing.
 */
export function withSubtitled<T extends RunCandidate>(asWritten: T[], subtitled: T[], hints: RunHints, atTheater = false): T[] {
  if (subtitled.length === 0) return asWritten;
  if (asWritten.length === 0) return subtitled;
  const seen = time(hints.dateSeen);
  // An announced run may have only its closing date so far.
  const aheadUndated = (c: RunCandidate) => time(c.openingDate) === null && !c.closed && (time(c.closingDate) ?? 0) >= (seen ?? Infinity);
  // A closed page with no closing date on file may well have been playing.
  const maybeRunning = (c: RunCandidate) => endUnknown(c) && (time(c.openingDate) ?? Infinity) <= seen! && !endedLongBefore(c, hints.dateSeen!);
  const fits = (c: RunCandidate) => (!hints.planned || !c.closed)
    && (!hints.market || inMarket(c, hints.market))
    && (!hints.year || playedIn(c, hints.year))
    && (seen !== null ? fit(c, seen).tier < 2 || aheadUndated(c) || maybeRunning(c) : !hints.notAfter || openedBy(c, hints.notAfter));
  const pages = asWritten.filter(c => hasPage(c) && fits(c));
  // Regent's Park's "Cats" opened 66 days after a June visit to the Jellicle Ball: too early for its previews.
  const running = seen !== null && subtitled.some(c => isMajor(c) && fit(c, seen).tier === 0);
  const tooEarly = (c: RunCandidate) => running && time(c.openingDate)! - seen! > USUAL_PREVIEW_DAYS * DAY;
  if (pages.some(c => isMajor(c) && !tooEarly(c))) return asWritten;
  if (atTheater) return pages.length > 0 ? [...asWritten, ...subtitled.filter(isMajor)] : [...asWritten, ...subtitled];
  // Something must vouch for it: the date, the printed year, or a printed market the title as written has no run in.
  const vouched = hints.planned || seen !== null || !!hints.year || (!!hints.market && !asWritten.some(c => inMarket(c, hints.market!)));
  return vouched ? [...asWritten, ...subtitled.filter(c => isMajor(c) && time(c.openingDate) !== null && fits(c))] : asWritten;
}

/** Real show pages first, Broadway first among them, then the latest to open. */
const newestFirst = <T extends RunCandidate>(pool: T[]): T[] => [...pool].sort((a, b) =>
  Number(isMinor(a)) - Number(isMinor(b))
  || Number(!inMarket(a, 'broadway')) - Number(!inMarket(b, 'broadway'))
  || (time(b.openingDate) ?? 0) - (time(a.openingDate) ?? 0));

/** Pick one production among same-title candidates (never empty). `today` is the reader's local date. */
export function chooseRun<T extends RunCandidate>(all: T[], hints: RunHints, today: string): T {
  const seen = time(hints.dateSeen);
  let pool = narrowByHints(all, hints);
  // The date outranks the printed market: a Broadway return engagement can be filed as a tour here
  // (Beetlejuice at the Palace, October 2025). The printed year still counts.
  if (seen !== null && !pool.some(c => fit(c, seen).tier < 2)) {
    const anyMarket = narrowByHints(all, { year: hints.year });
    if (anyMarket.some(c => fit(c, seen).tier < 2)) pool = anyMarket;
  }
  if (pool.length < 2) return pool[0];
  let at = seen;
  if (at === null && hints.planned) {
    const now = time(today)!;
    const ahead = pool.filter(c => (time(c.closingDate) ?? (endUnknown(c) ? time(c.openingDate) ?? 0 : Infinity)) >= now);
    return newestFirst(ahead.length > 0 ? ahead : pool)[0];
  }
  if (at === null) {
    // No date: nobody has seen a run that had not started by the latest possible day.
    const latest = time(hints.notAfter) !== null ? hints.notAfter! : today;
    const opened = pool.filter(c => (time(c.openingDate) ?? -Infinity) <= time(latest)!);
    const started = opened.length > 0 ? opened : pool.filter(c => openedBy(c, latest));
    if (started.length > 0) pool = started;
    // No date and no place in a dated history: the likeliest is the latest Broadway run.
    if (time(hints.notAfter) === null) return newestFirst(pool)[0];
    const notable = pool.filter(isNotable);
    if (notable.length > 0) pool = notable;
    at = time(hints.notAfter);
  }
  const when = at as number;
  return pool
    .map((c, i) => ({ c, i, ...fit(c, when), od: time(c.openingDate) ?? -Infinity }))
    .sort((a, b) =>
      a.tier - b.tier
      || (a.tier === 2 ? a.gap - b.gap : 0)
      || Number(isMinor(a.c)) - Number(isMinor(b.c))
      || (b.od === a.od ? 0 : b.od - a.od)
      || a.i - b.i)[0].c;
}

/**
 * Latest possible date for each undated row of a newest-first history: the date
 * of the nearest dated row above it. Returns null for every row when the dated
 * rows are not in newest-first order (more than 1 in 10 is newer than one above).
 */
export function latestPossibleDates(rows: { date: string | null }[]): (string | null)[] {
  const dated = rows.filter(r => time(r.date) !== null);
  let outOfOrder = 0;
  for (let i = 1; i < dated.length; i++) if (dated[i].date! > dated[i - 1].date!) outOfOrder++;
  if (dated.length < 3 || outOfOrder > dated.length / 10) return rows.map(() => null);
  let last: string | null = null;
  return rows.map(r => {
    if (time(r.date) !== null) {
      last = r.date;
      return null;
    }
    return last;
  });
}

/** "The Bridge Theatre" and "Bridge Theatre" are one building. */
export const venueKey = (v: string): string =>
  v.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\btheat(re|er)s?\b/g, ' ').replace(/^\s*the\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * Is this same-title diary row the run the scored catalog already has? Same
 * building, and (when both dates are known) it opened during that run. An
 * earlier or later staging at the same theater stays its own row.
 */
export function isSameRun(
  scored: { venue?: string | null; openingDate?: string | null; closingDate?: string | null },
  row: { venue?: string | null; openingDate?: string | null },
): boolean {
  if (!scored.venue || !row.venue || venueKey(scored.venue) !== venueKey(row.venue)) return false;
  const from = time(scored.openingDate);
  const opened = time(row.openingDate);
  if (from === null || opened === null) return true;
  const to = time(scored.closingDate) ?? Number.POSITIVE_INFINITY;
  return opened >= from - 120 * DAY && opened <= to + AFTER_CLOSE_DAYS * DAY;
}
