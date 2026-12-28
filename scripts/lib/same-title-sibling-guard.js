'use strict';
/**
 * same-title-sibling-guard (BRO-9342) — a review filed under one production of a
 * title whose text names a SAME-MARKET SIBLING production (its venue or its
 * creator) and nothing of THIS production belongs to the sibling.
 *
 * Why: cinderella-lyric-hammersmith-off-west-end-2026 (Lyric Hammersmith panto)
 * held a Times review of Matthew Bourne's Cinderella at Sadler's Wells, two
 * Bourne blog reviews, and a Sheffield Lyceum panto casting article, all LIVE.
 * Three holes let them through:
 *   1. Guard L (sibling-production-cast.js) needs this show's cast/creatives on
 *      file; a fresh panto entry has none, so it fails open.
 *   2. Its sameTitle() compares titleKey(), and "Matthew Bourne's Cinderella"
 *      keys as "matthew bourne's cinderella", not "cinderella", so the sibling
 *      was never even found.
 *   3. Generic one-word titles ("Cinderella") match any staging in the world on
 *      a site-search; nothing demanded the text corroborate THIS venue.
 *
 * Decision, pure (CLAUDE.md section 15), ordered:
 *   - No same-market same-base-title sibling in shows.json -> null (the guard
 *     only exists for sibling pairs, so single-production titles are untouched).
 *   - Target evidence in the text (own venue, own cast/creatives, own possessive
 *     creator) -> null. A review of the right production that mentions the other
 *     one in passing names its own venue.
 *   - Text names a sibling's venue or creator -> flag, routeTo that sibling.
 *   - Text names no venue evidence for anyone but names a UK place other than
 *     London/the target's own (Sheffield Lyceum panto) -> flag 'elsewhere'.
 *   - Otherwise null (fail open: absence of evidence proves nothing).
 *
 * Kill switch: SAME_TITLE_SIBLING_GUARD_DISABLED=1.
 * Tests: same-title-sibling-guard.test.mjs.
 */

const MIN_TEXT_CHARS = 300;

function fold(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[’‘`]/g, "'")
    .replace(/[^a-z0-9\s']/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Possessive creator prefix: "Matthew Bourne's Cinderella" -> "matthew bourne". */
function possessor(title) {
  const m = fold(title).match(/^((?:[a-z]+ ){0,2}?[a-z]+)'s\s+\S/);
  return m ? m[1] : null;
}

/** "Matthew Bourne's Cinderella: X" / "The Cinderella (Panto)" -> "cinderella". */
function baseTitle(title) {
  const head = String(title || '').replace(/\s*\(.*?\)/g, '').split(/\s*(?:\/|:|–|—| - )\s*/)[0];
  let k = fold(head);
  const p = possessor(head);
  if (p) k = k.slice(p.length + 2);
  return k.trim().replace(/^the /, '');
}

function isLondon(show) {
  const c = show && (show.category || show.market);
  return c === 'west-end' || c === 'off-west-end' || c === 'london';
}

function sameMarket(a, b) {
  if (!a || !b) return false;
  if (['tour', 'regional'].includes(a.category) || ['tour', 'regional'].includes(b.category)) return false;
  if (isLondon(a) && isLondon(b)) return true;
  return !!a.category && a.category === b.category;
}

// "London Theatre" / "London Stadium" minus the city is a common noun, not a venue name.
const GENERIC_VENUE_REST = /^(?:the )?(?:theatre|theater|stadium|playhouse|opera house|various venues|venues?)$/;

/** Venue as a text marker: "Lyric Hammersmith Theatre" -> "lyric hammersmith". */
function venueMarkers(show) {
  const v = fold(show && show.venue).replace(/^the /, '');
  if (!v) return [];
  const stripped = v.replace(/\s+(theatre|theater)$/, '').trim();
  const out = new Set();
  // A one-word stripped venue ("lyceum") is too ambiguous alone; keep the full name.
  if (stripped.split(' ').length >= 2) out.add(stripped);
  out.add(v);
  // "Regent's Park Open Air Theatre" is reviewed as "Regent's Park": the first two words.
  const w = stripped.split(' ');
  if (w.length >= 3) out.add(w.slice(0, 2).join(' '));
  // Critics write "the Palladium", never "the London Palladium" (Telegraph, 2026-12-22: the
  // French & Saunders review went live under the Lyric Hammersmith Cinderella). Drop the city.
  const noCity = v.replace(/^london /, '');
  if (noCity !== v && noCity.length >= 8 && !GENERIC_VENUE_REST.test(noCity)) out.add(noCity);
  return [...out].filter((x) => x.length >= 6);
}

// Only the possessive creator in the title ("Matthew Bourne's Cinderella"). Cast and
// creative names are Guard L's job and are shared by transfers of one production
// (the first dry run flagged 1536, The Truth, Giant on shared creatives alone).
function personMarkers(show) {
  const p = possessor(show && show.title);
  return p ? [p] : [];
}

function declaresReturnOf(show, sib) {
  const runs = Array.isArray(show.priorRuns) ? show.priorRuns : [];
  if (runs.some((r) => (typeof r === 'string' ? r === sib.id : r && (r.id === sib.id || r.showId === sib.id || r.productionId === sib.id)))) return true;
  try { return require('./prior-run-sibling').isReturnOfProduction(show, sib); } catch { return false; }
}

const DAY_MS = 86400000;
/** True when two runs were on at the same time: one production cannot be two venues at once. */
function runsOverlap(a, b) {
  const ms = (d) => (d ? Date.parse(d) : NaN);
  const aO = ms(a.openingDate); const bO = ms(b.openingDate);
  if (Number.isNaN(aO) || Number.isNaN(bO)) return false;
  const aC = Number.isNaN(ms(a.closingDate)) ? aO + 400 * DAY_MS : ms(a.closingDate);
  const bC = Number.isNaN(ms(b.closingDate)) ? bO + 400 * DAY_MS : ms(b.closingDate);
  return aO <= bC + 30 * DAY_MS && bO <= aC + 30 * DAY_MS;
}

/** Everything that proves a text is about THIS production (never used as sibling evidence). */
function targetMarkers(show) {
  const out = new Set([...venueMarkers(show), ...personMarkers(show)]);
  // "the Lyric" for Lyric Hammersmith Theatre: the first word, only when distinctive (>=5 letters, not a generic venue word).
  const lead = fold(show && show.venue).replace(/^the /, '').split(' ')[0];
  if (lead && lead.length >= 5 && !['royal', 'national', 'theatre', 'theater', 'london', 'new'].includes(lead)) out.add(lead);
  for (const c of [...((show && show.cast) || []), ...((show && show.creativeTeam) || [])]) {
    if (!c || !c.name) continue;
    for (const part of String(c.name).split(/\s+(?:and|&)\s+|,/)) {
      const n = fold(part);
      if (n.split(' ').length >= 2 && n.length >= 7) out.add(n);
    }
  }
  return [...out];
}

function mentions(folded, marker) {
  let from = 0;
  for (;;) {
    const idx = folded.indexOf(marker, from);
    if (idx === -1) return false;
    const before = idx === 0 ? ' ' : folded[idx - 1];
    const after = folded[idx + marker.length] || ' ';
    if (!/[a-z0-9]/.test(before) && (!/[a-z0-9]/.test(after) || (after === "'" ))) return true;
    from = idx + 1;
  }
}

// UK places a regional pantomime/tour is announced under. Naming one of these
// (and neither London nor the target's own venue) marks a staging elsewhere.
const UK_PLACES = [
  'sheffield', 'manchester', 'birmingham', 'liverpool', 'leeds', 'newcastle', 'bristol', 'nottingham',
  'leicester', 'glasgow', 'edinburgh', 'cardiff', 'belfast', 'southampton', 'plymouth', 'norwich',
  'bradford', 'coventry', 'wolverhampton', 'sunderland', 'brighton', 'canterbury', 'aberdeen', 'dundee', 'swansea', 'ipswich', 'woking',
];

function countMentions(folded, marker) {
  let n = 0; let from = 0;
  for (;;) { const i = folded.indexOf(marker, from); if (i === -1) return n; if (mentions(folded.slice(Math.max(0, i - 1), i + marker.length + 1), marker)) n++; from = i + marker.length; }
}

function hits(folded, markers) {
  return markers.filter((m) => mentions(folded, m));
}

// Sibling evidence must be more than a passing mention ("the Globe's version"):
// two mentions, or one in the opening 600 chars where a review names its subject.
function strongHits(folded, markers) {
  const lead = folded.slice(0, 600);
  return markers.filter((m) => countMentions(folded, m) >= 2 || mentions(lead, m));
}

/**
 * @param {string} text review body
 * @param {object} show shows.json entry the review is filed under
 * @param {Array<object>} allShows shows.json entries
 * @returns {null | {kind:'sibling'|'elsewhere', routeTo:string|null, evidence:string[], reason:string}}
 */
function findSameTitleSiblingMismatch(text, show, allShows) {
  if (process.env.SAME_TITLE_SIBLING_GUARD_DISABLED === '1') return null;
  if (!show || typeof text !== 'string' || text.length < MIN_TEXT_CHARS) return null;
  const key = baseTitle(show.title);
  if (!key) return null;
  const siblings = (allShows || []).filter((s) => s && s.id !== show.id
    && baseTitle(s.title) === key && sameMarket(show, s) && runsOverlap(show, s));
  if (siblings.length === 0) return null;

  const folded = fold(text);
  if (hits(folded, targetMarkers(show)).length > 0) return null;

  let best = null;
  for (const sib of siblings) {
    // A declared return of this production (priorRuns) shares reviews by design.
    if (declaresReturnOf(show, sib) || declaresReturnOf(sib, show)) continue;
    const ev = strongHits(folded, [...venueMarkers(sib), ...personMarkers(sib)]);
    if (ev.length && (!best || ev.length > best.evidence.length)) best = { sib, evidence: ev };
  }
  if (best) {
    return {
      kind: 'sibling', routeTo: best.sib.id, evidence: best.evidence,
      reason: `Text names ${best.evidence.map((e) => `"${e}"`).join(', ')} of same-title sibling ${best.sib.id} and nothing of ${show.id} (venue ${show.venue || '?'})`,
    };
  }

  // No sibling named. A one-word generic title staged elsewhere (regional panto news).
  if (isLondon(show) && key.split(' ').length === 1 && !mentions(folded, 'london')) {
    // Opening of the article only: reviews cite other cities in passing further down.
    const lead = fold(text.slice(0, 400));
    // Two mentions in the whole text: one is a bio line or a passing aside.
    const places = UK_PLACES.filter((p) => mentions(lead, p) && countMentions(folded, p) >= 2);
    if (places.length) {
      return {
        kind: 'elsewhere', routeTo: null, evidence: places,
        reason: `Text names ${places.map((p) => `"${p}"`).join(', ')} but neither London nor ${show.venue || 'this venue'}; ${siblings.length} same-title sibling(s) exist so the title alone is not corroboration`,
      };
    }
  }
  return null;
}

module.exports = { findSameTitleSiblingMismatch, baseTitle, possessor, MIN_TEXT_CHARS, UK_PLACES };
