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
function miscitationOwner(show, owners, showsById) {
  if (!show) return null;
  const mine = normTitle(show.title);
  for (const o of owners || []) {
    if (!o || !o.blocking || o.showId === show.id) continue;
    // One article split across several shows' folders legitimately sits under each of them.
    if (o.splitGroup || (Array.isArray(o.splitShows) && o.splitShows.includes(show.id))) continue;
    const other = showsById.get(o.showId);
    if (!other) continue;
    const theirs = normTitle(other.title);
    if (theirs && mine && theirs !== mine) return o.showId;
  }
  return null;
}

module.exports = { miscitationOwner, normTitle };
