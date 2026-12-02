#!/usr/bin/env node
/**
 * Enrich shows.json with SeatPlan ticket links for active London shows.
 *
 * SeatPlan URLs follow a predictable pattern: seatplan.com/london/{slug}-tickets/
 * We construct candidate slugs, fetch the page, and add the link only when the
 * page's event data names our venue (scripts/lib/seatplan-page.js, BRO-8684).
 * Existing SeatPlan links are re-checked each run and removed on proof they
 * sell another production.
 *
 * Usage:
 *   node scripts/enrich-seatplan-links.js [--dry-run] [--show SLUG]
 */

const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');
const { buildLondonSlugVariants } = require('./lib/show-matching');
const { loadShows, saveShows } = require('./lib/shows-write-guard');
const { seatplanPageMatches } = require('./lib/seatplan-page');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `enrich-seatplan-links.js — Add venue-checked SeatPlan ticket links to active London shows; remove wrong ones.

Usage:
  node scripts/enrich-seatplan-links.js [options]
  node scripts/enrich-seatplan-links.js --help, -h    print this usage and exit
`;
const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const DRY_RUN = process.argv.includes('--dry-run');
const SINGLE_SHOW = (() => {
  const idx = process.argv.indexOf('--show');
  return idx >= 0 ? process.argv[idx + 1] : null;
})();

// Manual overrides for shows whose SeatPlan slug doesn't match titleToSlug()
const SEATPLAN_OVERRIDES = {
  'Paddington The Musical': 'paddington-musical',
  'Cabaret at the Kit Kat Club': 'cabaret',
  'The Hunger Games On Stage': 'hunger-games-on-stage',
  'SIX the Musical': 'six',
  'Harry Potter And The Cursed Child: Both Parts': 'harry-potter-and-the-cursed-child',
};

function titleToSlug(title) {
  return title
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .trim();
}

function buildSeatplanUrls(title) {
  if (SEATPLAN_OVERRIDES[title]) {
    return [`https://seatplan.com/london/${SEATPLAN_OVERRIDES[title]}-tickets/`];
  }
  return buildLondonSlugVariants(title, titleToSlug)
    .map(s => `https://seatplan.com/london/${s}-tickets/`);
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const statusCounts = {};
// SeatPlan's bot wall answers a burst with 202/405 (seen 2026-12-02: 304 of
// 429 requests at 200ms spacing), never 404, so a blocked page never counts
// as gone. Pace requests, back off once, then stop early rather than hammer.
// Status 0 (timeout, reset) counts too, so a slow or dead host also trips the stop.
const BLOCKED = new Set([0, 202, 403, 405, 429]);
const GAP_MS = 1500;
const BUDGET_MIN = Number(process.env.SEATPLAN_BUDGET_MIN) || 8;
let blockedRun = 0, backedOff = false, gaveUp = false;
let startedAt = Date.now();
const outOfTime = () => gaveUp || Date.now() - startedAt > BUDGET_MIN * 60000;
async function fetchSeatplan(url) {
  if (gaveUp) return { status: -1, body: '' };
  await sleep(GAP_MS);
  const r = await fetchSeatplanRaw(url);
  statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
  if (!BLOCKED.has(r.status)) { blockedRun = 0; return r; }
  if (++blockedRun < 5) return r;
  if (!backedOff) {
    backedOff = true; blockedRun = 0;
    console.log('  (SeatPlan is throttling: pausing 90s)');
    await sleep(90000);
    return fetchSeatplan(url);
  }
  gaveUp = true;
  console.log('  (SeatPlan still throttling: stopping early; unchecked shows keep their links and retry next run)');
  return r;
}
function fetchSeatplanRaw(url) {
  return new Promise(resolve => {
    const req = https.get(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      timeout: 15000,
    }, res => {
      if (res.statusCode !== 200) { res.resume(); resolve({ status: res.statusCode, body: '' }); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { if (body.length < 3_000_000) body += c; });
      res.on('end', () => resolve({ status: 200, body }));
      res.on('error', () => resolve({ status: 0, body: '' }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: '' }); });
  });
}

function isLondonMarket(category) {
  return category === 'west-end' || category === 'off-west-end';
}

const ACTIVE = new Set(['open', 'previews', 'upcoming']);
// Verdicts that prove an existing link sells something else. 'no-event'
// (a bot page, a changed page layout, JSON-LD we can't parse) and 'no-venue'
// (our row has no venue) prove nothing, so they keep the link and are logged.
// 'ended' waits ENDED_GRACE_DAYS in case SeatPlan is slow to post new dates.
const ENDED_GRACE_DAYS = 14;
const removes = v => v.reason === 'wrong-venue' || (v.reason === 'ended' && v.daysPastEnd > ENDED_GRACE_DAYS);
const venueText = s => (s.venue && typeof s.venue === 'object' ? s.venue.name : s.venue) || '?';

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log(`SeatPlan Link Enrichment ${DRY_RUN ? '(DRY RUN)' : ''}`);
  console.log('='.repeat(60));

  startedAt = Date.now();
  const showsData = loadShows();
  const shows = showsData.shows;
  const today = new Date().toISOString().slice(0, 10);
  const hasSeatplan = s => (s.ticketLinks || []).some(l => l.platform === 'SeatPlan');

  let pool;
  if (SINGLE_SHOW) {
    const show = shows.find(s => s.id === SINGLE_SHOW || s.slug === SINGLE_SHOW);
    if (!show) { console.error(`Show not found: ${SINGLE_SHOW}`); process.exit(1); }
    pool = [show];
  } else {
    pool = shows.filter(s => ACTIVE.has(s.status) && isLondonMarket(s.category));
  }

  // 1. Re-check links we already show (BRO-8684: the old title-only guess put
  //    other productions' pages live). Remove only on proof: the page is gone
  //    (404/410) or it names another venue, has no event, or its run ended.
  //    The time budget covers this pass too; unchecked links are kept.
  let removed = 0, kept = 0, unchecked = 0;
  const removedIds = new Set();
  const existing = pool.filter(hasSeatplan);
  console.log(`Re-checking ${existing.length} existing SeatPlan link(s)\n`);
  for (const show of existing) {
    const link = show.ticketLinks.find(l => l.platform === 'SeatPlan');
    if (!link.url || outOfTime()) { unchecked++; continue; }
    const { status, body } = await fetchSeatplan(link.url);
    if (status === -1) { unchecked++; continue; }
    let reason = null;
    if (status === 404 || status === 410) reason = `page gone (${status})`;
    else if (status === 200) {
      const v = seatplanPageMatches(body, show, today);
      const where = `SeatPlan: ${v.venues.join(' / ') || 'none'}; ours: ${venueText(show)}`;
      if (removes(v)) reason = `${v.reason}${v.daysPastEnd ? ` ${v.daysPastEnd}d ago` : ''} (${where})`;
      else if (!v.ok) console.log(`  KEEP (unsure, ${v.reason}${v.daysPastEnd != null ? ` ${v.daysPastEnd}d ago` : ''}): ${show.id} → ${link.url} (${where})`);
    }
    if (reason) {
      console.log(`  REMOVE: ${show.id} → ${link.url}: ${reason}`);
      if (!DRY_RUN) show.ticketLinks = show.ticketLinks.filter(l => l.platform !== 'SeatPlan');
      removedIds.add(show.id);
      removed++;
    } else kept++;
  }

  // 2. Look for links on shows without one. Accept a guessed URL only when
  //    the page's own event data names our venue and the run hasn't ended.
  // Open shows first: the step shares fix-platform-ticket-links.yml's 25-minute
  // job with other steps, so lookups stop at a time budget and the rest wait a week.
  // Within each group the order rotates monthly (hash of id + month): SeatPlan
  // throttles a run after ~130 requests, so a fixed order re-checked the same
  // pageless shows first every month and never reached the tail.
  const month = today.slice(0, 7);
  const spin = s => crypto.createHash('md5').update(`${s.id}|${month}`).digest('hex');
  const rank = s => (s.status === 'upcoming' ? 1 : 0);
  // A show whose link was just removed is not re-guessed this run (same in a
  // dry run, so its output matches a real run).
  const candidates = pool.filter(s => !hasSeatplan(s) && !removedIds.has(s.id)).sort((a, b) => rank(a) - rank(b) || (spin(a) < spin(b) ? -1 : 1));
  console.log(`\nCandidates: ${candidates.length} London shows without a SeatPlan link (budget ${BUDGET_MIN} min)\n`);

  let added = 0, notFound = 0, refused = 0;
  let skipped = 0;
  for (const show of candidates) {
    if (outOfTime()) { skipped++; continue; }
    let foundUrl = null, cutShort = false;
    const refusals = [];
    for (const url of buildSeatplanUrls(show.title)) {
      if (outOfTime()) { cutShort = true; break; }
      const { status, body } = await fetchSeatplan(url);
      if (status === -1) { cutShort = true; break; }
      if (status !== 200) continue;
      const v = seatplanPageMatches(body, show, today);
      if (v.ok) { foundUrl = url; break; }
      refusals.push(`${url} ${v.reason} (${v.venues.join(' / ') || 'no venue'})`);
    }

    if (foundUrl) {
      console.log(`  ADD: ${show.title} → ${foundUrl}`);
      if (!DRY_RUN) {
        if (!show.ticketLinks) show.ticketLinks = [];
        show.ticketLinks.push({ platform: 'SeatPlan', url: foundUrl });
      }
      added++;
    } else if (refusals.length) {
      console.log(`  REFUSE: ${show.title} @ ${venueText(show)}: ${refusals.join('; ')}`);
      refused++;
    } else if (cutShort) {
      skipped++;
    } else {
      notFound++;
    }
  }

  if (!DRY_RUN && (added > 0 || removed > 0)) {
    saveShows(showsData);
  }

  console.log(`\n${'='.repeat(60)}`);
  console.log(`Existing: kept ${kept}, removed ${removed}, not reached ${unchecked} | New: added ${added}, refused (other production) ${refused}, no page ${notFound}, not reached ${skipped}`);
  console.log(`SeatPlan HTTP statuses: ${JSON.stringify(statusCounts)}${gaveUp ? ' (stopped early: throttled)' : ''}`);
  if (DRY_RUN) console.log('(DRY RUN — nothing saved)');
}

main().catch(err => { console.error('Fatal:', err); process.exit(1); });
