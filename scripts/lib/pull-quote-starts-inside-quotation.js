'use strict';
/**
 * BRO-9064: one definition of "this shipped pull quote starts inside a quotation", shared by the live-data
 * test and the repair helper. The card's regex: the first quote mark in the quote is a closing curly quote.
 */
const STARTS_INSIDE_RE = /^[^"“”]*”/;
// A height such as 4’11” (feet and inches) is not a closing quote mark.
const FEET_INCHES_RE = /\d+['’]\d+”/g;
function startsInsideQuotationShipped(q) {
  return typeof q === 'string' && STARTS_INSIDE_RE.test(q.replace(FEET_INCHES_RE, ''));
}
module.exports = { STARTS_INSIDE_RE, startsInsideQuotationShipped };
