/**
 * Manual-entry merge — the LAST write into reviews.json during a rebuild.
 *
 * manual-review-direct.js writes `manualEntry: true` reviews straight into
 * reviews.json. Every rebuild has to carry those forward, because the pipeline
 * regenerates reviews.json from review-texts and would otherwise drop them.
 *
 * The danger: this merge runs AFTER every dedup pass (URL dedup, outlet-name
 * dedup, fingerprint dedup). Anything it appends is appended unchecked. So the
 * match between a manual entry and its pipeline twin must be robust, or the
 * manual entry lands as a permanent phantom duplicate that no later pass can
 * ever collapse.
 *
 * Two ways the old showId+outletId+lowercased-criticName match failed live
 * (both confirmed in reviews.json 2026-08-02):
 *   - punctuation drift — "R. Scott Reedy" (manual) vs "R Scott Reedy"
 *     (pipeline byline capture) on wonder-regional-2026
 *   - byline disagreement — manual says "Chris Jones", the scraper captured
 *     "Christopher Borrelli", same Chicago Tribune article on iceboy-regional-2026
 *
 * Fix is two-layered:
 *   1. criticKey() folds punctuation + diacritics, so cosmetic byline drift
 *      still matches.
 *   2. When the name match fails, fall back to the URL. Same show + same
 *      article URL is the same review no matter whose name is on it:
 *      so it REPLACES rather than appends. The URL is the identity of record.
 *
 * @see scripts/rebuild-all-reviews.js (sole caller)
 */

const { isPlaceholderByline } = require('./placeholder-byline');
const { isRoundupUrl, isQuotingRoundupHostUrl, isRoundupPageAsReview } = require('./review-guards');
const { getSyndicationPrimaries } = require('./syndication-pairs');
const { publishedScoreViolation } = require('./published-score-star-band');

/**
 * BRO-7080 (BRO-4875 class): a manual entry whose URL is a multi-outlet roundup
 * page, credited to the roundup host itself, is the roundup scored as a review.
 * The rebuild flags such pipeline files isRoundupArticle; manual entries skipped
 * that check, so black-swan-regional-2026 published BroadwayWorld's
 * "Review-Roundup-BLACK-SWAN..." page at 85. A review merely SOURCED from a
 * quoting roundup (another outlet's critic) stays allowed.
 */
function isRoundupManualEntry(manual) {
  if (!manual || !manual.url) return false;
  if (!isRoundupUrl(manual.url).isRoundup) return false;
  if (!isQuotingRoundupHostUrl(manual.url)) return true;
  return isRoundupPageAsReview(manual);
}

const TIER_RANK = { complete: 5, truncated: 4, excerpt: 3, stub: 2, invalid: 1 };

function tierRank(review) {
  return TIER_RANK[review && review.contentTier] || 0;
}

/** Is this criticName the pipeline's no-byline sentinel rather than a person?
 * rebuild-all-reviews.js and review-file-writer.js both normalise a missing
 * byline to the literal string 'Unknown' (review-file-writer.js:707,
 * `sanitizeCriticName(input.criticName) || 'Unknown'`), and null/'' reach
 * reviews.json from older rows written before that default existed. Deliberately
 * an exact match on the sentinel, NOT a fuzzy "looks anonymous" test: a real
 * byline such as "Unknown Theatre Collective" must stay a distinct identity. */
function isUnknownByline(criticName) {
  if (criticName === null || criticName === undefined) return true;
  const s = String(criticName).trim();
  return s === '' || s.toLowerCase() === 'unknown';
}

/** A conservative byline check shared by the rebuild and concurrent merge.
 * Outlet names, generic desk terms and punctuation cannot supersede an
 * unbylined record. Without registry context, self-branded critics also
 * decline to anchor a deletion (isPlaceholderByline's defaultCritic caveat).
 */
function isMergeFossilAnchor(rec) {
  const name = rec && rec.criticName;
  return !isUnknownByline(name)
    && !isPlaceholderByline(name, rec && rec.outlet)
    && criticKey(name) !== 'unknown';
}

/**
 * Punctuation- and diacritic-insensitive critic key.
 * "R. Scott Reedy" and "R Scott Reedy" collapse to "r scott reedy".
 * "Kelly O'Hara" and "Kelly OHara" collapse to "kelly ohara".
 */
function criticKey(name) {
  if (!name || typeof name !== 'string') return 'unknown';
  return name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')   // strip combining accents
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, '')       // drop periods, apostrophes, hyphens
    .replace(/\s+/g, ' ')
    .trim() || 'unknown';
}

/**
 * Find the pipeline-produced review a manual entry corresponds to.
 * Name match first (the common case); URL match as the identity backstop.
 *
 * @param {object} manual - the manualEntry review
 * @param {object[]} reviews - pipeline-produced reviews
 * @param {(url: string) => string|null} normalizeUrl - caller's URL canonicalizer
 * @returns {{ review: object, matchedBy: 'critic'|'url' }|null}
 */
function findPipelineTwin(manual, reviews, normalizeUrl) {
  const sameSlot = (r) => r.showId === manual.showId && r.outletId === manual.outletId;

  const wantCritic = criticKey(manual.criticName);
  const byCritic = reviews.find(r => sameSlot(r) && criticKey(r.criticName) === wantCritic);
  if (byCritic) return { review: byCritic, matchedBy: 'critic' };

  // Byline disagreement — same article, different name on it. The URL decides.
  //
  // Deliberately NOT scoped to outletId: the outlet ID itself drifts. When a
  // canonical registry entry lists a bare domain (suntimes.com) and the article
  // lives on a subdomain (chicago.suntimes.com), provisionalOutletIdFromHost
  // mints a second outlet, so the manual entry and its pipeline twin disagree
  // on outletId and an outlet-scoped URL match cannot fire. That is exactly how
  // iceboy-regional-2026 kept Steven Oxman's Sun-Times review twice — pipeline
  // 'suntimes' scored 75 alongside the human's 'chicago-sun-times' correction of
  // 65, on one identical URL (found 2026-08-02, verifying the first fix).
  //
  // Safe because a URL identifies one page at one publisher: syndicated
  // republications live at different URLs, so show + URL is a true identity.
  const wantUrl = manual.url ? normalizeUrl(manual.url) : null;
  if (!wantUrl) return null;
  const byUrl = reviews.find(r =>
    r.showId === manual.showId && r.url && normalizeUrl(r.url) === wantUrl);
  if (byUrl) {
    return { review: byUrl, matchedBy: byUrl.outletId === manual.outletId ? 'url' : 'url-cross-outlet' };
  }

  return null;
}

/** True when the manual row points at a roundup/aggregator page and its scored twin has the critic's own url (BRO-7079). */
function manualUrlIsAggregatorOverOwn(manual, twin) {
  const { isAggregatorPageUrl } = require('./review-slot-guards');
  return !!(manual.url && twin && twin.url && isAggregatorPageUrl(manual.url) && !isAggregatorPageUrl(twin.url));
}

/**
 * Merge manual entries into the rebuilt review set, in place.
 *
 * Rules, in order:
 *   - a roundup page credited to its own host → refused (BRO-7080).
 *   - twin has scoreSource 'human-review' → pipeline already consumed the
 *     manual score from the source file; it is authoritative, skip.
 *   - unbylined manual with a bylined, finite-scored twin of at least the same
 *     content tier → keep the enriched pipeline row (BRO-2919).
 *   - twin has a score → replace it (a human score beats an LLM score).
 *   - no twin at all → append (a genuinely pipeline-less manual review); its score follows the printed rating of the
 *     same article on a same-title show when the two disagree (BRO-10331).
 *
 * @param {object[]} reviews - mutated in place
 * @param {object[]} manualEntries
 * @param {(url: string) => string|null} normalizeUrl
 * @param {{baseline?: Set<string>|null, priorHeld?: object[], showById?: Record<string, object>}} opts  held = unprovenanced rows displaced by a scored twin (full rows)
 * @returns {{held: object[], preserved: number, appended: number, matchedByUrl: number, matchedCrossOutlet: number, refusedRoundup: string[]}}
 */
function mergeManualEntries(reviews, manualEntries, normalizeUrl, opts = {}) {
  let preserved = 0;
  let appended = 0;
  let matchedByUrl = 0;
  let matchedCrossOutlet = 0;
  const refusedRoundup = [];
  const unprovenanced = [];
  const held = [];
  const twinless = [];
  const baseline = opts.baseline || null;

  // BRO-7319: rows held on an earlier rebuild (opts.priorHeld, kept in reviews.json _meta) are candidates again, so a
  // hand row displaced by a scored twin is re-evaluated every rebuild instead of vanishing. A current row with the
  // same key supersedes its held copy (it was re-entered, e.g. with --reason).
  const liveKeys = new Set(manualEntries.map(manualEntryKey));
  const candidates = manualEntries.concat((opts.priorHeld || []).filter(r => r && !liveKeys.has(manualEntryKey(r))));

  for (const row of candidates) {
    const manual = typedHandRow(row);
    const twin = findPipelineTwin(manual, reviews, normalizeUrl);

    if (twin && twin.review.scoreSource === 'human-review') continue;

    // BRO-7291 class 5: a hand row with no recorded reason (manualEntryReason) that is not in the grandfathered
    // baseline no longer outranks a scored pipeline twin forever (Arts Fuse: a stale hand row kept the wrong
    // critic and score through every rebuild). It is reported; the pipeline row stands.
    if (baseline && !hasManualProvenance(manual) && !baseline.has(manualEntryKey(manual))) {
      unprovenanced.push(manualEntryKey(manual));
      if (twin && Number.isFinite(twin.review.assignedScore)) {
        // keep the full row: the pipeline row stands now, but the human's correction is never lost
        if (!held.some(h => manualEntryKey(h) === manualEntryKey(manual))) held.push(manual);
        continue;
      }
    }

    // BRO-10318: grandfathering keeps an unexplained hand score only while the outlet's own printed rating allows it.
    // The Sun-Times prints 4/4 for Paranormal Activity; an old hand row kept showing 80. Held, so --reason restores it.
    if (twin && !hasManualProvenance(manual) && sameArticle(manual, twin.review, normalizeUrl) && contradictsPrintedRating(manual, twin.review)) {
      if (!held.some(h => manualEntryKey(h) === manualEntryKey(manual))) held.push(manual);
      continue;
    }

    if (twin && isUnknownByline(manual.criticName)
      && isMergeFossilAnchor(twin.review) && Number.isFinite(twin.review.assignedScore)
      && tierRank(twin.review) >= tierRank(manual)) continue;

    if (twin && twin.review.assignedScore) {
      const idx = reviews.indexOf(twin.review);
      // BRO-4192: designation (e.g. NYT Critics_Pick) is pipeline-derived from
      // the twin's canonical outlet URL on every rebuild; manual-review-direct
      // never sets it (0 of 119 manual entries carried one). Take the twin's
      // current value so a manual score never hides the badge — gun-and-powder
      // Paper Mill's NYT pick sat under a papermill.org PDF URL — and never
      // keeps a stale one the twin has since lost.
      const merged = { ...manual };
      if (twin.review.designation) merged.designation = twin.review.designation;
      else delete merged.designation;
      // BRO-7079 (BRO-4430 class): a manual score typed against a review
      // roundup keeps the roundup url, and this merge is the last write, so it
      // replaced the critic's own article url on every rebuild (Black Swan,
      // R. Scott Reedy). The human owns the score; the url and its date belong
      // to the twin when the manual url is an aggregator page and the twin's is not.
      if (manualUrlIsAggregatorOverOwn(manual, twin.review)) {
        merged.url = twin.review.url;
        if (twin.review.publishDate) merged.publishDate = twin.review.publishDate;
      }
      if (idx >= 0) reviews[idx] = merged;
      preserved++;
      if (twin.matchedBy.startsWith('url')) matchedByUrl++;
      if (twin.matchedBy === 'url-cross-outlet') matchedCrossOutlet++;
      continue;
    }

    if (!twin) {
      // BRO-7080 (BRO-4875 class): with no own review to attach the score to,
      // appending would publish the roundup page itself as the host's review.
      // When a twin exists the human score is kept and BRO-7079 swaps the url.
      if (isRoundupManualEntry(manual)) {
        refusedRoundup.push(`${manual.showId}|${manual.outletId}|${manual.url}`);
        continue;
      }
      reviews.push(manual);
      twinless.push(manual);
      preserved++;
      appended++;
    }
    // twin exists but has no score: pipeline knows the slot, manual adds
    // nothing scoreable — appending here would duplicate, so do nothing.
  }

  // After every hand row is placed, so the answer does not depend on their order: a stop page's own hand correction
  // has replaced its pipeline row by now and no longer lends the printed score.
  for (const m of twinless) reviews[reviews.indexOf(m)] = followPrintedRatingAcrossShows(m, reviews, normalizeUrl, opts.showById);

  const { reprints } = dropHandRowReprints(reviews, opts.showById);
  for (const r of reprints) if (r.manualEntry === true && !held.some(h => manualEntryKey(h) === manualEntryKey(r))) held.push(r);

  return { preserved, appended, matchedByUrl, matchedCrossOutlet, refusedRoundup, unprovenanced, held, reprints };
}

/**
 * BRO-9183: the rebuild's syndication check reads review files, and a hand row has none, so a reprint entered by hand
 * shipped next to the critic's original (Paranormal Activity in San Francisco: Local News Matters and Piedmont Exedra).
 * Drops, in place, a scored row whose critic also has a scored row at the outlet it reprints, when either one is a hand row
 * (pairs of pipeline rows were already judged from their files).
 */
function dropHandRowReprints(reviews, showById = null) {
  const scored = reviews.filter(r => r && Number.isFinite(r.assignedScore));
  const handShows = new Set(scored.filter(r => r.manualEntry === true).map(r => r.showId));
  const rows = scored.filter(r => handShows.has(r.showId));
  const reprints = new Set();
  for (const r of rows) {
    const same = rows.filter(p => p !== r && p.showId === r.showId && criticKey(p.criticName) === criticKey(r.criticName));
    const primaries = getSyndicationPrimaries(r.criticName, r.outletId,
      { show: showById && showById[r.showId], sameCriticOutlets: same.map(p => p.outletId) }); // outlets: the Yahoo/MSN portal rule
    for (const p of same) {
      if (!primaries.includes(p.outletId) || !(r.manualEntry === true || p.manualEntry === true)) continue;
      if (reprints.has(r) || reprints.has(p)) continue;
      reprints.add(tierRank(r) > tierRank(p) ? p : r); // like the file check, the fuller text wins over a cut-off original
    }
  }
  for (const r of reprints) reviews.splice(reviews.indexOf(r), 1);
  return { reprints: [...reprints] };
}

/** A critic can write twice about one show: the printed rating only speaks for the article it was printed on. */
function sameArticle(manual, twin, normalizeUrl) {
  const url = manual.url ? normalizeUrl(manual.url) : null;
  return !!url && !!twin.url && url === normalizeUrl(twin.url);
}

/** True when the scored twin satisfies its outlet's printed rating and the hand score does not. */
function contradictsPrintedRating(manual, twin) {
  if (!twin.originalRating || !Number.isFinite(twin.assignedScore)) return false;
  if (/aggregator|relay/i.test(String(twin.scoreSource || ''))) return false; // a relayed rating is not the outlet's own
  const breaks = (score) => (publishedScoreViolation(twin, score) || {}).kind === 'star-band';
  return breaks(manual.assignedScore) && !breaks(twin.assignedScore);
}

const SCORE_FIELDS = ['assignedScore', 'bucket', 'thumb', 'verdict', 'originalRating', 'scoreSource'];

/**
 * BRO-10331: a tour page repeats its stops' reviews as hand rows, so the BRO-10318 rule (which needs a twin on the same
 * show) never saw its copy: the Chicago stop showed the Sun-Times at 100 (4/4 printed), the tour page still showed 80.
 * When a pipeline row for the same critic's same article on a same-title show proves the hand score wrong, the copy takes
 * that row's score. Same title only: one column can rate several shows, and another show's stars say nothing here.
 * The typed score is kept in `handScore` and judged afresh on every rebuild (each rebuild reads its own last output), so
 * the copy follows a later correction on the stop page and returns to the typed score when the rating goes away.
 */
function followPrintedRatingAcrossShows(manual, reviews, normalizeUrl, showById) {
  if (hasManualProvenance(manual) || !showById) return manual;
  const title = (id) => String((showById[id] && showById[id].title) || '').trim().toLowerCase();
  const own = title(manual.showId);
  const critic = criticKey(manual.criticName);
  if (!own || critic === 'unknown') return manual;
  const source = reviews.find(r => r.manualEntry !== true && r.showId !== manual.showId && title(r.showId) === own
    && criticKey(r.criticName) === critic && sameArticle(manual, r, normalizeUrl) && contradictsPrintedRating(manual, r));
  if (!source) return manual;
  const copy = { ...manual, handScore: {} };
  for (const k of SCORE_FIELDS) {
    if (k in manual) copy.handScore[k] = manual[k];
    if (source[k] != null) copy[k] = source[k]; else delete copy[k];
  }
  return copy;
}

/** The hand row as it was typed, without a score borrowed on an earlier rebuild. */
function typedHandRow(row) {
  if (!row.handScore) return row;
  const { handScore, ...manual } = row;
  if (hasManualProvenance(manual)) return manual; // re-entered with a reason since: that score is the typed one
  for (const k of SCORE_FIELDS) { if (k in handScore) manual[k] = handScore[k]; else delete manual[k]; }
  return manual;
}

/** Grandfather / report key of a manual row. */
function manualEntryKey(r) { return `${r.showId}|${r.outletId}|${criticKey(r.criticName)}`; }
/** A hand row says who entered it and why (manual-review-direct.js --reason). */
function hasManualProvenance(r) { return !!(r && typeof r.manualEntryReason === 'string' && r.manualEntryReason.trim().length >= 8); }

/** BRO-7291 class 5: hand-maintained grandfather list (read-only here). Missing file -> null (legacy behaviour). */
const MANUAL_ENTRY_BASELINE = 'data/audit/manual-entry-baseline.json';
function loadManualEntryBaseline(root = require('path').join(__dirname, '..', '..')) {
  try { return new Set(JSON.parse(require('fs').readFileSync(require('path').join(root, MANUAL_ENTRY_BASELINE), 'utf8')).keys); } catch (_) { return null; }
}

module.exports = { typedHandRow, dropHandRowReprints, MANUAL_ENTRY_BASELINE, loadManualEntryBaseline, manualEntryKey, hasManualProvenance, isRoundupManualEntry, manualUrlIsAggregatorOverOwn, criticKey, tierRank, isUnknownByline, isMergeFossilAnchor, findPipelineTwin, mergeManualEntries };
