#!/usr/bin/env node
/**
 * Show Status Updater (Broadway, Off-Broadway, West End)
 *
 * Conservative status updates:
 * 1. Only marks shows as closed if closing date passed 7+ days ago
 *    (grace period allows time to catch extensions)
 * 2. Checks for previews → open transitions based on opening date
 * 3. Refreshes West End closing dates from TodayTix API (catches extensions)
 * 4. Does NOT make assumptions from ticket availability
 *
 * This is intentionally conservative to avoid false positives.
 * Closing dates should be discovered via audit-closing-dates.js
 *
 * Usage: node scripts/update-show-status.js [--dry-run]
 */

const fs = require('fs');
const { isShowScoreStatusEligible } = require('./lib/showscore-status-eligibility');
const path = require('path');
const https = require('https');
const { extractStatusFromHtml } = require('./lib/show-score-status');
const { shouldTrustShowScoreClosed } = require('./lib/showscore-closure-guard');
const { writeClosingDate, canWriteClosingDate } = require('./lib/closing-date-guard');
const { isTodayTixBookingHorizon } = require('./lib/closing-date-evidence');
const { hasBookableEvidence, buildBlockedReopenRecord, formatBlockedReopensSummary } = require('./lib/todaytix-reopen-guard');
const { isSeparateReturnRun, latestRow, listingStartOf, postponedDates } = require('./lib/separate-return-run');
const { titleKeyLoose } = require('./lib/theatermania-ob');
const { countByShow, isStuckInPreviews, reviewsPredateRun, openingDateStillAhead, openSignalFromReviews, openSignalFromDiscovery, openingDateCorrectionFromCluster, openingDateCorrectionFromRoundup, chooseOpeningDateBackfill, estimatePressNight, dayOutletsFromDiscoveredReviews, openingDateFixForOpenShow, REVIEW_DERIVED_SOURCES } = require('./lib/opening-signal');
const { previewsFallbackOpening, PREVIEWS_FALLBACK_GRACE_DAYS } = require('./lib/opening-date-fallback');
const { openingDateSourceHint } = require('./lib/opening-date-sources');
const { decideAnnouncedPromotion, blockAnnouncedCatchUp, typeForListedShow } = require('./lib/announced-promotion');
const { decidePrematurePreviews } = require('./lib/premature-previews');
const showsWriteGuard = require('./lib/shows-write-guard');
const { isOtherTheaterListing } = require('./lib/todaytix-untagged-match');
const { findTicketIdentityHolder, titleMatchBelongsToOtherRow, liveRowHoldingListing } = require('./lib/show-duplicate-detection');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `update-show-status.js — Show Status Updater (Broadway, Off-Broadway, West End).

Usage:
  node scripts/update-show-status.js [options]
  node scripts/update-show-status.js --help, -h    print this usage and exit
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const REVIEWS_FILE = path.join(__dirname, '..', 'data', 'reviews.json');
const REVIEW_TEXTS_DIR = path.join(__dirname, '..', 'data', 'review-texts');

/**
 * Read a show's DISCOVERED review files (data/review-texts/{showId}/).
 *
 * Only called for shows that reached Check 2d without a signal — a handful of
 * pre-open shows per run — so the directory read is not a hot path. Returns []
 * when the show has no directory, which simply raises no discovery signal.
 */
const discoveredCache = new Map();
function loadDiscoveredReviews(showId) {
  if (!discoveredCache.has(showId)) discoveredCache.set(showId, readDiscoveredReviews(showId));
  return discoveredCache.get(showId);
}
let warnedNoReviewTexts = false;
function readDiscoveredReviews(showId) {
  if (!warnedNoReviewTexts && !fs.existsSync(REVIEW_TEXTS_DIR)) {
    warnedNoReviewTexts = true;
    console.log('::warning::data/review-texts is missing: review-based opening checks are skipped (BRO-10381)');
  }
  const dir = path.join(REVIEW_TEXTS_DIR, showId);
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith('.json')) continue;
    try {
      out.push(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
    } catch {
      // Unparseable files are the contamination audit's problem, not ours.
    }
  }
  return out;
}
const OUTLET_REGISTRY_FILE = path.join(__dirname, '..', 'data', 'outlet-registry.json');
const URLS_FILE = path.join(__dirname, '..', 'data', 'show-score-urls.json');
const ARCHIVE_DIR = path.join(__dirname, '..', 'data', 'aggregator-archive', 'show-score');
const dryRun = process.argv.includes('--dry-run');
const includeShowScore = process.argv.includes('--include-showscore');

// Grace period in days - don't auto-close until this many days after closing date
// This gives time for the audit-closing-dates script to catch extensions
// Override with --grace-period=N for launch prep (e.g., --grace-period=0)
const gracePeriodArg = process.argv.find(a => a.startsWith('--grace-period='));
const CLOSING_GRACE_PERIOD_DAYS = gracePeriodArg ? parseInt(gracePeriodArg.split('=')[1], 10) : 7;

function loadShows() {
  const data = showsWriteGuard.loadShows();
  return data;
}

function saveShows(data) {
  if (!data._meta) data._meta = {};
  data._meta.lastUpdated = new Date().toISOString();
  showsWriteGuard.saveShows(data);
}

function isDatePassed(dateStr) {
  if (!dateStr) return false;
  const date = new Date(dateStr);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  date.setHours(0, 0, 0, 0);
  return date < today;
}

function isDatePassedByDays(dateStr, days) {
  if (!dateStr) return false;
  const date = new Date(dateStr);
  const threshold = new Date();
  threshold.setHours(0, 0, 0, 0);
  threshold.setDate(threshold.getDate() - days);
  date.setHours(0, 0, 0, 0);
  return date < threshold;
}

function isDateReached(dateStr) {
  if (!dateStr) return false;
  const date = new Date(dateStr);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  date.setHours(0, 0, 0, 0);
  return date <= today;
}

// ── TodayTix API for West End date refresh ──

function fetchTodayTixPage(location, offset = 0, limit = 100) {
  const url = `https://api.todaytix.com/api/v2/shows?location=${location}&limit=${limit}&offset=${offset}`;
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 15000 }, (response) => {
      if (response.statusCode !== 200) {
        reject(new Error(`TodayTix API HTTP ${response.statusCode}`));
        return;
      }
      let body = '';
      response.on('data', chunk => body += chunk);
      response.on('error', reject);
      response.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('TodayTix JSON parse error')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

async function fetchAllTodayTixShows(location) {
  const allShows = [];
  let offset = 0;
  const limit = 100;
  while (true) {
    const result = await fetchTodayTixPage(location, offset, limit);
    const shows = result.data || [];
    allShows.push(...shows);
    if (shows.length < limit) break;
    offset += limit;
  }
  return allShows;
}

function showCategory(show) {
  return show.category || 'broadway';
}

/** Move an upcoming run whose dates were put back (see postponedDates), before its old date turns it "open". */
function applyPostponement(shows, ttShow, loc, updates) {
  const today = new Date().toISOString().slice(0, 10);
  for (const show of shows) {
    if (!show.todaytixId || String(show.todaytixId) !== String(ttShow.id) || !loc.categories.has(showCategory(show))) continue;
    // TodayTix recycles ids: another title on ours says nothing about our dates.
    if (titleKeyLoose(show.title) !== titleKeyLoose(ttShow.displayName || ttShow.name)) continue;
    const next = postponedDates(show, ttShow, today);
    if (!next || !canWriteClosingDate(show)) continue;
    const from = { previewsStartDate: show.previewsStartDate || 'none', closingDate: show.closingDate };
    console.log(`  📅 ${show.title}: postponed, now ${next.previewsStartDate} to ${next.closingDate || 'open-ended'} (was ${from.previewsStartDate} to ${from.closingDate})`);
    updates.push({
      id: show.id,
      title: show.title,
      changes: {
        previewsStartDate: { from: from.previewsStartDate, to: next.previewsStartDate },
        closingDate: { from: from.closingDate, to: next.closingDate || 'none' },
        note: `Run postponed before its first performance (TodayTix ${loc.label})`,
      },
    });
    if (dryRun) continue;
    writeClosingDate(show, next.closingDate, `TodayTix (${loc.label}): run postponed`, { recordExtension: false });
    show.previewsStartDate = next.previewsStartDate;
    show.openingDate = null; // the old press night went with the old dates
    show.openingDateSource = null;
  }
}

/**
 * Refresh closing dates for all markets from TodayTix API.
 * Also detects wrongly-closed shows that TodayTix still lists as active.
 */
async function refreshTodayTixDates(data, updates, opts = {}) {
  const fetchShows = opts.fetchShows || fetchAllTodayTixShows;
  console.log('\n--- TodayTix Date Refresh ---');

  // Track IDs of shows reopened by TodayTix so the main closing loop
  // doesn't immediately re-close them in the same run
  const reopenedIds = new Set();

  // TodayTix location 2 covers all London venues, not just SOLT West End houses.
  // Must include 'off-west-end' or fringe/subsidised shows (Bridge Theatre, Young Vic,
  // Donmar, Almeida, Park, etc.) never get closing-date extensions refreshed and
  // eventually cascade to status=closed once the stale date passes the grace period.
  const locations = [
    { id: 2, label: 'London (West End + Off-West End)', categories: new Set(['west-end', 'off-west-end']) },
    { id: 1, label: 'NYC (Broadway/OB)', categories: new Set(['broadway', 'off-broadway']) },
  ];

  // Build per-category maps to prevent cross-market title collisions
  // Key: category → { byTodayTixId, byTitle }
  const catMaps = {};
  for (const loc of locations) {
    for (const cat of loc.categories) {
      catMaps[cat] = { byTodayTixId: {}, byTitle: {} };
    }
  }

  // Index active shows (open/previews) into per-category maps
  const activeShows = data.shows.filter(s =>
    s.status === 'open' || s.status === 'previews'
  );
  for (const show of activeShows) {
    const cat = showCategory(show);
    const map = catMaps[cat];
    if (!map) continue; // unknown category
    if (show.todaytixId) map.byTodayTixId[show.todaytixId] = show;
    const normTitle = (show.title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (normTitle) map.byTitle[normTitle] = show;
  }

  // Index closed shows with todaytixId for wrongly-closed detection.
  // Only use todaytixId matches (NOT title) — title matches on closed shows
  // are too risky due to revivals, transfers, and same-title different productions.
  const closedByTtId = {};
  for (const show of data.shows) {
    if (show.status !== 'closed') continue;
    if (!show.todaytixId) continue;
    const cat = showCategory(show);
    if (!catMaps[cat]) continue;
    if (!closedByTtId[cat]) closedByTtId[cat] = {};
    closedByTtId[cat][show.todaytixId] = latestRow([closedByTtId[cat][show.todaytixId], show].filter(Boolean));
  }

  let dateUpdates = 0;
  let reopened = 0;
  const blockedReopens = [];
  let newTtIds = 0;
  // Track TodayTix IDs with positive bookability evidence (BRO-4286) — mere
  // feed presence (a stale "ghost listing") must not count as "still active"
  // for stale-open auto-close suppression or the ShowScore cross-validation
  // below, or this reproduces the exact same bug those paths are meant to guard.
  const seenTtIds = new Map();
  // A return on sale under the same id says nothing about whether the earlier run is still playing.
  const seenOnTodayTix = (show) => seenTtIds.has(String(show.todaytixId)) && !isSeparateReturnRun(show, seenTtIds.get(String(show.todaytixId)));

  for (const loc of locations) {
    try {
      const ttShows = await fetchShows(loc.id);
      console.log(`  TodayTix ${loc.label}: ${ttShows.length} shows`);
      if (ttShows.length === 0) {
        console.error(`  ⚠️  WARNING: TodayTix ${loc.label} returned 0 shows — API may be down or format changed`);
      }

      const feedEndDates = ttShows.map(t => (t.endDate === 'null' ? null : t.endDate || null)).filter(Boolean).map(d => String(d).slice(0, 10));
      for (const ttShow of ttShows) {
        if (hasBookableEvidence(ttShow)) seenTtIds.set(String(ttShow.id), ttShow);
        const ttEndDate = ttShow.endDate === 'null' ? null : ttShow.endDate || null;
        // BRO-7251: a far-out date shared by several shows is the on-sale window,
        // not an announced closing. Skip it for the extension/discovered writes
        // below only (the reopen path keeps the raw date).
        const ttDateIsHorizon = !!ttEndDate && isTodayTixBookingHorizon(String(ttEndDate).slice(0, 10), feedEndDates, new Date().toISOString().slice(0, 10));
        const normTtTitle = (ttShow.displayName || ttShow.name || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (hasBookableEvidence(ttShow)) applyPostponement(data.shows, ttDateIsHorizon ? { ...ttShow, endDate: null } : ttShow, loc, updates);

        // Try to match within each category this location covers
        // Id first across every category, then title: a title hit in the first
        // category used to beat the row holding this exact id in a later one,
        // and then got that id too (BRO-5796).
        let match = null;
        for (const cat of loc.categories) {
          match = catMaps[cat].byTodayTixId[ttShow.id];
          if (match) break;
        }
        for (const cat of loc.categories) {
          if (match) break;
          match = catMaps[cat].byTitle[normTtTitle];
          const owner = match && titleMatchBelongsToOtherRow(data.shows, match, ttShow.id);
          if (owner) {
            console.log(`  ⛔ ${match.id}: title matches TodayTix ${ttShow.id}, but that listing is ${owner.id}'s — skipping`);
            match = null;
          } else if (match && isOtherTheaterListing(ttShow, match)) {
            console.log(`  ⛔ ${match.id}: title matches TodayTix ${ttShow.id}, but that listing is another theater's run — skipping`);
            match = null;
          }
        }

        // Check wrongly-closed shows if no active match found
        // Only match by todaytixId (not title) to avoid false positives from
        // revivals, transfers, and same-title different productions
        if (!match) {
          for (const cat of loc.categories) {
            const closedMatch = (closedByTtId[cat] || {})[ttShow.id];
            if (closedMatch) {
              // Verify title similarity to guard against TodayTix ID recycling
              // (MEMORY.md: "TodayTix recycles numeric IDs")
              const closedNorm = (closedMatch.title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
              if (closedNorm && normTtTitle && closedNorm !== normTtTitle && !closedNorm.includes(normTtTitle) && !normTtTitle.includes(closedNorm)) {
                console.log(`  ⚠️  TodayTix ID ${ttShow.id} recycled: our "${closedMatch.title}" vs TT "${ttShow.displayName || ttShow.name}" — skipping`);
                break;
              }
              const liveHolder = liveRowHoldingListing(data.shows, closedMatch, ttShow.id);
              if (liveHolder) {
                console.log(`  ⏭️  ${closedMatch.title}: TodayTix ${ttShow.id} is also ${liveHolder.id}'s (${liveHolder.status}), the newer run — staying closed`);
                break;
              }
              // Feed presence alone isn't proof of an active run — TodayTix can carry a
              // stale "ghost listing" for weeks after a show actually closes (BRO-4286).
              // Require positive bookability evidence before reopening.
              if (!hasBookableEvidence(ttShow)) {
                console.log(`  ⏭️  ${closedMatch.title}: TodayTix (id=${ttShow.id}) still lists this show but shows no bookable evidence (areRegularTicketsAvailable=${ttShow.areRegularTicketsAvailable}, bookingEndDate=${ttShow.bookingEndDate || 'none'}) — staying closed`);
                blockedReopens.push(buildBlockedReopenRecord(closedMatch, ttShow, 'no-bookable-evidence'));
                break;
              }
              // A return on the same id is a new run, not proof the old one never closed:
              // reopening would stretch the old run over the gap. Discovery adds the return.
              if (isSeparateReturnRun(closedMatch, ttShow)) {
                console.log(`  ⏭️  ${closedMatch.title}: TodayTix (id=${ttShow.id}) sells a new run from ${listingStartOf(ttShow)}; ours ended ${closedMatch.closingDate} — staying closed`);
                blockedReopens.push(buildBlockedReopenRecord(closedMatch, ttShow, 'separate-return-run'));
                break;
              }
              // A human-corrected closingDate is an explicit signal to trust over
              // TodayTix — reopening would leave status=open next to a protected,
              // now-contradictory closingDate.
              // No end date on the listing would mean open-ended, the latest date of all.
              if (!canWriteClosingDate(closedMatch, ttEndDate || '9999-12-31')) {
                console.log(`  🔒 ${closedMatch.title}: closing date set by hand or cut short by an announced early close — not reopening despite TodayTix (id=${ttShow.id}) listing (closingDate=${closedMatch.closingDate} preserved)`);
                blockedReopens.push(buildBlockedReopenRecord(closedMatch, ttShow, 'human-corrected-closing-date'));
                break;
              }
              // Same todaytixId AND similar title — TodayTix still lists this exact show!
              const oldClosingDate = closedMatch.closingDate;
              console.log(`  🔄 ${closedMatch.title}: TodayTix (id=${ttShow.id}) still lists this show — reopening (was closed with closingDate=${oldClosingDate})`);
              if (!dryRun) {
                closedMatch.status = 'open';
                if (ttEndDate) {
                  writeClosingDate(closedMatch, ttEndDate, `update-show-status reopen (${new Date().toISOString().slice(0,10)})`, { recordExtension: false });
                } else if (canWriteClosingDate(closedMatch)) {
                  delete closedMatch.closingDate;
                }
              }
              reopenedIds.add(closedMatch.id);
              updates.push({
                id: closedMatch.id,
                title: closedMatch.title,
                changes: {
                  status: { from: 'closed', to: 'open' },
                  closingDate: { from: oldClosingDate || 'none', to: ttEndDate || 'none (open-ended)' },
                  note: `Wrongly-closed show detected — TodayTix (${loc.label}) still lists it (todaytixId=${ttShow.id})`
                }
              });
              reopened++;
              break;
            }
          }
          continue; // Already handled (or no match) — skip date update logic
        }

        // Save todaytixId if we matched by title but show doesn't have one
        if (!match.todaytixId && ttShow.id) {
          const holder = findTicketIdentityHolder(data.shows, match, ttShow.id);
          if (holder) {
            console.log(`  ⛔ ${match.id}: TodayTix ${ttShow.id} already belongs to ${holder.id}; not copying the id onto a duplicate row`);
          } else {
            if (!dryRun) match.todaytixId = ttShow.id;
            newTtIds++;
          }
        }

        if (!ttEndDate) continue; // Open-ended run, skip date updates
        if (ttDateIsHorizon) continue; // BRO-7251: booking horizon, not a closing
        if (isSeparateReturnRun(match, ttShow)) {
          console.log(`  ⏭️  ${match.title}: TodayTix sells a new run from ${listingStartOf(ttShow)}; ours ends ${match.closingDate} — not an extension`);
          continue;
        }

        // Compare dates: only update if TodayTix date is LATER (extension)
        if (match.closingDate && ttEndDate > match.closingDate) {
          const oldDate = match.closingDate;
          if (!canWriteClosingDate(match, ttEndDate)) {
            console.log(`  🔒 ${match.title}: closing date set by hand or cut short by an announced early close — skipping TodayTix extension ${oldDate} → ${ttEndDate}`);
          } else {
            console.log(`  📅 ${match.title}: closing date extended ${oldDate} → ${ttEndDate}`);
            if (!dryRun) {
              writeClosingDate(match, ttEndDate, `TodayTix (${loc.label})`);
            }
            updates.push({
              id: match.id,
              title: match.title,
              changes: {
                closingDate: { from: oldDate, to: ttEndDate },
                note: `Extension detected via TodayTix (${loc.label})`
              }
            });
            dateUpdates++;
          }
        }

        // Also set closingDate if we had none and TodayTix has one
        if (!match.closingDate && ttEndDate) {
          if (!canWriteClosingDate(match)) {
            // Show has humanCorrectedClosingDate=true but no closingDate — bizarre,
            // but respect the human flag and don't write.
            console.log(`  🔒 ${match.title}: humanCorrectedClosingDate=true but stored closingDate is empty — skipping`);
          } else {
            console.log(`  📅 ${match.title}: closing date added ${ttEndDate} (was unknown)`);
            if (!dryRun) {
              writeClosingDate(match, ttEndDate, `TodayTix (${loc.label}) — discovered`);
            }
            updates.push({
              id: match.id,
              title: match.title,
              changes: {
                closingDate: { from: 'none', to: ttEndDate },
                note: `Closing date discovered via TodayTix (${loc.label})`
              }
            });
            dateUpdates++;
          }
        }
      }
    } catch (err) {
      console.error(`  ⚠️  TodayTix ${loc.label} fetch failed (non-fatal): ${err.message}`);
    }
  }

  if (newTtIds > 0) console.log(`  TodayTix IDs saved: ${newTtIds} (future matches use ID instead of title)`);
  if (reopened > 0) console.log(`  Wrongly-closed shows reopened: ${reopened}`);
  console.log(`  TodayTix date updates: ${dateUpdates}`);

  // Stale-open detection for OB/WE shows
  // Shows with todaytixId that are open/previews but NOT seen on TodayTix
  // may have closed without us detecting it. Use a 3-day grace period
  // to avoid false positives from transient API issues.
  const MAX_AUTO_CLOSE = 5; // Circuit breaker — mass disappearance = API problem
  let autoCloseCount = 0;
  const today = new Date().toISOString().split('T')[0];

  for (const show of data.shows) {
    if (show.status !== 'open' && show.status !== 'previews') continue;
    if (!show.todaytixId) continue;
    const cat = showCategory(show);
    if (cat === 'broadway') continue; // Broadway has better closing date sources
    if (cat === 'tour') continue; // BRO-4876: tour lifecycle comes from the tour schedule; auto-close here writes no closingDate

    if (seenOnTodayTix(show)) {
      // Show seen on TodayTix — clear any staleness tracking
      if (show._staleMissingSince && !dryRun) {
        delete show._staleMissingSince;
      }
      continue;
    }

    // Not seen on TodayTix
    if (!show._staleMissingSince) {
      if (!dryRun) show._staleMissingSince = today;
      console.log(`  🔍 ${show.title} (${cat}): first miss from TodayTix (tracking started)`);
      continue; // Don't close on first miss
    }

    // Check if missing for 3+ days (or 1+ day if closingDate is already past)
    const missingSince = new Date(show._staleMissingSince);
    const daysMissing = Math.floor((Date.now() - missingSince) / 86400000);
    const closingDatePast = show.closingDate && show.closingDate < today;
    const requiredDays = closingDatePast ? 1 : 3;
    if (daysMissing < requiredDays) {
      console.log(`  🔍 ${show.title} (${cat}): missing ${daysMissing} days (need ${requiredDays}+${closingDatePast ? ' — closing date past' : ''})`);
      continue;
    }

    // BRO-4617: a just-opened show can carry a prior run's todaytixId that never
    // appears on TodayTix; same recency/mismatch guard as the ShowScore path.
    const staleGuard = shouldTrustShowScoreClosed(show, null, today);
    if (!staleGuard.trust) {
      console.log(`  ⚠️  ${show.title} (${cat}): missing from TodayTix ${daysMissing} days but ${staleGuard.reason} — skipping auto-close`);
      continue;
    }

    // Don't auto-close if closingDate is still in the future — TodayTix listing may have
    // been removed early (presale ended, etc.) but the show is still running
    if (show.closingDate && show.closingDate >= today) {
      console.log(`  ⚠️  ${show.title} (${cat}): missing from TodayTix ${daysMissing} days but closingDate ${show.closingDate} is still future — skipping auto-close`);
      continue;
    }

    // BRO-4883: West End needs a real closingDate to be closed (BRO-3792;
    // validate-data.js errors on a closed west-end row without one), and this
    // path has none to give. Leave it open: audit-we-closing-dates.js scans
    // open West End rows and flags POSSIBLY_CLOSED with the evidence.
    if (cat === 'west-end') {
      console.log(`  ⚠️  ${show.title} (${cat}): missing from TodayTix ${daysMissing}+ days — not auto-closing (no closingDate to write; audit-we-closing-dates.js owns West End closes)`);
      continue;
    }

    // Circuit breaker
    if (autoCloseCount >= MAX_AUTO_CLOSE) {
      console.log(`  ⚠️ Circuit breaker: ${MAX_AUTO_CLOSE} auto-closes reached, skipping remaining`);
      break;
    }

    console.log(`  📕 ${show.title} (${cat}): missing from TodayTix for ${daysMissing}+ days — auto-closing`);
    if (!dryRun) {
      show.status = 'closed';
      delete show._staleMissingSince;
      // Don't set closingDate — we don't know when it actually closed
    }
    autoCloseCount++;
    updates.push({
      id: show.id,
      title: show.title,
      changes: {
        status: { from: 'open', to: 'closed' },
        note: `Stale-open detection: missing from TodayTix for ${daysMissing}+ days`
      }
    });
  }

  if (autoCloseCount > 0) console.log(`  Stale-open auto-closes: ${autoCloseCount}`);

  // Build set of our show IDs that are confirmed active on TodayTix
  const ttActiveShowIds = new Set();
  for (const show of data.shows) {
    if (!show.todaytixId) continue;
    if (seenOnTodayTix(show)) {
      ttActiveShowIds.add(show.id);
    }
  }

  // Blocked reopens must be visible outside the console log (BRO-4524).
  if (blockedReopens.length > 0) {
    console.log(`  Blocked TodayTix reopens: ${blockedReopens.length} (${blockedReopens.map(r => r.id).join(', ')})`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, formatBlockedReopensSummary(blockedReopens)); } catch (e) { /* summary is best-effort */ }
    }
  }
  if (process.env.GITHUB_OUTPUT) {
    try { fs.appendFileSync(process.env.GITHUB_OUTPUT, `blocked_reopens_count=${blockedReopens.length}\nblocked_reopens=${blockedReopens.map(r => r.id).join(',')}\n`); } catch (e) { /* best-effort, like the summary */ }
  }

  return { count: dateUpdates + reopened + autoCloseCount, reopenedIds, ttActiveShowIds, blockedReopens };
}

// ── ShowScore Status Refresh (weekly) ──

/**
 * Refresh show statuses from ShowScore pages for OB + WE shows.
 * Uses archived HTML when fresh (<7 days), fetches live otherwise.
 * Cross-validates with TodayTix: never closes a show ShowScore says closed
 * if TodayTix still lists it (Hold On To Your Butts pattern).
 *
 * @param {object} data - shows.json data
 * @param {Array} updates - updates array to push changes into
 * @param {Set} ttActiveIds - set of show IDs confirmed active on TodayTix
 */
async function refreshShowScoreStatuses(data, updates, ttActiveIds) {
  console.log('\n--- ShowScore Status Refresh ---');

  let urlsData;
  try {
    urlsData = JSON.parse(fs.readFileSync(URLS_FILE, 'utf8'));
  } catch {
    console.log('  ⚠️  show-score-urls.json not found, skipping ShowScore refresh');
    return { count: 0 };
  }
  const ssUrls = urlsData.shows || {};

  // Filter to active OB/WE/Broadway shows with ShowScore URLs
  // Tours excluded (BRO-4876): their ShowScore URL is another production's page.
  const targetShows = data.shows.filter(s => isShowScoreStatusEligible(s, ssUrls));

  console.log(`  Checking ${targetShows.length} active shows against ShowScore...`);

  const MAX_SS_STATUS_CHANGES = 20; // Circuit breaker — higher than TodayTix (routine refresh)
  let statusChanges = 0;
  let dateUpdates = 0;
  let fetchCount = 0;
  let errors = 0;
  const ARCHIVE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  // Lazy-load scraper only when we need to fetch
  let fetchPage = null;
  let cleanupScraper = null;

  for (const show of targetShows) {
    if (statusChanges >= MAX_SS_STATUS_CHANGES) {
      console.log(`  ⚠️  Circuit breaker: ${MAX_SS_STATUS_CHANGES} ShowScore status changes reached, skipping remaining`);
      break;
    }

    const archivePath = path.join(ARCHIVE_DIR, `${show.id}.html`);
    let html = null;

    // Try archive first, check freshness via mtime
    if (fs.existsSync(archivePath)) {
      const stat = fs.statSync(archivePath);
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs < ARCHIVE_MAX_AGE_MS) {
        html = fs.readFileSync(archivePath, 'utf8');
      }
    }

    // Live fetch if no fresh archive
    if (!html) {
      try {
        // Lazy-load scraper on first fetch
        if (!fetchPage) {
          const scraper = require('./lib/scraper');
          fetchPage = scraper.fetchPage;
          cleanupScraper = scraper.cleanup;
        }
        const url = ssUrls[show.id];
        const result = await fetchPage(url);
        if (result && result.content) {
          html = result.content;
          // Update archive
          if (!fs.existsSync(ARCHIVE_DIR)) fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
          const header = `<!--\n  Archived: ${new Date().toISOString()}\n  Source: ${url}\n  Status: 200\n-->\n`;
          fs.writeFileSync(archivePath, header + html);
        }
        fetchCount++;
        await new Promise(r => setTimeout(r, 800)); // Rate limit
      } catch (e) {
        console.log(`  ❌ ${show.id}: ShowScore fetch failed — ${e.message}`);
        errors++;
        continue;
      }
    }

    if (!html) continue;

    const ssData = extractStatusFromHtml(html);
    if (!ssData || !ssData.ssStatus) continue;

    const changes = [];
    const cat = showCategory(show);
    const ttActive = ttActiveIds.has(show.id);

    // Cross-validation: ShowScore says closed
    if (ssData.ssStatus === 'closed' && (show.status === 'open' || show.status === 'previews')) {
      const closeGuard = shouldTrustShowScoreClosed(show, ssData, new Date().toISOString().slice(0, 10));
      if (!closeGuard.trust) {
        // BRO-4617 slam-frank pattern: ShowScore page is a prior production
        console.log(`  ⚠️  ${show.title} (${cat}): ShowScore says "Closed" but ${closeGuard.reason} — NOT closing`);
      } else if (ttActive) {
        // Hold On To Your Butts pattern — TodayTix still lists it, don't trust ShowScore
        console.log(`  ⚠️  ${show.title} (${cat}): ShowScore says "Closed" but TodayTix still active — NOT closing`);
      } else {
        changes.push({
          field: 'status',
          from: show.status,
          to: 'closed',
          note: `ShowScore says "${ssData.raw}", TodayTix not active`
        });
        if (!dryRun) {
          show.status = 'closed';
          // ShowScore reporting "Closed" means the run ended before its
          // announced date — a stored future closingDate is now stale and
          // contradicts status=closed (BRO-4099: slam-frank-off-broadway-2026
          // sat closed with closingDate 2026-11-30 for a day, tripping
          // pre-deploy-check.js's integrity gate and blocking every deploy).
          // Clear it here so the writer never produces the contradiction;
          // the true closing date is unknown, same as the stale-open
          // auto-close path above.
          const todayStr = new Date().toISOString().slice(0, 10);
          if (show.closingDate && show.closingDate > todayStr && canWriteClosingDate(show)) {
            const staleDate = show.closingDate;
            writeClosingDate(show, null, `update-show-status ShowScore refresh: cleared stale future closingDate on closure (was ${staleDate})`, { todayStr });
          }
        }
        statusChanges++;
      }
    }

    // Status upgrade: previews → open
    if (show.status === 'previews' && (ssData.ssStatus === 'open')) {
      changes.push({
        field: 'status',
        from: 'previews',
        to: 'open',
        note: `ShowScore says "${ssData.raw}"`
      });
      if (!dryRun) show.status = 'open';
      statusChanges++;
    }

    // Fill opening date gap
    if (ssData.openingDate && !show.openingDate && show.status === 'previews') {
      changes.push({
        field: 'openingDate',
        from: 'null',
        to: ssData.openingDate,
        note: `ShowScore "Opens" date`
      });
      if (!dryRun) show.openingDate = ssData.openingDate;
      dateUpdates++;
    }

    // Fill closing date gap
    if (ssData.closingDate && !show.closingDate) {
      if (!canWriteClosingDate(show)) {
        // Human-protected with no stored closingDate — respect the flag, don't fill.
      } else {
        changes.push({
          field: 'closingDate',
          from: 'null',
          to: ssData.closingDate,
          note: `ShowScore "Ends" date`
        });
        if (!dryRun) writeClosingDate(show, ssData.closingDate, 'ShowScore "Ends" date');
        dateUpdates++;
      }
    }

    // Fill venue gap
    if (ssData.venue && (!show.venue || show.venue === 'TBA')) {
      changes.push({
        field: 'venue',
        from: show.venue || 'null',
        to: ssData.venue,
        note: 'ShowScore venue'
      });
      if (!dryRun) show.venue = ssData.venue;
    }

    if (changes.length > 0) {
      const changeDesc = changes.map(c => `${c.field}: ${c.from} → ${c.to}`).join(', ');
      console.log(`  ✓ ${show.title} (${cat}): ${changeDesc} [SS: "${ssData.raw}"]`);
      updates.push({
        id: show.id,
        title: show.title,
        changes: Object.fromEntries(changes.map(c => [c.field, { from: c.from, to: c.to, note: c.note }]))
      });
    }
  }

  // Cleanup scraper if we used it
  if (cleanupScraper) {
    await cleanupScraper();
  }

  console.log(`  ShowScore: ${statusChanges} status changes, ${dateUpdates} date updates, ${fetchCount} live fetches, ${errors} errors`);

  // GitHub Actions output
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `ss_updates_count=${statusChanges + dateUpdates}\n`);
  }

  return { count: statusChanges + dateUpdates };
}

async function updateShowStatuses() {
  console.log('='.repeat(60));
  console.log('SHOW STATUS UPDATER');
  console.log('='.repeat(60));
  console.log(`Mode: ${dryRun ? 'DRY RUN' : 'LIVE'}`);
  console.log('');

  const data = loadShows();
  const updates = [];

  // Review-driven open signal: reviews.json is the post-rebuild displayed set
  // (every entry scored 1-100, no wrongProduction/roundup flags), so a per-show
  // count == the site's review count. Used by Check 2d below to flip shows that
  // opened but never got their status flipped (null openingDate + no ShowScore).
  // We also count T1/T2 reviews per show (via the outlet-registry tier) so the
  // flip uses the SAME score-display threshold as the site — a T3-only show needs
  // +2 reviews, and flipping it early would label it "Now Playing" while the score
  // is still TBD (the original bug, inverted).
  let reviewCounts = {};
  try {
    const rraw = JSON.parse(fs.readFileSync(REVIEWS_FILE, 'utf8'));
    let tierOf;
    try {
      const registry = JSON.parse(fs.readFileSync(OUTLET_REGISTRY_FILE, 'utf8'));
      const outlets = registry.outlets || registry;
      tierOf = (r) => {
        const o = outlets[r.outletId] || outlets[r.outlet];
        return o ? o.tier : undefined;
      };
    } catch (regErr) {
      console.log(`  ⚠️  Could not load outlet-registry.json for tier counts: ${regErr.message}`);
    }
    reviewCounts = countByShow(rraw.reviews || rraw, tierOf);
  } catch (err) {
    console.log(`  ⚠️  Could not load reviews.json for review-driven open signal: ${err.message}`);
  }

  // Refresh closing dates from TodayTix BEFORE status checks
  // so extensions are detected before the closing-grace-period logic runs
  const { reopenedIds, ttActiveShowIds } = await refreshTodayTixDates(data, updates);

  // ShowScore cross-validation (weekly, gated by --include-showscore)
  // Runs AFTER TodayTix so we can cross-validate: if TodayTix still lists a show,
  // don't trust ShowScore's "Closed" status (Hold On To Your Butts pattern)
  if (includeShowScore) {
    await refreshShowScoreStatuses(data, updates, ttActiveShowIds);
  }

  for (const show of data.shows) {
    const changes = {};

    // Check 1: Close shows whose closing date has passed (with grace period)
    // Skip shows just reopened by TodayTix — they were wrongly closed and TodayTix
    // confirms they're still running (even if the endDate is technically past)
    // Grace period gives audit-closing-dates.js time to catch extensions
    // Exception: if TodayTix also confirms the show is gone, skip the grace period
    const ttConfirmsClosed = show._staleMissingSince && !reopenedIds.has(show.id);
    const graceDays = ttConfirmsClosed ? 1 : CLOSING_GRACE_PERIOD_DAYS;
    if (show.status === 'open' && show.closingDate && isDatePassedByDays(show.closingDate, graceDays) && !reopenedIds.has(show.id)) {
      changes.status = { from: 'open', to: 'closed' };
      changes.note = ttConfirmsClosed
        ? `Closing date ${show.closingDate} passed and missing from TodayTix`
        : `Closing date ${show.closingDate} passed ${CLOSING_GRACE_PERIOD_DAYS}+ days ago`;
      if (!dryRun) {
        show.status = 'closed';
        if (show._staleMissingSince) delete show._staleMissingSince;
      }
    }

    // Flag shows approaching closing (but don't change status)
    if (show.status === 'open' && show.closingDate && isDatePassed(show.closingDate) && !isDatePassedByDays(show.closingDate, graceDays)) {
      console.log(`  ⚠️  ${show.title}: closing date ${show.closingDate} passed - in grace period (check for extension)`);
    }

    // Check 2f: last-resort opening date (lib/opening-date-fallback.js).
    // OB/OWE show performing 7+ days with no openingDate from any source:
    // use the first-performance date, marked 'previews-fallback' (unconfirmed,
    // so the date enrichers overwrite it with the real press night). Runs
    // before Check 2 so the show flips to open this same run.
    {
      const fb = previewsFallbackOpening(show, new Date().toISOString().slice(0, 10));
      if (fb) {
        changes.openingDate = { from: null, to: fb.openingDate };
        changes.note = `no openingDate from any source (${PREVIEWS_FALLBACK_GRACE_DAYS}+ days into previews, or run already closed); using first performance ${fb.openingDate} (source ${fb.openingDateSource}, overwritable)`;
        if (!dryRun) {
          show.openingDate = fb.openingDate;
          show.openingDateSource = fb.openingDateSource;
        }
      }
    }

    // Check 2: Move previews to open if opening date has passed
    if (show.status === 'previews' && show.openingDate && isDateReached(show.openingDate)) {
      changes.status = { from: 'previews', to: 'open' };
      if (!dryRun) {
        show.status = 'open';
      }
    }

    // Check 2c: Revert open → previews when openingDate is in the future.
    // Triggers when an enrichment script (enrich-off-broadway-dates.js,
    // enrich-west-end-dates.js, enrich-ibdb-dates.js) corrects an openingDate
    // FORWARD after a previous run had already flipped the show to 'open'.
    // Without this revert, the UI shows "Now Playing" during the previews
    // window. Requires today >= previewsStartDate so we don't pull a true
    // upcoming show into 'previews'. Skips Check 2's path because Check 2
    // requires status==='previews' (mutually exclusive with this branch).
    if (
      show.status === 'open' &&
      show.openingDate && !isDateReached(show.openingDate) &&
      show.previewsStartDate && isDateReached(show.previewsStartDate)
    ) {
      changes.status = { from: 'open', to: 'previews' };
      changes.note = `openingDate ${show.openingDate} is in the future; previews started ${show.previewsStartDate}`;
      if (!dryRun) {
        show.status = 'previews';
      }
    }

    // Check 2g: previews → upcoming when performances haven't begun
    // (lib/premature-previews.js; BRO-4377: KEVIN!!!!! showed "In Previews"
    // in September for a run starting December 5). Only fires on future
    // dates; Check 2 has already opened a show whose date is today. Trade-off: a ShowScore
    // "Opens X" date with no previewsStartDate reads as upcoming until X
    // even if previews began; enrichers that later supply previewsStartDate
    // restore 'previews' via Check 2b.
    {
      const premature = decidePrematurePreviews(show, new Date().toISOString().slice(0, 10));
      if (premature) {
        changes.status = { from: 'previews', to: premature.to };
        changes.note = premature.reason;
        if (!dryRun) {
          show.status = premature.to;
        }
      }
    }

    // Check 2b: Move upcoming shows to open/previews based on dates
    if (show.status === 'upcoming' && show.openingDate && isDateReached(show.openingDate)) {
      changes.status = { from: 'upcoming', to: 'open' };
      if (!dryRun) {
        show.status = 'open';
      }
    } else if (show.status === 'upcoming' && show.previewsStartDate && isDateReached(show.previewsStartDate)) {
      changes.status = { from: 'upcoming', to: 'previews' };
      if (!dryRun) {
        show.status = 'previews';
      }
    }

    // Check 2e: Promote announced shows once real dates exist. Discovery
    // creates date-less shows as 'announced', and enrichment scripts later
    // write previewsStartDate/openingDate onto them — but no transition
    // covered 'announced', so shows stayed invisible on upcoming pages
    // forever (dolly-an-original-musical-2026, found 2026-07-14). Mirrors
    // discovery's own initial-status logic (discover-new-shows.js).
    //
    // Decision logic (incl. zombie-entry recency guard) lives in
    // scripts/lib/announced-promotion.js so tests exercise the real function.
    const announcedDecision = decideAnnouncedPromotion(show);
    if (announcedDecision.action === 'triage') {
      console.log(`  ⚠️  ${show.title} (${show.id}): status=announced — ${announcedDecision.reason}`);
    } else if (announcedDecision.action === 'promote') {
      changes.status = { from: 'announced', to: announcedDecision.to };
      changes.note = `announced show has dates (previews: ${show.previewsStartDate || 'null'}, opening: ${show.openingDate || 'null'})`;
      if (!dryRun) {
        show.status = announcedDecision.to;
      }
    }

    // Check 2d: Review-driven open. A show in previews/upcoming that has
    // accumulated enough scored reviews to display a score has demonstrably
    // opened — critics review on/after press night, not during previews. This
    // is the backstop for the failure mode where Check 2/2b can't fire because
    // openingDate is null and there's no ShowScore URL (rodeo/the-last-man/small,
    // 2026-06). The threshold equals the site's score-display threshold, so this
    // only ever flips shows that are already past the "enough reviews" bar.
    // Runs only when the earlier date-based checks didn't already change status,
    // and not in previews ahead of a known openingDate (Check 2c would revert it).
    const previewsAheadOfOpening = !changes.status && openingDateStillAhead(show, isDateReached);
    if (previewsAheadOfOpening && reviewCounts[show.id] && isStuckInPreviews(show, reviewCounts[show.id])) {
      console.log(`  ⚠️  ${show.title} (${show.id}): ${reviewCounts[show.id].count} scored reviews but openingDate ${show.openingDate} is ahead — not flipping to open (check the reviews belong to this run, or the date)`);
    }
    // BRO-7487: 3+ outlets already reviewed the run while the stored date is
    // still ahead => the date is wrong. Correct it (and open the show) instead
    // of only logging. reviewDriven keeps it out of opening-night automation.
    if (previewsAheadOfOpening) {
      // BRO-9337: the production's own BWW Review Roundup also proves it opened (Spring Awakening).
      const fix = openingDateCorrectionFromCluster(show, loadDiscoveredReviews(show.id), isDateReached)
        || openingDateCorrectionFromRoundup(show, isDateReached);
      if (fix) {
        changes.status = { from: show.status, to: 'open' };
        // A real opening tonight must still reach opening-night automation: reviews out today count, though London's
        // night is stored as the day before (BRO-10192).
        if ((fix.reviewDay || fix.date) < new Date().toISOString().slice(0, 10)) changes.reviewDriven = true;
        changes.openingDate = { from: show.openingDate, to: fix.date };
        changes.note = fix.roundupDate
          ? `BWW Review Roundup published ${fix.roundupDate}, before stored openingDate ${show.openingDate}: date corrected to ${fix.date}`
          : `${fix.earlyOutlets} of ${fix.outlets} outlets reviewed on ${fix.reviewDay}, before stored openingDate ${show.openingDate}: date corrected`;
        console.log(`  ⚠️  ${show.title} (${show.id}): ${changes.note}`);
        if (!dryRun) {
          show.status = 'open';
          show.openingDate = fix.date;
          show.openingDateSource = fix.source;
        }
      }
    }
    if (!changes.status && !previewsAheadOfOpening) {
      const entry = reviewCounts[show.id];
      // Two independent open-signals, in priority order:
      //  - score-threshold: enough scored reviews to display a score
      //    (isStuckInPreviews) — the original count-based backstop.
      //  - open-signal: >=1 clean review dated on/after previews start
      //    (openSignalFromReviews) — positive proof the show opened even when it
      //    is below the score gate, so genuinely-open-but-thinly-reviewed shows
      //    (Label•less: 2 reviews, would NEVER reach the 3-review OB threshold)
      //    no longer sit in previews forever. Decoupled by design: "open" is a
      //    status fact a dated review proves; the score stays gated until the
      //    threshold — the honest "Now Playing, reviews pending" state.
      //  - discovery-open-signal: >=1 clean DISCOVERED review dated on/after
      //    previews start. Last resort, and the one that breaks the deadlock:
      //    the two signals above both read reviews.json, which only holds
      //    reviews we already collected — but a null openingDate is exactly
      //    what sinks a show to the bottom of the collection queue, so nothing
      //    is ever collected, reviews.json stays empty, and the backstop that
      //    would have set openingDate can never fire. The Winter's Tale went
      //    through its own opening night inside that loop on 2026-08-12 with a
      //    dated NYT review already sitting on disk, uncollected. Knowing a
      //    critic published is proof enough, and we know it a stage earlier.
      // Not when the reviews belong to an earlier production (BRO-4857).
      const scoreThreshold = !reviewsPredateRun(show, entry, isDateReached) && isStuckInPreviews(show, entry);
      const openSignal = scoreThreshold ? null : openSignalFromReviews(show, entry, isDateReached);
      const discoverySignal = (scoreThreshold || openSignal)
        ? null
        : openSignalFromDiscovery(show, loadDiscoveredReviews(show.id), isDateReached);

      // 'announced' shows reach Check 2d only when Check 2e declined to act —
      // i.e. the date-less discovery class (action:'none') or a zombie entry
      // (action:'triage'). Both lack the temporal evidence the previews/upcoming
      // population carries, so they get an extra gate before any flip. See
      // blockAnnouncedCatchUp for the two concrete failure modes it closes
      // (zombie bypass; prior-production reviews stamping a stale press night).
      // Pure function in lib/ per CLAUDE.md §15 so the tests exercise the real
      // decision instead of a copy.
      const candidatePressNight = discoverySignal
        ? discoverySignal.date
        : estimatePressNight(entry ? entry.dates : []);
      const announcedBlock = (scoreThreshold || openSignal || discoverySignal)
        ? blockAnnouncedCatchUp(show, announcedDecision, candidatePressNight)
        : null;
      if (announcedBlock) {
        console.log(`  ⚠️  ${show.title} (${show.id}): status=announced, review signal fired but NOT promoted — ${announcedBlock.reason}`);
      }

      if (!announcedBlock && (scoreThreshold || openSignal || discoverySignal)) {
        const from = show.status;
        const reviewCount = entry ? entry.count : 0;
        changes.status = { from, to: 'open' };
        // Marker: this is a catch-up flip driven by accumulated reviews, NOT a
        // live opening. It MUST be excluded from opened_count/opened_slugs so it
        // doesn't trigger opening-night automation (poller, broadcast) for a show
        // that opened days/weeks ago. See openedShows filter below. Trade-off:
        // this also withholds the catch-up show from the gather-reviews / cast /
        // indexing dispatches that key on opened_slugs — acceptable because those
        // self-heal on their own weekly schedules, and avoiding a wrong broadcast
        // (email about a weeks-old "opening") is the higher priority (CLAUDE.md §17).
        changes.reviewDriven = true;
        if (scoreThreshold) {
          changes.note = `${reviewCount} scored reviews (${entry.tier1And2} T1/T2) — meets score-display threshold; opened but status never flipped`;
        } else if (openSignal) {
          changes.note = `open-signal: ${reviewCount} review(s) dated on/after previews start — demonstrably opened (below score gate; reviews pending)`;
        } else {
          changes.note = `discovery-open-signal: critic review published ${discoverySignal.date} but not yet collected — demonstrably opened (score pending collection)`;
        }
        if (!dryRun) show.status = 'open';
        // Backfill a missing openingDate from the review cluster (press night).
        // Only when the estimate is in the past — a future/today date would let
        // Check 2c revert open→previews next run (oscillation). When every review
        // is dateless we do NOT fabricate a date (previewsStartDate ≠ opening, and
        // openingDate is shown verbatim as "Opened {date}"); we leave it null —
        // an already-tolerated state for open shows — and log it for manual fill.
        if (!show.openingDate) {
          // Discovery-signalled shows have no reviews.json entry at all, so the
          // press-night cluster has to come from the signal that actually fired.
          const backfillDates = discoverySignal
            ? [discoverySignal.date]
            : (entry ? entry.dates : []);
          // BRO-8446: only a press wave (2+ outlets on one day) stamps a date; one review leaves it null
          // and the open-show fill below stamps it once a second outlet lands.
          const backfillOutlets = discoverySignal
            ? dayOutletsFromDiscoveredReviews(loadDiscoveredReviews(show.id), show)
            : (entry ? entry.dayOutlets : []);
          const backfill = chooseOpeningDateBackfill(show, backfillDates, isDateReached, backfillOutlets || []);
          if (backfill) {
            // Stamp discovery-derived dates distinctly. They rest on a review
            // we have NOT fetched, so they are the weakest of the three
            // sources — and a distinct openingDateSource is what makes them
            // findable if this ever has to be rolled back or re-derived:
            //   jq '.[]|select(.openingDateSource=="discovery-open-signal")'
            const source = discoverySignal ? 'discovery-open-signal' : backfill.source;
            changes.openingDate = { from: 'null', to: backfill.date };
            if (!dryRun) {
              show.openingDate = backfill.date;
              show.openingDateSource = source;
            }
          } else {
            console.log(`  ℹ️  ${show.title} (${show.id}): flipped previews→open via review signal but no press-night date is derivable (reviews dateless) — openingDate left null; fill from ${openingDateSourceHint(show.category)}`);
          }
        }
      }
    }

    // Check 2f (BRO-8446): an already-open/closed show whose openingDate is null or a review-derived guess
    // is fixed from its press wave. Status-neutral: it never sets changes.status, and
    // splitOpenedShows only counts status flips. The date can make an opening-night draft, never a send.
    if (!changes.status && !changes.openingDate && (show.status === 'open' || show.status === 'closed')
        && (!show.openingDate || REVIEW_DERIVED_SOURCES.has(show.openingDateSource))) {
      const entry = reviewCounts[show.id];
      const items = [...((entry && entry.dayOutlets) || []), ...dayOutletsFromDiscoveredReviews(loadDiscoveredReviews(show.id), show)];
      const fix = openingDateFixForOpenShow(show, items, isDateReached);
      if (fix) {
        changes.openingDate = { from: show.openingDate || 'null', to: fix.date };
        changes.note = `${fix.kind === 'fill' ? 'press wave fills missing' : 'press wave of ' + fix.outlets + ' outlets contradicts review-derived'} openingDate (${fix.outlets} outlets on ${fix.reviewDay})`;
        console.log(`  ⚠️  ${show.title} (${show.id}): ${changes.note}`);
        if (!dryRun) {
          show.openingDate = fix.date;
          show.openingDateSource = 'review-derived-press-night';
        }
      }
    }

    // Check 3: Flag shows that might need attention (but don't change them)
    if (show.status === 'open' && !show.closingDate) {
      // These are open-ended runs - no action needed
    }

    // A row listed with any status but 'announced' needs a type
    // (validate-market-expansion.js; an upcoming venue-page stub is exempt until
    // previews, and the validator warns 30 days ahead). Stubs promoted out of 'announced' by
    // Check 2e / 2d, or dated by a venue-listing backfill, never got one
    // (46 rows, 2026-10-01): give them the shared title rule's type.
    const listedType = typeForListedShow(show, (changes.status && changes.status.to) || show.status);
    if (listedType) {
      changes.type = { from: 'null', to: listedType };
      if (!dryRun) show.type = listedType;
    }

    if (Object.keys(changes).length > 0) {
      updates.push({
        id: show.id,
        title: show.title,
        changes: changes,
      });
    }
  }

  // Report results
  if (updates.length === 0) {
    console.log('✅ All show statuses are up to date');
    console.log('');
    console.log('No changes needed.');
  } else {
    console.log(`Found ${updates.length} status update(s):`);
    console.log('-'.repeat(40));

    for (const update of updates) {
      console.log(`\n${update.title}:`);
      for (const [field, change] of Object.entries(update.changes)) {
        if (field === 'reviewDriven') continue; // internal marker, not a field change
        if (typeof change === 'string') {
          console.log(`  ${field}: ${change}`);
        } else {
          console.log(`  ${field}: ${change.from} → ${change.to}`);
        }
      }
    }
  }

  // Always stamp lastUpdated so health check knows the workflow ran
  if (!dryRun) {
    saveShows(data);
    if (updates.length > 0) {
      console.log('\n✅ shows.json updated successfully');
    }
  }

  // Summary
  console.log('');
  console.log('='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));

  const openShows = data.shows.filter(s => s.status === 'open');
  const closedShows = data.shows.filter(s => s.status === 'closed');
  const previewShows = data.shows.filter(s => s.status === 'previews');

  console.log(`Open: ${openShows.length}`);
  console.log(`Closed: ${closedShows.length}`);
  console.log(`Previews: ${previewShows.length}`);
  console.log(`Updates applied: ${updates.length}`);

  // GitHub Actions output
  if (process.env.GITHUB_OUTPUT) {
    const outputFile = process.env.GITHUB_OUTPUT;
    fs.appendFileSync(outputFile, `updates_count=${updates.length}\n`);
    fs.appendFileSync(outputFile, `updated_shows=${updates.map(u => u.title).join(', ')}\n`);

    // Separate output for shows transitioning to open (for downstream triggers).
    // Includes previews→open, upcoming→open, and announced→open (Check 2e —
    // without 'announced' here a late-discovered show whose openingDate just
    // arrived would open silently, skipping the opening-night poller/broadcast).
    // Exclude review-driven catch-up flips (Check 2d) — those shows opened
    // days/weeks ago, so triggering the opening-night pipeline would be wrong.
    const { opened: openedShows, openedTours } = splitOpenedShows(updates, data.shows);
    fs.appendFileSync(outputFile, `opened_count=${openedShows.length}\n`);
    fs.appendFileSync(outputFile, `opened_slugs=${openedShows.map(u => u.id).join(',')}\n`);
    // Tours that opened get reviews from opening-night-reviews.yml (its day-0..3
    // gathers select every show that just opened), not this pipeline.
    if (openedTours.length) console.log(`Tours opened (no opening-night pipeline): ${openedTours.map(u => u.id).join(", ")}`);

    // TodayTix date refresh results
    const dateUpdates = updates.filter(u => u.changes.closingDate);
    fs.appendFileSync(outputFile, `date_updates_count=${dateUpdates.length}\n`);
  }

  return updates;
}

/**
 * Shows that opened this run, split into the ones that get the opening-night
 * pipeline (Express, owner broadcast preview, readiness, social) and national
 * tours (BRO-4724). A tour launch is a first stop in some city: no press
 * night, no Broadway roundups, and Express would pause the orchestrator for
 * it. Tours get their reviews from opening-night-reviews.yml instead.
 * Excludes review-driven catch-up flips (Check 2d): those opened long ago.
 * @returns {{opened: object[], openedTours: object[]}}
 */
function splitOpenedShows(updates, shows) {
  const byId = new Map((shows || []).map(s => [s.id, s]));
  const all = (updates || []).filter(u =>
    ['previews', 'upcoming', 'announced'].includes(u.changes.status?.from) &&
    u.changes.status?.to === 'open' && !u.changes.reviewDriven
  );
  const isTour = u => (byId.get(u.id) || {}).category === 'tour';
  return { opened: all.filter(u => !isTour(u)), openedTours: all.filter(isTour) };
}

if (require.main === module) {
  updateShowStatuses().catch(err => {
    console.error('Fatal error:', err);
    process.exit(1);
  });
}

module.exports = { refreshTodayTixDates, splitOpenedShows };
