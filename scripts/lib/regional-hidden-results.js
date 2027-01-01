'use strict';
/**
 * regional-hidden-results.js (BRO-10446): the regional search results the provider hands back without a usable link.
 * On 2026-12-31 about 7 in 10 came with an unreadable Google token, and the few links rebuilt from the printed site
 * path missed a piece ("/2026/10/21/review-..." for "/stages/2026/10/21/review-..."), so the page never loaded.
 * A rebuilt link is opened once by plain GET, which most sites redirect to the real page. What is still unreadable
 * gets one search for its headline on its own site (the US tour search's method, tour-stop-discovery.js).
 */
const { hiddenReviewQuery, pickHiddenPage } = require('./tour-stop-discovery');
const { findMovedLink, hostOf } = require('./moved-link');

const MAX_FOLLOW_UPS = 4; // a show; 12 shows on 2026-12-31 needed 1.8 on average
// A theater's own posts and readers' comments, never an outlet's review.
const SOCIAL_HOST = /(?:^|\.)(?:facebook|instagram|threads|tiktok|youtube|reddit|linkedin|x|twitter|pinterest|tripadvisor)\.com$/i;

/**
 * @param show the show searched
 * @param {Array} visible results with a link; those rebuilt carry urlReconstructed
 * @param {Array} hidden rows whose link the provider hid ({title, snippet, displayed_link})
 * @param {{search, isOutlet, knownUrls, budget, openLink}} deps
 * @returns {{results: Array, followed: number, found: number}}
 */
async function addHiddenResults(show, visible, hidden, { search, isOutlet, knownUrls = [], budget = null, openLink = findMovedLink }) {
  const results = [];
  const rows = [...hidden];
  for (const r of visible) {
    if (!r.urlReconstructed) { results.push(r); continue; }
    const real = await openLink(r.url);
    if (real) results.push({ ...r, url: real });
    else rows.push({ title: r.title, snippet: r.snippet || r.description || '', displayed_link: r.url, rebuilt: r });
  }
  const held = new Set([...knownUrls, ...results.map((r) => r.url)].map(hostOf));
  const wanted = [];
  const unread = [];
  for (const row of rows) {
    const w = hiddenReviewQuery(show, row, isOutlet);
    if (w && !SOCIAL_HOST.test(w.host) && !held.has(w.host) && !wanted.some((x) => x.key === w.key)) wanted.push({ ...w, row });
    // A site that refuses our plain GET may still load through the page reader, so its rebuilt link is kept.
    else if (row.rebuilt && !held.has(hostOf(row.rebuilt.url))) unread.push(row.rebuilt);
  }
  let followed = 0;
  let found = 0;
  for (const w of wanted) {
    let page = null;
    if (followed < MAX_FOLLOW_UPS && !(budget && budget.exceeded())) {
      followed++;
      page = pickHiddenPage(await search(w.query), w);
      const real = page && page.urlReconstructed ? await openLink(page.url) : page && page.url;
      page = real ? { ...page, url: real } : null;
    }
    if (page) { found++; results.push(page); } else if (w.row.rebuilt) unread.push(w.row.rebuilt);
  }
  return { results: [...results, ...unread], followed, found };
}

module.exports = { addHiddenResults, MAX_FOLLOW_UPS };
