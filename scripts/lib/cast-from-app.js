'use strict';
/**
 * A closed show whose cast is in shows.json (the app) but not in data/cast (the page) (BRO-10417).
 * The daily job only reads theater pages for shows on stage, so a run that closed first kept the gap
 * for good: 214 closed shows on 2026-12-31. The app's cast can be stale or from another production,
 * so a name reaches the page only when a review of this production prints it, and only when most of
 * the list is confirmed that way. Pure; reviews come from cast-review-crosscheck's loadEvidenceTexts.
 */
const { pageHasCast, APP_CAST_SOURCE: SOURCE } = require('./cast-page-gaps');
const { CAST_NOT_APPLICABLE_SHOW_IDS } = require('./cast-tombstone');
const { isTombstoneShape } = require('./rotate-show-window');
const crosscheck = require('./cast-review-crosscheck');
const { foldDiacritics } = require('./title-match');
const { cleanRole } = require('./cast-role');
const { COLUMN_HEADER_RE } = require('./cast-extraction-guards');

const PERFORMS = /^(performer|cast|ensemble|ensemble cast|dancer|singer|vocalist)$/i;
const MIN_SHARE = 0.6;
// A job, not a part. "Performer/Co-Writer" and "Director and Choreographer" are made only of these.
const JOB = /^(unknown|unnamed|principal|(co-?)?(director|choreographer|writer|playwright|creator|composer|lyricist|producer|author|designer|adaptor|adapter))$/i;
const pieces = (role) => String(role || '').split(/\s*(?:[/,&]|\band\b)\s*/i).filter(Boolean);
const performs = (role) => pieces(role).some((p) => PERFORMS.test(p));

function isClosedCastGap(show, castFile) {
  if (!show || show.status !== 'closed' || CAST_NOT_APPLICABLE_SHOW_IDS.has(show.id)) return false;
  if ((show.category || 'broadway') === 'broadway') return false; // IBDB lists the whole company; a part list would stop that re-read
  if (!Array.isArray(show.cast) || !show.cast.length) return false;
  if (castFile && castFile.source === SOURCE) return true; // ours: follows a corrected app cast
  if (pageHasCast(castFile)) return false;
  return !castFile || isTombstoneShape(castFile);
}

const fold = (v) => crosscheck.fold(foldDiacritics(v));
const prints = (text, name) => new RegExp(`(^|[^a-z0-9])${name.replace(/[^a-z0-9]+/g, '[^a-z0-9]+')}($|[^a-z0-9])`).test(text);

/** The part of the app's cast this production's reviews name, or null when too little of it is confirmed. */
function castConfirmedByReviews(show, texts) {
  const roleOf = (m) => { const r = cleanRole(m.role); return r && !pieces(r).every((p) => JOB.test(p) || PERFORMS.test(p)) && !COLUMN_HEADER_RE.test(r) ? r : ''; };
  const makers = new Set((show.creativeTeam || []).map((m) => fold(m.name)));
  // A director or writer not listed as performing is in the reviews for that job, not as cast.
  const rows = show.cast.map((m) => (typeof m === 'string' ? { name: m } : m)).filter((m) => m && m.name);
  // "Mrs. Zero as Mrs. Zero" is a character, unless the whole company plays itself.
  const asSelf = (m) => fold(m.role) === fold(m.name);
  const listed = rows.filter((m) => (!asSelf(m) || rows.every(asSelf)) && (roleOf(m) || performs(m.role) || !makers.has(fold(m.name))))
    .filter((m, i, all) => all.findIndex((o) => fold(o.name) === fold(m.name)) === i);
  const folded = (texts || []).map((t) => fold(t));
  const named = [];
  let mentions = 0;
  for (const m of listed) {
    const name = fold(m.name);
    if (name.split(' ').length < 2) continue;
    const n = folded.filter((t) => prints(t, name)).length;
    if (!n) continue;
    mentions = Math.max(mentions, n);
    const role = roleOf(m);
    named.push(role ? { name: m.name, role } : { name: m.name });
  }
  // One name on its own needs two reviews: a single mention can be a comparison with someone else.
  if (!named.length || named.length < MIN_SHARE * listed.length || (named.length === 1 && mentions < 2)) return null;
  return named;
}

/** enrich-cast-from-files.js copies page casts into the app; ours is the app's own list minus some names, so it must not. */
const keepsAppCast = (castFile, show) => !!castFile && castFile.source === SOURCE && Array.isArray(show.cast) && show.cast.length > 0;

function castFileFromApp(show, cast, now = new Date()) {
  return { showId: show.id, source: SOURCE, sourceUrl: null, scrapedAt: now.toISOString(), openingNightCast: cast, currentCast: null };
}

module.exports = { SOURCE, keepsAppCast, isClosedCastGap, castConfirmedByReviews, castFileFromApp };
