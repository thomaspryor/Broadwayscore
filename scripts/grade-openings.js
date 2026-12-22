#!/usr/bin/env node
'use strict';

/**
 * BRO-7082: grade every recent opening (Broadway, Off-Broadway, West End,
 * Off-West End): did the pipeline get its reviews live on its own, or did a
 * person / Claude session step in? Logic in scripts/lib/opening-grade.js.
 *
 * Reads: data/shows.json, data/reviews.json, data/review-texts/** (files + git history),
 *        data/audit/press-night/*.json, data/audit/show-review-gap.json.
 * Writes: data/audit/opening-grades.json (single writer), or --out.
 *
 *   node scripts/grade-openings.js                       # openings of the last 14 days
 *   node scripts/grade-openings.js --from=2026-09-08 --to=2026-11-05 --out=data/audit/opening-grades-baseline.json
 *   --show=<id>   grade one show (with --from/--to covering its opening)
 *   --dry-run     print, do not write
 *
 * Advisory: exits 0 on success; 1 only on unusable input (no shows.json / no review-texts git).
 */

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const pm = require('./lib/press-night-manual-actions');
const og = require('./lib/opening-grade');
const { citedUncollectedNow } = require('./lib/audit-show-review-gap');
const { loadBlocklist } = require('./lib/poller-blocklist');
const { findExpectedCriticGaps, expectedMissingForShow } = require('./lib/expected-critics');
const { loadAcks } = require('./lib/t1-scoreboard');
const recovery = require('./lib/expected-critics-recovery');

const ROOT = path.join(__dirname, '..');
const arg = (k) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const flag = (k) => process.argv.includes(`--${k}`);
const DAY = 86400000;
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

/**
 * Missing usual-critic cells for these openings (BRO-7166), minus the ones the
 * automatic recovery is still searching for (BRO-7312): the grade names a
 * missing critic only once the automation has given up on it.
 * Never throws: a grade without it is still a grade.
 */
function expectedCriticGaps(openings, nowMs) {
  try {
    const reviews = readJson(path.join(ROOT, 'data/reviews.json'), { reviews: [] }).reviews || [];
    const outlets = readJson(path.join(ROOT, 'data/outlet-registry.json'), { outlets: {} }).outlets || {};
    const state = recovery.loadRecoveryState();
    const gaps = findExpectedCriticGaps({ shows: openings, reviews, outlets, acks: recovery.mergedAcks(loadAcks(), state), nowMs, since: '0000-01-01' });
    return recovery.splitForOwner(gaps, state, nowMs).visible;
  } catch (e) {
    console.error(`grade-openings: expected-critics skipped (${e.message})`);
    return [];
  }
}

function git(rtDir, args) {
  return execFileSync('git', ['-C', rtDir, ...args], { encoding: 'utf8', timeout: 180000, maxBuffer: 256 * 1024 * 1024 });
}

/** Earliest instant the review-texts history covers: null for a full clone, else the newest shallow boundary's commit time. */
function historyFrom(rtDir) {
  if (git(rtDir, ['rev-parse', '--is-shallow-repository']).trim() !== 'true') return null;
  const shallowFile = path.resolve(rtDir, git(rtDir, ['rev-parse', '--git-path', 'shallow']).trim());
  const shas = fs.readFileSync(shallowFile, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  let latest = 0;
  for (const sha of shas) {
    const t = Date.parse(git(rtDir, ['log', '-1', '--format=%cI', sha]).trim());
    if (Number.isFinite(t) && t > latest) latest = t;
  }
  return latest || Date.now(); // unreadable boundary: treat as covering nothing
}

/** Commits that can be hand evidence: non-bot authors, plus every `ingest-urls:` commit. */
function loadCommits(rtDir, sinceIso, untilIso) {
  const base = ['log', 'HEAD', `--since=${sinceIso}`, `--until=${untilIso}`, `--format=${pm.LOG_FORMAT}`, '--name-status', '--no-renames']; // name-status: added vs modified per file (BRO-7375)
  const human = pm.parseGitLog(git(rtDir, [...base, '--perl-regexp', '--author=^(?!GitHub Action|github-actions)']));
  const ingest = pm.parseGitLog(git(rtDir, [...base, '--grep=^ingest-urls:']));
  // ingest-urls.yml's own fallback commit when the script did not commit
  // itself: bot-authored, but still a hand dispatch (never caller-tagged).
  const fallback = pm.parseGitLog(git(rtDir, [...base, '--grep=^data: Ingest URLs for ']));
  // BRO-7375: the aggregator-gap audit's automated ingests ("ingest: ...")
  // feed sweepFinds (reviews a later pass created), never the hand signals.
  const sweep = pm.parseGitLog(git(rtDir, [...base, '--grep=^ingest: ']));
  const bySha = new Map();
  for (const c of [...human, ...ingest, ...fallback, ...sweep]) bySha.set(c.sha, c);
  return [...bySha.values()];
}

// BRO-7821: every commit (bots included) that touched the <show>/<outlet>--*.json files of an outlet a sweep
// commit added a file for, so the grader can tell a stale-checkout re-creation of a renamed first-pass file
// from a real sweep find. Glob pathspecs, no --full-diff: only those outlet files are listed, which is all
// the rule reads, and checkpoint commits touching thousands of files stay cheap.
// Kept apart from loadCommits: the hand-signal rules must never see bot commits.
function loadSweepPathHistory(rtDir, commits, sinceIso, untilIso) {
  const specs = [...new Set(commits.filter((c) => /^ingest: /i.test(c.subject || '') && Array.isArray(c.added))
    .flatMap((c) => c.added).map((p) => p.match(/^([^/]+\/[^/]+?--)[^/]*\.json$/)).filter(Boolean)
    .map((m) => `:(glob)${m[1].replace(/[*?[\]\\]/g, '\\$&')}*.json`))];
  const out = [];
  for (let i = 0; i < specs.length; i += 200) {
    out.push(...pm.parseGitLog(git(rtDir, ['log', 'HEAD', `--since=${sinceIso}`, `--until=${untilIso}`, `--format=${pm.LOG_FORMAT}`,
      '--name-status', '--no-renames', '--', ...specs.slice(i, i + 200)])));
  }
  return out;
}

/**
 * BRO-8618: when each show's review-texts folder got its first file (Map showId -> ms; absent = unknown or
 * not late-born). One git log pass and one tree listing for every show (a per-show walk cost ~2.4s each).
 * A folder already present at the window start (sinceIso) existed before the window, so it is left out.
 * A first add at or before the shallow boundary is the boundary commit listing every file as added, not a
 * real birth, so it is left out too. Never throws: without it a show is simply not judged late.
 */
function showFirstFileTimes(rtDir, showIds, historyFromMs, sinceIso) {
  const out = new Map();
  try {
    const want = new Set(showIds);
    if (!want.size) return out;
    const base = git(rtDir, ['rev-list', '-1', `--before=${sinceIso}`, 'HEAD']).trim();
    // No commit before the window and no shallow boundary to filter on: folder ages are unknowable.
    if (!base && historyFromMs == null) return out;
    const older = new Set(base ? git(rtDir, ['-c', 'core.quotepath=false', 'ls-tree', '--name-only', base]).split('\n').filter(Boolean) : []);
    const log = git(rtDir, ['-c', 'core.quotepath=false', 'log', 'HEAD', `--since=${sinceIso}`, '--diff-filter=A', '--no-renames', '--format=>%cI', '--name-only']);
    let at = null;
    for (const line of log.split('\n')) {
      if (line.startsWith('>')) { at = Date.parse(line.slice(1)); continue; }
      const id = line.split('/')[0];
      if (!line.includes('/') || !want.has(id) || older.has(id) || !Number.isFinite(at)) continue;
      // Earliest add wins (git log order is not strictly by committer time).
      if (!out.has(id) || at < out.get(id)) out.set(id, at);
    }
    for (const [id, t] of out) if (historyFromMs != null && t <= historyFromMs) out.delete(id);
  } catch (e) {
    console.error(`grade-openings: show first-file times skipped (${String(e.message).split('\n')[0]})`);
    out.clear();
  }
  return out;
}

function loadFiles(rtDir, showId) {
  const dir = path.join(rtDir, showId);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json') && !n.startsWith('_')); } catch { return []; }
  const out = [];
  for (const n of names) {
    const j = readJson(path.join(dir, n), null);
    if (j && typeof j === 'object' && !Array.isArray(j)) out.push({ ...j, _file: `${showId}/${n}` });
  }
  return out;
}

function main() {
  const nowMs = Date.now();
  const toDate = arg('to') || ymd(nowMs);
  const fromDate = arg('from') || ymd(nowMs - 14 * DAY);
  const auditOutPath = path.resolve(ROOT, arg('out') || 'data/audit/opening-grades.json');
  const rtDir = path.resolve(ROOT, arg('review-texts') || 'data/review-texts');

  const showsDoc = readJson(path.join(ROOT, 'data/shows.json'), null);
  const shows = Array.isArray(showsDoc) ? showsDoc : showsDoc && showsDoc.shows;
  if (!Array.isArray(shows)) { console.error('grade-openings: data/shows.json unreadable'); process.exit(1); }
  const reviewsDoc = readJson(path.join(ROOT, 'data/reviews.json'), null);
  const publishedReviews = Array.isArray(reviewsDoc) ? reviewsDoc : reviewsDoc && reviewsDoc.reviews;
  if (!Array.isArray(publishedReviews)) { console.error('grade-openings: data/reviews.json unreadable'); process.exit(1); }
  let openings = og.selectOpenings(shows, { fromDate, toDate });
  if (arg('show')) openings = openings.filter((s) => s.id === arg('show'));

  let hist;
  try { hist = historyFrom(rtDir); } catch (e) { console.error(`grade-openings: ${rtDir} is not a git checkout (${e.message.split('\n')[0]})`); process.exit(1); }

  const pnDir = path.join(ROOT, 'data/audit/press-night');
  const records = (fs.existsSync(pnDir) ? fs.readdirSync(pnDir) : []).filter((n) => n.endsWith('.json'))
    .map((n) => readJson(path.join(pnDir, n), null)).filter(Boolean);
  // Read-only input (written by the gap audit); joined from a dir so the orphaned-audit-write lint does not take it for a write.
  const auditInputs = path.join(ROOT, 'data', 'audit');
  const gap = readJson(path.join(auditInputs, 'show-review-gap.json'), { results: [] });
  const gapById = new Map((gap.results || []).map((r) => [r.showId, r]));

  const sinceMs = Date.parse(`${fromDate}T00:00:00Z`) - (og.BEFORE_H + 24) * 3600000;
  const untilMs = Math.min(nowMs, Date.parse(`${toDate}T00:00:00Z`) + (og.AFTER_H + 48) * 3600000);
  const commits = openings.length ? loadCommits(rtDir, new Date(sinceMs).toISOString(), new Date(untilMs).toISOString()) : [];
  const pathHistory = commits.length ? loadSweepPathHistory(rtDir, commits, new Date(sinceMs).toISOString(), new Date(untilMs).toISOString()) : [];

  const firstFiles = showFirstFileTimes(rtDir, openings.map((s) => s.id), hist, new Date(sinceMs).toISOString());

  // BRO-7166: usual critics still missing per opening (search-free, from reviews.json + the registry's standing sets).
  const expectedGaps = expectedCriticGaps(openings, nowMs);

  const grades = openings.map((show) => { const files = loadFiles(rtDir, show.id); const pn = og.pickPressNight(records, show); const hi = og.openingWindow(show, pn).hi; return og.gradeOpening({
    show,
    files,
    publishedReviews,
    rtDir,
    commits,
    pathHistory,
    historyFromMs: hist,
    showFirstFileMs: firstFiles.get(show.id) ?? null,
    pressNight: pn,
    gapResult: gapById.get(show.id) || null,
    // BRO-7147: aggregator-cited reviews the gap audit still lists as missing,
    // minus any collected since that audit ran.
    missingCited: gapById.has(show.id)
      // BRO-7161 F20: only files first seen by the end of opening week count as
      // held, so a later rescue cannot erase a gap that existed at the deadline.
      ? citedUncollectedNow(gapById.get(show.id), { heldFiles: files.filter((f) => !(Date.parse(f.firstSeenAt) > hi)), blocklist: loadBlocklist(path.join(rtDir, show.id)), show })
      : null,
    expectedMissing: expectedMissingForShow(show.id, expectedGaps),
    nowMs,
  }); }).sort((a, b) => (b.openingDate.localeCompare(a.openingDate)) || a.showId.localeCompare(b.showId));

  const doc = {
    schemaVersion: 4, // BRO-7374: live = published rows; lateLive is a subset, openingWeekLive excludes late arrivals.
    generatedAt: new Date(nowMs).toISOString(),
    generator: 'scripts/grade-openings.js (BRO-7082)',
    from: fromDate,
    to: toDate,
    windowHours: { before: og.BEFORE_H, after: og.AFTER_H },
    historyFrom: hist == null ? 'full' : new Date(hist).toISOString(),
    commitsScanned: commits.length,
    summary: og.summarize(grades),
    grades,
    // BRO-7375: reviews the first pass did not get, kept MISS_HISTORY_DAYS
    // (longer than the grade window) for the recurrence detector's 30-day rule.
    // Only shows graded in this run are replaced, so a --show run keeps the rest.
    firstPassMisses: og.mergeMissHistory(
      (readJson(auditOutPath, null) || {}).firstPassMisses || [],
      og.firstPassMisses(grades),
      // A grade whose git history does not reach its window cannot vouch that
      // a show had no misses: its earlier rows stay (ship-check).
      { nowMs, gradedShows: grades.filter((g) => g.historyCovers !== false).map((g) => g.showId) },
    ),
  };
  for (const g of grades) console.log(`${g.verdict.padEnd(13)} ${g.showId}  ${og.gradeLine(g)}`);
  console.log(JSON.stringify(doc.summary));
  if (flag('dry-run')) return;
  fs.mkdirSync(path.dirname(auditOutPath), { recursive: true });
  fs.writeFileSync(auditOutPath, `${JSON.stringify(doc, null, 2)}\n`);
  console.log(`wrote ${path.relative(ROOT, auditOutPath)} (${grades.length} openings)`);
}

if (require.main === module) main();
module.exports = { historyFrom, loadCommits, loadFiles, showFirstFileTimes };
