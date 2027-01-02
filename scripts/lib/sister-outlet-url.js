'use strict';
/**
 * BRO-10373: one article held under a sister outlet. The Times and The Sunday
 * Times (and other daily/Sunday pairs) share a website, so the URL's domain
 * resolves to the daily even when the show already files that exact URL under
 * the Sunday paper. Ingest then looked only under the daily and would create a
 * second record for the same article.
 */
const fs = require('fs');
const path = require('path');
const { sameArticleUrl } = require('./review-url-collision');

/**
 * @param {object} args
 * @param {string} args.showDir   the show's review-texts folder
 * @param {string} args.url
 * @param {string} args.outletId  the outlet ingest resolved
 * @param {object} args.outlets   outlet-registry.json `outlets`
 * @returns {string|null} the sister outlet id that already holds the url, or
 *   null (none, or `outletId` holds it itself, or more than one sister does)
 */
function sisterOutletHoldingUrl({ showDir, url, outletId, outlets }) {
  const domain = outlets && outlets[outletId] && outlets[outletId].domain;
  if (!url || !domain || !fs.existsSync(showDir)) return null;
  const holders = new Set();
  for (const file of fs.readdirSync(showDir)) {
    if (!file.endsWith('.json')) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8')); } catch { continue; }
    if (!data || !data.url || data.wrongProduction || data.wrongShow || data.wrongAttribution || data.duplicateOf) continue;
    if (!sameArticleUrl(data.url, url)) continue;
    const owner = data.outletId || file.split('--')[0];
    if (owner === outletId) return null;
    if (outlets[owner] && outlets[owner].domain === domain) holders.add(owner);
  }
  return holders.size === 1 ? [...holders][0] : null;
}

module.exports = { sisterOutletHoldingUrl };
