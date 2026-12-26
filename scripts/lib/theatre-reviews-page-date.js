'use strict';

/**
 * theatre-reviews-page-date.js (BRO-9892)
 *
 * Is a theatre.reviews round-up from this show's run? Title matching cannot tell
 * two productions of one play apart, so the archive held pages of later revivals
 * (How The Other Half Loves 2026 under the 2016 run).
 *
 * Not a plain publish-date rule. The site updates the original page when a
 * production transfers (1536, Into The Woods), so EITHER the published or the
 * modified date may fall in the run; and a transfer round-up that reprints the
 * first run under a "2024 reviews" heading belongs to that run too (Till The
 * Stars Come Down). The title's venue is not used: it names whichever house the
 * page was last retitled for.
 */

const DAY_MS = 864e5;
const LEAD_DAYS = 30;
const TRAIL_DAYS = 30;

function metaDate(html, prop) {
  const m = html.match(new RegExp(`article:${prop}" content="([^"]+)"`));
  const t = m ? Date.parse(m[1]) : NaN;
  return Number.isNaN(t) ? null : t;
}

/** [from, to] in ms for one run, or null when it has no start date. */
function runWindow(run) {
  const first = run.previewsStartDate || run.openingDate;
  const start = Date.parse(first || '');
  if (Number.isNaN(start)) return null;
  // A closing date on or before opening night is bad data (Cabaret 2021), not a one-night run.
  const closing = Date.parse(run.closingDate || '');
  const hasEnd = closing > (Date.parse(run.openingDate || first) || start);
  return [start - LEAD_DAYS * DAY_MS, hasEnd ? closing + TRAIL_DAYS * DAY_MS : Infinity];
}

/**
 * @param {string} html
 * @param {{previewsStartDate?:string, openingDate?:string, closingDate?:string, priorRuns?:object[]}} show
 * @returns {{ok:boolean, reason:(string|null)}}
 */
function checkTheatreReviewsPage(html, show) {
  const pass = { ok: true, reason: null };
  // Only theatre.reviews' own pages: other sources date their pages differently.
  if (!/(?:rel="canonical" href|property="og:url" content)="https?:\/\/(?:www\.)?theatre\.reviews\//i.test(html)) return pass;
  const first = show.previewsStartDate || show.openingDate;
  if (Number.isNaN(Date.parse(first || ''))) return pass;
  // The show's own run plus any earlier run of the same production (priorRuns).
  const runs = [show, ...(Array.isArray(show.priorRuns) ? show.priorRuns : [])];
  const windows = runs.map(runWindow).filter(Boolean);
  const dates = [metaDate(html, 'published_time'), metaDate(html, 'modified_time')].filter(d => d !== null);
  if (!dates.length || dates.some(d => windows.some(([lo, hi]) => d >= lo && d <= hi))) return pass;
  const years = [first, show.openingDate].filter(Boolean).map(d => String(d).slice(0, 4));
  if (new RegExp(`\\b(?:${years.join('|')}) reviews\\b`, 'i').test(html)) return pass;
  const shown = dates.map(d => new Date(d).toISOString().slice(0, 10)).join(' / ');
  return { ok: false, reason: `theatre.reviews page dated ${shown}, outside this run` };
}

module.exports = { checkTheatreReviewsPage };
