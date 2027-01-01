'use strict';
/**
 * Old review sites let their certificate lapse but still serve the page over plain http (curtainup.com: 246 of our
 * stored links are https, and every browser attempt died with ERR_CERT_AUTHORITY_INVALID). BRO-10429.
 *
 * The http address of a page whose https load failed on the certificate, or null when that is not why it failed.
 */
const CERT_ERROR = /ERR_CERT_|ERR_SSL_/;

function httpFallbackUrl(url, err) {
  if (!/^https:\/\//i.test(String(url || ''))) return null;
  if (!CERT_ERROR.test(String((err && err.message) || ''))) return null;
  return String(url).replace(/^https:/i, 'http:');
}

// Free sites we hold stray browser cookies for. Nothing there is an account, so plain http gives nothing away.
const NO_ACCOUNT_SITES = new Set(['curtainup.com']);

/** Do we hold a login, or cookies worth protecting, for this site? `cookieDomain` is what hasCookiesForUrl returns. */
const isSignedIn = (loginCreds, cookieDomain) => !!loginCreds || (!!cookieDomain && !NO_ACCOUNT_SITES.has(cookieDomain));

/**
 * page.goto, once more over http when the certificate is the problem. Any other failure is thrown unchanged.
 * @param {boolean} signedIn - never send a login in the clear, so no retry (isSignedIn).
 */
async function gotoWithCertFallback(page, url, options, { signedIn = false } = {}) {
  try {
    return await page.goto(url, options);
  } catch (err) {
    const plain = signedIn ? null : httpFallbackUrl(url, err);
    if (!plain) throw err;
    console.log(`    Certificate refused, trying ${plain}`);
    // Chromium is still opening its own error page, and that navigation would interrupt ours.
    await page.waitForURL(/^chrome-error:/, { timeout: 5000 }).catch(() => {});
    return page.goto(plain, options);
  }
}

module.exports = { httpFallbackUrl, isSignedIn, gotoWithCertFallback };
