#!/usr/bin/env node
'use strict';
/**
 * audit-star-band-drift.js (BRO-4770) — corpus inventory of star-publishing
 * reviews in ANCHORED_MARKETS whose LLM score is not anchored to the star's band.
 *
 * Counts, using the canonical predicates (no hand-rolled star logic):
 *   unanchored    needsLateStarReanchor(): high-reliability star, no llmScore.band
 *                 (exactly the set scripts/flag-late-star-reanchor.js flags)
 *   outOfBand     anchored/other files whose llmScore.score sits outside the
 *                 star's band by more than TOL points (humanScoreOutsideStarBand
 *                 predicate), human/adjudicated overrides excluded
 *   alreadyQueued files with needsRescore=true (not counted above)
 *
 *   publishedOutOfBand (BRO-4839) the score actually PUBLISHED in data/reviews.json contradicts the critic's own
 *                 high-reliability rating (or every model's unanimous bucket), whatever produced it: adjudication,
 *                 human override, relayed rating. Joined to the review-text file by showId + normalised URL, in ALL
 *                 markets. This is the check the llmScore-only inventory above could not make.
 *   publishedAwaitingRebuild (BRO-8245) with --counts only: the same finding, but no rebuild has scanned the files
 *                 since it was first seen, so the published score is older than the rating. Not failed, not alerted.
 *
 * Usage: node scripts/audit-star-band-drift.js [--tol=2] [--json=PATH] [--counts=PATH] [--strict]
 *   --strict   exit 1 when any publishedOutOfBand row exists (CI/health use once the backlog is triaged)
 *   --alert    file/refresh a worker card per condition via owner-alert-router; clears it when clean (BRO-7181)
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
if (hasHelpFlag(process.argv.slice(2))) { console.log('Usage:\n  node scripts/audit-star-band-drift.js [--tol=2] [--json=PATH] [--strict] [--alert]\n  --alert      file/refresh a worker card via owner-alert-router (BRO-7181)\n  --strict     exit 1 when a published score is out of band, or when no published score could be joined\n  --help, -h   print this usage and exit'); process.exit(0); }
const fs = require('fs');
const path = require('path');
const glob = require('glob');
const { needsLateStarReanchor } = require('./lib/late-star-anchor');
const { humanScoreOutsideStarBand } = require('./lib/human-score-star-guard');
const { shouldUseAnchoredMode, adjudicationStandsAgainstRating } = require('./lib/star-reliability');
const { publishedScoreViolation } = require('./lib/published-score-star-band');
const { canonicalizeUrlForDedup } = require('./lib/review-guards');
const { splitByRebuild, publishedCarriesRating, nextRebuildSettles, rowKey } = require('./lib/star-band-drift-alert');
const { getBestScore } = require('./lib/rebuild-helpers');
const { publishedJoinMode, isOwnPublishedRow } = require('./lib/published-join-eligibility');
const { asPublished } = require('./lib/variety-old-links');

const ROOT = path.join(__dirname, '..');
const tolArg = process.argv.find(a => a.startsWith('--tol='));
const TOL = tolArg ? Number(tolArg.split('=')[1]) : 2;
const jsonArg = process.argv.find(a => a.startsWith('--json='));
const countsArg = process.argv.find(a => a.startsWith('--counts='));

const showsRaw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'shows.json'), 'utf8'));
const showsArr = Array.isArray(showsRaw) ? showsRaw : (showsRaw.shows || []);
const showById = new Map(showsArr.filter(s => s && s.id).map(s => [s.id, s]));

// Published scores: reviews.json is the source of truth for what the site shows.
const published = new Map();
let scannedAt = null; // when the rebuild that wrote reviews.json read the review files
try {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews.json'), 'utf8'));
  scannedAt = (doc._meta && doc._meta.reviewTextsScannedAt) || null;
  for (const r of doc.reviews || []) {
    // A row carried over from an earlier run is that run's file; this folder's own copy of the page is hidden, so its
    // stars say nothing about the published score (BRO-10065: My Son's a Queer 2026 shows the 2022 file's 4/5).
    if (!isOwnPublishedRow(r) || !r.url) continue; // BRO-10507: no link, no join
    published.set(`${r.showId}|${canonicalizeUrlForDedup(r.url)}`, { score: r.assignedScore, source: r.scoreSource || 'unknown', criticName: r.criticName, originalRating: r.originalRating });
  }
} catch { /* no reviews.json: the published check reports 0 joined rows, which the summary line makes visible */ }

// Files sharing one published key, so a duplicate/twin is skipped only when a sibling stands in for it (BRO-5927).
const siblingsByKey = new Map();
for (const f of glob.sync(path.join(ROOT, 'data', 'review-texts', '*', '*.json'))) {
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  if (!asPublished(d.url)) continue;
  const k = `${path.basename(path.dirname(f))}|${canonicalizeUrlForDedup(asPublished(d.url))}`;
  if (!siblingsByKey.has(k)) siblingsByKey.set(k, []);
  siblingsByKey.get(k).push({ criticName: d.criticName, duplicateOf: d.duplicateOf, originalRating: d.originalRating, originalScore: d.originalScore, starRating: d.starRating, originalScoreSource: d.originalScoreSource, originalScoreCleared: d.originalScoreCleared });
}

const cleanKeys = new Set(); // files judged against their published score and not out of band (or queued for rescore)
const out = { scanned: 0, alreadyQueued: 0, unanchored: [], outOfBand: [], publishedJoined: 0, publishedOutOfBand: [], publishedAwaitingRebuild: [], publishedQueued: [] };
for (const f of glob.sync(path.join(ROOT, 'data', 'review-texts', '*', '*.json'))) {
  const showId = path.basename(path.dirname(f));
  const show = showById.get(showId);
  if (!show) continue;
  const category = show.market || show.category;
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  const rel = `${showId}/${path.basename(f)}`;
  // Published-score check first: it applies in every market, unlike the anchored-market inventory below.
  // Duplicates and different-byline twins of a URL are not the published record (BRO-5927, published-join-eligibility.js).
  const key = asPublished(d.url) ? `${showId}|${canonicalizeUrlForDedup(asPublished(d.url))}` : null;
  const joined = key ? published.get(key) : null;
  const mode = publishedJoinMode(d, joined, key ? siblingsByKey.get(key) : []);
  const pub = mode ? joined : null;
  if (pub) {
    out.publishedJoined++;
    // A shadowed twin is judged on the critic's rating only: its model consensus is not the published record's (BRO-5927).
    const v = publishedScoreViolation(d, pub.score, { tol: TOL, unanimousTol: mode === 'shadowed' ? Infinity : undefined });
    // A reasoned text dispute of a rating that the article does not print stands (getBestScore keeps it, BRO-4839).
    const standingDispute = pub.source === 'adjudicated' && adjudicationStandsAgainstRating(d);
    // A file already flagged needsRescore is being repaired by the drain; it is reported, not failed.
    const bad = v && !standingDispute;
    if (!bad || d.needsRescore === true) cleanKeys.add(rowKey({ file: rel }));
    if (bad) (d.needsRescore === true ? out.publishedQueued : out.publishedOutOfBand).push({ file: rel, score: pub.score, source: pub.source, kind: v.kind, detail: v.detail, ...(v.kind === 'star-band' && publishedCarriesRating(d, pub.originalRating) && !nextRebuildSettles({ ...d, _showCategory: show.category }, TOL, getBestScore) ? { rebuildHadRating: true } : {}) });
  }
  if (!shouldUseAnchoredMode({ category, envFlag: false })) continue;
  out.scanned++;
  if (d.needsRescore === true) { out.alreadyQueued++; continue; }
  if (needsLateStarReanchor(d, { category, show, filePath: f })) { out.unanchored.push(rel); continue; }
  const s = d.llmScore && d.llmScore.score;
  if (typeof s === 'number' && d.humanReviewScore == null && d.adjudicatedScore == null) {
    const v = humanScoreOutsideStarBand(d, s);
    if (v && (s < v.floor - TOL || s > v.ceiling + TOL)) out.outOfBand.push(`${rel} score=${s} star=${v.starsRaw} band=${v.floor}-${v.ceiling}`);
  }
}
// The last run's counts file (committed by the workflow) remembers when each row was first seen, so a row counts only
// once a rebuild has had it (BRO-8245, star-band-drift-alert.js splitByRebuild). Without --counts every row is reported.
let previous = null;
let seen = {};
if (countsArg) {
  try { previous = JSON.parse(fs.readFileSync(countsArg.split('=')[1], 'utf8')); } catch { /* no history yet */ }
  // The opening-night lane holds a show on its press night and the rebuild leaves it out of the scan.
  const unscannedShows = scannedAt ? require('./lib/opening-night-lane/lease-guard').tonightShowIds({ now: scannedAt }) : [];
  const split = splitByRebuild(out.publishedOutOfBand, { scannedAt, previous, cleanKeys, unscannedShows });
  out.publishedOutOfBand = split.confirmed;
  out.publishedAwaitingRebuild = split.awaiting;
  seen = split.seen;
}
const bySource = {};
for (const r of out.publishedOutOfBand) bySource[r.source] = (bySource[r.source] || 0) + 1;
console.log(`scanned=${out.scanned} alreadyQueued=${out.alreadyQueued} unanchored=${out.unanchored.length} outOfBand=${out.outOfBand.length}`);
console.log(`published: joined=${out.publishedJoined} outOfBand=${out.publishedOutOfBand.length} queuedForRescore=${out.publishedQueued.length} bySource=${JSON.stringify(bySource)}${countsArg ? ` awaitingRebuild=${out.publishedAwaitingRebuild.length}` : ''}`);
if (countsArg) {
  const kinds = {};
  for (const r of out.publishedOutOfBand) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
  // Nothing joined = nothing checked: keep the last run's memory instead of forgetting every open row.
  const memory = out.publishedJoined ? { rowKeys: out.publishedOutOfBand.map(rowKey), seen } : { rowKeys: (previous && previous.rowKeys) || [], seen: (previous && previous.seen) || {} };
  fs.writeFileSync(countsArg.split('=')[1], JSON.stringify({ generatedAt: new Date().toISOString(), publishedJoined: out.publishedJoined, publishedOutOfBand: out.publishedOutOfBand.length, awaitingRebuild: out.publishedAwaitingRebuild.length, queuedForRescore: out.publishedQueued.length, bySource, kinds, ...memory }, null, 2) + '\n');
}
if (jsonArg) fs.writeFileSync(jsonArg.split('=')[1], JSON.stringify(out, null, 2));
const strictFail = process.argv.includes('--strict') && (out.publishedOutOfBand.length || out.publishedJoined === 0);
// BRO-7181: --alert files or clears the worker cards (scripts/lib/star-band-drift-alert.js); exitCode, not
// process.exit, so the router finishes before the process ends.
(async () => {
  if (process.argv.includes('--alert')) {
    const { decideStarBandAlerts } = require('./lib/star-band-drift-alert');
    const { routeAuditDecisions } = require('./lib/audit-alert');
    await routeAuditDecisions(decideStarBandAlerts(out), 'audit-star-band-drift');
  }
  process.exitCode = strictFail ? 1 : 0;
})().catch((err) => {
  console.error(`audit-star-band-drift: alert step failed: ${err.stack || err.message}`);
  process.exitCode = 3;
});
