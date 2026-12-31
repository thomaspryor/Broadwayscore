'use strict';
/**
 * Move one review-text file inside data/review-texts for an approved-fix plan
 * (review-file-op move/rename). BRO-4317: fs.renameSync replaces an existing
 * destination silently, so a move onto a same-named review in the target show
 * destroyed that review. A plan that means to replace it says overwrite: true.
 *
 * The move goes through safeRenameReview, which re-stamps showId to the
 * destination folder, refuses locked files and same-url siblings, and moves the
 * llm-scores sidecar. A cross-folder move also auto-clears flags that only
 * described the source folder (locationFlagsStaleAfterMove); left in place they
 * kept 29 of 69 rehomed BRO-4317 reviews off the site.
 */
const fs = require('fs');
const path = require('path');
const { safeRenameReview } = require('./review-write-guard');
const { clearHostRejection } = require('./wrong-production-clear');
const { locationFlagsStaleAfterMove } = require('./wrong-production-autoclear');

function inside(root, p) {
  const rel = path.relative(root, p);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Copy of `data` with the stale location flags cleared (AutoCleared idiom), plus the fields touched. */
function clearStaleLocationFlags(data, srcFolder) {
  const stale = locationFlagsStaleAfterMove(data, srcFolder);
  const next = { ...data };
  const cleared = [];
  const today = new Date().toISOString().split('T')[0];
  if (stale.wrongShow) {
    next.wrongShow = false;
    next.wrongShowAutoCleared = `review-file-move: left orphan folder ${srcFolder} (was: ${data.wrongShowReason})`;
    next.wrongShowAutoClearedAt = today;
    delete next.wrongShowReason;
    cleared.push('wrongShow');
  }
  if (stale.wrongProduction) {
    next.wrongProduction = false;
    next.wrongProductionAutoCleared = `review-file-move: left folder ${srcFolder} (was: ${data.wrongProductionNote})`;
    next.wrongProductionAutoClearedAt = today;
    delete next.wrongProductionNote;
    cleared.push('wrongProduction');
  }
  // The ensemble's wrong-production rejection names the page the file is leaving (BRO-10035); a flag that stands keeps
  // it. A plain move can also be a folder rename of the same run, so the scorer judges the file again on its new page.
  if (!next.wrongProduction && !next.wrongShow && next._locked !== true && clearHostRejection(next)) {
    if (typeof next.assignedScore === 'number') require('./rescore-flagging').markRescoreNeeded(next, 'moved to the run it reviews; the old page had rejected it'); // unscored files queue on their own
    cleared.push('rejectionReason');
  }
  // Same rule for the content verifier's "wrong production": it compared the text with the page the file is leaving, and
  // the next rebuild would promote it to a flag on the right page (BRO-10319: three Amelie 2019 reviews, hidden 20
  // minutes after they were moved). "Not a review" is about the text, so it stands.
  const cv = next.contentVerification;
  if (!next.wrongProduction && !next.wrongShow && next._locked !== true && cv?.wrongProduction === true && cv.wrongArticle !== true) {
    next.contentVerification = { ...cv, wrongProduction: false, reasoning: `Superseded by review-file-move: judged against ${srcFolder} | ${cv.reasoning || ''}` };
    cleared.push('contentVerification');
  }
  return { next, cleared };
}

/**
 * The aggregator page a file was found on, when it names the show the file is leaving and not the one it goes to
 * (BRO-10411: a Grace review moved out of grease-2007 kept BroadwayWorld's Grease roundup, which the daily check reads
 * as a review borrowed from another show). Whole titles only, never single words ("The King and I" to "The Lion King");
 * a sibling run shares the title, so its roundup link stays.
 */
const FOUND_ON_FIELDS = ['bwwRoundupUrl', 'dtliUrl', 'showScoreUrl'];
function dropLinksToOldShow(data, srcFolder, destFolder) {
  const { buildAcceptSlugs, urlMentionsAnySlug, urlSearchSlug } = require('./opening-night-checks/slug-mismatch.check.js');
  const base = (folder) => folder.replace(/-\d{4}$/, '').replace(/-(?:off-off-|off-)?(?:west-end|broadway)$/, '').replace(/^the-/, '');
  const from = base(srcFolder);
  const to = base(destFolder);
  if (`${from}-`.startsWith(`${to}-`) || `${to}-`.startsWith(`${from}-`)) return { next: { ...data }, cleared: [] };
  const names = (name) => buildAcceptSlugs({ title: name.replace(/-/g, ' ') }, { titleWords: false });
  const next = { ...data };
  const cleared = [];
  for (const field of FOUND_ON_FIELDS) {
    const slug = typeof data[field] === 'string' && data[field] ? urlSearchSlug(data[field]) : '';
    if (!slug || !urlMentionsAnySlug(slug, names(from)) || urlMentionsAnySlug(slug, names(to))) continue;
    next[field] = null;
    cleared.push(field);
  }
  return { next, cleared };
}

function moveReviewFile(reviewTextsDir, sourcePath, destPath, { overwrite = false } = {}) {
  const root = path.resolve(reviewTextsDir);
  const absSource = path.resolve(root, sourcePath || '');
  if (!inside(root, absSource)) return { ok: false, reason: `Source path escapes review-texts/: ${sourcePath}` };
  if (!fs.existsSync(absSource)) return { ok: false, reason: `Source not found: ${sourcePath}` };
  if (!destPath) return { ok: false, reason: 'No destination path for move/rename' };
  const absDest = path.resolve(root, destPath);
  if (!inside(root, absDest)) return { ok: false, reason: `Dest path escapes review-texts/: ${destPath}` };
  if (absDest === absSource) return { ok: false, reason: `Source and destination are the same: ${sourcePath}` };
  const destExists = fs.existsSync(absDest);
  if (destExists && overwrite !== true) {
    return { ok: false, reason: `Destination exists: ${destPath} (delete it first or set overwrite: true)` };
  }

  let data;
  try { data = JSON.parse(fs.readFileSync(absSource, 'utf8')); } catch (e) {
    return { ok: false, reason: `Source is not valid JSON: ${sourcePath} (${e.message})` };
  }
  const srcFolder = path.basename(path.dirname(absSource));
  const crossFolder = srcFolder !== path.basename(path.dirname(absDest));
  const flags = crossFolder ? clearStaleLocationFlags(data, srcFolder) : { next: data, cleared: [] };
  const links = crossFolder ? dropLinksToOldShow(flags.next, srcFolder, path.basename(path.dirname(absDest))) : { next: flags.next, cleared: [] };
  const next = links.next;
  const cleared = [...flags.cleared, ...links.cleared];

  if (destExists) {
    let destData = null;
    try { destData = JSON.parse(fs.readFileSync(absDest, 'utf8')); } catch { /* unreadable: replaceable */ }
    if (destData && destData._locked === true) return { ok: false, reason: `Destination is _locked: ${destPath}` };
  }
  // Overwrite: park the old destination so a refused rename can put it back.
  const parked = destExists ? `${absDest}.move-backup` : null;
  if (parked) fs.renameSync(absDest, parked);
  let res;
  try {
    res = safeRenameReview(absSource, absDest, { newData: next });
  } catch (e) {
    res = { wrote: false, skipped: `error: ${e.message}` };
  }
  if (!res.wrote) {
    // Restore only when the source is still there; a throw after the write leaves the moved review in place.
    if (parked && fs.existsSync(absSource) && !fs.existsSync(absDest)) fs.renameSync(parked, absDest);
    return { ok: false, reason: `Move refused (${res.skipped || 'not written'}): ${sourcePath} → ${destPath}` };
  }
  if (parked) fs.unlinkSync(parked);
  const notes = cleared.length ? `; auto-cleared ${cleared.join(', ')} that named ${srcFolder}` : '';
  return { ok: true, msg: `Moved ${sourcePath} → ${destPath}${notes}`, cleared };
}

module.exports = { moveReviewFile, clearStaleLocationFlags, dropLinksToOldShow };
