// scripts/lib/review-url-collision.js — one URL, one review (BRO-3092).
//
// validate-data.js ERRORS when two records of the same show carry the same
// URL ("One URL per outlet per show = one review"). Nothing stopped a WRITER
// from creating that state, so the gate could only ever report the damage
// after the fact — and by then the damage was worse than a red build:
//
//   the-addams-family-2010, 2026-09-08 08:41Z. gather-reviews' merge loop
//   matched an incoming BWW-roundup row to wsj--terry-teachout.json on
//   outlet+byline, then took the roundup's URL — which wsj--unknown.json had
//   already owned since March. mergeReviews saw a urlChanged and, correctly
//   for a genuine URL correction, ran applyUrlChangeInvariant: Teachout's
//   dtliExcerpt, bwwExcerpt, showScoreExcerpt, ensemble llmScore and
//   assignedScore 72 were all wiped as "old-URL-derived state". The record
//   that survived into reviews.json was the OTHER one — 6.6KB of WSJ
//   registration boilerplate under the byline "Unknown".
//
// A URL swap onto a URL a sibling record already holds is never a valid
// outcome: either the two records are the same review (they need MERGING, not
// a second copy of the URL) or the candidate URL is wrong. Refusing the swap
// is safe in both readings — the file keeps the URL and the content it has,
// and the existing duplicate/byline-cluster audits still get their shot.
//
// The identity function is the validator's own, exported here so the guard and
// the gate can never drift apart (CLAUDE.md §15).

const { isReviewTextFile } = require('./review-text-sidecars');
const fs = require('fs');
const path = require('path');

/**
 * The same-URL duplicate identity used by validate-data.js's URL-uniqueness
 * check. Deliberately NOT outlet-scoped: an outlet id that drifts across a
 * subdomain (suntimes.com vs chicago.suntimes.com) mints a second outlet and
 * would hide the double-counted score from an outlet-scoped key.
 *
 * @param {string} url
 * @returns {string|null} canonical key, or null when there is no usable url
 */
function sameUrlKey(url) {
  if (!url || typeof url !== 'string') return null;
  return url.toLowerCase().replace(/#.*$/, '').replace(/\/$/, '');
}

/**
 * True when two urls address the same article for SIBLING-OWNERSHIP checks:
 * the validator key above, or review-normalization's canonicalArticleKey
 * (tracking params, www/protocol, registry domain aliases, Variety ids). The
 * write guard's collision setter already uses canonicalArticleKey (BRO-5321);
 * the slot guards used only sameUrlKey, so a SERP hit carrying ?utm_source=
 * slipped past "another critic already holds this url" and re-pointed one
 * critic's file onto another critic's review (BRO-5858: 33 such moves, e.g.
 * vulture--sara-holdren.json onto Jackson McHenry's A Beautiful Noise review).
 * Real query ids (?p=123) stay distinct: canonicalArticleKey keeps them.
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function sameArticleUrl(a, b) {
  const ka = sameUrlKey(a);
  if (!ka) return false;
  if (ka === sameUrlKey(b)) return true;
  // Lazy require: review-normalization lazily requires this module.
  const { canonicalArticleKey } = require('./review-normalization');
  let ca = null, cb = null;
  try { ca = canonicalArticleKey(a); cb = canonicalArticleKey(b); } catch { return false; }
  return !!ca && ca === cb;
}

/**
 * Full validator key: one show's records are compared against each other.
 *
 * @param {string} showId
 * @param {string} url
 * @returns {string|null}
 */
function sameUrlDuplicateKey(showId, url) {
  const key = sameUrlKey(url);
  return key === null ? null : `${showId}|${key}`;
}

/**
 * Does a DIFFERENT review file in this show already own `url`?
 *
 * Self-identity is (outletId, criticName) — review filenames are
 * `<outletId>--<criticSlug>.json`, so that pair addresses exactly one file.
 * Callers that know the filename can pass `selfFilename` instead/as well.
 *
 * Flagged files (wrongProduction/wrongShow/duplicateOf) are INCLUDED on
 * purpose: they still reach reviews.json and still trip the validator, and a
 * flagged sibling owning the URL is precisely the hole in
 * findExistingReviewFile's pass-0 dedup (which skips them) that let this
 * class through in review-file-writer.
 *
 * Fails open — an unreadable dir or file yields "no collision", never a throw.
 *
 * @param {object} args
 * @param {string} args.showDir     absolute path to data/review-texts/<showId>
 * @param {string} args.url         the candidate url about to be written
 * @param {string} [args.selfOutletId]
 * @param {string} [args.selfCriticName]
 * @param {string} [args.selfFilename]
 * @returns {{filename: string, url: string}|null}
 */
function findSiblingUrlOwner({ showDir, url, selfOutletId, selfCriticName, selfFilename } = {}) {
  if (!sameUrlKey(url) || !showDir) return null;

  let files;
  try {
    files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
  } catch {
    return null; // no dir yet — nothing to collide with
  }

  for (const file of files) {
    if (selfFilename && file === selfFilename) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
    } catch {
      continue; // unreadable sibling — cannot prove a collision, so allow
    }
    if (!data || !data.url) continue;
    if (!sameArticleUrl(data.url, url)) continue;
    // Self-identity. The FILENAME is authoritative and is checked above, so
    // when the caller supplied one, every other file on disk is a genuine
    // sibling — full stop.
    //
    // The (outletId, criticName) fallback exists only for callers that do not
    // know the filename, and it is deliberately NOT applied when selfFilename
    // is known: byline drift makes that pair non-unique in the real corpus.
    // 1536-west-end-2026 holds broadwayworld--cindy-marcolina.json whose
    // criticName field reads "Debbie Gilpin" — the same pair as its
    // broadwayworld--debbie-gilpin.json sibling. Applying the fallback there
    // made the guard skip the actual colliding file and let the swap through.
    if (!selfFilename) {
      const sameOutlet = selfOutletId != null
        && String(data.outletId || '') === String(selfOutletId);
      const sameCritic = selfCriticName != null
        && String(data.criticName || '') === String(selfCriticName);
      if (sameOutlet && sameCritic) continue;
    }
    return { filename: file, url: data.url };
  }
  return null;
}

// rediscover-review-urls.js methods where the site itself answered "this page
// moved there". A url swapped by search (SERP) can be a different article, so
// it never proves two addresses are one review.
const pathOf = (u) => { try { return new URL(u).pathname.replace(/\/$/, ''); } catch { return null; } };

// Words an address gains or loses in a site move without naming another article.
const FILLER_WORDS = new Set(['the', 'a', 'an', 'and', 'of', 'on', 'at', 'in', 'html', 'htm', 'php']);
const lastPart = (u) => decodeURIComponent(pathOf(u) || '').split('/').filter(Boolean).pop() || '';
const slugWords = (u) => lastPart(u).toLowerCase().split(/[^a-z0-9]+/).filter(t => t && !FILLER_WORDS.has(t)).sort().join(' ');
const longIds = (u) => lastPart(u).match(/(?<![a-z0-9])[a-z]?\d{6,}(?![a-z0-9])/gi) || [];
const dayIn = (u) => {
  const m = (pathOf(u) || '').match(/(?<!\d)(20\d\d)[/-]?(\d\d)[/-]?(\d\d)(?!\d)/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : NaN;
};

/**
 * Do the two addresses themselves say "same article"? A shared show title is not
 * enough: funny-girl-2022 holds a TheaterMania file whose stored pair runs from the
 * Beanie Feldstein review to the Lea Michele one. Needs the same slug words, the same
 * article id, or (Tribune papers, whose move rewrote every slug) the same day.
 */
function addressesNameOneArticle(oldUrl, newUrl) {
  try {
    if (slugWords(oldUrl) && slugWords(oldUrl) === slugWords(newUrl)) return true;
    const isDate = (id) => /^20\d{6}$/.test(id);
    const ids = new Set(longIds(newUrl).filter(id => !isDate(id)).map(id => id.toLowerCase()));
    if (longIds(oldUrl).some(id => ids.has(id.toLowerCase()))) return true;
    if (!/-story\.html$/.test(pathOf(oldUrl) || '')) return false;
    return Math.abs(dayIn(oldUrl) - dayIn(newUrl)) <= 86400000;
  } catch { return false; }
}

const REDIRECT_METHODS = new Set(['http-redirect', 'domain-redirect']);

/**
 * The current address of a review this show already holds under a NEW address.
 *
 * king-kong-2018, 2026-12-23: WAMC moved Bob Goepfert's review, so
 * wamc--bob-goepfert.json carried the new url and previousUrl = the old one.
 * Show Score still cited the old url (with the wrong critic), every url guard
 * compared only `url`, and the same review was filed and scored a second time
 * as wamc--clive-paget.json. 30 pairs in the corpus had this shape.
 *
 * Returns null unless exactly one live same-outlet file was redirected away
 * from `url`, and no file still holds `url` itself. Fails open.
 *
 * @param {object} args
 * @param {string} args.showDir
 * @param {string} args.url       incoming address
 * @param {string} args.outlet    incoming outlet id or name
 * @returns {{url: string, filename: string}|null}
 */
function currentUrlOfMovedReview({ showDir, url, outlet } = {}) {
  if (!showDir || !outlet || !sameUrlKey(url)) return null;
  let files;
  try {
    files = fs.readdirSync(showDir).filter(f => isReviewTextFile(f));
  } catch {
    return null;
  }
  const { normalizeOutlet } = require('./review-normalization');
  const { isPlausibleArticleRedirect } = require('./rediscovery-candidate');
  const incoming = normalizeOutlet(outlet);
  const moved = [];
  for (const filename of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(showDir, filename), 'utf8')); } catch { continue; }
    if (!data || !data.url) continue;
    if (sameArticleUrl(data.url, url)) return null; // the ordinary same-url paths decide
    if (!REDIRECT_METHODS.has(data.urlDiscoveryMethod) || !data.previousUrl) continue;
    if (data.wrongProduction || data.wrongShow || data.duplicateOf || data.wrongAttribution) continue;
    if (normalizeOutlet(data.outletId || filename.split('--')[0]) !== incoming) continue;
    // The method and previousUrl outlive a later url change, so the stored pair must
    // still look like one move: huffpost--danny-groner (the-snow-geese-2013) carries
    // Steven Suskin's address as previousUrl and holds a different review.
    if (!isPlausibleArticleRedirect(data.previousUrl, data.url).ok) continue;
    if (!addressesNameOneArticle(data.previousUrl, data.url)) continue;
    if (data.urlDiscoveryMethod === 'domain-redirect' && pathOf(data.previousUrl) !== pathOf(data.url)) continue;
    if (sameArticleUrl(data.previousUrl, url)) moved.push({ url: data.url, filename });
  }
  return moved.length === 1 ? moved[0] : null;
}

module.exports = { sameUrlKey, sameArticleUrl, sameUrlDuplicateKey, findSiblingUrlOwner, currentUrlOfMovedReview };
