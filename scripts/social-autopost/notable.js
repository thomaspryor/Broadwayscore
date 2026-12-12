/**
 * Which shows the Broadway Scorecard accounts post about (BRO-7413, owner 2026-11-12):
 * Broadway shows, and Off-Broadway shows with 4+ tier-1 reviews or 500+ ticket-buyer audience
 * (BRO-7423, owner option B; thresholds in config.js NOTABLE_ONLY). Everything else
 * (West End, Off-West End, regional, touring, opera) stays off these accounts.
 *
 * This is stricter than the homepage rule on purpose and does not use isHomepageNotable.
 * homepageInclude / homepageExclude still override. Its signals come from the
 * site's public show file (public/data/shows/<id>.json), the numbers the site displays:
 * rc (review count), cs (Critic Score), rv[].t (outlet tier), au.sources[].c (audience).
 */

const fs = require('fs');
const path = require('path');
const { NOTABLE_ONLY } = require('./config');
const { isBroadwayCategory, isOffBroadwayCategory } = require('../lib/venue-classification');
const { oobExpectsNoReviews } = require('../lib/oob-no-review');

const SLIM_DIR = path.join(__dirname, '..', '..', 'public', 'data', 'shows');
// Ticket-buyer platforms only (Show Score, Mezzanine, Theatr, BroadwayBox); Reddit is conversation, not attendance.
const AUDIENCE_SOURCES = ['ss', 'mz', 'th', 'bc'];

/** Reads a show's public file; null when absent. The default `slim` for callers with no loaded context. */
const fileSlim = new Proxy({}, {
  get(cache, id) {
    if (typeof id !== 'string') return undefined;
    if (!(id in cache)) {
      try { cache[id] = JSON.parse(fs.readFileSync(path.join(SLIM_DIR, `${id}.json`), 'utf8')); } catch { cache[id] = null; }
    }
    return cache[id];
  },
});

/**
 * NotabilitySignals for a show. status is 'open' on purpose: the posting rules (cancelled,
 * closing date, status checks in select.js) own the status question, and a show that closed
 * after its score settled still deserves the post it earned.
 */
function signalsFor(show, pub) {
  const p = pub || {};
  const src = (p.au && p.au.sources) || {};
  return {
    status: 'open',
    type: show.type,
    isRevival: show.isRevival,
    tags: show.tags,
    t1Count: (p.rv || []).filter(r => r && r.t === 1).length,
    // rc is null below the public min-reviews gate; rv still lists the reviews, so count both (BRO-9256).
    reviewCount: Math.max(Number.isFinite(p.rc) ? p.rc : 0, (p.rv || []).length),
    criticScore: Number.isFinite(p.cs) ? p.cs : 0,
    curatedAudience: AUDIENCE_SOURCES.reduce((n, k) => n + (src[k] && Number.isFinite(src[k].c) ? src[k].c : 0), 0),
    homepageInclude: show.homepageInclude,
    homepageExclude: show.homepageExclude,
  };
}

/** True when the show may post to the Broadway accounts. slim: { [showId]: public show file | null }. */
function socialNotable(show, slim = fileSlim, venueCtx) {
  if (!show) return false;
  if (String(show.type || '').toLowerCase() === 'opera') return false;
  // isBroadwayCategory treats a missing category as Broadway; this gate fails closed on it instead.
  if (show.category && isBroadwayCategory(show)) return true;
  if (!isOffBroadwayCategory(show)) return false;
  const sig = signalsFor(show, slim[show.id]);
  if (sig.homepageExclude) return false;
  if (sig.homepageInclude) return true;
  // Off-Off-Broadway with no critic reviews: nothing to post (BRO-9256), even with a 500+ audience.
  if (oobExpectsNoReviews(show, sig.reviewCount, venueCtx)) return false;
  return sig.t1Count >= NOTABLE_ONLY.offBroadwayMinT1 || sig.curatedAudience >= NOTABLE_ONLY.offBroadwayMinAudience;
}

module.exports = { socialNotable, signalsFor, fileSlim };
