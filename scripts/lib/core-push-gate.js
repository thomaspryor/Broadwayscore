'use strict';

/**
 * core-push-gate.js (BRO-7976): may this job push its shows.json edits even
 * though validate-data.js failed?
 *
 * On 2026-12-19 and 2026-12-22 the daily auto-maintain job wrote missing
 * synopses, then push-core-data refused all of them because one show the job
 * never touched had a bad field. The job stayed green. update-show-status.yml
 * already compares errors before and after its run (validation-setdiff.js);
 * this is the same decision for jobs that only edit shows.json.
 *
 * Pure decision; scripts/validate-core-push.js runs the validations.
 */

const { parseErrorLines, attributeNewErrorsToShowIds } = require('./validation-setdiff');

// validate-data.js prints this only after every check has run. A run that
// printed an error and then crashed has not looked at the rest.
const FINISHED_RE = /❌ FAILED: \d+ error\(s\) found/;

/**
 * Errors after the job that were not there before, counting repeats: some
 * messages name only a title, so a second bad row can print the same words.
 */
function addedErrors(preErrors, postErrors) {
  const left = new Map();
  for (const e of preErrors) left.set(e, (left.get(e) || 0) + 1);
  return postErrors.filter((e) => {
    const n = left.get(e) || 0;
    if (n > 0) left.set(e, n - 1);
    return n === 0;
  });
}

/**
 * action: 'push'   only errors that were there before the job started
 *         'revert' shows this job changed are named in an error, new or old
 *                  (an old message can hide a new problem on the same show):
 *                  undo `revertIds`, validate again, ask again with
 *                  `afterRevert: true`
 *         'refuse' anything else
 */
function decideCorePush({ baseline, postOutput, postExitCode, changedShowIds, otherCoreFilesChanged, afterRevert = false }) {
  if (postExitCode === 0) return { action: 'push', reason: 'validation passed', preExisting: [] };
  if (!baseline || typeof baseline.output !== 'string') return { action: 'refuse', reason: 'no validation from before the job ran to compare with' };
  if (!changedShowIds) return { action: 'refuse', reason: 'no checkout snapshot to compare with' };
  // Another core file's rows cannot be undone here, and validate-data.js's
  // review quarantine only runs on a clean pass, so a changed reviews.json
  // must never ship on this path.
  if (otherCoreFilesChanged.length) return { action: 'refuse', reason: `this job also changed ${otherCoreFilesChanged.join(', ')}` };
  if (baseline.exitCode !== 0 && !FINISHED_RE.test(baseline.output)) return { action: 'refuse', reason: 'the validation before the job ran did not finish' };
  if (!FINISHED_RE.test(String(postOutput))) return { action: 'refuse', reason: 'validation did not finish' };
  const postErrors = parseErrorLines(postOutput);
  if (postErrors.length === 0) return { action: 'refuse', reason: 'validation failed without naming an error' };
  const newErrors = addedErrors(parseErrorLines(baseline.output), postErrors);
  const reason = newErrors.length ? `${newErrors.length} new validation error(s): ${newErrors.slice(0, 3).join(' | ').slice(0, 500)}` : `${postErrors.length} pre-existing error(s) ignored`;
  const refuse = { action: 'refuse', reason, newErrors };
  const { blockedIds } = attributeNewErrorsToShowIds(postErrors, changedShowIds);
  if (blockedIds.size) {
    // One round only: another changed show failing after the first were put
    // back means the picture is not understood, so do not guess.
    if (afterRevert) return refuse;
    if (!attributeNewErrorsToShowIds(newErrors, changedShowIds).allAttributed) return refuse;
    return { action: 'revert', revertIds: [...blockedIds], reason, errors: postErrors };
  }
  return newErrors.length ? refuse : { action: 'push', reason, preExisting: postErrors };
}

module.exports = { decideCorePush };
