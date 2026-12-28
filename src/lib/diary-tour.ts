// No imports: the site-wide search hook loads this on every page (BRO-7486).

/** Diary rows write a tour as a bare venue ("UK TOUR", "Tour - Mayflower Theatre") (BRO-10064). */
export function isUkTourDiaryRow(category: string | null, venue?: string | null): boolean {
  return category === 'uk-regional' && /\btour(ing)?\b/i.test(venue ?? '');
}

/** A tour has no single town, so its page drops the one it opened in. */
type TownRow = { category?: string | null; venue?: string | null; city?: string | null };

export function withoutTourTown<T extends TownRow | null>(row: T): T {
  return row && isUkTourDiaryRow(row.category ?? null, row.venue) ? { ...row, city: null } : row;
}
