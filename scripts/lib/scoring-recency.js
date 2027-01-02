'use strict';
/**
 * Newer-scoring-wins reconciliation for review-text files (BRO-4770).
 *
 * Incident: slam-frank-off-broadway-2026/one-minute-critic--matthew-wexler.json
 * had an anchored rescore committed at 00:16 UTC (scoreSource=anchored-v6,
 * llmScore.band, new llmMetadata.scoredAt). A 67-minute gather-reviews run that
 * checked out BEFORE that commit then pushed at 00:30 with a whole-file copy of
 * its stale snapshot, reverting llmScore/llmMetadata/scoreSource to the old
 * unanchored llm-v6 result. Two whole-file choosers in
 * .github/actions/push-review-texts/action.yml caused it: the autostash-pop
 * conflict path (`checkout --theirs` = the stale stash) and the rebase
 * conflict resolver (keeps the side with the longer fullText, scores and all).
 * restore-protected-fields.js only restored scoring fields when LOCAL HAD NONE,
 * so a present-but-stale score sailed through.
 *
 * Rule: scoring fields travel as one group, stamped by llmMetadata.scoredAt /
 * rescoreCompletedAt. Whichever side carries the newer stamp supplies the whole
 * group, regardless of which side won the file for other reasons (fullText).
 */

// The group a rescore rewrites together. originalScore* is NOT here: a later
// star extraction legitimately changes it (gather owns that), and humanReviewScore
// is protected elsewhere.
const SCORING_GROUP = [
  'llmScore',
  'llmMetadata',
  'ensembleData',
  'assignedScore',
  'scoreSource',
  'llmPullQuote',
  'needsRescore',
  'rescoreReason',
  'rescoreCompletedAt',
];

function ms(v) {
  const t = Date.parse(v || '');
  return Number.isFinite(t) ? t : 0;
}

/** Latest scoring stamp on a review record (0 = never LLM-scored). */
function scoringStamp(d) {
  if (!d || typeof d !== 'object') return 0;
  return Math.max(ms(d.llmMetadata && d.llmMetadata.scoredAt), ms(d.rescoreCompletedAt));
}

/**
 * If `other` carries a strictly newer scoring stamp than `winner`, copy the
 * whole scoring group from `other` onto `winner` (deleting fields `other`
 * lacks). Mutates `winner`. A winner with no LLM stamp and a non-LLM
 * scoreSource (a fresh star extraction) is left alone: that is a legitimate
 * newer non-LLM score, not a stale LLM revert.
 * @returns {{ changed: boolean, from: number, to: number }}
 */
function carryNewerScoring(winner, other) {
  const a = scoringStamp(winner);
  const b = scoringStamp(other);
  if (!(b > a)) return { changed: false, from: a, to: b };
  // A requeue raised AFTER the other side's last score is deliberate, not a stale
  // revert: flaggers delete rescoreCompletedAt so the drain sees the file, which
  // drops the winner's stamp below HEAD's and would carry HEAD's group back over
  // the flag at push time (BRO-4804). A stale snapshot's flag predates HEAD's
  // rescore stamp, so it still loses; flags without rescoreFlaggedAt keep the old rule.
  if (winner.needsRescore === true && ms(winner.rescoreFlaggedAt) > b) {
    return { changed: false, from: a, to: b };
  }
  // Deliberate clears (strip-stale-single-model-scores, stale-text parks,
  // _urlChangedClear, flag-combined-reviews) null llmScore/llmMetadata and leave
  // no stamp: never resurrect those.
  if (winner.llmScore === null || winner.llmMetadata === null) return { changed: false, from: a, to: b };
  // A score belongs to the article it read. A winner holding a different
  // article at the same path (a flagged record retired and the real review
  // written in its place, BRO-4956) must never inherit the old article's score:
  // the 2026 LBO Blood of my Blood review took the 2025 Juniper Blood 76 here.
  if (winner.url && other.url && require('./url-change-invariant').urlCanonicallyChanged(other.url, winner.url)) {
    return { changed: false, from: a, to: b };
  }
  // A fresh non-LLM score (star extraction) is legitimate, not a stale revert.
  if (a === 0 && winner.scoreSource && !/^(llm|anchored)/.test(String(winner.scoreSource))
      && winner.assignedScore != null) {
    return { changed: false, from: a, to: b };
  }
  // The star the winner carries must be the star the newer score was computed
  // against, or the record turns internally inconsistent.
  if (winner.originalScore !== other.originalScore
      || winner.originalScoreNormalized !== other.originalScoreNormalized) {
    return { changed: false, from: a, to: b };
  }
  const bodyChanged = (winner.fullText || '') !== (other.fullText || '');
  let changed = false;
  for (const f of SCORING_GROUP) {
    if (other[f] !== undefined) {
      if (JSON.stringify(winner[f]) !== JSON.stringify(other[f])) { winner[f] = other[f]; changed = true; }
    } else if (winner[f] !== undefined) {
      delete winner[f];
      changed = true;
    }
  }
  // Scores travel with their body: if the winner holds a different body than the
  // one the newer score read, keep the newer (band-anchored) score but queue a
  // re-check so it is re-verified against the new text.
  if (changed && bodyChanged) {
    require('./rescore-flagging').markRescoreNeeded(winner, 'text-changed-after-rescore', undefined, { requeue: true });
    delete winner.rescoreCompletedAt;
  }
  return { changed, from: a, to: b, bodyChanged };
}

// BRO-10533: a score, its stamp and its requeue flag describe ONE scoring event.
// Merging them field by field left my-fair-lady-2018 and burn-this-2019 (Washington
// Post) with the new llmMetadata.scoredAt beside the old cleared llmScore; with equal
// stamps carryNewerScoring above then saw nothing to repair and the score was lost.
// llmPullQuote is not part of the unit: a separate job writes it later.
const SCORE_VALUE_FIELDS = ['llmScore', 'llmMetadata', 'ensembleData', 'assignedScore', 'scoreSource'];
const SCORE_UNIT = [
  ...SCORING_GROUP.filter((k) => k !== 'llmPullQuote'),
  'rescoreFlaggedAt', 'staleTextVerdictScoreParked', 'staleTextVerdictScoreParkedAt',
];

const _eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const _scoreChanged = (d, base) => SCORE_VALUE_FIELDS.some((k) => !_eq(d[k], base[k]));
const _flagMs = (d) => (d.needsRescore === true ? ms(d.rescoreFlaggedAt) : 0);
const _sameStar = (a, b) => _eq(a.originalScore ?? null, b.originalScore ?? null)
  && _eq(a.originalScoreNormalized ?? null, b.originalScoreNormalized ?? null);

/** When this record's score state last changed: a score, a requeue or a parked score. */
function scoreEventStamp(d) {
  return Math.max(scoringStamp(d), _flagMs(d), ms(d.staleTextVerdictScoreParkedAt));
}

/**
 * After a field-wise three-way merge, replace the score unit on `out` with ONE
 * side's whole unit when both sides changed a score value. The later scoring
 * event wins; without a clear answer (equal times, a star or an untimed clear of
 * its own on a side) the file winner does. A side that only raised a flag did not
 * change a score value, so its flag keeps merging per field.
 * @param {object} out the merged record (mutated)
 * @param {{base: object, winner: object, loser: object}} sides
 * @returns {'winner'|'loser'|null} side the unit came from, null = not applied
 */
function settleScoreUnit(out, { base, winner, loser }) {
  if (!_scoreChanged(winner, base) || !_scoreChanged(loser, base)) return null;
  if (SCORE_UNIT.every((k) => _eq(winner[k], loser[k]))) return null;
  const sameStar = _sameStar(winner, loser);
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  const urlsDiffer = !!(winner.url && loser.url && urlCanonicallyChanged(loser.url, winner.url));
  // A score state with no time of its own (an untimed clear, a star extraction)
  // cannot be ordered against the other side.
  const untimed = (d) => scoreEventStamp(d) <= scoreEventStamp(base);
  let side = 'winner';
  if (urlsDiffer) {
    // A score belongs to the article it read: follow the url the merge kept.
    if (out.url === loser.url) side = 'loser';
  } else if (sameStar && !untimed(winner) && !untimed(loser)
      && scoreEventStamp(loser) > scoreEventStamp(winner)) {
    side = 'loser';
  }
  const from = side === 'winner' ? winner : loser;
  const other = side === 'winner' ? loser : winner;
  for (const k of SCORE_UNIT) {
    if (from[k] !== undefined) out[k] = from[k];
    else delete out[k];
  }
  // A requeue on the other side survives when it postdates this score, or when the
  // stars differ (the score was made without the star that raised the flag).
  if (!urlsDiffer && other.needsRescore === true && out.needsRescore !== true
      && (!sameStar || _flagMs(other) > scoringStamp(from))) {
    for (const k of ['needsRescore', 'rescoreReason', 'rescoreFlaggedAt']) {
      if (other[k] !== undefined) out[k] = other[k];
    }
    delete out.rescoreCompletedAt;
  }
  // Scores travel with their body, as in carryNewerScoring.
  if (out.llmScore != null && (out.fullText || '') !== (from.fullText || '') && out.needsRescore !== true) {
    require('./rescore-flagging').markRescoreNeeded(out, 'text-changed-after-rescore', undefined, { requeue: true });
    delete out.rescoreCompletedAt;
  }
  return side;
}

module.exports = { SCORING_GROUP, SCORE_UNIT, scoringStamp, carryNewerScoring, settleScoreUnit };
