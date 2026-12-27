// Extension counting and closing wording for running shows (BRO-7252, BRO-9894).
// CommonJS on purpose, like bookmark-date-label.js: tsconfig allowJs lets the
// site import it (through closing-label.ts) and the Node scripts that send
// emails require() the same functions, so both always say the same thing.

/**
 * True when the run was extended and later cut back: its closing date is now
 * earlier than the last extension announced. Downstate (Dec 2026): extended to
 * Feb 14, then set to close early on Jan 10. That is a real closing, so it
 * reads "Closes", never "Extended through" (BRO-9894).
 * @param {{ closingDate?: string | null, closingExtensions?: ReadonlyArray<unknown> | null } | null | undefined} show
 * @returns {boolean}
 */
function isExtensionCutShort(show) {
  const list = show && Array.isArray(show.closingExtensions) ? show.closingExtensions : [];
  const last = list[list.length - 1];
  return !!(last && typeof last.to === 'string' && show && show.closingDate && show.closingDate.slice(0, 10) < last.to);
}

/**
 * How many times the current run has been extended; 0 once an extension was cut short.
 * @param {{ closingDate?: string | null, closingExtensions?: ReadonlyArray<unknown> | null, closingExtensionCount?: number | null } | null | undefined} show
 * @returns {number}
 */
function getClosingExtensionCount(show) {
  if (!show || isExtensionCutShort(show)) return 0;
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

module.exports = { isExtensionCutShort, getClosingExtensionCount, closingPrefix };
