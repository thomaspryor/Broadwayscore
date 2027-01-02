#!/usr/bin/env node
'use strict';

/**
 * verify-affiliate-links.js — link integrity probe for the affiliate revenue
 * stream (affiliate hardening plan, 2026-08-03).
 *
 * Fetches a deterministic sample of LIVE production show pages and validates
 * every rendered affiliate anchor (affiliateLink() in src/lib/affiliate-utils.ts) via
 * scripts/lib/affiliate-link-contract.js: marked with an enabled platform,
 * pointing at a todaytix.com URL whose show ID matches the page's todaytixId
 * in shows.json, rel=sponsored nofollow, present/absent according to show
 * status, and with NO tracking URL in the HTML (BRO-9845). The tracking URL
 * itself is built at click time: its publisher/campaign/program IDs are
 * checked by tests/unit/affiliate-anchor.test.mjs, and live breakage by
 * check-affiliate-health.js's click-to-Impact handoff check.
 *
 * ── CRITICAL SAFETY RULE (plan-review User-Impact finding) ─────────────────
 * This script must NEVER request a pxf.io / evyy.net / sjv.io tracking URL.
 * Those are OUR OWN Impact tracking links; automated CI hits on them are
 * self-clicks that Impact's fraud systems may flag against the account this
 * whole revenue stream depends on. Link validation is offline parsing only;
 * the optional destination spot-check requests the DECODED todaytix.com URL
 * directly (no Impact involvement).
 *
 * Destination checks are best-effort: TodayTix may bot-block CI, so a block
 * reads as SKIP (never PASS — scraper memory: challenge pages return 200).
 * Nothing reads data/audit/affiliate-link-probe.json yet; a skip streak is
 * visible only in that file and the run logs. (This header used to claim
 * check-affiliate-health watched it; it never did. BRO-4951.)
 *
 * Runs: locally any time (node scripts/verify-affiliate-links.js), and weekly
 * in its own workflow, affiliate-link-integrity.yml (split from
 * weekly-affiliate-report.yml, BRO-4951, so its failure cannot block or
 * recolour the Monday report email). A probe that fails or stops running
 * shows in the daily digest via scripts/lib/health-digest-crons.js.
 *
 * Usage:
 *   node scripts/verify-affiliate-links.js [--json] [--skip-destinations]
 *   node scripts/verify-affiliate-links.js --base=http://localhost:3000
 */

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help');
// hygiene-help-flag-ok: the fetch the auditor flags is inside fetchPage()'s
// DEFINITION (declared before main for readability) — nothing risky executes
// at module load; main() checks hasHelpFlag first (line ~196) before any work.
const { PLATFORMS, extractImpactLinks, extractAffiliateAnchors, extractUnmarkedTicketAnchors } = require('./lib/affiliate-link-contract');

const REPO_ROOT = path.join(__dirname, '..');
const RESULT_PATH = path.join(REPO_ROOT, 'data', 'audit', 'affiliate-link-probe.json');
const DEFAULT_BASE = 'https://broadwayscorecard.com';
const MAX_PAGES = 8;
const MAX_DESTINATION_CHECKS = 3;
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36';

const USAGE = `verify-affiliate-links.js — validate rendered affiliate links on prod pages

Options:
  --base=URL            Site base (default ${DEFAULT_BASE})
  --json                Machine-readable output
  --skip-destinations   Skip the TodayTix destination spot-checks
  --dry-run             Don't write ${path.relative(REPO_ROOT, RESULT_PATH)}
  --help                This message

NEVER requests pxf.io/evyy.net/sjv.io tracking URLs (self-click fraud risk) —
destination checks hit the decoded todaytix.com URL only.`;

function loadShows() {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'data', 'shows.json'), 'utf8'));
  return Array.isArray(raw) ? raw : raw.shows || [];
}

function ticketUrls(show) {
  const urls = [];
  for (const t of show.ticketLinks || []) if (t && t.url) urls.push(String(t.url));
  if (show.todaytixUrl) urls.push(String(show.todaytixUrl));
  return urls;
}

function hasTodaytix(show) {
  return Boolean(show.todaytixId) || ticketUrls(show).some((u) => u.includes('todaytix.com'));
}

/**
 * Deterministic page sample: top-listed open Broadway shows (highest traffic,
 * where a broken link is most expensive), one WE, one OB, one closed show
 * (must NOT render buy links), sorted by id for stable selection.
 */
function selectSample(shows) {
  const withTT = shows.filter(hasTodaytix);
  const openOf = (pred) =>
    withTT
      .filter((s) => s.status === 'open' && pred(s))
      .sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const broadway = openOf((s) => (s.category || s.market) === 'broadway').slice(0, 2);
  const westEnd = openOf((s) => (s.category || s.market) === 'west-end').slice(0, 1);
  const offBroadway = openOf((s) => (s.category || s.market) === 'off-broadway').slice(0, 1);
  const closed = withTT
    .filter((s) => s.status === 'closed' && s.closingDate)
    .sort((a, b) => String(b.closingDate).localeCompare(String(a.closingDate)))
    .slice(0, 1);
  const sample = [...broadway, ...westEnd, ...offBroadway, ...closed].slice(0, MAX_PAGES);
  return sample.map((s) => ({
    id: s.id,
    slug: s.slug || s.id,
    status: s.status,
    todaytixId: s.todaytixId || null,
    expectLinks: s.status === 'open',
  }));
}

async function fetchPage(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
    redirect: 'follow',
    signal: AbortSignal.timeout(20000),
  });
  return { status: res.status, finalUrl: res.url, html: res.ok ? await res.text() : '' };
}

function isTodayTixUrl(href) {
  try {
    return /(^|\.)todaytix\.com$/i.test(new URL(href).hostname);
  } catch {
    return false;
  }
}

function checkPage(page, html) {
  const problems = [];
  // Tracking URLs belong on the anchor only once a person interacts with it.
  // One in the HTML is an open invitation to crawlers, which opened them by the
  // hundred and swamped Impact's click count (BRO-9845).
  const exposed = extractImpactLinks(html);
  if (exposed.length) {
    problems.push(`${exposed.length} tracking URL(s) exposed in the page HTML; render affiliateLink()'s plain URL (${exposed[0].slice(0, 120)})`);
  }
  const unmarked = extractUnmarkedTicketAnchors(html);
  if (unmarked.length) {
    problems.push(`${unmarked.length} TodayTix ticket link(s) bypass affiliateLink(), so clicks earn nothing and go uncounted (${unmarked[0].slice(0, 120)})`);
  }
  const anchors = extractAffiliateAnchors(html);
  if (page.expectLinks && anchors.length === 0) {
    // Ticket buttons are server-rendered, so none in the HTML is a real loss.
    // Say which kind: the button, or the data behind it.
    problems.push(/todaytix\.com/.test(html)
      ? 'open TodayTix-linked show renders no affiliate ticket button, though its TodayTix data is on the page'
      : 'open TodayTix-linked show renders no affiliate links AND no todaytix.com reference — ticket data missing from page');
  }
  if (!page.expectLinks && anchors.length > 0) {
    problems.push(`${page.status} show still renders ${anchors.length} affiliate link(s)`);
  }
  const destinations = [];
  for (const { platform, href, rel } of anchors) {
    if (!PLATFORMS[platform]?.enabled) {
      problems.push(`link marked with unknown or disabled platform "${platform}": ${href.slice(0, 120)}`);
      continue;
    }
    if (!/\bsponsored\b/.test(rel) || !/\bnofollow\b/.test(rel)) {
      problems.push(`${platform}: rel is missing sponsored/nofollow (${href.slice(0, 120)})`);
    }
    if (!href.startsWith('https://')) {
      problems.push(`${platform}: destination is not https (${href.slice(0, 120)})`);
      continue;
    }
    if (platform === 'TodayTix') {
      // By hostname, not substring: a tracking URL also contains todaytix.com,
      // and anything collected below gets fetched (see the safety rule above).
      if (!isTodayTixUrl(href)) {
        problems.push(`TodayTix link destination is not todaytix.com: ${href.slice(0, 120)}`);
      } else if (page.todaytixId) {
        // Deep links carry the show id either as /shows/{id}-slug or ?showId={id}.
        const idMatch = href.match(/[?&]showId=(\d+)/) || href.match(/\/shows\/(\d+)-/);
        if (idMatch && String(idMatch[1]) !== String(page.todaytixId)) {
          problems.push(`TodayTix destination showId ${idMatch[1]} != shows.json todaytixId ${page.todaytixId}: ${href.slice(0, 140)}`);
        }
        if (idMatch) destinations.push(href);
      }
    }
  }
  return { linksFound: anchors.length, problems, destinations };
}

/**
 * Do live pages print a tracking URL? Used by check-affiliate-health.js to tell a leak from old links
 * being opened again. `genuine` means the HTML is really our page: a 200 whose ticket links carry our marker, or,
 * for the other kinds of page (not all sell tickets), a 200 titled as ours. tests/unit/affiliate-anchor.test.mjs
 * separately refuses any source file that could print one.
 * @returns {Promise<Array<{url:string, genuine:boolean, trackingUrls:number}>>}
 */
const EXPOSURE_PAGES = ['/', '/lotteries', '/rush', '/west-end', '/off-broadway', '/guides'];
async function probeTrackingExposure({ base = DEFAULT_BASE, fetchHtml = fetchPage, shows = loadShows() } = {}) {
  const urls = selectSample(shows).filter((p) => p.expectLinks).map((p) => `${base}/show/${p.slug}`);
  urls.push(`${base}/discount-tickets`);
  const other = new Set(EXPOSURE_PAGES.map((p) => `${base}${p}`));
  return Promise.all([...urls, ...other].map(async (url) => {
    try {
      const { status, html } = await fetchHtml(url);
      return { url, genuine: status === 200 && (other.has(url) ? /<title>[^<]*Scorecard/i.test(html) : extractAffiliateAnchors(html).length > 0), trackingUrls: extractImpactLinks(html).length };
    } catch {
      return { url, genuine: false, trackingUrls: 0 };
    }
  }));
}

/**
 * Destination spot-check — DECODED todaytix.com URLs only (see safety rule).
 * verdicts: ok | broken (404/homepage-redirect) | skipped (bot-block/timeout)
 */
async function checkDestination(dest) {
  try {
    const res = await fetch(dest, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 404 || res.status === 410) return { dest, verdict: 'broken', detail: `HTTP ${res.status}` };
    const finalPath = new URL(res.url).pathname;
    if (res.ok && (finalPath === '/' || finalPath === '')) {
      return { dest, verdict: 'broken', detail: 'redirected to TodayTix homepage (dead deep link)' };
    }
    if (res.status === 403 || res.status === 429 || res.status === 503) {
      return { dest, verdict: 'skipped', detail: `bot-blocked (HTTP ${res.status})` };
    }
    return { dest, verdict: res.ok ? 'ok' : 'skipped', detail: `HTTP ${res.status}` };
  } catch (err) {
    return { dest, verdict: 'skipped', detail: err.message };
  }
}

async function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log(USAGE);
    return 0;
  }
  const argv = process.argv.slice(2);
  const base = (argv.find((a) => a.startsWith('--base=')) || `--base=${DEFAULT_BASE}`).slice(7).replace(/\/$/, '');
  const json = argv.includes('--json');
  const skipDest = argv.includes('--skip-destinations');
  const dryRun = argv.includes('--dry-run');

  const shows = loadShows();
  const sample = selectSample(shows);
  if (sample.length === 0) {
    console.error('No sample pages selected — shows.json has no TodayTix-linked shows?');
    return 1;
  }

  const results = [];
  const allDest = [];
  for (const page of sample) {
    const url = `${base}/show/${page.slug}`;
    try {
      const { status, html } = await fetchPage(url);
      if (status !== 200) {
        results.push({ ...page, url, verdict: 'error', problems: [`page fetch HTTP ${status}`], linksFound: 0 });
        continue;
      }
      const check = checkPage(page, html);
      results.push({ ...page, url, verdict: check.problems.length ? 'fail' : 'pass', ...check });
      allDest.push(...check.destinations);
    } catch (err) {
      results.push({ ...page, url, verdict: 'error', problems: [err.message], linksFound: 0 });
    }
  }

  let destChecks = [];
  if (!skipDest) {
    const targets = [...new Set(allDest)].slice(0, MAX_DESTINATION_CHECKS);
    for (const dest of targets) destChecks.push(await checkDestination(dest));
  }

  const failed = results.filter((r) => r.verdict === 'fail' || r.verdict === 'error');
  const brokenDest = destChecks.filter((d) => d.verdict === 'broken');
  const skippedDest = destChecks.filter((d) => d.verdict === 'skipped');
  const summary = {
    base,
    pagesChecked: results.length,
    pagesFailed: failed.length,
    destinationsChecked: destChecks.length,
    destinationsBroken: brokenDest.length,
    destinationsSkipped: skippedDest.length,
    allDestinationsSkipped: destChecks.length > 0 && skippedDest.length === destChecks.length,
    results,
    destChecks,
    updatedAt: new Date().toISOString(),
  };

  if (json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    for (const r of results) {
      const icon = r.verdict === 'pass' ? '✅' : '🔴';
      console.log(`${icon} ${r.slug.padEnd(45)} ${r.status.padEnd(9)} links=${r.linksFound}${r.problems && r.problems.length ? ' — ' + r.problems.join(' | ') : ''}`);
    }
    for (const d of destChecks) {
      const icon = d.verdict === 'ok' ? '✅' : d.verdict === 'broken' ? '🔴' : '⏭️';
      console.log(`${icon} dest ${d.verdict.padEnd(8)} ${d.detail.padEnd(40)} ${d.dest.slice(0, 100)}`);
    }
  }

  if (!dryRun) {
    fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });
    fs.writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2) + '\n');
  }

  const hasFailure = failed.length > 0 || brokenDest.length > 0;
  if (hasFailure && !dryRun && process.env.CI) {
    // Failure IS actionable (broken revenue links) — route through the router,
    // never a raw email. Cooldown keeps a broken week from double-alerting
    // across the weekly run + any manual replays.
    const { routeAlert } = require('./lib/owner-alert-router');
    await routeAlert({
      conditionKey: 'affiliate:link-integrity',
      title: `Affiliate link integrity: ${failed.length} page(s) / ${brokenDest.length} destination(s) broken`,
      description:
        `verify-affiliate-links.js found problems on live production pages:\n` +
        failed.map((r) => `- ${r.slug}: ${(r.problems || []).join('; ')}`).join('\n') +
        brokenDest.map((d) => `\n- destination: ${d.detail} — ${d.dest}`).join('') +
        `\n\nEvery broken link is revenue leaking. Replay locally: node scripts/verify-affiliate-links.js`,
      hint: 'Compare the rendered link against src/config/affiliate-platforms.json; if the destination is dead, check fix-todaytix-links.yml output for the show.',
      severity: 'error',
      disposition: 'digest',
      cooldownHours: 72,
    });
  }

  console.log(`\n${failed.length} page failure(s), ${brokenDest.length} broken destination(s), ${skippedDest.length} skipped.`);
  // Exit non-zero on real failures so affiliate-link-integrity.yml goes red
  // (its own workflow since BRO-4951, so it cannot affect the report email).
  return hasFailure ? 1 : 0;
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error('verify-affiliate-links failed:', err.stack || err.message);
      process.exit(1);
    }
  );
}

module.exports = { selectSample, checkPage, probeTrackingExposure };
