/**
 * The show page's Timeline (BRO-10430): the story of a run as dated lines. A reader asked for first
 * preview, opening, each extension with the day it was announced, and closing; the owner picked the
 * vertical line and asked for awards and recoupment on it too.
 *
 * Pure: data-show-timeline.ts gathers the facts, and both the site and the app's show file print
 * exactly these rows, so the two can never tell different stories.
 */
import { getClosingExtensionCount } from './closing-label';
import { isExtensionCutShort } from './closing-extensions';

export type TimelineKind = 'run' | 'extension' | 'award' | 'money';

export interface TimelineRow {
  /** Sort key and "has it happened" test. A month or year is stored as its last day. */
  at: string;
  /** What the date column prints: "Mar 20, 2025", "Dec 2025" or "2016". */
  date: string;
  title: string;
  note?: string;
  kind: TimelineKind;
  /** Site path of the page this line is about (an earlier run). */
  href?: string;
  /** Lines folded under this one, oldest first. */
  folded?: TimelineRow[];
}

export interface TimelineFacts {
  show: {
    status: string;
    category?: string | null;
    previewsStartDate?: string | null;
    openingDate?: string | null;
    /** Only review dates are known: print the month, never a day. */
    openingDateIsEstimate?: boolean;
    closingDate?: string | null;
    closingExtensions?: Array<{ announcedAt?: string | null; from?: string | null; to?: string | null; source?: string | null; isFinal?: boolean }> | null;
    closingExtensionCount?: number | null;
  };
  /** title: what to call it when "Earlier run" is wrong, because it is still on. */
  earlierRuns?: Array<{ venue: string; openingDate: string; openingDateIsEstimate?: boolean; href?: string; title?: string }>;
  tony?: { season: string; nominations: number; wins: string[] } | null;
  olivier?: { season: string; nominations: number; wins: string[] } | null;
  pulitzer?: { year: number; won: boolean } | null;
  /** "YYYY-MM" or "YYYY"; the caller leaves it out when the month is our estimate. */
  recoupedDate?: string | null;
  /** Recouped this month has happened, though the month's last day is still ahead. */
  today?: string;
  biggestWeek?: { weekEnding: string; gross: number } | null;
}

export type CeremonyDates = Record<string, { nominations?: string | null; ceremony: string }>;

/** An end date that moves by a day or two is a performance added or a correction. */
const MIN_EXTENSION_DAYS = 3;
/** More extensions than this and the older ones fold into one line. */
const MAX_OPEN_EXTENSIONS = 3;
const LATEST_KEPT_OPEN = 2;
/** A prize this long before the run is the play's history, like a 1982 Pulitzer on a 2020 revival. */
const MAX_YEARS_PULITZER_BEFORE_RUN = 3;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Parsed by hand, so no server or phone time zone can shift the day. */
export function timelineDate(value: string | null | undefined): { at: string; date: string } | null {
  const m = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec((value ?? '').slice(0, 10));
  if (!m) return null;
  const [, y, mo, d] = m;
  if (!mo) return { at: `${y}-12-31`, date: y };
  const month = MONTHS[Number(mo) - 1];
  if (!month) return null;
  if (!d) return { at: `${y}-${mo}-31`, date: `${month} ${y}` };
  return { at: `${y}-${mo}-${d}`, date: `${month} ${Number(d)}, ${y}` };
}

/** An opening night, or only its month when the day is a guess from the first review. It still sorts by that day. */
function openingLine(day: string | null | undefined, isEstimate: boolean | undefined) {
  const exact = timelineDate(day);
  return exact && isEstimate ? { at: exact.at, date: timelineDate(exact.at.slice(0, 7))?.date ?? exact.date } : exact;
}

const daysBetween = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86400000;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** TodayTix tells us the date we saw the change, not the day it was announced. */
const isNoticedOnly = (source: string | null | undefined) => /^TodayTix\b/.test(source ?? '');

export function formatTimelineMoney(gross: number): string {
  return gross >= 1e6 ? `$${(Math.floor(gross / 1e5) / 10).toFixed(1)}M` : `$${Math.floor(gross / 1000)}K`;
}

function extensionRows(show: TimelineFacts['show']): TimelineRow[] {
  const known: TimelineRow[] = [];
  for (const e of show.closingExtensions ?? []) {
    const to = timelineDate(e.to);
    const said = timelineDate(e.announcedAt);
    if (!to || !said) continue;
    if (e.from && daysBetween(e.from, e.to as string) < MIN_EXTENSION_DAYS) continue;
    const was = timelineDate(e.from);
    known.push({
      at: said.at,
      date: said.date,
      // The date stays in one piece on a narrow phone.
      title: `Extended to ${to.date.replace(/ /g, '\u00a0')}`,
      note: [isNoticedOnly(e.source) && 'Announced around this date', was && `Was closing ${was.date}`].filter(Boolean).join(' · ') || undefined,
      kind: 'extension',
    });
  }
  known.sort((a, b) => a.at.localeCompare(b.at));
  if (known.length === 0) return known;
  const unlisted = Math.max(0, (show.closingExtensionCount ?? 0) - (show.closingExtensions ?? []).length);
  if (unlisted === 0 && known.length <= MAX_OPEN_EXTENSIONS) return known;
  const open = known.slice(-LATEST_KEPT_OPEN);
  const folded = known.slice(0, -LATEST_KEPT_OPEN);
  const n = folded.length + unlisted;
  if (n === 0) return known;
  // The span goes under the title, not in the date column, which reads in order down the page.
  // When some were never listed the first date is unknown.
  const month = (r: TimelineRow) => timelineDate(r.at.slice(0, 7))?.date;
  const last = folded.at(-1);
  const first = last && unlisted === 0 ? month(folded[0]) : undefined;
  const note = first && (first === month(last!) ? `Announced in ${first}` : `Announced ${first} to ${month(last!)}`);
  return [
    { at: (last ?? known[0]).at, date: '', title: plural(n, 'earlier extension'), ...(note ? { note } : {}), kind: 'extension', ...(folded.length ? { folded } : {}) },
    ...open,
  ];
}

/** Season "2023-24" or "1999-00" gives the ceremony year. */
export function ceremonyYear(season: string): number | null {
  const m = /^(\d{4})-\d{2}$/.exec(season);
  return m ? Number(m[1]) + 1 : null;
}

/** The Tony calendar keyed by the season awards.json files a show under. */
export function tonyDatesBySeason(ceremonies: ReadonlyArray<{ date: string; nominations?: string }>): CeremonyDates {
  const out: CeremonyDates = {};
  for (const c of ceremonies) {
    const y = Number(c.date.slice(0, 4));
    const label = (end: number) => `${end - 1}-${String(end % 100).padStart(2, '0')}`;
    // The 74th honored 2019-20 but was held in 2021; the 75th took in everything since.
    const seasons = y === 2021 ? [label(2020)] : y === 2022 ? [label(2021), label(2022)] : [label(y)];
    for (const s of seasons) out[s] = { ceremony: c.date, nominations: c.nominations };
  }
  return out;
}

const TOP_PRIZE = /^Best ((New )?(Musical|Play)|Revival( of a (Musical|Play))?|(Musical|Play) Revival|Entertainment or Comedy Play)$/;

/** The one win readers look for: the show itself, not a performer or a design prize. */
function including(wins: string[]): string | undefined {
  const top = wins.find((w) => TOP_PRIZE.test(w));
  if (top) return wins.length === 1 ? top : `Including ${top}`;
  return wins.length === 1 ? wins[0] : undefined;
}

function awardRows(facts: TimelineFacts, tonyDates: CeremonyDates): TimelineRow[] {
  const rows: TimelineRow[] = [];
  const { tony, olivier, pulitzer } = facts;
  const dates = tony ? tonyDates[tony.season] : undefined;
  // A return engagement can carry the first run's awards; a night before this run began isn't its own.
  const began = facts.show.previewsStartDate ?? facts.show.openingDate;
  const elsewhere = !!dates && !!began && dates.ceremony < began;
  if (tony && !elsewhere && (tony.nominations > 0 || tony.wins.length > 0)) {
    const night = timelineDate(dates?.ceremony ?? String(ceremonyYear(tony.season) ?? ''));
    const named = timelineDate(dates?.nominations);
    if (named && tony.nominations > 0) rows.push({ ...named, title: plural(tony.nominations, 'Tony nomination'), kind: 'award' });
    if (night && tony.wins.length > 0) {
      const from = !named && tony.nominations > 0 ? `from ${plural(tony.nominations, 'nomination')}` : null;
      rows.push({
        ...night,
        title: `Won ${plural(tony.wins.length, 'Tony Award')}`,
        note: [including(tony.wins), from].filter(Boolean).join(', ') || undefined,
        kind: 'award',
      });
    } else if (night && !named) {
      rows.push({ ...night, title: plural(tony.nominations, 'Tony nomination'), kind: 'award' });
    }
  }
  if (pulitzer && !(began && Number(began.slice(0, 4)) - pulitzer.year > MAX_YEARS_PULITZER_BEFORE_RUN)) {
    // Announced each spring; the year is all we hold, so it sorts to May and prints the year alone.
    rows.push({
      at: `${pulitzer.year}-05-01`,
      date: String(pulitzer.year),
      title: pulitzer.won ? 'Won the Pulitzer Prize for Drama' : 'Pulitzer Prize finalist',
      kind: 'award',
    });
  }
  const year = olivier && ceremonyYear(olivier.season);
  // Same rule as the Tonys: the Cursed Child return in 2026 carries the two-part original's nine wins.
  if (olivier && year && !(began && `${year}-04-30` < began) && (olivier.nominations > 0 || olivier.wins.length > 0)) {
    rows.push({
      at: `${year}-04-01`,
      date: String(year),
      title: olivier.wins.length ? `Won ${plural(olivier.wins.length, 'Olivier Award')}` : plural(olivier.nominations, 'Olivier nomination'),
      note: olivier.wins.length ? including(olivier.wins) : undefined,
      kind: 'award',
    });
  }
  return rows;
}

/**
 * Rows oldest first, or [] when the show has nothing beyond its own preview, opening and closing
 * dates: those stay in Quick Facts, where a box of their own would only repeat them.
 */
export function buildShowTimeline(facts: TimelineFacts, tonyDates: CeremonyDates): TimelineRow[] {
  const { show } = facts;
  const story: TimelineRow[] = [...extensionRows(show), ...awardRows(facts, tonyDates)];
  for (const run of facts.earlierRuns ?? []) {
    const d = openingLine(run.openingDate, run.openingDateIsEstimate);
    if (d) story.push({ ...d, title: run.title ?? 'Earlier run', note: run.venue, kind: 'run', ...(run.href ? { href: run.href } : {}) });
  }
  const recouped = timelineDate(facts.recoupedDate);
  if (recouped) story.push({ ...recouped, at: facts.today && facts.today < recouped.at ? facts.today : recouped.at, title: 'Recouped', note: 'Paid back its investors', kind: 'money' });
  const best = facts.biggestWeek && timelineDate(facts.biggestWeek.weekEnding);
  if (best && facts.biggestWeek) {
    // Weeks end on a Sunday; a Saturday closing would print its last week after the last performance.
    const last = timelineDate(show.closingDate);
    const when = last && best.at > last.at ? last : best;
    story.push({ ...when, title: `Biggest week: ${formatTimelineMoney(facts.biggestWeek.gross)}`, note: 'At the box office', kind: 'money' });
  }
  if (story.length === 0) return [];

  const rows = [...story];
  const preview = show.previewsStartDate !== show.openingDate ? timelineDate(show.previewsStartDate) : null;
  if (preview) rows.push({ ...preview, title: 'First preview', kind: 'run' });
  const opening = openingLine(show.openingDate, show.openingDateIsEstimate);
  if (opening) rows.push({ ...opening, title: 'Opening night', kind: 'run' });
  rows.sort((a, b) => a.at.localeCompare(b.at));
  const closing = timelineDate(show.closingDate);
  if (closing) {
    // Same rule as the rest of the site (BRO-9894): a run that keeps extending is never called closing.
    const more = getClosingExtensionCount(show as Parameters<typeof getClosingExtensionCount>[0]) >= 1;
    const title = show.status === 'closed' ? 'Final performance' : more ? 'Playing through' : 'Closes';
    const note = isExtensionCutShort(show) ? 'Earlier than the extension announced' : undefined;
    // A month with no day (recouped "Jan 2025") sorts to the month's end; in the closing month it still came first.
    const sameMonth = (r: TimelineRow) => r.title === 'Recouped' && r.at.slice(0, 7) === closing.at.slice(0, 7);
    const i = rows.findIndex((r) => r.at > closing.at && !sameMonth(r));
    rows.splice(i < 0 ? rows.length : i, 0, { ...closing, title, ...(note ? { note } : {}), kind: 'run' });
  }
  return rows;
}
