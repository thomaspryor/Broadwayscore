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
    category = 'broadway', types = null, criticOk = () => true, criticMinReviews = 0, audienceMinReviews = 15, limit = 5, excludeIds = [],
    today = bestOfCutoffIso(new Date(), year),
  } = opts;
  const base = rows.filter(r => r && r.category === category && openedInYear(r.openingDate, year) && r.openingDate <= today
    && (!types || types.includes(r.type)) && !excludeIds.includes(r.id));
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

/**
 * 2026 West End openings that are the SAME production back after an earlier West End
 * run (id -> that run). Ticket sites keep one page per show, so these carry ratings from the
 * earlier run and would compete with years of reviews. A new staging of an old title is not a
 * return. best-of-west-end.test.mjs fails when a repeat title is in neither table.
 */
const WEST_END_RETURNS_2026 = {
  'war-horse-west-end-2026': "war-horse-west-end-2018",
  'the-comedy-about-spies-west-end-2026': "the-comedy-about-spies-west-end-2025",
  'to-kill-a-mockingbird-west-end-2026': "to-kill-a-mockingbird-west-end-2022",
  'inter-alia-west-end-2026': "inter-alia-west-end-2025",
  'a-christmas-carol-west-end-2026': "a-christmas-carol-west-end-2025",
  'myras-story-west-end-2026': "Myra's Story, Trafalgar Theatre 2023",
  'my-sons-a-queer-but-what-can-you-do-west-end-2026': "My Son's a Queer, Garrick and Ambassadors 2022-23",
  'harry-potter-and-the-cursed-child-one-part-west-end-2026': "the two-part version at the same theatre, 2016 to 2026",
  'the-gruffalo-west-end-2026': "The Gruffalo, Garrick Theatre 2010, back most years",
  'white-rabbit-red-rabbit-west-end-2026': "White Rabbit Red Rabbit, Soho Place 2024",
  'jesus-christ-superstar-theatre-royal-drury-lane-west-end-2026': "jesus-christ-superstar-west-end-2026 (Palladium, which counts)",
  'arcadia-duke-of-yorks-west-end-2026': "arcadia-west-end-2026 (Old Vic, which counts)",
};
/** Repeat titles that ARE new stagings (or the first West End run of the year), so they count. */
const WEST_END_NEW_STAGINGS_2026 = [
  'kinky-boots-the-musical-west-end-2026',
  'romeo-and-juliet-west-end-2026',
  'cyrano-de-bergerac-west-end-2026',
  'krapps-last-tape-godots-todo-list-west-end-2026',
  'the-truth-a-comedy-by-florian-zeller-west-end-2026',
  'whos-afraid-of-virginia-woolf-west-end-2026',
  'the-jungle-book-west-end-2026',
  'cinderella-west-end-2026',
  'glengarry-glen-ross-west-end-2026',
  'hay-fever-west-end-2026',
  'electra-persona-west-end-2026',
  'abigails-party-west-end-2026',
  'how-the-other-half-loves-west-end-2026',
  'the-last-five-years-west-end-2026',
];

/** Per-market rules shown on each page. */
const BEST_OF_RULES = {
  broadway: { category: 'broadway', types: ['play', 'musical'], criticMinReviews: 0, audienceMinReviews: 15, excludeIds: [], note: '' },
  'off-broadway': { category: 'off-broadway', types: ['play', 'musical'], criticMinReviews: 10, audienceMinReviews: 100, excludeIds: [], note: '' },
  // London shows collect ratings from three ticket sites as well, so the bar is higher (BRO-10525: the
  // median 2026 West End opening has about 350; a one-week run with 106 topped the list at 100).
  'west-end': {
    category: 'west-end', types: ['play', 'musical'], criticMinReviews: 10, audienceMinReviews: 200,
    excludeIds: Object.keys(WEST_END_RETURNS_2026),
    note: 'Transfers from smaller theatres count. Productions back in the West End after an earlier run there do not.',
  },
};

module.exports = { rankBy, bestOfCutoffIso, openedInYear, audienceWithoutReddit, selectYearBestLists, EXCLUDED_AUDIENCE_SOURCES, BEST_OF_RULES, WEST_END_RETURNS_2026, WEST_END_NEW_STAGINGS_2026 };
