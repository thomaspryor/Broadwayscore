'use strict';

const fs = require('fs');
const path = require('path');
const { isReviewTextFile } = require('./review-text-sidecars');
const { normalizeUrl } = require('./review-normalization');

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

/**
 * Where a review went when a reroute moved it to another production's page (BRO-10343: the model vote moved the
 * 2012 Cumming Macbeth review from macbeth-2008 to the Lincoln Center run, and the assertion that it is not counted
 * on macbeth-2008 failed with "review missing"). Proof is the mover's own breadcrumb: the same file name under another
 * show, showId that show, reroutedFrom the old one. None, or more than one, is null, so a lost file still fails;
 * so does the same article collected again on the old page under another file name. The caller pins the article's
 * url: another article by the same critic moved off the same page proves nothing.
 */
function reroutedReviewPath(reviewTextsDir, rel, articleUrl) {
  if (!articleUrl) return null;
  if (typeof rel !== 'string' || !/^[a-z0-9][a-z0-9-]*\/[^/\\]+\.json$/.test(rel)) return null;
  const [folder, filename] = rel.split('/');
  if (!isReviewTextFile(filename) || resolveReviewAssertionPath(reviewTextsDir, rel)) return null;
  const url = normalizeUrl(articleUrl);
  const matches = [];
  for (const entry of fs.readdirSync(reviewTextsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === folder) continue;
    const candidate = path.join(path.resolve(reviewTextsDir), entry.name, filename);
    if (!fs.existsSync(candidate)) continue;
    const record = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    if (record?.reroutedFrom === folder && record.showId === entry.name && normalizeUrl(record.url) === url) matches.push(candidate);
  }
  if (matches.length !== 1) return null;
  const oldDir = path.resolve(reviewTextsDir, folder);
  const stillThere = fs.existsSync(oldDir) && fs.readdirSync(oldDir).filter(isReviewTextFile)
    .some((f) => normalizeUrl(JSON.parse(fs.readFileSync(path.join(oldDir, f), 'utf8')).url) === url);
  return stillThere ? null : matches[0];
}

module.exports = { resolveReviewAssertionPath, reroutedReviewPath };
