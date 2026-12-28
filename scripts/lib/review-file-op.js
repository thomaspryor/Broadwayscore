'use strict';
/** The delete and move/rename of an approved-fix plan's review-file-op (execute-approved-fix.js). */
const fs = require('fs');
const path = require('path');
const { moveReviewFile } = require('./review-file-move');
const { resolveRenamedReviewPath } = require('./review-field-edit');

/**
 * BRO-10108: the collector can rename a file (a byline learned) between the plan and its apply. A missing source is
 * followed only through the rename stamp with the same article URL, and only when the rename is newer than the plan:
 * an older one, or one the plan made itself, means the planned file is a different (or already handled) one.
 * @returns {string|null} absolute path of the renamed file
 */
function followedSource(reviewTextsDir, rel, plannedAt) {
  const abs = resolveRenamedReviewPath(reviewTextsDir, rel);
  if (!abs || !plannedAt) return null;
  let at;
  try { at = JSON.parse(fs.readFileSync(abs, 'utf8'))._renamedFrom.at; } catch { return null; }
  return Date.parse(at) > Date.parse(plannedAt) ? abs : null;
}

/** `removed` in the result is the path that stopped existing; `alreadyRemoved` holds the plan's earlier ones. */
function deleteOrMoveReviewFile(reviewTextsDir, action, { plannedAt, alreadyRemoved = new Set() } = {}) {
  const { operation, sourcePath, destPath } = action;
  const root = path.resolve(reviewTextsDir);
  let abs = path.resolve(root, sourcePath || '');
  if (!abs.startsWith(root + path.sep)) return { ok: false, reason: `Source path escapes review-texts/: ${sourcePath}` };
  if (!fs.existsSync(abs)) abs = alreadyRemoved.has(sourcePath) ? null : followedSource(root, sourcePath, plannedAt);
  if (!abs) return { ok: false, reason: `Source not found: ${sourcePath}` };
  const rel = path.relative(root, abs).split(path.sep).join('/');
  const note = rel === sourcePath ? '' : ` (renamed since the plan to ${rel})`;
  if (operation === 'delete') {
    fs.unlinkSync(abs);
    return { ok: true, msg: `Deleted ${sourcePath}${note}`, removed: rel };
  }
  if (operation !== 'move' && operation !== 'rename') return { ok: false, reason: `Unknown operation: ${operation}` };
  // The collector already made this exact rename: done.
  if (note && destPath && path.resolve(root, destPath) === abs) return { ok: true, msg: `Already at ${destPath}${note}`, removed: sourcePath };
  // destPath stays as written, so a later action of the plan finds the file where the plan says it is.
  const moved = moveReviewFile(root, rel, destPath, { overwrite: action.overwrite === true });
  return moved && moved.ok ? { ...moved, msg: `${moved.msg}${note}`, removed: rel } : moved;
}

module.exports = { deleteOrMoveReviewFile, followedSource };
