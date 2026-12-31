'use strict';

// BRO-10274 / RULE21: the article text was checked independently of a bad link.
// This is an approved field edit, never an automatic rediscovery/refetch option.
const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { isDeepStrictEqual } = require('util');

function articleAddress(value) {
  try {
    const u = new URL(value);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password) return null;
    if (u.hostname === 'web.archive.org') {
      // Require a fixed capture, never a wildcard or nearest-date redirect.
      const match = /^\/web\/(\d{14})\/(https?:\/\/.+)$/.exec(u.pathname + u.search);
      if (!match) return null;
      const original = articleAddress(match[2]);
      if (!original || original.capture) return null;
      return { ...original, capture: match[1], key: `${match[1]}/${original.key}` };
    }
    const host = u.hostname.replace(/^www\./, '').toLowerCase();
    // Identity comparison only, never infer production, date or byline from a URL.
    // Conservatively reject query-only changes too (Times eafs, FT syn params).
    const { normalizeUrl } = require('./review-normalization');
    return { host, key: normalizeUrl(value).split('?')[0], capture: null };
  } catch { return null; }
}

function siblingPath(reviewTextsDir, action) {
  return require('./review-field-edit').resolveReviewPath(reviewTextsDir, action.siblingFile);
}

function readLinkOnlySibling(reviewTextsDir, action) {
  const abs = siblingPath(reviewTextsDir, action);
  if (!abs) return null;
  try { return JSON.parse(fs.readFileSync(abs, 'utf8')); } catch { return null; }
}

function applyLinkOnlyUrlEdit(record, action, stamp, ctx = {}) {
  const fail = (reason) => ({ ok: false, reason: `link-only url: ${reason}` });
  if (action.linkOnly !== true || action.type !== 'review-field-edit' || action.field !== 'url') return fail('requires a url review-field-edit with linkOnly: true');
  if (!record || record._locked === true) return fail('record is missing or _locked');
  if (record.urlManualOverride || (record.urlVerified === true && !record.urlVerifiedAuto)) return fail('current url carries a human lock');
  if (record.url !== action.oldValue) return fail('current value does not match expected url');
  if (typeof record.fullText !== 'string' || !record.fullText.trim()) return fail('stored text is required');
  if (!/^[a-f0-9]{64}$/.test(action.fullTextHash || '')
      || createHash('sha256').update(record.fullText).digest('hex') !== action.fullTextHash) return fail('stored text fingerprint changed or missing');
  if (typeof action.description !== 'string' || action.description.trim().length < 20) return fail('describe the checked production and replacement article');
  if (!stamp?.fixId || !stamp.at) return fail('approval stamp is required');
  if (!ctx.folder || action.file !== `${ctx.folder}/${ctx.file}`) return fail('file does not match the record path');
  if (!siblingPath('/review-texts', action) || action.siblingFile.split('/')[0] === ctx.folder) return fail('sibling must be a review in another production folder');
  const sibling = ctx.linkOnlySibling;
  if (!sibling || !record.outletId || sibling.outletId !== record.outletId) return fail('same-outlet sibling is missing');
  if (!action.siblingUrl || sibling.url !== action.siblingUrl) return fail('sibling url changed since the plan was written');
  const current = articleAddress(record.url), replacement = articleAddress(action.newValue), other = articleAddress(sibling.url);
  if (!current || !replacement || !other) return fail('requires http(s) article urls or a fixed archive capture');
  if (replacement.host !== current.host || other.host !== current.host) return fail('replacement and sibling must belong to the same publisher');
  if (replacement.key === current.key || replacement.key === other.key) return fail('replacement must differ from the current and sibling pages');
  const prior = Array.isArray(record.approvedFixes) ? record.approvedFixes : [];
  return { ok: true, record: { ...record, url: action.newValue, approvedFixes: [...prior, {
    fixId: stamp.fixId, at: stamp.at, field: 'url', oldValue: record.url, newValue: action.newValue,
    linkOnly: true, fullTextHash: action.fullTextHash, siblingFile: action.siblingFile,
    siblingUrl: action.siblingUrl, description: action.description,
  }] }, msg: 'url corrected; stored review preserved' };
}

// Called only by safeWriteReview. Re-read both files at the write boundary and
// compare the whole proposed record so stale callers cannot overwrite new flags.
function prepareLinkOnlyWrite(filePath, proposed, { action, stamp, reviewTextsDir } = {}) {
  if (!action || !reviewTextsDir) return { ok: false, reason: 'link-only url: missing action or review texts root' };
  const requested = require('./review-field-edit').resolveReviewPath(reviewTextsDir, action.file);
  if (!requested || path.resolve(filePath) !== requested) return { ok: false, reason: 'link-only url: mismatched target path' };
  let record;
  try { record = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return { ok: false, reason: 'link-only url: unreadable record' }; }
  const res = applyLinkOnlyUrlEdit(record, action, stamp, {
    folder: path.basename(path.dirname(filePath)), file: path.basename(filePath),
    linkOnlySibling: readLinkOnlySibling(reviewTextsDir, action),
  });
  if (!res.ok) return res;
  if (!isDeepStrictEqual(proposed, res.record)) return { ok: false, reason: 'link-only url: fields other than the link and approval changed' };
  return { ...res, before: record };
}

module.exports = { applyLinkOnlyUrlEdit, readLinkOnlySibling, prepareLinkOnlyWrite };
