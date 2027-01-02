/**
 * Write-topology invariant: when a review file's `url` moves to a DIFFERENT
 * canonical article, state derived from the OLD url must not survive the write.
 *
 * JCS Palladium opening week (2026-07-08..10, Notion 399637c5-416f-81fc): the
 * real Guardian/Telegraph/Standard/FT/Daily Mail reviews were discovered and
 * merged IN PLACE into outlet--critic files still carrying Hello Dolly state
 * from the URL each file used to hold — wrongShow/wrongProduction flags,
 * westEndTheatreExcerpt, aggregatorStars, llmScore — so every real review was
 * suppressed. Manual wrongShowReason flags made it worse: the replacement path
 * honors manual flags, so writers merged the new URL into the flagged file.
 * Flagging a file for its URL is really flagging the URL; the file identity
 * (outlet--critic) outlives the URL.
 *
 * Rule: a field is cleared only when its post-merge value is IDENTICAL to the
 * existing on-disk value — i.e. it provably rode along from the old-URL record.
 * A fresh value supplied by the incoming write always survives.
 *
 * Manual-clear fields (wrongShowManualClear, wrongProductionManualClear,
 * humanReview*, allow*) are never touched — a manual clear stays valid across
 * URL changes. A manual wrongShowReason, by contrast, means the OLD url was
 * wrong; a different-URL write is exactly the recovery case, so it clears.
 * Exception (BRO-2868): reasons in WRONG_SHOW_URL_INDEPENDENT_REASON_PREFIXES
 * (one-shot operator/audit decisions about which show directory the file
 * belongs in) are about neither the URL nor the body, so they survive.
 *
 * Manual 'Tour transfer' wrongProduction flags are preserved. The automatic
 * date guards ('Pre-opening guard' etc.) are NOT: they were computed from the
 * old article's publishDate, which this invariant also clears; the rebuild
 * re-derives them fresh from the new URL's date.
 *
 * The clear is recorded in `_urlChangedClear` ({from, to, at, cleared}), which
 * review-write-guard.js protects and isIntentionalClear() honors, so the CI
 * push-restore machinery (push-review-texts/action.yml,
 * restore-protected-fields.js) does not resurrect the cleared fields from the
 * committed state on the next rebase.
 *
 * Called from the three write chokepoints:
 *   - safeWriteReview() (review-write-guard.js) — sweep-we-aggregators,
 *     review-file-writer (poller/ingest), collect-review-texts, etc.
 *   - mergeReviews() (review-normalization.js) — gather-reviews merge paths,
 *     which write raw fs.writeFileSync and never reach safeWriteReview.
 *   - gather-reviews.js wrongShow/wrongProd URL-replacement branch (~3320) —
 *     builds a fresh `replacement` record, so its clears happen by OMISSION;
 *     the invariant records those in the breadcrumb (see below) so the CI
 *     push-restore doesn't resurrect them.
 */

const { REPLACE_CLEAR_FIELDS } = require('./wrongprod-replacement-preserve');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { WRONG_PRODUCTION_PROVENANCE_FIELDS } = require('./wrongproduction-provenance');
// BRO-2828. The date-guard carve-out below matches on wrongProductionNote
// prefixes, but the anticipatory pre-opening gate writes wrongProductionReason
// and never a Note — so a pure publishDate-vs-openingDate verdict could never
// take the carve-out and was wiped by every canonical URL change, even when a
// genuinely new publishDate arrived to re-evaluate it against. Same registry
// the preserve-on-URL-recovery predicate uses, so the two agree by construction.
// (No require cycle: wrong-production-autoclear.js imports only date-utils.)
const { DATE_ONLY_AUTO_REASONS, isUrlIndependentWrongShowReason } = require('./wrong-production-autoclear');

// Everything derived from (or fetched via) the file's URL. REPLACE_CLEAR_FIELDS
// carries the wrong-flag / content-state / fetch-state families; the rest are
// the JCS gaps: aggregator excerpts+stars, LLM scores, and the old article's
// text + text metadata.
const URL_DERIVED_FIELDS = Array.from(new Set([
  ...REPLACE_CLEAR_FIELDS,
  ...EXCERPT_FIELDS,
  'aggregatorStars', 'aggregatorStarsSource',
  'llmScore', 'llmMetadata', 'ensembleData',
  'assignedScore', 'bucket', 'llmConfidence', 'scoreSource',
  'originalScore', 'originalScoreSource', 'originalScoreNormalized',
  'originalScoreType', 'originalRating', 'originalScoreCapturedFrom',
  'fullText', 'textFetchedAt', 'textWordCount', 'textStatus', 'textQuality',
  'sourceMethod', 'isFullReview',
  'wrongFullText', 'wrongAttribution', 'wrongArticle', 'showNotMentioned',
  // "Not a review" verdict on the OLD url's article (CV-promoted or classifier-
  // set). Kept, it excluded the real review a url correction pointed at
  // (BRO-4430: The Pass NYTG show page, NYSR Finkle's file after it was moved
  // off Frank Scheck's review). The new url's article is re-verified on fetch.
  'isNonReview', 'isNonReviewReason',
  'isRoundupArticle', 'isCombinedReview',
  'wrongProductionAutoCleared', 'wrongProductionAutoClearedAt',
  'urlPlaceholderSuspect',
  // BRO-7171 Stage 4: "the OLD url's text cannot be recovered" says nothing about a new url.
  'textUnrecoverable',
  // rediscover-review-urls.js Phase 2 refusal of THIS url's redirect; moot once the url moves.
  'redirectRefused',
  // The OLD url's 404/410 (rediscover-review-urls Phase 2, gap-recovery
  // driver). text-gap-classify reads it as URL_DEAD, so a stale one would
  // mark a corrected url dead (BRO-7171).
  'httpStatus',
  // Salvaged from the old URL's walled page (walled-page-meta.js).
  'outletStandfirst', 'outletHeadline', 'walledPageMetaAt', 'walledPageMetaCheckedAt',
  // Headline + standfirst of the OLD page (page-meta-evidence.js, BRO-5794) and its recheck stamps.
  'metaExcerpt', 'metaExcerptSource', 'metaExcerptAt', 'metaEvidenceCheckedAt', 'metaEvidenceCheckResult', 'metaEvidenceRulesVersion',
  // The old ARTICLE's publish date. Leaving it makes the fix defeat itself:
  // the rebuild's date guards re-flag the cleared file from the stale date,
  // and the Tour-transfer carve-out below would then preserve that flag across
  // any later correction. Cleared here (when carried over), re-derived by
  // collect-review-texts from the new URL's page.
  'publishDate', 'publishDateVerified', 'publishDateSource',
  // Where and when that date was read (BRO-9922): handled with publishDate below.
  'dateSource', 'dateReadAt',
  // Exact post time read off the OLD url's page (BRO-8035).
  'pagePublishedAt',
  // Dedup pointers key on URL (duplicateOf) or on fullText fingerprint
  // (duplicateTextOf) — both are old-URL-derived. duplicateClearReason is set
  // alongside so the push-restore exception breadcrumb machinery honors it.
  'duplicateOf', 'duplicateReason', 'duplicateTextOf',
  // Show-linkage written for the OLD article (BRO-6676, The Heart / Cititour
  // 2026-10-30): a file created from a Heart of Rock and Roll URL kept
  // combinedWith ['heart-of-rock-and-roll-2024'] and playbillVerdictUrl after
  // its url was corrected, so the combinedWith exclusions kept hiding the
  // corrected review. Re-derived by the aggregators from the new URL.
  'combinedWith', 'playbillVerdictUrl',
]));

// wrongProductionNote prefixes preserved across URL changes. The MANUAL
// 'Tour transfer' family ALWAYS survives. The automatic date guards survive
// only while their publishDate basis survives (see applyUrlChangeInvariant):
// clearing a date guard while a publishDate remains on the record creates an
// early-dated-but-unflagged state that reds the validate-data
// [wrong-production-by-date] CI gate until the next rebuild re-derives the
// flag (observed pre-existing on care-west-end-2026, 2026-07-11). When the
// date clears too, the state is consistent (dateless + unflagged) and the
// rebuild re-derives everything from the new URL's real date.
const MANUAL_WP_PREFIXES = ['Tour transfer'];
const AUTO_DATE_WP_PREFIXES = ['Pre-opening guard', 'Date guard', 'Dateless show'];
// Kept for external references/tests: prefixes that can survive a URL change.
const DATE_BASED_WP_PREFIXES = [...MANUAL_WP_PREFIXES, ...AUTO_DATE_WP_PREFIXES];

// The wrongProduction family that the date-guard/Tour-transfer carve-out
// preserves AS A UNIT. BRO-2740: the provenance breadcrumbs belong here, not
// just the flag triple. Two failure modes, one list:
//   - carve-out NOT taken (the common case): the loop below deletes the flag,
//     and without these names it left `wrongProductionDetectedBy` / `Detail` /
//     `DetectedAt` on the record — 138 of the 156 orphaned files measured on
//     2026-09-02 have exactly that shape (flag key absent, no
//     `wrongProductionAutoCleared` breadcrumb, provenance intact).
//   - carve-out TAKEN (a preserved 'Tour transfer' / in-date-basis guard): the
//     flag survives, so its provenance must survive with it. Preserving the
//     flag while deleting the reason it was set would strand the mirror-image
//     orphan — a flag no auditor can explain.
// Sourced from wrongproduction-provenance.js so a new detector field is
// covered by both paths at once. These names also reach URL_DERIVED_FIELDS via
// REPLACE_CLEAR_FIELDS above, which is what makes the deletion happen at all.
const WP_FIELDS = new Set([
  'wrongProduction', 'wrongProductionNote', 'wrongProductionReason',
  ...WRONG_PRODUCTION_PROVENANCE_FIELDS,
]);

// BRO-4551. wrongAttribution is URL-derived when it says "this ARTICLE has a
// different author" (BRO-4430) but identity-derived when it says "this
// critic/outlet PAIR is impossible" (a WaPo staff critic filed under Variety,
// a byline typo of another critic). The latter is a verdict on the file's
// (criticName, outletId) key, which a URL swap does not change: BRO-4546
// reverted mj-2022 variety--peter-marks to a variety.com URL, the invariant
// wiped wrongAttribution (leaving an orphaned reason), the row became
// includable and leaked `variety` into Peter Marks' knownOutlets.
const IDENTITY_ATTRIBUTION_REASON = /\bcritic, not\b|^Typo of /i;
function _preservesIdentityAttribution(existing, merged) {
  if (!existing || existing.wrongAttribution !== true) return false;
  if (typeof existing.wrongAttributionReason !== 'string'
    || !IDENTITY_ATTRIBUTION_REASON.test(existing.wrongAttributionReason)) return false;
  return existing.criticName === merged.criticName && existing.outletId === merged.outletId;
}

function _noteStartsWith(existing, prefixes) {
  const note = existing && existing.wrongProductionNote;
  return typeof note === 'string' && prefixes.some((p) => note.startsWith(p));
}

// The reason-keyed sibling of _noteStartsWith(AUTO_DATE_WP_PREFIXES): a
// wrongProduction verdict derived purely from publishDate, carried in
// wrongProductionReason rather than a Note. Granted the identical carve-out —
// preserved only when the publishDate basis SURVIVES the URL change, so the
// rebuild can re-evaluate it against the new date and auto-clear if in-window.
// A stale date still clears the flag with it (BRO-2828).
function _reasonIsDateOnly(existing) {
  const reason = existing && existing.wrongProductionReason;
  return typeof reason === 'string' && DATE_ONLY_AUTO_REASONS.has(reason);
}

function _valuesEqual(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

// Format-insensitive publishDate equality ('2023-10-12' vs 'October 12, 2023'
// are the SAME carried-over date — string deep-equal would treat the re-format
// as a fresh value and keep the stale date under the new URL).
function _publishDayKey(v) {
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = v.trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(t)) return t.slice(0, 10);
  const ms = Date.parse(t);
  if (Number.isNaN(ms)) return null;
  // Verbose dates parse as LOCAL midnight; shifting +12h before taking the
  // UTC day lands inside the intended calendar day for any offset within ±12h.
  return new Date(ms + 12 * 3600 * 1000).toISOString().slice(0, 10);
}

function _publishDatesEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  const ka = _publishDayKey(a);
  const kb = _publishDayKey(b);
  return !!ka && !!kb && ka === kb;
}

/**
 * True when the write moves the record to a different canonical URL.
 * Normalization-only differences (protocol, www, trailing slash, tracking
 * params, AMP suffix) are NOT a URL change.
 */
function urlCanonicallyChanged(existingUrl, newUrl) {
  if (!existingUrl || !newUrl) return false;
  if (typeof existingUrl !== 'string' || typeof newUrl !== 'string') return false;
  if (existingUrl.includes('undefined')) return false; // broken-URL repair, not a change
  // A garbage INCOMING url must never trigger a full state wipe — only a real,
  // fetchable replacement article counts as a URL change.
  if (newUrl.includes('undefined') || !/^https?:\/\//i.test(newUrl)) return false;
  // BRO-7304: a URL with embedded whitespace is a scrape artifact, not an article move.
  if (/\s/.test(newUrl.trim())) return false;
  // Lazy require — review-normalization lazy-requires this module back.
  const { normalizeUrl } = require('./review-normalization');
  if (isMalformedUrlRepair(existingUrl, newUrl, normalizeUrl)) return false;
  // BRO-10558: a stray quote, bracket or word stuck to the end of either url is not an article move.
  const { trimTrailingUrlJunk } = require('./relative-review-url');
  const clean = (u) => normalizeUrl(trimTrailingUrlJunk(u) || u);
  return clean(existingUrl) !== clean(newUrl);
}

/**
 * BRO-5075: true when `existingUrl` is not an absolute url and `newUrl` is its
 * one deterministic repair (relative-review-url.js: a BroadwayWorld
 * "/<region>/article/..." path given its host, "hhttp://"/" https://" typos,
 * "www.x.com/..." given a scheme). Same article, so nothing derived from it is
 * stale: without this every such repair wiped the file's score and flags.
 * The BWW host is only inferred when the new url is on broadwayworld.com.
 */
function isMalformedUrlRepair(existingUrl, newUrl, normalizeUrl) {
  // BRO-6981: a url glued to a copy of itself is absolute but still malformed.
  const doubled = require('./relative-review-url').collapseRepeatedUrl(existingUrl);
  if (doubled) return normalizeUrl(doubled) === normalizeUrl(newUrl);
  if (/^https?:\/\//i.test(existingUrl)) return false;
  let outletId = null;
  try { if (/(^|\.)broadwayworld\.com$/i.test(new URL(newUrl).hostname)) outletId = 'broadwayworld'; } catch { return false; }
  const { fixedUrl } = require('./relative-review-url').classifyRelativeUrl(existingUrl, outletId);
  return !!fixedUrl && normalizeUrl(fixedUrl) === normalizeUrl(newUrl);
}

/**
 * BRO-2869: true when moving a review from `previousUrl` to `newUrl` is a real
 * "we recovered a DIFFERENT article" swap, the only case the wrong_content
 * recovery cleanup (collect-review-texts.js) may act on. A cosmetic flip
 * (urlCanonicallyChanged() === false) is the same article, so exclusion flags
 * stay. A missing/broken previous url (no_url / fabricated recovery) has
 * nothing to compare against and still counts as a recovery.
 */
function isDifferentArticleRecovery(previousUrl, newUrl) {
  if (!previousUrl || typeof previousUrl !== 'string' || previousUrl.includes('undefined')) return true;
  return urlCanonicallyChanged(previousUrl, newUrl);
}

/**
 * True when `newUrl` is a swap BACK to the url this file held before its most
 * recent URL-change clear (existing._urlChangedClear.from) — i.e. an
 * aggregator/poller is flip-flopping the file's url between two variants that
 * normalizeUrl() treats as different articles (BRO-121: most often an
 * untracked query param a source cites inconsistently, e.g. Independent's
 * ?loginSuccessful=true paywall-login-gate param). Each direction of the
 * cycle otherwise re-triggers applyUrlChangeInvariant and wipes
 * llmScore/fullText/aggregatorStars/etc every poll.
 *
 * Reads the breadcrumb `applyUrlChangeInvariant` already stamps on every real
 * URL change, so this needs no new state and works from either write
 * chokepoint (mergeReviews, review-write-guard.js's safeWriteReview).
 *
 * Only catches the immediate two-url reversal (A->B->A), not a slower 3+-way
 * oscillation (A->B->C->A) — the breadcrumb only records the single most
 * recent hop. That mirrors the ticket's "ping-pong" framing; a longer cycle
 * needs a history, not a single breadcrumb.
 *
 * Requires prior.to to still match the file's CURRENT url (same integrity
 * check applyUrlChangeInvariant's own chain-carry logic applies before
 * trusting a breadcrumb, see below) — a write path that changes `url`
 * without going through the invariant (a manual edit, a restored field from
 * committed state) leaves the breadcrumb stale, and trusting `.from` alone
 * would wrongly block a genuinely new, unrelated url that happens to match
 * an old `from`.
 */
function isUrlFlipFlop(existing, newUrl) {
  if (!existing || !newUrl) return false;
  const prior = existing._urlChangedClear;
  if (!prior || !prior.from || !prior.to) return false;
  const { normalizeUrl } = require('./review-normalization');
  if (normalizeUrl(String(prior.to)) !== normalizeUrl(existing.url)) return false;
  return normalizeUrl(String(prior.from)) === normalizeUrl(newUrl);
}

/**
 * Enforce the invariant on a post-merge record. Mutates `merged` in place.
 *
 * CONTRACT: `merged` must be the COMPLETE record that will be written to disk
 * (fully merged, or a fully-materialized replacement) — never a sparse patch.
 * Omission-recording treats any URL-derived field absent from `merged` but
 * present on `existing` as an intentional clear and breadcrumbs it, which
 * would suppress legitimate restores if `merged` were a partial record.
 *
 * @param {object} existing - The on-disk record BEFORE the write
 * @param {object} merged - The record about to be written (already merged)
 * @param {object} [opts]
 * @param {string} [opts.fileLabel] - For log context
 * @param {Set<string>} [opts.preserveFields] - Fields exempt from clearing.
 *   Used by gather-reviews' replacement branch to honor its aggregator-signal
 *   contract (computeReplacementPreserve AGGREGATOR_FIELDS: show-keyed roundup
 *   data, independent of the file's URL).
 * @param {boolean} [opts.force] - Skip the URL-change and same-article body gates and
 *   clear regardless. For callers (maybeUpgradeUrl) that already decided the
 *   OLD content is bad and are about to refetch — a cosmetic-only URL swap
 *   (tracking params, protocol, trailing slash, AMP suffix) still means the
 *   file's wrongProduction/contentVerification verdict was about content
 *   that's being discarded, even though normalizeUrl() calls the two URLs
 *   the same article (#483).
 * @returns {{ changed: boolean, cleared: string[] }}
 */
function applyUrlChangeInvariant(existing, merged, { fileLabel = '?', preserveFields = null, force = false } = {}) {
  if (!existing || !merged) return { changed: false, cleared: [] };
  if (!force && !urlCanonicallyChanged(existing.url, merged.url)) {
    return { changed: false, cleared: [] };
  }
  // BRO-10259: normalizeUrl distinguishes legacy hosts and Variety section/slug
  // respellings of one article. Protect its stored body here, for every writer,
  // using the same proof as mergeReviews/maybeUpgradeUrl. Flagged or inadequate
  // bodies still clear, and an explicit forced recovery still wins.
  if (!force && require('./review-normalization').holdsBodyForSameArticle(existing, merged.url)) {
    return { changed: false, cleared: [] };
  }

  // Decide the publishDate's fate FIRST — the automatic date-guard flags are
  // coupled to it. A date clears when it's carried over from the old record
  // (format-insensitive: an aggregator re-supplying 'October 12, 2023' for a
  // stored '2023-10-12' is the same stale date) or dropped by omission.
  // Empty covers undefined AND explicit null/'' — outlet-listing-poller
  // writes publishDate:null, which must count as "date basis gone", not as a
  // fresh date (else stale Date-guard flags strand on a dateless record).
  const _emptyDate = (v) => v === undefined || v === null || v === '';
  const publishDateWillClear = _emptyDate(merged.publishDate)
    ? !_emptyDate(existing.publishDate)
    : _publishDatesEqual(merged.publishDate, existing.publishDate);
  // Preserve WP fields for: manual 'Tour transfer' flags (always), and
  // automatic date guards whose publishDate basis SURVIVES (a genuinely new
  // date arrived) — the rebuild re-evaluates the guard against that date and
  // auto-clears it if in-window. Clearing the flag while a date remains would
  // red the validate-data [wrong-production-by-date] gate until the rebuild.
  // The reason-keyed leg additionally requires a real publishDate on the
  // incoming record. !publishDateWillClear is TRUE for a record that never had
  // a date at all, and a dateless record gives a publishDate-derived verdict
  // nothing to stand on — preserving it there would strand an unclearable flag
  // (the rebuild's anticipatory auto-clear needs reviewDate to even enter) and
  // would break the BRO-2740 contract that a dateless anticipatory flag clears
  // with its URL. The note-keyed legs are left exactly as they were.
  const mergedHasPublishDate = !_emptyDate(merged.publishDate);
  const preserveDateBasedWp = _noteStartsWith(existing, MANUAL_WP_PREFIXES)
    || (_noteStartsWith(existing, AUTO_DATE_WP_PREFIXES) && !publishDateWillClear)
    || (_reasonIsDateOnly(existing) && !publishDateWillClear && mergedHasPublishDate);
  const preserveUrlIndependentWrongShow = existing.wrongShow === true
    && isUrlIndependentWrongShowReason(existing.wrongShowReason);
  if (preserveUrlIndependentWrongShow) {
    // Replacement-style writers hand us a fresh record that omits the verdict.
    for (const f of ['wrongShow', 'wrongShowReason']) {
      if (merged[f] === undefined) merged[f] = existing[f];
    }
  }
  const preserveIdentityAttribution = _preservesIdentityAttribution(existing, merged);
  if (preserveIdentityAttribution) {
    // Replacement-style writers hand us a fresh record that omits the verdict.
    for (const f of ['wrongAttribution', 'wrongAttributionReason']) {
      if (merged[f] === undefined) merged[f] = existing[f];
    }
  }
  const dateProvenanceCarried = _valuesEqual(merged.dateSource, existing.dateSource) && _valuesEqual(merged.dateReadAt, existing.dateReadAt);
  const cleared = [];
  for (const field of URL_DERIVED_FIELDS) {
    if (preserveFields && preserveFields.has(field)) continue;
    if (preserveIdentityAttribution && field === 'wrongAttribution') continue;
    if (preserveUrlIndependentWrongShow && (field === 'wrongShow' || field === 'wrongShowReason')) continue;
    if (preserveDateBasedWp && WP_FIELDS.has(field)) continue;
    if (field === 'publishDate') {
      if (!publishDateWillClear) continue;
      if (merged.publishDate !== undefined) {
        delete merged.publishDate; // includes explicit null/'' — basis gone
        cleared.push('publishDate');
      } else if (existing.publishDate !== undefined && existing.publishDate !== null) {
        cleared.push('publishDate'); // omission
      }
      continue;
    }
    if (field === 'dateSource' || field === 'dateReadAt') {
      // They share the date's fate: gone with a cleared date, kept with a preserved one. A new date keeps
      // them only when this write read it itself, which shows as a different source or read time.
      if (preserveFields && preserveFields.has('publishDate')) continue;
      if (!publishDateWillClear && !dateProvenanceCarried) continue;
      if (merged[field] === undefined && existing[field] === undefined) continue;
      delete merged[field];
      cleared.push(field);
      continue;
    }
    if (merged[field] === undefined) {
      // Cleared BY OMISSION: the old record had this URL-derived field and the
      // replacement-style write dropped it. Nothing to delete, but it must go
      // in the breadcrumb — otherwise the push-restore sees an emptied
      // PROTECTED field with no intentional-clear signal and resurrects the
      // committed value (exactly the JCS resurrection failure mode).
      if (existing[field] !== undefined) cleared.push(field);
      continue;
    }
    // Only clear values that provably came from the old-URL record; a fresh
    // value supplied by the incoming write differs and survives.
    if (!_valuesEqual(merged[field], existing[field])) continue;
    delete merged[field];
    cleared.push(field);
  }

  // BRO-3122. A SUPPRESSING manual tier (invalid/stub/excerpt/truncated) is an
  // adjudication of the OLD url's content. It survived the URL move (the field
  // is not URL-derived by name), so a recovery job that repointed a flagged
  // placeholder onto the real, not-yet-published review url planted a permanent
  // suppressor there (jane-eyre-off-west-end-2026 london-box-office--phil-willmott,
  // 2026-09-08). 'complete' is the opposite kind of override (operator-trusted
  // text) and stays. Same carried-over rule as the loop above: a fresh value
  // supplied by the incoming write survives.
  if (!(preserveFields && preserveFields.has('manualContentTier'))
    && typeof existing.manualContentTier === 'string'
    && existing.manualContentTier !== 'complete') {
    if (merged.manualContentTier === undefined) {
      cleared.push('manualContentTier'); // omission
    } else if (_valuesEqual(merged.manualContentTier, existing.manualContentTier)) {
      delete merged.manualContentTier;
      cleared.push('manualContentTier');
    }
    // Tier + reason classifyContentTier() stamped FROM that override
    // ("Manual override (manualContentTier: X)") are derived state too: they
    // survive via tierReason (not URL-derived by name) and via the fetch-first
    // path's NEW_ERA_FETCH_FIELDS preserve, leaving a suppressing contentTier
    // with its explanation gone.
    if (cleared.includes('manualContentTier')) {
      const MANUAL_TIER_REASON = /^Manual override \(manualContentTier:/;
      const fromManual = ['tierReason', 'contentTierReason']
        .some((f) => typeof merged[f] === 'string' && MANUAL_TIER_REASON.test(merged[f]));
      if (fromManual) {
        for (const f of ['tierReason', 'contentTierReason', 'contentTier']) {
          if (merged[f] === undefined) continue;
          delete merged[f];
          if (!cleared.includes(f)) cleared.push(f);
        }
      }
    }
  }

  // BRO-2740, second pass: provenance is cleared AS A UNIT with the flag, not
  // value-by-value. The loop above only deletes a field whose post-merge value
  // is IDENTICAL to the on-disk one — a deliberate rule, because a fresh value
  // supplied by the incoming write must survive. Provenance breaks that rule:
  // collect-review-texts.js:4401 re-stamps `wrongProductionDetectedAt` with
  // `new Date().toISOString()` on every pass, so its value ALWAYS differs and
  // it always survived, while `wrongProduction` (true both sides) was deleted.
  // Measured on the first cut of this fix: url A→B with a re-stamped detector
  // block cleared wrongProduction/Reason/Detail/DetectedBy and stranded
  // DetectedAt + anticipatoryGateDaysBeforeOpening — a fresh orphan produced
  // by the very code meant to stop them (found by review, not by the tests).
  //
  // A "fresh" provenance value is not independent evidence: it describes a
  // flag that is now gone, so it must go too. Conversely, when the flag is
  // still standing after the loop — the carve-out preserved it, or the
  // incoming write raised a genuinely new one on a record that was not
  // previously flagged — provenance is kept, which is the mirror-image orphan
  // this same commit guards against.
  if (!merged.wrongProduction) {
    for (const field of WRONG_PRODUCTION_PROVENANCE_FIELDS) {
      if (preserveFields && preserveFields.has(field)) continue;
      if (merged[field] === undefined) continue;
      delete merged[field];
      if (!cleared.includes(field)) cleared.push(field);
    }
  }

  // Chain-carry a prior breadcrumb: across A→B→C hops, hop 2's own clear list
  // may be empty (everything already cleared at hop 1) — but the era gate in
  // isIntentionalClear keys on breadcrumb.to, so a stale {to: B} breadcrumb
  // stops being honored once the file is at url C and the push-restore would
  // resurrect hop 1's fields. Carry the prior cleared[] into the new era when
  // the prior breadcrumb chains (prior.to == the url we're moving away from).
  let priorCleared = [];
  // Read the prior breadcrumb from `merged` OR `existing`: gather-reviews'
  // replacement branch builds a fresh record that never carries the old
  // _urlChangedClear forward, and hop-1's cleared fields are absent from BOTH
  // sides there (so omission-recording can't see them either) — only the
  // existing record's breadcrumb preserves the chain (ship-check 2026-07-11).
  const prior = merged._urlChangedClear || existing._urlChangedClear;
  if (prior && Array.isArray(prior.cleared) && prior.to) {
    try {
      const { normalizeUrl } = require('./review-normalization');
      if (normalizeUrl(String(prior.to)) === normalizeUrl(existing.url)) {
        priorCleared = prior.cleared;
      }
    } catch { /* unparseable prior — drop it */ }
  }
  // BRO-6676: firstSeenAt dates the OLD document. Kept, the rebuild's
  // collected-before-previews guard compares it to the show's preview date and
  // re-flags the corrected review (Cititour: firstSeenAt 09-27 from the Heart
  // of Rock and Roll URL, previews 10-08). The corrected URL is first seen now.
  // Only a real move resets it: a force:true cosmetic swap (tracking params,
  // AMP) is the same article and keeps its date (review-file-writer.js:74-80).
  if ((existing.firstSeenAt !== undefined || merged.firstSeenAt !== undefined)
      && urlCanonicallyChanged(existing.url, merged.url)) {
    if (existing.firstSeenAt !== undefined) merged.firstSeenAtPriorUrl = existing.firstSeenAt;
    merged.firstSeenAt = new Date().toISOString();
    if (!cleared.includes('firstSeenAt')) cleared.push('firstSeenAt');
  }

  const allCleared = Array.from(new Set([...priorCleared, ...cleared]));
  if (allCleared.length === 0) return { changed: false, cleared };

  if (cleared.includes('duplicateOf') || cleared.includes('duplicateTextOf')) {
    merged.duplicateClearReason = `auto-cleared at write: url changed ${existing.url} → ${merged.url}`;
  }
  // The old article's text is gone (or was never valid for this URL) — signal
  // the collector to fetch the new URL. needsRefetch + urlCorrectedFrom is the
  // pair collect-review-texts.js reads to bypass wrong-content cooldowns.
  if (!merged.fullText) {
    merged.needsRefetch = true;
    if (!merged.urlCorrectedFrom) merged.urlCorrectedFrom = existing.url;
  }

  // Durable breadcrumb: protected in PROTECTED_FIELDS and honored by
  // isIntentionalClear(), so CI rebase-restores don't resurrect cleared fields.
  merged._urlChangedClear = {
    from: existing.url,
    to: merged.url,
    at: new Date().toISOString(),
    cleared: allCleared,
  };

  if (cleared.length > 0) {
    console.warn(`[url-changed] ${fileLabel}: cleared old-URL-derived fields (${cleared.join(', ')}) — url ${existing.url} → ${merged.url}`);
  }
  return { changed: true, cleared };
}

/**
 * Convenience wrapper for the common raw-writer shape: read a review file,
 * move its url, stamp discovery metadata, write back — with the invariant
 * enforced and an atomic write. Replaces the inline
 * read→mutate→writeFileSync blocks in collect-review-texts,
 * rediscover-review-urls, and the enrich/merge one-offs, which each updated
 * `url` in place while old-URL-derived state (flags, excerpts, stars, LLM
 * scores, text) survived (Notion 39a637c5-416f-81d6).
 *
 * Also unlinks the data/llm-scores/{showId}/{file} sidecar when the invariant
 * cleared llmScore — the sidecar is keyed by filename, so a stale score would
 * otherwise survive the URL change and reattach via sidecar consumers.
 *
 * Returns null without writing when the file is unreadable, or — unless
 * opts.stampOnNoop — when the url isn't changing canonically.
 *
 * opts.stampOnNoop: when the invariant doesn't apply (first-set onto an
 * empty/broken url, or a same-canonical variant like a protocol/tracking
 * rewrite), still write url + metadata atomically WITHOUT clearing anything.
 * URL-discovery callers need this: their legacy inline writes stamped
 * unconditionally, and dropping the stamp broke no_url/fabricatedEntry
 * recovery entirely (empty existing url → urlCanonicallyChanged false → the
 * discovered url was never persisted; /code-review 2026-07-11 P0). A garbage
 * NEW url is still refused even with stampOnNoop.
 *
 * @param {string} filePath - Absolute path to the review JSON file
 * @param {string} newUrl - The replacement URL
 * @param {object} [metadata] - Extra fields to stamp (urlDiscoveryMethod etc.)
 * @param {object} [opts]
 * @param {Set<string>} [opts.preserveFields]
 * @param {boolean} [opts.stampOnNoop=false]
 * @returns {object|null} The written record, or null if nothing was written
 */
// Flags that already say the stored url is the wrong article: a score on such
// a file is not trusted, so a move away from it may clear the score.
const OLD_URL_WRONG_FLAGS = [
  'wrongProduction', 'wrongShow', 'duplicateOf', 'wrongAttribution', 'wrongArticle',
  'wrongFullText', 'showNotMentioned', 'isRoundupArticle', 'isNonReview',
  'fabricatedEntry', 'urlPlaceholderSuspect',
];
const OLD_URL_WRONG_REASONS = new Set(['wrong_content', 'url_content_mismatch', 'scraper_garbage', 'wrong_show', 'wrong_production']);

/**
 * True when moving `existing` to a new url would clear a real score
 * (originalScore / aggregatorStars) that nothing says is wrong.
 * @param {object} existing  record on disk
 * @param {{preserveFields?: Set<string>, oldUrlProvenWrong?: boolean}} [opts]
 * @returns {boolean}
 */
// A released body that was put back (quarantine-body.js restoreReleasedBody
// stamps releasedBodyRestoredAt; quarantineBody clears it on a new verdict)
// leaves its audit copy in wrongFullText. That copy is not evidence the url is
// wrong (BRO-5261 S11).
function restoredBodyCopy(existing, k) {
  return k === 'wrongFullText' && !!existing.releasedBodyRestoredAt;
}

function wouldDiscardScore(existing, opts = {}) {
  const { hasPreservableAggregatorScore } = require('./aggregator-domains');
  if (!existing || !hasPreservableAggregatorScore(existing)) return false;
  if (opts.oldUrlProvenWrong === true) return false;
  if (OLD_URL_WRONG_FLAGS.some((k) => existing[k] && !restoredBodyCopy(existing, k))) return false;
  if (OLD_URL_WRONG_REASONS.has(existing.incompleteReason)) return false;
  const keep = opts.preserveFields;
  const kept = (k) => existing[k] == null || (keep && typeof keep.has === 'function' && keep.has(k));
  return !(kept('originalScore') && kept('aggregatorStars'));
}

/**
 * Why moving `existing` (the record at filePath) to newUrl must be refused, or
 * null when it may move. Shared by updateFileUrlWithInvariant (which logs and
 * returns null on a refusal) and the gap-acceptance gate (BRO-7171), which
 * must decide BEFORE anything is written: a refusal found after the old text
 * was cleared is a lost review. Reads sibling files in filePath's dir (the
 * other-critic ownership check); writes nothing.
 * @param {string} filePath
 * @param {object} existing  record on disk
 * @param {string} newUrl
 * @param {{preserveFields?: Set<string>, oldUrlProvenWrong?: boolean}} [opts]
 * @returns {{reason: string, details: object}|null}
 */
function urlChangeRefusal(filePath, existing, newUrl, opts = {}) {
  const path = require('path');
  const canonicalMove = urlCanonicallyChanged(existing.url, newUrl);
  // Cross-outlet refusal: never move a file's URL onto a domain the registry
  // maps to a different outlet (that this outlet doesn't own). Mirrors the
  // mergeReviews guard — direct writers (discover-real-urls,
  // merge-showscore-urls) reach here without going through mergeReviews.
  // Applies to ANY write that changes the url string (canonical move,
  // first-set, broken-url repair, stampOnNoop variant swap): these callers
  // repair a KNOWN outlet slot's URL, so another outlet's URL is never right.
  // Lazy require: review-normalization lazily requires this module inside
  // mergeReviews, so a top-level require here would be circular.
  if (existing.outletId && typeof newUrl === 'string' && newUrl !== existing.url) {
    const { isCrossOutletUrl } = require('./review-normalization');
    if (isCrossOutletUrl(existing.outletId, newUrl)) {
      return { reason: 'skippedCrossOutletMerge', details: { existingUrl: existing.url, incomingUrl: newUrl, outletId: existing.outletId, criticName: existing.criticName } };
    }
  }
  // BRO-4430: these callers repair ONE critic's slot, so two more urls are
  // never right for it: an aggregator/round-up page (never an outlet's own
  // review; the rebuild drops it), and a url a sibling file already holds for
  // a DIFFERENT named critic (NYSR: show-not-mentioned recovery moved David
  // Finkle's file onto Frank Scheck's review, and his own review was lost).
  if (typeof newUrl === 'string' && newUrl !== existing.url) {
    const { isAggregatorPageUrl, urlOwnedByOtherCritic } = require('./review-slot-guards');
    const owner = urlOwnedByOtherCritic({
      showDir: path.dirname(filePath),
      url: newUrl,
      selfFilename: path.basename(filePath),
      selfCriticName: existing.criticName,
    });
    const refusal = isAggregatorPageUrl(newUrl) ? 'skippedAggregatorPageUrl'
      : owner ? 'skippedUrlOwnedByOtherCritic' : null;
    if (refusal) {
      return { reason: refusal, details: { existingUrl: existing.url, incomingUrl: newUrl, outletId: existing.outletId, criticName: existing.criticName, owner } };
    }
  }
  // Another production's article (BRO-10262): safeWriteReview refuses such a swap, but this chokepoint writes the file
  // itself, so url rediscovery moved Summer Stock 2023 (Goodspeed) from its own BroadwayWorld review to a 2026 "Newsies
  // at Summer Stock Austin" one, and the good review left the site.
  if (canonicalMove && existing.url && require('./review-write-guard').isRegressedUrlSwap(filePath, existing, newUrl)) {
    return { reason: 'skippedUrlDowngrade', details: { existingUrl: existing.url, incomingUrl: newUrl, outletId: existing.outletId, criticName: existing.criticName } };
  }
  // Score-loss refusal (BRO-4131, maybeUpgradeUrl's BRO-4128 twin): a move
  // clears originalScore/aggregatorStars as old-URL-derived, so an unflagged
  // scored stub (a paywalled review sits there for good) would lose its real
  // score to a candidate nobody proved is the same review. Allowed when the
  // caller keeps the score (preserveFields: same review at a new address) or
  // the old url is known wrong (flags on disk, or opts.oldUrlProvenWrong).
  if (canonicalMove && wouldDiscardScore(existing, opts)) {
    return { reason: 'skippedScoreLossUrlSwap', details: { existingUrl: existing.url, incomingUrl: newUrl, originalScore: existing.originalScore, aggregatorStars: existing.aggregatorStars } };
  }
  return null;
}

/** urlChangeRefusal against the file as it is on disk now; null when the move is allowed or there is no readable file yet. */
function storedMoveRefusal(filePath, newUrl, opts = {}) {
  let existing;
  try { existing = JSON.parse(require('fs').readFileSync(filePath, 'utf8')); } catch { return null; }
  return urlChangeRefusal(filePath, existing, newUrl, opts);
}

// Unique per writer: a fixed `${filePath}.tmp` collided between concurrent
// writers of the same review (BRO-7171 review), and a dot-prefixed name keeps a
// crash leftover out of review-file globs.
function _tmpPathFor(filePath) {
  const path = require('path');
  return path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 10)}`);
}

function updateFileUrlWithInvariant(filePath, newUrl, metadata = {}, opts = {}) {
  const fs = require('fs');
  const path = require('path');
  let existing;
  try {
    existing = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
  const canonicalMove = urlCanonicallyChanged(existing.url, newUrl);
  const refused = urlChangeRefusal(filePath, existing, newUrl, opts);
  if (refused) {
    const { logExclusion } = require('./exclusion-logger');
    logExclusion({
      script: 'url-change-invariant',
      showId: existing.showId || 'unknown',
      file: path.basename(filePath),
      reason: refused.reason,
      details: refused.details,
    });
    return null;
  }
  if (!canonicalMove && !opts.stampOnNoop) return null;
  if (!canonicalMove && opts.stampOnNoop) {
    // Never adopt a garbage replacement url, even as a plain stamp.
    if (typeof newUrl !== 'string' || !/^https?:\/\//i.test(newUrl) || newUrl.includes('undefined')) {
      return null;
    }
    const stamped = { ...existing, ...metadata };
    if (existing.url && existing.url !== newUrl) stamped.previousUrl = existing.url;
    stamped.url = newUrl;
    const tmp = _tmpPathFor(filePath);
    fs.writeFileSync(tmp, JSON.stringify(stamped, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
    return stamped;
  }
  const updated = { ...existing, ...metadata, previousUrl: existing.url, url: newUrl };
  const inv = applyUrlChangeInvariant(existing, updated, {
    fileLabel: path.basename(filePath),
    preserveFields: opts.preserveFields || null,
  });
  const tmpPath = _tmpPathFor(filePath);
  fs.writeFileSync(tmpPath, JSON.stringify(updated, null, 2) + '\n');
  fs.renameSync(tmpPath, filePath);
  if (inv.cleared.includes('llmScore')) {
    _removeLlmScoreSidecar(filePath);
  }
  return updated;
}

// Fields a just-completed fetch of the NEW url wrote into the file — callers
// that persist a url flip AFTER updateReviewJson-style writes (fetch-first
// flows) pass these as preserveFields so the invariant doesn't clear fresh
// new-era content that happens to already be on disk under the old url.
// publishDate is deliberately NOT here: updateReviewJson only fills it when
// absent, so a pre-existing date is the OLD article's and must clear with
// the URL (the invariant's coupled date-guard logic then applies).
const NEW_ERA_FETCH_FIELDS = [
  'fullText', 'textFetchedAt', 'textWordCount', 'textStatus', 'textQuality',
  'sourceMethod', 'isFullReview', 'contentTier', 'contentTierReason',
  'contentVerification',
];

// Best-effort sidecar invalidation: data/llm-scores/{showId}/{basename} holds
// a copy of the llmScore keyed by filename. When a URL change clears the
// inline llmScore, the sidecar's score belongs to the OLD article and must go
// too — audit-llm-scores and opening-night readiness read it directly.
function _removeLlmScoreSidecar(reviewFilePath) {
  const fs = require('fs');
  const path = require('path');
  try {
    const repoRoot = path.resolve(__dirname, '..', '..');
    // Scope strictly to the canonical store: a review file at an EXTERNAL
    // path (test tmp dir, tool scratch) whose parent-dir basename collides
    // with a real showId must never unlink a real sidecar.
    const reviewTextsRoot = path.join(repoRoot, 'data', 'review-texts') + path.sep;
    if (!path.resolve(reviewFilePath).startsWith(reviewTextsRoot)) return;
    const showId = path.basename(path.dirname(reviewFilePath));
    const sidecar = path.join(repoRoot, 'data', 'llm-scores', showId, path.basename(reviewFilePath));
    if (fs.existsSync(sidecar)) {
      fs.unlinkSync(sidecar);
      console.warn(`[url-changed] removed stale llm-scores sidecar ${showId}/${path.basename(reviewFilePath)}`);
    }
  } catch { /* best-effort */ }
}

module.exports = {
  applyUrlChangeInvariant,
  urlCanonicallyChanged,
  isDifferentArticleRecovery,
  isUrlFlipFlop,
  updateFileUrlWithInvariant,
  urlChangeRefusal,
  storedMoveRefusal,
  wouldDiscardScore,
  removeLlmScoreSidecar: _removeLlmScoreSidecar,
  NEW_ERA_FETCH_FIELDS,
  URL_DERIVED_FIELDS,
  DATE_BASED_WP_PREFIXES,
  MANUAL_WP_PREFIXES,
  IDENTITY_ATTRIBUTION_REASON,
};
