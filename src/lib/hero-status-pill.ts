/**
 * Show-page header pills (owner 2026-12-11): "remove the now playing pill if it
 * makes the pills wrap to a second line". Only the "open" status (NOW PLAYING)
 * is optional; every other status (previews, closing, closed) always shows.
 * The app has the same rule in lib/hero-pills.ts.
 */
export const OPTIONAL_STATUS = 'open';

/**
 * True when a status pill `statusWidth` wide, placed after the required pills
 * (whose next-pill start is `nextStart` px from the row's left edge), stays on
 * the same line of a row `rowWidth` wide. Unmeasured (0) inputs never fit, so
 * the pill can only appear once it is known not to add a line.
 */
export function statusPillFits(rowWidth: number, nextStart: number, statusWidth: number): boolean {
  if (rowWidth <= 0 || statusWidth <= 0) return false;
  return nextStart + statusWidth <= rowWidth + 0.5;
}

export function showStatusPill(status: string, fits: boolean): boolean {
  return status !== OPTIONAL_STATUS || fits;
}
