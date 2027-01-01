/**
 * renew-cookies.js's HTTPS probe: one walled article, with a given cookie list or with none.
 *
 * It follows redirects the way a browser does (cookie-redirect-walk): Mail+ renews a stale
 * session by cookie plus redirect, and a plain fetch loops on that forever. The daily reader
 * was fixed for it on 2026-12-27 (BRO-10099); this probe was not, so every cookie-renew run
 * ended "mailplus: probe failed: fetch failed" until 2027-01-01 (BRO-10500).
 */
'use strict';

const { fetchSignedIn, fetchErrorReason } = require('./cookie-redirect-walk');
const { isBotChallenge } = require('./cookie-probes');
const { extractArticleTextFromUrl } = require('./article-extractor');

const TIMEOUT_MS = 30000;
const RETRY_WAIT_MS = 5000;

function cookieHeader(cookies, host) {
  return (cookies || [])
    .filter((c) => c.name && c.value && c.domain)
    .filter((c) => { const d = c.domain.replace(/^\./, ''); return host === d || host.endsWith('.' + d); })
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/**
 * @param {{url:string, extractBody?:(html:string)=>string}} probe  COOKIE_PROBES entry
 * @param {object[]|null} cookies  null for the no-session control
 * @returns {Promise<{html:string, body:string}>}
 * @throws {Error} naming the network reason (undici alone says only "fetch failed")
 */
async function fetchProbe(probe, cookies, { userAgent, retryWaitMs = RETRY_WAIT_MS } = {}) {
  const { url } = probe;
  const headers = { 'User-Agent': userAgent, Accept: 'text/html' };
  const sent = cookies ? cookieHeader(cookies, new URL(url).hostname) : '';
  if (sent) headers.Cookie = sent;
  const once = async () => {
    const res = await fetchSignedIn(url, { headers, cookies, signal: AbortSignal.timeout(TIMEOUT_MS) });
    return { res, html: await res.text() };
  };
  let r;
  try {
    r = await once();
  } catch (first) {
    // A dropped connection (error.cause) gets one more try; anything else is the answer.
    if (!first.cause) throw first;
    await new Promise((done) => setTimeout(done, retryWaitMs));
    try { r = await once(); } catch (e) { throw new Error(fetchErrorReason(e), { cause: e }); }
  }
  const { res, html } = r;
  // A 403 bot page is classified (as 'error') rather than thrown.
  if (!res.ok && !isBotChallenge(html)) throw new Error(`HTTP ${res.status} for ${url}`);
  return { html, body: probe.extractBody ? probe.extractBody(html) || '' : extractArticleTextFromUrl(html, url) || '' };
}

module.exports = { fetchProbe };
