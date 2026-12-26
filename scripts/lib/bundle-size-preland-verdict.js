#!/usr/bin/env node
'use strict';
// BRO-9137: the page-size cap rule and the pre-land verdict, in one place.
//
// Five "Bundle Size Check is red on main" incidents (BRO-7830, BRO-8416,
// BRO-9120, the Dec 11 BRO-9240 regression, BRO-9628). land.yml measured the
// rebased tree before landing from 2026-12-10, but only as a warning: on
// 2026-12-19 it printed "/my-shows: 332.2kB exceeds 330kB absolute cap" for
// land/bro-9614-four-designs (run 50494473527) and the land went through,
// leaving main red for two days. Now a cap breach refuses the land.
//
// Main already red (its alert ledger shows Bundle Size Check firing): the
// breach is likely inherited, and refusing every site land would also block
// the fix. Then only a jump of MAIN_RED_GRACE_KB+ over the cap refuses (the
// Dec 11 BRO-9240 regression, 2168kB, hid behind an open card for 35h).
const MAIN_RED_GRACE_KB = 25;

// Fail open: no report (build crash, timeout, cancelled job) or an unreadable
// one is `allow`. check-performance.yml on main stays the backstop for those
// and for merge-train combinations, which are measured one branch at a time.
const fs = require('fs');

/** Pages over the cap, heaviest first. exemptRe pages (internal tools) never count. */
function findCapBreaches(pages, cap, exemptRe) {
  return Object.entries(pages || {})
    .filter(([page, size]) => typeof size === 'number' && size > cap && !(exemptRe && exemptRe.test(page)))
    .map(([page, size]) => ({ page, size }))
    .sort((a, b) => b.size - a.size);
}

// check-performance.yml routes `bundle-size-red` on every red main run and
// resolves it on every green one, so an open entry seen this week means main
// is red now. Read directly (not check-alert-condition-absent.js: its
// dependency graph reads owner-alert secrets the land step does not carry).
const MAIN_RED_CONDITION = 'workflow-alert:bundle-size-red-on-main';
const MAIN_RED_MAX_AGE_H = 168;

/** @returns {boolean} true only when the ledger says Bundle Size Check is red on main now. */
function isMainBundleRed(ledgerText, now = Date.now()) {
  let ledger;
  try { ledger = JSON.parse(ledgerText); } catch { return false; }
  const e = ledger && ledger.conditions && ledger.conditions[MAIN_RED_CONDITION];
  if (!e || e.status === 'resolved') return false;
  const seen = Date.parse(e.lastSeen);
  return Number.isFinite(seen) && now - seen <= MAIN_RED_MAX_AGE_H * 3600e3;
}

/**
 * @param {string|null} reportText contents of check-bundle-size.js --report-json, or null if absent
 * @param {{mainRed?: boolean}} [opts] mainRed: Bundle Size Check is already red on main
 * @returns {{verdict: 'pass'|'refuse'|'allow', reason: string}}
 */
function decidePrelandVerdict(reportText, { mainRed = false } = {}) {
  if (reportText == null || String(reportText).trim() === '') {
    return { verdict: 'allow', reason: 'no bundle-size report (the check crashed, timed out or did not run); not judged' };
  }
  let report;
  try { report = JSON.parse(reportText); } catch {
    return { verdict: 'allow', reason: 'bundle-size report is not valid JSON; not judged' };
  }
  if (!report || !Array.isArray(report.capBreaches) || typeof report.cap !== 'number') {
    return { verdict: 'allow', reason: 'bundle-size report has no capBreaches/cap; not judged' };
  }
  if (report.capBreaches.length === 0) {
    return { verdict: 'pass', reason: `every page is under the ${report.cap}kB first-load JS cap` };
  }
  const list = report.capBreaches.map((b) => `${b.page} ${b.size}kB`).join(', ');
  if (mainRed) {
    const big = report.capBreaches.filter((b) => b.size > report.cap + MAIN_RED_GRACE_KB);
    if (big.length === 0) {
      return { verdict: 'allow', reason: `over the ${report.cap}kB first-load JS cap (${list}), but Bundle Size Check is already red on main, so the breach may be inherited; not refused` };
    }
    return { verdict: 'refuse', reason: `more than ${MAIN_RED_GRACE_KB}kB over the ${report.cap}kB first-load JS cap while main is already red: ${big.map((b) => `${b.page} ${b.size}kB`).join(', ')}` };
  }
  return { verdict: 'refuse', reason: `over the ${report.cap}kB first-load JS cap: ${list}` };
}

if (require.main === module) {
  const i = process.argv.indexOf('--report');
  const file = i > -1 ? process.argv[i + 1] : null;
  let text = null;
  if (file) { try { text = fs.readFileSync(file, 'utf8'); } catch { text = null; } }
  const j = process.argv.indexOf('--ledger');
  let mainRed = false;
  if (j > -1) { try { mainRed = isMainBundleRed(fs.readFileSync(process.argv[j + 1], 'utf8')); } catch { mainRed = false; } }
  if (mainRed) console.error('Bundle Size Check is already red on main (alert ledger)');
  const { verdict, reason } = decidePrelandVerdict(text, { mainRed });
  // One line each, safe for $GITHUB_OUTPUT.
  console.log(`verdict=${verdict}`);
  console.log(`reason=${reason.replace(/[\r\n]+/g, ' ')}`);
}

module.exports = { findCapBreaches, decidePrelandVerdict, isMainBundleRed, MAIN_RED_GRACE_KB };
