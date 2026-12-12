/**
 * Recouped-claim triage and rejection memory for the commercial pending queue.
 *
 * sweep-pending-commercial.js used to file a Linear card for EVERY pending
 * recouped claim (BRO-3807..3818, BRO-4560..4562, BRO-5009/5010):
 *   - stale duplicates: ID-keyed rows (wicked-2003) whose claim commercial.json
 *     already carries under the slug. reconcile-recoupment-claims.js closes
 *     those (isStaleDuplicate), but it runs AFTER the sweep, and until
 *     BRO-5049 its deletions were re-added by the push-time union merge, so
 *     the same rows were filed again every week.
 *   - wrong production: bare-slug keys resolve to the CURRENT production
 *     (bug -> the 2026 MTC revival, mamma-mia -> the 2025 tour stop) and
 *     carried recoupment articles about an earlier run or a tour.
 *
 * Decisions reuse the existing rules: isStaleDuplicate (recoupment-reconcile-
 * gate.js) and checkRecoupmentProduction (recoupment-production-guard.js).
 * The only rule added here is the tour-stop one: a Broadway engagement
 * recorded as a tour stop never recoups on its own.
 *
 * Accepting a claim always needs a person and a cited source (CLAUDE.md,
 * Commercial). Nothing here ever sets recouped:true.
 */

const { resolveCommercialSlug } = require('./commercial-slug-key');
const { isStaleDuplicate } = require('./recoupment-reconcile-gate');
const { checkRecoupmentProduction } = require('./recoupment-production-guard');
const { isRecoupedDesignation } = require('./commercial-designations');

const REJECTED = 'rejected-recouped-claim';

// Strip volatile URL bits (utm_*, fbclid, gclid, ref, hash, trailing slash) so
// a single article shared with different tracking params still matches a prior
// rejection. Ship-check P1: without this, the same NYT recoupment article
// keeps re-surfacing through trivial URL variations.
function normalizeUrl(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    u.hash = '';
    const drop = [];
    for (const k of u.searchParams.keys()) {
      if (k.startsWith('utm_') || ['fbclid', 'gclid', 'mc_eid', 'mc_cid', 'ref', 'source'].includes(k)) {
        drop.push(k);
      }
    }
    for (const k of drop) u.searchParams.delete(k);
    return u.toString().replace(/\/$/, '');
  } catch { return url; }
}

/** Normalized URLs in a recoupedSource, which is a bare URL or (deep research) prose with links. */
function urlsIn(text) {
  if (typeof text !== 'string') return [];
  // Sentence punctuation after a link in prose is not part of the URL.
  return (text.match(/https?:\/\/[^\s)\]>"']+/g) || []).map((u) => normalizeUrl(u.replace(/[.,;:!?]+$/, '')));
}

/** Every source URL an archive record says was rejected. */
function rejectedSourcesOf(record) {
  if (!record) return [];
  const out = new Set(Array.isArray(record.rejectedSources) ? record.rejectedSources : []);
  if (record.archivedReason === REJECTED) for (const u of urlsIn(record.recoupedSource)) out.add(u);
  return [...out];
}

/** Has this source URL been rejected for this show slug before? */
function isRejectedSource(archive, slug, url) {
  const norm = normalizeUrl(url);
  if (!norm) return false;
  return rejectedSourcesOf(archive && archive.shows && archive.shows[slug]).includes(norm);
}

/**
 * The rejected URL when EVERY URL a claim cites was rejected for this slug,
 * else null. A claim that also cites a new source still needs a person.
 */
function rejectedClaimSource(archive, slug, recoupedSource) {
  const urls = urlsIn(recoupedSource);
  if (!urls.length || !urls.every((u) => isRejectedSource(archive, slug, u))) return null;
  return urls[0];
}

/**
 * BRO-7496: deep research can say "Recouped" through the designation alone
 * (no recouped:true, no recoupedSource), citing the evidence only in sources[].
 * Such a row is a recoupment claim too. Its evidence is the recoupedSource
 * links when present, else every non-SEC source (an SEC filing only backs
 * the capitalization figure, never recoupment).
 */
function designationOnlyClaim(entry) {
  return !!entry && entry.recouped !== true && entry._recoupedClaim !== true && isRecoupedDesignation(entry.designation);
}

function claimEvidenceUrls(entry) {
  if (!entry) return [];
  const own = urlsIn(entry.recoupedSource);
  if (own.length) return own;
  if (!designationOnlyClaim(entry)) return [];
  return (Array.isArray(entry.sources) ? entry.sources : [])
    .filter((s) => s && typeof s.url === 'string' && s.type !== 'sec')
    .map((s) => normalizeUrl(s.url))
    .filter(Boolean);
}

/** rejectedClaimSource for a whole row: the rejected URL when EVERY claim evidence URL was rejected, else null. */
function rejectedClaimEvidence(archive, slug, entry) {
  const urls = claimEvidenceUrls(entry);
  if (!urls.length || !urls.every((u) => isRejectedSource(archive, slug, u))) return null;
  return urls[0];
}

/**
 * Write an archive record without losing earlier rejections: archive.shows
 * holds one record per key, so a later write (aged-out, another rejection)
 * would otherwise erase the URL the scraper must keep skipping.
 */
function writeArchiveRecord(archive, key, record) {
  archive.shows = archive.shows || {};
  const sources = new Set([...rejectedSourcesOf(archive.shows[key]), ...rejectedSourcesOf(record)]);
  archive.shows[key] = sources.size ? { ...record, rejectedSources: [...sources] } : record;
}

/** Record a rejected claim under the show slug (where the scraper looks it up). */
function recordRejection(archive, { slug, pendingKey, entry, detail, now }) {
  // A designation-only claim has no recoupedSource: remember its source links instead.
  const evidence = designationOnlyClaim(entry) ? claimEvidenceUrls(entry) : [];
  const own = Array.isArray(entry && entry.rejectedSources) ? entry.rejectedSources : [];
  writeArchiveRecord(archive, slug, {
    ...entry,
    ...(evidence.length ? { rejectedSources: [...new Set([...own, ...evidence])] } : {}),
    ...(pendingKey && pendingKey !== slug ? { pendingKey } : {}),
    archivedAt: now,
    archivedReason: REJECTED,
    archivedDetail: detail,
  });
}

/**
 * @param {string} key - pending-queue key
 * @param {object} entry - pending entry carrying a recouped claim
 * @param {{commercialShows?: object, showKeyIndex?: {bySlug: Map, byId: Map}}} ctx
 * @returns {null | {verdict: 'stale-duplicate'|'wrong-production'|'human-adjudicated', slug: string, reason: string}}
 *   null = a person must decide.
 */
function triageRecoupedClaim(key, entry, ctx = {}) {
  const { commercialShows, showKeyIndex, archive } = ctx || {};
  if (!showKeyIndex || !entry) return null;
  const { slug, show, resolved } = resolveCommercialSlug(key, entry, showKeyIndex);
  if (!resolved) return null;
  const existing = commercialShows && Object.prototype.hasOwnProperty.call(commercialShows, slug)
    ? commercialShows[slug]
    : null;

  if (isStaleDuplicate(existing, entry)) {
    return { verdict: 'stale-duplicate', slug, reason: `commercial.json "${slug}" already carries this recoupment, cited (${existing.recoupedDate || 'no date'})` };
  }

  // A reviewed claim can recur with the announcement month in place of the
  // actual recoupment month. Only suppress it when both dates are precise and
  // the archive identifies this production's pending key and the evidence
  // was reviewed already. Prose-only research can recur with sources[];
  // require the same prose and no new source URLs in that case.
  const reviewed = archive?.shows?.[slug];
  const prior = [reviewed, ...(reviewed?.priorReviews || [])].some(r => r &&
    (r.pendingKey === key || (slug === key && !r.pendingKey)) &&
    ['reviewed-duplicate', REJECTED].includes(r.archivedReason));
  const sourceUrls = row => (Array.isArray(row?.sources) ? row.sources : [])
    .map(source => normalizeUrl(source?.url)).filter(Boolean);
  const archivedUrls = new Set(sourceUrls(reviewed));
  const sameReviewedProse = typeof entry.recoupedSource === 'string' && !urlsIn(entry.recoupedSource).length &&
    entry.recoupedSource === reviewed?.recoupedSource && sourceUrls(entry).every(url => archivedUrls.has(url));
  const month = value => typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
  if (prior && (rejectedClaimEvidence(archive, slug, entry) || sameReviewedProse) && existing?.recouped === true && typeof existing.recoupedSource === 'string' &&
      /["“][^"”]+["”]/.test(existing.recoupedSource) &&
      month(existing.recoupedDate) && month(entry.recoupedDate) && entry.recoupedDate >= existing.recoupedDate) {
    return { verdict: 'reviewed-duplicate', slug, reason: `previously reviewed claim for ${key}; cited recoupment predates the claim` };
  }

  // BRO-8481: a person already ruled on this show (humanReviewedDesignation) and kept it unrecouped.
  // The apply gate never auto-applies over that lock, so the claim sat in the queue and the sweep
  // re-carded it every run (indecent-2017: 3 cards in 30 days). Reject it (recorded in the archive,
  // so the scraper skips the same sources); a high-confidence claim, or one whose sources are all new (none already cited on the locked row), still goes to a person.
  if (existing && existing.humanReviewedDesignation === true && existing.recouped !== true && entry.confidence !== 'high'
    && urlsIn(entry.recoupedSource).some((u) => JSON.stringify(existing).includes(normalizeUrl(u)))) {
    return { verdict: 'human-adjudicated', slug, reason: `human-adjudicated: "${slug}" is locked (humanReviewedDesignation) as not recouped; claim is not high-confidence evidence` };
  }

  const check = checkRecoupmentProduction({ show, recoupedDate: entry.recoupedDate, url: urlsIn(entry.recoupedSource)[0] });
  if (!check.ok) return { verdict: 'wrong-production', slug, reason: `wrong production: ${check.reason}` };

  if (existing && (existing.productionType === 'tour-stop' || existing.designation === 'Tour Stop')) {
    return { verdict: 'wrong-production', slug, reason: `wrong production: "${slug}" is a tour-stop engagement; recoupment belongs to the tour or the original run` };
  }
  return null;
}

module.exports = {
  REJECTED,
  normalizeUrl,
  urlsIn,
  isRejectedSource,
  rejectedClaimSource,
  designationOnlyClaim,
  claimEvidenceUrls,
  rejectedClaimEvidence,
  writeArchiveRecord,
  recordRejection,
  triageRecoupedClaim,
};
