// BRO-9072: the model's low-to-high band for a capitalization it guessed from
// similar shows (modelCapitalizationEstimate). Plain JS so tests and the page
// code share one implementation, like scripts/lib/public-source-text.js.

/** "$5.7M", "$16M": one decimal below $10M, whole millions above. */
function formatCapMillions(n) {
  const m = n / 1e6;
  const r = m < 10 ? Math.round(m * 10) / 10 : Math.round(m);
  return `$${r}M`;
}

/**
 * "about $5.7M to $16M". Null unless the band is a real, ordered pair of
 * figures; one figure ("about $8M") when both ends round the same.
 * @param {{ low: number, high: number } | null | undefined} est
 * @returns {string | null}
 */
function capitalizationRangeText(est) {
  if (!est) return null;
  const { low, high } = est;
  if (![low, high].every((v) => typeof v === 'number' && Number.isFinite(v) && v >= 1e5) || high < low) return null;
  const a = formatCapMillions(low);
  const b = formatCapMillions(high);
  return a === b ? `about ${a}` : `about ${a} to ${b}`;
}

module.exports = { capitalizationRangeText };
