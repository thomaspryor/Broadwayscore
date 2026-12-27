/**
 * The year printed beside a show in every search result list (BRO-9287,
 * BRO-9347). Only a real date counts: the opening date, else the first
 * preview (sent as `pd` only when there is no opening date yet). The
 * ID-suffix `year` is a guess and is never shown, and a placeholder such as
 * "TBA" never prints.
 */
const ISO_DATE = /^(\d{4})-\d{2}-\d{2}/;

export function searchResultYear(show: { od?: string; pd?: string }): string | undefined {
  for (const d of [show.od, show.pd]) {
    const m = d ? ISO_DATE.exec(d) : null;
    if (m) return m[1];
  }
  return undefined;
}
