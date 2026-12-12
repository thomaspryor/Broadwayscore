/**
 * BRO-6078: a canonical review with no rating of its own, whose same-URL twin (a rename-collided byline, a
 * duplicateOf loser) carries the critic's star/grade, published a score outside that rating's band because the
 * band clamp (rebuild-helpers getBestScore) only sees the canonical's own fields. The clamp now also reads the
 * twin's rating. Used for the clamp ONLY: the canonical's source and precedence are unchanged.
 *
 * Pure: callers pass a loader and the URL canonicalizer so this is unit-testable without the filesystem.
 */
const has = (v) => v !== null && v !== undefined && v !== '';

function ownRatingField(d) {
  if (has(d.starRating)) return d.starRating;
  if (has(d.originalRating)) return d.originalRating;
  if (typeof d.originalScore === 'string' && has(d.originalScore)) return d.originalScore;
  return null;
}

/**
 * @param {string} file basename of the canonical review-text file
 * @param {object} data parsed canonical
 * @param {string[]} siblingFiles basenames in the same show dir
 * @param {(name: string) => object|null} load parsed sibling loader
 * @param {(url: string) => string} canonicalUrl
 * @param {(d: object) => ({highReliability?: boolean, band?: {floor: number, ceiling: number}}|null)} detectBand
 * @returns {{file: string, data: object}|null} the twin record whose rating to clamp against (its full evidence), or null (own rating present / no usable twin / twins disagree)
 */
const { foldDiacritics } = require('./title-match');
const { isUnknownCritic } = require('./review-text-identity');
const norm = (n) => foldDiacritics(String(n || '')).toLowerCase().replace(/[^a-z0-9]/g, '');
const unknownCritic = (n) => !norm(n) || norm(n) === 'unknown';

/** Twin = a duplicateOf link either way, or the same critic (typo-fuzzy), or a byline missing on either side. A bare URL match is not enough: multi-critic pages share one URL. */
function isTwin(file, data, name, d, sameCriticFuzzy) {
  if (d.duplicateOf === file || data.duplicateOf === name) return true;
  if (unknownCritic(data.criticName) || unknownCritic(d.criticName)) return true;
  return norm(data.criticName) === norm(d.criticName) || !!(sameCriticFuzzy && sameCriticFuzzy(data.criticName, d.criticName));
}

/** URL-less canonical: only a twin that names this file as its duplicateOf AND carries the same byline (or none) counts. */
function urlLessTwin(file, data, d, sameCriticFuzzy) {
  if (d.duplicateOf !== file) return false;
  if (unknownCritic(data.criticName) || unknownCritic(d.criticName)) return true;
  return norm(data.criticName) === norm(d.criticName) || !!(sameCriticFuzzy && sameCriticFuzzy(data.criticName, d.criticName));
}

/** The twin's record without aggregator relays: only the outlet's own rating may bind (relays must not). */
function ownRatingOnly(d) {
  const { aggregatorStars, wetStars, ...rest } = d;
  return rest;
}

/**
 * BRO-8245 (Nero, BRO-8754): the rebuild drops a placeholder-byline ("Time Out") or Unknown copy of the article a
 * person-bylined file already holds (decidePlaceholderBylineTwin / decideUnknownTwinUrlCarry: same outlet, verbatim
 * shared text), and a same-text copy under a second name (skippedWithinShowDupe, decideDuplicateTwinUrlCarry), and
 * carries ONLY its URL onto the URL-less kept copy. No duplicateOf link and no shared URL, so the clamp never saw that
 * copy's printed rating while the audit joins it through the carried URL. Same proof, same binding.
 * dedupProof = { outletKey, isPlaceholderByline, sameText, namedMinCoverage }: injected (isPlaceholderByline reads the
 * outlet registry) so this stays pure; the rebuild passes the very predicates its drop sites use.
 */
function droppedTwinOfKept(data, d, dedupProof, canonicalUrl) {
  if (!dedupProof || !d.fullText || !data.fullText) return false;
  // urlCarryPreconditions (review-text-identity.js): only a dropped copy with its outlet's own URL and no exclusion
  // flag hands that URL over, so only that copy's rating can land beside the kept row.
  if (!d.url || (dedupProof.excluded && dedupProof.excluded(d))) return false;
  if (dedupProof.urlOwnedByOutlet && !dedupProof.urlOwnedByOutlet(d.outletId || d.outlet, d.url)) return false;
  // Two different article URLs are two articles: a shared text there is a contaminated file, not a twin (The Crucible
  // 2016's Stage file holds the Globe review's text). The rebuild carries a URL only onto a URL-less kept copy.
  if (data.url && d.url && canonicalUrl(data.url) !== canonicalUrl(d.url)) return false;
  const { outletKey, isPlaceholderByline, sameText, namedMinCoverage } = dedupProof;
  if (outletKey(d.outletId || d.outlet) !== outletKey(data.outletId || data.outlet)) return false;
  // The kept copy is the person-bylined one (decidePlaceholderBylineTwin's hasPersonByline).
  if (isUnknownCritic(data.criticName) || isPlaceholderByline(data.criticName, data.outletId || data.outlet)) return false;
  if (isUnknownCritic(d.criticName) || isPlaceholderByline(d.criticName, d.outletId || d.outlet)) return sameText(d.fullText, data.fullText);
  // A second named byline binds only where the rebuild carries its URL: onto a URL-less kept copy of the same article
  // (>=90% of the shorter text). A same-URL pair of two named critics stays with isTwin (multi-critic pages).
  return !data.url && !!namedMinCoverage && sameText(d.fullText, data.fullText, { minCoverage: namedMinCoverage });
}

function siblingRatingForClamp(file, data, siblingFiles, load, canonicalUrl, detectBand, sameCriticFuzzy, dedupProof) {
  if (!data || ownRatingField(data) !== null || typeof data.originalScore === 'number') return null;
  if ((data.url && /tickets?-and-information|\/tickets\b/i.test(data.url)) || data.originalScoreCleared) return null;
  // BRO-5927: a URL-less canonical (Theatre Record ingest) publishes under the URL its duplicate twin carries
  // (duplicate-fold-url.js inheritUrlFromDuplicateLosers), so that twin is matched by its duplicateOf link, not by URL.
  const url = data.url ? canonicalUrl(data.url) : null;
  const found = new Map(); // "floor-ceiling" -> {file, data}
  for (const name of siblingFiles) {
    if (name === file) continue;
    const d = load(name);
    if (!d) continue;
    if (d.wrongShow || d.wrongProduction || d.isRoundupArticle || d.originalScoreCleared) continue;
    if (d.url && /tickets?-and-information|\/tickets\b/i.test(d.url)) continue;
    const rating = ownRatingField(d);
    if (rating === null) continue; // before the text comparison: an unrated sibling binds nothing
    const dropped = droppedTwinOfKept(data, d, dedupProof, canonicalUrl);
    // decideUnknownTwinUrlCarry / decidePlaceholderBylineTwin carry to exactly one kept copy: a donor whose text matches
    // a second person-bylined copy is ambiguous there (no carry), so it binds nothing here either.
    if (dropped && siblingFiles.some((o) => {
      if (o === file || o === name) return false;
      const od = load(o);
      return !!od && !(dedupProof.excluded && dedupProof.excluded(od)) && droppedTwinOfKept(od, d, dedupProof, canonicalUrl);
    })) continue;
    if (!dropped) {
      if (!d.url) continue;
      if (url ? canonicalUrl(d.url) !== url : !urlLessTwin(file, data, d, sameCriticFuzzy)) continue;
      if (!isTwin(file, data, name, d, sameCriticFuzzy)) continue;
    }
    // BRO-8245: no blanket percentage skip. detectBand on the donor's own record decides (highReliability); the audit's
    // predicate (published-score-star-band) bands a corroborated percentage (Reviews Hub 100% = 95-100), so skipping it
    // here left a published score the audit flags but the clamp never corrects (BRO-8039 Eurotrash, 88 vs a 100% twin).
    // star-reliability only checks percentage provenance for originalScore; a percentage in starRating/originalRating is unvetted.
    if (/%/.test(String(rating)) && !(typeof d.originalScore === 'string' && /%/.test(d.originalScore))) continue;
    const det = detectBand(ownRatingOnly(d)); // the donor's own record: outlet/text corroboration decide reliability
    if (!det || !det.band || !det.highReliability) continue;
    if (!found.has(`${det.band.floor}-${det.band.ceiling}`)) found.set(`${det.band.floor}-${det.band.ceiling}`, { file: name, data: ownRatingOnly(d) });
  }
  // Twins that disagree on the band: no safe call, leave the score alone.
  if (found.size !== 1) return null;
  return [...found.values()][0];
}

module.exports = { siblingRatingForClamp };
