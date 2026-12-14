'use strict';
/**
 * Live review count vs aggregator roundup count (BRO-9338, BRO-9320 items 9 and 11).
 * Spring Awakening: BWW Review Roundup listed 11 reviews, Playbill Verdict 10, the
 * site showed 9 for hours, and no check compared the two. Inside the opening window
 * a show whose live count is below the highest aggregator roundup count is lagging;
 * the outlets named on the roundup that we do not hold are the ones to ingest.
 *
 * Pure functions only (CLAUDE.md section 15). scripts/audit-roundup-link-coverage.js
 * does the file I/O and the alert routing.
 */
const { classifyLinks, siteOf } = require('./roundup-link-coverage');

const LAG_WINDOW_DAYS = 7;

function inLagWindow(show, now = Date.now(), windowDays = LAG_WINDOW_DAYS) {
  const opened = Date.parse(show && show.openingDate);
  if (!Number.isFinite(opened) || opened > now) return false;
  return now - opened <= windowDays * 86400000;
}

/**
 * @param {object} p
 * @param {object} p.show
 * @param {Object<string, Array<{url,label,site}>>} p.linksByKind roundup review links per aggregator kind
 * @param {Array<{url:string}>} p.reviewRows live reviews.json rows for the show
 * @param {Array<object>} p.textFiles review-text files for the show
 * @returns {{inWindow:boolean, lagging:boolean, expected:number, expectedFrom:string|null, live:number, missing:Array}}
 */
function planRoundupLag({ show, linksByKind, reviewRows, textFiles, now = Date.now(), windowDays = LAG_WINDOW_DAYS }) {
  const live = (reviewRows || []).length;
  let expected = 0;
  let expectedFrom = null;
  const missing = [];
  const seen = new Set();
  for (const [kind, links] of Object.entries(linksByKind || {})) {
    if (!links || !links.length) continue;
    if (links.length > expected) { expected = links.length; expectedFrom = kind; }
    for (const c of classifyLinks(links, reviewRows, textFiles)) {
      if (c.status === 'covered') continue;
      const key = `${siteOf(c.url)}|${c.label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      missing.push({ source: kind, status: c.status, reason: c.reason || null, label: c.label, site: c.site, url: c.url });
    }
  }
  const inWindow = inLagWindow(show, now, windowDays);
  return { inWindow, lagging: inWindow && live < expected, expected, expectedFrom, live, missing };
}

module.exports = { planRoundupLag, inLagWindow, LAG_WINDOW_DAYS };
