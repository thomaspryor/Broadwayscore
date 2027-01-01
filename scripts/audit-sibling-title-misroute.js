#!/usr/bin/env node
/**
 * audit-sibling-title-misroute.js — backfill audit for the SAME-TITLE sibling
 * class of cross-show contamination: two shows.json entries with the same
 * (normalized) title — most commonly a regional/pre-Broadway run and its
 * Broadway transfer, linked via transferOf/transferredTo — where a review
 * landed under the WRONG one of the pair.
 *
 * classifyMarketRouting() (scripts/lib/market-routing.js) already prevents
 * this at WRITE time. What it can't do is retroactively fix files that were
 * written before the guard existed (or before a since-fixed bug in it) — the
 * guard only ever runs on the review being written *right now*. Found
 * 2026-08-14: two-strangers-carry-a-cake-across-new-york-at-art-regional-2025
 * carried 4 live reviews (NYT, TheWrap, NYSR x2) that are actually about the
 * Broadway transfer, dated from before firstSeenAt stamping existed. Nothing
 * had ever re-checked existing files against the guard's current logic.
 *
 * This script closes that gap: for every show with a same-title sibling, it
 * re-runs classifyMarketRouting against each existing review-texts file's own
 * url/publishDate, and reports (or --fix) any file the guard would place
 * differently today.
 *
 * --fix is for manual, supervised runs only — same posture as
 * audit-cross-show-url.js's own "report-only by default, NEVER auto --fix
 * the whole corpus" rule. It is NOT wired into any CI workflow with --fix.
 * Two reasons: (1) it moves/deletes files non-atomically (read → write →
 * unlink, no lock, no transaction) against a directory tree that many
 * scheduled scrapers write to concurrently — running --fix unattended risks
 * racing a live write; (2) classifyMarketRouting's signals (date proximity,
 * URL year, venue substrings) can still disagree with clear content evidence
 * on individual files (found while building this: 4 flagged shows where the
 * date-only Tier-1 heuristic contradicted an explicit "-broadway-" or
 * "/london/" URL marker) — verify each --fix target by hand before applying,
 * the way this script's own author did for the Two Strangers pair.
 * Rollback: data/review-texts is a git repo (private broadway-review-texts) —
 * a bad --fix run is a normal `git revert` on that commit, same as any other
 * data-repo mistake. Run --fix against a clean working tree so the run is
 * its own isolated, revertible commit.
 *
 * Usage:
 *   node scripts/audit-sibling-title-misroute.js                 # report
 *   node scripts/audit-sibling-title-misroute.js --show=ID        # one show
 *   node scripts/audit-sibling-title-misroute.js --fix            # apply
 *   node scripts/audit-sibling-title-misroute.js --json
 *   node scripts/audit-sibling-title-misroute.js --strict         # CI gate
 *   node scripts/audit-sibling-title-misroute.js --update-baseline # freeze current hits
 *
 * --strict fails ONLY on a hit not already in the baseline (data/audit/
 * sibling-title-misroute-baseline.json), not on a raw reroute+ambiguous
 * count ceiling. A plain count ceiling would mask a genuinely new misroute
 * the same run in which one of the known baseline hits happens to get
 * hand-fixed (count stays flat), and would give zero headroom for
 * classifyMarketRouting's own documented heuristic disagreements (date-only
 * Tier-1 signal vs an explicit URL market marker) to flap CI on an unrelated
 * push — the same class of flap audit-contradicted-flag-basis.js's --max
 * headroom and audit-direct-provider-calls.js's baseline file both exist to
 * prevent. Identity-based diffing (mirrors audit-direct-provider-calls.js:
 * freeze known offenders by key, fail only on a key outside that set) avoids
 * both failure modes. --update-baseline is a manual, supervised operation
 * (same posture as --fix) — never run from CI.
 */
'use strict';

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const { normalizeArticleUrl } = require('./lib/combined-review-utils');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const path = require('path');
const { listShowDirs } = require('./lib/list-show-dirs');
const { buildSiblingIndex, classifyMarketRouting } = require('./lib/market-routing');
const { assertCorpusScanned } = require('./lib/corpus-scan-guard');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { shouldSkipWrongProductionAudit, duplicateOfInheritedFlag } = require('./lib/review-guards');
const { invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { findSiblingSameUrlPairs, haveDistinctTexts } = require('./lib/sibling-same-url');
const { computeStaleBaselineKeys, reportStaleBaseline, pruneStaleEntries, runStaleModes } = require('./lib/stale-baseline');

const USAGE = `audit-sibling-title-misroute.js — backfill audit for the same-title sibling class of cross-show contamination.

Usage:
  node scripts/audit-sibling-title-misroute.js                  # report
  node scripts/audit-sibling-title-misroute.js --show=ID         # one show
  node scripts/audit-sibling-title-misroute.js --fix             # apply
  node scripts/audit-sibling-title-misroute.js --json
  node scripts/audit-sibling-title-misroute.js --strict          # CI gate
  node scripts/audit-sibling-title-misroute.js --update-baseline # freeze current hits
  node scripts/audit-sibling-title-misroute.js --check-stale     # exit 1 on baseline hits no longer found (BRO-5315)
  node scripts/audit-sibling-title-misroute.js --prune-stale     # drop only those hits from the baseline
  node scripts/audit-sibling-title-misroute.js --help, -h        print this usage and exit
`;
if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); process.exit(0); }

const REVIEW_TEXTS_DIR = path.join(__dirname, '..', 'data', 'review-texts');
const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const BASELINE_PATH = path.join(__dirname, '..', 'data', 'audit', 'sibling-title-misroute-baseline.json');

const ARGV = process.argv.slice(2);
const FIX = ARGV.includes('--fix');
const JSON_OUT = ARGV.includes('--json');
const STRICT = ARGV.includes('--strict');
const UPDATE_BASELINE = ARGV.includes('--update-baseline');
const STALE_MODE = ARGV.includes('--check-stale') || ARGV.includes('--prune-stale'); // BRO-5315
const showArg = ARGV.find(a => a.startsWith('--show='));
const ONLY_SHOW = showArg ? showArg.replace('--show=', '').trim() : null;

// Stable identity for baseline diffing — type+showId+file+targetShowId.
// targetShowId is included so a RECLASSIFICATION of an already-baselined file
// (e.g. a third same-title sibling later added, shifting classifyMarketRouting's
// verdict to a different target) still trips as new, rather than silently
// riding the old key. Same coarser granularity as audit-direct-provider-calls.js
// (keys by file) otherwise — a rename of the underlying review file drops out
// of the baseline like that precedent too; accepted tradeoff, documented there.
function hitKey(h) {
  return `${h.type}:${h.showId}:${h.file}:${h.targetShowId || ''}`;
}

function loadBaselineDoc() {
  try {
    const raw = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    return { ...raw, hits: Array.isArray(raw.hits) ? raw.hits : [] };
  } catch {
    return { hits: [] };
  }
}

function loadBaselineKeys() {
  try {
    const raw = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
    return new Set(Array.isArray(raw.hits) ? raw.hits.map(hitKey) : []);
  } catch {
    return new Set();
  }
}

// Mirrors review-file-writer.js's humanCleared check — never override an
// explicit human decision, whichever direction it went. wrongProduction===false
// is the one case shouldSkipWrongProductionAudit() doesn't cover (it also
// checks allowCrossMarket, which this OR picks up).
function isHumanCleared(d) {
  return !!(d && (
    d.wrongProduction === false ||
    shouldSkipWrongProductionAudit(d)
  ));
}

// Already flagged (by this guard or any other) — not this audit's job to redo.
// isNonReview/nonReviewFlag/nonReviewContent mirrors the skip convention used by
// audit-review-contamination.js: a file classified as not-a-review isn't a
// production-routing candidate in the first place (oh-mary-west-end-2025's
// deadline--unknown.json — a Broadway casting-news piece with a malformed
// publishDate — was marked isNonReview but still tripped this gate).
function isAlreadyFlagged(d) {
  return !!(d && (
    d.wrongProduction === true || d.wrongShow === true ||
    d.isNonReview === true || d.nonReviewFlag === true || d.nonReviewContent === true
  ));
}

// BRO-9345: a same-url copy of a file already flagged as another production's is not a second misroute when the rebuild
// makes it inherit that flag. The rebuild's own function decides: it lets a copy with different text or a clear count.
function isCopyOfFlagged(d, showDir, show) {
  if (!d.duplicateOf || !/^[^/\\]+\.json$/.test(d.duplicateOf)) return false;
  const refPath = path.join(showDir, d.duplicateOf);
  let ref;
  try { ref = JSON.parse(fs.readFileSync(refPath, 'utf8')); } catch { return false; }
  return isAlreadyFlagged(ref) && !!ref.url && normalizeArticleUrl(String(ref.url)) === normalizeArticleUrl(String(d.url))
    && !!duplicateOfInheritedFlag(d, ref, show, refPath);
}

// Ordinal content-quality rank so --fix's dedup-by-URL path never discards
// the better of two copies of the same review. Ties (equal rank) keep the
// EXISTING target copy and drop the source — never destructive when quality
// is indistinguishable. Mirrors the tier order used elsewhere in the corpus
// (complete > truncated > excerpt > stub > invalid/missing).
const CONTENT_TIER_RANK = { complete: 4, truncated: 3, excerpt: 2, stub: 1, invalid: 0 };
function reviewQualityRank(d) {
  const tierRank = CONTENT_TIER_RANK[d && d.contentTier] ?? -1;
  const hasScore = d && (d.assignedScore != null || (d.llmScore && d.llmScore.score != null)) ? 1 : 0;
  const textLen = (d && typeof d.fullText === 'string') ? d.fullText.length : 0;
  return [tierRank, hasScore, textLen];
}
function isHigherQuality(a, b) {
  const ra = reviewQualityRank(a);
  const rb = reviewQualityRank(b);
  for (let i = 0; i < ra.length; i++) {
    if (ra[i] !== rb[i]) return ra[i] > rb[i];
  }
  return false;
}

// Find a filename in targetDir that doesn't collide, looping (not a single
// one-shot rename) so a second/third collision can't silently overwrite an
// unrelated file before the source is unlinked.
function uniqueDestName(targetDir, baseName) {
  let destName = baseName;
  let n = 1;
  while (fs.existsSync(path.join(targetDir, destName))) {
    n++;
    destName = baseName.replace(/\.json$/, `-rerouted${n > 2 ? `-${n}` : ''}.json`);
  }
  return destName;
}

function loadShows() {
  const raw = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  return Array.isArray(raw) ? raw : raw.shows;
}

function main() {
  if (!fs.existsSync(REVIEW_TEXTS_DIR)) {
    console.error(`✗ review-texts not found at ${REVIEW_TEXTS_DIR} (worktree without data symlinks?)`);
    process.exit(2);
  }

  const shows = loadShows();
  const byId = new Map(shows.map(s => [s.id, s]));
  const siblingIndex = buildSiblingIndex(shows);

  let dirs = listShowDirs(REVIEW_TEXTS_DIR, { silent: true })
    .filter(d => d !== '_pending' && d !== '_superseded-misattributed');
  if (ONLY_SHOW) dirs = dirs.filter(d => d === ONLY_SHOW);

  let scanned = 0;
  const hits = [];

  for (const showId of dirs) {
    const sibData = siblingIndex.get(showId);
    // No same-title or head-keyed ("Tosca" / "Tosca - English National Opera") sibling: nothing to check.
    if (!sibData || (!sibData.siblings.length && !(sibData.labelledSiblings || []).length)) continue;
    const show = byId.get(showId);
    if (!show) continue;

    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    let files;
    try { files = fs.readdirSync(showDir).filter(f => f.endsWith('.json')); } catch { continue; }

    for (const f of files) {
      const fp = path.join(showDir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { continue; }
      if (!d.url) continue;
      scanned++;

      if (isHumanCleared(d) || isCopyOfFlagged(d, showDir, show)) continue;

      const decision = classifyMarketRouting({
        showId,
        url: d.url,
        outletId: d.outletId,
        publishDate: d.publishDate,
        category: show.category,
        siblingIndex,
        text: d.fullText || null, // the writer reads it too, so the two agree
      });

      if (decision.action === 'reroute' && !isAlreadyFlagged(d)) {
        hits.push({
          type: 'reroute', showId, targetShowId: decision.targetShowId, file: f, filePath: fp,
          url: d.url, reason: decision.reason,
        });
      } else if (decision.action === 'accept' && decision.flag === 'wrongProduction' && !isAlreadyFlagged(d)) {
        hits.push({
          type: 'ambiguous', showId, file: f, filePath: fp, url: d.url,
          reason: decision.reason, signalsByCandidate: decision.signalsByCandidate,
        });
      } else if (decision.action === 'reject') {
        hits.push({ type: 'reject', showId, file: f, filePath: fp, url: d.url, reason: decision.reason });
      }
    }
  }

  // Must run after the scan completes but before any exit decision — a
  // missing/empty review-texts checkout scans 0 files and would otherwise
  // report a false-clean pass (task #1069 vacuous-gate class). Gated on
  // STRICT/UPDATE_BASELINE only: a plain report run has nothing to gate.
  assertCorpusScanned(scanned, { gate: STRICT || UPDATE_BASELINE || STALE_MODE });

  // BRO-4674: one url counted on two same-title productions. Undated files
  // score no routing signal, so the per-file pass above accepts both copies.
  // Report-only (never --fix): deciding which copy is wrong needs a person.
  const loadFiles = (id) => {
    const dir = path.join(REVIEW_TEXTS_DIR, id);
    let names;
    try { names = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort(); } catch { return []; }
    const out = [];
    for (const file of names) {
      try { out.push({ file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) }); } catch { /* unreadable */ }
    }
    return out;
  };
  // A clear on ONE copy says that copy belongs where it is, which makes the
  // other copy the suspect, so only a pair cleared on both sides is skipped.
  const isCounted = (d) => !isAlreadyFlagged(d) && !d.duplicateOf && d.isRoundupArticle !== true;
  const bothCleared = (l, r) => (isHumanCleared(l) && isHumanCleared(r)) || haveDistinctTexts(l, r);
  for (const p of findSiblingSameUrlPairs(siblingIndex, loadFiles, isCounted, bothCleared)) {
    if (ONLY_SHOW && p.showId !== ONLY_SHOW && p.targetShowId !== ONLY_SHOW) continue;
    hits.push({
      type: 'same-url', showId: p.showId, file: p.file, targetShowId: p.targetShowId,
      filePath: path.join(REVIEW_TEXTS_DIR, p.showId, p.file), url: p.url,
      reason: `same url as ${p.targetShowId}/${p.targetFile}`,
    });
  }

  const rerouteHits = hits.filter(h => h.type === 'reroute');
  const ambiguousHits = hits.filter(h => h.type === 'ambiguous');
  const rejectHits = hits.filter(h => h.type === 'reject');
  const sameUrlHits = hits.filter(h => h.type === 'same-url');

  if (UPDATE_BASELINE) {
    const baseline = {
      generatedAt: new Date().toISOString().slice(0, 10),
      hits: [...rerouteHits, ...ambiguousHits, ...sameUrlHits].map(h => ({
        type: h.type, showId: h.showId, file: h.file, targetShowId: h.targetShowId || null,
      })),
    };
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n');
    console.log(`✅ Baseline updated: ${baseline.hits.length} known sibling-title misroute hit(s) (${BASELINE_PATH})`);
    return;
  }

  if (STALE_MODE) {
    // --show= narrows the scan, which would make every other baselined hit
    // look fixed; --fix mutates the corpus mid-run.
    if (ONLY_SHOW || FIX) {
      console.error('--check-stale/--prune-stale need a full, read-only scan: drop --show= and --fix.');
      process.exit(2);
    }
    const baselineDoc = loadBaselineDoc();
    runStaleModes(ARGV, {
      stale: computeStaleBaselineKeys(baselineDoc.hits.map(hitKey), [...rerouteHits, ...ambiguousHits, ...sameUrlHits].map(hitKey)),
      label: 'sibling-title-misroute',
      updateCmd: 'node scripts/audit-sibling-title-misroute.js --prune-stale',
      prune: (stale) => {
        baselineDoc.hits = pruneStaleEntries(baselineDoc.hits, hitKey, stale);
        fs.writeFileSync(BASELINE_PATH, JSON.stringify(baselineDoc, null, 2) + '\n');
      },
    });
  }

  if (FIX) {
    for (const h of rerouteHits) {
      try {
        const d = JSON.parse(fs.readFileSync(h.filePath, 'utf8'));
        const targetDir = path.join(REVIEW_TEXTS_DIR, h.targetShowId);
        const normUrl = normalizeArticleUrl(String(d.url)) || '';
        let existingMatch = null; // { file, data } — the target-dir file with the same URL, if any
        if (fs.existsSync(targetDir)) {
          for (const tf of fs.readdirSync(targetDir).filter(x => x.endsWith('.json'))) {
            try {
              const td = JSON.parse(fs.readFileSync(path.join(targetDir, tf), 'utf8'));
              const tUrl = td.url ? normalizeArticleUrl(String(td.url)) : null;
              if (tUrl && tUrl === normUrl) { existingMatch = { file: tf, data: td }; break; }
            } catch { /* skip unreadable */ }
          }
        }
        if (existingMatch) {
          if (isHigherQuality(d, existingMatch.data)) {
            // The misrouted copy is BETTER than what's already at the target
            // (e.g. complete text vs a stub) — overwrite the target with it
            // instead of discarding it, then remove the source.
            d.showId = h.targetShowId;
            fs.writeFileSync(path.join(targetDir, existingMatch.file), JSON.stringify(d, null, 2) + '\n');
            fs.unlinkSync(h.filePath);
            h.applied = `overwrote-lower-quality-duplicate:${path.join(h.targetShowId, existingMatch.file)}`;
          } else {
            fs.unlinkSync(h.filePath);
            h.applied = 'deleted-duplicate';
          }
        } else {
          fs.mkdirSync(targetDir, { recursive: true });
          d.showId = h.targetShowId;
          const destName = uniqueDestName(targetDir, h.file);
          fs.writeFileSync(path.join(targetDir, destName), JSON.stringify(d, null, 2) + '\n');
          fs.unlinkSync(h.filePath);
          h.applied = `moved-to:${path.join(h.targetShowId, destName)}`;
        }
      } catch (e) {
        h.applyError = e.message;
      }
    }
    for (const h of ambiguousHits) {
      try {
        const d = JSON.parse(fs.readFileSync(h.filePath, 'utf8'));
        if (laneBypasses(d, 'tourCrossMarket')) continue; // BRO-4807: lane reviews are never flagged
        d.wrongProduction = true;
        invalidateWrongProductionAutoClear(d);
        d.wrongProductionReason = h.reason || 'ambiguous-production';
        if (h.signalsByCandidate) d.ambiguousProductionSignals = h.signalsByCandidate;
        fs.writeFileSync(h.filePath, JSON.stringify(d, null, 2) + '\n');
        h.applied = 'flagged-wrongProduction';
      } catch (e) {
        h.applyError = e.message;
      }
    }
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ scanned, reroute: rerouteHits, ambiguous: ambiguousHits, reject: rejectHits, sameUrl: sameUrlHits }, null, 2));
  } else {
    console.log(`Sibling-title misroute audit: scanned ${scanned} files across ${dirs.length} show dirs with same-title siblings`);
    console.log(`  reroute (wrong show today): ${rerouteHits.length}`);
    for (const h of rerouteHits) {
      console.log(`    ${h.showId} -> ${h.targetShowId}  ${h.file}  (${h.reason})${h.applied ? `  [${h.applied}]` : ''}${h.applyError ? `  [ERROR: ${h.applyError}]` : ''}`);
    }
    console.log(`  ambiguous (unflagged, should be wrongProduction): ${ambiguousHits.length}`);
    for (const h of ambiguousHits) {
      console.log(`    ${h.showId}  ${h.file}  (${h.reason})${h.applied ? `  [${h.applied}]` : ''}${h.applyError ? `  [ERROR: ${h.applyError}]` : ''}`);
    }
    console.log(`  same url counted on two productions (report-only): ${sameUrlHits.length}`);
    for (const h of sameUrlHits) console.log(`    ${h.showId}  ${h.file}  (${h.reason})`);
    if (rejectHits.length) {
      console.log(`  reject (no plausible target, not auto-fixed): ${rejectHits.length}`);
      for (const h of rejectHits) console.log(`    ${h.showId}  ${h.file}  (${h.reason})`);
    }
    if (FIX) console.log(`\n✓ Applied fixes to ${rerouteHits.filter(h => h.applied).length + ambiguousHits.filter(h => h.applied).length} file(s).`);
  }

  if (STRICT && !FIX) {
    const baselineKeys = loadBaselineKeys();
    const newHits = [...rerouteHits, ...ambiguousHits, ...sameUrlHits].filter(h => !baselineKeys.has(hitKey(h)));
    if (!ONLY_SHOW) {
      const stale = computeStaleBaselineKeys(loadBaselineDoc().hits.map(hitKey), [...rerouteHits, ...ambiguousHits, ...sameUrlHits].map(hitKey));
      if (stale.length) reportStaleBaseline(stale, { label: 'sibling-title-misroute', updateCmd: 'node scripts/audit-sibling-title-misroute.js --prune-stale' });
    }
    if (newHits.length > 0) {
      console.error(`\n✗ STRICT: ${newHits.length} sibling-title misroute(s) NOT in baseline (${BASELINE_PATH}):`);
      for (const h of newHits) {
        console.error(`    [${h.type}] ${h.showId}${h.targetShowId ? ` -> ${h.targetShowId}` : ''}  ${h.file}  (${h.reason})`);
      }
      console.error(`  Verify by hand, then either fix the file or run --update-baseline once it's a confirmed, deliberately-unfixed FP.`);
      process.exit(1);
    }
  }
}

main();
