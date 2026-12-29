#!/usr/bin/env node
'use strict';
/**
 * audit-cross-show-url-flags.js (BRO-7815): list review files whose
 * "Same URL correctly belongs in <other>" wrongProduction flag is contradicted
 * by the file's own evidence (rules: classifyCrossShowUrlFlag in
 * scripts/lib/url-cross-production.js). Such a flag hides a real review.
 *
 * Advisory: exits 0 unless --strict (CLAUDE.md §19). Files a person already
 * read and kept flagged (BRO-7815) are listed in data/audit/cross-show-url-flags-reviewed.json
 * ({ "<show>/<file>.json": "<why the flag stands>" }) and are not reported again.
 * Since BRO-9281 the rest are settled by model vote (scripts/settle-held-out-reviews.js); --strict and
 * --alert fire only on rows that vote has failed on 3 times running.
 *
 *   node scripts/audit-cross-show-url-flags.js [--show=a,b] [--json] [--strict] [--all]
 *
 * --all also prints suspects already in the reviewed list.
 * Env: REVIEW_TEXTS_DIR, SHOWS_JSON_PATH, CROSS_SHOW_URL_REVIEWED_PATH.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { listShowDirs } = require('./lib/list-show-dirs');
const { classifyCrossShowUrlFlag } = require('./lib/url-cross-production');
const { assertCorpusScanned, CorpusNotScannedError } = require('./lib/corpus-scan-guard');
const { hasHelpFlag } = require('./lib/cli-help.js');

const settlement = require('./lib/held-out-settlement');

// Resolved per call (tests set the env after requiring this file).
const ROOT_DEFAULT = () => process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '..', 'data', 'review-texts');
const SHOWS_DEFAULT = () => process.env.SHOWS_JSON_PATH || path.join(__dirname, '..', 'data', 'shows.json');
const REVIEWED_DEFAULT = () => process.env.CROSS_SHOW_URL_REVIEWED_PATH
  || path.join(__dirname, '..', 'data', 'audit', 'cross-show-url-flags-reviewed.json');

/**
 * Scan the corpus for contradicted cross-show URL flags (exported for scripts/settle-held-out-reviews.js).
 * Each suspect carries `reviewed` (a person kept it, the BRO-7815 list), `settled` (the BRO-9281 model vote has a live
 * verdict on this body) and `settlerFailures` (failed vote attempts on this body).
 * @returns {{scanned:number, flagged:number, suspects:Array}}
 */
function scanCrossShowUrlFlags({ root = ROOT_DEFAULT(), showsPath = SHOWS_DEFAULT(), reviewedPath = REVIEWED_DEFAULT(), onlyShows = null, now = Date.now() } = {}) {
  const showsRaw = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const byId = {};
  for (const s of Array.isArray(showsRaw) ? showsRaw : showsRaw.shows || Object.values(showsRaw)) if (s && s.id) byId[s.id] = s;
  let reviewed = {};
  try { reviewed = JSON.parse(fs.readFileSync(reviewedPath, 'utf8')); } catch { /* none yet */ }
  let scanned = 0;
  let flagged = 0;
  const suspects = [];
  for (const showId of listShowDirs(root)) {
    if (showId.startsWith('_')) continue;
    if (onlyShows && !onlyShows.has(showId)) continue;
    let names = [];
    try { names = fs.readdirSync(path.join(root, showId)); } catch { continue; }
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('_')) continue;
      scanned++;
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(root, showId, name), 'utf8')); } catch { continue; }
      const r = classifyCrossShowUrlFlag(data, byId[showId], byId[data.wrongProductionNote ? (String(data.wrongProductionNote).match(/belongs in (\S+)/) || [])[1] : '']);
      if (!r.flagged) continue;
      flagged++;
      if (!r.suspect) continue;
      const key = `${showId}/${name}`;
      const failures = settlement.failureCount(data, 'X');
      suspects.push({
        file: key, show: showId, otherShowId: r.otherShowId, publishDate: data.publishDate || null, reasons: r.reasons,
        reviewed: Object.prototype.hasOwnProperty.call(reviewed, key),
        settled: !!settlement.liveSettlement(data, 'X', now),
        ...(failures ? { settlerFailures: failures } : {}),
      });
    }
  }
  return { scanned, flagged, suspects };
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) {
    console.log('audit-cross-show-url-flags.js [--show=a,b] [--json] [--strict] [--all] [--alert]');
    process.exit(0);
  }
  const arg = (k) => { const a = argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
  const onlyShows = arg('show') ? new Set(arg('show').split(',')) : null;
  const { scanned, flagged, suspects } = scanCrossShowUrlFlags({ onlyShows });
  try { assertCorpusScanned(scanned, { gate: !onlyShows, label: ROOT_DEFAULT() }); } catch (e) {
    if (e instanceof CorpusNotScannedError) { console.error(`::error::${e.message}`); process.exit(1); }
    throw e;
  }

  // Open = nobody kept it and the model vote has no live verdict. The settler (enrich-reviews.yml) votes on those every
  // 6 hours; only rows it failed on MAX_FAILURES times running are a problem, and the problem is the settler.
  const open = suspects.filter((s) => !s.reviewed && !s.settled);
  const stuck = open.filter((s) => (s.settlerFailures || 0) >= settlement.MAX_FAILURES);
  const shown = argv.includes('--all') ? suspects : open;
  if (argv.includes('--json')) {
    console.log(JSON.stringify({ scanned, flagged, suspects: suspects.length, unreviewed: open.length, stuck: stuck.length, items: shown }, null, 2));
  } else {
    console.log(`cross-show URL flags: ${flagged} files carry "Same URL correctly belongs in"; ${suspects.length} contradicted by their own evidence (${open.length} waiting for the model vote, ${stuck.length} the vote keeps failing on).`);
    for (const s of shown) {
      const tag = s.reviewed ? '(kept by hand) ' : s.settled ? '(settled by vote) ' : (s.settlerFailures ? `(vote failed ${s.settlerFailures}x) ` : '');
      console.log(`  ${tag}${s.file} -> ${s.otherShowId} | date=${s.publishDate} | ${s.reasons.join(', ')}`);
    }
    if (open.length) console.log('The model-vote settler (scripts/settle-held-out-reviews.js, enrich-reviews.yml every 6h) decides these. Nobody reads them by hand (BRO-9281).');
  }
  return (async () => {
    if (argv.includes('--alert') && !onlyShows) {
      // BRO-7182 pattern: file/refresh one worker card, resolve it when clean. Rows: only what the settler is stuck on.
      const { decideCrossShowUrlFlagAlert } = require('./lib/strict-audit-alerts');
      const { routeAuditDecisions } = require('./lib/audit-alert');
      await routeAuditDecisions(decideCrossShowUrlFlagAlert({ scanned, items: stuck }), 'audit-cross-show-url-flags');
    }
    if (argv.includes('--strict') && stuck.length) process.exit(1);
  })();
}

module.exports = { scanCrossShowUrlFlags };

if (require.main === module) {
  Promise.resolve(main()).catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
