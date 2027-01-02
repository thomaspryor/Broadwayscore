/**
 * scoring-queue-counts.js — canonical depth of each LLM scoring-cascade phase.
 *
 * WHY THIS EXISTS (2026-08-02, task #652 / Notion 3ad637c5-416f-81d0):
 * llm-ensemble-score.yml gates phases 2-4 behind a STRICT cascade: rescore only
 * runs when UNSCORED == 0, stale only when RESCORE == 0, emergency retry only
 * when STALE == 0. Each of those four counters was a separate hand-rolled
 * `node -e` block inlined in the workflow, and each was LOOSER than the
 * selection filter scripts/llm-scoring/index.ts actually applies. Measured on
 * the live corpus 2026-08-02, the UNSCORED counter read 147 while the scorer
 * could only ever act on 1 of those files:
 *
 *   97  excluded by the canonical isScoreable() gate the counter didn't call
 *   33  already carrying a terminal rescoreBlockedReason stamp (body_too_short)
 *   16  no scoreable text at all — never attempted, so never stamped either
 *    1  genuinely scoreable
 *
 * The 16 are the nastiest class: the scorer skips them before the LLM call, so
 * nothing is ever written to disk, so no stamp can ever retire them. They pin
 * the counter above zero permanently. Consequence: Phase 4 has never executed
 * — 38 reviews sat flagged singleModelEmergency with
 * singleModelEmergencyRetryCount === 0 across every run since the phase shipped.
 *
 * The fix is not a looser gate, it is ONE predicate per phase shared by the
 * counter and the scorer (memory/feedback_includability_predicates_must_be_canonical.md).
 * "Known-unrecoverable" work is excluded from the count by construction, so
 * UNSCORED reaches 0 and the cascade advances — while staying automatically
 * self-healing: isBlockedFromRescore() unblocks the moment fullText grows or an
 * excerpt appears, and selectScorableText() starts returning text the moment a
 * producer recovers the body.
 */

const { isReviewTextFile } = require('./review-text-sidecars');
const fs = require('fs');
const path = require('path');

const { isScoreable } = require('./is-scoreable');
const { isBlockedFromRescore, isBlockedByStickyRejection } = require('./rescore-lifecycle');
const { selectScorableText } = require('./scorable-text');
const { hasExcerpt } = require('./excerpt-fields');
const { isInventedTextScore } = require('./legacy-web-search');
const { isInFallbackCooldown } = require('./manual-clear-fallback-cooldown');

/**
 * Why a file that looks unscored is not actionable work. Returned instead of a
 * bare boolean so the workflow can PRINT the residue rather than silently drop
 * it — a gate that hides what it excluded is how this bug survived.
 */
const UNSCORED_SKIP = {
  ALREADY_SCORED: 'already_scored',
  NOT_SCOREABLE: 'not_scoreable',
  TERMINAL_TEXT_GATE: 'terminal_text_gate_block',
  NO_SCORABLE_TEXT: 'no_scorable_text',
  STAR_RATING_AUTHORITATIVE: 'star_rating_authoritative',
  FALLBACK_COOLDOWN: 'manual_clear_fallback_cooldown',
  STICKY_REJECTION: 'sticky_not_a_review_rejection',
};

/**
 * The filters index.ts applies to EVERY mode after its per-phase branch —
 * the manual-clear Haiku-fallback cooldown, isScoreable(), and "is there any
 * text the LLM could actually be handed". A phase predicate that skips these
 * over-counts exactly the way the old inline counters did.
 *
 * `starRatingApplies` mirrors index.ts: the manual_extracted_star_rating skip
 * is suppressed for --needs-rescore and --outdated runs.
 *
 * @returns {string|null} a UNSCORED_SKIP reason, or null when selectable
 */
function commonSelectionSkipReason(data, ctx, options) {
  const c = ctx || {};
  const opts = options || {};
  // index.ts skips these BEFORE the phase filter's survivors reach scoring —
  // a file in fallback cooldown is queued-but-not-selectable, which pins any
  // counter that ignores it (Codex adversarial review, task #652 ship-check).
  if (isInFallbackCooldown(data)) return UNSCORED_SKIP.FALLBACK_COOLDOWN;
  if (
    opts.starRatingApplies !== false &&
    data.assignedScore != null &&
    data.scoreSource === 'manual_extracted_star_rating'
  ) {
    return UNSCORED_SKIP.STAR_RATING_AUTHORITATIVE;
  }
  // BRO-9286: a named copy hidden behind an Unknown same-URL copy is scored as if canonical (index.ts uses the same
  // test), so the direction heal can flip the pair. Here too, or the default queue drops it before index.ts sees it.
  const bylineUpgrade = !!data.duplicateOf && require('./duplicate-direction-heal').isBylineUpgradeCandidateFile(c.filePath, data);
  if (!isScoreable(bylineUpgrade ? { ...data, duplicateOf: null } : data, c.show, c.filePath)) return UNSCORED_SKIP.NOT_SCOREABLE;
  if (!selectScorableText(data, { showTitle: c.showTitle, minTextLength: opts.minTextLength })) {
    return UNSCORED_SKIP.NO_SCORABLE_TEXT;
  }
  return null;
}

/**
 * @param {Object} data - review-text record
 * @param {Object} [ctx]
 * @param {Object} [ctx.show] - the shows.json record (loadShowsById). isScoreable's
 *   guards read category/status/type/dates, so a { title } stub misjudges tour
 *   productions' reviews (BRO-4563)
 * @param {string} [ctx.showTitle] - show title, for content-quality's show-mention check
 * @param {string} [ctx.filePath]
 * @returns {string|null} a UNSCORED_SKIP reason, or null when this IS actionable work
 */
function unscoredSkipReason(data, ctx) {
  // Deliberately `llmScore` only, matching index.ts's unscoredOnly filter
  // exactly. The old inline counter also excluded assignedScore and
  // humanReviewScore, which UNDER-counted: a file carrying a non-star
  // assignedScore but no llmScore is still selected and scored by the
  // pipeline (Codex adversarial review, task #652 ship-check). The
  // authoritative-star case is handled in commonSelectionSkipReason.
  if (data.llmScore && !require('./review-guards').isUrlCorrectedAwaitingFreshScore(data)) return UNSCORED_SKIP.ALREADY_SCORED; // BRO-7331
  // A deterministic text-gate rejection (body_too_short / nav_chrome_majority)
  // reproduces identically until the text itself changes. Counting it forever
  // is exactly what pinned this cascade. See rescore-lifecycle.js.
  if (isBlockedFromRescore(data)) return UNSCORED_SKIP.TERMINAL_TEXT_GATE;
  // An ensemble not_a_review rejection of this exact text (BRO-5047): a rebuild
  // re-derives contentTier and makes it look scoreable again, but re-asking the
  // models only re-pays for the same answer. See rescore-lifecycle.js.
  if (isBlockedByStickyRejection(data)) return UNSCORED_SKIP.STICKY_REJECTION;
  return commonSelectionSkipReason(data, ctx, {});
}

/** True when this unscored review is work the scorer can actually pick up. */
function isActionableUnscored(data, ctx) {
  return unscoredSkipReason(data, ctx) === null;
}

/**
 * Phase 2 (--needs-rescore). Mirrors index.ts's needsRescore filter.
 *
 * NOTE the deliberate difference from the old inline counter, which had
 * `if (!r.needsRescore || r.rescoreCompletedAt) return false;`. markRescoreComplete()
 * DELETES needsRescore when it stamps rescoreCompletedAt, so a file carrying
 * BOTH was re-flagged after an earlier completion — legitimately queued work
 * that the old counter hid (11 such files on 2026-07-30). The scorer picks
 * them up; the counter must agree, or the gate under-reports the queue.
 */
function isActionableRescore(data, ctx) {
  if (data.needsRescore !== true) return false;
  // push-review-texts restores every protected field on a _locked file, so a rescore is reverted at push
  // and the file would be re-sent (and re-paid for) on every run, whichever flagger queued it (BRO-4804).
  if (data._locked === true) return false;
  if (isBlockedFromRescore(data)) return false;
  // starRatingApplies:false — index.ts suppresses the star skip on rescore runs.
  return commonSelectionSkipReason(data, ctx, { starRatingApplies: false }) === null;
}

/** Phase 3 (--stale-scores). Mirrors index.ts's staleScores filter. */
function isActionableStale(data, ctx) {
  // A score read from the old search step's made-up text (BRO-10533): whatever this phase's "already done" stamps below
  // say, it was done on that text. Without this only the flagging step of a scheduled run could queue one.
  if (isInventedTextScore(data)) {
    if (data.needsRescore || data._locked === true || isBlockedFromRescore(data)) return false;
    return commonSelectionSkipReason(data, ctx, {}) === null;
  }
  if (!data.fullText || data.fullText.length < 1000) return false;
  if (!data.llmScore || !data.llmScore.score) return false;
  if (data.needsRescore || data.ensembleData || data.rescoreCompletedAt) return false;
  const textSource = data.llmMetadata && data.llmMetadata.textSource;
  if (textSource && textSource.type === 'fullText') return false;
  if (!hasExcerpt(data)) return false;
  return commonSelectionSkipReason(data, ctx, {}) === null;
}

/** Phase 4 (--retry-emergency). Mirrors index.ts's retryEmergency filter. */
function isActionableEmergencyRetry(data, ctx) {
  const ed = data.ensembleData;
  if (!ed || !ed.singleModelEmergency) return false;
  if ((ed.singleModelEmergencyRetryCount || 0) >= 1) return false;
  return commonSelectionSkipReason(data, ctx, {}) === null;
}

/**
 * Walk a review-texts tree and count every cascade phase in ONE pass.
 *
 * @param {string} baseDir - path to data/review-texts
 * @param {Object} [options]
 * @param {Map<string,string>} [options.showTitles] - showId -> title
 * @param {Map<string,Object>} [options.showsById] - showId -> shows.json record (loadShowsById)
 * @returns {{unscored:number, rescore:number, stale:number, emergency:number,
 *            scanned:number, malformed:number, unreadableDirs:number,
 *            unscoredResidue:Object<string,number>, unrecoverableSamples:string[]}}
 * @throws if baseDir cannot be read — the gate must fail closed, never report
 *         an empty queue because the checkout is missing.
 */
function countScoringQueues(baseDir, options) {
  const opts = options || {};
  const showTitles = opts.showTitles || new Map();
  // Full shows.json records by id. The scorer passes the whole record to
  // isScoreable() (category/status/type matter to review-guards); a { title }
  // stub here would count every tour production's review as not scoreable,
  // and the count must agree with the selection (BRO-4563).
  const showsById = opts.showsById || new Map();
  const counts = {
    unscored: 0,
    rescore: 0,
    stale: 0,
    emergency: 0,
    scanned: 0,
    malformed: 0,
    unreadableDirs: 0,
    unscoredResidue: {},
    unrecoverableSamples: [],
  };

  // FAIL CLOSED. The four `node -e` blocks this replaces let readdirSync throw,
  // which failed the workflow step under `bash -e`. Swallowing the error here
  // would turn a missing/failed review-texts checkout into "four zeroes, exit
  // 0, skip=true" — the scorer would silently stop running entirely and the
  // run would still be green (Codex adversarial review, task #652 ship-check).
  // BRO-5047: a plain catch-up dispatch only acts on urgent (opening-window)
  // shows, so its gate counts only those show directories.
  const onlyShowIds = opts.onlyShowIds instanceof Set ? opts.onlyShowIds : null;
  const dirs = fs.readdirSync(baseDir).filter(d => {
    if (onlyShowIds && !onlyShowIds.has(d)) return false;
    try {
      return fs.statSync(path.join(baseDir, d)).isDirectory();
    } catch {
      counts.unreadableDirs++;
      return false;
    }
  });

  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(path.join(baseDir, dir))
        .filter(f => isReviewTextFile(f));
    } catch {
      counts.unreadableDirs++;
      continue;
    }

    for (const file of files) {
      const filePath = path.join(baseDir, dir, file);
      let data;
      try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch {
        // Counted, not hidden: a spike in malformed files means the scan is
        // under-reporting real work and the operator needs to see it.
        counts.malformed++;
        continue;
      }
      counts.scanned++;

      const record = data.showId ? showsById.get(data.showId) : undefined;
      const title = data.showId ? (showTitles.get(data.showId) || (record && record.title)) : undefined;
      const ctx = { show: record || (title ? { title } : undefined), showTitle: title, filePath };

      const skip = unscoredSkipReason(data, ctx);
      if (skip === null) {
        counts.unscored++;
      } else if (skip !== UNSCORED_SKIP.ALREADY_SCORED) {
        counts.unscoredResidue[skip] = (counts.unscoredResidue[skip] || 0) + 1;
        // The two classes that can never self-report a failure on disk are the
        // ones worth naming in the run log.
        if (
          (skip === UNSCORED_SKIP.NO_SCORABLE_TEXT || skip === UNSCORED_SKIP.TERMINAL_TEXT_GATE) &&
          counts.unrecoverableSamples.length < 20
        ) {
          counts.unrecoverableSamples.push(`${dir}/${file} (${skip})`);
        }
      }

      if (isActionableRescore(data, ctx)) counts.rescore++;
      if (isActionableStale(data, ctx)) counts.stale++;
      if (isActionableEmergencyRetry(data, ctx)) counts.emergency++;
    }
  }

  return counts;
}

/**
 * shows.json records by id, for the ctx.show these predicates take. One loader
 * for every caller (the scorer has its own typed copy in llm-scoring/index.ts),
 * so none hand-picks a field subset again. Missing or unreadable file -> empty map.
 *
 * @param {string} [showsPath] - defaults to data/shows.json under the cwd
 * @returns {Map<string,Object>}
 */
function loadShowsById(showsPath = path.join('data', 'shows.json')) {
  const map = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
    for (const s of (Array.isArray(raw) ? raw : raw.shows || [])) if (s && s.id) map.set(s.id, s);
  } catch { /* empty map: callers fall back to no show context */ }
  return map;
}

/**
 * ctx.show from a map value that is either the shows.json record (preferred)
 * or a bare title string (older callers and fixtures). A title alone hides
 * category/status/type from the guards (BRO-4563).
 *
 * @param {Object|string|undefined} v
 * @returns {Object|undefined}
 */
function showContext(v) {
  if (v == null || v === '') return undefined;
  return typeof v === 'string' ? { title: v } : v;
}

module.exports = {
  UNSCORED_SKIP,
  unscoredSkipReason,
  isActionableUnscored,
  isActionableRescore,
  isActionableStale,
  isActionableEmergencyRetry,
  countScoringQueues,
  loadShowsById,
  showContext,
};
