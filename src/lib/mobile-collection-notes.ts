/** Row notes for the app's list feeds. No data imports, so tests run without core data. */
import { formatShowDate } from './date-utils';

type NoteShow = { status?: string | null; openingDate?: string | null; previewsStartDate?: string | null };

/** The compact browse card's date line for a show not yet open ("Opens …", "Previews …"). */
export function opensNote(show: NoteShow): string | null {
  const preOpen = show.status === 'previews' || show.status === 'upcoming' || show.status === 'announced';
  if (!preOpen) return null;
  if (show.openingDate) return `Opens ${formatShowDate(show.openingDate)}`;
  if (show.previewsStartDate) return `Previews ${formatShowDate(show.previewsStartDate)}`;
  return show.status === 'announced' ? 'Announced, dates TBA' : null;
}

/** A row with no note of its own says when a show not yet open starts, as the website card does (BRO-9932). */
export function rowNote(show: NoteShow, note: string | null): string | null {
  return note || opensNote(show);
}
