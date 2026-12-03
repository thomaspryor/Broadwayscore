'use strict';
/**
 * BRO-8455: live-data checks over the US city hubs (local-only regional rows). Pure; the CLI is
 * scripts/audit-us-local-hubs.js. Each check returns { fail: [...], warn: [...] } of short strings.
 *
 *   roundupExcerpts   URL-less NYC roundup / NYSR excerpt files on regional or tour rows that only the roundup guard
 *                     keeps out of the rebuild (item 1)
 *   openRuns          open hub runs with no closing date and no closingDateSource (item 8)
 *   nonPro            hub rows at a pro:false company (item 5); rows discovered on or after NONPRO_GUARD_DATE
 *                     fail (both writers refuse them since then), older rows warn
 *   musicalTyping     hub rows typed play whose title the emit musical list calls a musical (item 6; warn only)
 *   deadSeasonPages   theatres whose season pages kept 0 rows in the last city-season report (item 3; warn only)
 */
const { isNycRoundupExcerptOnLocalShow } = require('./regional-roundup-excerpt-guard');
const { openRunsWithoutClosing } = require('./hub-open-run-guard');
const { companyForVenue } = require('./city-finder-config');
const { typeForTitle } = require('./city-finder-emit');

const NONPRO_GUARD_DATE = '2026-11-28';

const hubRows = (shows) => (shows || []).filter((s) => s && s.localOnly === true);

/**
 * files: [{ showId, file, filePath, data }] from review-texts. A file fails when the roundup guard is the only thing
 * keeping it out of the rebuild (otherwise includable by review-guards' canonical predicate): that residue is a
 * New York review sitting on a local row, to delete. isIncludable is injectable for tests.
 */
function roundupExcerpts(files, showById, isIncludable = defaultIncludable) {
  const fail = files.filter((f) => isNycRoundupExcerptOnLocalShow(f.data, showById[f.showId])
    && isIncludable(f.data, showById[f.showId], f.filePath)).map((f) => `${f.showId}/${f.file}`);
  return { fail, warn: [] };
}

function defaultIncludable(data, show, filePath) {
  return require('./review-guards').isIncludableForRebuild(data, show, filePath);
}

function openRuns(shows, today) {
  return { fail: openRunsWithoutClosing(shows, today).map((s) => `${s.id} (opened ${s.openingDate}, ${s.discoverySource})`), warn: [] };
}

function nonPro(shows) {
  const fail = []; const warn = [];
  for (const s of hubRows(shows)) {
    const c = companyForVenue(s.venue || '');
    if (!c || c.pro !== false) continue;
    const line = `${s.id} @ ${c.name} (discovered ${s.discoveredAt || 'unknown'})`;
    (s.discoveredAt && s.discoveredAt >= NONPRO_GUARD_DATE ? fail : warn).push(line);
  }
  return { fail, warn };
}

function musicalTyping(shows) {
  // Warn only: the title list also hits real plays ("Golden Leaf Ragtime Blues", "School Girls; Or, The African Mean Girls Play").
  return { fail: [], warn: hubRows(shows).filter((s) => s.type === 'play' && typeForTitle(s.title) === 'musical').map((s) => `${s.id} "${s.title}" typed play`) };
}

/**
 * reports: city-season-<city>.json objects (pageStats added by BRO-8455). Warns on a theatre whose season pages all
 * loaded but kept 0 rows (a 404 / nav-only page reads as 0 or only rejected rows; an off-season page does too, so
 * this stays a warning). Pages that errored (fetch or LLM failure) are listed apart, never called dead. A report
 * with no pageStats, or older than maxAgeDays, says the check did not run.
 */
function deadSeasonPages(reports, { today, maxAgeDays = 3 } = {}) {
  const warn = [];
  for (const r of reports || []) {
    if (!Array.isArray(r.pageStats)) { warn.push(`${r.city}: report of ${r.today} has no pageStats, season pages not checked`); continue; }
    if (today && r.today && (Date.parse(today) - Date.parse(r.today)) / 86400000 > maxAgeDays) warn.push(`${r.city}: season report is from ${r.today}, stale`);
    const by = new Map();
    for (const p of r.pageStats) {
      const x = by.get(p.theatre) || { read: 0, kept: 0, urls: [], errors: [] };
      if (p.error) x.errors.push(`${p.url} (${p.error})`); else { x.read += p.read || 0; x.kept += p.kept || 0; x.urls.push(p.url); }
      by.set(p.theatre, x);
    }
    for (const [t, x] of by) {
      if (x.errors.length) warn.push(`${r.city}: ${t} season page errored on ${r.today}: ${x.errors.join(', ')}`);
      else if (x.kept === 0) warn.push(`${r.city}: ${t} kept 0 rows (${x.read} read) on ${r.today} (${x.urls.join(', ')})`);
    }
  }
  return { fail: [], warn };
}

module.exports = { roundupExcerpts, openRuns, nonPro, musicalTyping, deadSeasonPages, NONPRO_GUARD_DATE };
