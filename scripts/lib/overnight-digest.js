/**
 * overnight-digest.js — plain-English "what changed while you slept" section
 * for the morning email (owner request 2026-07-22: "a system that tells me
 * every day what was changed or fixed overnight … and an assurance that
 * things finished, didn't get half finished").
 *
 * Two halves:
 *   1. summarize*() — pure functions over git-log lines / cmux output /
 *      worktree state, unit-tested in overnight-digest.test.mjs.
 *   2. gatherDigest() — the impure collector the email calls. EVERY source
 *      fails soft: a broken cmux socket or git hiccup yields a "couldn't
 *      check" line, never a crashed email.
 *
 * The stuck-work section exists because of the 2026-07-22 audit: three dead
 * auto-dispatched workspaces on one card, six worktrees holding unmerged
 * finished work for up to 5 weeks, and a -152 review drop nobody saw. The
 * digest makes those states visible within 24h instead of on-demand.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
// Done-marker detection is a known bug class (cmux prepends activity glyphs
// before ✅) — reuse the hardened predicate instead of reimplementing it.
const { isDoneTitle, run: cmuxRun, LIST_RETRY_TIMEOUTS } = require('./cmux-workspaces.js');
const { isNeedsYouTitle } = require('./needs-you-snapshot.js');
const { shallowFetchArgs } = require('./shallow-fetch-args.js');
const { classifyJobBranch } = require('./worktree-branch-guard.js');

const CMUX_BIN = '/Applications/cmux.app/Contents/Resources/bin/cmux';

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// `kind` values scripts/bsc-reconcile.js writes to reconcile-report.jsonl
// that represent a problem an automated pass could NOT resolve on its own —
// i.e. worth a human glance. Deliberately an allowlist, not a blocklist: a
// blocklist silently admits every future kind bsc-reconcile.js adds, which
// is exactly how the routine card-drift-pass/summary heartbeats ended up
// here in the first place (card #794). Grepped from bsc-reconcile.js's
// reportFn call sites — keep in sync when that file adds a new kind.
const ACTIONABLE_RECONCILE_KINDS = new Set([
  'task-sweep-error', 'wrapper-probe-error', 'untracked-sweep-error', 'flagless-sweep-error',
  'task-session-dead', 'task-stalled', 'task-stall-exhausted',
  'task-redispatch-blocked', 'task-redispatch-refused', 'task-stall-blocked', 'task-stall-refused',
  'zombie-flip', 'zombie-flip-failed', 'zombie-outcome-needs-review',
  'zombie-outcome-park-failed', 'zombie-outcome-park-marker-failed',
  'flagless-session', 'flagless-revive-failed',
  'card-drift-suspected', 'card-drift-delivery-failed',
  'orphan', 'orphan-suspect', 'retry-cap',
  // BRO-3925 (backlog-drain R4): Linear-'started' zombie sweep. Not added to
  // CORRELATABLE/RESOLVING_RECONCILE_KINDS below — same "actionable but not
  // correlated" treatment this file's own header already gives zombie-flip
  // (a card that sat broken for days is worth surfacing every window it's
  // still true, not just once).
  'linear-zombie-refused', 'linear-zombie-reset', 'linear-zombie-reset-failed',
  'linear-zombie-reset-stale', 'linear-zombie-fetch-error',
  // BRO-2989: orphaned in-flight sweep. owner-alert is how a dead crown / un-re-ownable card reaches the owner.
  // (redispatched is deliberately NOT here: informational, and it would crowd the 4 visible slots.)
  'linear-orphaned-owner-alert', 'linear-orphaned-reown-failed', 'linear-orphaned-fetch-error',
]);

// Subset of ACTIONABLE_RECONCILE_KINDS whose taskId (+jobId for orphan) is a
// real per-instance key a later success can be correlated against. See the
// correlation comment at the reconcile-report reader below for why
// flagless-session/zombie-flip are deliberately excluded from this set even
// though they're both actionable.
const CORRELATABLE_RECONCILE_KINDS = new Set([
  'task-session-dead', 'task-stalled', 'orphan', 'orphan-suspect',
]);

// kind values meaning a CORRELATABLE_RECONCILE_KINDS problem for the same
// taskId (+jobId) was handled automatically within the window.
const RESOLVING_RECONCILE_KINDS = new Set([
  'task-redispatched', 'task-stall-redispatched', 'orphan-resolved',
]);

// ── Pure: commit-log → plain-English lines ──────────────────────────────────

// Input: array of "author\tsubject" lines from origin/main, newest first.
// Output: { lines: [plain-English strings], mergedWork: [subjects] }.
// The categories mirror what the pipelines actually emit — counts roll up so
// 300 churn commits become 6 readable sentences.
function summarizeCommits(logLines) {
  const c = {
    newShows: 0, textCollections: 0, scoringRuns: 0, scoredShows: new Set(), reviewDelta: 0,
    rebuilds: 0, autoFixed: 0,
  };
  const mergedWork = [];
  const ROUTINE = /^(chore: (Update deploy watermark|Checkpoint|opening-night completeness|Record indexing|update drift-state|Update feedback|Update Show Score|Auto-fetch)|checkpoint: |Merge |audit: |health: |data: (Opening night poller|Reconcile Resend|Update health))/;

  for (const line of logLines) {
    const tab = line.indexOf('\t');
    const author = tab === -1 ? '' : line.slice(0, tab);
    const s = tab === -1 ? line : line.slice(tab + 1);

    let m;
    if ((m = s.match(/^chore: Update shows - added (\d+) new show/))) { c.newShows += Number(m[1]); continue; }
    if (/^feat: Collect review texts/.test(s)) { c.textCollections++; continue; }
    // Most scoring commits are the bare form with NO show suffix (real ratio
    // ~479 bare : 40 suffixed — QA review 2026-07-22); count every run, name
    // the shows only when the subject names them.
    if ((m = s.match(/^feat: Ensemble LLM score reviews(?: for (.+))?$/))) { c.scoringRuns++; if (m[1]) c.scoredShows.add(m[1]); continue; }
    if ((m = s.match(/^data: (?:Rebuild reviews\.json|Fast rebuild|Auto-rebuild reviews\.json)(?:.*?\(([+-]\d+) reviews?\))?/))) {
      c.rebuilds++;
      if (m[1]) c.reviewDelta += Number(m[1]);
      continue;
    }
    if ((m = s.match(/^chore: Auto-maintain show data - fixed (\d+) issues/))) { c.autoFixed += Number(m[1]); continue; }
    if (/^chore: Auto-fetch and archive show images/.test(s)) continue;
    if (/^data: RSS poller — recoupment scan/.test(s)) continue;
    if (ROUTINE.test(s)) continue;
    // Anything left is real merged work (a fix/feature a session or human
    // landed) — surface the subject itself. Checkpoint-style bot bookkeeping
    // ("feat: Wayback recovery checkpoint …") is progress noise, not work.
    if (!/\[skip ci\]/.test(s) && !/checkpoint/i.test(s)) mergedWork.push(s);
  }

  const lines = [];
  if (c.newShows) lines.push(`${c.newShows} new show${c.newShows > 1 ? 's' : ''} added to the site`);
  if (c.scoringRuns) lines.push(`${c.scoringRuns} review-scoring run${c.scoringRuns > 1 ? 's' : ''} completed${c.scoredShows.size ? ` (incl. ${[...c.scoredShows].slice(0, 3).join(', ')}${c.scoredShows.size > 3 ? ` +${c.scoredShows.size - 3} more` : ''})` : ''}`);
  if (c.textCollections) lines.push(`${c.textCollections} review-collection run${c.textCollections > 1 ? 's' : ''} completed`);
  if (c.rebuilds) lines.push(`Site review data rebuilt ${c.rebuilds}× (net ${c.reviewDelta >= 0 ? '+' : ''}${c.reviewDelta} review${Math.abs(c.reviewDelta) === 1 ? '' : 's'})`);
  if (c.autoFixed) lines.push(`${c.autoFixed} data issue${c.autoFixed > 1 ? 's' : ''} auto-fixed by maintenance`);
  return { lines, mergedWork: mergedWork.slice(0, 8), reviewDelta: c.reviewDelta };
}

// ── Pure: cmux list-workspaces output → open/finished automated sessions ────

// Lines look like: "  workspace:227  🤖🔮 Data·T1-retrieval Sprint 2: …"
// (a leading "*" marks the selected workspace; ✅ prefix = finished).
function parseWorkspaces(rawText) {
  const auto = [];
  let autoDone = 0;
  for (const raw of String(rawText || '').split('\n')) {
    const m = raw.match(/^\*?\s*workspace:(\d+)\s+(.*)$/);
    if (!m) continue;
    const title = m[2].trim();
    if (!title.includes('🤖')) continue;
    if (isDoneTitle(title)) { autoDone++; continue; }
    // Card #870: a ❓-prefixed auto tab hit a DECISION NEEDED and belongs in
    // the digest's separate "Needs your decision" section, not this bucket —
    // the render line below asserts "none need you" for whatever lands here
    // (ship-check finding: an unfiltered ❓+🤖 tab would silently contradict
    // that claim in the SAME email).
    if (isNeedsYouTitle(title)) continue;
    auto.push({ ref: `workspace:${m[1]}`, title });
  }
  // Duplicate titles = the same card dispatched more than once (the exact
  // failure mode from the 2026-07-22 audit) — call it out explicitly.
  const seen = new Map();
  for (const w of auto) {
    const key = w.title.replace(/^[^A-Za-z0-9]+/, '');
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([t, n]) => `${n}× "${t.slice(0, 70)}"`);
  return { autoOpen: auto, autoDone, duplicates };
}

// ── Pure: worktree state → stranded-work lines ──────────────────────────────

function summarizeWorktrees(entries) {
  return entries
    .filter(e => e.ahead > 0)
    .map(e => `${e.name}: ${e.ahead} unmerged commit${e.ahead > 1 ? 's' : ''}${e.lastCommitDays != null ? ` (last touched ${e.lastCommitDays}d ago)` : ''}`);
}

// BRO-7276: a Linux worker can also have .claude/worktrees, but it cannot
// observe the Mac's cmux sessions and local reconciliation ledger.
function hasMacStuckSources({ repo, platform = process.platform, exists = fs.existsSync }) {
  return platform === 'darwin' && (exists(CMUX_BIN)
    || exists(path.join(repo, 'data', 'audit', 'reconcile-report.jsonl')));
}

function stuckPipelineRow({ signals = [], errors = [], macSourcesPresent = false } = {}) {
  const name = 'Stuck pipeline items';
  if (signals.length) {
    return { name, status: 'warn', message: `${signals.length} pipeline signal(s) flagged possibly-stuck by the overnight digest. ${signals.join(' | ')}`.slice(0, 500) };
  }
  if (errors.length) {
    return { name, status: 'warn', message: `Overnight digest gathered partially (${errors.length} source(s) failed); cannot confirm clean: ${errors.join('; ')}`.slice(0, 500) };
  }
  if (!macSourcesPresent) {
    return { name, status: 'pass', message: 'Skipped: Mac-only stuck sources are unavailable on this machine; cannot confirm the pipeline is clear.' };
  }
  return { name, status: 'pass', message: 'No pipeline signals flagged possibly-stuck by the overnight digest.' };
}

// ── Impure gatherer — every source fails soft ───────────────────────────────

// skipCmux: fixture-repo tests have no cmux to ask; the live app timed out
// under land-floor load and failed stuck-pipeline.test.mjs (BRO-8124 landing).
function gatherDigest({ repo, hours = 24, skipFetch = false, skipCmux = false, isJobRunning = null } = {}) {
  const digest = { generatedAt: new Date().toISOString(), hours, commits: null, stuck: {}, errors: [] };
  // timeoutMs param: worktree-scan git calls run up to ~3× per worktree ×
  // ~20 worktrees — cap them at 5s each so a wedged repo can't stall the
  // morning email for minutes (codex ship-check). Coarse calls keep 30s.
  // git/gh only. The cmux listing goes through cmux-workspaces' run() (socket
  // credential + auth ladder + read-only timeout retry, BRO-3413), so this
  // helper never hands the socket password to a child (BRO-2959).
  const run = (cmd, args, cwd, timeoutMs = 30000) => execFileSync(cmd, args, {
    cwd: cwd || repo,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  // 1. What landed on origin/main (fetch first so we see CI's commits, not
  //    the possibly-stale local main).
  try {
    // Depth-bound the fetch when the checkout is SHALLOW (task #420/#466).
    // data-health-check.yml checks out at the default fetch-depth: 1, and from
    // a shallow clone a fetch with no cut-off makes upload-pack send the ENTIRE
    // ~2.1 GB / 165k-commit repo rather than the delta — for a digest that only
    // reads `git log --since=${hours} hours`. Anchor the window just before the
    // period we actually summarize (the helper turns that into --shallow-since)
    // so the transfer covers exactly what the log below needs. A complete
    // clone (the owner's Mac, where this also runs) gets NO extra flags: a
    // --shallow-since there would truncate a full clone into a shallow one.
    // skipFetch (card #794 follow-up, adversarial ship-check finding): a
    // real `git fetch` writes FETCH_HEAD/remote-tracking refs to disk — a
    // side effect scripts/lib/health-row-probe.js's "side-effect-free,
    // read-only" contract cannot catch (it only patches Node's own fs.*
    // calls, not a child git process). health-check.js's checkStuckPipelineItems()
    // — which this same function backs, and which health-row-probe.js reruns
    // on EVERY --live card verification, not just this row's — passes
    // skipFetch so a live acceptance recheck never mutates the checkout.
    // send-morning-digest.js's real run keeps fetching so the owner's actual
    // email reflects CI's latest commits, not a possibly-stale local main.
    if (!skipFetch) {
      try {
        let isShallow = false;
        try { isShallow = run('git', ['rev-parse', '--is-shallow-repository'], null, 5000).trim() === 'true'; } catch { /* fail open */ }
        const windowStartEpoch = Math.floor(Date.now() / 1000) - Math.ceil(hours) * 3600;
        const depthArgs = shallowFetchArgs({ isShallow, oldestCommitEpoch: windowStartEpoch });
        // unbounded-fetch-ok: depthArgs IS the bound (--shallow-since anchored at
        // windowStartEpoch when shallow, empty on a complete clone by design).
        // The lint can't evaluate a spread, so the waiver is explicit.
        run('git', ['fetch', ...depthArgs, 'origin', 'main', '--quiet']);
      } catch { digest.errors.push('git fetch failed — commit summary may be stale'); }
    }
    const log = run('git', ['log', 'origin/main', `--since=${hours} hours ago`, '--pretty=%an\t%s']);
    digest.commits = summarizeCommits(log.split('\n').filter(Boolean));
  } catch (err) {
    digest.errors.push(`couldn't read git history (${String(err.message).slice(0, 80)})`);
  }

  // 2. Stranded worktrees (unmerged finished work).
  try {
    const wtRoot = path.join(repo, '.claude', 'worktrees');
    const entries = [];
    // BRO-7365: the worktree GC and the job continuation both call a branch
    // landed with branchLandedDespiteRebase (STATE.md-only and append-only
    // ledger commits ignored, card-subject and content matches). Patch ids
    // alone kept landed work alarming here (2026-12-18: 4 of the 6 flagged
    // worktrees held only STATE.md, ledger rows or a landed card's subject).
    // Loaded lazily, tips read once per scan; any failure keeps the old verdict.
    // Positive evidence only: an unreadable lease dir keeps the row honest
    // (hasLiveLease itself fails safe toward "live" for the GC's sake).
    const hasRunningJob = (wt) => {
      try {
        const lease = require('./worktree-live-lease-check.js');
        const root = process.env.BSC_JOB_LEASE_ROOT || require('./bsc-runner.js').LEASE_ROOT;
        if (!root || lease.readLeases(root).unreadable) return false;
        return lease.hasLiveLease(wt, { leaseRoot: root }) === true;
      } catch { return false; }
    };
    let hud = null;
    let landingTips = null;
    const landedDespiteRebase = (branch) => {
      try {
        hud = hud || require('./headless-unlanded-detection.js');
        if (landingTips === null) landingTips = hud.recentLandingTips(repo);
        return hud.branchLandedDespiteRebase({ repo, branch, tips: landingTips }).landed === true;
      } catch { return false; }
    };
    // BRO-9666: the Codex runner's own slot folders are scratch space, reset for the next card.
    // Commits in one are a rejected attempt or a card in progress; work worth keeping is on its
    // land/codex-* ref or card, and recoverOrphans puts a dead run's card back to be redone. Same exemption as
    // pruneClaudeWorktrees in scripts/codex/daily-runner.js.
    let runnerSlot = null;
    try { runnerSlot = require('./codex-runner.js').CODEX_SLOT_WORKTREE; } catch { /* keep flagging */ }
    for (const name of fs.existsSync(wtRoot) ? fs.readdirSync(wtRoot) : []) {
      if (runnerSlot?.test(name)) continue;
      const wt = path.join(wtRoot, name);
      try {
        const branch = run('git', ['branch', '--show-current'], wt, 5000).trim();
        if (!branch || branch === 'main') continue;
        let ahead = Number(run('git', ['rev-list', '--count', `origin/main..${branch}`], wt, 5000).trim());
        if (!ahead) continue;
        // BRO-7276: rebasing changes SHAs, so raw ahead counts kept landed
        // work alarming forever. Reuse the dispatcher's patch comparison.
        // Neither a matching subject/card ID nor age proves work landed.
        const classification = classifyJobBranch(branch, wt);
        if (['landed', 'genuinely-empty'].includes(classification.status)) continue;
        if (landedDespiteRebase(branch)) continue;
        // BRO-7365: a job holding a live lease on this folder is running, not
        // stuck (2026-12-18: a job started minutes earlier was flagged).
        if ((isJobRunning || hasRunningJob)(wt)) continue;
        if (classification.status === 'unlanded-with-commits') ahead = classification.unlandedCommits.length;
        else digest.errors.push(`couldn't verify worktree ${name}: ${classification.reason}`);
        let lastCommitDays = null;
        try {
          const ts = Number(run('git', ['log', '-1', '--format=%ct'], wt, 5000).trim()) * 1000;
          lastCommitDays = Math.floor((Date.now() - ts) / 86400000);
        } catch { /* keep the row */ }
        // BRO-9666: work committed in the last day is still moving, mostly through the landing line (2026-12-31 and
        // 2027-01-01 took up to 2 hours). 1 of the 3 folders listed on 2027-01-01 landed 32 minutes later; a refused
        // landing gets its note within the hour (silent-dispatch-sweep.js) and is listed here if untouched a day later.
        if (lastCommitDays !== null && lastCommitDays < 1) continue;
        entries.push({ name, ahead, lastCommitDays });
      } catch (err) {
        if (fs.existsSync(path.join(wt, '.git'))) digest.errors.push(`couldn't inspect worktree ${name}`);
      }
    }
    digest.stuck.worktrees = summarizeWorktrees(entries);
  } catch (err) {
    digest.errors.push(`couldn't scan worktrees (${String(err.message).slice(0, 80)})`);
  }

  // 3. Automated cmux sessions still open (and duplicate dispatches).
  try {
    if (!skipCmux && fs.existsSync(CMUX_BIN)) {
      digest.stuck.workspaces = parseWorkspaces(cmuxRun(['list-workspaces'], { retryTimeouts: LIST_RETRY_TIMEOUTS }));
    }
  } catch (err) {
    digest.errors.push(`couldn't reach cmux (${String(err.message).slice(0, 80)})`);
  }

  // 3b. Headless-job reconcile events (Autopilot v5, #459): orphans and
  //     retries the 5-min bsc-reconcile tick recorded in the window. This is
  //     the ONLY surface for that file — without it, orphaned jobs are
  //     detected but never shown to the owner (Opus ship-check P1).
  //
  //     Card #794 (recurring false "Stuck pipeline items" alarm): the reader
  //     used to take EVERY line in the window, including the routine
  //     heartbeat/success kinds bsc-reconcile.js emits every tick regardless
  //     of health (card-drift-pass/summary fire on every drift sweep,
  //     task-redispatched/flagless-revived/orphan-resolved/retry/timeout-
  //     resume report a SUCCESSFUL automatic fix, and the *-throttled kinds
  //     are routine per-tick budget deferrals). With those included, this
  //     bucket was non-empty essentially every day regardless of whether
  //     anything was actually stuck, which is what made the digest-autofix
  //     card recur daily. Only kinds that mean "an automated system hit a
  //     problem it could not resolve on its own" belong here.
  try {
    const recPath = path.join(repo, 'data', 'audit', 'reconcile-report.jsonl');
    if (fs.existsSync(recPath) && fs.statSync(recPath).size < 5 * 1024 * 1024) { // never slurp a runaway file into the email path
      const cutoff = Date.now() - hours * 3600 * 1000;
      const notFuture = Date.now() + 3600 * 1000; // clock-skew guard: a future-dated entry must not recur forever
      const lines = fs.readFileSync(recPath, 'utf8').split('\n').filter(Boolean);
      const windowed = [];
      for (const l of lines) {
        try {
          const e = JSON.parse(l);
          const t = Date.parse(e.ts);
          if (t > cutoff && t < notFuture) windowed.push(e);
        } catch { /* skip corrupt line */ }
      }
      // Adversarial ship-check finding (card #794 follow-up): task-session-dead
      // fires, then bsc-reconcile.js attempts redispatch in the SAME tick and
      // (on success) logs task-redispatched right after — both land in the
      // window, so keeping the former without checking for the latter would
      // recreate the exact "counts a self-healed event as still stuck"
      // version of this bug for its whole 24h lifetime. Same shape for
      // task-stalled → task-stall-redispatched and orphan/orphan-suspect →
      // orphan-resolved. Matched by taskId (+jobId for orphan, since a task
      // can have multiple jobs) — NOT applied to flagless-session (its
      // reportFn calls all share the literal taskId 'sweep', not a
      // per-workspace key, so correlating on taskId there would suppress
      // unrelated flagless workspaces) or zombie-flip (the flip itself IS the
      // automatic remediation for a card that already sat broken 24-31 days;
      // that a month passed before anything noticed is the point of surfacing it).
      const resolvedKeys = new Set();
      for (const e of windowed) {
        if (!RESOLVING_RECONCILE_KINDS.has(e.kind)) continue;
        resolvedKeys.add(String(e.taskId ?? ''));
        if (e.jobId != null) resolvedKeys.add(`${e.taskId ?? ''}:${e.jobId}`);
      }
      const recent = windowed.filter((e) => {
        if (!ACTIONABLE_RECONCILE_KINDS.has(e.kind)) return false;
        if (!CORRELATABLE_RECONCILE_KINDS.has(e.kind)) return true;
        const key = e.jobId != null ? `${e.taskId ?? ''}:${e.jobId}` : String(e.taskId ?? '');
        return !resolvedKeys.has(key);
      });
      // BRO-2989: a card that lost its session and was NOT restarted gets its own
      // line, ahead of the noisy headless list (a 24h window held ~300 other lines).
      // Only owner cards: any other card goes back to the queue by itself
      // (land-retry-cancelled.yml's reclaim sweep, then stuck-cards.js). BRO-9628
      // raised this row on 2026-12-20 and was back in the queue 5 hours later (BRO-7276).
      const ownerAlerts = recent.filter(e => e.kind === 'linear-orphaned-owner-alert'
        && !/^(attempts-exhausted|watchdog-would-refuse):/.test(String(e.reason || '')));
      if (ownerAlerts.length) digest.stuck.ownerAlerts = ownerAlerts.map(e => String(e.detail).slice(0, 300));
      const rest = recent.filter(e => e.kind !== 'linear-orphaned-owner-alert');
      if (rest.length) {
        digest.stuck.headlessJobs = rest.map(e => `[${e.kind}] ${e.detail}`.slice(0, 200));
      }
    }
  } catch (err) {
    digest.errors.push(`couldn't read reconcile report (${String(err.message).slice(0, 80)})`);
  }

  // 4. Review-count regressions the rebuild guard recorded in the window —
  //    the -152-drop class. File is rewritten each rebuild; only report a
  //    fresh one.
  try {
    const regPath = path.join(repo, 'data', 'audit', 'rebuild-regression.json');
    if (fs.existsSync(regPath)) {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      const fresh = reg.timestamp && (Date.now() - new Date(reg.timestamp).getTime()) < hours * 3600000;
      // The file is only rewritten when a rebuild finds a regression, never cleared, so a
      // drop that has since recovered (BRO-6432) must not keep the row warn for 24h.
      const counts = fresh && Array.isArray(reg.regressions) ? reviewCountsSince(repo, reg.timestamp) : null;
      const live = fresh && Array.isArray(reg.regressions)
        ? reg.regressions.filter(r => !(counts && r && r.oldCount > 0 && (counts[r.showId] || 0) >= r.oldCount))
        : [];
      if (live.length) {
        digest.stuck.reviewRegressions = live.slice(0, 5).map(r => `${r.showId}: ${r.oldCount}→${r.newCount} reviews (${r.reason})`);
      }
    }
  } catch (err) {
    digest.errors.push(`couldn't read rebuild-regression.json (${String(err.message).slice(0, 80)})`);
  }

  return digest;
}

// Show -> review count from reviews.json, only when it was rebuilt AFTER the regression was
// recorded (a stale checkout must keep the signal). null on any read problem.
function reviewCountsSince(repo, sinceIso) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repo, 'data', 'reviews.json'), 'utf8'));
    const built = Date.parse(raw && raw._meta && raw._meta.lastUpdated);
    if (!Array.isArray(raw.reviews) || !(built > Date.parse(sinceIso))) return null;
    const counts = {};
    for (const x of raw.reviews) counts[x.showId] = (counts[x.showId] || 0) + 1;
    return counts;
  } catch { return null; }
}

// ── Render (HTML block for the morning email) ───────────────────────────────

// The "possibly stuck / needs a look" signals, as owner-readable strings.
// SINGLE SOURCE OF TRUTH (card #409): the approval email's top-line health
// word (autonomous-email-render.js → digestStuckCount) delegates to
// countStuckSignals() below, so "nothing broken" can never contradict the
// ⚠️ block renderDigestBlock draws from this exact list. Threshold −100 (not
// −25): normal flag/unflag churn sums to ±25 over hundreds of daily rebuilds
// (QA review 2026-07-22); the real incident class (−152) clears −100 easily,
// and per-show detail comes from rebuild-regression.json anyway.
function stuckSignals(digest) {
  if (!digest) return [];
  const stuck = [];
  if (digest.stuck?.workspaces?.duplicates?.length) {
    stuck.push(`Same task dispatched more than once: ${digest.stuck.workspaces.duplicates.map(esc).join('; ')}`);
  }
  if (digest.commits && digest.commits.reviewDelta <= -100) {
    stuck.push(`Net review count dropped ${digest.commits.reviewDelta} in 24h, check the flaggers`);
  }
  if (digest.stuck?.reviewRegressions?.length) {
    stuck.push(`Shows losing scored reviews: ${digest.stuck.reviewRegressions.map(esc).join('; ')}`);
  }
  if (digest.stuck?.ownerAlerts?.length) {
    stuck.push(`Cards whose session died and were NOT restarted (they need you): ${digest.stuck.ownerAlerts.slice(0, 5).map(esc).join('; ')}`);
  }
  if (digest.stuck?.headlessJobs?.length) {
    stuck.push(`Headless jobs needing a look (orphaned/retried in the window): ${digest.stuck.headlessJobs.slice(0, 4).map(esc).join('; ')}`);
  }
  if (digest.stuck?.worktrees?.length) {
    stuck.push(`Finished-but-unmerged work sitting in ${digest.stuck.worktrees.length} worktree${digest.stuck.worktrees.length > 1 ? 's' : ''}: ${digest.stuck.worktrees.slice(0, 4).map(esc).join('; ')}`);
  }
  return stuck;
}

function countStuckSignals(digest) {
  return stuckSignals(digest).length;
}

function renderDigestBlock(digest) {
  if (!digest) return '';
  const parts = [];
  parts.push(`<h3 style="font-size:15px;margin:20px 0 8px;border-top:1px solid #e5e5e5;padding-top:16px;">What changed in the last 24h</h3>`);

  const lines = digest.commits?.lines || [];
  if (lines.length) {
    parts.push(`<ul style="font-size:13px;margin:0 0 10px;padding-left:18px;color:#333;">${lines.map(l => `<li>${esc(l)}</li>`).join('')}</ul>`);
  } else {
    parts.push(`<p style="font-size:13px;color:#666;margin:0 0 10px;">No pipeline activity recorded${digest.errors.length ? '' : ', unusually quiet, worth a look'}.</p>`);
  }
  if (digest.commits?.mergedWork?.length) {
    parts.push(`<p style="font-size:12px;color:#555;margin:0 0 10px;"><strong>Fixes & features merged:</strong> ${digest.commits.mergedWork.map(esc).join(' · ')}</p>`);
  }

  const stuck = stuckSignals(digest);
  if (stuck.length) {
    parts.push(`<p style="font-size:13px;margin:0 0 4px;font-weight:700;color:#b45309;">⚠️ Possibly stuck / needs a look</p>`);
    parts.push(`<ul style="font-size:12px;margin:0 0 10px;padding-left:18px;color:#7c4a03;">${stuck.map(l => `<li>${l}</li>`).join('')}</ul>`);
  } else {
    parts.push(`<p style="font-size:13px;color:#15803d;margin:0 0 10px;">✅ Nothing looks stuck: no duplicate dispatches, no stranded worktrees, no review-count regressions.</p>`);
  }

  const openAuto = digest.stuck?.workspaces?.autoOpen?.length ?? null;
  if (openAuto != null) {
    parts.push(`<p style="font-size:12px;color:#666;margin:0 0 6px;">${openAuto} automated session${openAuto === 1 ? '' : 's'} currently open in cmux (🤖 tabs, none need you).</p>`);
  }
  if (digest.errors.length) {
    parts.push(`<p style="font-size:11px;color:#999;margin:0;">Couldn't check: ${digest.errors.map(esc).join(' · ')}</p>`);
  }
  return parts.join('\n');
}

module.exports = { summarizeCommits, parseWorkspaces, summarizeWorktrees, gatherDigest, renderDigestBlock, stuckSignals, countStuckSignals, hasMacStuckSources, stuckPipelineRow, ACTIONABLE_RECONCILE_KINDS, CORRELATABLE_RECONCILE_KINDS, RESOLVING_RECONCILE_KINDS };
