'use strict';
/**
 * BRO-8710: a WordPress page's publish date from its own REST record, for pages
 * whose HTML prints no date at all (Around the Town Chicago: no article meta, no
 * JSON-LD, no <time>; the only dates on the page are the sidebar's recent posts).
 * Every ingest of those pages landed undated, so the regional publish-date check
 * re-failed each week as new reviews came in.
 *
 * WordPress names the post's own REST record in the page head:
 *   <link rel="alternate" title="JSON" type="application/json" href="https://host/wp-json/wp/v2/posts/52646" />
 * That record's `date` is the post's publish date (site-local time, the date the
 * site itself would print). Trusted only when:
 *   - the record is on the page's own host (an archive.org copy rewrites it, so it is skipped),
 *   - the body's postid-N class, when present, names the same post,
 *   - the record's own `link` is the page we fetched (same path), and its id matches.
 * Never a URL-derived date. One free direct request only (fetchPage directOnly): a site
 * that refuses it is not retried through the paid tiers.
 */

const WP_JSON_LINK_RE = /<link\b[^>]*>/gi;

function hostOf(u) {
  try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return null; }
}

function pathOf(u) {
  try { return new URL(u).pathname.replace(/\/+$/, '').toLowerCase(); } catch { return null; }
}

/**
 * The post's REST record named in the page head, or null.
 * @returns {{apiUrl: string, postId: number}|null}
 */
function wpRestPostRef(html, pageUrl) {
  if (!html || typeof html !== 'string' || !pageUrl) return null;
  const pageHost = hostOf(pageUrl);
  if (!pageHost) return null;
  const refs = [];
  for (const m of html.matchAll(WP_JSON_LINK_RE)) {
    const tag = m[0];
    if (!/\brel=["']alternate["']/i.test(tag) || !/\btype=["']application\/json["']/i.test(tag)) continue;
    const href = (tag.match(/\bhref=["']([^"']+)["']/i) || [])[1];
    const hm = href && href.replace(/&#0?38;|&amp;/g, '&').match(/^(https?:\/\/[^/]+)\/wp-json\/wp\/v2\/(posts|pages)\/(\d+)\/?$/i);
    if (!hm || hostOf(hm[1]) !== pageHost) continue;
    refs.push({ apiUrl: `${hm[1]}/wp-json/wp/v2/${hm[2].toLowerCase()}/${hm[3]}`, postId: Number(hm[3]) });
  }
  const ids = [...new Set(refs.map((r) => r.postId))];
  if (ids.length !== 1) return null;
  const bodyPost = (html.match(/<body[^>]+class=["'][^"']*\b(?:postid|page-id)-(\d+)\b/i) || [])[1];
  if (bodyPost && Number(bodyPost) !== ids[0]) return null;
  return refs[0];
}

/**
 * Validate a REST record against the page. Pure, so the decision is unit-testable.
 * @returns {string|null} YYYY-MM-DD
 */
function dateFromWpRecord(record, { postId, pageUrl, now = new Date() } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  if (Number(record.id) !== Number(postId)) return null;
  if (typeof record.link !== 'string' || hostOf(record.link) !== hostOf(pageUrl) || pathOf(record.link) !== pathOf(pageUrl)) return null;
  const m = typeof record.date === 'string' && record.date.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
  if (!m) return null;
  const date = `${m[1]}-${m[2]}-${m[3]}`;
  const ms = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) return null;
  if (date < '2000-01-01' || date > new Date(now.getTime() + 86400000).toISOString().slice(0, 10)) return null;
  return date;
}

/** Free direct GET only: never Scrapingdog/ScrapingBee/Bright Data (scraper.fetchJSON falls through to them). */
async function freeDirectJSON(apiUrl) {
  const r = await require('./scraper').fetchPage(apiUrl, { directOnly: true, skipVerify: true });
  return JSON.parse(r.content);
}

/**
 * @param {string} html  the fetched page
 * @param {string} pageUrl
 * @param {{fetchJSON?: Function, now?: Date}} [opts] fetchJSON(url) -> parsed record (tests inject it)
 * @returns {Promise<string|null>} YYYY-MM-DD, or null (no REST link, mismatch, fetch failure)
 */
async function wpRestPublishDate(html, pageUrl, { fetchJSON = null, now = new Date() } = {}) {
  const ref = wpRestPostRef(html, pageUrl);
  if (!ref) return null;
  const get = fetchJSON || freeDirectJSON;
  let record;
  try { record = await get(`${ref.apiUrl}?_fields=id,date,link`); } catch { return null; }
  return dateFromWpRecord(record, { postId: ref.postId, pageUrl, now });
}

module.exports = { wpRestPostRef, dateFromWpRecord, wpRestPublishDate };
