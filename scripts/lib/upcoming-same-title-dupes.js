'use strict';
// Same-title duplicates of one not-yet-open run (BRO-9476). The venue-based duplicate rules miss a run listed twice
// under two different houses (Evita 2027: Winter Garden vs Gerald Schoenfeld). Two rows in one single-house market
// with the same normalized title, neither open or closed, whose announced runs overlap, are one run listed twice,
// unless one row names the other as its earlier run (`priorRunOf`).
const { normalizeTitle } = require('./title-match');

// Regional rows are separate companies in separate cities, never one run; only the single-house markets count.
const MARKETS = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);
// An open run plus a later announcement is a transfer or return, so only not-yet-open statuses pair up.
const PRE_OPEN = new Set(['upcoming', 'announced', 'previews']);

function start(s) { return s.previewsStartDate || s.openingDate || null; }

function overlaps(a, b) {
  const sa = start(a), sb = start(b);
  if (!sa || !sb) return true; // an undated row cannot be told apart
  const ea = a.closingDate || '9999-12-31', eb = b.closingDate || '9999-12-31';
  return sa <= eb && sb <= ea;
}

/** Pairs [idA, idB] of same-title, same-market, not-yet-open rows with overlapping runs. A null category means Broadway. */
function findUpcomingSameTitlePairs(shows) {
  const groups = new Map();
  for (const s of shows || []) {
    const cat = s && (s.category || 'broadway');
    if (!s || !s.title || !MARKETS.has(cat) || !PRE_OPEN.has(s.status) || s.isTour) continue;
    const key = `${cat}|${normalizeTitle(s.title)}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const pairs = [];
  for (const rows of groups.values()) {
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        const a = rows[i], b = rows[j];
        if (a.priorRunOf === b.id || b.priorRunOf === a.id) continue;
        if (overlaps(a, b)) pairs.push([a.id, b.id]);
      }
    }
  }
  return pairs;
}

module.exports = { findUpcomingSameTitlePairs };
