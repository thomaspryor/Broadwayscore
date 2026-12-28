'use strict';
/**
 * scrapingdog-render-plan.js (BRO-8696): hosts whose review body arrives by a request the page makes after it loads.
 *
 * bachtrack.com refuses GitHub runners (HTTP 403 to Playwright and Browserbase), so Scrapingdog is the only tier that
 * reaches it from CI. A plain fetch, and a rendered one that returns at load (~1s), both hold a shell with no body:
 * 1049 chars on every attempt, up to 81 failures per file, then a "servers cannot fetch" worker card. Rendering with an
 * 8s wait returned the full body for 4 of 4 past-case pages (2026-12-22); plain and render-without-wait, 0 of 4.
 * Pure: no fs, no network.
 */

// The provider adapter (scraper.js _providerPassthroughParams) drops any wait above this, which would leave a paid render with no wait.
const MAX_WAIT_MS = 35000;

// Review pages only: listing pages (/find-reviews/...) are complete in plain HTML at 1 credit instead of 5.
const RENDER_WAIT_PAGES = [
  { host: 'bachtrack.com', path: /^\/(?:[a-z]{2}_[A-Z]{2}\/)?review-/, waitMs: 8000 },
];

/**
 * @param {string} url
 * @param {{renderJs?: boolean, wait?: number}} [options] the caller's options; an explicit choice always wins
 * @returns {{renderJs: true, wait: number}|null} what to add to the request, or null for no change
 */
function sdRenderPlan(url, options = {}) {
  if (options.renderJs === false) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const page = RENDER_WAIT_PAGES.find((p) => p.host === host && p.path.test(u.pathname));
  if (!page) return null;
  return { renderJs: true, wait: Number(options.wait) > 0 && Number(options.wait) <= MAX_WAIT_MS ? Number(options.wait) : page.waitMs };
}

module.exports = { RENDER_WAIT_PAGES, sdRenderPlan };
