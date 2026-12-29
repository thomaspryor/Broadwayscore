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
const { publishedJoinMode, recordLivesElsewhere, excludedEvidence } = require('./lib/published-join-eligibility');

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
try {
  const doc = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'reviews.json'), 'utf8'));
  for (const r of doc.reviews || []) {
    if (!r || !r.showId || !r.url || typeof r.assignedScore !== 'number') continue;
    published.set(`${r.showId}|${canonicalizeUrlForDedup(r.url)}`, { score: r.assignedScore, source: r.scoreSource || 'unknown', criticName: r.criticName });
  }
} catch { /* no reviews.json: the published check reports 0 joined rows, which the summary line makes visible */ }

// Files sharing one published key, so a duplicate/twin is skipped only when a sibling stands in for it (BRO-5927).
const siblingsByKey = new Map();
const copiesByUrl = new Map();
for (const f of glob.sync(path.join(ROOT, 'data', 'review-texts', '*', '*.json'))) {
  let d;
  try { d = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { continue; }
  if (!d.url) continue;
  const u = canonicalizeUrlForDedup(d.url);
  if (!copiesByUrl.has(u)) copiesByUrl.set(u, []);
  copiesByUrl.get(u).push({ showId: path.basename(path.dirname(f)), excluded: excludedEvidence(d) });
  const k = `${path.basename(path.dirname(f))}|${u}`;
  if (!siblingsByKey.has(k)) siblingsByKey.set(k, []);
  siblingsByKey.get(k).push({ criticName: d.criticName, duplicateOf: d.duplicateOf, originalRating: d.originalRating, originalScore: d.originalScore, starRating: d.starRating, originalScoreSource: d.originalScoreSource, originalScoreCleared: d.originalScoreCleared });
}

const out = { scanned: 0, alreadyQueued: 0, unanchored: [], outOfBand: [], publishedJoined: 0, publishedOutOfBand: [], publishedQueued: [] };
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
  const key = d.url ? `${showId}|${canonicalizeUrlForDedup(d.url)}` : null;
  const joined = key ? published.get(key) : null;
  const mode = d.url && recordLivesElsewhere(d, showId, copiesByUrl.get(canonicalizeUrlForDedup(d.url))) ? null
    : publishedJoinMode(d, joined, key ? siblingsByKey.get(key) : []);
  const pub = mode ? joined : null;
  if (pub) {
    out.publishedJoined++;
    // A shadowed twin is judged on the critic's rating only: its model consensus is not the published record's (BRO-5927).
    const v = publishedScoreViolation(d, pub.score, { tol: TOL, unanimousTol: mode === 'shadowed' ? Infinity : undefined });
    // A reasoned text dispute of a rating that the article does not print stands (getBestScore keeps it, BRO-4839).
    const standingDispute = pub.source === 'adjudicated' && adjudicationStandsAgainstRating(d);
    // A file already flagged needsRescore is being repaired by the drain; it is reported, not failed.
    if (v && !standingDispute) (d.needsRescore === true ? out.publishedQueued : out.publishedOutOfBand).push({ file: rel, score: pub.score, source: pub.source, kind: v.kind, detail: v.detail });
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
const bySource = {};
for (const r of out.publishedOutOfBand) bySource[r.source] = (bySource[r.source] || 0) + 1;
console.log(`scanned=${out.scanned} alreadyQueued=${out.alreadyQueued} unanchored=${out.unanchored.length} outOfBand=${out.outOfBand.length}`);
console.log(`published: joined=${out.publishedJoined} outOfBand=${out.publishedOutOfBand.length} queuedForRescore=${out.publishedQueued.length} bySource=${JSON.stringify(bySource)}`);
// The last run's counts file (committed daily) is the alert's memory of what it saw (BRO-8973).
let previousRowKeys = null;
if (countsArg) {
  try { previousRowKeys = JSON.parse(fs.readFileSync(countsArg.split('=')[1], 'utf8')).rowKeys || null; } catch { /* no history yet */ }
  const kinds = {};
  for (const r of out.publishedOutOfBand) kinds[r.kind] = (kinds[r.kind] || 0) + 1;
  fs.writeFileSync(countsArg.split('=')[1], JSON.stringify({ generatedAt: new Date().toISOString(), publishedJoined: out.publishedJoined, publishedOutOfBand: out.publishedOutOfBand.length, queuedForRescore: out.publishedQueued.length, bySource, kinds, rowKeys: out.publishedJoined ? out.publishedOutOfBand.map(require('./lib/star-band-drift-alert').rowKey) : (previousRowKeys || []) }, null, 2) + '\n');
}
if (jsonArg) fs.writeFileSync(jsonArg.split('=')[1], JSON.stringify(out, null, 2));
const strictFail = process.argv.includes('--strict') && (out.publishedOutOfBand.length || out.publishedJoined === 0);
// BRO-7181: --alert files or clears the worker cards (scripts/lib/star-band-drift-alert.js); exitCode, not
// process.exit, so the router finishes before the process ends.
(async () => {
  if (process.argv.includes('--alert')) {
    const { decideStarBandAlerts } = require('./lib/star-band-drift-alert');
    const { routeAuditDecisions } = require('./lib/audit-alert');
    await routeAuditDecisions(decideStarBandAlerts(out, { previousRowKeys }), 'audit-star-band-drift');
  }
  process.exitCode = strictFail ? 1 : 0;
})().catch((err) => {
  console.error(`audit-star-band-drift: alert step failed: ${err.stack || err.message}`);
  process.exitCode = 3;
});
