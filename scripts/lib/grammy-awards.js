/**
 * Grammy Award for Best Musical Theater Album (BRO-9260, reader request).
 *
 * Source: data/precursors/grammy-musical-theater-album.json, one entry per
 * ceremony year with each nominee keyed to an explicit shows.json id (or null
 * when the production is untracked or the album is a studio/concert/film
 * recording). Hand-curated from Wikipedia; nominees are announced in November
 * and the winner in February, so that file is updated by hand each year.
 *
 * Merged into a show's awards entry at READ time (web getShowAwards and the
 * mobile show-detail generator) instead of being folded into awards.json:
 * awards.json is dual-tracked and only re-enriched when a scraper changes a
 * precursor file, so a hand-edited source would never reach it.
 *
 * Scored lightly (owner choice 2026-12-12, BRO-9260): a win counts like a
 * Drama League top-category win and a nomination like a Drama League
 * nomination. grammyContribution() is the ONE place those points live; both
 * src/lib/awards-scoring.ts and its JS port scripts/snapshot-award-scores.js
 * call it, so the site, the snapshots and the app agree.
 *
 * Pure: no data import, because awards-scoring.ts (which uses this) is in
 * client bundles. The data lookup is scripts/lib/grammy-source.js.
 */

const GRAMMY_CATEGORY = 'Best Musical Theater Album';

/** "Best Musical Theater Album (2016)" — the year makes repeat nominations
 *  (Kiss of the Spider Woman 1994 + 1996) distinct rows in the panel list. */
function grammyLabel(year) {
  return `${GRAMMY_CATEGORY} (${year})`;
}

/**
 * Build showId → { wins, nominatedFor, nominations, years } from the source
 * file's `data` array. `nominatedFor` includes the won years (same convention
 * as the other precursor nodes); wins are a subset of it.
 */
function buildGrammyByShow(sourceData) {
  const byShow = {};
  for (const yearEntry of sourceData || []) {
    const year = yearEntry && yearEntry.year;
    if (typeof year !== 'number') continue;
    for (const n of yearEntry.nominees || []) {
      if (!n || !n.showId) continue;
      const node = byShow[n.showId] || (byShow[n.showId] = { wins: [], nominatedFor: [], nominations: 0, years: [] });
      const label = grammyLabel(year);
      if (node.nominatedFor.includes(label)) continue;
      node.nominatedFor.push(label);
      node.years.push(year);
      if (n.winner) node.wins.push(label);
    }
  }
  for (const node of Object.values(byShow)) {
    node.nominatedFor.sort();
    node.wins.sort();
    node.years.sort((a, b) => a - b);
    node.nominations = node.nominatedFor.length;
  }
  return byShow;
}

const GRAMMY_POINTS = { win: 35, nom: 5 };

/** Award Score contribution for a show's `grammy` node, in the same shape as
 *  awards-scoring.ts scoreCeremony(): one item per won year, one per
 *  nominated-only year. Returns null when there is nothing to score. */
function grammyContribution(node) {
  if (!node) return null;
  const wins = node.wins || [];
  const items = [];
  for (const w of wins) items.push({ category: w, tier: 'S', revival: false, result: 'win', points: GRAMMY_POINTS.win });
  for (const n of node.nominatedFor || []) {
    if (!wins.includes(n)) items.push({ category: n, tier: 'S', revival: false, result: 'nom', points: GRAMMY_POINTS.nom });
  }
  if (items.length === 0) return null;
  return { ceremony: 'Grammy Awards', items, subtotal: items.reduce((t, i) => t + i.points, 0) };
}

/** Return the awards entry with `grammy` attached (a new object; the input is
 *  not mutated). Returns the entry unchanged when the show has no Grammy, and
 *  a Grammy-only entry when the show had no awards entry at all. */
function withGrammy(entry, grammyNode) {
  if (!grammyNode) return entry;
  return { ...(entry || {}), grammy: grammyNode };
}

module.exports = { GRAMMY_CATEGORY, GRAMMY_POINTS, grammyLabel, buildGrammyByShow, withGrammy, grammyContribution };
