#!/usr/bin/env node
'use strict';

/**
 * replay-census-recall-ledger.js (BRO-8829): recount the recall trend ledger
 * under the current counting method.
 *
 * Every weekly run commits its full per-show report (serp-census-recall.json),
 * so git history holds the URLs each arm returned. When the counting changes
 * (RECALL_METHOD in lib/census-recall.js), old ledger numbers are not
 * comparable and the detector ignores them; this rebuilds them from those
 * reports, so the next run has a baseline instead of weeks of "not judgeable".
 *
 * SERP arms of a run whose provider hid links without the rows being stored
 * (2026-11-16 until the `hidden` field exists) cannot be recounted: their
 * values become null, which the detector skips, rather than a false low.
 * Stored files' wrong-show flags are read as they are today.
 *
 * --serp-from=DIR fills those nulls from <date>.json reports of the same sample
 * re-measured later (audit-serp-census-recall.js --shows=<sampleIds> --out=...).
 * Only the SERP arms are taken: on-disk and combined recall stay as recorded,
 * because the pipeline keeps collecting and a later on-disk value reads high.
 * Such rows carry `serpRemeasuredAt`.
 *
 * No network, no spend. Needs data/review-texts and full git history.
 * Usage: node scripts/replay-census-recall-ledger.js [--serp-from=DIR] [--write] [--help]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { parseTrendJsonl, summarizeRun, RECALL_METHOD } = require('./lib/census-recall.js');
const { reviewIdentity, settleShowArms } = require('./lib/census-hidden-match.js');

const ROOT = path.join(__dirname, '..');
const REPORT = 'data/audit/serp-census-recall.json';
const LEDGER = path.join(ROOT, 'data', 'audit', 'census-recall-trend.jsonl');
/** First run whose provider answer was mostly opaque tokens (run logs: 0 dropped 11-02, 5 on 11-09, 100+ from here). */
const LINKS_HIDDEN_SINCE = '2026-11-16';

/**
 * Recount one stored report. PURE.
 * @param {object} report a serp-census-recall.json
 * @param {(showId:string)=>Set<string>} offShowIds identities of the show's stored files that are not its reviews
 * @returns {object} ledger entry
 */
function recountReport(report, offShowIds) {
  const blindSerp = String(report.generatedAt) >= LINKS_HIDDEN_SINCE
    && !report.shows.some(s => s.arms.some(a => Array.isArray(a.hidden)));
  const shows = report.shows.map((row) => {
    const off = offShowIds(row.showId);
    const diskArm = row.arms.find(a => a.arm === 'onDisk');
    const serp = row.arms.filter(a => a.arm !== 'onDisk');
    const settled = settleShowArms({
      disk: ((diskArm && diskArm.urls) || []).map(url => ({ url, offShow: off.has(reviewIdentity(url)) })),
      // A result accepted then and flagged since is no more this show's review than a stored one.
      arms: serp.map(a => ({ urls: (a.urls || []).filter(u => !off.has(reviewIdentity(u))), hidden: a.hidden || [] })),
      showTitle: row.title,
      showYear: Number(String(row.openingDate || '').slice(0, 4)) || null,
    });
    const arms = serp.map((a, i) => ({
      ...a, urls: settled.arms[i].urls, hiddenMatched: settled.arms[i].hiddenMatched, hiddenUnknown: settled.arms[i].hiddenUnknown.length,
    }));
    const found = (family) => new Set(arms.filter(a => a.arm.startsWith(family)).flatMap(a => a.urls));
    const known = new Set([...settled.disk, ...found('scoped')]);
    return {
      ...row,
      arms: [...arms, { ...(diskArm || { arm: 'onDisk', ok: true }), urls: settled.disk }],
      counts: { truth: new Set([...known, ...found('naive')]).size, onDisk: settled.disk.length, offShowOnDisk: settled.offShow },
      newFromNaive: [...found('naive')].filter(u => !known.has(u)),
    };
  });
  const entry = summarizeRun({ ...report, shows });
  if (blindSerp) {
    const blank = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, k === 'onDisk' ? v : null]));
    for (const k of ['families', 'arms', 'familyYield', 'armYield']) entry[k] = blank(entry[k]);
    for (const c of Object.values(entry.byCategory)) c.families = blank(c.families);
    entry.serpUnmeasured = 'provider hid most links; hidden rows were not stored';
  }
  return entry;
}

/** Fill an entry's unmeasured SERP values from a later report on the same shows. PURE. */
function withRemeasuredSerp(entry, report) {
  const later = summarizeRun(report);
  if ([...later.sampleIds].sort().join() !== [...entry.sampleIds].sort().join()) throw new Error(`${entry.date}: re-measured report covers other shows`);
  const fill = (now, was) => ({ ...now, ...(was && 'onDisk' in was ? { onDisk: was.onDisk } : {}) });
  const { serpUnmeasured, ...out } = entry;
  for (const k of ['families', 'arms', 'familyYield', 'armYield']) out[k] = fill(later[k], entry[k]);
  out.byCategory = Object.fromEntries(Object.entries(entry.byCategory)
    .map(([c, v]) => [c, { ...v, families: fill((later.byCategory[c] || {}).families || {}, v.families) }]));
  return { ...out, armQueries: later.armQueries, armsFailed: later.armsFailed, hiddenResults: later.hiddenResults, serpRemeasuredAt: report.generatedAt };
}

function storedReports() {
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 });
  const byStamp = new Map();
  for (const sha of git('log', '--format=%H', '--', REPORT).split('\n').filter(Boolean)) {
    try { const j = JSON.parse(git('show', `${sha}:${REPORT}`)); byStamp.set(j.generatedAt, j); } catch { /* deleted or torn revision */ }
  }
  return byStamp;
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log('Usage: node scripts/replay-census-recall-ledger.js [--serp-from=DIR] [--write]\nRecounts data/audit/census-recall-trend.jsonl under the current counting method from the reports in git history. Dry run without --write.'); return 0; }
  const { onDiskReviews } = require('./audit-serp-census-recall.js');
  const data = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
  const byId = new Map((data.shows || data).map(s => [s.id, s]));
  if (!fs.existsSync(path.join(ROOT, 'data', 'review-texts'))) { console.error('data/review-texts is missing: flags cannot be read.'); return 1; }
  const offShowIds = (showId) => {
    const on = new Set(); const off = new Set();
    for (const d of onDiskReviews(showId, byId.get(showId))) (d.offShow ? off : on).add(reviewIdentity(d.url));
    for (const id of on) off.delete(id);
    return off;
  };
  const reports = storedReports();
  const fromArg = argv.find(a => a.startsWith('--serp-from='));
  const remeasured = (date) => {
    const f = fromArg && path.join(fromArg.slice('--serp-from='.length), `${date}.json`);
    return f && fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : null;
  };
  const out = parseTrendJsonl(fs.readFileSync(LEDGER, 'utf8')).map((e) => {
    const report = reports.get(e.generatedAt);
    let next = report ? { ...recountReport(report, offShowIds), date: e.date, excluded: e.excluded } : e;
    if (next.serpUnmeasured && remeasured(e.date)) next = withRemeasuredSerp(next, remeasured(e.date));
    const show = (x) => `truth ${String(x.truthUrls).padStart(3)} naive ${x.families.naive ?? 'n/a'} scoped ${x.families.scoped ?? 'n/a'} onDisk ${x.families.onDisk} combined ${x.combinedRecall}`;
    console.log(`${e.date}  ${show(e)}\n        ->  ${report ? show(next) : 'no stored report, left as is (ignored by the detector)'}`);
    return next;
  });
  if (argv.includes('--write')) {
    fs.writeFileSync(LEDGER, out.map(e => JSON.stringify(e)).join('\n') + '\n');
    console.log(`Wrote ${out.filter(e => e.method === RECALL_METHOD).length} of ${out.length} rows at method ${RECALL_METHOD}.`);
  }
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { recountReport, withRemeasuredSerp };
