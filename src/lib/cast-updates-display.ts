// Display rules for the show page's Cast Updates card, shared by the card
// (src/components/CastUpdatesCard.tsx) and the iOS app's detail files
// (scripts/generate-mobile-show-details.js `cu`, via src/lib/mobile-show-extras.ts).
// One copy, so the app's labels, dates and order can never drift from the web
// card (BRO-9111). Client-safe: types only, no data imports.

import type { CastEvent, CastHistoryEntry, ShowCastChanges } from './data-types';

/** Upcoming events shown before "Show N more updates". */
export const CAST_UPDATES_INITIAL_COUNT = 3;
/** Past cast members shown before "Show N more past cast members". */
export const CAST_HISTORY_INITIAL_COUNT = 3;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// UTC-based formatting avoids timezone-related hydration mismatch.
export function formatCastEventDate(dateStr: string): string {
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return dateStr;
  return `${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

export function formatCastDateRanges(dates: string[]): string {
  if (dates.length === 0) return '';
  if (dates.length === 1) return formatCastEventDate(dates[0]);
  const sorted = [...dates].sort();
  const groups: string[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1]);
    const curr = new Date(sorted[i]);
    if ((curr.getTime() - prev.getTime()) / (1000 * 60 * 60 * 24) <= 1.5) {
      groups[groups.length - 1].push(sorted[i]);
    } else {
      groups.push([sorted[i]]);
    }
  }
  return groups.map(group => {
    if (group.length === 1) return formatCastEventDate(group[0]);
    const s = new Date(group[0]), e = new Date(group[group.length - 1]);
    if (s.getUTCFullYear() === e.getUTCFullYear() && s.getUTCMonth() === e.getUTCMonth()) {
      return `${MONTHS[s.getUTCMonth()]} ${s.getUTCDate()}–${e.getUTCDate()}, ${s.getUTCFullYear()}`;
    }
    return `${formatCastEventDate(group[0])} – ${formatCastEventDate(group[group.length - 1])}`;
  }).join(', ');
}

/** The coloured word after the name: "Departing", "Joining", "Out"... */
export function castEventLabel(event: CastEvent): string {
  switch (event.type) {
    case 'departure': return 'Departing';
    case 'arrival': return event.endDate ? 'Joining (Limited)' : 'Joining';
    case 'absence': return 'Out';
    case 'note': return 'Update';
    case 'closure': return 'Show closes';
  }
}

/** The event's date line parts: the single date (with end date) and any date list. */
export function castEventDateParts(event: CastEvent): string[] {
  const parts: string[] = [];
  if (event.date) parts.push(`${formatCastEventDate(event.date)}${event.endDate ? ` – ${formatCastEventDate(event.endDate)}` : ''}`);
  if (event.dates && event.dates.length > 0) parts.push(formatCastDateRanges(event.dates));
  return parts;
}

/** A past cast member's stint line, or null when there are no dates. */
export function castHistoryDateText(entry: CastHistoryEntry): string | null {
  if (!entry.since && !entry.until) return null;
  if (entry.since && entry.until) return `${formatCastEventDate(entry.since)} – ${formatCastEventDate(entry.until)}`;
  if (entry.until) return `Through ${formatCastEventDate(entry.until)}`;
  return `Since ${formatCastEventDate(entry.since as string)}`;
}

/** Role shown as "as <role>", hidden when unknown. */
export function castShownRole(role: string | undefined | null): string | null {
  return role && role !== 'Unknown' ? role : null;
}

export function sortCastEvents(events: CastEvent[]): CastEvent[] {
  const typeOrder: Record<string, number> = { closure: -1, departure: 0, arrival: 1, absence: 2, note: 3 };
  return [...events].sort((a, b) => {
    const typeA = typeOrder[a.type] ?? 4;
    const typeB = typeOrder[b.type] ?? 4;
    if (typeA !== typeB) return typeA - typeB;
    if (a.date && b.date) return a.date.localeCompare(b.date);
    if (a.date) return -1;
    if (b.date) return 1;
    return 0;
  });
}

/**
 * What the card lists: upcoming events (none once the show has closed),
 * sorted, and past-cast history. Null when there is nothing to show.
 */
export function castUpdatesForDisplay(castChanges: ShowCastChanges, showStatus: string): { upcoming: CastEvent[]; history: CastHistoryEntry[] } | null {
  const upcoming = showStatus === 'closed' ? [] : (castChanges.upcoming || []);
  const history = castChanges.history || [];
  if (upcoming.length === 0 && history.length === 0) return null;
  return { upcoming: sortCastEvents(upcoming), history };
}
