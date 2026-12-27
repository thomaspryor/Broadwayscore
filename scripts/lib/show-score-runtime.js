/**
 * Show Score page runtime extraction (BRO-9258).
 *
 * Why this exists: the old extractor in scrape-show-score-audience.js ran a
 * loose "N h" regex over any header-ish element and then over the first 5000
 * characters of body text. Show Score audience review cards render as
 * "Dec 5\n\n\nHaunting and tense...", so a review dated the 1st-5th whose
 * text starts with "H" read as a 1h-5h runtime. Rope (off-Broadway 2026)
 * was stored as "5h" this way; it runs about 95 minutes.
 *
 * The fix reads only the two places Show Score actually prints a runtime:
 *   1. the "At a glance" fact:  <div class="show-v3-glance__fact">Running time 2 hrs 45 mins</div>
 *   2. the hero meta line:      <div class="show-v3-hero__meta"><span>2h 45m</span>...
 * and parses a span only when its WHOLE text is a duration. Review cards and
 * body text are never scanned. No runtime found means null (fail closed).
 */

const HOURS_MINS = /^(\d{1,2})\s*(?:h|hrs?|hours?)\.?(?:\s*(?:and\s*)?(\d{1,2})\s*(?:m|mins?|minutes?)\.?)?$/i;
const MINS_ONLY = /^(\d{2,3})\s*(?:m|mins?|minutes?)\.?$/i;

// A runtime outside this range is a misparse, not a show.
const MIN_MINUTES = 15;
const MAX_MINUTES = 360;

/** 95 -> "1h 35m", 55 -> "55m", 120 -> "2h" (shows.json runtime style). */
function formatRuntime(minutes) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
}

/**
 * Parse text that is ENTIRELY a duration ("2h 45m", "0h 55m", "2 hrs 45 mins",
 * "90 mins"). Anything else, including text that merely contains a duration,
 * returns null.
 * @param {string} text
 * @returns {string|null} shows.json runtime string
 */
function parseShowScoreDuration(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, ' ').trim();
  let minutes = null;
  const hm = t.match(HOURS_MINS);
  if (hm) {
    const mins = hm[2] ? Number(hm[2]) : 0;
    if (mins < 60) minutes = Number(hm[1]) * 60 + mins;
  } else {
    const mo = t.match(MINS_ONLY);
    if (mo) minutes = Number(mo[1]);
  }
  if (minutes == null || minutes < MIN_MINUTES || minutes > MAX_MINUTES) return null;
  return formatRuntime(minutes);
}

/**
 * Runtime from a parsed Show Score document, or null.
 * @param {Document} doc - a DOM document (JSDOM)
 * @returns {string|null}
 */
function extractShowScoreRuntime(doc) {
  if (!doc || typeof doc.querySelectorAll !== 'function') return null;

  for (const el of doc.querySelectorAll('[class*="glance__fact"]')) {
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    const m = text.match(/^running time:?\s*(.+)$/i);
    if (m) {
      // The fact is labelled, so its LEADING duration counts even with a tail
      // ("2 hours, 15 minutes, including one intermission").
      const lead = m[1].replace(/,/g, ' ').match(/^(\d{1,2}\s*(?:h|hrs?|hours?)\.?(?:\s*(?:and\s*)?\d{1,2}\s*(?:m|mins?|minutes?)\.?)?|\d{2,3}\s*(?:m|mins?|minutes?)\.?)(?![a-z])(?!\s*\d)/i); // "2h 45" is incomplete: no match
      const rt = lead && parseShowScoreDuration(lead[1]);
      if (rt) return rt;
    }
  }

  for (const meta of doc.querySelectorAll('[class*="hero__meta"]')) {
    for (const span of meta.querySelectorAll('span')) {
      if (span.children.length) continue;
      const rt = parseShowScoreDuration(span.textContent);
      if (rt) return rt;
    }
  }

  return null;
}

module.exports = { parseShowScoreDuration, extractShowScoreRuntime, formatRuntime };
