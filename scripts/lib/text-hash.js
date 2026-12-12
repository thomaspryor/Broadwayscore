'use strict';
/**
 * text-hash.js — the one short text fingerprint the gap-recovery code and the
 * tier classifier compare (BRO-8691): sha1 of the whitespace-collapsed text,
 * first 16 hex chars. A leaf module (no project imports) so content-quality.js
 * can use it without pulling in the gap-recovery libraries.
 */
const crypto = require('crypto');

function sha16(text) {
  return crypto.createHash('sha1').update(String(text || '').replace(/\s+/g, ' ').trim()).digest('hex').slice(0, 16);
}

module.exports = { sha16 };
