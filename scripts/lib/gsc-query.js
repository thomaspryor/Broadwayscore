'use strict';
// Search Console searchAnalytics queries (BRO-9736), shared by scripts/gsc-search-context.js and the
// Monday email's gather step. Network only; the maths lives in gsc-context.js.
const SITE = () => require('../submit-google-indexing').SITE_URL_GSC;

/** A query function bound to a token: q(body) -> rows. */
function gscClient(token, { fetchImpl = fetch, timeoutMs = 90000 } = {}) {
  const url = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(SITE())}/searchAnalytics/query`;
  return async (body) => {
    const res = await fetchImpl(url, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`Search Console ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()).rows || [];
  };
}

/** Every row: Search Console returns at most 25,000 a call, most-clicked first, so page with startRow. */
async function gscAllRows(q, body, { max = 250000 } = {}) {
  const out = [];
  for (let startRow = 0; startRow < max; startRow += 25000) {
    const part = await q({ ...body, rowLimit: 25000, startRow });
    out.push(...part);
    if (part.length < 25000) break;
  }
  return out;
}

async function gscToken() {
  const sub = require('../submit-google-indexing');
  return sub.getAccessToken(sub.loadServiceAccount(), sub.SCOPE_WEBMASTERS);
}

module.exports = { gscClient, gscAllRows, gscToken };
