#!/usr/bin/env node
/**
 * fetch-tour-schedules.js (BRO-4601): every listed national tour's engagement
 * list (city, venue, dates), for the "Now in / Next" lines and the tour
 * schedule on show pages.
 *
 * Same source and parsing as enrich-tour-dates.js: Tours To You via
 * fetchSchedule, split into tours by segmentTourRows, and the segment that
 * matches the tour's launch date picked by pickSegment. A tour whose page
 * parses to nothing keeps its previous stops: silence never clears a schedule.
 *
 * Writes data/tour-schedules.json:
 *   { tours: { <id>: { source, updatedAt, stops: [{ city, venue, start, end }] } } }
 *
 * Usage:
 *   node scripts/fetch-tour-schedules.js            all running/upcoming tours
 *   node scripts/fetch-tour-schedules.js --show=ID  one tour
 *
 * Run daily by .github/workflows/fetch-tour-schedules.yml. The file is written
 * only when some tour's stops changed (updatedAt marks that tour's change), so
 * an unchanged day commits nothing. Exits 1 when more than half the tours
 * could not be read, so a dead source shows up as a failed run.
 */

// venue-write-guard-ok: writes data/tour-schedules.json stop objects (city/venue/dates of a tour engagement), never a shows.json venue.
const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { segmentTourRows, pickSegment, currentSegment, parseTourSchedule, duplicateScheduleOf, singleCompanyPath, pruneOrphanSchedules, settleSavedStops, scheduleFetchTargets, unparsedForTour } = require('./lib/tour-schedule');
const { fetchSchedule } = require('./lib/tours-to-you');
const { createRunBudget } = require('./lib/run-budget');

const ROOT = path.join(__dirname, '..');
const SHOWS_PATH = path.join(ROOT, 'data', 'shows.json');
const OUT_PATH = path.join(ROOT, 'data', 'tour-schedules.json');
const OVERRIDES_PATH = path.join(ROOT, 'data', 'tour-stop-overrides.json');
const { validateOverrides, applyStopOverrides, applyAllOverrides, companyRuleChanged, isAllCompanies, withAddedStops } = require('./lib/tour-stop-overrides');

const iso = d => d.toISOString().slice(0, 10);
// Tours To You answered 429 to 3 of 13 back-to-back requests (BRO-4601).
const PAUSE_MS = 6000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** The tour's stored launch is within 14 days of these stops' first engagement. */
function opensWith(tour, stops) {
  if (!tour || !tour.openingDate || !stops.length) return false;
  return Math.abs(Date.parse(stops[0].start) - Date.parse(String(tour.openingDate).slice(0, 10))) <= 14 * 86400000;
}

/**
 * Rows still running on or after the launch day. Mirrors tour-page-audit's
 * stops-before-opening (a stop that ENDS before openingDate), so a one-night
 * stop days before launch is dropped (Dirty Dancing's Utica, BRO-4978) while an
 * opening engagement that starts a day or two early is kept (Lion King's Wichita).
 */
function rowsFromLaunch(rows, tour) {
  if (!tour || !tour.openingDate) return rows;
  const launch = Date.parse(`${String(tour.openingDate).slice(0, 10)}T00:00:00Z`);
  return rows.filter(r => r.end.getTime() >= launch);
}

/** The stops of the segment that is this tour, or null. Pure. */
const MAX_LAYOFF_DAYS = 365;
/** Per-tour layoff allowance from data/tour-stop-overrides.json `layoffAllowances` (BRO-8456). Pure. */
function layoffFor(allowances, tourId) {
  const a = (allowances || []).find(x => x.tourId === tourId);
  return a ? a.maxLayoffDays : undefined;
}

/**
 * A tour whose launch is older than anything Tours To You still lists (Spamilton:
 * 2018 launch, page rows from Dec 2021) can match no segment by its launch.
 * Only for tours listed in tour-stop-overrides.json `latestEraTours` (an open tour
 * with an old launch otherwise takes no schedule: a new company's page is not
 * its own). While it is open and its latest multi-stop leg ran within the last 120 days
 * (or is still ahead), that leg is its schedule (BRO-8456). Pure.
 */
function latestEraSegment(segments, tour, now = new Date()) {
  if (!tour || tour.closingDate || !tour.openingDate || !segments.length) return null;
  const launch = Date.parse(`${String(tour.openingDate).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(launch) || launch >= segments[0].start.getTime() - 7 * 86400000) return null;
  const legs = segments.filter(s => s.rows.length > 1);
  const last = legs[legs.length - 1];
  return last && last.end.getTime() >= now.getTime() - 120 * 86400000 ? last : null;
}

/** A long city run that has its own page (Hamilton, Chicago 2023) is that page's, never also a stop here. Pure. */
function hasOwnPage(row, tour, shows) {
  const norm = t => String(t || '').trim().toLowerCase();
  return (shows || []).some(s => s.category === 'regional' && norm(s.title) === norm(tour.title)
    && norm(s.venue).endsWith(norm(row.city)) && s.openingDate
    && row.start.getTime() <= Date.parse(s.closingDate || '9999-12-31') && row.end.getTime() >= Date.parse(s.openingDate));
}

function tourStops(tour, html, now = new Date(), opts = {}) {
  const parsed = parseTourSchedule(html);
  const segments = segmentTourRows(parsed);
  for (const d of unparsedForTour(parsed.unparsedDates, tour)) console.log(`::warning::${tour.id}: could not read date "${d}"; that stop is missing`);
  // Several companies on one page of ours: keep every stop between its launch and its close,
  // across the 2020-21 shutdown too (BRO-10189). A closed tour only, so a new company never joins.
  if (opts.allCompanies && tour.openingDate && tour.closingDate) {
    const close = Date.parse(`${String(tour.closingDate).slice(0, 10)}T00:00:00Z`);
    const all = rowsFromLaunch(segments.flatMap(s => s.rows), tour).filter(r => r.start.getTime() <= close && !hasOwnPage(r, tour, opts.shows));
    // The source has the same dates twice for one city under two houses (Detroit 2019): the first stands.
    const once = all.filter((r, i) => !all.slice(0, i).some(x => x.city === r.city && +x.start === +r.start && +x.end === +r.end));
    return once.length ? once.map(r => ({ city: r.city, venue: r.venue, start: iso(r.start), end: iso(r.end) })) : null;
  }
  // The segment holding the launch; else the one running now, when it began
  // after the launch (Wicked's page starts in Oct 2021, after its Aug 2021
  // restart, BRO-4601).
  // Within 120 days of the launch only (Wicked: 85), so an old tour still
  // marked open never takes a new company's schedule (code review).
  const running = currentSegment(segments, now);
  const launchMs = tour.openingDate ? Date.parse(`${String(tour.openingDate).slice(0, 10)}T00:00:00Z`) : NaN;
  const lag = running ? running.start.getTime() - launchMs : NaN;
  const segment = pickSegment(segments, tour, '')
    || (running && lag >= 0 && lag <= 120 * 86400000 ? running : null)
    || (opts.latestEra ? latestEraSegment(segments, tour, now) : null);
  if (!segment) return null;
  // Only the current era: a long-running title's page can run several
  // companies together back to 2020 (Hamilton); stops before this tour's
  // launch belong to an earlier company (BRO-4601).
  // ...and none after it closed: A Beautiful Noise's page runs a second
  // company on from Oct 2026 after the first closed in July.
  const until = tour.closingDate ? Date.parse(`${String(tour.closingDate).slice(0, 10)}T00:00:00Z`) : Infinity;
  // A still-open tour whose leg has ended carries on into the page's next leg
  // (Kinky Boots: Jul 2026, then Mar 2027). A closed tour's later leg is a new
  // company, which the closingDate cut below already keeps out. A layoff
  // longer than a year reads as a new company, never this tour's next leg.
  let pool = segment.rows;
  const legOver = segment.rows[segment.rows.length - 1].end < now;
  if (!tour.closingDate && legOver) pool = segments.slice(segments.indexOf(segment)).flatMap(s => s.rows);
  // A closed tour whose closing is a later block's last stop played through the break between them
  // (Pretty Woman: May 2024 to January 2025, closed May 2025; BRO-10359).
  const after = segments.slice(segments.indexOf(segment) + 1);
  const endsIn = tour.closingDate ? after.findIndex(s => s.rows.length > 1 && Math.abs(s.end.getTime() - until) <= 86400000) : -1;
  if (endsIn >= 0) pool = segment.rows.concat(...after.slice(0, endsIn + 1).map(s => s.rows));
  const inRange = rowsFromLaunch(pool, tour).filter(r => r.start.getTime() <= until);
  // One company can't play two cities at once. Pages that run several
  // companies in one "Past Seasons" table (Hamilton, Lion King, Six) or list
  // a stop twice in error (Outsiders: DC and Chicago both Aug 2026) leave
  // overlapping rows; keep the single path from the launch stop (BRO-4723).
  const { kept: rows, dropped } = singleCompanyPath(inRange, pool === segment.rows ? undefined : (opts.maxLayoffDays || MAX_LAYOFF_DAYS));
  // Another company's stops are real shows people saw (Hamilton, San Francisco, Nov 2024): kept apart,
  // for matching diary visits only (BRO-10189). Only rows playing while this one played: a row after a
  // long gap is a later production, and a run with its own page belongs to that page.
  const alongside = dropped.filter(r => rows.some(k => k.start <= r.end && r.start <= k.end) && !hasOwnPage(r, tour, opts.shows));
  if (opts.onOtherCompany && alongside.length) opts.onOtherCompany(alongside.map(r => ({ city: r.city, venue: r.venue, start: iso(r.start), end: iso(r.end) })));
  for (const r of dropped) console.log(`::warning::${tour.id}: dropped overlapping stop ${r.city} ${iso(r.start)}..${iso(r.end)}`);
  return rows.length ? rows.map(r => ({ city: r.city, venue: r.venue, start: iso(r.start), end: iso(r.end) })) : null;
}

/**
 * A fetched tour's stops with the hand fixes and the end-of-run rules applied,
 * so the compare with the saved stops sees what will be saved: a stop the
 * rules drop every day must not read as a change every day. Pure.
 */
function fetchedStops(tour, raw, overrides, { report, onDrop = () => {} } = {}) {
  if (!raw) return null;
  const one = { [tour.id]: { stops: applyStopOverrides(tour.id, raw, overrides, report) } };
  settleSavedStops(one, [tour]).dropped.forEach(onDrop);
  return one[tour.id].stops;
}

/**
 * The end of a run, over every saved schedule: tours fetched today and tours
 * kept from a previous run (fetch failed / not reached / closed) alike.
 * Mutates `tours`; returns the number of changes.
 */
function finishSchedules(tours, shows, overrides, { report, addStops, onDrop = () => {} } = {}) {
  const fixed = applyAllOverrides(tours, overrides, report, addStops);
  const { dropped, sorted } = settleSavedStops(tours, shows);
  dropped.forEach(onDrop);
  return fixed.length + dropped.length + sorted.length;
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { console.log('fetch-tour-schedules.js [--show=ID]'); return; }
  const only = (argv.find(a => a.startsWith('--show=')) || '').split('=')[1] || null;

  const shows = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8')).shows;
  const out = fs.existsSync(OUT_PATH) ? JSON.parse(fs.readFileSync(OUT_PATH, 'utf8')) : { tours: {} };
  // A closed tour is fetched until it has a schedule (BRO-4656): the review
  // sweep and stop-review discovery date reviews against its stops, and half
  // the tours (every closed one) had none.
  let changed = 0;
  // Manual date fixes (BRO-7271) are re-applied to every fetch so they survive.
  const overrides = fs.existsSync(OVERRIDES_PATH) ? JSON.parse(fs.readFileSync(OVERRIDES_PATH, 'utf8')) : { overrides: [] };
  const overrideErrs = validateOverrides(overrides);
  if (overrideErrs.length) { console.error(`::error::tour-stop-overrides.json invalid: ${overrideErrs.join('; ')}`); process.exit(1); }
  const warned = new Set();
  const reportOverride = ({ override: o, status }) => {
    const k = `${status}|${o.tourId}|${o.start}`;
    if (status !== 'applied' && !warned.has(k)) { warned.add(k); console.log(`::warning::tour-stop override ${o.tourId} ${o.start} is ${status} (upstream differs from \`was\`); delete or update it in data/tour-stop-overrides.json`); }
  };
  for (const id of pruneOrphanSchedules(out.tours, shows)) {
    console.log(`::warning::${id}: not a tour in shows.json; saved schedule dropped`);
    changed++;
  }
  const targets = scheduleFetchTargets(shows, out.tours, only);
  if (!only) targets.push(...shows.filter(s => s.category === 'tour' && !targets.includes(s) && companyRuleChanged(overrides, s, out.tours[s.id])));
  const warnDropped = d => console.log(`::warning::${d.id}: dropped stop ${d.city} ${d.start} (${d.why})`);

  let failed = 0;
  // The job's timeout is 30 min; 429 backoffs (tours-to-you.js) stop waiting
  // as this runs low, and tours not reached keep their saved stops.
  const budget = createRunBudget(22);
  for (const [i, tour] of targets.entries()) {
    if (budget.exceeded()) { console.log(`Time budget reached; ${targets.length - i} tour(s) keep their saved stops until tomorrow`); break; }
    if (i > 0) await sleep(PAUSE_MS);
    const { url, html } = await fetchSchedule(tour, null, { budget });
    let otherCompany = [];
    const read = url ? tourStops(tour, html, new Date(), { onOtherCompany: rows => { otherCompany = rows; }, maxLayoffDays: layoffFor(overrides.layoffAllowances, tour.id), shows, allCompanies: isAllCompanies(overrides, tour.id), latestEra: (overrides.latestEraTours || []).some(x => x.tourId === tour.id) }) : null;
    const raw = read && withAddedStops(tour.id, read, overrides.addStops);
    const stops = fetchedStops(tour, raw, overrides.overrides, { report: reportOverride, onDrop: warnDropped });
    if (!stops) { failed++; console.log(`${tour.id}: no schedule (kept ${out.tours[tour.id] ? 'previous' : 'none'})`); continue; }
    // Another show's table on this page (BRO-4601: Come From Away's page showed
    // Operation Mincemeat's tour) must not become this tour's schedule.
    const copyOf = duplicateScheduleOf(stops, out.tours, { exceptId: tour.id });
    if (copyOf) {
      // The table belongs to the tour that opened with its first stop. If that
      // is this tour, the other's saved schedule was the copy: drop it so the
      // first-saved page can't lock the real tour out.
      const other = shows.find(s => s.id === copyOf);
      if (opensWith(tour, stops) && !opensWith(other, stops)) {
        console.log(`::warning::${copyOf}: its saved schedule is ${tour.id}'s table; dropped`);
        delete out.tours[copyOf];
        changed++;
      } else {
        failed++;
        console.log(`::warning::${tour.id}: schedule duplicates ${copyOf}'s engagements; kept previous`);
        continue;
      }
    }
    const prev = out.tours[tour.id];
    if (prev && !companyRuleChanged(overrides, tour, prev) && prev.source === url && JSON.stringify(prev.stops) === JSON.stringify(stops) && JSON.stringify(prev.otherCompany || []) === JSON.stringify(otherCompany)) { console.log(`${tour.id}: unchanged`); continue; }
    out.tours[tour.id] = { source: url, updatedAt: new Date().toISOString(), ...(isAllCompanies(overrides, tour.id) ? { allCompanies: true } : {}), stops, ...(otherCompany.length ? { otherCompany } : {}) };
    changed++;
    console.log(`${tour.id}: ${stops.length} stops, ${stops[0].city} ${stops[0].start} .. ${stops[stops.length - 1].city} ${stops[stops.length - 1].end}`);
  }
  changed += finishSchedules(out.tours, shows, overrides.overrides, { report: reportOverride, addStops: overrides.addStops, onDrop: warnDropped });
  if (changed) fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2) + '\n');
  console.log(`${changed} changed, ${failed} failed of ${targets.length}`);
  if (targets.length && failed / targets.length > 0.5) {
    console.error(`::error::${failed}/${targets.length} tour schedules could not be read from Tours To You`);
    process.exit(1);
  }
}

if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });

module.exports = { fetchedStops, finishSchedules, tourStops, opensWith, rowsFromLaunch, latestEraSegment, layoffFor };
