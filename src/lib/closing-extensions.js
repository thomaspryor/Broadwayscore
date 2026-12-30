// Extension counting and closing wording for running shows (BRO-7252, BRO-9894).
// CommonJS on purpose, like bookmark-date-label.js: tsconfig allowJs lets the
// site import it (through closing-label.ts) and the Node scripts that send
// emails require() the same functions, so both always say the same thing.

// Closing dates and extension events are calendar days. A timestamp or an
// impossible date should never turn an extension into a confirmed closing.
/** @param {unknown} value @returns {string | null} */
function closingDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const d = new Date(value);
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value ? value : null;
}

// The writer appends in order. Never search back for an obsolete final event.
function confirmedEnd(show) {
  const last = Array.isArray(show?.closingExtensions) && show.closingExtensions.at(-1);
  if (!last) return null;
  const to = closingDay(last.to);
  const close = closingDay(show.closingDate);
  if (!close || !to) return null;
  if (close < to) return 'cut-short';
  if (close !== to || last.isFinal !== true || typeof last.source !== 'string' || !last.source.trim()) return null;
  const announced = closingDay(last.announcedAt);
  return announced && announced <= to ? 'final' : null;
}

/**
 * True when the run was extended and later cut back: its closing date is now
 * earlier than the last extension announced. Downstate (Dec 2026): extended to
 * Feb 14, then set to close early on Jan 10. That is a real closing, so it
 * reads "Closes", never "Extended through" (BRO-9894).
 * @param {{ closingDate?: string | null, closingExtensions?: ReadonlyArray<unknown> | null } | null | undefined} show
 * @returns {boolean}
 */
function isExtensionCutShort(show) {
  return confirmedEnd(show) === 'cut-short';
}

/**
 * Effective count for labels and Closing Watch, zero for an announced end.
 * The historical count and full timeline on the show stay intact.
 * @param {{ closingDate?: string | null, closingExtensions?: ReadonlyArray<unknown> | null, closingExtensionCount?: number | null } | null | undefined} show
 * @returns {number}
 */
function getClosingExtensionCount(show) {
  if (!show || confirmedEnd(show)) return 0;
  const fromList = Array.isArray(show.closingExtensions) ? show.closingExtensions.length : 0;
  const n = show.closingExtensionCount;
  return Math.max(fromList, typeof n === 'number' && n > 0 ? Math.floor(n) : 0);
}

/**
 * Leading words of a running show's closing label.
 * @param {number} extensionCount
 * @returns {'Extended through' | 'Closes'}
 */
function closingPrefix(extensionCount) {
  return extensionCount >= 1 ? 'Extended through' : 'Closes';
}

module.exports = { closingDay, isExtensionCutShort, getClosingExtensionCount, closingPrefix };
