#!/usr/bin/env node
/**
 * Fetch TodayTix showtime IDs for all open shows.
 *
 * Outputs data/todaytix-showtimes.json with performance-level IDs
 * enabling deep links to TodayTix's seat selection page.
 *
 * Usage: node scripts/fetch-todaytix-showtimes.js [--dry-run] [--limit N]
 */
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const path = require('path');
const { buildCurtainIndex, healthyCurtainCoverage, groupScheduleTimes, curtainCoverage } = require('./lib/todaytix-curtain-index');

const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const OUTPUT_PATH = path.join(__dirname, '..', 'data', 'todaytix-showtimes.json');
const SCHEDULES_PATH = path.join(__dirname, '..', 'data', 'show-schedules.json');
const { archiveOutgoingSchedule } = require('./lib/show-schedule-history.js');
const { mergeSchedules, sellerProductIsUnique, earliestPerformance } = require('./lib/show-schedule-merge');
const DRY_RUN = process.argv.includes('--dry-run');
const LIMIT = (() => {
  const idx = process.argv.indexOf('--limit');
  return idx !== -1 ? parseInt(process.argv[idx + 1], 10) : Infinity;
})();

/**
 * Upcoming shows stop being asked for once the run is this old: they come last, so a
 * hanging API costs only them and never the running shows already fetched (the job has 30 minutes).
 */
const UPCOMING_BUDGET_MS = /^\d+$/.test(process.env.UPCOMING_BUDGET_MS || '') ? Number(process.env.UPCOMING_BUDGET_MS) : 15 * 60 * 1000;

async function fetchJson(url) {
  const resp = await fetch(url, { signal: AbortSignal.timeout(60000) });
  if (resp.status !== 200 || resp.headers.has('content-range')) throw Error('Incomplete HTTP response');
  return resp.json();
}

async function fetchShowtimes(todaytixId) {
  const url = `https://api.todaytix.com/api/v2/shows/${todaytixId}/showtimes`;
  try {
    const resp = await fetchJson(url);
    // This endpoint currently returns a complete array and null pagination.
    // A partial page cannot establish whether two IDs share a curtain time.
    if (!Array.isArray(resp?.data) || (resp.code != null && resp.code !== 200) ||
        resp.partial || resp.success === false || resp.error || (resp.errors != null &&
          (!Array.isArray(resp.errors) || resp.errors.length)) || resp.pagination != null ||
        (resp.showId != null && resp.showId !== todaytixId) ||
        resp.data.some(row => row?.showId != null && row.showId !== todaytixId)) {
      throw Error('Incomplete or mismatched response');
    }
    return resp.data;
  } catch {
    console.warn(`  Warning: Failed to fetch showtimes for TodayTix ID ${todaytixId}`);
    return null;
  }
}

/**
 * Classify a showtime as matinee (m) or evening (e).
 * Primary: use TodayTix daypart field.
 * Fallback: time < 17:00 = matinee.
 */
function classifySlot(showtime) {
  if (showtime.daypart === 'MATINEE') return 'm';
  if (showtime.daypart === 'EVENING') return 'e';
  // Fallback: time-based
  const hour = parseInt((showtime.localTime || '19:00').split(':')[0], 10);
  return hour < 17 ? 'm' : 'e';
}

async function main() {
  const showsData = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  const openShows = showsData.shows.filter(s =>
    (s.status === 'open' || s.status === 'previews') && s.todaytixId
  );
  // Shows that have not opened yet are on sale months ahead (BRO-10206: trip
  // planner). They never count toward the abort checks below, which guard the
  // listings of running shows.
  const upcomingShows = showsData.shows.filter(s => s.status === 'upcoming' && sellerProductIsUnique(s, showsData.shows));

  console.log(`Found ${openShows.length} open and ${upcomingShows.length} upcoming shows with todaytixId`);
  if (LIMIT < Infinity) console.log(`Limiting to ${LIMIT} shows`);

  // curtainVersion describes the schema only. lastUpdated is the freshness clock.
  const result = { lastUpdated: new Date().toISOString(), curtainVersion: 1, shows: {} };
  // Also collect time data for schedule generation (date → { m: "HH:mm", e: "HH:mm" })
  const scheduleData = {};
  const toProcess = [...openShows, ...upcomingShows].slice(0, LIMIT);
  const isUpcoming = new Set(upcomingShows.map(s => s.id));
  const openCount = Math.min(openShows.length, LIMIT);
  let upcomingFetched = 0;
  let upcomingFailed = 0;
  let upcomingSkipped = 0;
  const startedAt = Date.now();
  let fetched = 0;
  let failed = 0;
  let received = 0;
  let excluded = 0;
  let slots = 0;
  let missed = 0;

  for (const show of toProcess) {
    const upcoming = isUpcoming.has(show.id);
    if (upcoming && Date.now() - startedAt >= UPCOMING_BUDGET_MS) { upcomingFailed++; upcomingSkipped++; continue; }
    // Rate limit: 500ms before each upcoming request, whatever the last one returned.
    if (upcoming) await new Promise(r => setTimeout(r, 500));
    let showtimes = await fetchShowtimes(show.todaytixId);
    if (!showtimes) {
      if (upcoming) upcomingFailed++; else failed++;
      continue;
    }
    if (upcoming) {
      // Dates before the run starts belong to an earlier production of the title.
      // Unreadable dates stay in, so the coverage check below sees them.
      const start = earliestPerformance(show);
      if (start) showtimes = showtimes.filter(s => !/^\d{4}-\d{2}-\d{2}/.test(s?.localDate || '') || s.localDate >= start);
    }
    if (showtimes.length === 0) {
      scheduleData[show.id] = {}; // Confirmed empty, not a network failure.
      console.log(`  ${show.title}: no showtimes`);
      continue;
    }

    const entry = { todaytixId: show.todaytixId, showtimes: {}, byCurtain: buildCurtainIndex(showtimes) };
    const coverage = curtainCoverage(showtimes, entry.byCurtain);
    if (upcoming) {
      // Same 5% limit as the running shows, per show: a calendar with holes reads as days off.
      if (coverage.excluded * 20 > showtimes.length || coverage.missed * 20 > coverage.slots) { upcomingFailed++; continue; }
    } else {
      received += showtimes.length;
      excluded += coverage.excluded;
      slots += coverage.slots;
      missed += coverage.missed;
    }
    const showSchedule = {}; // date → { m: time, e: time }

    // Group showtimes by date first, then classify
    const byDate = groupScheduleTimes(showtimes);

    for (const [date, dayShowtimes] of Object.entries(byDate)) {
      entry.showtimes[date] = {};
      showSchedule[date] = {};

      if (dayShowtimes.length === 1) {
        // Single show: use daypart or time-based classification
        const st = dayShowtimes[0];
        const slot = classifySlot(st);
        entry.showtimes[date][slot] = st.id;
        showSchedule[date][slot] = st.localTime || null;
      } else {
        // Multiple shows: earliest = matinee, latest = evening
        dayShowtimes.sort((a, b) => (a.localTime || '').localeCompare(b.localTime || ''));
        const earliest = dayShowtimes[0];
        const latest = dayShowtimes[dayShowtimes.length - 1];
        entry.showtimes[date].m = earliest.id;
        showSchedule[date].m = earliest.localTime || null;
        if (latest !== earliest) {
          entry.showtimes[date].e = latest.id;
          showSchedule[date].e = latest.localTime || null;
        }
      }
      // Keep the time on the calendar even if the ID is in doubt. An
      // undefined slot still counts in the coverage check but drops out
      // of the saved JSON, so old readers use the ordinary show link.
      for (const [slot, id] of Object.entries(entry.showtimes[date])) {
        if (entry.byCurtain[date + 'T' + showSchedule[date][slot]] !== id) {
          entry.showtimes[date][slot] = undefined;
        }
      }
    }

    const dateCount = Object.keys(entry.showtimes).length;
    if (!dateCount) { if (upcoming) upcomingFailed++; else failed++; continue; }
    result.shows[show.id] = entry;
    scheduleData[show.id] = showSchedule;
    if (upcoming) upcomingFetched++; else fetched++;
    console.log(`  ${show.title}: ${showtimes.length} showtimes across ${dateCount} dates`);

    // Rate limit: 500ms between shows
    if (!upcoming) await new Promise(r => setTimeout(r, 500));
  }

  console.log(`\nFetched showtimes for ${fetched}/${openCount} open shows and ${upcomingFetched}/${toProcess.length - openCount} upcoming (${upcomingFailed} failed)`);

  // Safety guard: abort if we fetched dramatically fewer shows than expected
  // (prevents silent data loss from API outage)
  if (LIMIT === Infinity && fetched < openCount * 0.5) {
    console.error(`ERROR: Only fetched ${fetched}/${openCount} shows (< 50%). TodayTix API may be down. Aborting to preserve existing data.`);
    process.exit(1);
  }

  if (failed || excluded) {
    console.warn(`::warning::${failed}/${openCount} requests failed. Excluded ${excluded}/${received} invalid or ambiguous performances.`);
  }
  if (upcomingFailed) {
    console.warn(`::warning::${upcomingFailed}/${toProcess.length - openCount} requests for upcoming shows failed${upcomingSkipped ? ` (${upcomingSkipped} not asked for: out of time)` : ''}.`);
  }
  if (LIMIT === Infinity && failed * 10 > openCount) {
    throw Error('Over 10% of showtime requests failed. Keeping the prior listings.');
  }
  const openListings = Object.fromEntries(Object.entries(result.shows).filter(([id]) => !isUpcoming.has(id)));
  if (LIMIT === Infinity && (excluded * 20 > received || missed * 20 > slots || !healthyCurtainCoverage(openListings))) {
    console.error('ERROR: Too few performance IDs have a unique local time. Keeping the prior listings.');
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log('\n[DRY RUN] Would write to', OUTPUT_PATH);
    console.log('Sample:', JSON.stringify(Object.entries(result.shows).slice(0, 2), null, 2));
  }

  const previous = fs.readFileSync(SCHEDULES_PATH, 'utf8');
  const priorFeed = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
  const schedules = mergeSchedules({
    previous: JSON.parse(previous), catalog: showsData.shows, priorFeed,
    seller: { feed: result, dates: scheduleData },
  });
  console.log('Schedules: ' + Object.keys(schedules.shows).length + ' shows, ' +
    Object.keys(schedules.supplements).length + ' supplemental');
  if (!DRY_RUN) {
    // Both complete files must exist before replacing either. Publish the ID
    // lookup last. The workflow commits both and the archive only on success.
    const temp = fs.mkdtempSync(path.join(path.dirname(OUTPUT_PATH), '.showtimes-'));
    const backup = path.join(temp, 'previous');
    let keepBackup = false;
    try {
      fs.writeFileSync(path.join(temp, 'times'), JSON.stringify(result, null, 2) + '\n');
      fs.writeFileSync(path.join(temp, 'schedule'), JSON.stringify(schedules, null, 2) + '\n');
      fs.writeFileSync(backup, previous);
      fs.renameSync(path.join(temp, 'schedule'), SCHEDULES_PATH);
      try {
        fs.renameSync(path.join(temp, 'times'), OUTPUT_PATH);
      } catch (err) {
        try {
          fs.renameSync(backup, SCHEDULES_PATH);
        } catch (restoreError) {
          keepBackup = true;
          throw new Error(`Feed publish failed (${err.message}). Schedule rollback failed (${restoreError.message}). Restore from ${backup}`);
        }
        throw err;
      }
    } finally {
      if (!keepBackup) fs.rmSync(temp, { recursive: true, force: true });
    }
    console.log(`Wrote ${OUTPUT_PATH} (${(fs.statSync(OUTPUT_PATH).size / 1024).toFixed(1)}KB)`);
  }
  // Archive the outgoing snapshot only after the replacement succeeds.
  // As before, an archive error cannot block the daily refresh.
  try {
    const a = archiveOutgoingSchedule(JSON.parse(previous), schedules.currentMonday, { dryRun: DRY_RUN });
    console.log(`Schedules: history +${a.added} show-weeks archived, ${a.updated} revised (${a.shows} shows)`);
  } catch (err) {
    console.log(`::warning::Schedules: could not archive past weeks: ${err.message}`);
  }
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
