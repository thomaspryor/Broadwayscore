/**
 * The year printed beside a show in every search result list (BRO-9287,
 * BRO-9347). Only a real date counts: the opening date, else the first
 * preview (sent as `pd` only when there is no opening date yet). The
 * ID-suffix `year` is a guess and is never shown.
 */
export function searchResultYear(show: { od?: string; pd?: string }): string | undefined {
  return (show.od || show.pd)?.slice(0, 4) || undefined;
}
