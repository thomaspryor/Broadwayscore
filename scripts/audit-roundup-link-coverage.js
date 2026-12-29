#!/usr/bin/env node
/**
 * audit-roundup-link-coverage.js (BRO-5557): every review link on an archived
 * BroadwayWorld roundup / Playbill Verdict page, checked against reviews.json
 * and data/review-texts. Reports links we hold nowhere ("missing") and links we
 * ingested but excluded ("excluded", with the reason) so a roundup that names a
 * review we never scored is a finding, not something the owner spots by eye.
 *
 * Usage: node scripts/audit-roundup-link-coverage.js [--since=YYYY-MM-DD] [--market=broadway|west-end|...|all] [--show=ID] [--json=PATH] [--strict]
 *   --since   only shows opened on/after this date (default: 45 days ago)
 *   --market  show market to scan (default broadway; a West End show's archived roundup is often the
 *             New York production of the same title, which is a different bug and floods the report)
 *   --alert   BRO-9338: route ONE owner alert when a show in its opening window has fewer live reviews than an
 *             aggregator roundup lists, naming the missing outlets (resolves when none lag)
 *   --strict  exit 1 when any link is missing (advisory by default, CLAUDE.md §19)
 */
'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { reviewLinksForShow, classifyLinks } = require('./lib/roundup-link-coverage');
const { planRoundupLag } = require('./lib/roundup-lag');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(`Usage: node scripts/audit-roundup-link-coverage.js [--since=YYYY-MM-DD] [--market=broadway|west-end|all] [--show=ID] [--json=PATH] [--strict] [--alert]
Lists review links named on archived BroadwayWorld roundup / Playbill Verdict pages that data/reviews.json does not hold. Advisory; exits 0 unless --strict and a link is missing.`);
  process.exit(0);
}
const arg = (k) => (args.find((a) => a.startsWith(`--${k}=`)) || '').split('=').slice(1).join('=');
const since = arg('since') || new Date(Date.now() - 45 * 86400000).toISOString().slice(0, 10);
const onlyShow = arg('show');
const market = arg('market') || 'broadway';
const jsonOut = arg('json');
const STRICT = args.includes('--strict');
const ALERT = args.includes('--alert');

const shows = (j => (Array.isArray(j) ? j : j.shows))(JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8')));
const reviews = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews.json'), 'utf8')).reviews;
const rowsByShow = new Map();
for (const r of reviews) { if (!rowsByShow.has(r.showId)) rowsByShow.set(r.showId, []); rowsByShow.get(r.showId).push(r); }

const KINDS = ['bww-roundups', 'playbill-verdict'];
const report = [];
const lagging = [];
let archivesRead = 0;
let windowShows = 0;
let windowShowsWithArchive = 0;
for (const s of shows) {
  if (onlyShow ? s.id !== onlyShow : ((s.openingDate || '') < since || (market !== 'all' && s.market !== market))) continue;
  const dir = path.join(ROOT, 'data', 'review-texts', s.id);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    try { return { ...JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')), __file: f }; } catch { return null; }
  }).filter(Boolean) : [];
  const linksByKind = {};
  let hadArchive = false;
  for (const kind of KINDS) {
    const p = path.join(ROOT, 'data', 'aggregator-archive', kind, `${s.id}.html`);
    if (!fs.existsSync(p)) continue;
    archivesRead++;
    hadArchive = true;
    const links = reviewLinksForShow(fs.readFileSync(p, 'utf8'), kind, s);
    linksByKind[kind] = links;
    for (const c of classifyLinks(links, rowsByShow.get(s.id) || [], files)) {
      if (c.status !== 'covered') report.push({ showId: s.id, source: kind, ...c });
    }
  }
  const lag = planRoundupLag({ show: s, linksByKind, reviewRows: rowsByShow.get(s.id) || [], textFiles: files });
  if (lag.inWindow) { windowShows++; if (hadArchive) windowShowsWithArchive++; }
  if (lag.lagging) lagging.push({ showId: s.id, title: s.title, ...lag });
}

const missing = report.filter((r) => r.status === 'missing');
const excluded = report.filter((r) => r.status === 'excluded');
console.log(`Roundup links not in reviews.json (shows opened since ${since}, market ${market}): ${missing.length} missing, ${excluded.length} excluded`);
console.log('APPROXIMATE: a link is skipped when its slug names another show or an out-of-window year, and counted covered when we hold as many rows on that site; see the blind spots in scripts/lib/roundup-link-coverage.js. Read the rows, do not trust their absence.');
for (const r of [...missing, ...excluded]) {
  console.log(`  [${r.status}${r.reason ? ` ${r.reason}` : ''}] ${r.showId} (${r.source}) ${r.label} ${r.url}`);
}
console.log(`Live count below a roundup's listed count, opening window: ${lagging.length} show(s)`);
for (const l of lagging) console.log(`  ${l.showId}: live ${l.live} < ${l.expected} (${l.expectedFrom}); not live: ${l.missing.map((m) => `${m.label.replace(/:$/, '')} [${m.status}]`).join(', ') || 'none identified'}`);

async function routeLag() {
  if (process.env.ROUNDUP_LAG_ALERT_DISABLED === 'true') { console.log('roundup-lag: disabled by ROUNDUP_LAG_ALERT_DISABLED'); return; }
  const { routeAlert, resolveCondition } = require('./lib/owner-alert-router');
  const { buildRollupAlert, syncRollup, snapshotRollupMembers } = require('./lib/rollup-alert');
  const key = 'roundup-lag:live-below-listed';
  const itemId = (l) => l.showId;
  const itemBlock = (l) => `- ${l.title} (${l.showId}): live ${l.live}, ${l.expectedFrom} lists ${l.expected}. Not live: ${l.missing.map((m) => `${m.label.replace(/:$/, '')} ${m.url} [${m.status}${m.reason ? ` ${m.reason}` : ''}]`).join('; ') || 'none identified'}`;
  const opts = buildRollupAlert({
    key,
    items: lagging,
    itemId,
    title: (items) => `Live review count below the aggregator roundup: ${items.length} show(s)`,
    intro: () => 'Inside the opening window these shows hold fewer live reviews than a BroadwayWorld roundup or Playbill Verdict lists. Ingest the named outlets (gather-reviews.js / ingest-review.js), then run verify-review-recovery.js.',
    itemBlock,
    severity: 'warning',
    disposition: 'auto',
    cooldownHours: 6,
  });
  // The key is global, so only a full-scope scan may resolve it: default window, default market, no --show, and every
  // in-window show had its archive (one stray archive file or a narrowed run must not clear an open alert).
  const fullScope = !onlyShow && !arg('since') && market === 'broadway' && archivesRead > 0 && windowShowsWithArchive === windowShows;
  if (!opts) {
    if (!fullScope) { console.log(`roundup-lag: partial scan (${windowShowsWithArchive}/${windowShows} in-window shows had an archive), alert state left unchanged`); return; }
    resolveCondition(key, { reason: 'no show lags its roundup' });
    return;
  }
  const priorMembers = snapshotRollupMembers(key);
  const result = await routeAlert(opts);
  await syncRollup({ key, items: lagging, itemId, itemBlock, header: (added) => `Newly lagging (${added.length}) since this alert was filed:`, priorMembers }, result);
}
const done = (code) => process.exit(code);
const finish = ALERT ? routeLag().catch((e) => { console.error('roundup-lag alert failed:', e.message); process.exitCode = 1; }) : Promise.resolve();
if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ since, missing, excluded, lagging }, null, 2) + '\n');
finish.then(() => done(STRICT && missing.length ? 1 : (process.exitCode || 0)));
