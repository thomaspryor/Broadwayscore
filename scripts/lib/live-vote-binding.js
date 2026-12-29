'use strict';
/**
 * Where the live wrong-production vote (live-wrong-production-settlement.js) stamps its ruling, and what a ruling is
 * bound to. Split out (BRO-9988) so review-field-edit.js, which the opening-night lane loads, can read a ruling
 * without pulling the settler and the alert router into the lane's code hash.
 */
const { approvedFixBinding } = require('./approved-fix-flag');

const STAMP = 'liveWrongProductionSettlement';

/** The url and body a ruling was made on; a refetch changes it and re-opens the question. */
function binding(d) {
  const b = approvedFixBinding(d);
  return `${b.url}|${b.contentHash}`;
}

/** Did the vote rule the url and text now stored another production? */
function ruledOtherProduction(d) {
  const s = d && d[STAMP];
  return !!s && typeof s === 'object' && s.verdict === 'other_production' && s.boundTo === binding(d);
}

module.exports = { STAMP, binding, ruledOtherProduction };
