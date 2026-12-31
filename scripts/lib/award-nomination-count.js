'use strict';

/** Display totals count nominees. Scoring continues to use category-level fields. */
function awardNominationCount(node) {
  if (!node) return 0;
  const categories = (node.nominatedFor || []).length;
  const legacy = Array.isArray(node.nominations) ? node.nominations.length : node.nominations;
  return Math.max(node.nominationCount || 0, legacy || 0, categories);
}

/** Merge two observations of one list using the larger multiplicity, not addition. */
function mergeNominees(stored = [], scraped = []) {
  const out = [...stored];
  const available = new Map();
  for (const name of stored) {
    const key = name.toLowerCase();
    available.set(key, (available.get(key) || 0) + 1);
  }
  for (const name of scraped) {
    const key = name.toLowerCase();
    const left = available.get(key) || 0;
    if (left) available.set(key, left - 1);
    else out.push(name);
  }
  return out;
}

/** Include explicit co-winners missing from older lists without adding them twice. */
function nominationCandidates(entry, winnerEntries) {
  if (!winnerEntries) return entry.nominees || [];
  const people = new Set(winnerEntries.map(e => e.person));
  const shows = winnerEntries.map(e => e.show);
  return mergeNominees((entry.nominees || []).filter(n => !people.has(n) || shows.includes(n)), shows);
}

/**
 * Only acting categories list one show once per co-nominee. A title repeated in
 * any other category is a source slip or two productions of one play ("Best
 * Shakespearean Production": two Hamlets), so it is one nomination for the show.
 */
const ACTING_CATEGORY = /\b(acting|actors?|actress(es)?|perform(er|ers|ance|ances)|role|debut|newcomer)\b/i;

/** Rebuilt each enrichment pass. Synonym category pages observe the same nominations. */
function createNominationCounter() {
  const counts = new Map();
  const put = (id, key, count) => {
    if (!counts.has(id)) counts.set(id, new Map());
    const rows = counts.get(id);
    rows.set(key, Math.max(rows.get(key) || 0, count));
  };
  return {
    // entries: showId, or [showId, nomineeString]. Co-nominees repeat the same
    // string; a second spelling of one show is the same nomination, so take the
    // most repeated string rather than every string that resolved to the show.
    add(year, category, entries) {
      const frequency = new Map();
      for (const entry of entries) {
        const [id, name] = Array.isArray(entry) ? entry : [entry, entry];
        if (!frequency.has(id)) frequency.set(id, new Map());
        const names = frequency.get(id);
        names.set(name, (names.get(name) || 0) + 1);
      }
      const perNominee = ACTING_CATEGORY.test(category);
      for (const [id, names] of frequency) {
        put(id, JSON.stringify([year, category]), perNominee ? Math.max(...names.values()) : 1);
      }
    },
    copy(from, to) {
      for (const [key, count] of counts.get(from) || []) put(to, key, count);
    },
    // sharesTitle(id): two productions of this title were up that season, so a repeat is not a co-nominee.
    // Passed in, not required here: show pages load this file in the browser.
    apply(awardsShows, ceremony, sharesTitle = () => false) {
      // Rebuilt every pass: a withdrawn or no-longer-matched show must not keep last run's total.
      for (const show of Object.values(awardsShows)) delete show?.[ceremony]?.nominationCount;
      for (const [id, rows] of counts) {
        const node = awardsShows[id]?.[ceremony];
        if (!node) continue;
        const categories = new Set([...(node.nominatedFor || []), ...(node.wins || [])]);
        const seen = new Set();
        let total = 0;
        for (const [key, count] of rows) {
          const [, category] = JSON.parse(key);
          if (!categories.has(category)) continue; // attribution may have withdrawn it
          total += sharesTitle(id) ? 1 : count;
          seen.add(category);
        }
        // Older categories may exist only in awards.json. Retain their lower bound.
        node.nominationCount = awardNominationCount({ ...node, nominationCount: total + categories.size - seen.size });
      }
    },
  };
}

module.exports = { awardNominationCount, mergeNominees, nominationCandidates, createNominationCounter };
