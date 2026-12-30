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
 *   - an .env / .env.local whose every line is still in the main checkout's
 *     copy (BRO-9646: main had gained lines since, so 13 merged app worktrees
 *     were kept from Aug to Dec over settings that existed in main),
 *   - a directory whose whole tree is only directories and symlinks, and a
 *     top-level data/*.json whose exact bytes are committed on origin/main of
 *     the core-data clone (BRO-9627; both probed only for entries nothing
 *     cheaper cleared, see resolveExpensiveFacts),
 *   - an ignored directory whose every file is provably held elsewhere, by
 *     bytes only (BRO-9646: two LBO roundup pages, pushed upstream, pinned two
 *     landed job worktrees, ~2.7GB, on 2026-12-20): under data/review-texts/
 *     and data/aggregator-archive/ the exact blob must be committed at the
 *     mapped path on origin/main of the review-texts clone; elsewhere the main
 *     checkout must hold the same bytes in a real file outside the worktree.
 *     No semantic matching (URLs, "empty stub"): a stub can carry ratings or
 *     protected-field edits that its upstream twin lacks.
 * Anything else (data/finances/, a non-empty data/review-texts/ copy that may
 * hold unpushed review edits, an .env line main lacks, a nested repo) keeps the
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
  // Prefix, not the bare folder: once a screenshot in it is tracked, git lists
  // the ignored files there one by one (last-satisfied pinned BRO-9137, BRO-9646).
  /^\.claude\/visual-qa\//,
  /(^|\/)\.cache\/$/,
  /(^|\/)__pycache__\/$/,
  /^(tsconfig\.tsbuildinfo|next-env\.d\.ts|expo-env\.d\.ts)$/,
  /^data\/site-image-versions\.json$/, // rewritten by next.config.js on every build/dev start
  // BRO-9646: minified copies runtime-json/index.js rewrites on every build;
  // they pinned the landed BRO-9872 worktree (6 GB) on 2026-12-24.
  /^data\/runtime\/$/,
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
  'data/site-shell-snapshot.json': 'scripts/lib/site-shell/run-site-shell-snapshot.js',
  'public/data/show-lookup.json': 'scripts/generate-show-lookup.js',
  'public/data/diary-lookup.json': 'scripts/generate-diary-data.js',
  'public/data/related-shows-mobile.json': 'scripts/generate-related-shows-mobile.js',
  'public/data/box-office-mobile.json': 'scripts/generate-mobile-collections.js',
  'public/data/audience-buzz-mobile.json': 'scripts/generate-mobile-collections.js',
  // Whole directories (git lists an ignored dir once, with its trailing slash).
  'public/data/browse/': 'scripts/generate-mobile-collections.js',
  'public/data/gold/': 'scripts/generate-mobile-collections.js',
  'public/data/theaters/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 1
  'public/data/follow-membership.json': 'scripts/generate-follow-membership.js', // BRO-9678
  'public/data/follow-people/': 'scripts/generate-follow-membership.js', // BRO-9678
  'public/data/tours/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 1
  'public/data/biz/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/people-index/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/awards/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/critics-index/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/cast-changes/': 'scripts/generate-mobile-collections.js', // BRO-9116 Round 2
  'public/data/whats-playing/': 'scripts/generate-mobile-collections.js', // BRO-9637
  'public/data/trip/': 'scripts/generate-mobile-collections.js', // BRO-10206
  'public/data/picks/': 'scripts/generate-mobile-collections.js', // BRO-10298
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
 * @param {{isSymlink?:boolean, isEmptyDir?:boolean, identicalToMain?:boolean, envLinesInMain?:boolean, untouchedSinceSetup?:boolean, holdsNoFiles?:boolean, committedUpstream?:boolean, heldElsewhere?:boolean}} facts
 * @returns {'symlink'|'empty-dir'|'disposable'|'prebuild-output'|'setup-copy'|'identical-to-main'|'env-lines-in-main'|'holds-no-files'|'committed-upstream'|'held-elsewhere'|null} null = must keep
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
  if (facts.envLinesInMain && ENV_FILE_RE.test(e)) return 'env-lines-in-main';
  if (facts.holdsNoFiles) return 'holds-no-files';
  if (facts.committedUpstream && CORE_DATA_FILE_RE.test(e)) return 'committed-upstream';
  if (facts.heldElsewhere) return 'held-elsewhere';
  return null;
}

const ENV_FILE_RE = /^\.env(?:\.local)?$/;

// Top-level core data only: never data/finances/, data/review-texts/ etc.
const CORE_DATA_FILE_RE = /^data\/[^/]+\.json$/;

/** Pure: fold a list of {entry, facts} into one decision. */
function decideIgnoredInputs(items) {
  const discardedCopies = [];
  const committedCopies = [];
  const heldCopies = [];
  for (const { entry, facts } of items) {
    const kind = classifyIgnoredEntry(entry, facts);
    if (kind === null) return { safe: false, blocker: entry, discardedCopies, committedCopies, heldCopies };
    if (kind === 'committed-upstream') committedCopies.push(entry);
    if (kind === 'held-elsewhere') heldCopies.push(entry);
    if (kind === 'setup-copy' || kind === 'prebuild-output') discardedCopies.push(entry);
  }
  return { safe: true, blocker: null, discardedCopies, committedCopies, heldCopies };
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

// One whole setting (or comment) on one line. Anything that could continue onto
// the next line (a stray or escaped quote, any backslash) is refused, because
// comparing such a file line by line would prove nothing.
const PLAIN = '[^"\'`\\\\]*';
const WHOLE_ENV_LINE_RE = new RegExp(`^(?:\\s*#.*|(?:export )?[A-Za-z_]\\w*=(?:${PLAIN}|"${PLAIN}"${PLAIN}|'${PLAIN}'${PLAIN}))$`);
const isWholeEnvLine = (line) => WHOLE_ENV_LINE_RE.test(line);

/** I/O: true iff env file `a` is only one-line settings and `b` has each line verbatim. Values are never logged. */
function linesHeldIn(a, b) {
  try {
    const lines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter((l) => l !== '');
    const mine = lines(a);
    const theirs = lines(b);
    if (![...mine, ...theirs].every(isWholeEnvLine)) return false;
    const held = new Set(theirs);
    return mine.every((l) => held.has(l));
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
      if (!facts.identicalToMain && ENV_FILE_RE.test(entry)) facts.envLinesInMain = linesHeldIn(abs, path.join(mainCheckout, entry));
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

// BRO-9646: the private review-texts repo holds review JSON at its root and the
// aggregator archive under aggregator-archive/. Worktree path prefix -> path
// inside that clone.
const REVIEW_TEXTS_MAP = [
  ['data/review-texts/', ''],
  ['data/aggregator-archive/', 'aggregator-archive/'],
];
const MAX_HELD_FILES = 2000; // entries walked (files, dirs, links)

function defaultReviewTextsDir(env = process.env) {
  if (env.WORKTREE_GC_REVIEW_TEXTS_DIR) return env.WORKTREE_GC_REVIEW_TEXTS_DIR;
  if (env.WORKTREE_GC_REPOS_JSON) return '';
  return env.HOME ? path.join(env.HOME, 'broadway-review-texts') : '';
}

function cloneRel(rel) {
  for (const [from, to] of REVIEW_TEXTS_MAP) if (rel.startsWith(from)) return to + rel.slice(from.length);
  return null;
}

/** I/O (BRO-9646): true iff every regular file under the ignored entry is
 *  held elsewhere by exact bytes. Under a REVIEW_TEXTS_MAP prefix that means
 *  the blob is committed at the mapped path on origin/main of the review-texts
 *  clone (a working-tree copy proves nothing: main's data/review-texts is a
 *  link into that clone's working tree). Anywhere else it means the main
 *  checkout has the same bytes in a real file whose resolved path is outside
 *  the worktree. Links inside the entry are never followed. Any error, a
 *  non-regular file, a tree over `max` entries, or running out of time reads
 *  as "not held" (keep). */
function heldElsewhere(abs, entry, { mainCheckout = '', reviewTextsDir = defaultReviewTextsDir(), max = MAX_HELD_FILES, deadline = Infinity } = {}) {
  const base = entry.replace(/\/$/, '');
  if (!base || path.isAbsolute(base) || base.split('/').includes('..')) return false;
  const files = [];
  let seen = 0;
  try {
    const st = fs.lstatSync(abs);
    if (st.isSymbolicLink()) return true;
    if (st.isFile()) files.push(base);
    else if (st.isDirectory()) {
      const stack = [''];
      while (stack.length) {
        if (Date.now() >= deadline) return false;
        const sub = stack.pop();
        for (const ent of fs.readdirSync(path.join(abs, sub), { withFileTypes: true })) {
          if (++seen > max) return false;
          const rel = sub ? `${sub}/${ent.name}` : ent.name;
          if (ent.isSymbolicLink()) continue;
          if (ent.isDirectory()) { stack.push(rel); continue; }
          if (!ent.isFile()) return false;
          files.push(`${base}/${rel}`);
        }
      }
    } else return false;
  } catch { return false; }
  if (!files.length) return false; // holdsNoFiles covers that case
  const wtRoot = path.resolve(abs.slice(0, abs.length - base.length) || '.');
  let wtReal;
  try { wtReal = fs.realpathSync(wtRoot); } catch { return false; }
  const inside = (p) => p === wtReal || p.startsWith(wtReal + path.sep);
  const cloneGit = (...a) => execFileSync('git', ['--no-optional-locks', '-C', reviewTextsDir, ...a],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.max(1000, Math.min(10000, deadline - Date.now())) }).trim();
  for (const rel of files) {
    if (Date.now() >= deadline) return false;
    const file = path.join(wtRoot, rel);
    const cr = cloneRel(rel);
    if (cr !== null) {
      if (!reviewTextsDir) return false;
      try {
        const want = cloneGit('hash-object', '--no-filters', '--', file);
        if (!/^[0-9a-f]{40,64}$/.test(want) || cloneGit('rev-parse', '--verify', `origin/main:${cr}`) !== want) return false;
      } catch { return false; }
      continue;
    }
    if (!mainCheckout) return false;
    const other = path.join(mainCheckout, rel);
    try {
      const real = fs.realpathSync(other);
      if (inside(real) || !fs.lstatSync(real).isFile()) return false;
      if (!sameBytes(file, real)) return false;
    } catch { return false; }
  }
  return true;
}


/** I/O: are these exact bytes in a commit on origin/main of the core-data
 *  clone, at the same path? Any failure reads as no (keep). The Mac's clone is
 *  shallow and refetched at depth 1, so its history can be hours long. When it
 *  cannot answer, the answer GitHub gave at the end of an earlier run counts;
 *  with none yet, the question is queued for the end of this run. No network
 *  here: a slow check would widen the gap between checking and removing. */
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
    if (/^[0-9a-f]{40,64}$/.test(git('log', 'origin/main', '-1', '--format=%H', `--find-object=${h}`, '--', rel))) return true;
    if (git('rev-parse', '--is-shallow-repository') !== 'true') return false;
    const file = path.join(git('rev-parse', '--absolute-git-dir'), ANSWERS_FILE);
    const answers = readAnswers(file);
    const known = answers[`${h}:${rel}`];
    if (known) return known.held === true;
    // Copied (mtime) after it was committed: the search goes back from there.
    const until = new Date(fs.lstatSync(abs).mtimeMs + DAY_MS).toISOString();
    saveAnswers(file, { ...answers, [`${h}:${rel}`]: { t: Date.now(), until } });
    return false;
  } catch { return false; }
}

const DAY_MS = 24 * 3600e3;
const ANSWERS_FILE = 'gc-upstream-answers.json'; // { "<blob>:<path>": { t, until, held? } }, no `held` = queued
/** A yes stays true for good (kept 30 days); a no, or a question never answered,
 *  lapses after a day and is asked again if it still blocks something. */
function readAnswers(file, now = Date.now()) {
  try {
    return Object.fromEntries(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8')))
      .filter(([, a]) => a && a.t <= now && now - a.t < (a.held === true ? 30 : 1) * DAY_MS));
  } catch { return {}; }
}
function saveAnswers(file, answers) {
  const tmp = `${file}.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(answers));
    fs.renameSync(tmp, file);
  } catch { try { fs.unlinkSync(tmp); } catch { /* none */ } }
}

const CORE_DATA_REPO = { owner: 'thomaspryor', name: 'broadway-scorecard-data' };
const GITHUB_HISTORY_PAGES = 4; // x100 commits touching the path, back from `until` (reviews.json: ~134 a day)
// The root listing, not file(path:): GitHub refuses that for files over 10 MB.
// Core data sits at the repo root, so a path is an entry name.
const HISTORY_QUERY = `query($o:String!,$n:String!,$p:String!,$a:String,$u:GitTimestamp){repository(owner:$o,name:$n){ref(qualifiedName:"refs/heads/main"){target{... on Commit{history(first:100,path:$p,after:$a,until:$u){pageInfo{hasNextPage endCursor} nodes{tree{entries{name oid}}}}}}}}}`;
function ghGraphql(vars, timeoutMs) {
  const args = ['api', 'graphql', '-f', `query=${HISTORY_QUERY}`];
  for (const [k, v] of Object.entries(vars)) if (v) args.push('-f', `${k}=${v}`);
  return JSON.parse(execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeoutMs })).data;
}

/** I/O: did a commit on GitHub's main hold exactly this blob at `rel`? A blob
 *  merely existing there proves nothing (failed pushes, deleted branches, the
 *  same bytes under another name). Throws on failure or when time runs out. */
function githubMainHeld(sha, rel, until, timeoutMs, graphql = ghGraphql) {
  const deadline = Date.now() + timeoutMs;
  let after = null;
  for (let page = 0; page < GITHUB_HISTORY_PAGES; page++) {
    const left = deadline - Date.now();
    if (!(left > 0)) throw new Error('out of time');
    const h = graphql({ o: CORE_DATA_REPO.owner, n: CORE_DATA_REPO.name, p: rel, a: after, u: until }, left).repository.ref.target.history;
    if (h.nodes.some((c) => c.tree.entries.some((e) => e.name === rel && e.oid === sha))) return true;
    if (!h.pageInfo.hasNextPage) return false;
    after = h.pageInfo.endCursor;
  }
  return false;
}

/** I/O: answer the queued questions, one budget for all. A failed one stays
 *  queued; two failures in a row = GitHub is down, stop. Removes nothing. */
function answerQueued({ coreDataDir = defaultCoreDataDir(), budgetMs = 90000, ask = githubMainHeld } = {}) {
  if (!coreDataDir) return { asked: 0, held: 0, queued: 0 };
  const deadline = Date.now() + budgetMs;
  const gitDir = execFileSync('git', ['-C', coreDataDir, 'rev-parse', '--absolute-git-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).trim();
  const file = path.join(gitDir, ANSWERS_FILE);
  const answers = readAnswers(file);
  const queue = Object.keys(answers).filter((k) => answers[k].held === undefined);
  let asked = 0; let held = 0; let failedInARow = 0;
  for (const key of queue) {
    const cut = key.indexOf(':');
    const q = (until) => ask(key.slice(0, cut), key.slice(cut + 1), until, Math.min(30000, deadline - Date.now())) === true;
    let yes;
    // Not before the copy's date: it may be an edit that was committed later.
    try { yes = q(answers[key].until) || q(null); failedInARow = 0; } catch {
      // To the back of the queue, so it cannot hold up the others next time.
      const again = answers[key];
      delete answers[key];
      answers[key] = again;
      if (++failedInARow >= 2) break;
      continue;
    }
    answers[key] = { ...answers[key], t: Date.now(), held: yes };
    asked++; if (yes) held++;
  }
  if (queue.length) saveAnswers(file, answers);
  return { asked, held, queued: queue.length - asked };
}

function defaultCoreDataDir(env = process.env) {
  if (env.WORKTREE_GC_CORE_DATA_DIR) return env.WORKTREE_GC_CORE_DATA_DIR;
  // Fixture runs name their own clone; never answer from this Mac's real one.
  if (env.WORKTREE_GC_REPOS_JSON) return '';
  return env.HOME ? path.join(env.HOME, 'broadway-scorecard-data') : '';
}

/** I/O, second phase (BRO-9627): probe only the entries the cheap facts left as
 *  blockers, stop at the first real one, one shared budget per worktree. */
function resolveExpensiveFacts(wt, items, { coreDataDir = defaultCoreDataDir(), budgetMs = EXPENSIVE_BUDGET_MS, mainCheckout = '', reviewTextsDir = defaultReviewTextsDir() } = {}) {
  const deadline = Date.now() + budgetMs;
  for (const item of items) {
    if (classifyIgnoredEntry(item.entry, item.facts) !== null) continue;
    if (Date.now() >= deadline) break;
    const abs = path.join(wt, item.entry.replace(/\/$/, ''));
    if (item.entry.endsWith('/')) item.facts.holdsNoFiles = holdsNoFiles(abs);
    else item.facts.committedUpstream = committedUpstream(abs, item.entry, coreDataDir, deadline - Date.now());
    // BRO-9646: a directory, or a file under a review-texts-mapped prefix, may
    // hold only copies that already exist elsewhere.
    if (classifyIgnoredEntry(item.entry, item.facts) === null && (item.entry.endsWith('/') || cloneRel(item.entry) !== null)) {
      item.facts.heldElsewhere = heldElsewhere(abs, item.entry, { mainCheckout, reviewTextsDir, deadline });
    }
    // A core-data copy that stays a blocker may only be queued: go on, so all of
    // this worktree's questions are asked in the same run.
    if (classifyIgnoredEntry(item.entry, item.facts) === null && !CORE_DATA_FILE_RE.test(item.entry)) break;
  }
  return items;
}

function main(argv) {
  const get = (name) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; };
  if (argv.includes('--answer-queued')) {
    try {
      const a = answerQueued();
      if (a.asked || a.queued) console.log(`core-data copies: asked GitHub about ${a.asked}, ${a.held} already committed, ${a.queued} still queued`);
      return 0;
    } catch (err) { console.error(`core-data copies: ${String(err.message).split('\n')[0]}`); return 1; }
  }
  const wt = get('worktree');
  const mainCheckout = get('main');
  if (!wt) { console.error('usage: worktree-ignored-inputs.js --worktree=<path> [--main=<main checkout>]'); return 2; }
  let items;
  try { items = resolveExpensiveFacts(wt, gatherIgnoredInputs(wt, mainCheckout), { mainCheckout }); } catch (err) {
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
  if (r.heldCopies.length) notes.push(`discards copies held elsewhere byte-for-byte: ${r.heldCopies.join(' ')}`);
  console.log(notes.length ? notes.join('; ') : 'ok');
  return 0;
}

if (require.main === module) require('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));

module.exports = { classifyIgnoredEntry, decideIgnoredInputs, gatherIgnoredInputs, resolveExpensiveFacts, holdsNoFiles, heldElsewhere, committedUpstream, githubMainHeld, answerQueued, SETUP_COPIED_DATA_FILES, DISPOSABLE_PATTERNS, PREBUILD_OUTPUTS };
