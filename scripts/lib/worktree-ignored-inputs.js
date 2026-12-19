#!/usr/bin/env node
'use strict';
/**
 * worktree-ignored-inputs.js (BRO-8178): may a worktree's gitignored files be
 * thrown away when gc-merged-worktrees.sh removes it?
 *
 * `git worktree remove` deletes ignored files without asking, and `git status`
 * never shows them, so the GC checks them separately (worktree_inputs_safe).
 * The first cut of that check (aeb3e3da615) allowed only node_modules/.next and
 * iOS build dirs. Every bootstrapped worktree also carries setup-local-data.sh
 * output (.env symlinks, data/*.json symlinks and copies, .cache/), so on
 * 2026-11-23 it kept 56 of 56 merged worktrees ("local inputs or probe
 * unavailable") and the disk filled again.
 *
 * The rule: an ignored entry is disposable when deleting it cannot lose
 * anything that does not exist somewhere else:
 *   - a symlink (removal deletes the link, never its target),
 *   - an empty directory,
 *   - a regenerable build/cache/audit-churn path (DISPOSABLE_PATTERNS),
 *   - a setup-local-data.sh plain copy (SETUP_COPIED_DATA_FILES) that is either
 *     byte-identical to the main checkout or untouched since setup wrote it
 *     (mtime no later than setup's own last symlink, .env / data/shows.json,
 *     plus SETUP_SLACK_MS; setup writes the copies before those symlinks),
 *     reported back by name so the GC log records what was discarded. A copy a
 *     session edited later (e.g. append-season-payback-history.ts) keeps it,
 *   - a regular file byte-identical to the same path in the main checkout,
 *   - a directory whose whole tree is only directories and symlinks, and a
 *     top-level data/*.json whose exact bytes are committed on origin/main of
 *     the core-data clone (BRO-9627; both probed only for entries nothing
 *     cheaper cleared, see resolveExpensiveFacts).
 * Anything else (data/finances/, a non-empty data/review-texts/ copy that may
 * hold unpushed review edits, a differing .env, a nested repo) keeps the
 * worktree.
 *
 * Built from a census of every ignored entry in all 92 worktrees on the Mac
 * (2026-11-23), not from setup-local-data.sh alone.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

// setup-local-data.sh COPY_FILES + GENERATED_FILES, plus the generated
// site-image-versions.json. The parity test keeps this in step with the script.
const SETUP_COPIED_DATA_FILES = new Set([
  'audience-buzz.json', 'audience-reviews-lbo.json', 'awards.json', 'critic-consensus.json',
  'critic-registry.json', 'grosses.json', 'grosses-history.json', 'mezzanine-productions-raw.json',
  'opening-night-sent.json', 'season-payback-history.json',
  'cast-manifest.json', 'actor-slugs.json',
  'site-image-versions.json',
]);

// Regenerable output: build caches, test output, script-written audit churn.
// Matched against the path git prints (directories end in '/').
const DISPOSABLE_PATTERNS = [
  /^node_modules\/?$/,
  /^\.next\/$/,
  /^ios\/$/, // Expo CNG output in the app repo (only reached when git says it is ignored)
  /^ios\/(build|Pods)\/$/,
  /^\.expo\/$/,
  /^dist\/$/,
  /^(test-results|playwright-report)\/$/,
  /^\.claude\/visual-qa\/$/,
  /(^|\/)\.cache\/$/,
  /(^|\/)__pycache__\/$/,
  /^(tsconfig\.tsbuildinfo|next-env\.d\.ts|expo-env\.d\.ts)$/,
  /^data\/site-image-versions\.json$/, // rewritten by next.config.js on every build/dev start
  /^data\/audit\/[^/].*[^/]$/, // ignored audit ledgers/logs (same class is_safe_dirty allows)
  // BRO-9156: Linear API usage diagnostics. linear-usage-ledger.js now writes
  // only to the MAIN checkout; worktree copies are pre-anchoring leftovers.
  // As "local inputs" they kept every idle job worktree on 2026-12-10 (48
  // worktrees, 56GiB) and the Mac sat 0.1GiB short of an iOS build.
  /^\.linear-usage-ledger\.jsonl$/,
  // BRO-9627: local cache of the shared opening-night lease state; only
  // `opening-night-lease.js sync` writes it, the record lives on GitHub.
  /^data\/opening-night\/leases\.json$/,
];

// BRO-8526: pure derived output that scripts/prebuild.sh rewrites whole on
// every build (inputs: tracked data, setup links, or disposable audit ledgers), so a job that ran a build always leaves these newer than setup and
// differing from main. Never hand-edited; as "local inputs" they kept 3 landed
// job worktrees (~12GB) on 2026-11-29 ("keeps: data/actor-slugs.json", then
// "keeps: data/coverage-floor-snapshot.json"). Path -> the generator prebuild.sh
// runs; the parity test fails if a generator stops being run by prebuild or
// stops naming its output. Scraped or hand-built ignored files
// (data/audience-buzz.json, data/review-texts/, supabase/.temp/ ...) are NOT
// here: they can hold unpushed data.
const PREBUILD_OUTPUTS = {
  'data/actor-slugs.json': 'scripts/build-actor-slugs-manifest.js',
  'data/cast-manifest.json': 'scripts/build-cast-manifest.js',
  'data/coverage-floor-snapshot.json': 'scripts/build-coverage-floor-snapshot.js',
  'data/show-refresh-manifest.json': 'scripts/run-show-refresh-manifest.js',
  'public/data/show-lookup.json': 'scripts/generate-show-lookup.js',
  'public/data/diary-lookup.json': 'scripts/generate-diary-data.js',
  'public/data/related-shows-mobile.json': 'scripts/generate-related-shows-mobile.js',
  'public/data/box-office-mobile.json': 'scripts/generate-mobile-collections.js',
  'public/data/audience-buzz-mobile.json': 'scripts/generate-mobile-collections.js',
  // Whole directories (git lists an ignored dir once, with its trailing slash).
  'public/data/browse/': 'scripts/generate-mobile-collections.js',
  'public/data/gold/': 'scripts/generate-mobile-collections.js',
  'public/data/theaters/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 1
  'public/data/tours/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 1
  'public/data/biz/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/people-index/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/awards/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/critics-index/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/cast-changes/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/stats-shows.json': 'scripts/generate-stats-shows.js',
  // Overwritten whole from the TRACKED data/show-schedules*.json; nothing else writes them.
  'public/data/show-schedules.json': 'scripts/generate-show-schedules-mobile.js',
  'public/data/show-schedule-history.json': 'scripts/generate-show-schedules-mobile.js',
  'public/data/diary-search.json': 'scripts/generate-diary-data.js',
  'public/data/lottery-rush.json': 'scripts/generate-mobile-data.js', // from tracked data/lottery-rush.json
  'public/data/prod-data-parity.json': 'scripts/lib/prod-data-parity.js', // pin_parity_snapshot
  // A directory (git prints it with the slash): the app's person files, all
  // rebuilt from data-core + the cast manifest (BRO-9111).
  'public/data/people/': 'scripts/generate-people-mobile.js',
  'public/data/critics/': 'scripts/generate-critics-mobile.js',
  'public/data/outlets/': 'scripts/generate-critics-mobile.js',
  'public/data/header-search-people.json': 'scripts/generate-critics-mobile.js', // BRO-9577
  // Its per-show skip cache: a missing one only costs one full regeneration.
  'data/cache/mobile-show-details/last-hash.json': 'scripts/generate-mobile-show-details.js',
};

/**
 * Pure verdict for one entry.
 * @param {string} entry path as printed by `git ls-files --others --ignored --directory`
 * @param {{isSymlink?:boolean, isEmptyDir?:boolean, identicalToMain?:boolean, untouchedSinceSetup?:boolean, holdsNoFiles?:boolean, committedUpstream?:boolean}} facts
 * @returns {'symlink'|'empty-dir'|'disposable'|'prebuild-output'|'setup-copy'|'identical-to-main'|'holds-no-files'|'committed-upstream'|null} null = must keep
 */
function classifyIgnoredEntry(entry, facts = {}) {
  const e = String(entry || '');
  if (!e) return 'disposable';
  if (facts.isSymlink) return 'symlink';
  if (facts.isEmptyDir) return 'empty-dir';
  if (DISPOSABLE_PATTERNS.some((re) => re.test(e))) return 'disposable';
  if (Object.prototype.hasOwnProperty.call(PREBUILD_OUTPUTS, e)) return 'prebuild-output';
  const m = /^data\/([^/]+)$/.exec(e);
  if (m && SETUP_COPIED_DATA_FILES.has(m[1]) && (facts.identicalToMain || facts.untouchedSinceSetup)) return 'setup-copy';
  if (facts.identicalToMain) return 'identical-to-main';
  if (facts.holdsNoFiles) return 'holds-no-files';
  if (facts.committedUpstream && CORE_DATA_FILE_RE.test(e)) return 'committed-upstream';
  return null;
}

// Top-level core data only: never data/finances/, data/review-texts/ etc.
const CORE_DATA_FILE_RE = /^data\/[^/]+\.json$/;

/** Pure: fold a list of {entry, facts} into one decision. */
function decideIgnoredInputs(items) {
  const discardedCopies = [];
  const committedCopies = [];
  for (const { entry, facts } of items) {
    const kind = classifyIgnoredEntry(entry, facts);
    if (kind === null) return { safe: false, blocker: entry, discardedCopies, committedCopies };
    if (kind === 'committed-upstream') committedCopies.push(entry);
    if (kind === 'setup-copy' || kind === 'prebuild-output') discardedCopies.push(entry);
  }
  return { safe: true, blocker: null, discardedCopies, committedCopies };
}

// Symlinks setup-local-data.sh creates (and nothing edits). Their lstat mtime
// is when setup finished; the plain copies are written before them.
const SETUP_SYMLINK_MARKERS = ['.env', '.env.local', 'data/shows.json', 'data/reviews.json'];
const SETUP_SLACK_MS = 5000;
// A setup copy is written in the same setup run as the markers, so it must be
// at most this much OLDER than the newest marker too. Without the lower bound,
// a setup re-run that only recreates a missing link (and preserves existing
// copies, setup-local-data.sh link-only mode) would bless an earlier hand edit
// as "untouched" (ship-check/Codex 2026-11-23). Measured: setup writes its
// copies and links within ~1s of each other. Too old => keep (safe side).
const SETUP_RUN_WINDOW_MS = 60 * 1000;

function sameBytes(a, b) {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (!sa.isFile() || !sb.isFile() || sa.size !== sb.size) return false;
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch { return false; }
}

/** I/O: gather facts for each ignored entry of worktree `wt`. */
function gatherIgnoredInputs(wt, mainCheckout) {
  let setupDoneMs = null;
  for (const rel of SETUP_SYMLINK_MARKERS) {
    try {
      const l = fs.lstatSync(path.join(wt, rel));
      if (l.isSymbolicLink() && (setupDoneMs === null || l.mtimeMs > setupDoneMs)) setupDoneMs = l.mtimeMs;
    } catch { /* absent */ }
  }
  const out = execFileSync('git', ['--no-optional-locks', '-C', wt, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 });
  return out.split('\0').filter(Boolean).map((entry) => {
    const abs = path.join(wt, entry.replace(/\/$/, ''));
    const facts = {};
    let st = null;
    try { st = fs.lstatSync(abs); } catch { /* vanished: treat as nothing to lose */ }
    if (!st) return { entry: '', facts };
    facts.isSymlink = st.isSymbolicLink();
    if (st.isDirectory()) {
      try { facts.isEmptyDir = fs.readdirSync(abs).length === 0; } catch { facts.isEmptyDir = false; }
    } else if (st.isFile() && mainCheckout) {
      facts.identicalToMain = sameBytes(abs, path.join(mainCheckout, entry));
    }
    if (st.isFile() && setupDoneMs !== null) {
      facts.untouchedSinceSetup = st.mtimeMs <= setupDoneMs + SETUP_SLACK_MS && st.mtimeMs >= setupDoneMs - SETUP_RUN_WINDOW_MS;
    }
    return { entry, facts };
  });
}

const MAX_TREE_ENTRIES = 5000;
const EXPENSIVE_BUDGET_MS = 40 * 1000; // per worktree, inside the GC's 60s probe

/** I/O: true iff the tree under `dir` is only directories and symlinks. Links
 *  are never followed; any other kind of entry, an error, or a tree over
 *  `max` entries reads as "holds files" (keep). */
function holdsNoFiles(dir, max = MAX_TREE_ENTRIES) {
  let seen = 0;
  const stack = [dir];
  try {
    while (stack.length) {
      const d = stack.pop();
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        if (++seen > max) return false;
        if (ent.isSymbolicLink()) continue;
        if (!ent.isDirectory()) return false;
        stack.push(path.join(d, ent.name));
      }
    }
    return true;
  } catch { return false; }
}

/** I/O: are these exact bytes in a commit on origin/main of the core-data
 *  clone, at the same path? Any failure reads as no (keep). The Mac's clone is
 *  shallow (about a day of history), so an older copy also reads as no; the GC
 *  runs hourly, so a finished job is normally checked well inside that window. */
function committedUpstream(abs, entry, coreDataDir, timeoutMs) {
  if (!coreDataDir || !CORE_DATA_FILE_RE.test(entry) || !(timeoutMs > 0)) return false;
  const deadline = Date.now() + timeoutMs;
  const git = (...a) => execFileSync('git', ['--no-optional-locks', '-C', coreDataDir, ...a],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.max(1, Math.min(15000, deadline - Date.now())) }).trim();
  try {
    if (!fs.lstatSync(abs).isFile()) return false;
    const rel = entry.slice('data/'.length);
    const h = git('hash-object', '--no-filters', '--', abs);
    if (!/^[0-9a-f]{40,64}$/.test(h)) return false;
    return /^[0-9a-f]{40,64}$/.test(git('log', 'origin/main', '-1', '--format=%H', `--find-object=${h}`, '--', rel));
  } catch { return false; }
}

function defaultCoreDataDir(env = process.env) {
  if (env.WORKTREE_GC_CORE_DATA_DIR) return env.WORKTREE_GC_CORE_DATA_DIR;
  // Fixture runs name their own clone; never answer from this Mac's real one.
  if (env.WORKTREE_GC_REPOS_JSON) return '';
  return env.HOME ? path.join(env.HOME, 'broadway-scorecard-data') : '';
}

/** I/O, second phase (BRO-9627): probe only the entries the cheap facts left as
 *  blockers, stop at the first that stays one, one shared budget per worktree. */
function resolveExpensiveFacts(wt, items, { coreDataDir = defaultCoreDataDir(), budgetMs = EXPENSIVE_BUDGET_MS } = {}) {
  const deadline = Date.now() + budgetMs;
  for (const item of items) {
    if (classifyIgnoredEntry(item.entry, item.facts) !== null) continue;
    if (Date.now() >= deadline) break;
    const abs = path.join(wt, item.entry.replace(/\/$/, ''));
    if (item.entry.endsWith('/')) item.facts.holdsNoFiles = holdsNoFiles(abs);
    else item.facts.committedUpstream = committedUpstream(abs, item.entry, coreDataDir, deadline - Date.now());
    if (classifyIgnoredEntry(item.entry, item.facts) === null) break;
  }
  return items;
}

function main(argv) {
  const get = (name) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; };
  const wt = get('worktree');
  const mainCheckout = get('main');
  if (!wt) { console.error('usage: worktree-ignored-inputs.js --worktree=<path> [--main=<main checkout>]'); return 2; }
  let items;
  try { items = resolveExpensiveFacts(wt, gatherIgnoredInputs(wt, mainCheckout)); } catch (err) {
    console.error(`probe failed: ${String(err.message).split('\n')[0]}`);
    return 1;
  }
  const r = decideIgnoredInputs(items);
  // Exit 0 for BOTH verdicts so gc_probe (which drops output on a nonzero
  // exit) passes the keep reason through; nonzero means the probe failed.
  if (!r.safe) { console.log(`keeps: ${r.blocker}`); return 0; }
  const notes = [];
  if (r.discardedCopies.length) notes.push(`discards setup copies: ${r.discardedCopies.join(' ')}`);
  if (r.committedCopies.length) notes.push(`discards copies already committed upstream: ${r.committedCopies.join(' ')}`);
  console.log(notes.length ? notes.join('; ') : 'ok');
  return 0;
}

if (require.main === module) require('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));

module.exports = { classifyIgnoredEntry, decideIgnoredInputs, gatherIgnoredInputs, resolveExpensiveFacts, holdsNoFiles, committedUpstream, SETUP_COPIED_DATA_FILES, DISPOSABLE_PATTERNS, PREBUILD_OUTPUTS };
