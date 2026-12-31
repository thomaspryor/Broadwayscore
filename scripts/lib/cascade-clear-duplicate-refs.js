/**
 * cascade-clear-duplicate-refs.js
 *
 * When a review-text file is deleted (typically a `*--unknown.json` junk
 * file swept by rebuild-all-reviews's stale-unknown-or-outlet-mismatch
 * cleanup), any sibling review file in the same show directory that
 * carries `duplicateOf: <deleted-filename>` becomes a dangling reference.
 *
 * The audit-duplicate-of-url-mismatch.js CI gate then flags those siblings
 * as "sibling-missing" and fails Data Validation until someone runs --fix.
 * The 2026-05-26 incident saw this pattern silently accumulate hundreds of
 * dangling references across two cleanup waves.
 *
 * The same dangling-reference shape exists for `crossOutletDuplicate` +
 * `crossOutletPrimaryFile` (written by detect-cross-outlet-duplicates.js —
 * it flags the SECONDARY file of a cross-outlet content match as excluded,
 * pointing at the primary via `crossOutletPrimaryFile: "<showId>/<file>"`).
 * If the primary is later deleted as an outlet-merge tombstone, the
 * secondary is left permanently excluded (explainExclusion returns
 * 'crossOutletDuplicate' unconditionally on the flag — see review-guards.js)
 * with no path back, even after the actual duplicate is gone. Confirmed on
 * the-producers-west-end-2025: timeout-london--andrzej-lukowski.json's real,
 * scoreable 74-scored review was excluded because its crossOutletPrimaryFile
 * (timeout--andrzej-lukowski.json) had been deleted months earlier — the
 * duplicateOf/duplicateTextOf cascade-clear on this same file ran (BRO-3864),
 * but crossOutletDuplicate was untouched because this function didn't check
 * it yet.
 *
 * This helper makes the deletion + cascade-clear atomic at the source:
 *   1. Read every other .json file in the same directory.
 *   2. For each whose `duplicateOf` points at the file we're about to
 *      delete, clear the duplicateOf + duplicateReason and stamp a
 *      duplicateClearReason breadcrumb so the audit log shows why.
 *   3. Persist the cleared sibling.
 *
 * The function is exported as a pure-ish unit so it can be tested without
 * touching the rebuild pipeline. Persist is parameterised via writeFile
 * so tests can use plain fs.writeFileSync (skipping safeWriteReview's
 * URL-collision detector, which would re-create duplicate flags during
 * cleanup).
 */

const fs = require('node:fs');
const path = require('node:path');
const { sameReviewText } = require('./cross-outlet-same-text');

/**
 * Reset the crossOutletDuplicate flag + its companion fields on `data` (pure:
 * mutates only the object, no I/O, so each caller keeps its own writer).
 * Shared by the cascade-clear call sites above and the audit's --fix sweep
 * (audit-duplicate-of-url-mismatch.js, BRO-3872) so both clear identically.
 * Stamps crossOutletClearReason only; deliberately NOT duplicateClearReason
 * (see the breadcrumb note in cascadeClearDuplicateRefs).
 */
function clearCrossOutletFields(data, reason) {
  data.crossOutletClearReason = reason;
  data.crossOutletDuplicate = false;
  delete data.crossOutletPrimaryFile;
  delete data.crossOutletSimilarity;
  delete data.crossOutletMethod;
  delete data.crossOutletFlaggedAt;
  return data;
}

/**
 * Scan a directory for sibling .json files whose `duplicateOf` references
 * the to-be-deleted filename, and clear the references. Returns the list
 * of affected sibling files (relative names) so the caller can log.
 *
 * @param {string} dirPath  Absolute path to the show directory.
 * @param {string} deletedFilename  Basename (with .json) of the file about
 *   to be deleted. Must include the .json suffix to match duplicateOf
 *   syntax exactly.
 * @param {object} opts
 * @param {(p: string, json: object) => void} [opts.writeFile]
 *   Persistence injection. Default writes via fs.writeFileSync with
 *   2-space JSON. Tests pass a custom writer to assert behavior; rebuild
 *   pipeline uses the default because safeWriteReview would race here.
 * @param {(msg: string) => void} [opts.log]  Console.warn replacement.
 * @returns {string[]} cleared sibling filenames
 */
function cascadeClearDuplicateRefs(dirPath, deletedFilename, opts = {}) {
  const writeFile = opts.writeFile || ((p, json) => {
    fs.writeFileSync(p, JSON.stringify(json, null, 2) + '\n');
  });
  const log = opts.log || (() => {});
  const cleared = [];

  if (!fs.existsSync(dirPath) || !deletedFilename) return cleared;

  let entries;
  try {
    entries = fs.readdirSync(dirPath);
  } catch {
    return cleared;
  }

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    if (entry === deletedFilename) continue;
    const siblingPath = path.join(dirPath, entry);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(siblingPath, 'utf8'));
    } catch {
      continue; // unreadable / not JSON — skip
    }
    const dupOfDangling = data.duplicateOf === deletedFilename;
    // duplicateTextOf (the content-fingerprint dedup pointer) dangles the same
    // way. Without this, the sibling stays warned by validate-data until the
    // audit --fix or a later write-guard self-heal touches it (thea-jacobs,
    // card 39c637c5, 2026-07-13). Delete the field rather than nulling it —
    // validate-data flags `null` as "should be string, got object".
    const dupTextOfDangling = data.duplicateTextOf === deletedFilename;
    // crossOutletPrimaryFile is stored as "<showId>/<file>", not a bare
    // filename like duplicateOf/duplicateTextOf — compare basenames.
    const crossOutletDangling = data.crossOutletDuplicate === true &&
      typeof data.crossOutletPrimaryFile === 'string' &&
      path.basename(data.crossOutletPrimaryFile) === deletedFilename;
    if (!dupOfDangling && !dupTextOfDangling && !crossOutletDangling) continue;

    // duplicateClearReason is a shared breadcrumb read elsewhere (review-write-
    // guard.js's CLEAR_BREADCRUMBS.duplicateOf/duplicateTextOf/duplicateReason)
    // as proof that THIS file's duplicateOf/duplicateTextOf clearing was
    // intentional, so a rebase-time restore doesn't resurrect a stale pointer.
    // Stamping it for a crossOutletDuplicate-only clear (no dup/dupText
    // involved) would plant that same proof on a file whose duplicateOf may
    // still be a real, untouched value — a later, unrelated event that empties
    // it would then be wrongly treated as an intentional clear. So this only
    // fires when a duplicateOf/duplicateTextOf pointer is actually dangling
    // here; crossOutletDuplicate gets its own dedicated breadcrumb below.
    if (dupOfDangling || dupTextOfDangling) {
      data.duplicateClearReason = `cascade-cleared: sibling ${deletedFilename} was deleted`;
    }
    if (dupOfDangling) {
      data.duplicateOf = null;
      data.duplicateReason = null;
    }
    if (dupTextOfDangling) delete data.duplicateTextOf;
    // The deleted primary may have been renamed. Leave the flag for the
    // audit to repoint when another same-show copy still holds the text.
    const survivingText = crossOutletDangling && entries.some((other) => {
      if (!other.endsWith('.json') || other === entry || other === deletedFilename) return false;
      try {
        const otherPath = path.join(dirPath, other);
        const sibling = JSON.parse(fs.readFileSync(otherPath, 'utf8'));
        // The caller deletes the primary after this pass.
        if (sibling.duplicateOf === deletedFilename) sibling.duplicateOf = null;
        if (sibling.duplicateTextOf === deletedFilename) delete sibling.duplicateTextOf;
        const { isIncludableForRebuild } = require('./review-guards');
        return sameReviewText(data, sibling) && isIncludableForRebuild(sibling, opts.show, otherPath);
      }
      catch { return false; }
    });
    if (crossOutletDangling && !survivingText) {
      clearCrossOutletFields(data, `cascade-cleared: sibling ${deletedFilename} was deleted`);
    }
    if (survivingText && !dupOfDangling && !dupTextOfDangling) continue;
    try {
      writeFile(siblingPath, data);
      cleared.push(entry);
      const fields = [dupOfDangling && 'duplicateOf', dupTextOfDangling && 'duplicateTextOf', crossOutletDangling && !survivingText && 'crossOutletDuplicate'].filter(Boolean).join('+');
      log(`[cascade-clear] cleared ${fields} in ${entry} (was pointing at deleted ${deletedFilename})`);
    } catch {
      // best-effort — a write failure during the cleanup phase shouldn't
      // block the deletion itself
    }
  }

  return cleared;
}

module.exports = { cascadeClearDuplicateRefs, clearCrossOutletFields };
