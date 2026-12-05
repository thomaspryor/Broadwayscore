'use strict';
/**
 * BRO-6705: read-only acceptance logic for a review-recovery pending-fix plan.
 * A plan that clears an exclusion flag (isNonReview, wrongShow, rejectionReason, ...)
 * only worked if the review is in the rebuilt reviews.json. Plan bro-6705 set only the
 * nonReviewManualClear lock, the card went Paused as "done", and 3 of its 4 files
 * stayed excluded; this is the check that would have said so.
 */

// review-field-edit actions whose intent is "this file should be live again".
const RESTORE_EDITS = [
  ['isNonReview', false],
  ['wrongShow', false],
  ['wrongProduction', false],
  ['isRoundupArticle', false],
  ['rejectionReason', null],
  ['nonReviewManualClear', true],
  ['wrongShowManualClear', true],
];

function slug(s) {
  return String(s || '')
    .normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Files (show/file.json) a plan meant to restore, in plan order, deduped. */
function restoredFiles(plan) {
  const actions = (plan && plan.plan && plan.plan.actions) || (plan && plan.actions) || [];
  const out = [];
  for (const a of actions) {
    if (!a || a.type !== 'review-field-edit' || typeof a.file !== 'string') continue;
    const hit = RESTORE_EDITS.some(([f, v]) => a.field === f && a.newValue === v);
    if (hit && !out.includes(a.file)) out.push(a.file);
  }
  return out;
}

/** show/outlet--critic-slug.json -> { showId, outlet, critic } (critic null for "unknown"). */
function parseReviewFile(file) {
  const m = /^([^/]+)\/(.+?)--(.+)\.json$/.exec(String(file));
  if (!m) return null;
  return { showId: m[1], outlet: m[2], critic: m[3] === 'unknown' ? null : m[3] };
}

/** True when reviews.json holds a row for that file (same show, outlet slug, critic slug). */
function isIncluded(file, rows) {
  const p = parseReviewFile(file);
  if (!p) return false;
  return rows.some((r) => r && r.showId === p.showId
    && (slug(r.outletId) === p.outlet || slug(r.outlet) === p.outlet)
    && (p.critic === null || slug(r.criticName) === p.critic));
}

module.exports = { RESTORE_EDITS, slug, restoredFiles, parseReviewFile, isIncluded };
