'use strict';
/**
 * BRO-9516: review files held off the site as junk (contentTier 'invalid')
 * because the stored body is a dead page, a 404, a domain-for-sale page or a
 * browser-update wall. A saved archive copy can restore the real review.
 *
 * Only junk bodies qualify: a file flagged as the wrong show or production is
 * invalid for a reason an archive copy cannot fix, so it never qualifies.
 */
const { isGarbageContent } = require('./content-quality');

function isJunkBodyInvalidRecord(data) {
  if (!data || data.contentTier !== 'invalid') return false;
  if (data.wrongShow || data.wrongProduction || data.wrongArticle) return false;
  if (typeof data.fullText !== 'string' || !data.fullText.trim()) return false;
  return isGarbageContent(data.fullText).isGarbage === true;
}

module.exports = { isJunkBodyInvalidRecord };
