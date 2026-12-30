'use strict';
/**
 * theatre-record-outlet.js: which outlet a Theatre Record reprint names. Theatre Record covers London only, so a name
 * that is ambiguous elsewhere is not ambiguous there.
 */
const { normalizeOutlet } = require('./review-normalization');

const TR_MARKET_OVERRIDES = {
  timeout: 'timeout-london', // "Time Out" in Theatre Record is always London
  // "Herald Tribune" is the Paris-edited International Herald Tribune (Matt Wolf, Sheridan Morley), never the Florida
  // paper of that name: 23 London reviews were filed under the Sarasota Herald-Tribune until 2026-12-30 (BRO-10320).
  'sarasota-herald-tribune': 'international-herald-tribune',
};

function theatreRecordOutletId(trName) {
  const id = normalizeOutlet(trName);
  return TR_MARKET_OVERRIDES[id] || id;
}

module.exports = { theatreRecordOutletId, TR_MARKET_OVERRIDES };
