'use strict';
// Same-title upcoming duplicates (BRO-9476). The venue-based duplicate rules miss a run listed twice with two
// different houses (Evita 2027: Winter Garden vs Gerald Schoenfeld). Two not-yet-closed rows in one category
// with the same normalized title whose announced runs overlap (or either has no closing date) are one run listed
// twice, unless a row says otherwise (`priorRunOf`, an `intentionalTwin` id list, or a regional tour stop).
const { normalizeTitle } = require('./title-match');

// Regional rows are separate companies in separate cities, never one run; only the single-house markets count.
const MARKETS = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);
const LIVE = new Set(['upcoming', 'previews', 'open', 'announced']);

function start(s) { return s.previewsStartDate || s.openingDate || null; }

function overlaps(a, b) {
  const sa = start(a), sb = start(b);
  if (!sa || !sb) return true; // an undated row cannot be told apart
  const ea = a.closingDate || '9999-12-31', eb = b.closingDate || '9999-12-31';
  return sa <= eb && sb <= ea;
}

/** Pairs of live same-title, same-category rows with overlapping runs, as [idA, idB]. Both rows must be upcoming/announced. */
function findUpcomingSameTitlePairs(shows) {
  const groups = new Map();
  for (const s of shows || []) {
    if (!s || !s.title || !MARKETS.has(s.category) || !LIVE.has(s.status) || s.isTour || s.priorRunOf) continue;
    const key = `${s.category}|${normalizeTitle(s.title)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const pairs = [];
  for (const rows of groups.values()) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i], b = rows[j];
        const pre = (s) => s.status === 'upcoming' || s.status === 'announced';
        if (!pre(a) || !pre(b)) continue; // an open run plus a later announcement is a transfer or return, not a twin
        if ((a.intentionalTwin || []).includes(b.id) || (b.intentionalTwin || []).includes(a.id)) continue;
        if (overlaps(a, b)) pairs.push([a.id, b.id]);
      }
    }
  }
  return pairs;
}

module.exports = { findUpcomingSameTitlePairs };
