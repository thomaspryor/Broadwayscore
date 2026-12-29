'use strict';

// Broadway.com listings have titles but no venue. Keep source-specific matches here.
const { isBroadwayCategory } = require('./venue-classification');
const { isBroadwayComMarket } = require('./audience-weighting');
const { foldDiacritics } = require('./title-match');

// ---- Title matching ----

function normalize(s) {
  return s.toLowerCase()
    .replace(/['\u2018\u2019\u201C\u201D!:,.;\-\u2013\u2014&+()]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/^the\s+/g, '')
    .trim();
}

// Manual overrides: Broadway.com title → our show ID
const BROADWAY_COM_OVERRIDES = {
  // BRO-5950: the live listing uses "860" for the press title "Billy Crystal 860".
  '860': 'billy-crystal-860-2026',
  'Sunset Blvd.': 'sunset-boulevard-2024',
  'BOOP! The Betty Boop Musical': 'boop-2025',
  'A Wonderful World': 'a-wonderful-world-the-louis-armstrong-musical-2024',
  'Buena Vista Social Club™': 'buena-vista-social-club-2025',
  'MJ': 'mj-2022',
  'SIX: The Musical': 'six-2021',
  'Beaches': 'beaches-2026',
};

const startOf = (s) => s.previewsStartDate || s.openingDate || '';

/**
 * Productions of the same title that began after this one and have already played. Broadway.com keeps one page per title,
 * and its rating is the latest production's (BRO-10182: every Death of a Salesman since 1975 showed the 2026 run's).
 */
function laterProductions(show, shows, today) {
  if (!startOf(show)) return []; // undated: nothing can be said to come after it
  const key = normalize(show.title);
  // A Broadway run still playing keeps its page while an Off-Broadway one opens beside it.
  const keepsPage = isBroadwayCategory(show) && show.status !== 'closed';
  return shows.filter((s) => s.id !== show.id && isBroadwayComMarket(s.category) && normalize(s.title) === key
    && (!keepsPage || isBroadwayCategory(s))
    && startOf(s) > startOf(show) && startOf(s) <= today);
}

// Broadway.com ratings have been collected since early 2026, and its pages carry no reviews of runs that closed before 2011.
const COLLECTING_SINCE = '2026-02-01';
const FIRST_REVIEWED_CLOSING = '2011-01-01';

/**
 * Is a stored rating really a later production's? A run rated before its successor began keeps its own number: that needs a
 * successor that started after we began collecting, and a review count the successor does not share.
 */
function ratingBelongsToLater(show, entry, later, buzzShows) {
  if (!later.length) return false;
  if (show.closingDate && show.closingDate < FIRST_REVIEWED_CLOSING) return true;
  return later.some((s) => startOf(s) < COLLECTING_SINCE 
    || (entry.reviewCount != null && buzzShows[s.id]?.sources?.broadwayCom?.reviewCount === entry.reviewCount));
}

function matchBroadwayComToShows(bcShows, ourShows) {
  const matches = [];
  const today = new Date().toISOString().split('T')[0];

  // Build lookup by normalized title
  const ourByNorm = new Map();
  for (const show of ourShows) {
    const norm = normalize(show.title);
    if (!ourByNorm.has(norm)) ourByNorm.set(norm, []);
    ourByNorm.get(norm).push(show);
  }

  for (const bc of bcShows) {
    // Check manual override first
    if (BROADWAY_COM_OVERRIDES[bc.title]) {
      const overrideId = BROADWAY_COM_OVERRIDES[bc.title];
      const show = ourShows.find(s => s.id === overrideId);
      if (show) {
        matches.push({ bc, show, confidence: 'override' });
        continue;
      }
    }

    const bcNorm = normalize(bc.title);

    // Broadway.com only lists Broadway shows — treat all as Broadway category
    const isBroadway = true;

    // Exact normalized title match
    const candidates = ourByNorm.get(bcNorm);
    if (candidates && candidates.length > 0) {
      // Filter to productions that have started (date-only, no status shortcut)
      const started = candidates.filter(s => {
        const start = s.previewsStartDate || s.openingDate;
        return !start || start <= today;
      });
      // Prefer same-category matches, fall back to any non-London
      const sameCategory = started.filter(s => {
        if (isBroadway) return isBroadwayCategory(s);
        return s.category === 'off-broadway';
      });
      const eligible = sameCategory.length > 0 ? sameCategory : started.filter(s => isBroadwayComMarket(s.category));
      const best = eligible.sort((a, b) => (b.openingDate || '').localeCompare(a.openingDate || ''))[0];
      if (best) {
        // Little Shop closed on Broadway in 2004; its page now describes the Off-Broadway run.
        const later = laterProductions(best, ourShows, today).sort((a, b) => startOf(b).localeCompare(startOf(a)))[0];
        matches.push({ bc, show: later || best, confidence: 'exact' });
        continue;
      }
    }

    // Prefix matching (handles subtitle differences)
    const prefixCandidates = [];
    for (const show of ourShows) {
      const showNorm = normalize(show.title);
      const shorter = bcNorm.length <= showNorm.length ? bcNorm : showNorm;
      const longer = bcNorm.length <= showNorm.length ? showNorm : bcNorm;

      if (shorter.length >= 8 && longer.startsWith(shorter + ' ')) {
        const ratio = shorter.length / longer.length;
        if (ratio >= 0.3) {
          const start = show.previewsStartDate || show.openingDate;
          if (!start || start <= today) {
            prefixCandidates.push(show);
          }
        }
      }
    }
    if (prefixCandidates.length > 0) {
      // Apply same category/recency filtering as exact matches
      const sameCategory = prefixCandidates.filter(s => {
        if (isBroadway) return isBroadwayCategory(s);
        return s.category === 'off-broadway';
      });
      const eligible = sameCategory.length > 0 ? sameCategory : prefixCandidates.filter(s => isBroadwayComMarket(s.category));
      const best = eligible.sort((a, b) => (b.openingDate || '').localeCompare(a.openingDate || ''))[0];
      if (best) {
        matches.push({ bc, show: best, confidence: 'prefix' });
      }
    }
  }

  return matches;
}

const slugOf = (title) => foldDiacritics(title).toLowerCase().replace(/['\u2018\u2019]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/**
 * Page addresses to try for a title: its own, then its first three or four words ("A Wonderful World: The Louis Armstrong
 * Musical" is at a-wonderful-world), unless those words are another show's whole title ("The Great Gatsby: The Immersive Show").
 */
function pageSlugs(title, titleSlugs) {
  const own = slugOf(title);
  const parts = own.split('-');
  const short = parts.length > 3 ? [parts.slice(0, 3).join('-'), parts.slice(0, 4).join('-')] : [];
  return [own, ...short.filter((slug) => slug !== own && !titleSlugs.has(slug))];
}

module.exports = { matchBroadwayComToShows, laterProductions, ratingBelongsToLater, pageSlugs, slugOf };
