'use strict';
/**
 * BRO-8455: live-data checks over the US city hubs (local-only regional rows). Pure; the CLI is
 * scripts/audit-us-local-hubs.js. Each check returns { fail: [...], warn: [...] } of short strings.
 *
 *   roundupExcerpts   counted URL-less NYC roundup / NYSR excerpt files on regional or tour rows (item 1)
 *   openRuns          open hub runs with no closing date and no closingDateSource (item 8)
 *   nonPro            hub rows at a pro:false company (item 5); rows discovered on or after NONPRO_GUARD_DATE
 *                     fail (both writers refuse them since then), older rows warn
 *   musicalTyping     hub rows typed play whose title the emit musical list calls a musical (item 6; warn only)
 *   deadSeasonPages   theatres whose every season page read 0 rows in the last city-season report (item 3)
 */
const { isNycRoundupExcerptOnLocalShow } = require('./regional-roundup-excerpt-guard');
const { openRunsWithoutClosing } = require('./hub-open-run-guard');
const { companyForVenue } = require('./city-finder-config');
const { typeForTitle } = require('./city-finder-emit');

const NONPRO_GUARD_DATE = '2026-11-28';

const hubRows = (shows) => (shows || []).filter((s) => s && s.localOnly === true);

/** files: [{ showId, file, data }] from review-texts. */
function roundupExcerpts(files, showById) {
  const fail = files.filter((f) => isNycRoundupExcerptOnLocalShow(f.data, showById[f.showId])
    && !f.data.wrongProduction && !f.data.wrongShow && !f.data.duplicateOf).map((f) => `${f.showId}/${f.file}`);
  return { fail, warn: [] };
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

/** reports: city-season-<city>.json objects (pageStats added by BRO-8455). */
function deadSeasonPages(reports) {
  const warn = [];
  for (const r of reports || []) {
    const by = new Map();
    for (const p of r.pageStats || []) { const x = by.get(p.theatre) || { read: 0, urls: [] }; x.read += p.read || 0; x.urls.push(p.url); by.set(p.theatre, x); }
    for (const [t, x] of by) if (x.read === 0) warn.push(`${r.city}: ${t} read 0 rows on ${r.today} (${x.urls.join(', ')})`);
  }
  return { fail: [], warn };
}

module.exports = { roundupExcerpts, openRuns, nonPro, musicalTyping, deadSeasonPages, NONPRO_GUARD_DATE };
