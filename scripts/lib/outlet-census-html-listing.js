'use strict';

/**
 * BRO-10462: census source read from an outlet's own review listing page, for sites whose
 * sitemap lags (theatrely: Webflow rebuilds it only on a full publish).
 */

const cheerio = require('cheerio');
const { bulkLastmodDays } = require('./outlet-census');

/** PURE. Items on a Webflow-style listing: one per role="listitem" holding a link that passes urlFilter. */
function parseListing(html, { url, urlFilter }) {
  const $ = cheerio.load(String(html || ''));
  const items = [];
  const seen = new Set();
  $('[role="listitem"]').each((_, el) => {
    const link = $(el).find('a[href]').toArray()
      .map((a) => { try { return new URL($(a).attr('href'), url).href; } catch { return null; } })
      .find((href) => href && urlFilter.test(href));
    if (!link || seen.has(link)) return;
    seen.add(link);
    const headline = $(el).find('h2, h3').first().text().trim();
    const written = $(el).find('p, div, time').toArray().map((n) => $(n).text().trim())
      .find((t) => /^(January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, 20\d\d$/.test(t));
    const day = written ? new Date(`${written} 12:00 UTC`).toISOString().slice(0, 10) : null;
    items.push({ url: link, ...(headline && { headline }), lastmod: day });
  });
  // A mass republish stamps one day on most of the page; that day is not a publish date.
  const bulk = bulkLastmodDays(items, { minCount: 10, minShare: 0.25 });
  return items.map((i) => (bulk.has(i.lastmod) ? { ...i, lastmod: null } : i));
}

/** Failure notes use the "page 1: ..." shape so isIncompleteEnumeration() marks the run. */
async function enumerateHtmlListing(src, fetchUrl) {
  let res;
  try { res = await fetchUrl(src.url); } catch (e) { return { items: [], notes: [`page 1: fetch failed (${e.message})`] }; }
  if (res.status !== 200) return { items: [], notes: [`page 1: HTTP ${res.status}`] };
  const items = parseListing(res.body, src);
  if (!items.length) return { items, notes: ['page 1: fetch failed (no review links parsed from the listing)'] };
  return { items, notes: [] };
}

module.exports = { parseListing, enumerateHtmlListing };
