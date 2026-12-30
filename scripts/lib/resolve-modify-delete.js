#!/usr/bin/env node
'use strict';
/**
 * Modify/delete conflict resolution for review-text rebases (BRO-6941).
 *
 * Incident (broadway-review-texts b3ea46464 -> cf36f9a5a, 2026-11-03): an
 * Execute Approved Fix run deleted three tosca-english-national-opera-west-end-2026
 * review files. Five minutes later a Rebuild Reviews (Fast) job whose checkout
 * predated that push rewrote the same files (no real change, just its stale
 * copy) and pushed through .github/actions/push-review-texts. The rebase hit a
 * modify/delete conflict; the resolver compared fullText length against the
 * deleted side's empty content, so "ours" always won and the deleted files
 * came back (and one was LLM-scored into the live composite).
 *
 * Rule: when upstream deleted a file this workflow modified, the deletion
 * stands unless the workflow made a real content change, meaning its fullText
 * differs from the base copy it started from and is non-empty. A stale rewrite
 * (same text, reclassified or re-stamped metadata) is not a reason to
 * resurrect a deliberate deletion.
 *
 * Mirror rule (BRO-8648): when THIS workflow deleted (or renamed away) a file
 * upstream modified, the deletion stands unless upstream made a real content
 * change. Incident: an Execute Approved Fix run renamed Great Comet's
 * guardian--unknown.json to guardian--arifa-akbar.json while LLM ensemble
 * scoring rewrote guardian--unknown.json (scores only). The autostash pop
 * conflicted, nothing handled "deleted by the workflow", `checkout --theirs`
 * cannot check out an absence, so the scored copy stayed: two files, one url.
 *
 * In both callers stage 2 is upstream (HEAD after the pull; the onto side of
 * a rebase) and stage 3 is this workflow (the stash; the commit being
 * replayed). CLI (inside the data repo, mid-rebase or mid-pop): for every
 * unmerged review *.json with stages 1+3 and no 2 (upstream deleted) or 1+2
 * and no 3 (workflow deleted), apply the decision (`git rm`, or keep the
 * modifying side's copy and `git add`). Prints each path as
 * `<path>\tdelete|keep`.
 *   node resolve-modify-delete.js
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function _parse(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const d = JSON.parse(raw);
    return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  } catch { return null; }
}
// A hidden review's text can be parked in wrongFullText with fullText null (quarantine-body.js); it is still the text (BRO-10305).
const _text = (d) => (typeof d.fullText === 'string' && d.fullText.trim() ? d.fullText : typeof d.wrongFullText === 'string' ? d.wrongFullText : d.fullText);
const _hasFullText = (d) => !!d && typeof _text(d) === 'string';
function _fullText(raw) {
  const d = _parse(raw);
  return _hasFullText(d) ? _text(d).replace(/\s+/g, ' ').trim() : '';
}

/**
 * @param {{baseRaw: string|null, oursRaw: string|null}} p raw file contents
 *   (null when absent) of the common base and this workflow's modified copy
 * @returns {'delete'|'keep'|'skip'} 'skip' = not a review-text record (no
 *   fullText on either side); the action's own rules decide
 */
function resolveModifyDelete({ baseRaw, oursRaw }) {
  // execute-approved-fix stamps a deliberate delete-then-rewrite
  // `_recreatedAfterDelete` (rename-identity.js): never discard that.
  // Only a stamp NEW since the base counts (BRO-8349 review): an old stamp that
  // was already committed would otherwise make every later workflow edit beat a
  // deliberate upstream delete, forever.
  const o = _parse(oursRaw);
  if (o && o._recreatedAfterDelete
      && require('./rename-identity').recreatedSinceCommit(o, _parse(baseRaw))) return 'keep';
  const ours = _fullText(oursRaw);
  if (!_hasFullText(o) && !_hasFullText(_parse(baseRaw))) return 'skip';
  if (!ours) return 'delete';
  if (ours === _fullText(baseRaw)) return 'delete';
  return 'keep';
}

// Human decisions a workflow deletion must never silently drop (mirror case
// only: upstream is the side that may have added them). Any *ManualClear /
// humanReviewed* flag counts too.
const HUMAN_FIELDS = ['humanReviewScore', 'humanReviewNote', 'adjudicatedScore', 'adjudicationNote', 'manualContentTier'];
const isHumanField = (k) => HUMAN_FIELDS.includes(k) || /ManualClear$|^humanReviewed/.test(k);

/**
 * True when upstream's copy adds or changes a human-override field relative
 * to the base: then a workflow's delete must not win (BRO-8648 review).
 */
function upstreamAddedHumanOverride({ baseRaw, upstreamRaw }) {
  const b = _parse(baseRaw) || {}, u = _parse(upstreamRaw);
  if (!u) return false;
  return Object.keys(u).some((k) => isHumanField(k) && JSON.stringify(u[k]) !== JSON.stringify(b[k]));
}

// Review-text JSON only: sidecars (_blocklist.json, failed-fetches.json, ...)
// keep their own merge rules in the action.
const { isReviewTextFile } = require('./review-text-sidecars');
const isReviewJson = (p) => isReviewTextFile(path.basename(p));

function _git(args, opts = {}) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, ...opts });
}
// The stage exists (ls-files said so): a read failure is an error, never "absent".
function _stage(n, p) {
  return _git(['show', `:${n}:${p}`]);
}

/**
 * Which side of a modify/delete conflict deleted the path, from its unmerged
 * stage numbers: 'upstream-deleted' (1+3, no 2), 'workflow-deleted' (1+2,
 * no 3), else null (both modified, or added on one side only).
 * @param {Set<string>} s
 */
function modifyDeleteKind(s) {
  if (!s.has('1')) return null;
  if (s.has('3') && !s.has('2')) return 'upstream-deleted';
  if (s.has('2') && !s.has('3')) return 'workflow-deleted';
  return null;
}

function main() {
  const out = _git(['ls-files', '-u', '-z']);
  const stages = new Map();
  for (const rec of out.split('\0').filter(Boolean)) {
    const tab = rec.indexOf('\t');
    const [, , stage] = rec.slice(0, tab).split(' ');
    const p = rec.slice(tab + 1);
    if (!stages.has(p)) stages.set(p, new Set());
    stages.get(p).add(stage);
  }
  for (const [p, s] of stages) {
    const kind = modifyDeleteKind(s);
    if (!kind || !isReviewJson(p)) continue;
    try {
      // The modifying side: the workflow (3) when upstream deleted, upstream (2) when the workflow did.
      const oursRaw = _stage(kind === 'upstream-deleted' ? 3 : 2, p);
      const baseRaw = _stage(1, p);
      const decision = kind === 'workflow-deleted' && upstreamAddedHumanOverride({ baseRaw, upstreamRaw: oursRaw })
        ? 'keep'
        : resolveModifyDelete({ baseRaw, oursRaw });
      if (decision === 'skip') continue;
      if (decision === 'delete') {
        _git(['rm', '-q', '-f', '--', p]);
        process.stderr.write(kind === 'upstream-deleted'
          ? `::notice::resolve-modify-delete: ${p} deleted upstream, stale rewrite dropped\n`
          : `::notice::resolve-modify-delete: ${p} deleted by this workflow, upstream metadata-only rewrite dropped\n`);
      } else {
        // Write the modifying side's copy explicitly; the work tree may have
        // been touched by an earlier step.
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, oursRaw);
        _git(['add', '--sparse', '--', p]); // --sparse: p may sit outside a sparse lane checkout's cone (_pending/<show>/)
      }
      process.stdout.write(`${p}\t${decision}\n`);
    } catch (e) {
      // One bad path must not abort the rest; it stays unmerged for the caller's fallback.
      process.stderr.write(`::warning::resolve-modify-delete: ${p} left unresolved: ${e.message}\n`);
    }
  }
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(`resolve-modify-delete: ${e.message}`); process.exit(1); }
}

module.exports = { resolveModifyDelete, modifyDeleteKind, upstreamAddedHumanOverride };
