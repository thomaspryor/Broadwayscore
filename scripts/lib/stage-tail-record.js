'use strict';
/**
 * One stored Stage review with its page footer cut (bio, subscribe line, copyright, awards advert),
 * BRO-10342. Used by scripts/strip-stage-page-tail.js. Pure, no I/O. Tests: stripStagePageTail.test.mjs.
 *
 * No rescore is queued: the footer carries no opinion about the show, and rescoring ~800 rows
 * would need the CLAUDE.md §13 A/B check and model spend.
 */
const { stripStagePageTail, STAGE_FOOTER_ANCHOR_RE } = require('./trailer-signatures');
const { preserveTrimBreadcrumb } = require('./trim-breadcrumb');
const { classifyContentTier } = require('./content-quality');

const TIER_RANK = { invalid: 0, stub: 1, excerpt: 2, truncated: 3, complete: 4 };
const tierOf = (d) => TIER_RANK[classifyContentTier({ ...d }).contentTier];

const TRIM_REASON = 'The Stage page footer removed (BRO-10342)';

/**
 * The record with the footer cut, or null when nothing changes or the row is left alone:
 * locked; already excluded (the write guard would stamp a second flag on it); or a short
 * review whose tier would drop without the footer's words (a lower tier weighs less in the
 * score and triggers a re-fetch).
 */
function stripStageRecord(d, at) {
  if (d.outletId !== 'thestage' || d._locked === true || d.wrongProduction === true || d.wrongShow === true) return null;
  if (typeof d.fullText !== 'string' || !STAGE_FOOTER_ANCHOR_RE.test(d.fullText)) return null;
  const text = stripStagePageTail(d.fullText);
  if (!text || text === d.fullText) return null;
  const out = { ...d, fullText: text };
  const words = text.split(/\s+/).filter(Boolean).length;
  for (const f of ['textWordCount', 'wordCount']) if (typeof out[f] === 'number') out[f] = words;
  if (tierOf(out) < tierOf(d)) return null;
  out.fullTextTrimmed = preserveTrimBreadcrumb(d.fullTextTrimmed, { reason: TRIM_REASON, fromLength: d.fullText.length, toLength: text.length, at });
  return out;
}

module.exports = { stripStageRecord, TRIM_REASON };
