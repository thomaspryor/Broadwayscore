'use strict';
/** A short key for one review, the same wherever it is filed: made from its address (BRO-9829). */
const crypto = require('crypto');

const KEY_LEN = 4; // base64 characters: 24 bits, only ever compared between pages of one production

const reviewKey = (url) => crypto.createHash('sha256').update(String(url).trim().toLowerCase()).digest('base64').slice(0, KEY_LEN);

/**
 * The address to key a review by. One with no web address (an old print notice: 3,353 of 67,438 on 2026-12-29) is named by
 * its show, outlet and critic, so a fix plan that hides it can be matched to it (BRO-9829). The show is part of it, so
 * the same critic's review of another run never matches. '' when even those are missing.
 */
function reviewAddress(r, showId = r && r.showId) {
  if (!r) return '';
  if (r.url) return String(r.url);
  const plain = (s) => String(s || '').normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ''); // the rebuild tidies names: "MichaelArditti"
  const critic = plain(r.criticName);
  // The file says "Unknown" where the page has no byline (80 reviews on 2026-12-29).
  const who = [String(showId || '').toLowerCase(), String(r.outletId || '').toLowerCase(), critic === 'unknown' ? '' : critic];
  return who[0] && who[1] ? `no-address:${who.join('|')}` : '';
}

module.exports = { reviewKey, reviewAddress, KEY_LEN };
