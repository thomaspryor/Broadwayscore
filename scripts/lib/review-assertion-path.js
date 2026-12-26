'use strict';

const fs = require('fs');
const path = require('path');
const { isReviewTextFile } = require('./review-text-sidecars');

/**
 * Resolve a historical corpus assertion after a byline/outlet rename (BRO-9480).
 * Read-only: follow only a unique safeRenameReview breadcrumb in the same show,
 * with its article URL unchanged. Never guess from a critic slug or URL metadata.
 * Missing or ambiguous records stay missing so the assertion still fails.
 */
function resolveReviewAssertionPath(reviewTextsDir, rel) {
  if (typeof rel !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[^/\\]+\.json$/.test(rel)) return null;
  const [folder, filename] = rel.split('/');
  if (!isReviewTextFile(filename)) return null;
  const dir = path.resolve(reviewTextsDir, folder);
  const requested = path.join(dir, filename);
  if (fs.existsSync(requested)) return requested;

  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isReviewTextFile(entry.name)) continue;
    const candidate = path.join(dir, entry.name);
    const record = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    if (record?._renamedFrom?.file === rel && record.showId === folder
        && typeof record.url === 'string' && record.url
        && record._renamedFrom.url === record.url) matches.push(candidate);
  }
  return matches.length === 1 ? matches[0] : null;
}

module.exports = { resolveReviewAssertionPath };
