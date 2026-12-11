/**
 * Calendar-year "Best of" lists (BRO-9170). Pure: no fs, no data loading.
 *
 * Three Top 5s for one calendar year of Broadway openings (owner decision
 * 2026-12-11): Critics (canonical Critic Score), Audiences (audience score
 * with Reddit removed for every show, so stale Reddit numbers don't favor
 * some shows) and Overall (half critic, half audience).
 *
 * Eligibility (stated on /best-of-2026): a Broadway production that opened in
 * the calendar year, on or before today. Critics list needs the Critic Score
 * the site displays (caller's `criticOk`, which applies min-reviews.js).
 * Audiences list needs `audienceMinReviews` non-Reddit audience ratings (the
 * ranked-list bar in src/config/audience-grade.json). Overall needs both.
 * Ranked by the unrounded score, so near-ties are broken by the decimals;
 * exact ties share a rank (listed in title order).
 *
 * Off-Broadway (owner 2026-12-11 "do Off-Broadway as well") uses the same
 * lists with plays and musicals only and higher floors (BEST_OF_RULES), since
 * a 3-review floor let tiny-sample shows and Met Opera runs top the lists.
 */
const { calculateCombinedScore, isSourceActive } = require('./audience-weighting');

const EXCLUDED_AUDIENCE_SOURCES = new Set(['reddit']);

function openedInYear(openingDate, year) {
  return typeof openingDate === 'string' && openingDate.startsWith(String(year) + '-');
}

/** Audience score and rating count with Reddit and suppressed sources removed. */
function audienceWithoutReddit(sources, showInfo) {
  const clean = {};
  let count = 0;
  for (const [key, data] of Object.entries(sources || {})) {
    if (!data || data.suppressed || EXCLUDED_AUDIENCE_SOURCES.has(key)) continue;
    clean[key] = data;
  }
  const { score } = calculateCombinedScore(clean, showInfo || {});
  // Count only sources the scorer actually used, so the minimum guards the score's real sample.
  for (const [key, data] of Object.entries(clean)) {
    if (isSourceActive(key, data, showInfo || {})) count += data.reviewCount;
  }
  return { score: typeof score === 'number' ? score : null, count };
}

function rankBy(pool, key, limit) {
  return [...pool]
    .sort((a, b) => b[key] - a[key] || String(a.title).localeCompare(String(b.title)))
    .slice(0, limit)
    // Exact ties (same unrounded score) share a rank; title order only fixes the display order.
    .map((s, i, arr) => ({ ...s, rank: i + 1 }))
    .map((s, i, arr) => {
      let j = i;
      while (j > 0 && arr[j - 1][key] === s[key]) j--;
      return { ...s, rank: j + 1 };
    });
}

/**
 * The list's "opened through" date: today's date in New York (where the shows open),
 * capped at Dec 31 of the list year. A UTC date would count tomorrow's openings from 7pm ET.
 */
function bestOfCutoffIso(now, year) {
  const ny = now.toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
  return [ny, `${year}-12-31`].sort()[0];
}

/**
 * rows: [{ id, title, category, openingDate, criticScore, audienceScore, audienceCount, ... }]
 * Returns { critics, audiences, overall }, each ranked 1..limit.
 */
function selectYearBestLists(rows, year, opts = {}) {
  const {
    category = 'broadway', types = null, criticOk = () => true, criticMinReviews = 0, audienceMinReviews = 15, limit = 5,
    today = bestOfCutoffIso(new Date(), year),
  } = opts;
  const base = rows.filter(r => r && r.category === category && openedInYear(r.openingDate, year) && r.openingDate <= today
    && (!types || types.includes(r.type)));
  const withCritic = base.filter(r => typeof r.criticScore === 'number' && criticOk(r) === true && (r.reviewCount || 0) >= criticMinReviews);
  const withAudience = base.filter(r => typeof r.audienceScore === 'number' && (r.audienceCount || 0) >= audienceMinReviews);
  const audienceIds = new Set(withAudience.map(r => r.id));
  const both = withCritic
    .filter(r => audienceIds.has(r.id))
    .map(r => ({ ...r, overallScore: (r.criticScore + r.audienceScore) / 2 }));
  return {
    critics: rankBy(withCritic, 'criticScore', limit),
    audiences: rankBy(withAudience, 'audienceScore', limit),
    overall: rankBy(both, 'overallScore', limit),
  };
}

/** Per-market rules shown on each page. */
const BEST_OF_RULES = {
  broadway: { category: 'broadway', types: ['play', 'musical'], criticMinReviews: 0, audienceMinReviews: 15 },
  'off-broadway': { category: 'off-broadway', types: ['play', 'musical'], criticMinReviews: 10, audienceMinReviews: 100 },
};

module.exports = { bestOfCutoffIso, openedInYear, audienceWithoutReddit, selectYearBestLists, EXCLUDED_AUDIENCE_SOURCES, BEST_OF_RULES };
