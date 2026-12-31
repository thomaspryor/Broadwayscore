#!/usr/bin/env node
// shared-art-guard-ok: only checks that the image folder is there, never writes art
/**
 * check-show-freshness.js
 *
 * Comprehensive freshness check for Broadway show data:
 * 1. Auto-closes shows when their closingDate passes
 * 2. Reports shows closing soon
 * 3. Flags missing/incomplete data (images, synopsis, tickets, etc.)
 * 4. Generates a data quality report
 *
 * Usage: node scripts/check-show-freshness.js [--dry-run] [--json]
 */

const fs = require('fs');
const path = require('path');
const { classifyBadSynopsis } = require('./lib/synopsis-validation');
const { imageOnDisk } = require('./lib/show-images');
const showsWriteGuard = require('./lib/shows-write-guard');

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `check-show-freshness.js — Comprehensive freshness check for Broadway show data:.

Usage:
  node scripts/check-show-freshness.js [options]
  node scripts/check-show-freshness.js --help, -h    print this usage and exit
`;

// --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
if (require.main === module && hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }
const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const GROSSES_FILE = path.join(__dirname, '..', 'data', 'grosses.json');
const REPORT_FILE = path.join(__dirname, '..', 'data', 'freshness-report.json');

const dryRun = process.argv.includes('--dry-run');
const jsonOutput = process.argv.includes('--json');

function loadGrosses() {
  try {
    return JSON.parse(fs.readFileSync(GROSSES_FILE, 'utf8'));
  } catch (e) {
    return null;
  }
}

function checkGrossesFreshness() {
  const grosses = loadGrosses();
  if (!grosses) {
    return { status: 'missing', message: 'grosses.json not found' };
  }

  const result = {
    lastUpdated: grosses.lastUpdated,
    weekEnding: grosses.weekEnding,
    showCount: Object.keys(grosses.shows || {}).length,
    status: 'ok',
    daysStale: 0,
  };

  // Check if data is stale (more than 10 days old)
  if (grosses.lastUpdated) {
    const lastUpdate = new Date(grosses.lastUpdated);
    const now = new Date();
    const daysSinceUpdate = Math.floor((now - lastUpdate) / (1000 * 60 * 60 * 24));
    result.daysStale = daysSinceUpdate;

    if (daysSinceUpdate > 10) {
      result.status = 'stale';
      result.message = `Grosses data is ${daysSinceUpdate} days old (last updated ${grosses.lastUpdated.split('T')[0]})`;
    } else if (daysSinceUpdate > 7) {
      result.status = 'warning';
      result.message = `Grosses data is ${daysSinceUpdate} days old - update expected soon`;
    }
  }

  // Check week ending date
  if (grosses.weekEnding) {
    // Parse M/D/YYYY format
    const parts = grosses.weekEnding.split('/');
    if (parts.length === 3) {
      const weekEnd = new Date(parts[2], parts[0] - 1, parts[1]);
      const now = new Date();
      const daysSinceWeekEnd = Math.floor((now - weekEnd) / (1000 * 60 * 60 * 24));

      // If week ended more than 10 days ago, data might be stale
      if (daysSinceWeekEnd > 10 && result.status === 'ok') {
        result.status = 'warning';
        result.message = `Week ending ${grosses.weekEnding} is ${daysSinceWeekEnd} days ago`;
      }
    }
  }

  return result;
}

function loadShows() {
  const data = showsWriteGuard.loadShows();
  return data;
}

function saveShows(data) {
  showsWriteGuard.saveShows(data);
}

function isDatePassed(dateStr) {
  if (!dateStr) return false;
  const closeDate = new Date(dateStr);
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  closeDate.setHours(0, 0, 0, 0);
  return closeDate < today;
}

function daysUntil(dateStr) {
  if (!dateStr) return null;
  const closeDate = new Date(dateStr);
  const today = new Date();
  const diffTime = closeDate.getTime() - today.getTime();
  return Math.ceil(diffTime / (1000 * 60 * 60 * 24));
}

// A national tour sells per stop, not through show.ticketLinks: its links live
// in data/tour-tickets.json (fetch-tour-tickets.js). Counting only
// show.ticketLinks flagged tours that have on-sale stop links as missing_tickets (BRO-5455).
function loadTourTickets() {
  try {
    const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'tour-tickets.json'), 'utf8'));
    // Non-enumerable so callers that iterate tour ids never see it.
    return Object.defineProperty(file.tours || {}, '__regional', { value: file.regional || {}, enumerable: false });
  } catch (e) {
    console.warn(`WARN: could not read data/tour-tickets.json (${e.code || e.message}); tours will be flagged missing_tickets`);
    return {};
  }
}

function loadTourSchedules() {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'tour-schedules.json'), 'utf8')).tours || {};
  } catch (e) {
    console.warn(`WARN: could not read data/tour-schedules.json (${e.code || e.message}); tours without on-sale stop links will be flagged missing_tickets`);
    return {};
  }
}

// BRO-5455: a tour with a published stop schedule sells through each stop's
// local venue; the only link source (fetch-tour-tickets.js, TodayTix) fills
// the button when a stop goes on sale there. Until then no pipeline can fill
// it, so it is reported as medium 'tour_tickets_not_on_sale', not the
// high-severity 'missing_tickets' that reddens the digest every day.
// Only a schedule with a stop still to play counts, or one whose last stop ended
// so recently that enrich-tour-dates.js is still waiting for new dates before it
// closes the tour: there is nothing to sell (BRO-10359). After that, every listed
// stop being over is a stale schedule or a stale 'open', both real gaps.
function hasTourSchedule(show, tourSchedules, today = new Date().toISOString().slice(0, 10)) {
  if (show.category !== 'tour') return false;
  const entry = tourSchedules && tourSchedules[show.id];
  if (!entry || !Array.isArray(entry.stops)) return false;
  const { CLOSED_AFTER_QUIET_DAYS } = require('./lib/tour-schedule');
  const from = new Date(Date.parse(today) - (CLOSED_AFTER_QUIET_DAYS + 3) * 86400000).toISOString().slice(0, 10); // + 3 days for the daily job
  return entry.stops.some(s => s && typeof (s.end || s.start) === 'string' && (s.end || s.start) >= from);
}

function hasTourTickets(show, tourTickets, regionalTickets = {}) {
  // Mirror the site (data-tour-schedule.ts getTourStopTickets): only an
  // on-sale row becomes a ticket link, so onSale:false rows do not cover a tour.
  // BRO-8535: a regional show's matched TodayTix listing (tour-tickets.json
  // `regional`, merged in by src/lib/ticket-link-merge.js) covers it the same way.
  if (show.category !== 'tour') {
    const r = regionalTickets && regionalTickets[show.id];
    return Boolean(r && r.onSale && r.url);
  }
  const links = tourTickets && tourTickets[show.id];
  return Array.isArray(links) && links.some(l => l && l.onSale && l.url);
}

// BRO-7437: the site's buy-button predicate (TicketButtonsAB.tsx): with no
// ticketLinks, a populated officialUrl still renders "Visit Official Site"
// (BRO-166, owner decision 2026-08-04: an unmonetized official/venue link
// beats no link). ob-discovery-ticket-links.js writes officialUrl precisely to
// close this gap, so counting it as missing_tickets meant that producer's
// output could never clear the health row. It stays visible as a medium
// 'tickets_official_site_only' (no affiliate link yet), not a high gap.
function hasOfficialSiteButton(show) {
  return typeof show.officialUrl === 'string' && /^https?:\/\//i.test(show.officialUrl.trim());
}

// BRO-7833: the site's poster predicate. True when the poster file is absent
// field is EMPTY and the thumbnail or hero the poster slot falls back to is on
// disk. A non-empty poster path with no file behind it (phantom) is truthy, so
// surfaces such as FeaturedRowServer pick it and render a broken image with no
// fallback: that stays high missing_poster until the path is healed.
function posterRendersFromFallback(show) {
  const poster = show?.images?.poster;
  const posterEmpty = poster == null || (typeof poster === 'string' && poster.trim() === '');
  return posterEmpty && !imageOnDisk(poster) &&
    (imageOnDisk(show?.images?.thumbnail) || imageOnDisk(show?.images?.hero));
}

function checkShowCompleteness(show, tourTickets = {}, tourSchedules = {}) {
  const issues = [];
  const isOpen = show.status === 'open';

  // Images — imageOnDisk(), not truthiness. A phantom /images/ path (written at
  // add-time with no file behind it) is truthy, which is how the-gin-game-2026
  // stayed live for two weeks rendering the placeholder with this monitor
  // reporting it covered (2026-07-31). Shared predicate so "covered" means the
  // same thing here, in validate-data.js, and in fetch-show-images --missing.
  //
  // BRO-7833: every poster slot on the site (ShowImage source chains in
  // ShowHeroRedesign, ShowListCard, MiniShowCard, RelatedShows,
  // FeaturedRowServer) falls back poster -> thumbnail -> hero, so a show with
  // no poster file but a thumbnail or hero on disk renders an image, not a
  // blank. Counting it high-severity put ~13 rendering shows (mostly regional
  // rows where the image filler finds only square art) on the daily health
  // row every day. It stays visible as medium 'poster_from_fallback'; the
  // image filler still retries it (fetch-show-images-auto.js --missing and
  // auto-fix checkMissingImages read the poster field themselves).
  if (!imageOnDisk(show.images?.poster)) {
    if (posterRendersFromFallback(show)) {
      issues.push({ type: 'poster_from_fallback', severity: 'medium' });
    } else {
      issues.push({ type: 'missing_poster', severity: 'high' });
    }
  }
  if (!imageOnDisk(show.images?.hero)) {
    issues.push({ type: 'missing_hero', severity: 'medium' });
  }
  if (!imageOnDisk(show.images?.thumbnail)) {
    issues.push({ type: 'missing_thumbnail', severity: 'low' });
  }

  // Synopsis — absent, refusal, generic placeholder, stale future-tense, or
  // otherwise invalid (accessibility/marketing/truncated). Length alone is not
  // enough — see classifyBadSynopsis in lib/synopsis-validation.js.
  const syn = classifyBadSynopsis(show);
  if (syn.bad) {
    const type = syn.reason === 'placeholder' ? 'placeholder_synopsis'
      : syn.reason === 'stale' ? 'stale_synopsis'
      : 'missing_synopsis';
    issues.push({ type, severity: 'high' });
  }

  // Ticket links (only for open shows)
  if (isOpen && (!show.ticketLinks || show.ticketLinks.length === 0) && !hasTourTickets(show, tourTickets, tourTickets.__regional)) {
    if (hasOfficialSiteButton(show)) {
      issues.push({ type: 'tickets_official_site_only', severity: 'medium' });
    } else if (hasTourSchedule(show, tourSchedules)) {
      issues.push({ type: 'tour_tickets_not_on_sale', severity: 'medium' });
    } else {
      issues.push({ type: 'missing_tickets', severity: 'high' });
    }
  }

  // Cast & Creative
  if (!show.cast || show.cast.length === 0) {
    issues.push({ type: 'missing_cast', severity: 'medium' });
  }
  if (!show.creativeTeam || show.creativeTeam.length === 0) {
    issues.push({ type: 'missing_creative', severity: 'medium' });
  }

  // Runtime
  if (!show.runtime) {
    issues.push({ type: 'missing_runtime', severity: 'low' });
  }

  // Age recommendation
  if (!show.ageRecommendation) {
    issues.push({ type: 'missing_age_rec', severity: 'low' });
  }

  // Closing date for open shows (informational, not an issue)
  if (isOpen && !show.closingDate) {
    issues.push({ type: 'no_closing_date', severity: 'info' });
  }

  return issues;
}

/**
 * What every open show still lacks. Shared by the report and by the health check
 * (readCurrentFreshness below), so the two cannot disagree.
 */
function openShowDataQuality(shows, { tourTickets = {}, tourSchedules = {}, openIds = null } = {}) {
  const quality = { complete: [], hasIssues: [], byIssueType: {} };
  for (const show of shows) {
    if (openIds ? !openIds.has(show.id) : show.status !== 'open') continue;
    if (show.closingDate && isDatePassed(show.closingDate)) continue;
    const issues = checkShowCompleteness(show, tourTickets, tourSchedules);
    if (issues.every((i) => i.severity === 'info')) { quality.complete.push(show.id); continue; }
    quality.hasIssues.push({ id: show.id, title: show.title, issues });
    for (const issue of issues) (quality.byIssueType[issue.type] ||= []).push(show.title);
  }
  return quality;
}

/**
 * The same report, worked out from the show data as it is now. The stored one is
 * rebuilt two or three times a day, so a show repaired after it stayed in the
 * digest (BRO-10359: a tour listed at 22:39 from a 14:11 report, its link long
 * filled). `generatedAt` is the show data's own date, so an old local copy reads
 * as stale and never as proof that a gap is filled. The stored report is used when
 * it is the newer of the two, or when show data or images are not checked out.
 */
function readCurrentFreshness({ dataDir = path.dirname(SHOWS_FILE), imagesDir = path.join(__dirname, '..', 'public', 'images', 'shows'), now = Date.now() } = {}) {
  const { readFreshnessReport, FRESHNESS_MAX_AGE_H } = require('./lib/digest-snapshots.js');
  const stored = readFreshnessReport({ dataDir, now });
  let data = null;
  try { data = JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf8')); } catch { /* not checked out here */ }
  const asOf = Date.parse(data?._meta?.lastUpdated);
  if (!Array.isArray(data?.shows) || !data.shows.length || !Number.isFinite(asOf) || !fs.existsSync(imagesDir)) return stored;
  if (Date.parse(stored.generatedAt) >= asOf) return stored;
  const generatedAt = new Date(asOf).toISOString();
  if (now - asOf >= FRESHNESS_MAX_AGE_H * 3600e3) return { status: 'stale', snapshot: null, generatedAt };
  const dataQuality = openShowDataQuality(data.shows, { tourTickets: loadTourTickets(), tourSchedules: loadTourSchedules() });
  return { status: 'fresh', generatedAt, snapshot: { generatedAt, dataQuality } };
}

function checkFreshness() {
  const timestamp = new Date().toISOString();
  const dateStr = timestamp.split('T')[0];

  if (!jsonOutput) {
    console.log('='.repeat(60));
    console.log('BROADWAY SHOW DATA FRESHNESS CHECK');
    console.log('='.repeat(60));
    console.log(`Date: ${dateStr}`);
    console.log(`Mode: ${dryRun ? 'DRY RUN (no changes)' : 'LIVE'}`);
    console.log('');
  }

  const data = loadShows();
  const allShows = data.shows;
  const openShows = allShows.filter(s => s.status === 'open');
  const closedShows = allShows.filter(s => s.status === 'closed');

  // Check grosses freshness
  const grossesStatus = checkGrossesFreshness();

  const report = {
    generatedAt: timestamp,
    summary: {
      totalShows: allShows.length,
      openShows: openShows.length,
      closedShows: closedShows.length,
    },
    grosses: grossesStatus,
    statusChanges: {
      autoClosed: [],
    },
    closingSoon: [],
    dataQuality: {
      complete: [],
      hasIssues: [],
      byIssueType: {},
    },
  };

  // Check status changes
  for (const show of openShows) {
    if (show.closingDate && isDatePassed(show.closingDate)) {
      report.statusChanges.autoClosed.push({
        id: show.id,
        title: show.title,
        closingDate: show.closingDate,
      });

      if (!dryRun) {
        show.status = 'closed';
      }
    } else if (show.closingDate) {
      const days = daysUntil(show.closingDate);
      if (days !== null && days <= 60 && days > 0) {
        report.closingSoon.push({
          id: show.id,
          title: show.title,
          closingDate: show.closingDate,
          daysLeft: days,
        });
      }
    }
  }

  // Sort closing soon by days left
  report.closingSoon.sort((a, b) => a.daysLeft - b.daysLeft);

  // Check data completeness for open shows
  report.dataQuality = openShowDataQuality(allShows, {
    tourTickets: loadTourTickets(), tourSchedules: loadTourSchedules(),
    // A show auto-closed above is no longer open (live mode flips its status;
    // dry runs must report the same set), so its gaps are not open-show gaps.
    openIds: new Set(openShows.map((s) => s.id)),
  });

  // Save shows if changes made
  if (!dryRun && report.statusChanges.autoClosed.length > 0) {
    saveShows(data);
  }

  // Save report
  if (!dryRun) {
    fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + '\n');
  }

  // Output
  if (jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printReport(report);
  }

  // GitHub Actions outputs
  if (report.statusChanges.autoClosed.length > 0 && !dryRun) {
    const closedNames = report.statusChanges.autoClosed.map(s => s.title).join(', ');
    console.log('');
    console.log(`::notice::Auto-closed ${report.statusChanges.autoClosed.length} shows: ${closedNames}`);
  }

  return report;
}

function printReport(report) {
  // Box Office Data Status
  if (report.grosses) {
    const g = report.grosses;
    const icon = g.status === 'ok' ? '✅' : g.status === 'warning' ? '⚠️' : g.status === 'stale' ? '🔴' : '❓';
    console.log('BOX OFFICE DATA:');
    console.log('-'.repeat(40));
    console.log(`  ${icon} Week ending: ${g.weekEnding || 'unknown'}`);
    console.log(`     Last updated: ${g.lastUpdated ? g.lastUpdated.split('T')[0] : 'unknown'} (${g.daysStale} days ago)`);
    console.log(`     Shows tracked: ${g.showCount}`);
    if (g.message) {
      console.log(`     Status: ${g.message}`);
    }
    console.log('');
  }

  // Status Changes
  if (report.statusChanges.autoClosed.length > 0) {
    console.log('AUTO-CLOSED (closing date passed):');
    console.log('-'.repeat(40));
    for (const show of report.statusChanges.autoClosed) {
      console.log(`  ❌ ${show.title} (closed ${show.closingDate})`);
    }
    console.log('');
  }

  // Closing Soon
  if (report.closingSoon.length > 0) {
    console.log('CLOSING SOON (within 60 days):');
    console.log('-'.repeat(40));
    for (const show of report.closingSoon) {
      const urgency = show.daysLeft <= 7 ? '🔴' : show.daysLeft <= 14 ? '🟡' : '🟢';
      console.log(`  ${urgency} ${show.title}: ${show.daysLeft} days (${show.closingDate})`);
    }
    console.log('');
  }

  // Data Quality Issues
  const issueTypes = Object.keys(report.dataQuality.byIssueType);
  if (issueTypes.length > 0) {
    console.log('DATA QUALITY ISSUES (open shows):');
    console.log('-'.repeat(40));

    const severityOrder = ['missing_poster', 'poster_from_fallback', 'missing_synopsis', 'placeholder_synopsis', 'stale_synopsis', 'missing_tickets', 'tour_tickets_not_on_sale', 'tickets_official_site_only', 'missing_hero', 'missing_cast', 'missing_creative', 'missing_thumbnail', 'missing_runtime', 'missing_age_rec', 'no_closing_date'];
    const sortedTypes = issueTypes.sort((a, b) => severityOrder.indexOf(a) - severityOrder.indexOf(b));

    for (const type of sortedTypes) {
      const shows = report.dataQuality.byIssueType[type];
      const label = type.replace(/_/g, ' ').replace(/^missing /, '⚠️  Missing ').replace(/^no /, '📋 No ');
      console.log(`  ${label}: ${shows.length} shows`);
      if (shows.length <= 5) {
        for (const title of shows) {
          console.log(`      - ${title}`);
        }
      } else {
        for (const title of shows.slice(0, 3)) {
          console.log(`      - ${title}`);
        }
        console.log(`      ... and ${shows.length - 3} more`);
      }
    }
    console.log('');
  }

  // Summary
  console.log('='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));
  console.log(`Total shows: ${report.summary.totalShows} (${report.summary.openShows} open, ${report.summary.closedShows} closed)`);
  console.log(`Auto-closed today: ${report.statusChanges.autoClosed.length}`);
  console.log(`Closing within 60 days: ${report.closingSoon.length}`);
  console.log(`Open shows with complete data: ${report.dataQuality.complete.length}/${report.summary.openShows}`);
  console.log(`Open shows with issues: ${report.dataQuality.hasIssues.length}`);
}

module.exports = { checkShowCompleteness, openShowDataQuality, readCurrentFreshness, hasTourTickets, hasTourSchedule, hasOfficialSiteButton, posterRendersFromFallback };

// Run
if (require.main === module) checkFreshness();
