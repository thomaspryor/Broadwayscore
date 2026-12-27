'use strict';

// Photo agencies: their previews carry a watermark and we have no licence. On 2026-12-27 thirteen shows' cards served
// one ("alamy" across a theatre front) because the image check judged the subject and nothing looked at the seller.
const STOCK_HOST_RE = /(^|\.)(shutterstock|alamy|dreamstime|istockphoto|gettyimages|depositphotos|123rf|bigstockphoto|agefotostock|stocksy|rexfeatures)\.[a-z.]+$|^stock\.adobe\.com$|(^|\.)ftcdn\.net$/i;
/** Is any of these URLs (image, page or bare domain) a stock-photo agency's? */
function isStockPhotoSource(...urls) {
  return urls.some(u => {
    if (typeof u !== 'string' || !u) return false;
    const url = u.replace(/^google-images:/, '');
    let host = url;
    try { host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname; } catch { /* bare text */ }
    return STOCK_HOST_RE.test(host.toLowerCase());
  });
}

module.exports = { isStockPhotoSource };
