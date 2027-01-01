#!/usr/bin/env node
/**
 * autonomous-merge.js — CI-side merge/revert executor for the autonomous
 * nightly loop (Sprint 3: S3-T1 merge, S3-T2 oscillation breaker, S3-T3
 * revert). Invoked by .github/workflows/autonomous-merge.yml via
 * workflow_dispatch — this is the ONLY place a branch the loop produced
 * reaches main; the Mac Studio executor only ever pushes `auto/*` branches.
 *
 *   node scripts/autonomous-merge.js --card <notion-id> --branch <name> --action approve|revert
 *
 * approve: oscillation check (git history on main, NOT the ledger — see
 *   scripts/lib/autonomous-merge-core.js) → staleness refusal → hand the
 *   branch to scripts/lib/land-branch.js (BRO-3873: the ONE landing actor,
 *   shared with the hand-landing CLI scripts/land.js), which in a throwaway
 *   detached worktree rebases it onto origin/main → re-runs tsc + colocated
 *   tests + the card's checkableDone (fetched from a Notion comment — the
 *   executor's own ledger is Mac-Studio-local, unreachable from GitHub
 *   Actions) → eligibility gate on the REBASED diff → stamps the trailers →
 *   fast-forward push via scripts/lib/push-with-retry.sh → proves ancestry.
 *   Then Auto=merged, Status=Done, evidence on the card. ANY failure strips
 *   the approval (Auto→needs-approval, scripts/lib/autonomous-state.js
 *   merge.reverify-fail) — a fresh tap is required to try again; the branch
 *   itself is left untouched.
 *
 *   Re-verification is re-run (rebase + gate + checks) on EVERY landing
 *   attempt, not just the first — this repo pushes to main constantly from
 *   ~200 other workflows, so a fast-forward race is common, not theoretical
 *   (ship-check finding). The autonomous-merge.yml concurrency group is a
 *   single GLOBAL key (not per-card) so two cards' merges never run at the
 *   same time either — the remaining race is only against the rest of main's
 *   traffic, which landBranch's bounded retry re-verifies against each time.
 *
 * revert: only legal from Auto=merged. Locates the merge commit via its
 *   "Auto-merge-card: <id>" trailer and reverts the FULL range back to the
 *   "Auto-merge-base: <sha>" trailer stamped alongside it (a branch can carry
 *   more than one commit — reverting only the last one would silently leave
 *   earlier commits on main). Pushes, reopens the card.
 *
 * Tier-2 (Sprint 4, S4-T4): a data card's branch lives on a PRIVATE repo's
 * origin (~broadway-scorecard-data or broadway-review-texts), never on this
 * repo's — attemptDataCard() (scripts/autonomous-run.js) pushes there, not
 * here. approve()/revert() detect this by fetching the branch's Notion
 * evidence comment FIRST (before touching any git state) and checking for
 * evidence.repoKey — set only by the Tier-2 executor
 * (scripts/lib/autonomous-notion-evidence.js) — then delegate to
 * approveDataCard()/revertDataCard() below, which clone the private repo
 * fresh (REVIEW_TEXTS_TOKEN — the same PAT push-core-data/push-review-texts
 * already use for both private repos) and run the identical
 * rebase→gate→verify→ff-merge→push shape as the Tier-1 path, just scoped to
 * that clone instead of this repo's checkout. review-texts merges dispatch
 * "Rebuild Reviews (Fast)" afterward so the change actually reaches
 * reviews.json/the live site.
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { execFileSync, spawnSync } = require('child_process');

const { hasHelpFlag } = require('./lib/cli-help.js');
const { transition } = require('./lib/autonomous-state.js');
const { isDiffAllowed, isCodeDiffAllowed, isDataRepoDiffAllowed } = require('./lib/autonomous-eligibility.js');
const { runSafeChecks, checksEnv, tierOf, decideChecks } = require('./lib/autonomous-checks.js');
const { isSafeCheckCommand } = require('./lib/autonomous-triage-core.js');
const { latestEvidenceForBranch } = require('./lib/autonomous-notion-evidence.js');
const { verifierArgvFor } = require('./lib/autonomous-data-verify.js');
const { showIdsFromReviewTextsDiff } = require('./lib/autonomous-data-workdir.js');
const {
  BASE_TRAILER_PREFIX, oscillationTrailerFor, stripTrailers, parseBaseTrailer, shouldEscalateOscillation,
  buildEscalationNote, buildMergeOutcomeNote, buildReverifyFailNote, buildRevertOutcomeNote, stalenessRefusal,
} = require('./lib/autonomous-merge-core.js');
const { countPriorMergesInHistory } = require('./lib/check-merge-history.js');
// BRO-3873: the git half of approve() (fetch → isolated worktree → rebase →
// checks → ff push → ancestry proof) is the ONE landing actor shared with the
// hand-landing CLI (scripts/land.js). This file keeps only what is card-
// specific around it: evidence, oscillation, staleness, trailer stamping,
// card transitions.
const { landBranch, defaultPushMain: pushOnce } = require('./lib/land-branch.js');

const REPO = path.join(__dirname, '..');
// Tier-2's deterministic verifiers reuse the shared per-check wall clock —
// one definition (scripts/lib/autonomous-checks.js), never a second literal.
const { CHECK_TIMEOUT_MS } = require('./lib/autonomous-checks.js');
const MAX_MERGE_ATTEMPTS = 2;
// notion-brain.js's close-time verify refusal (task #1003) — handled, never fatal.
const { CLOSE_REFUSED_EXIT_CODE: CLOSE_VERIFY_REFUSED_EXIT } = require('./lib/close-time-verify.js');

const USAGE = `autonomous-merge.js — CI-side merge/revert executor for the autonomous nightly loop.

Usage:
  node scripts/autonomous-merge.js --card <notion-id> --branch <name> --action approve
  node scripts/autonomous-merge.js --card <notion-id> --branch <name> --action revert

  --help, -h    print this usage and exit — no gh/git calls, no writes

Invoked by .github/workflows/autonomous-merge.yml via workflow_dispatch.
approve: rebase the branch onto origin/main, re-verify, then fast-forward-merge to main.
revert: locate the merge commit for the card and revert the full range back to main.`;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (t.startsWith('--')) { a[t.slice(2)] = argv[i + 1]; i++; }
  }
  return a;
}

function git(args, opts = {}) {
  return execFileSync('git', args, { cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

function gitOrNull(args, opts = {}) {
  try { return git(args, opts); } catch { return null; }
}

/**
 * Every tracked path with uncommitted changes in `repo`, as repo-relative paths.
 * Reported before a forced checkout so the discard is never silent.
 */
function dirtyTrackedPaths(repo = REPO) {
  const out = gitOrNull(['status', '--porcelain', '--untracked-files=no'], { cwd: repo }) || '';
  return out.split('\n')
    .map((l) => l.slice(3).trim())
    .filter(Boolean);
}

/**
 * The ONLY way this file may run `git checkout` to move HEAD.
 *
 * WHY IT FORCES: this script runs in CI *after* two steps that both dirty TRACKED
 * files, and an ordinary `git checkout` refuses rather than proceeding:
 *
 *   1. .github/actions/checkout-core-data ends with
 *      `cp -f /tmp/core-data-checkout/*.json data/`. If any shipped private-
 *      core-data file were ALSO tracked here while still gitignored, this
 *      would dirty it on every run — the original trigger for run
 *      32086045215 (below) was data/outlet-registry.json in exactly that
 *      state. BRO-1084 moved outlet-registry.json to public-repo-tracked
 *      AND out of checkout-core-data's copy step entirely, so it can't
 *      recur for that file specifically — but the general hazard (some
 *      OTHER core-data file ending up both tracked and gitignored) is what
 *      scripts/lib/tracked-and-ignored-guard.js exists to catch (task
 *      #1759), and this force-checkout still guards against it recurring.
 *   2. the re-verify itself runs `next build`, whose `prebuild` regenerates seven
 *      more tracked files from that same private data: data/slug-redirects.json,
 *      data/gold-lists-computed.json, data/blog-reviews-for-scoring.json,
 *      public/data/{mobile-shows,search-shows}.json,
 *      src/config/outlet-logos-generated.json and public/brand-tokens.json.
 *
 * (1) killed run 32086045215 at the very first checkout — "Your local changes to
 * the following files would be overwritten by checkout" — and because
 * autonomous-merge.yml is the only path a branch has to main, that one file
 * blocked EVERY agent PR rather than one. Four sat green and unmerged for a day.
 * (2) is the same failure one step later and was never reached, so fixing only (1)
 * would have moved the outage rather than ended it (adversarial review, 2026-08-17).
 *
 * WHY FORCING IS SAFE, NOT LOSSY. Everything it can discard is regenerable and
 * unmergeable:
 *   - `data/` is in EXCLUDED_PREFIXES for Tier-1 and TIER3_EXCLUDED_PREFIXES for
 *     Tier-3 (autonomous-eligibility.js), and exclusions are checked BEFORE the
 *     allow-lists, so a diff touching data/ is refused long before it could merge.
 *   - the prebuild outputs are derived artifacts, rebuilt by the next build.
 *   - UNTRACKED files are never touched by `checkout -f`, so the private repo's
 *     shows.json / reviews.json / audience-buzz.json survive for the re-verify.
 * Nothing this script pushes can depend on the discarded bytes.
 *
 * The discard is logged, never silent — a fix that quietly throws files away is how
 * the next person loses a day.
 *
 * OUTSIDE CI IT REFUSES INSTEAD OF FORCING. In CI the checkout is disposable; on a
 * developer's machine `-f` would destroy real uncommitted work. Rather than trust
 * that nobody runs this by hand, the force is gated on GITHUB_ACTIONS and a local
 * run with a dirty tracked tree stops with an explanation.
 *
 * `opts.cwd` pointing anywhere other than this repo means approveDataCard()'s flat
 * mkdtemp clone of a private data repo: checkout-core-data never touched it, it has
 * no data/ directory, and forcing there could discard the very rebased data being
 * merged. The discriminator is repo IDENTITY, not "was a cwd passed" — keying off
 * the mere presence of opts.cwd is a footgun, since a future caller passing
 * `{ cwd: REPO }` would silently lose the guard.
 */
function gitCheckout(args, opts = {}) {
  const target = path.resolve(opts.cwd || REPO);
  if (target !== path.resolve(REPO)) return git(['checkout', ...args], opts);

  // Kill switch, same idiom as DEPLOY_GATE_DISABLED / CMUX_AUTH_PREFLIGHT_DISABLED.
  // This sits on the only path to main, so an operator needs a way back at 2am
  // without waiting for a code deploy. Disabling restores the previous behaviour,
  // which fails loudly at the checkout rather than doing anything clever.
  const disabled = process.env.AUTONOMOUS_MERGE_FORCE_CHECKOUT_DISABLED === '1';
  const dirty = dirtyTrackedPaths(target);

  if (dirty.length && !disabled) {
    if (!process.env.GITHUB_ACTIONS) {
      throw new Error(
        `refusing to force a checkout over ${dirty.length} modified tracked file(s) outside CI: `
        + `${dirty.slice(0, 5).join(', ')}${dirty.length > 5 ? ', …' : ''}. `
        + 'In CI these are core-data copies and prebuild artifacts and are safe to discard; '
        + 'on a working machine they may be real edits. Commit or stash them, or set '
        + 'AUTONOMOUS_MERGE_FORCE_CHECKOUT_DISABLED=1 to use a plain checkout.'
      );
    }
    console.error(`[merge] discarding ${dirty.length} regenerated tracked file(s) so the checkout can proceed: ${dirty.join(', ')}`);
  }

  const force = dirty.length > 0 && !disabled;
  return git(['checkout', ...(force ? ['-f'] : []), ...args], opts);
}


// Tier-2 (Sprint 4): a data card's branch lives on one of these private
// repos' own origin, never this repo's. Same repoKey vocabulary as
// scripts/lib/autonomous-eligibility.js DATA_CLASS_REPO.
const DATA_REPO_URLS = {
  'scorecard-data': 'https://github.com/thomaspryor/broadway-scorecard-data.git',
  'review-texts': 'https://github.com/thomaspryor/broadway-review-texts.git',
};

// Fresh clone per merge attempt (no local-checkout reuse across CI runs) —
// this is a one-shot workflow job, and a stale cached clone risks rebasing
// against an out-of-date origin/main for a repo other workflows commit to
// every ~30min. Mirrors the token-embed-in-remote-url pattern push-core-data
// and mirror-data-to-gitlab.yml already use for these same two repos.
// Redacts an embedded PAT out of an error message before it reaches a log or
// a Notion outcome note. Node's execFileSync puts the FULL argv (including a
// literal token in a clone/remote-set-url URL) into err.message on failure —
// confirmed live (ship-check finding, 2026-07-14): "Command failed: git
// clone https://x-access-token:<TOKEN>@github.com/..." — git's own stderr on
// an auth failure can also embed the credentialed URL. Applied at every exit
// point that could carry a raw error (the top-level fatal handler, and any
// Notion outcome note built from a caught error), not just inside
// cloneDataRepo, since the token stays live on the clone's remote for the
// rest of the run (fetch/push errors can surface it too).
function redactSecrets(text) {
  const token = process.env.REVIEW_TEXTS_TOKEN;
  const s = String(text == null ? '' : text);
  return token ? s.split(token).join('***REDACTED***') : s;
}

function cloneDataRepo(repoKey, token) {
  const url = DATA_REPO_URLS[repoKey];
  if (!url) throw new Error(`cloneDataRepo: unknown repoKey "${repoKey}"`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `auto-merge-data-${repoKey}-`));
  const authedUrl = url.replace('https://', `https://x-access-token:${token}@`);
  try {
    // --filter=blob:none (partial clone): keeps the FULL commit graph — the
    // oscillation breaker (countPriorMerges) greps origin/main history for a
    // trailer and would go blind past a shallow --depth cutoff — while
    // deferring file *content* fetch to on-demand. review-texts is a 39k-file
    // private repo; a plain full clone hung past a 2-minute timeout live
    // (ship-check finding), where a blob:none clone of the same repo
    // completed in ~40s with identical history depth.
    execFileSync('git', ['clone', '--filter=blob:none', authedUrl, dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    throw new Error(redactSecrets(err.message));
  }
  git(['remote', 'set-url', 'origin', authedUrl], { cwd: dir });
  // A fresh clone has no committer identity — `git rebase` needs one even on
  // a clean fast-forward replay (no conflicts), unlike a plain checkout.
  // Caught live-fire (2026-07-14): the first real dispatch failed re-verify
  // with "Committer identity unknown" before ever reaching the merge step.
  git(['config', 'user.name', 'github-actions[bot]'], { cwd: dir });
  git(['config', 'user.email', 'github-actions[bot]@users.noreply.github.com'], { cwd: dir });
  return dir;
}

function dispatchRebuildFast(cardId) {
  try {
    execFileSync('gh', ['workflow', 'run', 'Rebuild Reviews (Fast)', '-f', `reason=autonomous data-card merge ${cardId}`], { stdio: ['ignore', 'pipe', 'pipe'] });
    console.log('[merge] dispatched Rebuild Reviews (Fast)');
  } catch (err) {
    console.error(`[merge] WARN could not dispatch Rebuild Reviews (Fast): ${String(err.message).slice(0, 200)}`);
  }
}

function notionBrain(args) {
  const out = execFileSync('node', [path.join(__dirname, 'notion-brain.js'), ...args], {
    cwd: REPO, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: process.env,
  });
  return JSON.parse(out);
}

function notionUpdate(id, flags) {
  // No file-list attribution to pass: close-time verify (task #1003) reads the
  // card's OWN acceptance command out of the dispatch ledger, so it works the
  // same whether the merge has been pushed or not.
  execFileSync('node', [path.join(__dirname, 'notion-brain.js'), 'update', id, ...flags], {
    cwd: REPO, stdio: ['ignore', 'ignore', 'inherit'], env: process.env,
  });
}

// The code is ALREADY merged and pushed by the time we get here. If close-time
// verify refuses the Done write (exit 5 — this card's own acceptance command
// fails on origin/main), crashing would leave git and Notion permanently out
// of sync: merged code, and a card still claiming to be mid-flight with no
// record of why. Retry the SAME update minus `--status Done`, so the outcome
// note and Auto=merged still land and the card stays open on purpose
// (ship-check P0).
function notionUpdateAfterMerge(id, flags) {
  try {
    notionUpdate(id, flags);
    return true;
  } catch (err) {
    if (err && err.status === CLOSE_VERIFY_REFUSED_EXIT) {
      console.error(`[merge] card ${id} NOT closed: close-time verify refused it (this card's own acceptance command fails on origin/main). Code IS merged; leaving the card open.`);
      const withoutDone = [];
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] === '--status') { i++; continue; }
        withoutDone.push(flags[i]);
      }
      try {
        notionUpdate(id, [...withoutDone, '--force', 'close-time verify refused Done; recording merge outcome only']);
      } catch (e2) {
        console.error(`[merge] follow-up card update ALSO failed for ${id}: ${String(e2.message).slice(0, 200)}`);
      }
      return false;
    }
    throw err;
  }
}

function httpsJson(method, hostname, apiPath, headers, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request({
      hostname, path: apiPath, method,
      headers: { ...headers, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) },
      timeout: 15000,
    }, res => {
      let out = '';
      res.on('data', c => out += c);
      res.on('error', () => resolve({ status: 0, json: null }));
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(out) }); } catch { resolve({ status: res.statusCode, json: null }); } });
    });
    req.on('error', () => resolve({ status: 0, json: null }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, json: null }); });
    if (data) req.write(data);
    req.end();
  });
}

// Paginated: a long-lived card can accumulate more than one page of comments
// (100/page) across retries and nights — stopping at page 1 would silently
// miss the real evidence and fall back to a weaker re-verify (ship-check).
// Hard cap of 10 pages (1000 comments) as a runaway backstop.
async function fetchEvidenceForBranch(cardId, branch) {
  const notionKey = process.env.NOTION_API_KEY;
  if (!notionKey) return null;
  const all = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    const qs = `block_id=${encodeURIComponent(cardId)}&page_size=100${cursor ? `&start_cursor=${encodeURIComponent(cursor)}` : ''}`;
    const res = await httpsJson('GET', 'api.notion.com', `/v1/comments?${qs}`,
      { Authorization: `Bearer ${notionKey}`, 'Notion-Version': '2022-06-28' });
    if (res.status !== 200 || !res.json || !Array.isArray(res.json.results)) break;
    all.push(...res.json.results);
    if (!res.json.has_more || !res.json.next_cursor) break;
    cursor = res.json.next_cursor;
  }
  if (!all.length) return null;
  return latestEvidenceForBranch(all, branch);
}

// Rule 17: transactional only, direct POST to one explicit owner address —
// never a broadcast/audience endpoint. Fail-soft: never crashes the merge run.
async function sendEscalationEmail(subject, text) {
  const apiKey = process.env.RESEND_API_KEY;
  const to = process.env.OWNER_EMAIL;
  if (!apiKey || !to) { console.error('[merge] WARN cannot send escalation email (missing RESEND_API_KEY or OWNER_EMAIL)'); return; }
  const res = await httpsJson('POST', 'api.resend.com', '/emails', { Authorization: `Bearer ${apiKey}` }, {
    from: 'Broadway Scorecard <alerts@broadwayscorecard.com>', to: [to], subject,
    html: `<pre style="white-space:pre-wrap;font-family:-apple-system,sans-serif;">${text}</pre>`,
  });
  if (res.status < 200 || res.status >= 300) console.error(`[merge] WARN escalation email send failed: ${res.status}`);
}

// The approve-tap half of the shared gauntlet (S2-T3). SAME module, same
// plan, same secret-free env as the overnight executor — parity by identity
// (scripts/lib/autonomous-checks.js), because the owner taps Approve on the
// strength of the check names in the morning email: a tap that re-verified
// with a SMALLER set than the run that produced the evidence would mean less
// than it says. Tier comes from the evidence comment (stamped by the
// executor), never from the card's own text.
//
// `cwd` is the throwaway worktree landBranch verifies in (BRO-3873). The CI
// checkout itself gets node_modules from `npm ci` and core data from the
// checkout-core-data composite action in autonomous-merge.yml; a fresh
// worktree off it has neither, so prepareFrom fills exactly those gitignored
// gaps from REPO (link node_modules, copy data/*.json — see
// prepareCheckWorkdir). A no-op when cwd IS the checkout.
function runChecks(files, checkableDone, tier = 1, buildCheck = true, cwd = REPO) {
  return runSafeChecks({
    cwd,
    changedFiles: files,
    checkableDone,
    isSafeCheckCommand,
    wrapCardArgv: (cmd, argv) => require('./lib/readonly-check-sandbox.js').wrapIfSandboxed(cmd, argv).argv, // BRO-8548
    tier,
    buildCheck,
    prepareFrom: path.resolve(cwd) === path.resolve(REPO) ? null : REPO,
  });
}

// revert()'s push, from this checkout. approve() does NOT use this: its push
// is landBranch's push-only seam, because push-with-retry.sh answers a
// rejection by rebasing/merging and pushing again on its own — a replay the
// re-verify never saw, and one that leaves the Auto-merge-base trailer
// pointing at a base the pushed commit no longer sits on (so revert() would
// undo another session's commit too). Retries for approve live in
// landBranch, where each retry re-rebases AND re-verifies (BRO-3873).
function pushMain() {
  execFileSync('bash', [path.join(__dirname, 'lib', 'push-with-retry.sh'), '7', 'main'], { cwd: REPO, stdio: 'inherit' });
}

function countPriorMerges(cardId, cwd = REPO) {
  const trailer = oscillationTrailerFor(cardId);
  return countPriorMergesInHistory(trailer, 'origin/main', cwd, {
    gitFn: (args, dir) => git(args, { cwd: dir }),
    log: console.error,
  });
}

// Tier-2 mirror of verifyRebase(): rebases the ALREADY-CLONED private-repo
// checkout onto its own origin/main, gates the rebased diff against
// isDataRepoDiffAllowed, then runs the class's deterministic verifier(s)
// (scripts/lib/autonomous-data-verify.js — NOT checkableDone; Tier-2 has no
// LLM-authored check). Builds a scratch verification root shaped like this
// repo's data/ layout (same contract attemptDataCard() already proved out —
// see scripts/lib/autonomous-data-workdir.js), symlinked straight at `dir`
// itself: no separate worktree layer needed since `dir` IS the candidate
// tree post-rebase, unlike the executor's build-a-fresh-branch-off-main case.
function verifyRebaseData(dir, repoKey, cls, evidence) {
  try { git(['rebase', 'origin/main'], { cwd: dir }); }
  catch (err) {
    gitOrNull(['rebase', '--abort'], { cwd: dir });
    return { ok: false, reason: `branch would not rebase cleanly onto ${repoKey}'s origin/main: ${redactSecrets(String(err.message).slice(0, 300))}` };
  }
  const files = git(['diff', '--name-only', 'origin/main...HEAD'], { cwd: dir }).trim().split('\n').filter(Boolean);
  if (!files.length) return { ok: false, reason: 'rebased diff is empty — nothing to merge' };
  const gate = isDataRepoDiffAllowed(repoKey, files);
  if (!gate.allowed) return { ok: false, reason: `rebased diff touches ineligible paths in ${repoKey}: ${gate.refused.join(', ')}` };

  const scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-merge-data-verify-'));
  const dataDir = path.join(scratchRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  if (repoKey === 'scorecard-data') fs.symlinkSync(path.join(dir, 'shows.json'), path.join(dataDir, 'shows.json'));
  else fs.symlinkSync(dir, path.join(dataDir, 'review-texts'));

  const showIds = repoKey === 'review-texts' ? showIdsFromReviewTextsDiff(files) : ((evidence && evidence.showIds) || []);
  const verifiers = verifierArgvFor(cls, { dataDir, showIds });
  if (!verifiers.length) return { ok: false, reason: `class "${cls}" has no verifier command for this diff (showIds: ${showIds.join(', ') || 'none'})` };

  const env = checksEnv();
  for (const v of verifiers) {
    try {
      execFileSync(v.argv[0], v.argv.slice(1), { cwd: scratchRoot, stdio: ['ignore', 'pipe', 'pipe'], timeout: CHECK_TIMEOUT_MS, encoding: 'utf8', env });
    } catch (err) {
      return { ok: false, reason: `${v.name}: ${redactSecrets(String(err.stderr || err.stdout || err.message).slice(0, 400))}` };
    }
  }
  return { ok: true, files, showIds };
}

// The full gate on an ALREADY-REBASED diff: eligibility + the shared check
// gauntlet. landBranch (scripts/lib/land-branch.js) owns the rebase itself
// and calls this fresh on every landing attempt (not just the first), so a
// verification from attempt 1 can never be reused for a DIFFERENT tree after
// main has advanced again (ship-check finding). `runChecks` is the gauntlet
// runner bound to the worktree being verified — (files, checkableDone,
// tier) → results.
function gateRebasedDiff(evidence, files, runChecks) {
  // Tier from the executor-stamped evidence, defaulting CLOSED to Tier 1: a
  // missing/older evidence comment gets the tight gate, never the wide one.
  // Without this the Tier-1 predicate refused EVERY tier-3 branch at the tap
  // (src//scripts/ are outside Tier 1 by construction) — the loop could
  // implement code cards it could never merge.
  const tier = tierOf(evidence);
  if (!files.length) return { ok: false, reason: 'rebased diff is empty — nothing to merge' };
  const gate = tier === 3 ? isCodeDiffAllowed(files) : isDiffAllowed(files);
  if (!gate.allowed) return { ok: false, reason: `rebased diff touches ineligible paths (tier ${tier}): ${gate.refused.join(', ')}` };
  const checks = runChecks(files, evidence ? evidence.checkableDone : null, tier);
  const failed = checks.filter(c => !c.pass);
  if (failed.length) return { ok: false, reason: failed.map(c => `${c.name}: ${c.detail}`).join(' | ').slice(0, 500) };
  return { ok: true, files };
}

async function approve(cardId, branch) {
  const card = notionBrain(['get', cardId]);
  if (card.auto !== 'approved') {
    console.log(`[merge] card ${cardId} is Auto=${card.auto || 'none'}, not 'approved' — nothing to do (state moved underneath us, or already handled)`);
    return;
  }

  // Evidence is fetched FIRST, before any git state on THIS repo: a Tier-2
  // (data card) branch was never pushed to Broadwayscore's origin, so
  // `git fetch origin <branch>` below would fail for one. evidence.repoKey
  // (stamped only by the Tier-2 executor) is the signal — a Tier-1 evidence
  // comment or a missing one both leave repoKey null/absent.
  const evidence = await fetchEvidenceForBranch(cardId, branch);
  if (evidence && evidence.repoKey) return approveDataCard(cardId, branch, card, evidence);
  if (!evidence) console.error('[merge] WARN no Notion evidence comment found for this branch — re-verifying with tsc + colocated tests only (no card-specific check)');

  // Oscillation breaker (S3-T2): git history on main, not the (Mac-local,
  // unreachable-from-CI) ledger — see scripts/lib/autonomous-merge-core.js.
  git(['fetch', 'origin', 'main']);
  const trailer = oscillationTrailerFor(cardId);
  let priorMerges;
  try {
    priorMerges = countPriorMerges(cardId);
  } catch (err) {
    // check-merge-history.js's countPriorMergesInHistory fails CLOSED (never
    // returns a possibly-wrong count) — a thrown error here means the
    // guard can't be trusted, not that there are zero prior merges. Route
    // it through the same reverifyFail note as every other pre-merge
    // refusal so the owner sees WHY, instead of an uncaught fatal.
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(`oscillation guard could not verify merge history: ${String(err.message).slice(0, 300)}`)]);
    console.error(`[merge] RE-VERIFY FAILED: ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (shouldEscalateOscillation(priorMerges)) {
    transition('approved', 'merge.oscillation');
    notionUpdate(cardId, ['--auto', 'failed', '--outcome', buildEscalationNote(cardId, priorMerges)]);
    await sendEscalationEmail(`⚠️ Autonomous loop: "${card.name}" already merged ${priorMerges}x — refusing`, buildEscalationNote(cardId, priorMerges));
    console.error(`[merge] OSCILLATION: card ${cardId} already merged ${priorMerges} time(s) — refusing, escalated to owner`);
    process.exitCode = 1;
    return;
  }

  const reverifyFail = (reason) => {
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(reason)]);
    console.error(`[merge] RE-VERIFY FAILED: ${reason}`);
    process.exitCode = 1;
  };

  git(['fetch', 'origin', branch]);

  // Staleness refusal (S2-T5) BEFORE any rebase/check work: the tap approved
  // one specific commit. If the branch has moved since, re-verifying and
  // merging the new tree would spend the owner's approval on something they
  // never saw. Cheap, and it runs before the expensive gauntlet.
  // Fail-open is legitimate (pre-Sprint-2 evidence has no sha) but must never
  // be SILENT: without this line a merge that skipped the guard looks
  // identical in the log to one that passed it (ship-check finding).
  if (!evidence || !evidence.sha) console.error('[merge] NOTE no approved-commit sha on this evidence — the branch-moved guard does not apply to this merge (older evidence comment)');
  const stale = stalenessRefusal(evidence && evidence.sha, (gitOrNull(['rev-parse', `origin/${branch}`]) || '').trim());
  if (stale) {
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(stale)]);
    console.error(`[merge] STALE APPROVAL: ${stale}`);
    process.exitCode = 1;
    return;
  }

  // The landing itself (BRO-3873): landBranch fetches origin/<branch>, checks
  // it out DETACHED in a throwaway worktree off this checkout (never moving
  // this checkout's HEAD), rebases onto a fresh origin/main, runs the gate +
  // gauntlet below, and fast-forward-pushes — re-rebasing AND re-verifying
  // from scratch if origin/main moves in between, bounded by
  // MAX_MERGE_ATTEMPTS. A red check refuses on the spot (no second try on a
  // failing gauntlet — a retry only exists for the fast-forward race).
  const landed = landBranch({
    branch,
    repoDir: REPO,
    source: 'origin',
    maxAttempts: MAX_MERGE_ATTEMPTS,
    log: (m) => console.error(m),
    checks: ({ cwd, changedFiles }) => {
      const verified = gateRebasedDiff(evidence, changedFiles, (files, checkableDone, tier) => runChecks(files, checkableDone, tier, true, cwd));
      return verified.ok
        ? [{ name: 're-verify', pass: true }]
        : [{ name: 're-verify', pass: false, detail: verified.reason }];
    },
    // Stamp trailers on the last commit right before pushing: the card id
    // (oscillation grep) and the base sha this rebase verified against (so
    // revert() can undo the FULL range, not just this one commit). Cleaned
    // first so a retry's re-stamp is idempotent (see stripTrailers above).
    beforePush: ({ git: g, baseSha }) => {
      const priorMsg = stripTrailers(g(['log', '-1', '--pretty=%B']), trailer);
      g(['commit', '--amend', '-m', `${priorMsg}\n\n${trailer}\n${BASE_TRAILER_PREFIX}${baseSha}`]);
    },
    pushMain: pushOnce,
  });

  if (!landed.landed) {
    reverifyFail(landed.failedCheck === 'race'
      ? 'main advanced repeatedly during the merge window and a clean fast-forward was not possible after retrying'
      : `${landed.failedCheck || 'landing refused'}: ${String(landed.reason || '')}`);
    return;
  }
  // landBranch's idempotent paths (tip already on main / rebased to empty)
  // never ran the gate, never stamped the trailers, and pushed nothing — so
  // there is no card-attributable merge commit for revert() to find. Same
  // refusal the old loop gave an empty rebased diff: not a merge, not Done.
  if (!landed.pushed) {
    reverifyFail(`rebased diff is empty — nothing to merge (${landed.reason || 'branch already on main'}${landed.contentNote ? `; ${landed.contentNote}` : ''})`);
    return;
  }
  if (landed.verified === 'UNKNOWN') console.error(`[merge] WARN ${landed.reason}`);
  transition('approved', 'merge.success');
  notionUpdateAfterMerge(cardId, ['--auto', 'merged', '--status', 'Done', '--outcome', buildMergeOutcomeNote({ sha: landed.sha, branch, files: landed.files })]);
  console.log(`[merge] MERGED card ${cardId} (${landed.sha}) from ${branch} in ${Math.round(landed.wallMs / 1000)}s (attempts ${landed.attempts})`);
}

async function revert(cardId, branch) {
  const card = notionBrain(['get', cardId]);
  if (card.auto !== 'merged') {
    console.log(`[merge] card ${cardId} is Auto=${card.auto || 'none'}, not 'merged' — nothing to revert`);
    return;
  }

  const evidence = await fetchEvidenceForBranch(cardId, branch);
  if (evidence && evidence.repoKey) return revertDataCard(cardId, evidence);

  git(['fetch', 'origin', 'main']);
  const trailer = oscillationTrailerFor(cardId);
  const mergeSha = (gitOrNull(['log', '--fixed-strings', '--grep', trailer, '--format=%H', '-1', 'origin/main']) || '').trim();
  if (!mergeSha) {
    console.error(`[merge] REVERT FAILED: no commit on origin/main carries "${trailer}" — cannot safely locate the merge to revert`);
    process.exitCode = 1;
    return;
  }
  const mergeMsg = git(['log', '-1', '--format=%B', mergeSha]);
  const baseSha = parseBaseTrailer(mergeMsg);

  gitCheckout(['main']);
  git(['reset', '--hard', 'origin/main']);
  let revertSha;
  try {
    if (baseSha && gitOrNull(['cat-file', '-e', baseSha], { env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } })) {
      // Range revert: undoes EVERY commit the merge brought in (a branch can
      // carry more than one commit), not just the last one — a single-commit
      // revert would silently leave earlier commits on main (ship-check finding).
      git(['revert', '--no-commit', `${baseSha}..${mergeSha}`]);
      git(['commit', '-m', `Revert autonomous merge for card ${cardId} (${baseSha.slice(0, 7)}..${mergeSha.slice(0, 7)})`]);
    } else {
      console.error(`[merge] WARN no valid Auto-merge-base trailer found on ${mergeSha} — falling back to single-commit revert (older merge, or corrupted trailer)`);
      git(['revert', '--no-edit', mergeSha]);
    }
    revertSha = git(['rev-parse', 'HEAD']).trim();
  } catch (err) {
    gitOrNull(['revert', '--abort']);
    console.error(`[merge] REVERT FAILED: reverting ${mergeSha} conflicted (later commits touched the same lines): ${String(err.message).slice(0, 300)}`);
    process.exitCode = 1;
    return;
  }
  pushMain();
  transition('merged', 'tap.revert');
  notionUpdate(cardId, ['--auto', 'reverted', '--status', 'Not started', '--outcome', buildRevertOutcomeNote({ revertSha, mergeSha })]);
  console.log(`[merge] REVERTED card ${cardId}: ${mergeSha} → ${revertSha}`);
}

// ── Tier-2 data-repo merge/revert (Sprint 4, S4-T4) ─────────────────────────
//
// Same rebase→gate→verify→ff-merge→push shape as approve()/revert() above,
// scoped to a fresh clone of the private repo (`dir`) instead of this repo's
// own checkout — see the module header comment for why a data card's branch
// can't be fetched from THIS repo's origin.
async function approveDataCard(cardId, branch, card, evidence) {
  const repoKey = evidence.repoKey;
  const cls = evidence.dataClass;
  if (!repoKey || !DATA_REPO_URLS[repoKey]) {
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(`evidence comment names an unrecognized data repoKey "${repoKey}"`)]);
    console.error(`[merge] RE-VERIFY FAILED (data): unrecognized repoKey "${repoKey}"`);
    process.exitCode = 1;
    return;
  }
  const token = process.env.REVIEW_TEXTS_TOKEN;
  if (!token) {
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote('REVIEW_TEXTS_TOKEN is not configured on this workflow — cannot reach the private data repo')]);
    console.error('[merge] RE-VERIFY FAILED (data): REVIEW_TEXTS_TOKEN missing from env');
    process.exitCode = 1;
    return;
  }

  const dir = cloneDataRepo(repoKey, token);
  git(['fetch', 'origin', 'main'], { cwd: dir });

  // Oscillation breaker, scoped to the PRIVATE repo's own history — a
  // data-card merge commit lands on scorecard-data/review-texts main, never
  // on Broadwayscore's.
  const trailer = oscillationTrailerFor(cardId);
  let priorMerges;
  try {
    priorMerges = countPriorMerges(cardId, dir);
  } catch (err) {
    // Same fail-closed rationale as approve()'s Tier-1 call site above.
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(`oscillation guard could not verify merge history in ${repoKey}: ${String(err.message).slice(0, 300)}`)]);
    console.error(`[merge] RE-VERIFY FAILED (data/${repoKey}): ${err.message}`);
    process.exitCode = 1;
    return;
  }
  if (shouldEscalateOscillation(priorMerges)) {
    transition('approved', 'merge.oscillation');
    notionUpdate(cardId, ['--auto', 'failed', '--outcome', buildEscalationNote(cardId, priorMerges)]);
    await sendEscalationEmail(`⚠️ Autonomous loop: "${card.name}" already merged ${priorMerges}x — refusing`, buildEscalationNote(cardId, priorMerges));
    console.error(`[merge] OSCILLATION (data/${repoKey}): card ${cardId} already merged ${priorMerges} time(s) — refusing, escalated to owner`);
    process.exitCode = 1;
    return;
  }

  const reverifyFail = (reason) => {
    transition('approved', 'merge.reverify-fail');
    notionUpdate(cardId, ['--auto', 'needs-approval', '--outcome', buildReverifyFailNote(reason)]);
    console.error(`[merge] RE-VERIFY FAILED (data/${repoKey}): ${reason}`);
    process.exitCode = 1;
  };

  git(['fetch', 'origin', branch], { cwd: dir });
  gitCheckout(['-B', 'auto-merge-work', `origin/${branch}`], { cwd: dir });

  for (let attempt = 1; attempt <= MAX_MERGE_ATTEMPTS; attempt++) {
    if (attempt > 1) {
      git(['fetch', 'origin', 'main'], { cwd: dir });
      gitCheckout(['auto-merge-work'], { cwd: dir });
    }
    const verified = verifyRebaseData(dir, repoKey, cls, evidence);
    if (!verified.ok) {
      if (attempt === MAX_MERGE_ATTEMPTS) { reverifyFail(verified.reason); return; }
      console.error(`[merge] attempt ${attempt} verify failed (data/${repoKey}, ${verified.reason.slice(0, 120)}) — retrying against fresh origin/main`);
      continue;
    }

    const baseSha = git(['rev-parse', 'origin/main'], { cwd: dir }).trim();
    const priorMsg = stripTrailers(git(['log', '-1', '--pretty=%B'], { cwd: dir }).trim(), trailer);
    git(['commit', '--amend', '-m', `${priorMsg}\n\n${trailer}\n${BASE_TRAILER_PREFIX}${baseSha}`], { cwd: dir });
    const sha = git(['rev-parse', 'HEAD'], { cwd: dir }).trim();

    gitCheckout(['main'], { cwd: dir });
    git(['reset', '--hard', 'origin/main'], { cwd: dir });
    try {
      git(['merge', '--ff-only', 'auto-merge-work'], { cwd: dir });
    } catch {
      if (attempt === MAX_MERGE_ATTEMPTS) {
        reverifyFail(`${repoKey}'s main advanced repeatedly during the merge window and a clean fast-forward was not possible after retrying`);
        return;
      }
      console.error(`[merge] attempt ${attempt} fast-forward lost a race against ${repoKey}'s origin/main — retrying`);
      gitCheckout(['auto-merge-work'], { cwd: dir });
      continue;
    }

    try {
      git(['push', 'origin', 'main'], { cwd: dir });
    } catch (err) {
      if (attempt === MAX_MERGE_ATTEMPTS) { reverifyFail(`push to ${repoKey} failed after a clean fast-forward merge: ${redactSecrets(String(err.message).slice(0, 300))}`); return; }
      console.error(`[merge] attempt ${attempt} push race on ${repoKey} — retrying`);
      gitCheckout(['auto-merge-work'], { cwd: dir });
      continue;
    }

    transition('approved', 'merge.success');
    notionUpdateAfterMerge(cardId, ['--auto', 'merged', '--status', 'Done', '--outcome', buildMergeOutcomeNote({ sha, branch, files: verified.files })]);
    console.log(`[merge] MERGED card ${cardId} (${sha}) from ${branch} → ${repoKey}`);
    if (repoKey === 'review-texts') dispatchRebuildFast(cardId);
    return;
  }
}

async function revertDataCard(cardId, evidence) {
  const repoKey = evidence.repoKey;
  const token = process.env.REVIEW_TEXTS_TOKEN;
  if (!repoKey || !DATA_REPO_URLS[repoKey] || !token) {
    console.error(`[merge] REVERT FAILED (data): missing REVIEW_TEXTS_TOKEN or unrecognized repoKey "${repoKey}"`);
    process.exitCode = 1;
    return;
  }

  const dir = cloneDataRepo(repoKey, token);
  const trailer = oscillationTrailerFor(cardId);
  // Retried, unlike a single unguarded push (ship-check finding, 2026-07-14):
  // these private repos take commits from ~200 other automated pipelines
  // roughly every 30 minutes, so a race between our reset+revert and the
  // push is plausible, not theoretical — the same reasoning that already
  // gates approveDataCard's push behind MAX_MERGE_ATTEMPTS. On a push race,
  // refetch and re-derive everything (mergeSha/baseSha/the revert commit)
  // against the NEW origin/main rather than retrying a stale push.
  for (let attempt = 1; attempt <= MAX_MERGE_ATTEMPTS; attempt++) {
    git(['fetch', 'origin', 'main'], { cwd: dir });
    const mergeSha = (gitOrNull(['log', '--fixed-strings', '--grep', trailer, '--format=%H', '-1', 'origin/main'], { cwd: dir }) || '').trim();
    if (!mergeSha) {
      console.error(`[merge] REVERT FAILED (data/${repoKey}): no commit on origin/main carries "${trailer}" — cannot safely locate the merge to revert`);
      process.exitCode = 1;
      return;
    }
    const mergeMsg = git(['log', '-1', '--format=%B', mergeSha], { cwd: dir });
    const baseSha = parseBaseTrailer(mergeMsg);

    gitCheckout(['main'], { cwd: dir });
    git(['reset', '--hard', 'origin/main'], { cwd: dir });
    let revertSha;
    try {
      if (baseSha && gitOrNull(['cat-file', '-e', baseSha], { cwd: dir, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } })) {
        git(['revert', '--no-commit', `${baseSha}..${mergeSha}`], { cwd: dir });
        git(['commit', '-m', `Revert autonomous merge for card ${cardId} (${baseSha.slice(0, 7)}..${mergeSha.slice(0, 7)})`], { cwd: dir });
      } else {
        console.error(`[merge] WARN no valid Auto-merge-base trailer found on ${mergeSha} (data/${repoKey}) — falling back to single-commit revert`);
        git(['revert', '--no-edit', mergeSha], { cwd: dir });
      }
      revertSha = git(['rev-parse', 'HEAD'], { cwd: dir }).trim();
    } catch (err) {
      gitOrNull(['revert', '--abort'], { cwd: dir });
      console.error(`[merge] REVERT FAILED (data/${repoKey}): reverting ${mergeSha} conflicted: ${redactSecrets(String(err.message).slice(0, 300))}`);
      process.exitCode = 1;
      return;
    }

    try {
      git(['push', 'origin', 'main'], { cwd: dir });
    } catch (err) {
      if (attempt === MAX_MERGE_ATTEMPTS) {
        console.error(`[merge] REVERT FAILED (data/${repoKey}): push failed after ${MAX_MERGE_ATTEMPTS} attempts (${repoKey}'s main kept advancing during the revert window): ${redactSecrets(String(err.message).slice(0, 300))}`);
        process.exitCode = 1;
        return;
      }
      console.error(`[merge] attempt ${attempt} revert push race on ${repoKey} — retrying against fresh origin/main`);
      continue;
    }

    transition('merged', 'tap.revert');
    notionUpdate(cardId, ['--auto', 'reverted', '--status', 'Not started', '--outcome', buildRevertOutcomeNote({ revertSha, mergeSha })]);
    console.log(`[merge] REVERTED card ${cardId} (data/${repoKey}): ${mergeSha} → ${revertSha}`);
    if (repoKey === 'review-texts') dispatchRebuildFast(cardId);
    return;
  }
}

// approveFn/revertFn are injectable so tests can prove --help never reaches
// either real path (same incident class as scripts/autonomous-run.js /
// scripts/autonomous-probe.js, task #260 — see scripts/lib/cli-help.js).
// Checked against raw argv, not parsed flags, so `--action approve --help`
// is caught too, not just a bare `--help`.
async function main(argv = process.argv.slice(2), approveFn = approve, revertFn = revert) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return; }
  const args = parseArgs(argv);
  const cardId = args.card;
  const branch = args.branch;
  const action = args.action;
  if (!cardId || !branch || !['approve', 'revert'].includes(action)) {
    console.error('usage: node scripts/autonomous-merge.js --card <id> --branch <name> --action approve|revert');
    process.exit(2);
  }
  if (action === 'approve') await approveFn(cardId, branch);
  else await revertFn(cardId, branch);
}

if (require.main === module) {
  main().catch(err => { console.error(`[merge] fatal: ${redactSecrets(err.message)}`); process.exit(1); });
}

module.exports = {
  decideChecks, tierOf,
  main, USAGE,
  approve, revert, gateRebasedDiff, countPriorMerges, runChecks,
  approveDataCard, revertDataCard, verifyRebaseData, cloneDataRepo, dispatchRebuildFast, DATA_REPO_URLS,
  redactSecrets,
  // Exported so the guard test drives the real function against a throwaway git
  // repo rather than restating the rule (CLAUDE.md rule 15).
  gitCheckout, dirtyTrackedPaths,
};
