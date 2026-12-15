// BRO-9312: which shows the undated-date sweep covers. Pure helpers so the CLI and its test share one rule.

/** Parse "2026" or "2025,2026" into a Set of 4-digit year strings; null when empty or invalid. */
function parseOpenedYears(value) {
  if (!value) return null;
  const years = String(value).split(',').map((s) => s.trim()).filter(Boolean);
  if (!years.length || years.some((y) => !/^\d{4}$/.test(y))) return null;
  return new Set(years);
}

/** True when the show's openingDate year is in the set (a null set matches every show). */
function showOpenedIn(show, years) {
  if (!years) return true;
  return !!show && years.has(String(show.openingDate || '').slice(0, 4));
}

module.exports = { parseOpenedYears, showOpenedIn };
