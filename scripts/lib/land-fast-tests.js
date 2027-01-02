#!/usr/bin/env node
/**
 * land-fast-tests.js — the cheap part of the land gauntlet, run first (BRO-7150).
 *
 * land.yml's unit gates run ~3,400 test files for ~16-25 min, and most refusals come from a
 * handful of cheap repo-wide invariant tests (byte caps, generated-file freshness, registry
 * counts, plain-wording ratchets) or from tests that name the file a branch changed. On
 * 2026-11-08 two such refusals arrived after 31 and 19 minutes; each test runs in seconds.
 *
 * This module picks those tests for a diff:
 *   1. INVARIANT_TESTS: repo-wide tests that refused real lands (every test file behind 2+
 *      refusals in the 7 days to 2026-11-08, per `land-timing-report.js --json`, plus the
 *      two refusals of BRO-7131). They always run.
 *   2. Tests that name a changed file: its repo path, its basename, or a distinctive stem
 *      (8+ chars), and a changed test file itself.
 *   3. Tests that scan a changed file's directory as a literal ('.github/workflows', '.claude'),
 *      unless the directory is too broad to mean anything (scripts/, src/, tests/unit/).
 * Tiers 2-3 are kept in that order until MAX_TARGETED files; known-slow files are left to the
 * full gauntlet (SLOW_TESTS), so the run stays inside about a minute.
 *
 * Each picked file is mapped to its land gate (unit-tests-node, scripts-lib-tests,
 * unit-tests-tsx), so the same list can scope land-gauntlet.sh (GAUNTLET_SCOPE_DIR) in land.yml
 * and drive the local pre-push run (land-preflight.mjs), judged the same way: a failure counts
 * only when the base passes it (land-gate-delta.js parseGateFailures).
 *
 * CLI:
 *   node scripts/lib/land-fast-tests.js select --base B [--tip T] [--scope-dir D] [--profile ci|local] [--json]
 *       print (or write <gate>.files into D and print the gate list) the picked tests
 *   node scripts/lib/land-fast-tests.js run --base B [--tip HEAD] [--profile local|ci] [--json]
 *       run them on T (this checkout when it is T and clean, else a throwaway worktree), re-run red
 *       files on B in a throwaway worktree, print the new failures.
 *       Exit 0 clean | 1 new failures | 2 usage | 3 could not judge
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { TEXT_SELECTOR_SOURCES } = require('./text-selector-version.js');

const ROOT = path.resolve(__dirname, '..', '..');

// Repo-wide invariant tests behind real land refusals. Keep sorted; the test checks each exists.
// Refresh from the ranked causes: `node scripts/lib/land-timing-report.js --days=7 --check-invariants` lists the missing ones
// (a test file that refused 2+ lands belongs here).
const INVARIANT_TESTS = [
  'scripts/V1-V3-dispatch-status.test.mjs',
  'scripts/audit-broadway-category-predicate.test.mjs',
  'scripts/audit-run-budget-coverage.test.mjs', // scans all workflows and scripts/; refused BRO-10135's third land (run 52426647995)
  'scripts/audit-run-budget-slack.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/audit-test-yml-lib-deps.test.mjs',
  'scripts/audit-toplevel-script-test-yml-coverage.test.mjs',
  'scripts/audit-venue-write-guard.test.mjs',
  'scripts/lib/aggregator-serp.test.mjs', // lists scripts/ against its inventory; refused BRO-10135's third land (run 52426647995)
  'scripts/lib/api-fallback-writer-drift.test.mjs',
  'scripts/lib/bare-node-test-guard.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/lib/build-script-dependencies.test.mjs', // 3.7s; refused 3 lands in the 7 days to 2026-11-29 (BRO-8395, land-timing-report --check-invariants)
  'scripts/lib/core-data-merge-registry.test.mjs',
  'scripts/lib/core-data-registry-coverage.test.mjs',
  'scripts/lib/exit-flushed.test.mjs', // scans all of scripts/, 0.3s; refused BRO-7351 31 min in (land run 42969447339)
  'scripts/lib/hook-replay.test.mjs', // 0.6s; caps the hook import graph, refused BRO-9640's land twice (a changed hook lib was not picked as a related test)
  'scripts/lib/is-main-module.test.mjs', // scans all of scripts/; refused BRO-7351's second land (run 42974325499)
  'scripts/lib/linear-state-types.test.mjs', // refused 3 lands in the 7 days to 2026-12-25 (land-timing-report --check-invariants)
  'scripts/lib/prod-held-flags-guard.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/lib/review-text-sidecars.test.mjs',
  'scripts/lib/review-write-safety.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/lib/run-push-audits.test.mjs',
  'scripts/lib/safe-form-allowlist.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/lib/test-yml-manifest-paths.test.mjs',
  'scripts/lib/tmpdir-for-tests.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/lib/with-timeout.test.mjs', // 1s; scans scripts/ and src/ for uncleared race timers; refused BRO-10228's land after a CLEAN local check (run 52514847754)
  'scripts/lib/workflow-queue-cap-coverage.test.mjs', // scans all of scripts/ for capped dispatches; refused BRO-7741 (land run 44241355564)
  'scripts/tests/global-instructions.test.mjs',
  'scripts/tests/help-flag-safety-guard.test.mjs',
  'scripts/tests/test-data-write-guard.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/tests/usage-ledger-coverage.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'scripts/validate-workflow-dependencies.test.mjs',
  'tests/unit/audit-delete-without-breadcrumb.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'tests/unit/audit-orphaned-audit-writes.test.mjs',
  'tests/unit/audit-push-retry-budgets-residual.test.mjs',
  'tests/unit/audit-script-wiring.test.mjs',
  'tests/unit/audit-stale-baseline-exceptions.test.mjs', // 0.2s; scans every tracked *exception/baseline*.json, refused BRO-9875's land 22 min in
  'tests/unit/audit-writer.test.mjs',
  'tests/unit/codex-parity.test.mjs', // 2s; refused 5 lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'tests/unit/count-plurals.test.mjs',
  'tests/unit/gemini-thinking-budget-guard.test.mjs',
  'tests/unit/guidance-refs.test.mjs', // 0.14s, refused BRO-9948 after 28 min (run 51885430634)
  'tests/unit/llm-usage-install-coverage.test.mjs', // 1.7s; scans scripts/ for unmetered model calls; refused BRO-10228's land after a CLEAN local check (run 52514847754)
  'tests/unit/morning-digest-quiet.test.mjs',
  'tests/unit/needs-rescore-chokepoint.test.mjs', // 7s; scans all of scripts/; refused BRO-9183's land after a CLEAN local check (run 53293430233)
  'tests/unit/opening-night-lane-flaggers.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'tests/unit/sanitize-venue-guard.test.mjs',
  'tests/unit/sibling-matchers-diacritics.test.mjs',
  'tests/unit/spawn-stdin-file.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'tests/unit/text-fetched-at-stamp-audit.test.mjs', // 4s; scans scripts/ through its audit lib; refused BRO-10447's land after a CLEAN local check (run 53177466113)
  'tests/unit/timeout-audit.test.mjs',
  'tests/unit/tmp-git-repo-teardown-retries.test.mjs',
  'tests/unit/workflow-rebuild-all-reviews-staleness-guard.test.mjs', // refused 2+ lands in the 7 days to 2026-11-27 (BRO-7150 refresh)
  'tests/unit/workflow-run-hint-inputs.test.mjs', // scans all of scripts/, 0.4s; refused BRO-7294 25 min in (land run 42833962510)
  'tests/unit/workflow-secret-gaps-budget.test.mjs',
];

// Directories whose name, as a literal, says nothing about what a test reads.
const BROAD_DIRS = new Set(['.', 'scripts', 'scripts/lib', 'scripts/tests', 'src', 'src/lib', 'src/app', 'src/components',
  'src/config', 'tests', 'tests/unit', 'tests/e2e', 'data', 'public', 'docs', 'memory', 'cloud-memory', 'scripts/llm-scoring']);
// Stems so common they match half the suite.
const COMMON_STEMS = new Set(['index', 'package', 'shows', 'reviews', 'README', 'CLAUDE', 'MEMORY', 'utils', 'config', 'constants']);
// Test files that take 20s+ alone (measured 2026-11-08): left to the full gauntlet unless invariant.
const SLOW_TESTS = new Set([
  'scripts/lib/land-branch.test.mjs',
  'scripts/tests/gc-dry-run-parity.test.mjs',
  'scripts/tests/session-start-staleness.test.mjs',
  'scripts/tests/verify-edits-cloud-session-gates.test.mjs',
  'scripts/tests/verify-edits-scoring-gate.test.mjs',
  'tests/unit/linear-next.test.mjs',
  'tests/unit/pre-push-visual-gate.test.mjs',
  'tests/unit/push-via-git-api.test.mjs',
  'tests/unit/push-with-retry-abort-preserves-head.test.mjs',
  'tests/unit/rebuild-fast-push-retry.test.mjs',
  'tests/unit/validate-data-dry-run.test.mjs',
  'tests/unit/validate-data-push-refusal-sentinel.test.mjs',
  'tests/unit/validate-data-push-refusal-sentinel-clean.test.mjs',
  'tests/unit/verify-edits-prefix.test.mjs',
]);
// Invariants left out of the LOCAL run only: run-push-audits.test.mjs spends ~80s of its 87s
// running the push audits end-to-end, and scripts/hooks/pre-push already runs those audits on
// every push. land.yml's fast-fail step still runs it first.
const LOCAL_SKIP = new Set(['scripts/lib/run-push-audits.test.mjs']);
// BRO-10124: scanners that took 10s+ alone (measured 2026-12-30). Not picked by the tree-scan rule
// (name/import matching can still pick them); the full gauntlet runs them.
const SLOW_SCANNERS = new Set([
  'scripts/lib/acceptance-check-core.test.mjs',
  'scripts/lib/alert-ledger-commit-check.test.mjs',
  'scripts/lib/land-local-check.test.mjs',
  'scripts/lib/land-train.test.mjs',
  'scripts/lib/merge-post-merge-test-gate.test.mjs',
  'scripts/lib/reap-temp-checkouts.test.mjs',
  'scripts/lib/sync-audit-checkout.test.mjs',
  'scripts/lib/try-file-lock-race.test.mjs',
  'scripts/setup-local-data.test.mjs',
  'scripts/tests/cloud-infra-review-hooks.test.mjs',
  'scripts/tests/mac-master-hooks.test.mjs',
  'tests/unit/affiliate-anchor.test.mjs',
  'tests/unit/audit-guard-a-bypass.test.mjs',
  'tests/unit/chromium-launch-cloud-ready.test.mjs',
  'tests/unit/gemini-review.test.mjs',
  'tests/unit/image-optimizer-exposure.test.mjs',
  'tests/unit/junk-page-split-vote.test.mjs',
  'tests/unit/model-table-single-source.test.mjs',
  'tests/unit/push-review-texts-owed-commits.test.mjs',
  'tests/unit/run-budget-coverage-dispatch-graph.test.mjs',
  'tests/unit/trace-excludes-data-dirs.test.mjs',
  'tests/unit/trace-excludes-public.test.mjs',
  'tests/unit/waltz-archive-status.test.mjs',
  'tests/unit/worktree-gc-salvage.test.mjs',
]);

/**
 * BRO-10124: which source trees ('scripts', 'src') a test walks as a whole. Such a test fails on a file it
 * never names (a new one included), so name and import matching cannot pick it. Needs both a recursive
 * walk (readdir with recursive:true, git ls-files, or a directory-testing loop that calls a walk function)
 * and the tree itself as a literal root (not a path deeper inside it).
 */
function treeScanRoots(text) {
  const walks = /readdir(?:Sync)?\([^;\n]*recursive:\s*true/.test(text)
    || /['"`]ls-files\b/.test(text) || /git ls-files/.test(text)
    || (/isDirectory\(\)/.test(text) && /\breaddir(?:Sync)?\(/.test(text))
    // A flat listing of a tree, held in a constant named for it (readdirSync(SCRIPTS)).
    // Any case: readdirSync(scriptsDir) too. Missing it let BRO-10447's land be refused 46 min in after a CLEAN local check.
    || /\breaddir(?:Sync)?\(\s*(?:scripts|src)(?:_?(?:dir|root|path))?\b/i.test(text);
  if (!walks) return [];
  return ['scripts', 'src'].filter((d) => {
    // A join/resolve that goes on past the tree ('scripts', 'lib', ...) names one place inside it.
    const rest = text.replace(new RegExp(`\\b(?:join|resolve)\\((?:[^()\\n]|\\([^()\\n]*\\))*?['"\`]${d}['"\`]\\s*,\\s*[^\\n]*`, 'g'), '');
    // The tree itself as a literal: 'scripts', 'src/', '../../src', or an ls-files glob such as 'scripts/*.js'.
    return new RegExp(`['"\`](?:\\.\\./)*${d}/?(?:\\*[^'"\`\\n]*)?['"\`]`).test(rest)
      || new RegExp(`ls-files[^\\n'"\`]*\\s${d}(?:[\\s/'"\`]|$)`).test(rest);
  });
}

const MAX_TARGETED = 40;
// Tests that name a changed file by its full repo path (tier 0-1) are the ones that assert on that file's
// text; they are never cut by MAX_TARGETED. 2026-11-16 (BRO-7628): the cap kept the 40 alphabetically-first
// matches and dropped tests/unit/watchlist-grid-remove-affordance.test.mjs (it reads MyShowsClient.tsx by
// path), which then refused the land 26 min later. Only a pathological count of them is limited.
const MAX_STRONG = 150;
// BRO-8562: how many import hops from a changed file a test may sit and still be picked.
const MAX_GRAPH_DIST = 3;
// Tests within two imports of a changed non-hub file; sized from the BRO-8548 replay (41 + 112 candidates).
const MAX_GRAPH_NEAR = 160;
// Re-push guard: files a refused land run named. A run naming more than this is a wide breakage; the rest run in land.yml.
const MAX_EXTRA = 60;

const GATE_NODE = 'unit-tests-node';
const GATE_LIB = 'scripts-lib-tests';
const GATE_TSX = 'unit-tests-tsx';
const FAST_GATES = [GATE_NODE, GATE_LIB, GATE_TSX];

/** The land gate a test file runs in, or null when no fast gate runs it. */
function gateFor(file, { nodeSet, tsxSet }) {
  if (/^scripts\/lib\/[^/]+\.test\.mjs$/.test(file)) return GATE_LIB;
  if (nodeSet.has(file)) return GATE_NODE;
  if (tsxSet.has(file)) return GATE_TSX;
  return null;
}

// Sources a generator mirrors into a committed copy, and the test that compares the two. The test reads
// its sources through the generator (path.join(root, '.claude', 'commands')), so name matching never
// links them: BRO-7729's land was refused 20 minutes in for a wrap-up.md edit without the sync.
const MIRRORED_SOURCES = [
  [/^\.claude\/(?:commands|skills)\//, 'tests/unit/codex-parity.test.mjs', 'mirrored to .agents/skills (run scripts/codex/sync-skills.js)'],
  // undriven-rebase-lint scans scripts/lib/land-*.{js,sh} (landScripts()) and .github/ through fs, not by name:
  // BRO-7731's land was refused 25 minutes in because land-local-check.js printed 'git cherry-pick' advice (BRO-7814).
  [/^scripts\/lib\/land-[^/]*\.(?:js|sh)$|^\.github\//, 'scripts/lib/undriven-rebase-lint.test.mjs', 'scanned by undriven-rebase-lint'],
];

/** Which tier a changed file pulls a test in at (lower is stronger), or null. */
function matchTier(changedFile, testFile, text) {
  if (changedFile === testFile) return { tier: 0, why: 'changed test' };
  const mirror = MIRRORED_SOURCES.find(([re, t]) => t === testFile && re.test(changedFile));
  if (mirror) return { tier: 1, why: mirror[2] };
  if (text.includes(changedFile)) return { tier: 1, why: `names ${changedFile}` };
  // Tests that read .github through fs never name the changed workflow: they build the path on one line
  // (path.join(root, '.github', 'workflows')) and readdir/walk it on another. The quoted-dir rule below sees
  // only the exact dir string (BRO-7814 cousins). loadWorkflows() (workflow-dependency-graph.js) does the
  // readdir for its caller; missing it cost BRO-9823 a refused land after a CLEAN local check. Tier 1, because tier 2-3 would cap such a test at MAX_TARGETED.
  if (changedFile.startsWith('.github/') && /['"`]\.github['"`/]/.test(text) && /\b(?:readdir(?:Sync)?|walk|glob(?:Sync)?|loadWorkflows)\(/.test(text)) return { tier: 1, why: 'reads .github/ through fs' };
  const bn = path.basename(changedFile);
  if (bn.length >= 6 && text.includes(bn)) return { tier: 2, why: `names ${bn}` };
  const stem = bn.replace(/\.[^.]+$/, '').replace(/\.test$/, '');
  if (stem.length >= 8 && !COMMON_STEMS.has(stem) && text.includes(stem)) return { tier: 3, why: `names ${stem}` };
  const dir = path.dirname(changedFile);
  if (!BROAD_DIRS.has(dir) && ["'", '"', '`'].some((q) => text.includes(q + dir + q) || text.includes(q + dir + '/'))) return { tier: 4, why: `scans ${dir}/` };
  return null;
}

/**
 * -> { files: [{ file, gate, why }], skipped: { slow, overCap } }
 * changed: repo paths the branch changes; universe: { nodeSet, tsxSet, libFiles }; readText(file) -> source.
 */
// A diff wider than this makes targeted matching cost minutes (2,957 files took 139 s) for a set the
// cap would cut anyway: such a branch runs the invariants plus its own changed tests (BRO-7150).
const MAX_CHANGED_FOR_TARGETING = 300;

function selectFastTests({ changed, universe, readText, invariants = INVARIANT_TESTS, maxTargeted = MAX_TARGETED, maxStrong = MAX_STRONG, slow = SLOW_TESTS, skip = new Set(), maxChanged = MAX_CHANGED_FOR_TARGETING, colocated = [], scanTrees = false, graph = null, maxGraphDist = MAX_GRAPH_DIST, maxGraphNear = MAX_GRAPH_NEAR, extra = [], allDirect = false }) {
  const wide = changed.length > maxChanged;
  const all = [...new Set([...universe.nodeSet, ...universe.tsxSet, ...universe.libFiles])].sort();
  const picked = new Map();
  for (const f of invariants) {
    if (skip.has(f) && !changed.includes(f)) continue;
    const gate = gateFor(f, universe);
    if (gate && all.includes(f)) picked.set(f, { file: f, gate, why: 'invariant', tier: -1 });
  }
  // The pin test reads this list indirectly, so name and import matching cannot find its sources.
  // Run it even for wide diffs and beyond the targeted-test caps.
  const pinTest = 'tests/unit/rescore-flagging.test.mjs';
  if (changed.some((f) => TEXT_SELECTOR_SOURCES.some((source) => f === `scripts/lib/${source}`))) {
    const gate = gateFor(pinTest, universe);
    if (gate && all.includes(pinTest)) picked.set(pinTest, { file: pinTest, gate, why: 'pins text selector sources', tier: -1 });
  }
  // BRO-7637: land.js's colocated-tests check runs every changed test and the x.test.mjs beside a changed
  // x.js, collected by CI or not (verify-* probes, data tests). Those outside every CI gate are never
  // name-matched below, and refused 2 of the 9 colocated-tests lands in 2026-10-18..11-17. Run them
  // under the runner of the gate they would have (tsx for .test.ts), uncapped like a changed test;
  // a known-slow one only when the branch changed the test itself (the budget is about a minute).
  for (const c of colocated) {
    if (picked.has(c.file) || ((slow.has(c.file) || skip.has(c.file)) && !changed.includes(c.file))) continue;
    // c.tsx wins: land.js runs a tsx-manifest test under tsx even when it sits in scripts/lib/.
    const gate = c.tsx ? GATE_TSX : (gateFor(c.file, universe) || GATE_NODE);
    picked.set(c.file, { file: c.file, gate, why: 'colocated test (land.js colocated-tests)', tier: -1 });
  }
  // BRO-8562 (re-push guard): files a prior refused land run named as NEW failures run again, uncapped.
  for (const f of extra.slice(0, MAX_EXTRA)) {
    if (picked.has(f)) continue;
    const gate = gateFor(f, universe) || (/\.test\.ts$/.test(f) ? GATE_TSX : GATE_NODE);
    picked.set(f, { file: f, gate, why: 'failed in the last refused land run', tier: -1 });
  }
  // BRO-10124: a test that walks a whole source tree runs when anything under that tree changes. By rule,
  // uncapped. Off for the pre-push run (80s phase budget): land-local-check and land.yml use the ci profile.
  if (scanTrees && changed.some((c) => /^(?:scripts|src)\//.test(c))) {
    for (const f of all) {
      if (picked.has(f) || SLOW_SCANNERS.has(f) || slow.has(f) || skip.has(f)) continue;
      const gate = gateFor(f, universe);
      if (!gate) continue;
      let text;
      try { text = readText(f); } catch { continue; }
      const root = treeScanRoots(text).find((d) => changed.some((c) => c.startsWith(`${d}/`)));
      if (root) picked.set(f, { file: f, gate, why: `walks ${root}/`, tier: -1 });
    }
  }
  // BRO-8562: tests that reach a changed file through imports, nearest first.
  const reached = graph && !wide ? require('./land-import-graph.js').reachedFrom(graph, changed, maxGraphDist) : new Map();
  const targeted = [];
  // BRO-10395: the mutex-timeout fallback replaces the full suite, so every test that imports a changed
  // file runs there, past the slow list and both caps.
  if (allDirect && graph && !wide) {
    // Depth 1 on its own: the deeper walk lets a longer non-hub path overwrite a direct hub import.
    const direct = require('./land-import-graph.js').reachedFrom(graph, changed, 1);
    for (const f of all) {
      const r = direct.get(f);
      if (!r || r.dist !== 1 || picked.has(f) || skip.has(f) || !gateFor(f, universe)) continue;
      picked.set(f, { file: f, gate: gateFor(f, universe), why: `imports ${r.via}`, tier: -1 });
    }
  }
  for (const f of all) {
    if (picked.has(f)) continue;
    if (wide) { if (changed.includes(f)) targeted.push({ file: f, gate: gateFor(f, universe), tier: 0, why: 'changed test' }); continue; }
    let text;
    try { text = readText(f); } catch { continue; }
    let best = null;
    for (const c of changed) {
      const m = matchTier(c, f, text);
      if (m && (!best || m.tier < best.tier)) best = m;
      if (best && best.tier === 0) break;
    }
    const r = reached.get(f);
    if (r) {
      // distance 1 is as strong as naming the path; 2 and beyond rank by distance and share the cap.
      // A hub's direct importers (a widely imported file) rank last: the cap then keeps the name matches first.
      const hit = { near: !r.hub && r.dist <= 2, tier: r.hub ? 4 : Math.min(r.dist, 4), why: r.hub ? `imports hub ${r.via}` : r.dist === 1 ? `imports ${r.via}` : `reaches ${r.via} in ${r.dist} imports (via ${r.from})`, graph: true, size: text.length };
      if (!best || hit.tier < best.tier || (hit.tier === best.tier && hit.near && !best.near)) best = hit;
    }
    if (best) targeted.push({ file: f, gate: gateFor(f, universe), ...best });
  }
  // Graph hits of one distance run smallest file first: a short test file is the cheaper proof (BRO-8562, measured).
  targeted.sort((a, b) => a.tier - b.tier || (a.graph ? 1 : 0) - (b.graph ? 1 : 0) || (a.graph ? a.size - b.size : 0) || a.file.localeCompare(b.file));
  let slowSkipped = 0;
  let overCap = 0;
  let graphCut = 0;
  for (const t of targeted) {
    if (!t.gate) continue;
    if ((slow.has(t.file) || skip.has(t.file)) && t.tier > 0) { slowSkipped++; continue; }
    const strong = t.tier <= 1;
    const have = [...picked.values()].filter((p) => p.tier >= 0);
    // BRO-8562: a test within two imports of a changed (non-hub) file has its own budget, so a branch that
    // touches a few shared modules is not cut to MAX_TARGETED alphabetically (the 7 tests that refused BRO-8548
    // all sat at distance 2 among 112 such candidates).
    if (t.near) {
      if (have.filter((p) => p.near).length >= maxGraphNear) { overCap++; graphCut++; continue; }
      picked.set(t.file, t);
      continue;
    }
    if (strong ? have.filter((p) => !p.near).length >= maxStrong : have.filter((p) => p.tier > 1 && !p.near).length >= maxTargeted) { overCap++; if (t.graph) graphCut++; continue; }
    picked.set(t.file, t);
  }
  const e2e = universe.e2eSet ? selectFastTests({ changed, universe: { nodeSet: universe.e2eSet, tsxSet: new Set(), libFiles: [] }, readText, invariants: [], maxTargeted, maxStrong, slow, skip, maxChanged, graph, maxGraphDist, maxGraphNear, allDirect }).files.map((f) => ({ ...f, gate: 'unit-tests-e2e' })) : [];
  return { files: [...picked.values()].map(({ file, gate, why }) => ({ file, gate, why })).concat(e2e), skipped: { slow: slowSkipped, overCap, graphCut, wideDiff: wide ? changed.length : 0 } };
}

/** The tree's own test universe (the collector it ships, its tsx manifest, scripts/lib/*.test.mjs). */
function universeFor(root, { includeE2e = false } = {}) {
  let nodeList = [];
  try {
    const C = require(path.join(root, 'scripts/lib/unit-test-collection.js'));
    nodeList = C.collectNodeUnitTests(root);
  } catch { /* an older tree: no node batch to scope */ }
  const tsxPath = path.join(root, 'tests/unit-test-manifest-tsx.txt');
  const tsx = fs.existsSync(tsxPath)
    ? fs.readFileSync(tsxPath, 'utf8').split('\n').map((l) => l.trim().replace(/^\.\//, '')).filter((l) => l && !l.startsWith('#'))
    : [];
  const libDir = path.join(root, 'scripts/lib');
  const libFiles = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((f) => f.endsWith('.test.mjs')).map((f) => `scripts/lib/${f}`) : [];
  const e2ePath = path.join(root, 'tests/e2e-unit-test-manifest.txt');
  const e2eSet = includeE2e ? new Set(fs.readFileSync(e2ePath, 'utf8').split('\n').map((l) => l.trim().replace(/^\.\//, '')).filter((l) => l && !l.startsWith('#'))) : undefined;
  return { nodeSet: new Set(nodeList), tsxSet: new Set(tsx), libFiles, e2eSet };
}

function git(cwd, args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status === null ? 1 : r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

/** package.json / package-lock.json changed on <base>...<tip> -> [paths] ([] when unchanged or git fails). */
function depsChangedFiles(cwd, base, tip, run = git) {
  const r = run(cwd, ['diff', '--name-only', `${base}...${tip}`, '--', 'package.json', 'package-lock.json']);
  return r.code === 0 && r.stdout ? r.stdout.split('\n').filter(Boolean) : [];
}

function changedFiles(cwd, base, tip) {
  const r = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${tip}`]);
  return r.code === 0 ? r.stdout.split('\n').filter(Boolean) : null;
}

/** Select for <root> at base...tip. -> selection (see selectFastTests) or null when the diff fails. */
function selectForTree(root, base, tip, { profile = 'ci', extra = [], includeE2e = false, allDirect = false, useGraph = process.env.LAND_IMPORT_GRAPH_DISABLE !== '1' } = {}) {
  const changed = changedFiles(root, base, tip);
  if (!changed) return null;
  const universe = universeFor(root, { includeE2e });
  const skip = profile === 'local' ? LOCAL_SKIP : new Set();
  // Local (pre-push) only: in land.yml the Land job's own colocated-tests check already runs these,
  // and a scoped CI gate must not grow files its full gauntlet never runs.
  const colocated = profile === 'local' ? colocatedTests(root, changed) : [];
  const graph = useGraph && changed.length <= MAX_CHANGED_FOR_TARGETING ? importGraphFor(root, changed) : null;
  // BRO-9244: a live-world verify-* probe named by a refused run is never re-picked (no runner collects it).
  let liveProbe = () => false;
  try { liveProbe = require(path.join(root, 'scripts/lib/unit-test-collection.js')).isLiveWorldProbe || liveProbe; } catch { /* older tree */ }
  return { changed, graphMs: graph ? graph.ms : null, ...selectFastTests({ changed, universe, skip, colocated, scanTrees: profile === 'ci', graph, allDirect, extra: extra.filter((f) => { if (liveProbe(f)) return false; try { return fs.statSync(path.join(root, f)).isFile(); } catch { return false; } }), readText: (f) => fs.readFileSync(path.join(root, f), 'utf8') }) };
}

/** BRO-8562: the reverse import graph of this tree's code (tracked files under scripts/ tests/ src/ .claude/), built once per root. */
const graphCache = new Map();
function importGraphFor(root, changed) {
  const key = `${root}\0${changed.join('\n')}`;
  if (graphCache.has(key)) return graphCache.get(key);
  let graph = null;
  try {
    const ls = spawnSync('git', ['-C', root, 'ls-files', '-z', '--', 'scripts', 'tests', 'src', '.claude'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (ls.status === 0) {
      const files = ls.stdout.split('\0').filter((f) => /\.(?:js|mjs|cjs|ts|tsx|jsx)$/.test(f));
      graph = require('./land-import-graph.js').buildImportGraph({ files, extraExisting: changed, readText: (f) => fs.readFileSync(path.join(root, f), 'utf8') });
    }
  } catch { /* no graph: the name-matching tiers still run */ }
  graphCache.set(key, graph);
  return graph;
}

/**
 * The tests land.js's colocated-tests / colocated-tests-tsx checks run for this diff, from the
 * tree's own autonomous-checks.js decideChecks (the function land.js calls). -> [{ file, tsx }]
 * An older tree without it, or any error, gives [] (the selection is then what it was).
 */
function colocatedTests(root, changed) {
  try {
    const AC = require(path.join(root, 'scripts/lib/autonomous-checks.js'));
    // BRO-9244: same live-probe skip land-branch.js injects (top-level verify-* probes, not OPT_IN).
    let skipTestFile;
    try { skipTestFile = require(path.join(root, 'scripts/lib/unit-test-collection.js')).isLiveWorldProbe; } catch { /* older tree */ }
    const checks = AC.decideChecks(changed, (f) => fs.existsSync(path.join(root, f)), { tier: 1, tsxManifest: AC.readTsxRunTests(root), skipTestFile });
    const out = [];
    for (const c of checks) {
      if (c.name !== 'colocated-tests' && c.name !== 'colocated-tests-tsx') continue;
      for (const a of c.argv) if (/\.test\.(mjs|ts)$/.test(a)) out.push({ file: a, tsx: c.name === 'colocated-tests-tsx' });
    }
    return out;
  } catch {
    return [];
  }
}

/** Write <dir>/<gate>.files (land-gauntlet.sh GAUNTLET_SCOPE_DIR) -> the gates with any file. */
function writeScopeDir(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  const gates = [];
  for (const g of FAST_GATES) {
    const list = files.filter((f) => f.gate === g).map((f) => f.file);
    if (!list.length) continue;
    fs.writeFileSync(path.join(dir, `${g}.files`), list.join('\n') + '\n');
    gates.push(g);
  }
  return gates;
}

/** Run one gate's files with land-gauntlet.sh's runner for that gate -> Promise<{ exit, text, ms }> (exit 124 = timed out). */
// BRO-7150 review: the pre-push hook kills this CLI on its own timeout (SIGTERM). Without a handler the
// detached test groups and the throwaway worktree outlive it, so each is registered here and torn down.
const liveGroups = new Set();
const liveCleanups = new Set();
function onTerm(sig) {
  for (const pid of liveGroups) { try { process.kill(-pid, 'SIGKILL'); } catch { /* gone */ } }
  for (const fn of liveCleanups) { try { fn(); } catch { /* best effort */ } }
  process.exit(sig === 'SIGINT' ? 130 : 143);
}
let termHooked = false;
function hookTerm() {
  if (termHooked) return;
  termHooked = true;
  process.once('SIGTERM', () => onTerm('SIGTERM'));
  process.once('SIGINT', () => onTerm('SIGINT'));
}

function runGateFiles(root, gate, files, { timeoutMs = 240000, env = process.env } = {}) {
  const common = ['--test', '--test-reporter=tap', '--test-timeout', '300000', ...files];
  const [cmd, args] = gate === GATE_TSX ? ['npx', ['tsx', ...common]] : ['node', common];
  const t0 = Date.now();
  // BRO-8179: throwaway TMPDIR per run (removed on close) so legacy tests'
  // mkdtemp litter does not pile up in /private/tmp. Off: BRO_KEEP_TEST_TMPDIR=1.
  const tmpScope = env.BRO_KEEP_TEST_TMPDIR === '1' ? { env: {}, cleanup: () => {} } : require('./tmpdir-for-tests.js').scopedTestTmpdir('bro-testrun-');
  liveCleanups.add(tmpScope.cleanup); // SIGTERM path (onTerm) removes it too
  const doneTmp = () => { liveCleanups.delete(tmpScope.cleanup); tmpScope.cleanup(); };
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, env: { ...env, ...tmpScope.env, BSC_STAGE_LATENCY_MUTE: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    if (child.pid) liveGroups.add(child.pid);
    const chunks = [];
    child.stdout.on('data', (d) => chunks.push(d));
    child.stderr.on('data', (d) => chunks.push(d));
    let timedOut = false;
    // Kill the whole group: node --test's per-file children would otherwise keep the pipes (and 'close') open.
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } }
    }, timeoutMs);
    child.on('close', (code) => {
      doneTmp();
      liveGroups.delete(child.pid);
      clearTimeout(timer);
      resolve({ exit: timedOut || code === null ? 124 : code, text: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - t0 });
    });
    child.on('error', (e) => { clearTimeout(timer); doneTmp(); resolve({ exit: 127, text: String(e.message), ms: Date.now() - t0 }); });
  });
}

/** gate -> Map(key -> {file,name}) of failures, via land-gate-delta.js's own parser. */
function failuresOf(gate, text, root) {
  const { parseGateFailures } = require('./land-gate-delta.js');
  return parseGateFailures(gate, text, root);
}

/**
 * Run the selection on <root> (the tip, as checked out) and, for red files, on <base> in a
 * throwaway worktree. -> { status: 'clean'|'fail'|'skip', newFailures: [{gate,file,name}], ran, ms, reason? }
 */
/**
 * Async twin of land-local-check.js withBaseWorktree: run await fn(dir) on <sha> in a throwaway
 * detached worktree (ignored paths such as node_modules and core data symlinked in), then remove it.
 */
async function withWorktree(root, sha, fn) {
  const { linkIgnored } = require('./land-local-check.js');
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'land-fast-')), 'wt');
  git(root, ['worktree', 'prune']);
  const add = git(root, ['worktree', 'add', '--detach', '-f', dir, sha]);
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr}`);
  const links = [];
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    // Unlink exactly what was linked first: remove --force must not follow the links into real data.
    for (const p of links) {
      try { if (fs.lstatSync(p).isSymbolicLink()) fs.unlinkSync(p); } catch { /* absent */ }
    }
    git(root, ['worktree', 'remove', '--force', dir]);
    fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    git(root, ['worktree', 'prune']);
  };
  liveCleanups.add(cleanup);
  try {
    linkIgnored(root, dir, links);
    return await fn(dir);
  } finally {
    liveCleanups.delete(cleanup);
    cleanup();
  }
}

async function runFast({ root, base, selection, withBase = null, timeoutMs = 240000, runGate = runGateFiles }) {
  const t0 = Date.now();
  const byGate = new Map();
  for (const f of selection.files) {
    if (!byGate.has(f.gate)) byGate.set(f.gate, []);
    byGate.get(f.gate).push(f.file);
  }
  const done = (status, extra) => ({ status, newFailures: [], ran: selection.files.length, ms: Date.now() - t0, ...extra });
  let tipMs = null;
  // The gates run side by side; each node --test already runs its files in parallel.
  const results = await Promise.all([...byGate].map(async ([gate, files]) => ({ gate, ...(await runGate(root, gate, files, { timeoutMs })) })));
  tipMs = Date.now() - t0;
  const red = [];
  const notDone = []; // BRO-10395: a gate that did not finish keeps the failures it printed, and the others'
  for (const r of results) {
    const fails = failuresOf(r.gate, r.text, root);
    if (r.exit === 124) notDone.push(`${r.gate} timed out`);
    else if (r.exit !== 0 && fails.size === 0) notDone.push(`${r.gate} exited ${r.exit} with no parsable failure`);
    for (const f of fails.values()) red.push({ gate: r.gate, file: f.file, name: f.name });
  }
  const unfinished = notDone.join('; ') || null;
  if (!red.length) return unfinished ? done('skip', { reason: unfinished }) : done('clean', { tipMs });
  // A failure already red on base is not this branch's (land.yml judges new failures only).
  const baseRun = withBase || ((sha, fn) => withWorktree(ROOT, sha, fn));
  const onBase = new Set();
  try {
    await baseRun(base, async (wt) => {
      const gates = new Map();
      for (const r of red) {
        if (!fs.existsSync(path.join(wt, r.file))) continue; // a file new on the branch: its failures are new
        if (!gates.has(r.gate)) gates.set(r.gate, new Set());
        gates.get(r.gate).add(r.file);
      }
      await Promise.all([...gates].map(async ([gate, files]) => {
        const r = await runGate(wt, gate, [...files], { timeoutMs });
        // A base run that timed out proves nothing; counting its files as new would refuse a clean branch.
        if (r.exit === 124) throw new Error(`${gate} timed out on base`);
        const fails = failuresOf(gate, r.text, wt);
        // A base crash with nothing parsed proves nothing either: skip rather than refuse (BRO-7150 review).
        if (r.exit !== 0 && fails.size === 0) throw new Error(`${gate} exited ${r.exit} on base with no parsable failure`);
        for (const f of fails.values()) onBase.add(`${gate}|${f.file}::${f.name}`);
      }));
    });
  } catch (e) {
    return done('skip', { reason: `base re-run failed: ${e.message}` });
  }
  const newFailures = red.filter((r) => !onBase.has(`${r.gate}|${r.file}::${r.name}`));
  if (!newFailures.length && unfinished) return done('skip', { reason: unfinished });
  return done(newFailures.length ? 'fail' : 'clean', { newFailures, tipMs, reason: newFailures.length ? unfinished || undefined : 'failures also red on base' });
}

function parseArgs(argv) {
  const o = { cmd: argv[0], base: null, tip: 'HEAD', scopeDir: null, json: false, profile: argv[0] === 'run' ? 'local' : 'ci', timeoutMs: 240000, worktree: false, extra: [], allDirect: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') o.base = argv[++i];
    else if (a === '--tip') o.tip = argv[++i];
    else if (a === '--scope-dir') o.scopeDir = argv[++i];
    else if (a === '--json') o.json = true;
    else if (a === '--extra-tests') o.extra = String(argv[++i] || '').split(',').map((x) => path.posix.normalize(x.trim())).filter((x) => x && /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(x) && !x.startsWith('..') && !path.isAbsolute(x)); // re-push guard: files a refused land run named
    else if (a === '--all-direct') o.allDirect = true;
    else if (a === '--worktree') o.worktree = true; // always judge in a throwaway worktree (the pre-push hook)
    else if (a === '--timeout-ms') { o.timeoutMs = Number(argv[++i]); if (!(o.timeoutMs > 0)) return { error: '--timeout-ms must be positive' }; }
    else if (a === '--profile') { o.profile = argv[++i]; if (!['ci', 'local'].includes(o.profile)) return { error: '--profile must be ci or local' }; }
    else return { error: `unknown argument: ${a}` };
  }
  if (!['select', 'run'].includes(o.cmd)) return { error: 'first argument must be select or run' };
  if (!o.base) return { error: '--base is required' };
  return o;
}

/**
 * BRO-7150: land.yml's rebase (base's scripts/lib/land-rebase.sh, refresh_generated_docs) regenerates a stale
 * .github/workflows/DEPENDENCIES.md before the tests run, so a throwaway worktree judged here does the same;
 * otherwise its freshness test would refuse a push the land accepts. Working tree only, never committed.
 */
function mirrorLandRegeneration(root, base) {
  const helper = git(root, ['show', `${base}:scripts/lib/land-rebase.sh`]);
  if (helper.code !== 0 || !helper.stdout.includes('refresh_generated_docs')) return false;
  const gen = path.join(root, 'scripts', 'generate-workflow-dependencies.js');
  if (!fs.existsSync(gen)) return false;
  if (spawnSync(process.execPath, [gen, '--check'], { cwd: root, stdio: 'ignore', timeout: 60000 }).status === 0) return false;
  return spawnSync(process.execPath, [gen], { cwd: root, stdio: 'ignore', timeout: 60000 }).status === 0;
}

async function main(argv = process.argv.slice(2)) {
  const o = parseArgs(argv);
  if (o.error) { console.error(`land-fast-tests: ${o.error}`); return 2; }
  if (o.cmd === 'select') {
    const sel = selectForTree(ROOT, o.base, o.tip, { profile: o.profile, extra: o.extra, allDirect: o.allDirect });
    if (!sel) { console.error(`land-fast-tests: git diff ${o.base}...${o.tip} failed`); return 3; }
    const gates = o.scopeDir ? writeScopeDir(o.scopeDir, sel.files) : [...new Set(sel.files.map((f) => f.gate))];
    if (o.json) console.log(JSON.stringify({ gates, ...sel }, null, 2));
    else {
      console.log(gates.join(','));
      console.error(`land-fast-tests: ${sel.files.length} test file(s) for ${sel.changed.length} changed file(s) (skipped: ${sel.skipped.slow} slow, ${sel.skipped.overCap} over the cap, ${sel.skipped.graphCut} of those import-graph hits)`);
    }
    return 0;
  }
  const head = git(ROOT, ['rev-parse', 'HEAD']).stdout;
  const tip = git(ROOT, ['rev-parse', '--verify', '-q', `${o.tip}^{commit}`]).stdout;
  if (!tip) { console.error(`land-fast-tests: unknown --tip ${o.tip}`); return 3; }
  const clean = !git(ROOT, ['status', '--porcelain', '--untracked-files=no']).stdout;
  // BRO-7150 review: a branch that changes dependencies would run here on this checkout's (or the
  // shared main's) install, not its own; land.yml reinstalls (--deps-changed). Judge nothing.
  const deps = depsChangedFiles(ROOT, o.base, tip);
  if (deps.length) {
    const res = { status: 'skip', reason: `the branch changes ${deps.join(', ')}; land.yml reinstalls and judges it`, newFailures: [], ran: 0, ms: 0 };
    if (o.json) console.log(JSON.stringify(res, null, 2));
    else console.log(`land-fast-tests: skip (${res.reason})`);
    return 3;
  }
  const judge = async (root) => {
    if (root !== ROOT) mirrorLandRegeneration(root, o.base);
    const sel = selectForTree(root, o.base, tip, { profile: o.profile, extra: o.extra, allDirect: o.allDirect });
    if (!sel) return { status: 'skip', reason: `git diff ${o.base}...${tip} failed`, newFailures: [], ran: 0, ms: 0 };
    return runFast({ root, base: o.base, selection: sel, timeoutMs: o.timeoutMs });
  };
  let res;
  try {
    // This checkout when it is the tip as committed; else (a replay, uncommitted edits) a throwaway worktree.
    res = head === tip && clean && !o.worktree ? await judge(ROOT) : await withWorktree(ROOT, tip, judge);
  } catch (e) {
    res = { status: 'skip', reason: e.message, newFailures: [], ran: 0, ms: 0 };
  }
  if (o.json) console.log(JSON.stringify(res, null, 2));
  else {
    const phases = res.tipMs != null && res.tipMs !== res.ms ? ` (tip ${Math.round(res.tipMs / 1000)}s, base re-check ${Math.round((res.ms - res.tipMs) / 1000)}s)` : '';
    console.log(`land-fast-tests: ${res.status} — ${res.ran} file(s) in ${Math.round(res.ms / 1000)}s${phases}${res.reason ? ` (${res.reason})` : ''}`);
    for (const f of res.newFailures) console.log(`  NEW ${f.gate}: ${f.file}::${f.name}`);
  }
  return res.status === 'fail' ? 1 : res.status === 'skip' ? 3 : 0;
}

module.exports = { treeScanRoots, SLOW_SCANNERS, importGraphFor, depsChangedFiles, MIRRORED_SOURCES, MAX_CHANGED_FOR_TARGETING, LOCAL_SKIP, withWorktree, mirrorLandRegeneration, INVARIANT_TESTS, BROAD_DIRS, SLOW_TESTS, MAX_TARGETED, MAX_STRONG, FAST_GATES, gateFor, matchTier, selectFastTests, universeFor, selectForTree, colocatedTests, writeScopeDir, runFast, runGateFiles, changedFiles, parseArgs };

if (require.main === module) { hookTerm(); main().then((code) => { process.exitCode = code; }); }
