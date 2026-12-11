'use strict';
// BRO-8524: Show Score keeps one critic tile list per page, and a tile can cite a review of a
// DIFFERENT show (the-fear-of-13's page listed newyorktheater.me's Beaches review). The gap audit
// then reported it as a cited review missing from the show. When another show with a different
// title already holds the URL in a live review file, the tile is a miscitation, not a gap.

const { foldDiacritics } = require('./title-match');

function normTitle(t) {
  return foldDiacritics(String(t || '')).toLowerCase().replace(/^(the|a|an)\s+/, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

// owners: findCrossShowOwners() entries ({showId, blocking}); showsById: Map id -> show.
// Returns the owning show id, or null when no different-title show holds the URL live.
function miscitationOwners(show, owners, showsById) {
  const found = [];
  if (!show) return found;
  const mine = normTitle(show.title);
  for (const o of owners || []) {
    if (!o || !o.blocking || o.showId === show.id) continue;
    // One article split across several shows' folders legitimately sits under each of them.
    if (o.splitGroup || (Array.isArray(o.splitShows) && o.splitShows.includes(show.id))) continue;
    const other = showsById.get(o.showId);
    if (!other) continue;
    const theirs = normTitle(other.title);
    if (theirs && mine && theirs !== mine && !found.includes(o.showId)) found.push(o.showId);
  }
  return found;
}
function miscitationOwner(show, owners, showsById) {
  return miscitationOwners(show, owners, showsById)[0] || null;
}

// BRO-8524: the same rule at article level. A SERP-found Playbill/BWW roundup can be ANOTHER
// show's (la-cage-aux-folles-regional-2026, a San Francisco run, picked up Playbill's roundup of
// the Encores! La Cage at City Center; drunk-christmas-carol-nyc picked up the Andy Karl
// "A Christmas Carol" one). Its reviews are already live under that show, so every cited URL was
// reported as missing here. The article is the other show's when: this show holds none of its
// URLs, one single different-title show holds at least 80% of them live, and no other show
// competes. Returns { ownerId, owned, total } or null.
//   urls: the article's extracted review URLs
//   ownersOf(u): findCrossShowOwners() entries for u (other shows only)
//   heldHere(u): true when this show's own folder already carries u (flagged or not)
const MIN_ARTICLE_URLS = 2;
function articleMiscitationOwner(show, urls, ownersOf, heldHere, showsById) {
  const list = [...new Set(urls || [])];
  // A single cited URL is too thin to call a whole roundup another show's (ship-check BRO-8524).
  if (!show || list.length < MIN_ARTICLE_URLS) return null;
  const counts = new Map();
  for (const u of list) {
    if (heldHere(u)) return null;
    const found = miscitationOwners(show, ownersOf(u), showsById);
    // Two different-title shows both hold it live: ownership is contested, keep the article.
    if (found.length > 1) return null;
    if (found.length === 1) counts.set(found[0], (counts.get(found[0]) || 0) + 1);
  }
  if (counts.size !== 1) return null;
  const [[ownerId, owned]] = [...counts];
  return owned * 5 >= list.length * 4 ? { ownerId, owned, total: list.length } : null;
}

// BRO-9124: auditShow records each roundup it skipped as another show's on result.otherShowArticles.
// A wrongly skipped real roundup hides that show's gaps, so the run Summary names every skip:
// count, the show it was skipped for, and the show that owns it. '' when nothing was skipped.
// freshShowIds: shows audited this run; their skips list first so the cap never hides a new one
// behind older carried-forward rows (ship-check, Codex).
const MAX_LISTED_SKIPS = 5;
function otherShowArticlesSummary(results, { freshShowIds = null } = {}) {
  const pairs = new Map(); // "show → owner" -> article count
  const fresh = new Set();
  let total = 0;
  for (const r of results || []) {
    for (const a of (r && Array.isArray(r.otherShowArticles) ? r.otherShowArticles : [])) {
      if (!a) continue;
      total++;
      const key = `${r.showId} → ${a.ownerShowId || 'unknown-owner'}`;
      pairs.set(key, (pairs.get(key) || 0) + 1);
      if (freshShowIds && freshShowIds.has(r.showId)) fresh.add(key);
    }
  }
  if (!total) return '';
  const ordered = [...pairs].sort(([a], [b]) => (fresh.has(b) ? 1 : 0) - (fresh.has(a) ? 1 : 0));
  const listed = ordered.slice(0, MAX_LISTED_SKIPS).map(([k, n]) => (n > 1 ? `${k} (${n})` : k));
  const more = pairs.size > MAX_LISTED_SKIPS ? `, +${pairs.size - MAX_LISTED_SKIPS} more` : '';
  return ` | ${total} roundup(s) on file skipped as another show's, not counted above: ${listed.join(', ')}${more}`;
}

module.exports = { miscitationOwner, articleMiscitationOwner, normTitle, otherShowArticlesSummary };
