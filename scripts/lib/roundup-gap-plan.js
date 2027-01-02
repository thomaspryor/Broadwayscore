'use strict';
const { slowMarketListedGap, inSlowMarketWindow, SLOW_MARKETS, SLOW_MARKET_ALERT_DAYS } = require('./slow-market-gap');
const { currentRunOnly, currentRunCount } = require('./prior-production-citations');
const { normalizeUrl } = require('./review-normalization');

const ROUNDUP_GAP_ALERT_DAYS = 3;
// BRO-7756: a source cites a review while another pipeline is still fetching or scoring
// it. Of the 74 URLs this rollup listed by 2026-12-25, 42 were already on file or landed
// within a day, and each such alert re-armed the 168h quiet window its card needs. So a
// gap alerts only once a later audit still finds it. Opening nights stay fast (hot rows
// re-audit hourly); the 21-day slow-market window re-audits a gap row about every 12h.
const OPENING_GAP_GRACE_HOURS = 3;
const SLOW_MARKET_GAP_GRACE_HOURS = 20;

/**
 * When each listed gap was first seen: {url: ISO}. Carried from the show's previous row;
 * a gap the previous row had but never stamped dates from that row's audit. Stamps outlive
 * a run that missed the citing page, so patchy discovery cannot restart the clock forever.
 */
function listedGapSince(row, priorRow, nowIso = new Date().toISOString()) {
  const prior = (priorRow && priorRow.listedGapSince) || {};
  // Match on the normalized URL: a citing page that respells a link (http, www,
  // trailing slash) must not restart the clock.
  const priorByNorm = new Map(Object.entries(prior).map(([url, at]) => [normalizeUrl(url), at]));
  const priorUrls = new Set((priorRow ? slowMarketListedGap(priorRow).rows : []).filter(m => m.url).map(m => normalizeUrl(m.url)));
  const oldest = Date.parse(nowIso) - SLOW_MARKET_ALERT_DAYS * 86400000;
  const out = Object.fromEntries(Object.entries(prior).filter(([, at]) => Date.parse(at) >= oldest));
  for (const m of slowMarketListedGap(row).rows) {
    if (!m.url) continue;
    const key = normalizeUrl(m.url);
    out[m.url] = priorByNorm.get(key) || (priorUrls.has(key) && priorRow.computedAt) || nowIso;
  }
  return out;
}

/**
 * True when the row's latest audit still found the gap `graceHours` after it first appeared,
 * or the show's alert window is about to close, when waiting would drop the gap unseen.
 */
function gapPersisted(row, m, graceHours, windowDays, now) {
  const since = Date.parse((row.listedGapSince || {})[m.url] || '');
  const audited = Date.parse(row.computedAt || '');
  // No stamp (older row, or a gap without a URL): alert, never hide.
  if (!Number.isFinite(since) || !Number.isFinite(audited)) return true;
  const graceMs = graceHours * 3600000;
  const windowEnd = Date.parse(row.openingDate) + windowDays * 86400000;
  return audited - since >= graceMs || windowEnd - now < graceMs;
}

/** The row's listed gap, minus gaps still inside the grace period (`pending` counts those). */
function persistedGap(row, graceHours, windowDays, now) {
  const young = new Set(slowMarketListedGap(row).rows.filter(m => !gapPersisted(row, m, graceHours, windowDays, now)).map(m => m.url));
  const drop = list => (list || []).filter(m => !(m && young.has(m.url)));
  const { rows, ...counts } = slowMarketListedGap({ ...row, missing: drop(row.missing), flaggedMisses: drop(row.flaggedMisses) });
  return { rows, counts, pending: young.size };
}

// Why the audit did not collect each listed URL, for the card (BRO-7756: a cited blog
// missing from the outlet registry showed as "failed=0 capped=0 flaggedOut=0").
function alertEntry(r, counts, rows) {
  const blocked = new Map((r.weIngestBlocked || []).map(x => [x.url, x.reason]));
  const tried = new Map((r.ingestResults || []).filter(x => x && !x.ok).map(x => [x.url, x.conflictReason || x.reason]));
  const missing = rows.map(m => {
    const flags = (m.dirFlags || []).map(f => f.flag).filter(Boolean);
    const why = blocked.get(m.url) || (flags.length ? `flagged ${flags.join(',')}` : null) || tried.get(m.url);
    return why ? { ...m, why: String(why).split('\n')[0].slice(0, 140) } : m;
  });
  return { showId: r.showId, title: r.title, counts, missing };
}

/**
 * BRO-10565: a row can be older than the review it lists. Another pipeline collected the NYT's
 * Fanciulla del West review a minute before the audit read its copy, and later runs carried the
 * row and alerted on a review already on the site. So drop listed links the show now holds live.
 */
function withoutCollected(row, holdsLiveUrl) {
  if (!row || !holdsLiveUrl) return row;
  const open = list => (list || []).filter(m => !(m && m.url && holdsLiveUrl(row.showId, m.url)));
  return { ...row, missing: open(row.missing), flaggedMisses: open(row.flaggedMisses) };
}

/** holdsLiveUrl(showId, url): does the show hold a review the site counts at that link now? */
function planRoundupGapAlerts(results, ingestMissing, now = Date.now(), { showById, holdsLiveUrl } = {}) {
  const alert = [];
  const resolve = [];
  for (const row of results || []) {
    // BRO-6687 (the BRO-5489 rule): judge the window from today's shows.json
    // entry, not the row. A carried row keeps the openingDate of its last audit
    // (dogstar-off-west-end-2026: row openingDate null, show opened 2026-10-31),
    // so the slow-market alert silently skipped an in-window opening.
    const s = showById && row ? showById.get(row.showId) : null;
    const r = s ? { ...row, category: s.category || row.category, openingDate: s.openingDate || row.openingDate } : row;
    const gapRow = () => withoutCollected(r, holdsLiveUrl); // reads the disk: only for rows inside a window
    const opened = r.openingDate ? Date.parse(r.openingDate) : NaN;
    const inRoundupWindow = ['broadway', 'off-broadway'].includes(r.category)
      && Number.isFinite(opened) && opened <= now && now - opened <= ROUNDUP_GAP_ALERT_DAYS * 86400000;
    // BRO-6687: off-Broadway past day 3, West End and off-West End stay in for the
    // audit's 21-day window, counting only cited rows and reverify exclusions.
    if (!inRoundupWindow && inSlowMarketWindow(r, now)) {
      const { rows, counts, pending } = persistedGap(gapRow(), SLOW_MARKET_GAP_GRACE_HOURS, SLOW_MARKET_ALERT_DAYS, now);
      if (counts.residual > 0) alert.push(alertEntry(r, counts, rows));
      else if (!pending) resolve.push(r.showId);
      continue;
    }
    if (!inRoundupWindow) continue;
    // Off-Broadway stays in the rollup past day 3, so its window closes on day 21.
    const windowDays = SLOW_MARKETS.has(r.category) ? SLOW_MARKET_ALERT_DAYS : ROUNDUP_GAP_ALERT_DAYS;
    const { rows, counts, pending } = persistedGap(gapRow(), OPENING_GAP_GRACE_HOURS, windowDays, now);
    if (counts.residual > 0) alert.push(alertEntry(r, counts, rows));
    // Resolve only on a run that actually found the roundups: a discovery miss (SERP
    // outage, Verdict fetch failure) also shows residual 0 and would close the incident,
    // so the next run's gap would file a fresh duplicate card.
    else if (!pending && (r.aggregatorArticles || []).length > 0) resolve.push(r.showId);
  }
  return { alert, resolve };
}

function computeResidualCounts(r, ingestMissing) {
  const failedIngest = (r.ingestResults || []).filter(x => !x.ok && !x.noop).length;
  const noopIngest = (r.ingestResults || []).filter(x => x.noop).length;
  const conflictIngest = (r.ingestResults || []).filter(x => x.conflict).length;
  const expectedIngest = (r.ingestResults || []).filter(x => x.expected).length;
  const unclassifiedIngest = (r.ingestResults || []).filter(x => x.unclassified).length;
  const capped = (r.ingestSkippedByCap || []).length;
  const uningested = ingestMissing ? 0 : currentRunCount(r.missing);
  const recovered = (r.recoveryResults || []).filter(x => x.recovered && !x.uncited).length;
  // confirmedNonReview rows (BRO-5500): the exclusion is the correct outcome, not a gap.
  const flaggedOut = Math.max(0, currentRunCount((r.flaggedMisses || []).filter(m => !(m && (m.confirmedNonReview || m.liveInReviews)))) - recovered);
  const residual = failedIngest + capped + uningested + flaggedOut + conflictIngest + unclassifiedIngest;
  return { residual, failedIngest, noopIngest, conflictIngest, expectedIngest, unclassifiedIngest, capped, uningested, flaggedOut, recovered };
}

module.exports = { planRoundupGapAlerts, computeResidualCounts, listedGapSince, withoutCollected, OPENING_GAP_GRACE_HOURS, SLOW_MARKET_GAP_GRACE_HOURS };
