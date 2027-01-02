'use strict';

/**
 * BRO-10462: adds an outlet's own review listing page to a census whose sitemap lags
 * (theatrely: Webflow rebuilds it only on a full publish).
 */

const cheerio = require('cheerio');
const { mergeCompositeParts } = require('./outlet-census');

/**
 * PURE. Items on a Webflow-style listing: one per role="listitem" holding a link that passes urlFilter.
 * Items go in undated: theatrely's printed dates are the authors' join dates, not publish dates.
 */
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
    items.push({ url: link, ...(headline && { headline }) });
  });
  return items;
}

/** Failure notes use the "page 1: ..." shape so isIncompleteEnumeration() marks the run. */
async function enumerateListing(listing, fetchUrl) {
  let res;
  try { res = await fetchUrl(listing.url); } catch (e) { return { items: [], notes: [`page 1: fetch failed (${e.message})`] }; }
  if (res.status !== 200) return { items: [], notes: [`page 1: HTTP ${res.status}`] };
  const items = parseListing(res.body, listing);
  if (!items.length) return { items, notes: ['page 1: fetch failed (no review links parsed from the listing)'] };
  return { items, notes: [] };
}

/** The sitemap stays the main route (its entries win); the listing only adds URLs it lacks. */
async function withListing(src, sitemapRun, fetchUrl) {
  let got; let threw = null;
  try { got = await sitemapRun; } catch (e) { threw = e; }
  return mergeCompositeParts([
    { part: { kind: 'sitemap', headlineFromSlug: src.headlineFromSlug }, got, threw },
    { part: { kind: 'listing', sourceSaysReview: src.listing.sourceSaysReview }, got: await enumerateListing(src.listing, fetchUrl) },
  ]);
}

module.exports = { parseListing, enumerateListing, withListing };
