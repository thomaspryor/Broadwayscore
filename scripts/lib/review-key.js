'use strict';
/** A short key for one review, the same wherever it is filed: made from its address (BRO-9829). */
const crypto = require('crypto');

const KEY_LEN = 4; // base64 characters: 24 bits, only ever compared between pages of one production

const reviewKey = (url) => crypto.createHash('sha256').update(String(url).trim().toLowerCase()).digest('base64').slice(0, KEY_LEN);

module.exports = { reviewKey, KEY_LEN };
