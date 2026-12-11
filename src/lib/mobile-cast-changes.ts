/**
 * The app's Cast changes screen feed (BRO-9116 Round 2):
 * public/data/cast-changes/index.json, in the sectioned shape the app's
 * Profitability and Awards screens read. Same selection and order as the
 * website's /cast-changes page: running shows with upcoming events (a show in
 * previews only when something other than its opening cast arrives), soonest
 * first. Each row's note sums up the show's events. The builder takes its data
 * and row maker as inputs: the test reads no live data.
 */
import type { CollectionRow, RowShow } from './mobile-collections';
import type { CastEvent } from './data-types';

export const CAST_CHANGES_MOBILE_VERSION = 1;
/** Events spelled out per row; the rest are counted ("+2 more"). */
export const EVENTS_PER_ROW = 3;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Jan 6" for a YYYY-MM-DD date; null when it does not parse. */
export function shortDate(d: string | undefined): string | null {
  const m = d ? /^(\d{4})-(\d{2})-(\d{2})/.exec(d) : null;
  return m ? `${MONTHS[Number(m[2]) - 1]} ${Number(m[3])}` : null;
}

const TYPE_ORDER: Record<CastEvent['type'], number> = { closure: -1, departure: 0, arrival: 1, absence: 2, note: 3 };

export function eventPhrase(e: CastEvent): string {
  const when = shortDate(e.date ?? (e.dates && [...e.dates].sort()[0]));
  const until = shortDate(e.endDate);
  const span = when && until ? `${when}–${until}` : when;
  const role = e.role ? ` (${e.role})` : '';
  switch (e.type) {
    case 'departure': return `Leaving: ${e.name}${role}${when ? `, ${when}` : ''}`;
    case 'arrival': return `Joining: ${e.name}${role}${span ? `, ${span}` : ''}`;
    case 'absence': return `Out: ${e.name}${span ? `, ${span}` : ''}`;
    case 'closure': return `Show closes${when ? ` ${when}` : ''}`;
    default: return e.note || `${e.name}${role}`;
  }
}

export function castChangesNote(events: CastEvent[]): string {
  const sorted = [...events].sort((a, b) => (TYPE_ORDER[a.type] ?? 4) - (TYPE_ORDER[b.type] ?? 4) || (a.date ?? 'z').localeCompare(b.date ?? 'z'));
  const shown = sorted.slice(0, EVENTS_PER_ROW).map(eventPhrase);
  const more = sorted.length - shown.length;
  return [...shown, ...(more > 0 ? [`+${more} more`] : [])].join(' · ');
}

const earliest = (events: CastEvent[]): string => {
  const ds = events.map((e) => e.date || (e.dates && e.dates.length ? [...e.dates].sort()[0] : null)).filter((d): d is string => !!d);
  return ds.length ? ds.sort()[0] : 'z';
};

export function buildCastChangesMobile(a: {
  generatedAt: string;
  lastUpdated: string | null;
  items: Array<{ show: RowShow; events: CastEvent[] }>;
  rowOf: (show: RowShow, note: string | null, index: number) => CollectionRow;
}) {
  const kept = a.items
    .filter((i) => i.show.status !== 'closed' && i.events.length > 0)
    .filter((i) => i.show.status !== 'previews' || i.events.some((e) => e.type !== 'arrival'))
    .sort((x, y) => earliest(x.events).localeCompare(earliest(y.events)));
  const rows = kept.map((i, n) => a.rowOf(i.show, castChangesNote(i.events), n));
  return {
    v: CAST_CHANGES_MOBILE_VERSION,
    generatedAt: a.generatedAt,
    path: '/cast-changes' as const,
    lastUpdated: a.lastUpdated,
    sections: rows.length ? [{ id: 'upcoming', title: 'Coming up', sub: 'Who is joining and leaving each show, soonest first', rows }] : [],
  };
}
