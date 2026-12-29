'use strict';
/**
 * settler-web-docs.js: one search plus a few page reads, as evidence for a model vote. Shared by
 * settle-opening-dates.js (BRO-10089) and settle-missing-closings.js (BRO-10269).
 */
const { pool } = require('./dual-model-client');
const { pagePlainText } = require('./pending-claim-verify');

const PAGE_DEADLINE_MS = 25_000; // a blocked site walks every provider and then a browser: give it up
const MAX_PAGES = 4;
// Our own pages repeat the value being checked; ticket resellers and social pages never state it.
const SKIP_URL_RE = /broadwayscorecard\.com|vividseats|stubhub|seatgeek|ticketmaster|(?:facebook|instagram|youtube|tiktok|x)\.com|\.pdf(?:$|\?)/i;

/**
 * @param {{serpQuery: Function, fetchPage: Function}} web
 * @returns {Promise<Array<{label, published, url, text}>|null>} pages first, then the search snippets; null = the search did not answer
 */
async function searchAndRead(web, query) {
  let results = null;
  try { results = await web.serpQuery(query, { nbResults: 8, preferSpeed: true }); } catch (e) { console.log(`  search failed: ${String(e.message || e).split('\n')[0].replace(/((?:api_?)?key|token)=[^&\s]+/gi, '$1=***').slice(0, 160)}`); }
  if (!results) return null;
  const hits = results.filter((r) => r && r.url && !SKIP_URL_RE.test(r.url));
  const pages = await pool(hits.slice(0, MAX_PAGES), MAX_PAGES, async (r) => {
    let timer;
    const page = await Promise.race([
      web.fetchPage(r.url, { timeout: 20_000, fast: true }).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(resolve, PAGE_DEADLINE_MS, null); }),
    ]).finally(() => clearTimeout(timer));
    return { label: `web page ${r.url}`, published: null, url: r.url, text: pagePlainText(typeof page === 'string' ? page : (page && page.content) || '') };
  });
  return [...pages.filter((p) => p && p.text), ...hits.map((r) => ({ label: `search result ${r.url}`, published: null, url: r.url, text: `${r.title || ''}. ${r.description || r.snippet || ''}` }))];
}

module.exports = { searchAndRead };
