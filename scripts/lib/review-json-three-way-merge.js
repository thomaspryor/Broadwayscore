#!/usr/bin/env node
'use strict';
/**
 * Field-wise three-way merge for review-text JSON files (BRO-5211).
 *
 * Incident (broadway-review-texts b04b66762, 2026-10-12): a collector commit
 * (eaaae9beb) gave amelie/vulture--jesse-green.json its text plus publishDate,
 * fetchMethod, archivePath, textQuality, contentTier "complete" and
 * needsRefetch=false. A Rebuild Reviews (Fast) job that checked out before
 * that push had written its own stale classification of the old, text-less
 * file (contentTier "stub", incompleteReason "url_dead", wordCount 0). In
 * .github/actions/push-review-texts the pre-stage `git pull --rebase
 * --autostash` conflicted on the stash pop and the resolver took the stash's
 * WHOLE file (`git checkout --theirs -- .`). The protected-field restore only
 * re-adds fields the local copy is missing, so fullText came back but
 * publishDate, fetchMethod, archivePath, textQuality and needsRefetch=false
 * were lost and the stub classification stuck.
 *
 * Rule: merge per top-level field against the common base.
 *   - A field only one side changed takes that side's value (or absence).
 *   - The text-state fields (TEXT_STATE_GROUP) describe ONE fetch of the
 *     article; when both sides changed that group, the whole group comes from
 *     the side with the newer text fetch (textFetchedAt, when both sides have a
 *     text and a stamp), else the longer fullText, so a stale "stub, url_dead" never
 *     sits next to a fresh full text.
 *   - Any other field both sides changed differently goes to the same winner.
 *   - contentVerification leaves that group when both sides hold the same
 *     fullText (BRO-10527): it is then a verdict on one body, merged by itself.
 *     A side that did not touch it never overrides one that did; when both
 *     did and both re-ran the check, the later verifiedAt wins.
 *   - A score, its stamp and its requeue flag are ONE unit (BRO-10533): when both
 *     sides changed the score, the later scoring event supplies all of it
 *     (settleScoreUnit in scoring-recency.js).
 * Scoring recency (scoring-recency.js) and the protected-field restore still
 * run after this in the action.
 *
 * CLI (inside the data repo, mid-conflict): for every unmerged *.json path
 * with stage 2 (upstream, HEAD) and stage 3 (this workflow: the stash in an
 * autostash pop, the replayed commit in a rebase), write the merge and
 * `git add` it. Paths it cannot merge (delete/modify, invalid JSON,
 * failed-fetches.json) are left unmerged for the caller's fallback.
 *   node review-json-three-way-merge.js --tie=workflow|upstream [--only=<path>] [--swap-stages]
 * Prints each merged path on stdout, one per line.
 */

const { settleScoreUnit } = require('./scoring-recency');

const TEXT_STATE_GROUP = [
  'fullText', 'contentTier', 'contentTierReason', 'tierReason',
  'incompleteReason', 'incompleteDetail', 'wordCount', 'textWordCount',
  'textStatus', 'textQuality', 'isFullReview', 'truncationSignals', 'textIssues',
  'needsRefetch', 'fetchMethod', 'fetchTier', 'fetchAttempts', 'archivePath',
  'archiveOrgUrl', 'archiveOrgTimestamp', 'sourceMethod', 'textFetchedAt',
  'contentVerification',
];

const _same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const _isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const _textLen = (d) => (typeof d.fullText === 'string' ? d.fullText.length : 0);
const _fetchedMs = (d) => {
  const t = typeof d.textFetchedAt === 'string' ? Date.parse(d.textFetchedAt) : NaN;
  return Number.isFinite(t) ? t : null;
};

const _sha = (t) => require('crypto').createHash('sha256').update(String(t == null ? '' : t)).digest('hex');

// BRO-7171: a chrome-gain rollback (gap-rollback.js) restores the prior text
// AND its older textFetchedAt, so recency alone would let the chrome text it
// undoes win back. A side stamped rolledBack wins only against a side whose
// fullText is exactly the chrome text named by its own provenance
// (newFullTextHash), and only while its own text is still the restored prior
// (priorFullTextHash), so stale provenance carried onto later text never wins.
// Against any other text (a real refetch) recency decides.
function rollbackWins(a, b) {
  const rb = (x, y) => {
    const p = x && x.textRecoveryProvenance;
    return !!(p && p.rolledBack && p.newFullTextHash && p.priorFullTextHash && typeof y.fullText === 'string'
      && _sha(x.fullText) === p.priorFullTextHash && _sha(y.fullText) === p.newFullTextHash);
  };
  if (rb(a, b)) return 'a';
  if (rb(b, a)) return 'b';
  return null;
}

const TIER_RANK = { complete: 4, truncated: 3, excerpt: 2, stub: 1, invalid: 0 };

// BRO-5656: a newer, shorter refetch is the corrected article; length alone
// would revert it to the older, longer (wrong) body. Recency decides only when
// both sides hold a text and carry distinct parseable textFetchedAt stamps, and
// the newer side's contentTier is not known to be worse than the older side's
// (a newer paywall teaser must not displace an older complete text). Returns
// 'a', 'b', or null (caller falls back to length). Shared with
// restore-protected-fields' stale-checkout guard so both steps agree.
function fresherTextWins(a, b) {
  if (!_isObj(a) || !_isObj(b) || _textLen(a) === 0 || _textLen(b) === 0) return null;
  const rolled = rollbackWins(a, b);
  if (rolled) return rolled;
  const aAt = _fetchedMs(a);
  const bAt = _fetchedMs(b);
  if (aAt === null || bAt === null || aAt === bAt) return null;
  const [newer, older, id] = aAt > bAt ? [a, b, 'a'] : [b, a, 'b'];
  const nr = TIER_RANK[newer.contentTier];
  const or = TIER_RANK[older.contentTier];
  if (nr !== undefined && or !== undefined && nr < or) return null;
  return id;
}

function _pickWinner(upstream, workflow, tie) {
  const fresher = fresherTextWins(workflow, upstream);
  if (fresher) return fresher === 'a' ? 'workflow' : 'upstream';
  const uLen = _textLen(upstream);
  const wLen = _textLen(workflow);
  return wLen > uLen ? 'workflow' : uLen > wLen ? 'upstream' : tie;
}

// BRO-10527: both sides rewrote the verdict on one body. The later check wins only
// when both really re-ran it (a verifiedAt of their own, not the base's): clears
// such as wrong-production-clear edit flags and keep the old stamp. Everything
// else is left to the file winner.
function _laterVerdict(upstream, workflow, base) {
  const at = (d) => Date.parse((_isObj(d.contentVerification) && d.contentVerification.verifiedAt) || '');
  const u = at(upstream);
  const w = at(workflow);
  const b = at(base);
  if (!Number.isFinite(u) || !Number.isFinite(w) || u === w || u === b || w === b) return null;
  return u > w ? upstream : workflow;
}

/**
 * @param {object|null} base     common ancestor (null/undefined: added on both sides)
 * @param {object} upstream      the remote version (HEAD after the pull)
 * @param {object} workflow      this workflow's version
 * @param {{tie?: 'workflow'|'upstream'}} [opts] who wins when fullText lengths tie
 * @returns {{merged: object, winner: 'workflow'|'upstream', conflicts: string[], groupFrom: string|null}}
 */
function mergeReviewJson(base, upstream, workflow, opts = {}) {
  if (!_isObj(upstream) || !_isObj(workflow)) throw new TypeError('upstream and workflow must be objects');
  const b = _isObj(base) ? base : {};
  const tie = opts.tie === 'upstream' ? 'upstream' : 'workflow';
  const winner = _pickWinner(upstream, workflow, tie);
  const pick = (k) => (winner === 'workflow' ? workflow[k] : upstream[k]);

  const keys = [...new Set([...Object.keys(upstream), ...Object.keys(workflow), ...Object.keys(b)])];
  const changed = (side, k) => !_same(side[k], b[k]);
  // One body on both sides: its verdict is not part of the "one fetch" group.
  const sameBody = (upstream.fullText || '') === (workflow.fullText || '') && upstream.url === workflow.url;
  const group = sameBody ? TEXT_STATE_GROUP.filter((k) => k !== 'contentVerification') : TEXT_STATE_GROUP;
  const groupBothChanged = group.some((k) => changed(upstream, k)) && group.some((k) => changed(workflow, k));

  const out = {};
  const conflicts = [];
  for (const k of keys) {
    let v;
    if (groupBothChanged && group.includes(k)) {
      v = pick(k);
      if (changed(upstream, k) && changed(workflow, k) && !_same(upstream[k], workflow[k])) conflicts.push(k);
    } else if (!changed(workflow, k)) {
      v = upstream[k];
    } else if (!changed(upstream, k) || _same(upstream[k], workflow[k])) {
      v = workflow[k];
    } else {
      const later = k === 'contentVerification' && sameBody ? _laterVerdict(upstream, workflow, b) : null;
      v = later ? later[k] : pick(k);
      conflicts.push(k);
    }
    if (v !== undefined) out[k] = v;
  }
  settleScoreUnit(out, winner === 'workflow'
    ? { base: b, winner: workflow, loser: upstream }
    : { base: b, winner: upstream, loser: workflow });
  return { merged: JSON.parse(JSON.stringify(out)), winner, conflicts, groupFrom: groupBothChanged ? winner : null };
}

/**
 * Whole-file pick for the action's fallback (three-way merge crashed or the
 * path is not three-way mergeable): same winner rule as the field merge
 * (rollback, then recency, then fullText length; ties -> upstream). An
 * unparsable side counts as an empty record. BRO-7171: a length-only pick
 * undid every chrome-gain rollback, because the chrome text is always longer.
 * @returns {'workflow'|'upstream'}
 */
function wholeFileWinner(upstreamText, workflowText) {
  const parse = (t) => { try { const j = JSON.parse(t); return _isObj(j) ? j : {}; } catch { return {}; } };
  return _pickWinner(parse(upstreamText), parse(workflowText), 'upstream');
}

function _cli() {
  const { execFileSync } = require('child_process');
  const fs = require('fs');
  const wf = process.argv.indexOf('--whole-file-winner');
  if (wf !== -1) {
    // Mid-rebase: HEAD = upstream (+ replayed), REBASE_HEAD = this workflow's commit.
    const p = process.argv[wf + 1];
    const show = (ref) => { try { return execFileSync('git', ['show', `${ref}:${p}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 }); } catch { return ''; } };
    process.stdout.write(wholeFileWinner(show('HEAD'), show('REBASE_HEAD')) + '\n');
    return;
  }
  // BRO-6866: --only=<path> limits the merge to one path (push-with-retry's
  // per-file resolver); --swap-stages reads stage 3 as upstream and stage 2 as
  // ours, which is the order a `git merge` leaves (a rebase is the reverse).
  const onlyArg = process.argv.find((a) => a.startsWith('--only='));
  const only = onlyArg ? onlyArg.slice('--only='.length) : null;
  const swap = process.argv.includes('--swap-stages');
  const [upStage, wfStage] = swap ? [3, 2] : [2, 3];
  const tieArg = process.argv.find((a) => a.startsWith('--tie='));
  const tie = tieArg && tieArg.split('=')[1] === 'upstream' ? 'upstream' : 'workflow';
  const git = (args, input) => execFileSync('git', args, {
    encoding: 'utf8', input, stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'ignore'], maxBuffer: 1 << 28,
  });

  // `git ls-files -u -z`: "<mode> <sha> <stage>\t<path>\0"
  const stages = new Map();
  for (const rec of git(['ls-files', '-u', '-z']).split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    const [, , stage] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (!stages.has(p)) stages.set(p, new Set());
    stages.get(p).add(stage);
  }
  const show = (stage, p) => JSON.parse(git(['show', `:${stage}:${p}`]));
  for (const [p, have] of stages) {
    if (only && p !== only) continue;
    if (!p.endsWith('.json') || p.includes('failed-fetches')) continue;
    if (!have.has('2') || !have.has('3')) continue; // delete/modify: caller decides
    try {
      const base = have.has('1') ? show(1, p) : null;
      const { merged, winner, conflicts, groupFrom } = mergeReviewJson(base, show(upStage, p), show(wfStage, p), { tie });
      fs.writeFileSync(p, JSON.stringify(merged, null, 2) + '\n');
      git(['add', '--sparse', '--', p]); // --sparse: p may sit outside a sparse lane checkout's cone (_pending/<show>/)
      process.stderr.write(`  three-way merged ${p} (conflicts -> ${winner}: ${conflicts.join(', ') || 'none'}`
        + `${groupFrom ? `; text state from ${groupFrom}` : ''})\n`);
      process.stdout.write(p + '\n');
    } catch (e) {
      process.stderr.write(`  three-way merge skipped ${p}: ${e.message}\n`);
    }
  }
}

if (require.main === module) {
  try { _cli(); } catch (e) { process.stderr.write(`review-json-three-way-merge: ${e.message}\n`); }
}

module.exports = { mergeReviewJson, TEXT_STATE_GROUP, fresherTextWins, rollbackWins, wholeFileWinner };
