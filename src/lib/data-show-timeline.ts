/**
 * Gathers one show's Timeline facts (BRO-10430). Server only: it reads awards.json and the box
 * office history. The site's show page and the app's show file both call getShowTimeline.
 */
import ceremonyDates from '../../data/tony-ceremony-dates.json';
import { featureFlags } from '@/config/feature-flags';
import { tonyTally } from '../../scripts/lib/tony-tally';
import { recoupReportedAfterClosing } from '../../scripts/lib/recoup-reported-after-closing';
import { isEstimatedOpening } from '../../scripts/lib/uk-regional-opening-date';
import { getShowAwards } from './data-awards';
import { getShowCommercial } from './data-commercial';
import { getBiggestWeek } from './data-grosses-history';
import { isUnannouncedRecoupment } from './commercial-display';
import { isLondonMarket } from './market-utils';
import { buildShowTimeline, tonyDatesBySeason, type TimelineFacts, type TimelineRow } from './show-timeline';

const TONY_DATES = tonyDatesBySeason(ceremonyDates.ceremonies);

/** Fewer reported weeks than this and "biggest week" says little about the run. */
const MIN_WEEKS_FOR_BIGGEST = 8;

interface PriorRunRow { id?: string | null; openingDate?: string | null; venue?: string | null }
export interface TimelineShow {
  id: string;
  slug: string;
  category?: string | null;
  status: string;
  previewsStartDate?: string | null;
  openingDate?: string | null;
  closingDate?: string | null;
  closingExtensions?: TimelineFacts['show']['closingExtensions'];
  closingExtensionCount?: number | null;
  transferOf?: string | null;
  priorRuns?: ReadonlyArray<PriorRunRow> | null;
}
type Lookup = (id: string) => { slug: string; status?: string; category?: string | null; venue?: string | null; openingDate?: string | null } | undefined;

/** The page's show carries the answer; the app's feed passes the stored row, which carries the source it comes from. */
const isEstimate = (s: object) => (s as { openingDateIsEstimate?: boolean }).openingDateIsEstimate === true || isEstimatedOpening(s);

/** Regional venues carry their city already; London and Off-Broadway ones don't. */
function withCity(venue: string | null | undefined, category: string | null | undefined): string | null {
  if (!venue) return null;
  const where = isLondonMarket(category ?? undefined) ? 'London' : category === 'off-broadway' ? 'Off-Broadway' : null;
  return where && !venue.includes(',') ? `${venue}, ${where}` : venue;
}

function earlierRuns(show: TimelineShow, lookup: Lookup): TimelineFacts['earlierRuns'] {
  const began = show.previewsStartDate ?? show.openingDate;
  const runs: PriorRunRow[] = [...(show.priorRuns ?? [])];
  if (show.transferOf && !runs.some((r) => r.id === show.transferOf)) runs.push({ id: show.transferOf });
  return runs.flatMap((r) => {
    const page = r.id ? lookup(r.id) : undefined;
    const venue = withCity(page?.venue ?? r.venue, page?.category);
    const openingDate = r.openingDate ?? page?.openingDate;
    if (!venue || !openingDate || (began && openingDate >= began)) return [];
    // A London run that is still on is not "earlier", only opened earlier.
    const title = page?.status === 'open' ? (isLondonMarket(page.category ?? undefined) ? 'Opened in London' : 'Opened elsewhere') : undefined;
    const guess = !!page && page.openingDate === openingDate && isEstimate(page);
    return [{ venue, openingDate, ...(guess ? { openingDateIsEstimate: true } : {}), ...(title ? { title } : {}), ...(page ? { href: `/show/${page.slug}` } : {}) }];
  });
}

function recoupedDate(show: TimelineShow): string | null {
  const c = featureFlags.commercial ? getShowCommercial(show.slug) : undefined;
  if (c?.recouped !== true || !c.recoupedDate || c.isEstimate?.recoupedDate === true) return null;
  if (isUnannouncedRecoupment(c) || recoupReportedAfterClosing(c.recoupedDate, show.closingDate)) return null;
  return c.recoupedDate;
}

export function getShowTimeline(show: TimelineShow, lookup: Lookup): TimelineRow[] {
  const awards = getShowAwards(show.id);
  const tony = awards?.tony?.season ? tonyTally(awards.tony) : null;
  // An Olivier record on a Broadway page is the London production's, whose own page tells it.
  const olivier = isLondonMarket(show.category ?? undefined) && awards?.olivier?.season ? awards.olivier : null;
  const won = awards?.pulitzer?.wins?.length ? awards.pulitzer.year : undefined;
  const finalist = awards?.pulitzer?.finalist?.length ? awards.pulitzer.year : awards?.pulitzerFinalist?.year;
  const pulitzerYear = won ?? finalist;
  return buildShowTimeline(
    {
      show: { ...show, openingDateIsEstimate: isEstimate(show) },
      earlierRuns: earlierRuns(show, lookup),
      tony: tony && awards?.tony ? { season: awards.tony.season, nominations: tony.noms, wins: awards.tony.wins ?? [] } : null,
      olivier: olivier?.season
        ? { season: olivier.season, nominations: olivier.nominationCount ?? olivier.nominations ?? 0, wins: olivier.wins ?? [] }
        : null,
      pulitzer: pulitzerYear ? { year: pulitzerYear, won: won !== undefined } : null,
      recoupedDate: recoupedDate(show),
      today: new Date().toISOString().slice(0, 10),
      biggestWeek: show.category === 'broadway' ? getBiggestWeek(show.slug, MIN_WEEKS_FOR_BIGGEST) : null,
    },
    TONY_DATES,
  );
}

/** One row as the app's show file carries it: a = sort day, d = date shown, t = title, n = note, k = kind, u = show slug, x = folded rows. */
export interface MobileTimelineRow { a: string; d: string; t: string; n?: string; k: TimelineRow['kind']; u?: string; x?: MobileTimelineRow[] }

export function toMobileTimeline(rows: ReadonlyArray<TimelineRow>): MobileTimelineRow[] {
  return rows.map((r) => ({
    a: r.at,
    d: r.date,
    t: r.title,
    ...(r.note ? { n: r.note } : {}),
    k: r.kind,
    ...(r.href ? { u: r.href.replace(/^\/show\//, '') } : {}),
    ...(r.folded ? { x: toMobileTimeline(r.folded) } : {}),
  }));
}
