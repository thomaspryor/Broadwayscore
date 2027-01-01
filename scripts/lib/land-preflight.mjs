#!/usr/bin/env node
// land-preflight.mjs — predict, in seconds and before the push, the two
// land.yml refusals that cost BRO-4558 two ~30-minute cycles (BRO-4593):
//
//   A. the land rebase conflicts. land-rebase.sh runs a plain `git rebase
//      BASE`, which drops merge commits and replays the branch's own commits,
//      so a conflict that was resolved inside a merge of main comes back
//      (land run 37182544195).
//   B. a tests/unit (or scripts/) test file the branch added is in no
//      manifest, or a file the branch deleted is still listed
//      (land run 37184867156). Since BRO-2483 the node batch is COLLECTED
//      (scripts/lib/unit-test-collection.js), so a new test is registered
//      unless that module excludes it; an edit to the retired
//      tests/unit-test-manifest.txt only WARNS ("ignored, drop it").
//
// Both checks only ever block on what THIS branch changed (land.yml judges new
// failures vs base, so a red that is already on main must not block here), and
// anything the check cannot judge (shallow history, old git, partial-clone
// fetch failure, huge range) is a SKIP, never a block.
//
// Entry points:
//   node scripts/lib/land-preflight.mjs --tip <rev> [--base origin/main] [--no-fetch] [--cwd dir]
//       manual / scripts/merge-worktree-to-main.sh. Exit 0 clean or skip, 1 would be refused.
//   node scripts/lib/land-preflight.mjs --hook   (PreToolUse JSON on stdin)
//       used by .claude/hooks/pre-push-land-preflight.sh. Exit 2 + stderr = block.
//
//   node scripts/lib/land-preflight.mjs --at-push --ref=refs/heads/land/x --oid=<sha>
//       used by git's own scripts/hooks/pre-push, for a push the --hook run deferred
//       (commit and push in one command, BRO-10044). Exit 2 + stderr = block.
//
// The rebase simulation must agree with scripts/lib/land-rebase.sh; the
// parity test in tests/unit/land-preflight.test.mjs runs both on the same
// fixtures. Change one, change the other.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { landPushTargets } from './push-command.mjs';
import { hookReplayWarning } from './hook-replay.mjs';
import { ruleTrialWarning } from './rule-trial.mjs';
import { testWeakeningWarning, lockedVerifyWeakeningWarning } from './weakened-test-check.mjs';
import { BOT_OWNED_RE, BOT_OWNED_MAX, checkBotOwnedRewrite, STALE_WINDOW, STALE_MIN_FILES, STALE_MIN_ABSENT_ONLY, checkStaleRevert, ciStaleTreeVerdict } from './stale-tree-check.mjs';
import { isMainModule } from './is-main-module.mjs';
import { thirdPartySkillWarnings } from './third-party-skill-check.mjs';
// BRO-5359: the review-coverage gate is optional machinery. If any of these fail to load, the
// rebase/test-registry preflight below must keep working, so load them tolerantly (checkReviewCoverage
// fails open when `rc` is null).
const rc = await Promise.all([import('./transcript-scan.mjs'), import('./review-gate.mjs'), import('./review-coverage.mjs')])
  .then(([t, g, c]) => ({ walkTranscript: t.walkTranscript, gatedDiffStats: g.gatedDiffStats, GATE_LINE_BUDGET: g.GATE_LINE_BUDGET, GATED_PATH_RE: g.GATED_PATH_RE, landGateDecision: c.landGateDecision }))
  .catch(() => null);

const require = createRequire(import.meta.url);
const { isPromisorFetchFailure } = require('./promisor-fetch-failure.js');
const { manifestOrderProblem } = require('./test-manifest.js');
const { hasSkipCiMarker } = require('./skip-ci-marker.js');
const {
  NODE_MANIFEST_REL: NODE_MANIFEST,
  TSX_MANIFEST_REL: TSX_MANIFEST,
  E2E_MANIFEST_REL: E2E_MANIFEST,
  COLLECTION_MODULE_REL: COLLECTOR,
} = require('./unit-test-collection.js');

export const MAX_COMMITS = 200;

/**
 * BRO-7353: GitHub starts no push-triggered workflow for a pushed tip whose
 * message carries a CI-skip marker, so land.yml never runs for that land/**
 * push and the commit silently never lands (2026-11-11: a cost-row land ref
 * sat 2h with zero runs). The Mac landing script handles this itself by
 * pushing an empty trigger commit (land-skip-ci-marker.js, BRO-4643) AFTER it
 * runs judgeLand through the CLI, so this check lives in runHook only and must
 * never move into judgeLand. Predicate: skip-ci-marker.js (shared with landing-ci-coverage.js).
 * -> { status: 'pass' | 'fail' | 'skip', reason? }
 */
// `git push`, `git -C dir push`, `git --no-pager push`: where the pushing git call starts.
const PUSH_WORD_RE = /\bgit(?:\s+(?:-[Cc]\s+(?:"[^"]*"|'[^']*'|\S+)|--[\w-]+(?:=\S+)?))*\s+push\b/;

export function checkSkipCiTip({ tip, cwd, getMessage = null }) {
  let msg;
  if (getMessage) msg = getMessage(tip);
  else {
    const r = git(cwd, ['log', '-1', '--format=%B', `${tip}^{commit}`, '--']);
    if (!ok(r)) return { status: 'skip', reason: `could not read ${tip}` };
    msg = r.stdout;
  }
  return hasSkipCiMarker(msg) ? { status: 'fail' } : { status: 'pass' };
}

export function skipCiMessage({ target, sameCommand = false }) {
  const head = `LAND PREFLIGHT: ${sameCommand ? 'the commit this command makes before the push' : 'the pushed tip commit'} carries a CI-skip marker in its message, so GitHub would start no land.yml run for ${target} and the commit would never land.`;
  const fix = sameCommand
    ? [
      'Fix: drop the marker from the commit message in this command, or run the commit as its own command',
      'first; the push is then judged on the real tip and this check tells you the next step.',
    ]
    : [
      'Fix (keeps the same ref, fast-forwards):',
      '  git commit --allow-empty -m "chore(land): trigger land.yml"',
      '  then run the same push again.',
      'If the ref already exists on origin with the marked tip, the empty commit is the fix; dispatching land.yml by hand also works (.claude/CLOUD.md Landing).',
    ];
  return [
    head,
    '',
    ...fix,
    'If you are certain it is wrong, add `# NO-LAND-PREFLIGHT: <reason, 15+ chars>` to the push command (logged).',
  ].join('\n');
}
const BYPASS_RE = /#\s*NO-LAND-PREFLIGHT:\s*(\S.{14,})/;
// A fixed identity so the simulated commits never depend on (or fail for lack
// of) the session's git config. They are unreferenced objects, gc'd normally.
const SIM_ENV = {
  GIT_AUTHOR_NAME: 'land-preflight',
  GIT_AUTHOR_EMAIL: 'land-preflight@invalid',
  GIT_COMMITTER_NAME: 'land-preflight',
  GIT_COMMITTER_EMAIL: 'land-preflight@invalid',
  GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
};

function git(cwd, args, opts = {}) {
  const r = spawnSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...(opts.env || {}) },
    timeout: opts.timeout || 30000,
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '', timedOut: r.error?.code === 'ETIMEDOUT' };
}

const ok = (r) => r.status === 0;
const out = (r) => r.stdout.trim();

/**
 * BRO-8213: CLAUDE.md over the claude-md-anchors.json byteLimit makes test.yml's lint job (and so the land run) refuse
 * 20+ minutes in. Cloud sessions have no pre-push hook, so judge it here, in milliseconds, from git objects only.
 * Judged on the tree land would apply (landedTip) when the rebase is clean, else the pushed tip. Any git or config
 * problem is a skip, never a block.
 * -> { status: 'clean' | 'fail' | 'skip', problems?, bytes?, limit?, reason? }
 */
export function checkClaudeMdByteCap({ base, tip, cwd, landedTip = null }) {
  const rev = landedTip || tip;
  const CAP_FILES = ['CLAUDE.md', 'scripts/lib/claude-md-anchors.json']; // CI reads both: a lowered byteLimit alone can fail it
  const diff = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${tip}`, '--', ...CAP_FILES]);
  if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
  let touched = !!out(diff);
  if (landedTip) {
    const landedDiff = git(cwd, ['diff', '--name-only', '--no-renames', base, landedTip, '--', ...CAP_FILES]);
    if (!ok(landedDiff)) return { status: 'skip', reason: 'landed diff vs base failed' };
    touched = touched || !!out(landedDiff);
  }
  if (!touched) return { status: 'clean', reason: 'CLAUDE.md and its cap config not changed' };
  try {
    const md = git(cwd, ['show', `${rev}:CLAUDE.md`]);
    const cfgText = git(cwd, ['show', `${rev}:scripts/lib/claude-md-anchors.json`]);
    if (!ok(md) || !ok(cfgText)) return { status: 'skip', reason: 'CLAUDE.md or the cap config is not readable at the tip' };
    const cfg = JSON.parse(cfgText.stdout);
    const { checkByteCap } = require('./check-claude-md-byte-cap.js');
    const r = checkByteCap(md.stdout, cfg);
    if (r.ok) return { status: 'clean', bytes: r.bytes, limit: r.limit };
    // land.yml judges NEW failures: a CLAUDE.md already over the cap on base, and not grown by this branch, is not this push's.
    const baseMd = git(cwd, ['show', `${base}:CLAUDE.md`]);
    const baseCfg = git(cwd, ['show', `${base}:scripts/lib/claude-md-anchors.json`]);
    if (ok(baseMd) && ok(baseCfg) && !checkByteCap(baseMd.stdout, JSON.parse(baseCfg.stdout)).ok && r.bytes <= Buffer.byteLength(baseMd.stdout, 'utf8')) {
      return { status: 'clean', reason: 'already over the cap on base and not larger', bytes: r.bytes, limit: r.limit };
    }
    return {
      status: 'fail',
      bytes: r.bytes,
      limit: r.limit,
      problems: [`CLAUDE.md is ${r.bytes}B, over the ${r.limit}B cap in scripts/lib/claude-md-anchors.json (${r.bytes - r.limit}B too many). Trim it or move detail to memory/.`],
    };
  } catch (e) {
    return { status: 'skip', reason: `cap check could not run: ${e.message}` };
  }
}

/**
 * Would `git rebase base` with tip checked out conflict?
 * -> { status: 'clean' | 'conflict' | 'skip', commit?, files?, reason?, replayed? }
 */
export function previewRebase({ base, tip, cwd, maxCommits = MAX_COMMITS }) {
  const b = git(cwd, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]);
  const t = git(cwd, ['rev-parse', '--verify', '--quiet', `${tip}^{commit}`]);
  if (!ok(b) || !ok(t)) return { status: 'skip', reason: `cannot resolve ${!ok(b) ? base : tip}` };
  const baseSha = out(b);
  const tipSha = out(t);
  if (!ok(git(cwd, ['merge-base', baseSha, tipSha]))) {
    return { status: 'skip', reason: 'no merge-base with the base (shallow clone boundary?)' };
  }
  if (ok(git(cwd, ['merge-base', '--is-ancestor', tipSha, baseSha]))) return { status: 'clean', replayed: 0, tip: baseSha };
  // The commit list `git rebase` replays: non-merge, patch-equivalent
  // upstream commits dropped, oldest first.
  const list = git(cwd, ['rev-list', '--reverse', '--topo-order', '--no-merges', '--right-only', '--cherry-pick', `${baseSha}...${tipSha}`]);
  if (!ok(list)) return { status: 'skip', reason: `rev-list failed: ${list.stderr.trim().slice(0, 200)}` };
  const commits = out(list).split('\n').filter(Boolean);
  if (commits.length > maxCommits) return { status: 'skip', reason: `${commits.length} commits to replay (cap ${maxCommits})` };
  let cur = baseSha;
  let curTree = out(git(cwd, ['rev-parse', `${baseSha}^{tree}`]));
  for (const c of commits) {
    const parent = git(cwd, ['rev-parse', '--verify', '--quiet', `${c}^`]);
    if (!ok(parent)) return { status: 'skip', reason: `parent of ${c.slice(0, 10)} missing (shallow clone boundary?)` };
    const m = git(cwd, ['merge-tree', '--write-tree', '--name-only', `--merge-base=${out(parent)}`, cur, c], { timeout: 60000 });
    if (m.status === 1) {
      const lines = m.stdout.split('\n');
      // --name-only: line 1 is the tree, then conflicted paths, a blank line, then messages.
      const files = [];
      for (const l of lines.slice(1)) {
        if (!l.trim()) break;
        files.push(l.trim());
      }
      const subject = out(git(cwd, ['log', '-1', '--format=%h %s', c]));
      return { status: 'conflict', commit: subject, files: [...new Set(files)] };
    }
    if (m.status !== 0) {
      if (m.timedOut) return { status: 'skip', reason: 'merge-tree timed out' };
      if (isPromisorFetchFailure(m.stderr)) return { status: 'skip', reason: 'partial-clone lazy fetch failed during the preview' };
      return { status: 'skip', reason: `merge-tree exit ${m.status} (git >= 2.40 needed): ${m.stderr.trim().slice(0, 160)}` };
    }
    const tree = m.stdout.split('\n')[0].trim();
    if (tree === curTree) continue; // became empty: rebase drops it
    const msg = git(cwd, ['log', '-1', '--format=%B', c]).stdout || 'x';
    const ct = spawnSync('git', ['-C', cwd, 'commit-tree', tree, '-p', cur], {
      input: msg,
      encoding: 'utf8',
      env: { ...process.env, ...SIM_ENV },
    });
    if (ct.status !== 0) return { status: 'skip', reason: `commit-tree failed: ${(ct.stderr || '').trim().slice(0, 160)}` };
    cur = ct.stdout.trim();
    curTree = tree;
  }
  // tip: the simulated rebased commit, i.e. the tree land.yml would put on main.
  return { status: 'clean', replayed: commits.length, tip: cur };
}

const TEST_FILE_RE = /^(tests\/unit|scripts|scripts\/tests)\/[^/]+\.test\.(mjs|ts|tsx|js|cjs|sh)$/;
const MANIFEST_PATHS = [NODE_MANIFEST, TSX_MANIFEST, E2E_MANIFEST];
const isManifest = (p) => MANIFEST_PATHS.includes(p);
// BRO-2483: the node batch is collected; NODE_MANIFEST is a tombstone in any
// tree that carries COLLECTOR (both paths come from unit-test-collection.js).

/** Does `rev`'s tree carry the collector (i.e. ignore the node manifest)? */
function revHasCollector(cwd, rev) {
  return ok(git(cwd, ['cat-file', '-e', `${rev}:${COLLECTOR}`]));
}

/**
 * Non-blocking advice: the branch edits the retired node manifest while the
 * tree it pushes collects the node batch, so the edit does nothing.
 * -> string[] (empty when nothing to say or the check cannot judge)
 */
export function retiredManifestWarnings({ base, src, cwd }) {
  const d = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${src}`]);
  if (!ok(d) || !out(d).split('\n').includes(NODE_MANIFEST) || !revHasCollector(cwd, src)) return [];
  return [
    `${NODE_MANIFEST} is retired (BRO-2483): this edit is ignored: nothing reads this file; new tests need no registration (${COLLECTOR} collects them; opt a file out via its EXCLUDED map). You can drop the edit.`,
  ];
}

/**
 * BRO-7706, advisory (rule 19). land.yml runs a plain `git rebase origin/main`,
 * which drops merge commits. A merge that only brings main in is harmless, but
 * one that carries edits of its own (a conflict resolved inside it, or hand
 * changes) loses them silently, or conflicts again. Flags only those merges:
 * a merge whose tree differs from the clean automatic merge of its parents.
 * Fails open (any git error -> no warning).
 * -> { count, carrying: string[] (short shas), warnings: string[] }
 */
const MAX_MERGES_JUDGED = 10;
export function mergeCommitWarnings({ base, src, cwd }) {
  const none = { count: 0, carrying: [], warnings: [] };
  const l = git(cwd, ['rev-list', '--merges', `${base}..${src}`]);
  if (!ok(l)) return none;
  const merges = out(l).split('\n').filter(Boolean);
  if (!merges.length) return none;
  if (merges.length > MAX_MERGES_JUDGED) return { count: merges.length, carrying: [], warnings: [] }; // too many to judge in a hook: fail open
  const carrying = [];
  for (const m of merges) {
    const pl = git(cwd, ['rev-list', '--parents', '-n', '1', m]);
    if (!ok(pl)) continue; // cannot judge: fail open
    const parents = out(pl).split(' ').slice(1);
    if (parents.length !== 2) continue; // octopus: no automatic merge to compare with, fail open
    const mt = git(cwd, ['merge-tree', '--write-tree', parents[0], parents[1]]);
    if (mt.status === 1) { carrying.push(m); continue; } // conflicted: a resolution lives in the merge
    if (mt.status !== 0) continue; // cannot judge: fail open
    const auto = mt.stdout.split('\n')[0].trim();
    const actual = git(cwd, ['rev-parse', `${m}^{tree}`]);
    if (ok(actual) && out(actual) !== auto) carrying.push(m);
  }
  if (!carrying.length) return { count: merges.length, carrying: [], warnings: [] };
  const shown = carrying.slice(0, 3).map((m) => m.slice(0, 9)).join(', ');
  return {
    count: merges.length,
    carrying: carrying.map((m) => m.slice(0, 9)),
    warnings: [
      `${carrying.length} merge commit(s) on this branch (${shown}) carry edits of their own (a conflict resolved inside the merge, or hand changes). land.yml runs a plain \`git rebase origin/main\`, which drops merge commits, so those edits are lost or the land rebase conflicts later. Remove the merges before pushing. Either rebuild the branch as plain commits on current origin/main (git switch -c <name> origin/main && git cherry-pick <your non-merge commits>; resolve conflicts in the picked commits and re-apply any hand edit the merge held), or squash in this order: git merge origin/main, check git diff origin/main --stat lists only your files, then git reset --soft origin/main && git commit.`,
    ],
  };
}

/**
 * Extract the paths the registration audit reads (tests/, scripts/, .github/)
 * of `rev` into a temp dir, so a tree that is not checked out (the base, or
 * the simulated rebased tip) can be judged. -> dir, or null when it fails.
 */
export function materializeTree(cwd, rev, extra = []) {
  const top = git(cwd, ['ls-tree', '--name-only', rev]);
  if (!ok(top)) return null;
  const want = ['tests', 'scripts', '.github'].filter((p) => out(top).split('\n').includes(p));
  // Single files a check reads outside those dirs (a baseline under data/audit), when the rev has them.
  for (const f of [...new Set(extra)]) if (ok(git(cwd, ['cat-file', '-e', `${rev}:${f}`]))) want.push(f);
  if (want.length === 0) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-preflight-tree-'));
  const r = spawnSync('bash', ['-c', 'git archive --format=tar "$1" -- "${@:3}" | tar -x -C "$2"', '_', rev, dir, ...want], {
    cwd,
    encoding: 'utf8',
    timeout: 120000,
  });
  if (r.status !== 0) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    return null;
  }
  return dir;
}

/** require() a module from a tree under judgement, never a cached copy. */
function requireFrom(root, rel) {
  const file = path.join(root, rel);
  // build-deps: none (loads from the tree under judgement, not this one)
  delete require.cache[require.resolve(file)];
  // build-deps: none
  return require(file);
}

/**
 * Step 1: the judged tree's own copy of the CI audit, scoped to `scope`.
 * -> { problems } or { skip: reason }
 */
function auditProblems(judgeRoot, scope) {
  const audit = path.join(judgeRoot, 'scripts', 'audit-orphan-tests.js');
  if (!fs.existsSync(audit)) return { problems: [] };
  const collects = fs.existsSync(path.join(judgeRoot, COLLECTOR));
  const r = spawnSync('node', [audit, '--scope-stdin', '--json'], {
    cwd: judgeRoot,
    input: scope.join('\n') + '\n',
    encoding: 'utf8',
    timeout: 45000,
  });
  if (r.status === 0) return { problems: [] };
  if (r.status !== 1) return { skip: `audit-orphan-tests.js exit ${r.status}` };
  // exit 1 is also what a crash looks like: only parseable JSON blocks.
  let report;
  try {
    report = JSON.parse(r.stdout);
  } catch {
    return { skip: 'audit-orphan-tests.js exited 1 without JSON (crashed)' };
  }
  const problems = [];
  for (const x of report.blocking || []) {
    const f = typeof x === 'string' ? x : x.file;
    problems.push(
      collects
        ? `${f} runs in no CI job: ${COLLECTOR} does not collect it (excluded, a verify-* probe, or outside the collected dirs) and no manifest or workflow run: step names it (a .ts test goes in ${TSX_MANIFEST}; a never-CI probe goes in EXEMPT_NEVER_CI in scripts/audit-orphan-tests.js)`
        : `${f} runs in no CI job: no test manifest lists it and no workflow run: step names it`,
    );
  }
  // The audit also exits 1 on manifest problems (unsorted, duplicates, the
  // a collector failure) in manifests this branch touched.
  for (const m of report.manifestProblems || []) {
    // Collected-batch problems (collector failure, .ts import) carry their own fix; only order/duplicate problems get the sorter.
    const ownFix = m.manifest === NODE_MANIFEST && collects;
    problems.push(ownFix ? `${m.manifest}: ${m.error}` : `${m.manifest}: ${m.error} (fix: node scripts/lib/test-manifest.js --fix)`);
  }
  return { problems };
}

/** Step 2: manifest entries in the judged tree pointing at files this branch deleted. */
function deletedEntryProblems(judgeRoot, deleted) {
  const problems = [];
  for (const m of MANIFEST_PATHS) {
    const mp = path.join(judgeRoot, m);
    if (!fs.existsSync(mp)) continue;
    // Not the node manifest in a collector tree: nothing reads its lines (and
    // in-flight branches keep union-merging lines into the frozen list).
    if (m === NODE_MANIFEST && fs.existsSync(path.join(judgeRoot, COLLECTOR))) continue;
    for (const entry of fs.readFileSync(mp, 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))) {
      if (deleted.has(entry)) problems.push(`${m} still lists ${entry}, which this branch deletes (remove the line)`);
    }
  }
  return problems;
}

/** Step 3 (BRO-2483): a deleted file the judged tree's collector still names in OPT_IN / EXCLUDED. */
function staleCollectorListProblems(judgeRoot, deleted) {
  if (deleted.size === 0 || !fs.existsSync(path.join(judgeRoot, COLLECTOR))) return [];
  const C = requireFrom(judgeRoot, COLLECTOR);
  const problems = [];
  for (const [list, entries] of [['OPT_IN', [...C.OPT_IN]], ['EXCLUDED', [...C.EXCLUDED.keys()]]]) {
    for (const rel of entries) {
      if (deleted.has(rel)) problems.push(`${COLLECTOR} ${list} still lists ${rel}, which this branch deletes (remove the entry; glob-based-manifest.test.mjs fails on a stale one)`);
    }
  }
  return problems;
}

/**
 * Step 4 (BRO-2483): an edit to the collector that drops tests from the node
 * batch. Every test collected on `base` but not by the judged tree, and still
 * present there, must be EXCLUDED with a reason or named in a workflow run:
 * step (or another manifest). -> { problems, newlyExcluded } or { skip }
 */
function collectorEditProblems(cwd, base, judgeRoot) {
  if (!fs.existsSync(path.join(judgeRoot, COLLECTOR))) return { problems: [], newlyExcluded: [] };
  const baseDir = materializeTree(cwd, base);
  if (!baseDir) return { skip: `could not extract ${base} to compare the collector edit` };
  try {
    const before = fs.existsSync(path.join(baseDir, COLLECTOR))
      ? requireFrom(baseDir, COLLECTOR).collectNodeUnitTests(baseDir)
      : requireFrom(judgeRoot, COLLECTOR).nodeUnitTestsForTree(baseDir); // pre-BRO-2483 base: its manifest
    const C = requireFrom(judgeRoot, COLLECTOR);
    const after = new Set(C.collectNodeUnitTests(judgeRoot));
    const newlyExcluded = before.filter((rel) => !after.has(rel) && fs.existsSync(path.join(judgeRoot, rel)));
    if (newlyExcluded.length === 0) return { problems: [], newlyExcluded };
    const { coverageOf } = requireFrom(judgeRoot, 'scripts/audit-orphan-tests.js').collectCiCoverage(judgeRoot);
    const problems = [];
    for (const rel of newlyExcluded) {
      const reason = C.EXCLUDED.get(rel);
      if (typeof reason === 'string' && reason.trim()) continue;
      if (coverageOf(rel)) continue;
      problems.push(`${rel} no longer runs in the node batch after this edit of ${COLLECTOR}, and it runs nowhere else: add it to EXCLUDED with a reason (and where it runs instead), or undo the change that drops it`);
    }
    return { problems, newlyExcluded };
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Branch-scoped test registration check, run against the working tree at
 * `cwd` (the caller guarantees it equals the pushed commit for these paths).
 * `landedTip` is the simulated rebased commit (what land would put on main),
 * used when the base and the branch disagree about the collector.
 * -> { status: 'clean' | 'fail' | 'skip', problems?: string[], warnings?: string[], reason? }
 */
export function checkTestRegistration({ base, tip, cwd, landedTip = null }) {
  const diff = git(cwd, ['diff', '--name-status', '--no-renames', `${base}...${tip}`]);
  if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
  const changed = [];
  const deleted = new Set();
  for (const line of out(diff).split('\n').filter(Boolean)) {
    const [st, p] = line.split('\t');
    changed.push(p);
    if (st === 'D') deleted.add(p);
  }
  const editsCollector = changed.includes(COLLECTOR);
  const relevant = changed.filter((p) => TEST_FILE_RE.test(p) || isManifest(p) || p === COLLECTOR);
  if (relevant.length === 0) return { status: 'clean', reason: 'no test files or manifests changed' };
  const root = out(git(cwd, ['rev-parse', '--show-toplevel']));
  const problems = [];
  const warnings = [];
  let scope = changed.filter((p) => !deleted.has(p));

  // BRO-2483 transition: judge against the tree that will actually land. When
  // the base collects node tests but this branch's tree predates the
  // collector, the branch's own audit would hand out pre-BRO-2483 advice
  // ("register it in the manifest"), which is wrong for the landed tree. So
  // the checks below run on the simulated rebased tree instead.
  let judgeRoot = root;
  let tempRoot = null;
  if (revHasCollector(cwd, base) && !revHasCollector(cwd, tip)) {
    const msg =
      `this branch predates BRO-2483 (${base} collects node unit tests with ${COLLECTOR}; this branch's tree does not): ` +
      `merge origin/main first (git fetch origin main && git merge origin/main); ${NODE_MANIFEST} is retired, do not edit it; new tests need no registration`;
    warnings.push(
      changed.includes(NODE_MANIFEST)
        ? `${msg}. This branch's edit to ${NODE_MANIFEST} is ignored: nothing reads that file; you can drop the edit.`
        : msg,
    );
    tempRoot = landedTip ? materializeTree(cwd, landedTip) : null;
    if (!tempRoot) {
      // No rebased tree to judge (conflict / skip upstream): the predates verdict is all we can say.
      return problems.length
        ? { status: 'fail', problems, warnings }
        : { status: 'clean', reason: 'branch predates BRO-2483 and no rebased tree to judge', warnings };
    }
    judgeRoot = tempRoot;
  }

  try {
    // 4. A collector edit: its newly excluded tests join the audit scope and
    //    must have an EXCLUDED reason or another CI home.
    if (editsCollector) {
      const ce = collectorEditProblems(cwd, base, judgeRoot);
      if (ce.skip) return { status: 'skip', reason: ce.skip, warnings };
      problems.push(...ce.problems);
      scope = [...new Set([...scope, ...ce.newlyExcluded])];
    }
    // 1. Added/changed (or newly excluded) test files nothing registers.
    const a = auditProblems(judgeRoot, scope);
    if (a.skip) return { status: 'skip', reason: a.skip, warnings };
    problems.push(...a.problems);
    // 2. Manifest entries pointing at files this branch deleted.
    problems.push(...deletedEntryProblems(judgeRoot, deleted));
    // 3. OPT_IN / EXCLUDED entries pointing at files this branch deleted.
    problems.push(...staleCollectorListProblems(judgeRoot, deleted));
  } finally {
    if (tempRoot) fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5 });
  }
  return problems.length ? { status: 'fail', problems, warnings } : { status: 'clean', warnings };
}

// BRO-7078: the stale-tree checks (BRO-5086) live in stale-tree-check.mjs, which
// imports nothing but node builtins so land.yml can run main's copy on its own.
export { BOT_OWNED_RE, BOT_OWNED_MAX, checkBotOwnedRewrite, STALE_WINDOW, STALE_MIN_FILES, STALE_MIN_ABSENT_ONLY, checkStaleRevert, ciStaleTreeVerdict };

/**
 * BRO-5086 (comment): a manifest the branch edited can come out of the land
 * rebase unsorted, when git's 3-way merge puts the branch's new line after a
 * neighbour main just added (run 38177137379). Judge the rebased tree's copy.
 * -> { status: 'pass' | 'fail' | 'skip', problems? }
 */
export function checkRebasedManifests({ base, src, tip, cwd }) {
  const d = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${src}`]);
  if (!ok(d)) return { status: 'skip', reason: 'diff vs base failed' };
  const problems = [];
  for (const m of out(d).split('\n').filter((p) => isManifest(p))) {
    const r = git(cwd, ['show', `${tip}:${m}`]);
    if (!ok(r)) continue; // deleted on the branch
    // BRO-2483: the node manifest is an ignored tombstone in a collector tree
    // (its frozen list keeps absorbing in-flight appends); order is irrelevant.
    if (m === NODE_MANIFEST && revHasCollector(cwd, tip)) continue;
    const p = manifestOrderProblem(r.stdout);
    if (p) problems.push(`${m} ${p} after the land rebase onto ${base}`);
  }
  return problems.length ? { status: 'fail', problems } : { status: 'pass' };
}

// BRO-4909: a push that touches .github/workflows is judged by CI's workflow
// lints and the DEPENDENCIES.md freshness check; running them here saves the
// ~30 minute land cycle they would otherwise cost (a stale DEPENDENCIES.md
// reddened main's land runs this way). Judged on the tree that will land.
export const WORKFLOW_PATH_RE = /^\.github\/(workflows|actions)\/|^scripts\/lib\/push-with-retry\.sh$|^scripts\/(lint-workflow-guards\.sh|audit-workflow-hygiene\.js|generate-workflow-dependencies\.js|audit-push-retry-budgets\.js)$|^tests\/unit\/audit-push-retry-budgets-residual\.test\.mjs$|^scripts\/lib\/(audit-workflow-hygiene-rules|workflow-dependency-graph|audit-push-retry-budgets)\.js$/;
export const WORKFLOW_CHECKS = [
  { name: 'lint-workflow-guards.sh workflows', cmd: 'bash', args: ['scripts/lint-workflow-guards.sh', 'workflows'], fix: 'fix the lines it prints' },
  { name: 'audit-workflow-hygiene.js', cmd: 'node', args: ['scripts/audit-workflow-hygiene.js'], fix: 'fix the lines it prints (or the exemption comment it names)' },
  // BRO-7150 autoFixedBy: once base's land-rebase.sh regenerates the doc (refresh_generated_docs), a stale doc
  // is fixed by the land itself, so it warns instead of blocking.
  { name: 'generate-workflow-dependencies.js --check', cmd: 'node', args: ['scripts/generate-workflow-dependencies.js', '--check'], fix: 'node scripts/generate-workflow-dependencies.js, then commit .github/workflows/DEPENDENCIES.md', autoFixedBy: { file: 'scripts/lib/land-rebase.sh', marker: 'refresh_generated_docs' } },
  // BRO-5833: a one-step workflow edit cleared this gauntlet and was refused ~20 min later by
  // the job-timeout-margin gate (~1s locally). `file` is what must exist in the tree to run it.
  { name: 'audit-push-retry-budgets.js --fail-on-job-timeout', cmd: 'node', args: ['scripts/audit-push-retry-budgets.js', '--fail-on-job-timeout'], fix: 'raise the timeout-minutes of the job it names' },
  { name: 'audit-push-retry-budgets-residual.test.mjs', cmd: 'node', args: ['--test', 'tests/unit/audit-push-retry-budgets-residual.test.mjs'], file: 'tests/unit/audit-push-retry-budgets-residual.test.mjs', fix: 'see the failing assertion; usually raise the job timeout-minutes (node scripts/audit-push-retry-budgets.js lists call sites)' },
  // BRO-5120: the rest of test.yml's lint-workflows audit list that reads only
  // workflow files and scripts (each ran 0.1-5s on main), so a miss is caught
  // here, not in a ~35 min land cycle. Left out on purpose: blanket-sweep-audit-writes
  // (needs a git checkout, always red in the exported tree) and secret-gaps,
  // alert-reachability, run-budget-slack (advisory, never exit 1).
  { name: 'audit-workflow-concurrency.js', cmd: 'node', args: ['scripts/audit-workflow-concurrency.js'], fix: 'fix the lines it prints' },
  { name: 'audit-run-budget-coverage.js', cmd: 'node', args: ['scripts/audit-run-budget-coverage.js'], fix: 'fix the lines it prints' },
  { name: 'audit-errexit-unguarded-substitution.js', cmd: 'node', args: ['scripts/audit-errexit-unguarded-substitution.js'], fix: 'fix the lines it prints' },
  { name: 'audit-same-job-breadcrumb-coverage.js', cmd: 'node', args: ['scripts/audit-same-job-breadcrumb-coverage.js'], fix: 'fix the lines it prints' },
  { name: 'audit-delete-without-breadcrumb.js', cmd: 'node', args: ['scripts/audit-delete-without-breadcrumb.js'], fix: 'fix the lines it prints' },
  { name: 'audit-push-core-data-audit-gap.js', cmd: 'node', args: ['scripts/audit-push-core-data-audit-gap.js'], fix: 'fix the lines it prints' },
  { name: 'audit-test-yml-manifest-paths.js', cmd: 'node', args: ['scripts/audit-test-yml-manifest-paths.js'], fix: 'fix the lines it prints' },
];
// These lint-workflows gates scan scripts or tests, so a workflow-only path
// trigger misses the ordinary code changes which caused BRO-7637 refusals.
export const CODE_AUDIT_CHECKS = [
  { name: 'audit-unsafe-show-dir-listing.js', cmd: 'node', args: ['scripts/audit-unsafe-show-dir-listing.js'], fix: 'use listShowDirs for show directories' },
  { name: 'lint-resend-calls.js', cmd: 'node', args: ['scripts/lint-resend-calls.js'], fix: 'fix the direct Resend calls it prints' },
  { name: 'audit-alert-senders.js --check', cmd: 'node', args: ['scripts/audit-alert-senders.js', '--check'], needs: ['data/audit/alert-sender-inventory.json'], fix: 'fix the alert sender findings it prints' },
  // `needs`: without its baseline every baselined site reads as new, so the audit was red on base
  // too and land run 41802620334's new site passed as pre-existing (BRO-7637 replay).
  { name: 'audit-direct-provider-calls.js --strict', cmd: 'node', args: ['scripts/audit-direct-provider-calls.js', '--strict'], needs: ['data/audit/direct-provider-calls-baseline.json'], fix: 'fix the direct provider calls it prints' },
  { name: 'audit-tests-vs-derived-data.js', cmd: 'node', args: ['scripts/audit-tests-vs-derived-data.js'], fix: 'fix the derived-data test findings it prints' },
];
export function selectWorkflowChecks(files) {
  const workflow = files.some((f) => WORKFLOW_PATH_RE.test(f));
  const code = files.some((f) => /^(src|scripts|tests)\//.test(f));
  return [...(workflow ? WORKFLOW_CHECKS : []), ...(workflow || code ? CODE_AUDIT_CHECKS : [])];
}
/** Nearest node_modules at or above dir (a worktree under .claude/worktrees has none of its own). */
function findNodeModules(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    const nm = path.join(d, 'node_modules');
    if (fs.existsSync(nm)) return nm;
    if (path.dirname(d) === d) return null;
  }
}
/** -> { status: 'clean' | 'fail' | 'skip', problems?, reason? }. Fails open: a check that cannot run is not a block. */
export const WORKFLOW_CHECK_TIMEOUT_SECONDS = 120;
export const WORKFLOW_BATCH_TIMEOUT_MS = 123000;
export function checkWorkflowChecks({ base, tip, cwd, landedTip = null, run = spawnSync, deadline = Infinity }) {
  const diff = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${tip}`]);
  if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
  const checks = selectWorkflowChecks(out(diff).split('\n'));
  if (!checks.length) return { status: 'clean', reason: 'no workflow, source, script or test files changed' };
  const root = out(git(cwd, ['rev-parse', '--show-toplevel']));
  const nm = findNodeModules(root);
  // js-yaml, acorn and friends live in the checkout's node_modules, not in the exported tree.
  const env = { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '', GITHUB_EVENT_NAME: '', NODE_PATH: [nm, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };

  // Run checks concurrently; the hook budgets the remaining time for fast tests.
  // -> [{ c, rc, text }]; rc is null when the check never finished.
  const runBatch = (treeRoot, specs) => {
    const batchMs = Math.min(WORKFLOW_BATCH_TIMEOUT_MS, Math.max(0, deadline - Date.now()));
    if (batchMs < 4000) return [];
    const checkSeconds = Math.min(WORKFLOW_CHECK_TIMEOUT_SECONDS, Math.floor((batchMs - 3000) / 1000));
    try {
      if (nm) fs.symlinkSync(nm, path.join(treeRoot, 'node_modules'), 'dir');
    } catch { /* NODE_PATH still covers plain require() */ }
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'land-preflight-wf-'));
    try {
      const runnable = specs.filter((c) => fs.existsSync(path.join(treeRoot, c.file || c.args[0])));
      const script = runnable
        .map((c) => `( timeout ${checkSeconds} ${[c.cmd, ...c.args].join(' ')} >"${outDir}/${c.i}.out" 2>&1; echo $? >"${outDir}/${c.i}.rc" ) &`)
        .join('\n') + '\nwait\n';
      run('bash', ['-c', script], { cwd: treeRoot, env, encoding: 'utf8', timeout: batchMs });
      return runnable.map((c) => {
        let rc = null;
        let text = '';
        try { rc = fs.readFileSync(path.join(outDir, `${c.i}.rc`), 'utf8').trim(); } catch { /* never finished: fail open */ }
        try { text = fs.readFileSync(path.join(outDir, `${c.i}.out`), 'utf8'); } catch { /* no output */ }
        return { c, rc, text };
      });
    } finally {
      fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 5 });
    }
  };

  const needs = checks.flatMap((c) => c.needs || []);
  const judgeRoot = materializeTree(cwd, landedTip || tip, needs);
  if (!judgeRoot) return { status: 'skip', reason: 'could not materialize the landing tree' };
  try {
    // rc 0 = pass; anything but 1 (124 timeout, 127, crash, never finished) = could not judge: fail open.
    const failed = runBatch(judgeRoot, checks.map((c, i) => ({ ...c, i }))).filter((r) => r.rc === '1');
    if (failed.length === 0) return { status: 'clean' };
    // A check already red on base is not this branch's fault (land.yml judges new failures only).
    let newFailures = failed;
    const baseRoot = materializeTree(cwd, base, needs);
    if (baseRoot) {
      try {
        const redOnBase = new Set(runBatch(baseRoot, failed.map((r) => r.c)).filter((r) => r.rc === '1').map((r) => r.c.i));
        newFailures = failed.filter((r) => !redOnBase.has(r.c.i));
      } finally {
        fs.rmSync(baseRoot, { recursive: true, force: true, maxRetries: 5 });
      }
    }
    // The land regenerates what base's land-rebase.sh knows how to (read from base: that copy is what land.yml runs).
    const autoFixed = (c) => {
      if (!c.autoFixedBy) return false;
      const r = spawnSync('git', ['show', `${base}:${c.autoFixedBy.file}`], { cwd, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
      return r.status === 0 && r.stdout.includes(c.autoFixedBy.marker);
    };
    const warnings = newFailures.filter(({ c }) => autoFixed(c)).map(({ c }) => `${c.name} fails on the landing tree; land.yml regenerates it during the land (BRO-7150), so this push is not blocked. To keep the branch tidy: ${c.fix}.`);
    const problems = newFailures.filter(({ c }) => !autoFixed(c)).map(({ c, text }) => {
      const tail = text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-6).join(' | ').slice(0, 600);
      return `${c.name} fails on the landing tree (${c.fix}): ${tail}`;
    });
    if (problems.length) return { status: 'fail', problems, warnings };
    return { status: 'clean', reason: warnings.length ? 'only land-regenerated docs are stale' : 'failures also present on base', warnings };
  } finally {
    fs.rmSync(judgeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

// BRO-5657: a new top-level script whose test is collected but whose path is
// missing from test.yml on.push.paths was refused by land.yml (floor test in
// audit-toplevel-script-test-yml-coverage.test.mjs) about 45 minutes in. Cloud
// containers have no pre-push hook, so run the same audit here: the judged
// tree's own copy, compared with base so a gap already on main is not blamed.
export const TOPLEVEL_PUSH_PATH_RE = /^scripts\/[^/]+\.(js|mjs|cjs|ts|tsx)$|^scripts\/.+\.test\.(mjs|cjs|js|ts)$|^scripts\/lib\/(unit-test-collection|test-manifest)\.js$|^tests\/|^\.github\/workflows\/test\.yml$/;
const TOPLEVEL_AUDIT = 'scripts/audit-toplevel-script-test-yml-coverage.js';
// The audit reports each uncovered source once, under whichever test reaches it first,
// so key on the source alone (a reordered test or a renamed job must not look new).
const gapKey = (g) => (g.source && g.sourceCovered === false ? `src:${g.source}` : `${g.source || ''}|${g.test || ''}`);
/** -> gaps array, or null when the audit could not run / parse (fail open). */
function toplevelGaps(treeRoot, env) {
  if (!fs.existsSync(path.join(treeRoot, TOPLEVEL_AUDIT))) return null;
  const r = spawnSync('node', [TOPLEVEL_AUDIT, '--json'], { cwd: treeRoot, env, encoding: 'utf8', timeout: 25000 });
  if (r.status !== 0) return null;
  try {
    const gaps = JSON.parse(r.stdout).gaps;
    return Array.isArray(gaps) ? gaps : null;
  } catch {
    return null;
  }
}
/** -> { status: 'clean' | 'fail' | 'skip', problems?, reason? }. Fails open. */
export function checkToplevelPushPaths({ base, tip, cwd, landedTip = null, gapsFor = toplevelGaps }) {
  const diff = git(cwd, ['diff', '--name-only', '--no-renames', `${base}...${tip}`]);
  if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
  if (!out(diff).split('\n').some((f) => TOPLEVEL_PUSH_PATH_RE.test(f))) return { status: 'clean', reason: 'no top-level scripts, tests or test.yml changed' };
  const root = out(git(cwd, ['rev-parse', '--show-toplevel']));
  const nm = findNodeModules(root);
  const env = { ...process.env, NODE_PATH: [nm, process.env.NODE_PATH].filter(Boolean).join(path.delimiter) };
  const judgeRoot = materializeTree(cwd, landedTip || tip);
  if (!judgeRoot) return { status: 'skip', reason: 'could not materialize the landing tree' };
  try {
    if (nm) { try { fs.symlinkSync(nm, path.join(judgeRoot, 'node_modules'), 'dir'); } catch { /* NODE_PATH still covers require() */ } }
    const gaps = gapsFor(judgeRoot, env);
    if (gaps === null) return { status: 'skip', reason: 'toplevel push-path audit could not run' };
    if (gaps.length === 0) return { status: 'clean' };
    // Without a base verdict we cannot tell this branch's gaps from main's: fail open.
    const baseRoot = materializeTree(cwd, base);
    if (!baseRoot) return { status: 'skip', reason: 'could not materialize base' };
    let fresh;
    try {
      if (nm) { try { fs.symlinkSync(nm, path.join(baseRoot, 'node_modules'), 'dir'); } catch { /* as above */ } }
      const onBase = gapsFor(baseRoot, env);
      if (onBase === null) return { status: 'skip', reason: 'base audit could not run' };
      const known = new Set(onBase.map(gapKey));
      fresh = gaps.filter((g) => !known.has(gapKey(g)));
    } finally {
      fs.rmSync(baseRoot, { recursive: true, force: true, maxRetries: 5 });
    }
    const problems = [];
    for (const g of fresh) {
      for (const [file, covered] of [[g.source, g.sourceCovered], [g.test, g.testCovered]]) {
        if (file && covered === false) problems.push(`${file} is not in test.yml on.push.paths (land.yml refuses a push that adds it; the test is ${g.test}). Add this line under on.push.paths in .github/workflows/test.yml: - '${file}'`);
      }
    }
    return problems.length ? { status: 'fail', problems: [...new Set(problems)] } : { status: 'clean', reason: 'gaps also present on base' };
  } finally {
    fs.rmSync(judgeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

// BRO-5520: two session plans of 41 and 49 actions (the cap is 25) reached
// land.yml, which refused the first on tests/unit/pending-fix-plans.test.mjs
// about 40 minutes later. Same checks (scripts/lib/pending-fix-plan-checks.js)
// on the bro-* plans this branch adds or changes, read from the tree land would
// apply. The module loads only when a plan changed, and a load failure or a
// throw inside it is a SKIP, so the other checks never depend on it.
export const PENDING_PLAN_RE = /^data\/pending-fixes\/bro-[^/]+\.json$/;
// The checker and its dependencies must come from the same tree as the plan.
// Otherwise a branch adding an allowed script is refused by the hook's older
// allowlist (BRO-10044, incident BRO-10039). Include the checker's data tables.
export const PENDING_PLAN_DATA = [
  'data/venue-metros.json', 'data/uk-regional-venues.json',
  'data/au-regional-venues.json', 'data/awards.json',
  'data/west-end-venues.json', 'data/off-broadway-venues.json',
  'data/outlet-registry.json', 'data/auto-critic-aliases.json',
];

/** -> { status: 'clean' | 'pass' | 'fail' | 'skip', problems?, warnings?, reason? } */
export function checkPendingPlans({ base, tip, cwd, landedTip = null, load = null }) {
  // quotePath off: a non-ASCII name would otherwise print quoted and miss PENDING_PLAN_RE.
  const diff = git(cwd, ['-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', '--diff-filter=AM', `${base}...${tip}`, '--', 'data/pending-fixes']);
  if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
  const files = out(diff).split('\n').filter((f) => PENDING_PLAN_RE.test(f));
  if (files.length === 0) return { status: 'clean', reason: 'no bro-* plans changed' };
  let judgeRoot;
  try {
    if (!load) {
      judgeRoot = materializeTree(cwd, landedTip || tip, PENDING_PLAN_DATA);
      if (!judgeRoot) return { status: 'skip', reason: 'could not materialize the pending plan tree' };
    }
    const checks = load ? load() : requireFrom(judgeRoot, 'scripts/lib/pending-fix-plan-checks.js');
    const problems = [];
    const warnings = [];
    for (const f of files) {
      // The branch adds or changes f, so it is in the tree read (a main-side
      // delete of it would be a rebase conflict, and then tip is read).
      const shown = git(cwd, ['show', `${landedTip || tip}:${f}`]);
      if (!ok(shown)) {
        warnings.push(`${f}: could not be read to check it (${(shown.stderr || 'git show failed').trim().slice(0, 80)})`);
        continue;
      }
      let plan;
      try {
        plan = JSON.parse(shown.stdout);
      } catch (e) {
        problems.push(`${f}: not valid JSON (${String(e.message).slice(0, 80)})`);
        continue;
      }
      problems.push(...checks.pendingPlanProblems(f, plan));
      // BRO-5647: judged against the plan on base (null when the branch adds it).
      const onBase = git(cwd, ['show', `${base}:${f}`]);
      let basePlan = null;
      try { basePlan = ok(onBase) ? JSON.parse(onBase.stdout) : null; } catch { basePlan = null; }
      problems.push(...checks.finishedOnBranchProblems(f, basePlan, plan));
      const statusWarning = checks.planStatusWarning(f, plan);
      if (statusWarning) warnings.push(statusWarning);
    }
    return problems.length ? { status: 'fail', problems, warnings } : { status: 'pass', warnings };
  } catch (e) {
    return { status: 'skip', reason: `pending plan checks failed: ${String(e && e.message).slice(0, 120)}` };
  } finally {
    if (judgeRoot) fs.rmSync(judgeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function fetchBase(cwd) {
  const r = git(cwd, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '-q', 'origin', 'main'], { timeout: 20000 });
  return ok(r) ? null : r.timedOut ? 'fetch timed out' : `fetch failed: ${r.stderr.trim().slice(0, 120)}`;
}

/** Paths under tests/ (or the manifests) that differ from HEAD in the working tree, untracked included. */
function testTreeDirty(cwd) {
  // The audit reads the working tree (tests, manifests and workflows), so any of
  // those differing from HEAD means its verdict would not describe the pushed commit.
  const r = git(cwd, ['status', '--porcelain', '-z', '--untracked-files=all', '--', 'tests', 'scripts', '.github/workflows']);
  const entries = (r.stdout || '').split('\0').filter(Boolean); // no trim: the status column can start with a space
  const paths = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    paths.push(e.slice(3));
    if (e[0] === 'R' || e[0] === 'C') paths.push(entries[++i]); // -z: rename source follows as its own entry
  }
  return paths.filter((p) => TEST_FILE_RE.test(p) || isManifest(p) || p.startsWith('.github/workflows/'));
}

export function blockMessage({ target, rebase, tests, base, botOwned, staleRevert, manifests, workflows, pendingPlans, toplevel, claudeMd }) {
  const lines = [`LAND PREFLIGHT: land.yml would refuse this push to ${target}. Fix it on the branch and push again (about 30 minutes saved).`];
  if (rebase?.status === 'conflict') {
    lines.push(
      '',
      `1) The land rebase onto ${base} conflicts at commit "${rebase.commit}"` + (rebase.files.length ? ` in ${rebase.files.join(', ')}.` : '.'),
      '   land.yml runs a plain `git rebase origin/main`, which drops merge commits, so a conflict you resolved inside a merge of main comes back.',
      '   Fix (squash onto current main, in this order):',
      '     git fetch origin main && git merge origin/main      # resolve anything, commit',
      '     git diff origin/main --stat                         # must list ONLY your branch\'s files',
      '     git reset --soft origin/main && git commit -m "<one message for the whole change>"',
      `   If ${target} already exists on origin (an earlier push got through), push the squash to a NEW ref such as ${target}-2:`,
      '   the old ref holds the pre-squash tip, so a plain push is non-fast-forward, and never force-push it. This differs from',
      '   wait-for-land\'s "push the same ref" because the merge commit itself conflicts in land.yml\'s plain rebase.',
    );
  }
  if (tests?.status === 'fail') {
    lines.push('', `${rebase?.status === 'conflict' ? '2' : '1'}) Test registration (audit-orphan-tests / test-yml-manifest-paths would go red):`);
    for (const p of tests.problems) lines.push(`   - ${p}`);
  }
  if (manifests?.status === 'fail') {
    lines.push('', '* Test manifest order (test-manifest-integrity would go red after the land rebase):');
    for (const p of manifests.problems) lines.push(`   - ${p}`);
    lines.push('   Fix: git fetch origin main && git merge origin/main, then node -e "require(\'./scripts/lib/test-manifest.js\').sortManifestFile(\'<manifest>\')", commit, squash.');
  }
  if (workflows?.status === 'fail') {
    lines.push('', '* Workflow checks (CI would go red on these):');
    for (const p of workflows.problems) lines.push(`   - ${p}`);
  }
  if (toplevel?.status === 'fail') {
    lines.push('', '* Top-level script push paths (audit-toplevel-script-test-yml-coverage would go red):');
    for (const p of toplevel.problems) lines.push(`   - ${p}`);
  }
  if (pendingPlans?.status === 'fail') {
    lines.push('', '* Pending data plans (execute-approved-fix.js refuses these at apply time, and tests/unit/pending-fix-plans.test.mjs fails on them):');
    for (const p of pendingPlans.problems) lines.push(`   - ${p}`);
    lines.push('   Split an oversized plan by show (each show\'s actions together, in order) into <id>.json, <id>-b.json, ..., each with its own planId and, after the first, "afterPlan": the part before it.');
  }
  if (claudeMd?.status === 'fail') {
    lines.push('', '* CLAUDE.md size cap (the CI lint job would go red):');
    for (const p of claudeMd.problems) lines.push(`   - ${p}`);
  }
  if (staleRevert?.status === 'fail') {
    lines.push(
      '',
      `* This push reverts ${staleRevert.count} of the ${staleRevert.of} files it changes to an older main state`,
      `   (they match main as of ${staleRevert.matches}: ${staleRevert.sample.join(', ')}, ...).`,
      '   That is `git reset --soft origin/main` without merging origin/main first: the commit would REVERT',
      '   everything main gained since your branch point. Merge origin/main before git reset --soft, or rebuild it:',
      '     git fetch origin main && git checkout -B <branch> origin/main',
      '     git checkout <old-tip> -- <only your files> && git commit',
    );
  } else if (botOwned?.status === 'fail') {
    lines.push(
      '',
      `* This push rewrites ${botOwned.count} bot-owned data files (${botOwned.sample.join(', ')}, ...).`,
      '   That is the signature of `git reset --soft origin/main` after a merge that failed or never ran: the',
      '   commit would REVERT everything main gained since your branch point. Rebuild it from current main:',
      '     git fetch origin main && git checkout -B <branch> origin/main',
      '     git checkout <old-tip> -- <only your files> && git commit',
    );
  }
  lines.push(
    '',
    'This is not a land refusal: do not route around it with mcp__github__create_branch or a land.yml dispatch.',
    'If you are certain it is wrong, add `# NO-LAND-PREFLIGHT: <reason, 15+ chars>` to the push command (logged).',
  );
  return lines.join('\n');
}

function logEvent(cwd, entry) {
  try {
    const common = out(git(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
    if (!common) return;
    const file = path.join(path.dirname(common), '.claude', 'land-preflight.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch {
    /* logging never affects the verdict */
  }
}

/**
 * Judge one land push. -> { decision: 'allow' | 'block' | 'skip', message?, detail }
 * seams: { fetch: (cwd) => errString|null, preview, checkTests } for tests.
 */
export function judgeLand({ cwd, src, target, base = 'origin/main', fetch = true, checkTests = true, seams = {}, deadline = Infinity }) {
  const detail = { target, src, base };
  if (fetch) {
    const fe = (seams.fetch || fetchBase)(cwd);
    if (fe) detail.fetch = `${fe}; using cached ${base}`;
  }
  const rebase = (seams.preview || previewRebase)({ base, tip: src, cwd });
  detail.rebase = rebase;
  let tests = { status: 'skip', reason: 'not requested' };
  if (checkTests) tests = (seams.checkTests || checkTestRegistration)({ base, tip: src, cwd, landedTip: rebase.status === 'clean' ? rebase.tip : null });
  detail.tests = tests;
  const botOwned = (seams.checkBotOwned || checkBotOwnedRewrite)({ base, tip: src, cwd });
  detail.botOwned = botOwned;
  // Judged on what land would apply (the rebased tree), so an unmerged branch
  // that is merely behind main is not mistaken for a revert.
  const staleRevert = rebase.status === 'clean' && rebase.tip
    ? (seams.checkStaleRevert || checkStaleRevert)({ base, tip: rebase.tip, cwd })
    : { status: 'skip', reason: `rebase preview ${rebase.status}` };
  detail.staleRevert = staleRevert;
  const manifests = rebase.status === 'clean' && rebase.tip
    ? (seams.checkRebasedManifests || checkRebasedManifests)({ base, src, tip: rebase.tip, cwd })
    : { status: 'skip' };
  detail.manifests = manifests;
  const workflows = (seams.checkWorkflowChecks || checkWorkflowChecks)({ base, tip: src, cwd, landedTip: rebase.status === 'clean' ? rebase.tip : null, deadline });
  detail.workflows = workflows;
  const pendingPlans = (seams.checkPendingPlans || checkPendingPlans)({ base, tip: src, cwd, landedTip: rebase.status === 'clean' ? rebase.tip : null });
  detail.pendingPlans = pendingPlans;
  const toplevel = (seams.checkToplevelPushPaths || checkToplevelPushPaths)({ base, tip: src, cwd, landedTip: rebase.status === 'clean' ? rebase.tip : null });
  detail.toplevel = toplevel;
  const claudeMd = (seams.checkClaudeMdByteCap || checkClaudeMdByteCap)({ base, tip: src, cwd, landedTip: rebase.status === 'clean' ? rebase.tip : null });
  detail.claudeMd = claudeMd;
  // A conflicting rebase already gets the merge explanation in blockMessage, so only judge merges when it did not.
  const merges = rebase.status === 'conflict' ? { count: null, carrying: null, warnings: [] } : (seams.mergeCommitWarnings || mergeCommitWarnings)({ base, src, cwd });
  detail.merges = { count: merges.count, carrying: merges.carrying };
  const warnings = [...(tests.warnings || []), ...(workflows.warnings || []), ...(pendingPlans.warnings || []), ...(seams.retiredManifestWarnings || retiredManifestWarnings)({ base, src, cwd }), ...merges.warnings, ...(seams.thirdPartySkillWarnings || thirdPartySkillWarnings)({ base, src, cwd }).warnings];
  detail.warnings = warnings;
  if ([rebase.status === 'conflict', tests.status, botOwned.status, staleRevert.status, manifests.status, workflows.status, pendingPlans.status, toplevel.status, claudeMd.status].some((x) => x === true || x === 'fail')) {
    const message = blockMessage({ target, rebase, tests, base, botOwned, staleRevert, manifests, workflows, pendingPlans, toplevel, claudeMd });
    return { decision: 'block', message: warnings.length ? `${message}\n\nAlso: ${warnings.join('\n')}` : message, warnings, detail };
  }
  return { decision: rebase.status === 'skip' && tests.status === 'skip' ? 'skip' : 'allow', warnings, detail };
}

export const HEAD_MOVED_BLOCK_MESSAGE = 'land preflight refused this push before it ran (nothing was committed or pushed): a commit is made earlier in the same command, so the preflight cannot check the commit being pushed, and land.yml would judge it 20-30 minutes later instead of in seconds (BRO-7150). ' +
  'Run the commit as its own command, then push land/<name> in the next command. ' +
  'If you must keep them together, add `# NO-LAND-PREFLIGHT: <reason, 15+ chars>` to the command (logged).';
export const HEAD_MOVED_WARNING = 'this land push was NOT checked before it ran: a commit (or another HEAD move) runs earlier in the same command, so the preflight cannot see the commit being pushed, and the fast tests and rebase preview were skipped. land.yml still judges it, minutes later. Commit in one command and push land/<name> in the next, so the preflight checks it first.';

/**
 * BRO-10044: `git commit … && git push … land/x` used to be refused outright (69 of 130 sessions a week, and a
 * session-start rule against it only halved that), because a PreToolUse hook cannot see a commit that does not exist
 * yet. git's own pre-push hook can: it runs after the commit, with the exact sha. So when that hook is provably in
 * place, runHook leaves a ticket and lets the command start; scripts/hooks/pre-push then runs the full preflight
 * (review coverage included) on the real commit and refuses the push if it fails. Any doubt: refuse as before.
 */
export const AT_PUSH_MARKER = 'land-preflight-tickets'; // only a pre-push hook that looks for the ticket itself contains this
/** The line scripts/hooks/pre-push requires before it lets a ticketed push go: exit 0 alone proves nothing. */
export const AT_PUSH_CHECKED = 'land preflight: checked at push time';
export const AT_PUSH_NOTICE = 'this command commits and then pushes land/, so the preflight will check the new commit when `git push` runs (git pre-push hook, up to 5 minutes; give the Bash call a 600000 ms timeout or run it in the background). If it refuses, the commit is kept and nothing is pushed: fix it and push again.';
// Anything here could stop the pre-push hook from running, or push a commit it was not told about.
const AT_PUSH_UNSAFE_RE = /--no-v|hookspath|hooks\/|GIT_CONFIG|commit-tree|update-ref/i;
/** Earlier git commands that leave the checkout's own pre-push hook in place (checkout/switch/stash/reset --hard may swap it). */
function keepsHook({ sub, args }) {
  if (sub === 'commit' || sub === 'merge') return true;
  if (sub === 'reset') return !args.some((a) => /^--(h|me|k)/.test(a));
  // `git rebase <up> <branch>` and `git rebase --root <branch>` check out another branch: only the plain form is safe.
  if (sub === 'rebase') return args.filter((a) => !/^(-q|--quiet|--autostash)$/.test(a)).join(' ') === 'origin/main';
  return false;
}
// Settings the gates read. They are taken from the PreToolUse hook's environment, so the command cannot switch a gate off for itself.
const GATE_ENV_RE = /^(LAND_|SHIP_CHECK_|SKEPTIC_|REVIEW_|CLAUDE_CODE_REMOTE$)/;

/**
 * Where a deferred push's ticket lives: <this worktree's git dir>/land-preflight-tickets/land/<name>.json, plus a .lib
 * file naming the copy of this script that must judge it. scripts/hooks/pre-push builds the same path from the real ref,
 * so the ref must be literal: `land/$BR` would leave a ticket nobody finds. null for anything else.
 */
function ticketPath(root, ref) {
  const name = String(ref || '').replace(/^refs\/heads\//, '');
  if (!/^land\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(name) || name.includes('..')) return null;
  if (!ok(git(root, ['check-ref-format', `refs/heads/${name}`]))) return null;
  const dir = out(git(root, ['rev-parse', '--absolute-git-dir']));
  return dir ? path.join(dir, 'land-preflight-tickets', `${name}.json`) : null;
}
const libFile = (ticket) => ticket.replace(/\.json$/, '.lib');
function dropTicket(root, ref) {
  const file = ticketPath(root, ref);
  if (!file) return;
  for (const f of [file, libFile(file)]) try { fs.rmSync(f, { force: true }); } catch { /* unremovable: the push is checked again */ }
}

/** Will git's pre-push hook judge this push? -> { armed, reason } */
export function atPushArmed({ root, ref, command, push, env = process.env }) {
  const no = (reason) => ({ armed: false, reason });
  try {
    if (env.LAND_PREFLIGHT_AT_PUSH_DISABLE === '1') return no('LAND_PREFLIGHT_AT_PUSH_DISABLE=1');
    if (AT_PUSH_UNSAFE_RE.test(String(command))) return no('the command may skip git hooks');
    if (!ticketPath(root, ref)) return no('the pushed ref is not a literal land/ name');
    const swap = (push.headMoves || []).find((m) => !keepsHook(m));
    if (swap || !push.headMoves?.length) return no(`git ${swap?.sub || '?'} earlier in the command may swap the hook`);
    const dir = out(git(root, ['rev-parse', '--git-path', 'hooks'])); // honours core.hooksPath; relative to cwd
    const hook = dir && path.resolve(root, dir, 'pre-push');
    if (!hook || !fs.existsSync(hook)) return no('no git pre-push hook');
    fs.accessSync(hook, fs.constants.X_OK);
    if (!fs.readFileSync(hook, 'utf8').includes(AT_PUSH_MARKER)) return no('the pre-push hook predates push-time tickets');
    return { armed: true, reason: 'armed' };
  } catch (e) {
    return no(`not armed: ${e.message}`);
  }
}

/** Leave the ticket the pre-push hook looks for. -> true when written */
function writeTicket({ root, ref, command, transcriptPath, env }) {
  try {
    const file = ticketPath(root, ref);
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The hook runs THIS copy (the session's main checkout), never the branch's: a commit that breaks or edits the
    // branch's own copy must not decide its own push.
    fs.writeFileSync(libFile(file), fileURLToPath(import.meta.url));
    fs.writeFileSync(file, JSON.stringify({
      at: new Date().toISOString(), transcriptPath,
      noShipCheck: (String(command).match(/#\s*NO-SHIP-CHECK:[^\n]*/) || [])[0] || null,
      gateEnv: Object.fromEntries(Object.entries(env).filter(([k]) => GATE_ENV_RE.test(k))),
    }));
    return true;
  } catch {
    return false;
  }
}

/**
 * git pre-push entry, for a push that has a ticket (scripts/hooks/pre-push looks first). Throws when the ticket cannot
 * be read: the hook refuses a ticketed push that gets no verdict. The ticket stays until the next command that pushes
 * this ref: a retry inside the same command must not find it gone. Only the exact commit that passed skips a second run.
 */
export function runAtPush({ root, ref, oid, env = process.env, seams = {} }) {
  const file = ticketPath(root, ref);
  if (!file) throw new Error(`not a land/ ref: ${ref}`);
  const t = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (t.passedOid === oid) return { decision: 'allow', reason: 'this commit already passed', warnings: [] };
  for (const k of Object.keys(env)) if (GATE_ENV_RE.test(k)) delete env[k];
  Object.assign(env, t.gateEnv);
  const command = `git push origin ${oid}:refs/heads/${String(ref).replace(/^refs\/heads\//, '')}${t.noShipCheck ? `  ${t.noShipCheck}` : ''}`;
  const v = runHook({ command, cwd: root, env, seams, transcriptPath: t.transcriptPath, atPush: true });
  if (v.decision !== 'block') fs.writeFileSync(file, JSON.stringify({ ...t, passedOid: oid }));
  return v;
}

/** Directory a land push runs in, from its `cd` / `git -C` prefixes. */
function pushDir(cwd, p) {
  let dir = cwd;
  if (p.cdDir) dir = path.resolve(dir, p.cdDir);
  for (const c of p.gitC) dir = path.resolve(dir, c);
  return dir;
}

/**
 * Gated lines a push chained after a HEAD-moving command (`git add -A && git commit && git push …`) will
 * carry: the working tree against origin/main, plus untracked new files. The pushed commit does not exist yet,
 * so the normal range cannot be computed, and skipping it would let any chained commit-and-push evade the gate.
 */
function pendingGatedStats(root) {
  // Tracked changes: the shared helper (working tree against the merge base), so a chained push is sized exactly
  // like an unchained one; a branch behind main is not charged for what other sessions landed since.
  const stats = rc.gatedDiffStats(root, 'origin/main', 'WORKTREE');
  if (stats.error) return stats;
  const files = [...stats.files];
  let totalLines = stats.totalLines;
  const untracked = git(root, ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '--', 'src', 'scripts', '.github/workflows']);
  for (const f of ok(untracked) ? out(untracked).split('\n').filter(Boolean) : []) {
    if (!rc.GATED_PATH_RE.test(f)) continue;
    let n = 0;
    try {
      const full = path.join(root, f);
      // Bounded: a huge untracked file counts by size (about 40 bytes a line) instead of being read whole.
      const size = fs.statSync(full).size;
      n = size > 2_000_000 ? Math.ceil(size / 40) : fs.readFileSync(full, 'utf8').split('\n').length;
    } catch { /* unreadable: count nothing */ }
    files.push({ path: f, added: n, deleted: 0 });
    totalLines += n;
  }
  return { files, totalLines };
}

/**
 * BRO-5359: a cloud land push of real code needs a COMPLETE review first (Claude
 * review-panelist + an external reviewer after a real /ship-check). Run once per
 * command, independent of NO-LAND-PREFLIGHT (that bypass is for rebase/test-registry
 * refusals, not for skipping review). Fails open on any error or missing transcript.
 */
export function checkReviewCoverage({ command, cwd, targets, env = process.env, transcriptPath = null, seams = {} }) {
  if (!rc || env.CLAUDE_CODE_REMOTE !== 'true' || env.SHIP_CHECK_LAND_GATE_DISABLE === '1') return null;
  try {
    const events = seams.events !== undefined ? seams.events : transcriptPath && fs.existsSync(transcriptPath) ? rc.walkTranscript(transcriptPath) : null;
    let gatedLines = 0;
    let touchesSrc = false;
    let root = null;
    for (const t of targets) {
      const p = t.push;
      if (p.dirUnknown || (p.remote && p.remote !== 'origin')) continue;
      const top = git(pushDir(cwd, p), ['rev-parse', '--show-toplevel']);
      if (!ok(top)) continue;
      root = out(top);
      const stats = seams.stats || (p.headMovedBefore ? pendingGatedStats(root) : rc.gatedDiffStats(root, 'origin/main', t.src || 'HEAD'));
      if (!stats.error) {
        gatedLines = Math.max(gatedLines, stats.totalLines);
        if ((stats.files || []).some((f) => f.path.startsWith('src/'))) touchesSrc = true;
      }
    }
    const v = rc.landGateDecision({ command, events, gatedLines, budget: rc.GATE_LINE_BUDGET, touchesSrc, env });
    if (root && !seams.noLog) logEvent(root, { event: `review-coverage-${v.decision}`, reason: v.reason, gatedLines, target: (targets.find((t) => t.dst) || {}).dst || null });
    return { ...v, gatedLines, pending: targets.some((t) => t.push && t.push.headMovedBefore) };
  } catch {
    return null;
  }
}

/**
 * BRO-9330: the review ran (the land gate allowed on complete coverage) but no pushed commit
 * carries its Review-Receipt trailer, so land.yml records the landing as receipt=missing and
 * the card cannot show the review happened. Measured Dec 13-14: 9 project-thread landings
 * ended this way; recording a verdict and then squashing or re-committing drops the trailer
 * (review-coverage.mjs --record stamps only the HEAD it saw). Advisory (rule 19).
 */
export function receiptMissingWarning({ cov, root, src = 'HEAD', base = 'origin/main', seams = {} }) {
  try {
    // A commit made earlier in the same command is not visible yet: nothing to judge.
    if (!cov || cov.decision !== 'allow' || cov.pending || !/coverage complete/.test(cov.reason || '')) return null;
    let messages = seams.messages;
    if (!messages) {
      const lg = git(root, ['log', '--format=%B%x00', `${base}..${src}`]);
      if (!ok(lg)) return null; // fail open: an unreadable range is not a missing receipt
      messages = out(lg).split('\0');
    }
    // This target's own size (one push can name several refs); the shared verdict's max otherwise.
    let gatedLines = cov.gatedLines || 0;
    if (!seams.messages && rc) { const st = rc.gatedDiffStats(root, base, src); if (!st.error) gatedLines = st.totalLines; }
    const { evaluateReceipt } = require('./review-receipt.js');
    const r = evaluateReceipt({ gatedLines, messages });
    if (r.status !== 'missing' && r.status !== 'malformed') return null;
    return 'the review ran, but no pushed commit carries its Review-Receipt (squashing or re-committing after `review-coverage.mjs --record` drops it), '
      + 'so this landing will be recorded as unreviewed. Run `node scripts/lib/review-coverage.mjs --record` again (it stamps HEAD, message only), then push. (BRO-9330, advisory)';
  } catch {
    return null;
  }
}

/**
 * BRO-6083: advisory coordinator check. A land touching an area with a
 * coordinator card (scripts/lib/coordinator-registry.js) and no
 * COORDINATOR-ACK for the card's latest note gets a warning carrying that
 * note. Runs the pushed repo's own scripts/coordinator-check.js (absent on an
 * older tree: skipped). Never blocks; any failure is silent.
 */
export function coordinatorWarnings({ root, src, target, seams = {} }) {
  try {
    if (seams.coordinator) return seams.coordinator({ root, src, target }) || [];
    const script = path.join(root, 'scripts', 'coordinator-check.js');
    if (!fs.existsSync(script)) return [];
    const r = spawnSync(process.execPath, [script, '--land', '--json', '--base', 'origin/main', '--head', src, '--branch', target, '--cwd', root], { cwd: root, encoding: 'utf8', timeout: 20_000 });
    const v = JSON.parse(String(r.stdout || '').trim().split('\n').pop() || '{}');
    return v.message ? [v.message] : [];
  } catch {
    return [];
  }
}

/**
 * BRO-9138: advisory. land.yml's run-proof warning prints after the push, in a log no session reads (87% of judged lands
 * had no record, 12/10-12/29). Say it to the session instead. Never blocks; off with LAND_RUN_PROOF_DISABLED=true.
 */
export function runProofWarning({ root, src = 'HEAD', base = 'origin/main', env = process.env, run = spawnSync, budgetMs = 15000 }) {
  try {
    const cli = path.join(root, 'scripts', 'land-run-proof-check.js');
    if (budgetMs < 5000) return null; // earlier checks used the hook's time: never risk its own timeout for an advisory
    if (env.LAND_RUN_PROOF_DISABLED === 'true' || !fs.existsSync(cli)) return null;
    const r = run(process.execPath, [cli, '--session', `--base=${base}`, `--tip=${src}`], { cwd: root, encoding: 'utf8', timeout: Math.min(15000, budgetMs) });
    const text = r.status === 0 ? String(r.stdout || '').trim() : '';
    return text.startsWith('run proof (') ? text : null; // an older tree's CLI ignores --session and prints its log lines
  } catch { return null; }
}

/**
 * BRO-5730: advisory. Claude worker lands were refused ~24% of the time (10/28-11/02; Codex,
 * which runs the gauntlet first, ~7%), mostly by repo-wide test gates that
 * scripts/lib/land-local-check.js catches before the push. Look up that check's recorded verdict
 * for the pushed tip (scripts/lib/land-local-check-log.js, loaded from the working tree; an older
 * tree without it is skipped). -> { status, warning }:
 *   status: clean | new-failures | not-ready | skipped | none | no-code | unknown
 *   warning: text for the session, or null. Never blocks.
 */
export function localCheckWarning({ root, src, base = 'origin/main', seams = {} }) {
  try {
    const codeRe = rc && rc.GATED_PATH_RE;
    const changed = seams.changedFiles || out(git(root, ['diff', '--name-only', `${base}...${src}`])).split('\n').filter(Boolean);
    if (codeRe && !changed.some((f) => codeRe.test(f))) return { status: 'no-code', warning: null };
    const logFile = path.join(root, 'scripts', 'lib', 'land-local-check-log.js');
    if (!seams.latestVerdict && !fs.existsSync(logFile)) return { status: 'unknown', warning: null };
    const lib = seams.latestVerdict ? null : requireFrom(root, 'scripts/lib/land-local-check-log.js');
    const sha = out(git(root, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`]));
    const tree = out(git(root, ['rev-parse', '--verify', '--quiet', `${src}^{tree}`]));
    const rec = seams.latestVerdict ? seams.latestVerdict({ sha, tree }) : lib.latestVerdict({ sha, tree, file: lib.logPath(root) });
    const status = rec ? rec.verdict : 'none';
    if (status === 'clean') return { status, warning: null };
    const run = 'run `node scripts/lib/land-local-check.js` in the background (related tests plus repo-wide gates; 25 minute total cap) and push after it exits 0';
    const elapsed = Number.isFinite(rec?.durationMs) ? ` after ${(rec.durationMs / 60000).toFixed(1)} min` : '';
    const why = 'Most refused Claude worker lands fail on repo-wide test gates this check catches; each refusal costs a ~30 min land cycle.';
    const text = {
      none: `no land-local-check verdict for this tip (${sha.slice(0, 10)}). ${why} Before pushing, ${run}.`,
      'new-failures': `land-local-check found NEW failures on this tip (${sha.slice(0, 10)}); land.yml will very likely refuse it. Fix them, then ${run}.`,
      'not-ready': `land-local-check could not run on this tip (exit 3: uncommitted edits, a worktree without local data (run ./scripts/setup-local-data.sh --link-only), or no node_modules (run the ln -s it prints)). ${why} Fix that, then ${run}.`,
      skipped: `land-local-check gave up waiting for the container land-check mutex on this tip, so land.yml is the only check. ${why}`,
      'timed-out': `land-local-check exceeded its time budget${elapsed} on this tip; no complete verdict. Do not repeat the same local run; land.yml must run the full suite.`,
      interrupted: `land-local-check was interrupted${elapsed} on this tip; no complete verdict. Do not repeat the same local run; land.yml must run the full suite.`,
      running: `land-local-check is still running${elapsed} on this tip. Wait for its result; do not start another check.`,
    }[status];
    return { status, warning: text || null };
  } catch {
    return { status: 'unknown', warning: null };
  }
}

/**
 * BRO-7150: the land.yml unit tests that matter for this diff (scripts/lib/land-fast-tests.js:
 * every cheap repo-wide invariant test plus the tests that name a changed file), run on the
 * REBASED tip the land would put on main, with failures already red on main dropped. Each
 * refusal it catches here saves a 20-30 min land cycle. -> { status, message?, warning?, reason? }
 *   status: fail (blocks) | clean | skip (never blocks) | off
 * Fails open: a missing script (older tree), a timeout, a crash or unparsable output is a skip.
 * LAND_FAST_TESTS_DISABLE=1 turns it off; LAND_FAST_TESTS_ADVISORY=1 turns a fail into a warning.
 */
export const FAST_TESTS_PHASE_MS = 80000;
export function fastTestsPhaseBudget(elapsedMs) {
  return Math.max(0, Math.min(FAST_TESTS_PHASE_MS, Math.floor((240000 - elapsedMs - 40000) / 2)));
}
/**
 * BRO-8562 re-push guard: test files a refused land run named as "NEW failure on the branch (absent on
 * origin/main): <file>::<test>". land/close-gate-bro-8548 attempt 3 failed on the same 6 tests attempt 2 had
 * already named, because the fix for one other failure was pushed without re-running them. Pure parser.
 */
export function newFailureFilesFromLog(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(/NEW failure on the branch \(absent on origin\/main\): (\S+?)::/g)) {
    if (/\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx)$/.test(m[1]) && !m[1].startsWith('/') && !m[1].includes('..')) out.add(m[1]);
  }
  return [...out].sort();
}

/**
 * -> string[] of test files from the latest land.yml run of <branch> when that run was refused (conclusion
 * failure). Never throws and never blocks: no branch, no gh, no log, a non-land branch or a slow API -> [].
 * seams.gh(args) -> stdout string, for tests.
 */
export function priorRefusedLandRun({ branch, env = process.env, seams = {} }) {
  const none = { files: [], headSha: null, url: null };
  if (!branch || !/^land\/[\w./-]+$/.test(branch) || env.LAND_REPUSH_GUARD_DISABLE === '1') return none;
  const repo = env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  const gh = seams.gh || ((args) => {
    const r = spawnSync('gh', ['api', ...args], { encoding: 'utf8', timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) throw new Error(`gh api exited ${r.status}`);
    return r.stdout;
  });
  const deadline = Date.now() + (seams.budgetMs || 25000); // the whole lookup, not per call
  const ghb = (args) => { if (Date.now() > deadline) throw new Error('re-push guard budget spent'); return gh(args); };
  try {
    const runs = JSON.parse(ghb([`repos/${repo}/actions/workflows/land.yml/runs?branch=${encodeURIComponent(branch)}&per_page=5`]));
    // Newest finished run decides: a queued/running/cancelled newer run must not hide an earlier refusal.
    const run = (runs.workflow_runs || []).find((r) => r.status === 'completed' && r.conclusion && r.conclusion !== 'cancelled' && r.conclusion !== 'skipped');
    if (!run || run.conclusion !== 'failure') return none;
    const jobs = JSON.parse(ghb([`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`])).jobs || [];
    const files = new Set();
    for (const j of jobs.filter((x) => x.conclusion === 'failure')) {
      let log = '';
      try { log = ghb([`repos/${repo}/actions/jobs/${j.id}/logs`]); } catch { continue; }
      for (const f of newFailureFilesFromLog(log)) files.add(f);
    }
    return { files: [...files].sort(), headSha: run.head_sha || null, url: run.html_url || null };
  } catch {
    return none;
  }
}

export function priorRefusedLandFiles(opts) {
  return priorRefusedLandRun(opts).files;
}

/**
 * The pushed tip is the exact commit the latest finished land.yml run for this ref already refused: land.yml
 * starts no new run for an unchanged ref, so the push would wait on nothing. Fails open (null).
 */
export function identicalTipRefused({ branch, srcSha, env = process.env, seams = {} }) {
  if (!srcSha) return null;
  const r = priorRefusedLandRun({ branch, env, seams });
  if (!r.headSha || r.headSha !== srcSha) return null;
  // Only an unchanged ref starts no run: a ref that is gone from origin (deleted, or landed) is recreated by this push.
  const remote = seams.remoteTip ? seams.remoteTip(branch) : (() => {
    const o = spawnSync('git', ['ls-remote', 'origin', `refs/heads/${branch}`], { encoding: 'utf8', timeout: 15000 });
    return o.status === 0 ? String(o.stdout || '').split(/\s/)[0] : null;
  })();
  if (remote !== srcSha) return null;
  return `land preflight: this exact commit (${srcSha.slice(0, 10)}) was already refused in ${r.url || 'the last land.yml run for this ref'}; pushing it again starts no new run. Commit a fix first (if the refusal was infrastructure-only, LAND_REPUSH_GUARD_DISABLE=1 skips this check).${r.files.length ? ` Failing: ${r.files.slice(0, 5).join(', ')}.` : ''}`;
}

/**
 * BRO-9415: true when `file` is a source that land-fast-tests.js MIRRORED_SOURCES maps to a parity test
 * (one list, so a new generator is covered here for free). Fails open to false if that module is missing.
 */
export function isMirroredSource(file, sources) {
  let list = sources;
  if (!list) {
    try { list = require('./land-fast-tests.js').MIRRORED_SOURCES || []; } catch { list = []; }
  }
  return list.some(([re]) => re.test(file));
}

export function fastTestsCheck({ root, base = 'origin/main', rebase, env = process.env, seams = {}, phaseMs = FAST_TESTS_PHASE_MS, branch = null }) {
  if (env.LAND_FAST_TESTS_DISABLE === '1') return { status: 'off', reason: 'LAND_FAST_TESTS_DISABLE=1' };
  if (!rebase || rebase.status !== 'clean' || !rebase.tip) return { status: 'skip', reason: `rebase preview ${rebase ? rebase.status : 'missing'}` };
  if (phaseMs < 15000) return { status: 'skip', reason: 'hook time budget exhausted', warning: 'Fast tests skipped: the preflight time budget is nearly exhausted.' };
  try {
    const codeRe = rc && rc.GATED_PATH_RE;
    const baseSha = out(git(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`]));
    if (!baseSha) return { status: 'skip', reason: `cannot resolve ${base}` };
    const changed = seams.changedFiles || out(git(root, ['diff', '--name-only', `${baseSha}...${rebase.tip}`])).split('\n').filter(Boolean);
    // BRO-9415: a diff of only mirrored sources (.claude/commands, .claude/skills, ...) is not gated code, but
    // land.yml's parity test still refuses it when the committed copy was not regenerated (BRO-7729 again).
    if (codeRe && !changed.some((f) => codeRe.test(f) || isMirroredSource(f, seams.mirroredSources))) return { status: 'skip', reason: 'no gated code in the diff' };
    const script = path.join(root, 'scripts', 'lib', 'land-fast-tests.js');
    if (!seams.run && !fs.existsSync(script)) return { status: 'skip', reason: 'land-fast-tests.js not in this tree' };
    const tPrior = Date.now();
    const prior = seams.priorRefused ? seams.priorRefused({ branch, env }) : seams.run ? [] : priorRefusedLandFiles({ branch, env });
    // The gh lookup spends part of the hook's budget: take it off the test phases.
    phaseMs = Math.max(15000, phaseMs - (Date.now() - tPrior));
    const args = [script, 'run', '--base', baseSha, '--tip', rebase.tip, '--json', '--worktree', '--timeout-ms', String(phaseMs)];
    if (prior.length) args.push('--extra-tests', prior.join(','));
    // Two phases (tip, then a base re-check of the red files) plus worktree setup; the CLI bounds each phase itself.
    const r = (seams.run || spawnSync)(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 2 * phaseMs + 40000, maxBuffer: 16 * 1024 * 1024 });
    let res = null;
    try { res = JSON.parse(String(r.stdout || '').trim()); } catch { /* below */ }
    if (!res || !res.status) return { status: 'skip', reason: `land-fast-tests gave no verdict (exit ${r.status ?? r.signal ?? 'n/a'})` };
    const secs = Math.round((res.ms || 0) / 1000);
    if (res.status !== 'fail') return { status: res.status === 'clean' ? 'clean' : 'skip', reason: res.reason || null, ran: res.ran, secs };
    const list = (res.newFailures || []).slice(0, 8).map((f) => `  - ${f.gate}: ${f.file} :: ${f.name}`).join('\n');
    const more = (res.newFailures || []).length > 8 ? `\n  … and ${res.newFailures.length - 8} more` : '';
    const text = `land.yml would refuse this push: ${res.newFailures.length} test(s) fail on the rebased tip (${rebase.tip.slice(0, 10)}) that pass on ${base} (${res.ran} fast test file(s), ${secs}s):\n${list}${more}\n` +
      'Fix them and push again; each refusal in land.yml costs a 20-30 minute cycle. Re-run locally: ' +
      `node scripts/lib/land-fast-tests.js run --base ${base} --tip HEAD\n` +
      'If a failure is not yours (flaky, environment-only), bypass this push with `# NO-LAND-PREFLIGHT: <reason>`.';
    if (env.LAND_FAST_TESTS_ADVISORY === '1') return { status: 'clean', warning: `(advisory) ${text}`, ran: res.ran, secs };
    return { status: 'fail', message: text, newFailures: res.newFailures, ran: res.ran, secs };
  } catch (e) {
    return { status: 'skip', reason: `fast tests errored: ${e.message}` };
  }
}

/**
 * BRO-8539 (BRO-8524 retro): two of three land refusals were repo-wide guards a NEW file trips:
 * bare-node-test-guard (a file node's default `--test` discovery matches must load
 * refuse-under-bare-node-test.js first) and sibling-matchers-diacritics (a scripts/lib matcher must fold
 * diacritics). Both are INVARIANT_TESTS in land-fast-tests.js, but runHook skips fastTestsCheck when the
 * push is already refused, land-local-check passed the tip, the rebase is not clean, or the budget is spent,
 * so a new file reached land.yml unchecked (15+ min). This runs the two guards on their own, in about a
 * second, whenever the diff ADDS such a file. Real worktree (the bare-node guard needs `git ls-files`).
 * Fails open: a missing guard, spawn error, timeout or budget under 15s is a skip.
 * LAND_NEW_FILE_GUARDS_DISABLE=1 turns it off. -> { status: fail|clean|skip|off, message?, reason? }
 */
export const NEW_FILE_GUARDS = ['scripts/lib/bare-node-test-guard.test.mjs', 'tests/unit/sibling-matchers-diacritics.test.mjs'];
// Node's default `--test` discovery (same patterns as bare-node-test-guard.test.mjs NODE_DEFAULT_RE), minus test files themselves.
const NODE_DEFAULT_EXT = String.raw`\.[cm]?[jt]s$`;
const NODE_DEFAULT_RE = new RegExp(String.raw`(^|/)(test-[^/]*|[^/]*[-_]test|[^/]*\.test|test)` + NODE_DEFAULT_EXT + String.raw`|(^|/)test/.*` + NODE_DEFAULT_EXT);
export function isNewFileGuardTrigger(f) {
  if (/(^|\/)node_modules\//.test(f)) return false;
  if (/^scripts\/lib\/[^/]+\.js$/.test(f)) return true; // diacritics guard scans these
  return NODE_DEFAULT_RE.test(f) && !/\.test\.[cm]?[jt]s$/.test(f);
}
export function checkNewFileGuards({ root, base = 'origin/main', src = 'HEAD', rebase = null, env = process.env, seams = {}, budgetMs = 60000 }) {
  if (env.LAND_NEW_FILE_GUARDS_DISABLE === '1') return { status: 'off', reason: 'LAND_NEW_FILE_GUARDS_DISABLE=1' };
  if (!(budgetMs >= 15000)) return { status: 'skip', reason: 'hook time budget exhausted' };
  try {
    const diff = git(root, ['diff', '--diff-filter=A', '--name-only', '--no-renames', `${base}...${src}`]);
    if (!ok(diff)) return { status: 'skip', reason: 'diff vs base failed' };
    const added = out(diff).split('\n').filter(isNewFileGuardTrigger);
    if (!added.length) return { status: 'clean', reason: 'no new script or discoverable test-like file' };
    const sha = rebase && rebase.status === 'clean' && rebase.tip ? rebase.tip : out(git(root, ['rev-parse', '--verify', '--quiet', `${src}^{commit}`]));
    if (!sha) return { status: 'skip', reason: 'cannot resolve the pushed commit' };
    const { withBaseWorktree } = require('./land-local-check.js');
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'land-newfile-'));
    try {
      return withBaseWorktree(root, sha, path.join(parent, 'wt'), (wt) => {
        const guards = NEW_FILE_GUARDS.filter((g) => fs.existsSync(path.join(wt, g)));
        if (!guards.length) return { status: 'skip', reason: 'guard tests not in this tree' };
        const r = (seams.run || spawnSync)(process.execPath, ['--test', ...guards], { cwd: wt, encoding: 'utf8', timeout: Math.min(60000, budgetMs), maxBuffer: 16 * 1024 * 1024 });
        if (r.error || r.status === null) return { status: 'skip', reason: `guards did not finish (${r.error ? r.error.code || r.error.message : r.signal})` };
        if (r.status === 0) return { status: 'clean', ran: guards.length, added };
        const text = `${r.stdout || ''}\n${r.stderr || ''}`;
        const detail = text.split('\n').filter((l) => /^\s*(not ok|# Subtest|error:|\+|-|\s{2,}(?:message|expected|actual))/.test(l) || /\.(js|mjs|cjs|ts)\b.*(?:refuse|diacritic|fold|require|first)/i.test(l)).slice(0, 12).join('\n') || text.split('\n').slice(-12).join('\n');
        return {
          status: 'fail', ran: guards.length, added,
          message: `land.yml would refuse this push: it adds ${added.slice(0, 5).join(', ')}${added.length > 5 ? ', ...' : ''} and a repo-wide guard test fails on the landed tree (BRO-8539):\n${detail}\n` +
            'Fixes: a file node --test would discover (scripts/test-*.js, *-test.js, ...) must load ./lib/refuse-under-bare-node-test.js as its FIRST require (or be allowlisted in scripts/lib/bare-node-test-guard.test.mjs); a scripts/lib matcher must fold diacritics (foldDiacritics from title-match.js) before stripping non-alphanumerics.\n' +
            `Re-run: node --test ${NEW_FILE_GUARDS.join(' ')}\n` +
            'If it is not yours, bypass this push with `# NO-LAND-PREFLIGHT: <reason>`.',
        };
      });
    } finally {
      fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
    }
  } catch (e) {
    return { status: 'skip', reason: `new-file guards errored: ${e.message}` };
  }
}

/**
 * BRO-8107: land.yml's lint-workflows::live-data-lane refusal, run here first. 17 land runs
 * were refused there in ~25h (2026-11-22/23), each found 20-30 min into the land; the local
 * floor in merge-worktree-to-main.sh never sees a direct `git push … land/<name>` (cloud).
 * Same call as that floor: trace the branch's changed unit tests and refuse an undeclared
 * live one. Only exit 1 (an undeclared live test, confirmed by a complete trace) blocks; a
 * missing script, a crash, a timeout or an exhausted budget is a skip (land.yml still judges).
 * Reads the working tree, so the caller runs it only when HEAD is the pushed commit and clean.
 * LAND_LIVE_DATA_PREFLIGHT_DISABLE=1 turns it off. -> { status: fail|clean|skip|off, message?, reason? }
 */
/**
 * Tracked code with staged or unstaged changes (untracked ignored). data/ is
 * left out: test runs dirty bot ledgers there, and the trace judges reads, not
 * their content, so a dirty ledger does not change the verdict.
 */
export function trackedDirty(root) {
  const r = git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (!ok(r)) return ['(git status failed)'];
  return r.stdout.split('\n').filter(Boolean).filter((l) => !l.slice(3).startsWith('data/'));
}

export function liveDataLaneCheck({ root, base = 'origin/main', env = process.env, seams = {}, budgetMs }) {
  if (env.LAND_LIVE_DATA_PREFLIGHT_DISABLE === '1') return { status: 'off', reason: 'LAND_LIVE_DATA_PREFLIGHT_DISABLE=1' };
  if (!(budgetMs >= 20000)) return { status: 'skip', reason: 'hook time budget exhausted' };
  try {
    const script = path.join(root, 'scripts', 'live-data-lane.js');
    if (!seams.run && !(fs.existsSync(script) && fs.readFileSync(script, 'utf8').includes('--refuse-undeclared'))) return { status: 'skip', reason: 'live-data-lane.js --refuse-undeclared not in this tree' };
    const r = (seams.run || spawnSync)(process.execPath, [script, '--verify-changed', '--refuse-undeclared', `--base=${base}`], {
      cwd: root, encoding: 'utf8', timeout: budgetMs + 5000, maxBuffer: 16 * 1024 * 1024,
      // Per runner (node, then tsx): half each, so the pair stays inside the budget.
      env: { ...env, LIVE_DATA_LANE_TRACE_TIMEOUT_MS: String(Math.floor(budgetMs / 2)) },
    });
    // BRO-8420: every no-verdict path (trace timeout, crash, failed base diff, bulk change over the
    // limit) exits 0 with this line: it proves nothing, so it is a skip with the script's reason.
    const nv = r.status === 0 ? String(r.stdout || '').match(/NOT VERIFIED locally(?: \(reason: (.*)\); land\.yml)?/) : null;
    if (nv) {
      const why = (nv[1] || 'a trace run timed out').slice(0, 160);
      return { status: 'skip', reason: `not verified: ${why}`, warning: `live-data-lane preflight: not verified (${why}), so this push was not checked for undeclared live-data tests; land.yml will judge it. Re-run: node scripts/live-data-lane.js --verify-changed --refuse-undeclared --base=${base}` };
    }
    if (r.status === 0) return { status: 'clean' };
    if (r.status !== 1) return { status: 'skip', reason: `live-data-lane gave no verdict (exit ${r.status ?? r.signal ?? 'n/a'})` };
    const errors = String(r.stdout || '').split('\n').filter((l) => l.startsWith('::error::')).map((l) => `  - ${l.slice(9)}`);
    if (!errors.length) return { status: 'skip', reason: 'live-data-lane exited 1 without naming a test' };
    return {
      status: 'fail',
      message: `land.yml would refuse this push at lint-workflows::live-data-lane (BRO-8107):\n${errors.slice(0, 5).join('\n')}\n` +
        'Fix: point the test at a fixture (useShowsFixture from scripts/lib/shows-json-fixture.js), or add "// LIVE-DATA-LANE: <why>" to its first 40 lines. ' +
        `Re-run: node scripts/live-data-lane.js --verify-changed --refuse-undeclared --base=${base}\n` +
        'If the read is not yours, bypass this push with `# NO-LAND-PREFLIGHT: <reason>`.',
    };
  } catch (e) {
    return { status: 'skip', reason: `live-data-lane errored: ${e.message}` };
  }
}

/**
 * BRO-8293: a skipped live-data-lane check is silent, so a push that skipped it (dirty tree, pushed ref not
 * HEAD, budget, no verdict) reaches land.yml unchecked and costs hours when land.yml refuses it. Say so
 * at push time, with the reason and the manual command. Warning only, never a block. 'off' is a
 * deliberate disable and 'already refused' has a better answer, both stay silent; 'not verified'
 * already carries its own warning.
 */
export function liveDataLaneSkipWarning(ld, base = 'origin/main') {
  if (!ld || ld.status !== 'skip' || ld.warning) return null;
  if (ld.reason === 'already refused') return null;
  // This tree has no such script: the manual command below could not run here either.
  if (/not in this tree/.test(String(ld.reason || ''))) return null;
  const reason = String(ld.reason || '').trim().split('\n')[0].trim().slice(0, 120) || 'unknown';
  return `live-data-lane preflight skipped (${reason}): this push was NOT checked for undeclared live-data tests, so land.yml may refuse it. Run: node scripts/live-data-lane.js --verify-changed --refuse-undeclared --base=${base}`;
}

/**
 * BRO-7788: a checkout whose declared packages (next, cheerio) do not resolve cannot run the guard
 * tests, so land-fast-tests and the local checks skip or fail with MODULE_NOT_FOUND noise and the
 * real refusal only shows 10-25 min later in land.yml. Refuse before the push, with the fix.
 * Fails open: no package.json, neither package declared, no code in the diff, or any error other
 * than MODULE_NOT_FOUND is a skip. LAND_NODE_MODULES_ADVISORY=1 turns the fail into a warning.
 */
export const NODE_MODULES_PROBE = ['next', 'cheerio'];
export function nodeModulesCheck({ root, files = null, env = process.env, seams = {} }) {
  try {
    if (env.LAND_NODE_MODULES_DISABLE === '1') return { status: 'off', reason: 'LAND_NODE_MODULES_DISABLE=1' };
    if (files && !files.some((f) => /^(src|scripts|tests|\.github|\.claude)\/|^(package(-lock)?\.json|next\.config\.[cm]?js)$/.test(f))) return { status: 'skip', reason: 'no code in the diff' };
    const pkgPath = path.join(root, 'package.json');
    if (!fs.existsSync(pkgPath)) return { status: 'skip', reason: 'no package.json' };
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const declared = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const probe = NODE_MODULES_PROBE.filter((m) => m in declared);
    if (!probe.length) return { status: 'skip', reason: 'probe packages not declared' };
    const resolve = seams.resolve || ((m) => createRequire(pkgPath).resolve(`${m}/package.json`));
    const missing = [];
    for (const m of probe) {
      try { resolve(m); } catch (e) {
        if (e && e.code === 'MODULE_NOT_FOUND') missing.push(m);
        else if (e && e.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') { /* resolves, just not that subpath */ }
        else return { status: 'skip', reason: `resolve ${m} errored: ${e && e.code}` };
      }
    }
    if (!missing.length) return { status: 'clean' };
    const text = `land preflight: ${missing.join(', ')} cannot be resolved from ${root}. The guard tests would fail with MODULE_NOT_FOUND here and the real refusal would only show in land.yml 10-25 minutes later. ` +
      'Fix: npm ci (in a worktree under the main checkout it resolves the parent checkout node_modules; elsewhere link it: ln -sfn <main checkout>/node_modules node_modules), then push again. ' +
      'If this is deliberate, bypass this push with `# NO-LAND-PREFLIGHT: <reason of 15+ characters>`.';
    if (env.LAND_NODE_MODULES_ADVISORY === '1') return { status: 'clean', warning: `(advisory) ${text}` };
    return { status: 'fail', message: text, missing };
  } catch (e) {
    return { status: 'skip', reason: `node-modules check errored: ${e.message}` };
  }
}

/** PreToolUse hook entry: command string + session cwd -> verdict. */
export function runHook({ command, cwd, env = process.env, seams = {}, transcriptPath = null, atPush = false }) {
  const started = Date.now();
  const targets = landPushTargets(command);
  // BRO-10044: an earlier command's ticket (its settings, its NO-SHIP-CHECK) must never decide this push. Before every
  // return below, the kill switch included; only a deferral further down writes a new one.
  if (!atPush) for (const t of targets) {
    if (t.push.dirUnknown) continue;
    const top = git(pushDir(cwd, t.push), ['rev-parse', '--show-toplevel']);
    if (ok(top)) dropTicket(out(top), t.dst);
  }
  if (env.LAND_PREFLIGHT_DISABLE === '1') return { decision: 'skip', reason: 'LAND_PREFLIGHT_DISABLE=1' };
  if (targets.length === 0) return { decision: 'skip', reason: 'not a land push' };
  const cov = checkReviewCoverage({ command, cwd, targets, env, transcriptPath, seams });
  if (cov && cov.decision === 'block') return { decision: 'block', message: cov.message, warnings: [], results: [cov] };
  const results = [];
  for (const t of targets) {
    const p = t.push;
    if (p.dirUnknown) {
      results.push({ decision: 'skip', reason: 'push directory not determinable (pushd, cd ~/-/$VAR, --git-dir, GIT_DIR=)' });
      continue;
    }
    if (p.remote && p.remote !== 'origin') {
      results.push({ decision: 'skip', reason: `remote ${p.remote} is not origin` });
      continue;
    }
    const dir = pushDir(cwd, p);
    const top = git(dir, ['rev-parse', '--show-toplevel']);
    if (!ok(top)) {
      results.push({ decision: 'skip', reason: `not a git repo: ${dir}` });
      continue;
    }
    const root = out(top);
    const bypass = String(command).match(BYPASS_RE);
    // BRO-7353: `git commit -m "... <marker>" && git push origin HEAD:land/x` is
    // the common cloud shape and is otherwise skipped below (HEAD moves first).
    // Text-based, so best effort: a message read from a file or editor, or a
    // marker only after the first push, falls through to that skip.
    if (p.headMovedBefore && !bypass && hasSkipCiMarker(String(command).split(PUSH_WORD_RE)[0])) {
      logEvent(root, { event: 'block', target: t.dst, skipCi: 'fail-same-command' });
      results.push({ decision: 'block', message: skipCiMessage({ target: t.dst, sameCommand: true }), warnings: [] });
      continue;
    }
    // BRO-7150: the BRO-7349 warning below ran advisory for 2+ weeks and the shape kept coming
    // (56 of 136 logged land pushes, 2026-10-04..11-26); 5 of the 10 such pushes since 11-20 were then
    // refused 18-25 min into land.yml, e.g. BRO-7402 at lint-workflows::live-data-lane, which the
    // checks below catch in seconds. So when the earlier command CREATES the commit being pushed,
    // refuse before it runs (nothing has happened yet; splitting it costs one tool call).
    // checkout/switch/stash/pull/reset stay advisory. Off: LAND_PREFLIGHT_HEAD_MOVED_ADVISORY=1.
    // BRO-10044: when git's own pre-push hook will judge the new commit, let it start instead of refusing.
    if (p.tipMovedBefore && !bypass && env.LAND_PREFLIGHT_HEAD_MOVED_ADVISORY !== '1') {
      const armed = atPushArmed({ root, ref: t.dst, command, push: p, env });
      if (armed.armed && writeTicket({ root, ref: t.dst, command, transcriptPath, env })) {
        logEvent(root, { event: 'deferred', target: t.dst, reason: 'head-moved' });
        results.push({ decision: 'allow', reason: 'checked at push time', warnings: [AT_PUSH_NOTICE] });
        continue;
      }
      logEvent(root, { event: 'block', target: t.dst, reason: 'head-moved', atPush: armed.reason });
      results.push({ decision: 'block', message: HEAD_MOVED_BLOCK_MESSAGE, warnings: [] });
      continue;
    }
    if (p.headMovedBefore && !bypass) {
      // BRO-7349: 8 of 13 land pushes in one container skipped every check this way, and one went
      // to land.yml with a test this preflight would have caught. Say so (advisory, never blocks).
      const r = { decision: 'skip', reason: 'HEAD moves earlier in the same command; cannot judge the pushed commit', warnings: [HEAD_MOVED_WARNING] };
      logEvent(root, { event: 'skip', target: t.dst, reason: r.reason });
      results.push(r);
      continue;
    }
    if (bypass) {
      logEvent(root, { event: 'bypass', target: t.dst, reason: bypass[1].trim() });
      results.push({ decision: 'allow', reason: 'bypass' });
      continue;
    }
    // BRO-7788: unresolvable next/cheerio. After the bypass, before any judging.
    {
      const nmDiff = git(root, ['diff', '--name-only', `${seams.base || 'origin/main'}...${t.src || 'HEAD'}`]);
      const nmFiles = ok(nmDiff) ? out(nmDiff).split('\n').filter(Boolean) : null; // null: diff failed, so judge as code
      const nm = (seams.nodeModulesCheck || nodeModulesCheck)({ root, files: nmFiles, env, seams: seams.nodeModules || {} });
      if (nm.status === 'fail') {
        logEvent(root, { event: 'block', target: t.dst, reason: 'node-modules-unresolvable', missing: nm.missing });
        results.push({ decision: 'block', message: nm.message, warnings: [] });
        continue;
      }
      if (nm.warning) results.push({ decision: 'skip', reason: 'node-modules advisory', warnings: [nm.warning] });
    }
    // Check B reads the working tree, so it only runs when the tree is the
    // pushed commit for the paths it reads.
    const srcIsHead = out(git(root, ['rev-parse', '--verify', '--quiet', `${t.src || 'HEAD'}^{commit}`])) === out(git(root, ['rev-parse', 'HEAD']));
    const dirty = testTreeDirty(root);
    const checkTests = srcIsHead && dirty.length === 0;
    // seams.base: replay a past push against the main it saw (tests, BRO-7150 replays); always origin/main live.
    const base = seams.base || 'origin/main';
    const v = judgeLand({ cwd: root, src: t.src || 'HEAD', target: t.dst, base, checkTests, seams, deadline: started + 220000 });
    if (!checkTests) v.detail.tests = { status: 'skip', reason: srcIsHead ? `uncommitted test files: ${dirty.slice(0, 3).join(', ')}` : 'pushed ref is not HEAD' };
    // BRO-7353: runHook only, never judgeLand (see checkSkipCiTip).
    const skipCi = v.decision === 'block' ? { status: 'skip', reason: 'already refused' } : (seams.checkSkipCiTip || checkSkipCiTip)({ tip: t.src || 'HEAD', cwd: root });
    v.detail.skipCi = skipCi;
    if (skipCi.status === 'fail') { v.decision = 'block'; v.message = skipCiMessage({ target: t.dst }); }
    // BRO-8539: before lc/fast tests, so none of their skip paths can bypass it.
    const nf = v.decision === 'block' ? { status: 'skip', reason: 'already refused' }
      : (seams.checkNewFileGuards || checkNewFileGuards)({ root, base, src: t.src || 'HEAD', rebase: v.detail.rebase, env, seams: seams.newFileGuards || {}, budgetMs: Math.min(60000, 200000 - (Date.now() - started)) });
    v.detail.newFileGuards = nf;
    if (nf.status === 'fail') { v.decision = 'block'; v.message = nf.message; }
    // The pushed commit is the one the last land run refused: block before spending minutes on tests.
    if (v.decision !== 'block' && (seams.repushCheck || !process.env.NODE_TEST_CONTEXT)) {
      let rp = null;
      try {
        const srcSha = out(git(root, ['rev-parse', '--verify', '--quiet', `${t.src || 'HEAD'}^{commit}`]));
        rp = (seams.repushCheck || identicalTipRefused)({ branch: String(t.dst || '').replace(/^refs\/heads\//, ''), srcSha, env, seams: seams.repush || {} });
      } catch { /* fail open */ }
      if (rp) { v.decision = 'block'; v.message = rp; }
    }
    const lc = localCheckWarning({ root, src: t.src || 'HEAD', seams: seams.localCheck || {} });
    // BRO-7150: only when nothing above refused (a refusal is the faster answer) and the land would apply cleanly.
    const ft = v.decision === 'block' ? { status: 'skip', reason: 'already refused' }
      : lc.status === 'clean' ? { status: 'skip', reason: 'land-local-check already passed this tip' }
      : fastTestsCheck({ root, base, rebase: v.detail.rebase, env, seams: seams.fastTests || {}, phaseMs: fastTestsPhaseBudget(Date.now() - started), branch: String(t.dst || '').replace(/^refs\/heads\//, '') });
    v.detail.fastTests = ft;
    if (ft.status === 'fail') { v.decision = 'block'; v.message = ft.message; }
    if (ft.warning) v.warnings = [...(v.warnings || []), ft.warning];
    // BRO-8107: after the fast tests, in the hook time left. Ends by 205s from start, leaving
    // the coordinator warnings (<=20s) inside the wrapper's 260s.
    const ld = v.decision === 'block' ? { status: 'skip', reason: 'already refused' }
      : !checkTests ? { status: 'skip', reason: 'working tree is not the pushed commit' }
      : (seams.trackedDirty || trackedDirty)(root).length ? { status: 'skip', reason: 'uncommitted tracked changes: the trace would run them, not the pushed commit' }
      : liveDataLaneCheck({ root, base, env, seams: seams.liveDataLane || {}, budgetMs: 200000 - (Date.now() - started) });
    v.detail.liveDataLane = ld;
    if (ld.status === 'fail') { v.decision = 'block'; v.message = ld.message; }
    if (ld.warning) v.warnings = [...(v.warnings || []), ld.warning];
    const lw = liveDataLaneSkipWarning(ld, base);
    if (lw) v.warnings = [...(v.warnings || []), lw];
    logEvent(root, { event: v.decision, newFileGuards: nf.status, fastTests: ft.status, fastTestsSecs: ft.secs ?? null, liveDataLane: ld.status, liveDataLaneReason: ld.reason || null, target: t.dst, rebase: v.detail.rebase?.status, tests: v.detail.tests?.status, botOwned: v.detail.botOwned?.status, staleRevert: v.detail.staleRevert?.status, pendingPlans: v.detail.pendingPlans?.status, fetch: v.detail.fetch || null, skipReason: v.detail.rebase?.reason || null, localCheck: lc.status, skipCi: skipCi.status, mergesCarrying: v.detail.merges?.carrying?.length ?? null });
    if (v.decision !== 'block') {
      const rcw = (seams.receiptMissingWarning || receiptMissingWarning)({ cov, root, src: t.src || 'HEAD', base });
      if (rcw) v.warnings = [...(v.warnings || []), rcw];
      const cw = coordinatorWarnings({ root, src: t.src || 'HEAD', target: t.dst, seams });
      if (cw.length) v.warnings = [...(v.warnings || []), ...cw];
      if (lc.warning) v.warnings = [...(v.warnings || []), lc.warning];
      // BRO-7351: Stop-hook code changed with no recorded real-session replay (advisory, rule 19).
      const hw = (seams.hookReplayWarning || hookReplayWarning)({ root, src: t.src || 'HEAD', base });
      if (hw) v.warnings = [...(v.warnings || []), hw];
      // BRO-7370: big written-guidance change with no recorded trial session (advisory, rule 19).
      const rw = (seams.ruleTrialWarning || ruleTrialWarning)({ root, src: t.src || 'HEAD', base });
      if (rw) v.warnings = [...(v.warnings || []), rw];
      // BRO-8771: an existing test weakened or deleted with no `TEST-CHANGE:` reason line (advisory, rule 19).
      const tw = (seams.testWeakeningWarning || testWeakeningWarning)({ root, src: t.src || 'HEAD', base, env });
      if (tw) v.warnings = [...(v.warnings || []), tw];
      // BRO-9010: the weakened test is one a card's LOCKED VERIFY runs (advisory, rule 19).
      const lw2 = (seams.lockedVerifyWeakeningWarning || lockedVerifyWeakeningWarning)({ root, src: t.src || 'HEAD', base, env });
      if (lw2) v.warnings = [...(v.warnings || []), lw2];
      // BRO-9138: scripts, libs or workflows changed with no run record (advisory, rule 19).
      const rpw = (seams.runProofWarning || runProofWarning)({ root, src: t.src || 'HEAD', base, env, budgetMs: 230000 - (Date.now() - started) });
      if (rpw) v.warnings = [...(v.warnings || []), rpw];
    }
    results.push(v);
  }
  const blocked = results.filter((r) => r.decision === 'block');
  const warnings = [...new Set(results.flatMap((r) => r.warnings || []))];
  if (blocked.length) return { decision: 'block', message: blocked.map((b) => b.message).join('\n\n'), warnings, results };
  return { decision: results.some((r) => r.decision === 'allow') ? 'allow' : 'skip', warnings, results };
}

function main(argv) {
  if (argv.includes('--at-push')) {
    const val = (n) => (argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
    try {
      const v = runAtPush({ root: process.cwd(), ref: val('ref'), oid: val('oid') });
      for (const w of v.warnings || []) process.stderr.write(`land preflight warning: ${w}\n`);
      process.stderr.write(v.decision === 'block' ? `${v.message}\n` : `${AT_PUSH_CHECKED}\n`);
      return v.decision === 'block' ? 2 : 0;
    } catch (e) {
      process.stderr.write(`land-preflight --at-push: ${e && e.message}\n`);
      return 3; // unlike the other modes, never 0: this push was let start on the promise of a check
    }
  }
  if (argv.includes('--hook')) {
    let input = {};
    try {
      input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
    } catch {
      return 0;
    }
    const command = input?.tool_input?.command;
    if (!command) return 0;
    const v = runHook({ command, cwd: input.cwd || process.cwd(), transcriptPath: input.transcript_path || null });
    if (v.decision === 'block') {
      process.stderr.write(v.message + '\n');
      return 2;
    }
    // Warnings never block (exit 0). Stderr on exit 0 is not shown to the
    // session, so they go to stdout as PreToolUse additionalContext
    // (BRO-6083); the wrapper passes stdout through.
    const warnings = v.warnings || [];
    if (warnings.length) {
      const additionalContext = warnings.map((w) => `land preflight warning: ${w}`).join('\n\n');
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext } }) + '\n');
    }
    return 0;
  }
  const arg = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : dflt;
  };
  const cwd = path.resolve(arg('--cwd', process.cwd()));
  const tip = arg('--tip', 'HEAD');
  const base = arg('--base', 'origin/main');
  const v = judgeLand({ cwd, src: tip, target: arg('--target', `land/(${tip})`), base, fetch: !argv.includes('--no-fetch'), checkTests: !argv.includes('--no-tests') });
  if (argv.includes('--json')) process.stdout.write(JSON.stringify(v, null, 2) + '\n');
  else if (v.decision === 'block') process.stderr.write(v.message + '\n');
  else {
    for (const w of v.warnings || []) process.stderr.write(`land preflight warning: ${w}\n`);
    process.stdout.write(`land preflight: ${v.decision} (rebase ${v.detail.rebase.status}${v.detail.rebase.reason ? `: ${v.detail.rebase.reason}` : ''}; tests ${v.detail.tests.status}${v.detail.tests.reason ? `: ${v.detail.tests.reason}` : ''})\n`);
  }
  return v.decision === 'block' ? 3 : 0; // 3, not 1: a crash on load also exits 1
}

if (isMainModule(import.meta.url)) {
  try {
    createRequire(import.meta.url)('./exit-flushed.js').exitFlushed(main(process.argv.slice(2)));
  } catch (e) {
    // Fail open: an infrastructure error must never wedge a push.
    process.stderr.write(`land-preflight: internal error, not blocking: ${e && e.message}\n`);
    process.exit(0);
  }
}
