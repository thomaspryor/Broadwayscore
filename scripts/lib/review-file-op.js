'use strict';
/** The delete and move/rename of an approved-fix plan's review-file-op (execute-approved-fix.js). */
const fs = require('fs');
const path = require('path');
const { moveReviewFile } = require('./review-file-move');
const { resolveRenamedReviewPath } = require('./review-field-edit');

/**
 * BRO-10108: the collector can rename a file (a byline learned) between the plan and its apply. A missing source is
 * followed only through the rename stamp with the same article URL. `removed` is the path that stopped existing.
 */
function deleteOrMoveReviewFile(reviewTextsDir, action) {
  const { operation, sourcePath, destPath } = action;
  const root = path.resolve(reviewTextsDir);
  let abs = path.resolve(root, sourcePath || '');
  if (!abs.startsWith(root + path.sep)) return { ok: false, reason: `Source path escapes review-texts/: ${sourcePath}` };
  if (!fs.existsSync(abs)) abs = resolveRenamedReviewPath(root, sourcePath);
  if (!abs) return { ok: false, reason: `Source not found: ${sourcePath}` };
  const rel = path.relative(root, abs).split(path.sep).join('/');
  const note = rel === sourcePath ? '' : ` (renamed since the plan to ${rel})`;
  if (operation === 'delete') {
    fs.unlinkSync(abs);
    return { ok: true, msg: `Deleted ${sourcePath}${note}`, removed: rel };
  }
  if (operation !== 'move' && operation !== 'rename') return { ok: false, reason: `Unknown operation: ${operation}` };
  // A move that kept the file name keeps the new name too, never renaming it back.
  const dest = note && destPath && path.basename(destPath) === path.basename(sourcePath)
    ? path.posix.join(path.posix.dirname(destPath), path.basename(rel)) : destPath;
  const moved = moveReviewFile(root, rel, dest, { overwrite: action.overwrite === true });
  return moved && moved.ok ? { ...moved, msg: `${moved.msg}${note}`, removed: rel } : moved;
}

module.exports = { deleteOrMoveReviewFile };
