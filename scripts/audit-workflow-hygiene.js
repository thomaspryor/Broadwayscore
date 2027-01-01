#!/usr/bin/env node
/**
 * Guard: five workflow hygiene rules enforced at CI time.
 *
 * (a) NOTIFY-FAILURE: any workflow that runs on schedule/push/workflow_dispatch/
 *     workflow_run/pull_request must include the `notify-failure` composite action.
 *     This ensures failures surface in the daily digest and critical workflows can
 *     send real-time alerts. Added as LAST step in the last job.
 *
 * (b) PLAYWRIGHT: no workflow may contain inline `npx playwright install`. Use the
 *     shared composite action `.github/actions/setup-playwright` instead — it caches
 *     the browser install (~15s saved per run) and keeps browser versions consistent.
 *
 * (c) PUSH-WITH-RETRY: any `git push` to origin in a workflow must use
 *     `scripts/lib/push-with-retry.sh` rather than a bare `git push`. The retry
 *     script does automatic conflict resolution and exits 1 on failure; bare pushes
 *     either silently eat failures (`|| echo "::warning::..."`) or error out without
 *     retrying (the most common cause of "push conflict" opening-night incidents).
 *
 * (d) GIT-IDENTITY: any inline `git commit -m` on the root checkout (i.e. not
 *     inside a `uses:` composite-action call) must be preceded, in the same job,
 *     by a git identity setup — either inline `git config user.name`/`user.email`,
 *     or a `uses: ./.github/actions/setup-node` step with `configure-git: 'true'`
 *     (that composite action runs `git config --local` in the root checkout when
 *     the flag is set). Composite actions like checkout-core-data/push-core-data
 *     do NOT count — they configure git only inside their own nested checkout dirs
 *     (/tmp/core-data-checkout, data/review-texts), never the root checkout where
 *     these inline commits run. Without identity, `git commit` fails with
 *     "fatal: empty ident name" (task #659, discover-regional-serp-reviews.yml).
 *
 * (e) DEAD-EXIT-CODE-CAPTURE (widened by BRO-4480 to any `VAR=$?`/`echo $?` in
 *     any run: block, workflows AND .github/actions, since bash -e is the GHA
 *     default — see findPipefailDeadExitCodeEcho). Original scope: within a
 *     single `run:` block that sets `pipefail`
 *     (e.g. `set -o pipefail`), a bare `echo $?` (or `echo "$?" >`) is dead
 *     code. GHA's default shell is `bash -eo pipefail` — when a `set -o
 *     pipefail` pipeline earlier in the SAME step fails, `-e` aborts the step
 *     right there, so a bare `echo $?` on a later line never runs and the
 *     exit-code file it was meant to write is never created (task #663
 *     discover-historical-shows.yml, task #667 update-show-status.yml — both
 *     shipped independently, caught only by manual review). The fix is to
 *     guard the pipeline with `|| EC=$?` (making the assignment, not the
 *     pipeline, the statement `-e` sees) and echo the captured variable
 *     instead of `$?` directly. A bare `echo $?` on the same line as an
 *     earlier `||` (`cmd || echo $?`, `cmd || { echo $?; }`, `cmd ||
 *     (echo $?)`) is fine — that's reachable, since the `||` already
 *     protects the statement from `-e`.
 *     Scope note: this only fires when the block sets `pipefail` explicitly
 *     (matching both real incidents). GHA's shell already runs `-eo
 *     pipefail` by default even without an explicit `set` line, so a bare
 *     `echo $?` after an unguarded pipe can be dead code there too — but
 *     firing on every implicit-default case would flag most `echo $?` in
 *     the ~215 workflows here. Left as a known gap rather than a rule that
 *     drowns real hits in noise.
 *
 * (f) NEVER-RUN COVERAGE (advisory, task #737): a workflow registered on
 *     GitHub Actions with a LIFETIME run count of zero means its checkout /
 *     secrets / npm / script path has never once been exercised — the same
 *     class as #657 and #688. Detector is the pure `findNeverRunWorkflows`
 *     in scripts/lib/workflow-run-coverage.js (unit-tested in
 *     tests/unit/workflow-run-coverage.test.mjs); this file owns the GitHub
 *     API call and never fails the gate on what it finds — it's a warning
 *     row, printed here and written to data/audit/workflow-run-coverage.json
 *     for health-check.js's daily digest to surface next to the repeat-
 *     failure rows. Requires GH_TOKEN/GITHUB_TOKEN — silently skipped
 *     without one (e.g. this job's default CI environment). Also skipped on
 *     ordinary push-triggered runs to keep the blocking lint-workflows job
 *     fast; it runs for real on the daily schedule tick or any manual/local
 *     invocation (`node scripts/audit-workflow-hygiene.js`).
 *
 * (g) CORE-DATA-PUSH (task #1442): a `git add` of a specific `data/<file>`
 *     path — where `<file>` is one of push-core-data's CORE_FILES (read live
 *     from `.github/actions/push-core-data/action.yml`, never hardcoded here)
 *     — with no `uses: ./.github/actions/push-core-data` step in the SAME
 *     job. push-core-data's snapshot-diff logic is anchored to
 *     /tmp/core-data-snapshot, written by checkout-core-data at the start of
 *     that job — a private-repo push from a DIFFERENT job can't see the
 *     write, so this must be job-scoped like rule (d). This is the exact bug
 *     class fixed in task #1441 (update-tony-awards.yml git-added
 *     awards.json to the public repo but never pushed it to the private
 *     data repo, so the scrape silently never persisted). Scope note: only
 *     explicit `git add data/<file>` is checked, not broad `git add -A`/`.`
 *     — ingest-urls.yml's `git add -A` inside a `cd data/review-texts`
 *     subdirectory would be a false positive under a broader match, and the
 *     narrower signal is the one that actually recurred historically.
 *     Known gap (mirrors rule (e)'s scope note above): a `git add \` with the
 *     CORE_FILES path on a shell line-continuation is not detected — the
 *     matcher requires `git add` and `data/<file>` on the same physical
 *     line. No live workflow hits this today (checked at introduction,
 *     task #1442), but the idiom exists elsewhere in this repo
 *     (opening-night-checklist.yml, weekly-video-reviews.yml), so a future
 *     core-data write using it would slip past this gate silently.
 *
 * (h) DEAD-COMMIT-STEP (task #1461, generalizes #1460's manual sweep): a job
 *     that inline `git commit`s on the root checkout and also pushes (bare
 *     `git push` or `push-with-retry.sh`), but has ZERO `git add` anywhere in
 *     the job — including via one of the shared helper scripts that perform
 *     the add internally (`stage-data-changes.sh`, `git-add-existing.sh`, `stage-review-texts.js`,
 *     `safe-sync-review-texts.sh`, `sync-audit-checkout.sh`). Unlike rule
 *     (f)'s advisory posture, this one is unambiguous regardless of what the
 *     commit was meant to capture: a commit step with nothing ever staged is
 *     permanent dead code — `git commit` exits non-zero on a clean tree, so
 *     either the step silently no-ops (if guarded with `|| true`/`continue-
 *     on-error`) or fails every single run. Same job-scoped parsing as rules
 *     (d)/(g) — a `git add` in a DIFFERENT job doesn't stage anything for
 *     this job's checkout. Found by hand twice (task #1460's audit gap fix,
 *     then a 6-workflow cousin sweep) before being generalized here.
 *
 * (i) SHORT-PUSH-TIMEOUT (BRO-386): a step whose `run:` block calls
 *     push-with-retry.sh but sets its own `timeout-minutes:` at or below the
 *     script's PUSH_DEADLINE_SEC budget (240s = 4min default, or an inline
 *     `PUSH_DEADLINE_SEC=N` override on the same line if present) — with NO
 *     buffer left for a step-level SIGTERM/SIGKILL to land mid-`git rebase`.
 *     A step killed mid-rebase can leave a stale REBASE_HEAD/MERGE_HEAD
 *     marker behind, which push-with-retry.sh's own BRO-142 guard then
 *     refuses to run on top of on the NEXT push in the same job — turning
 *     one tight timeout into a hard failure for every later push step too.
 *     Reproduced live: BRO-386's own first draft shipped a 3-minute
 *     "Commit acceptance recheck ledger" step against the 4-minute default
 *     deadline, caught only by ship-check review before it merged. Same
 *     buffer convention as the pre-existing "Acceptance recheck (shadow
 *     mode)" step in data-health-check.yml (5-min step timeout deliberately
 *     outlives its own 3-min script budget).
 *
 * (j) SINGLE-QUOTE-APOSTROPHE (BRO-450): a multi-line `<cmd> -e '` ... `'`
 *     shell argument (the inline `node -e '...'` convention used throughout
 *     this repo) whose body contains a stray apostrophe/single-quote before
 *     the line meant to close it. Bash single-quoted strings have no escape
 *     mechanism, so the first embedded `'` — even inside a JS comment
 *     ("previous incident's cooldown") — ends the string early and the rest
 *     is fed to the shell as loose tokens, producing a parse-time
 *     `SyntaxError` in the embedded script. check-cron-health.yml's
 *     "Resolve recovered cron conditions" step shipped exactly this bug: it
 *     failed on every single invocation, so `resolveCondition()` never ran
 *     and the cron-health-chronic escalation condition could never self-clear
 *     (run 32253007200).
 *
 * (z) DOUBLE-QUOTE-EVAL (BRO-4047): an unescaped double quote inside a
 *     double-quoted eval sends the remaining source to bash, including JS
 *     comments. The pure detector walks shell quote state and escapes,
 *     excluding shell comments, heredocs and actions/github-script blocks.
 *     Validated against the full workflow corpus before enabling the rule.
 *
 * (l) PAID-PROVIDER-ON-PUSH (BRO-2984): a workflow that triggers `on: push:`
 *     must not hand a paid provider's credentials to any step, and must not
 *     invoke a known paid sweep command. test.yml's `data-validation` job ran
 *     `validate-show-venue.js --all-provisional` with SCRAPINGBEE_API_KEY +
 *     BRIGHTDATA_TOKEN in its step `env:` on EVERY push to main — 222 rows in
 *     data/audit/scraper-spend-ledger.jsonl attributed to workflow "Test Suite"
 *     in a ~2-day window, re-fetching ~86 Playbill pages per push. A unit-test
 *     workflow must not spend money at paid providers on every push. Detector is
 *     the pure scanWorkflow() in scripts/lib/paid-provider-push-scan.js, shared
 *     with scripts/lib/test-yml-no-paid-providers.test.mjs so the blocking gate
 *     and the unit test can never disagree about what counts as a violation.
 *     A `secrets.X != ''` PRESENCE TEST is deliberately not a violation — it
 *     decides whether to skip and never passes the value to a process.
 *
 * (n) AUDIT-DIR-GLOB (advisory, BRO-3990): a `git add`/`git-add-existing.sh`
 *     line staging a `data/audit/` pathspec with no FIXED basename — either a
 *     bare directory (`git add data/audit/`, `git add
 *     data/audit/pipeline-health/`) or a wildcard basename (`git add
 *     data/audit/*.json`) — rather than an explicit file list. Detector is
 *     the pure findBareAuditDirectoryGlobs() in scripts/lib/audit-workflow-
 *     hygiene-rules.js. scripts/lib/api-fallback-writer-drift.js's static
 *     scanner matches apiFallbackSafe registry claims against the LITERAL
 *     basename string after `git add` on the same command — neither a
 *     directory pathspec nor a `*`-glob ever contains that literal string, so
 *     a NEW single-writer data/audit/*.json file swept up by one of these is
 *     invisible to the scanner in both directions. That silent gap is exactly
 *     what BRO-2722 found in llm-ensemble-score.yml (progress-watch-
 *     state.json staged via the bare-directory shape, never registered,
 *     poisoning push-with-retry.sh's Git Data API fallback on every scheduled
 *     run). ADVISORY ONLY — printed, never counted toward the blocking
 *     `total` — since both idioms are already used intentionally across ~30
 *     workflows combined and retroactively failing all of them would need a
 *     blanket exemption pass for a risk that's real but not urgent per-file;
 *     see findBareAuditDirectoryGlobs's
 *     own doc comment for the full reasoning.
 *
 * (o) FULL-BLOB-CHECKOUT (advisory, BRO-4231): an actions/checkout `with:`
 *     block that sets `fetch-depth: 0` without `filter: blob:none`. Full
 *     history is kept on purpose (merge-base for push-with-retry.sh; the #209
 *     parentless-root incident) but a full-BLOB clone of this repo costs ~24
 *     min per checkout versus ~30 s blobless (llm-ensemble-score.yml runs
 *     36523767401 vs 36672742657). Detector is the comment-aware pure
 *     findFullBlobFullHistoryCheckouts() in scripts/lib/audit-workflow-
 *     hygiene-rules.js; workflow files only (composite actions expose
 *     fetch-depth as an input). ADVISORY ONLY. Exempt a step that really
 *     needs every historical blob (git filter-repo, blame, log -p) with
 *     `# hygiene-full-blobs-ok: <reason>` on that step.
 *
 * (z) UNBOUNDED-GIT-NETWORK (advisory, BRO-5972/BRO-6029): a git clone/fetch/pull/push in a run block
 *     with no wall-clock cap, so a stalled transfer waits for the job timeout.
 *     Wrap it as `git_net <secs> clone|fetch|pull|push ...` (scripts/lib/git-net-timeout.sh).
 *     Scans workflows and composite actions. Detector and its limits:
 *     findUnboundedGitNetworkCommands() in scripts/lib/audit-workflow-hygiene-rules.js.
 *     Calls inside push-with-retry.sh are bounded by that helper.
 *     ADVISORY ONLY (CLAUDE.md §19).
 *     (z2) also reports a `git_net` call that comes before its run block
 *     sources git-net-timeout.sh (exit 127 at runtime): findGitNetUsedBeforeSource().
 *
 * Exemption annotations (add inside the workflow YAML — anywhere in the file):
 *   # hygiene-full-blobs-ok: <reason>     — (on the checkout step) skip full-blob-checkout check
 *   # hygiene-notify-ok: <reason>          — skip notify-failure check for this workflow
 *   # hygiene-playwright-ok: <reason>      — skip playwright check for this workflow
 *   # hygiene-push-ok: <reason>            — skip push-with-retry check for this workflow
 *   # hygiene-git-identity-ok: <reason>    — skip git-identity check for this workflow
 *   # hygiene-echo-exitcode-ok: <reason>   — skip dead-exit-code-capture check for this file
 *   # hygiene-exitcode-ok: <reason>        — skip it for ONE capture line (rule e, BRO-4480)
 *   # hygiene-core-data-push-ok: <reason>  — skip core-data-push check for this workflow
 *   # hygiene-dead-commit-ok: <reason>     — skip dead-commit-step check for this workflow
 *   # hygiene-push-timeout-ok: <reason>    — skip short-push-timeout check for this workflow
 *   # hygiene-push-perm-ok: <reason>       — skip root-push-without-contents-write check (rule v, BRO-5302)
 *   # hygiene-dispatch-perm-ok: <reason>   — skip dispatch-without-actions-write check (rule w, BRO-5302)
 *   # hygiene-quote-apostrophe-ok: <reason> — skip single-quote-apostrophe check for this workflow
 *   # paid-provider-ok: <reason>          — skip paid-provider-on-push check for this workflow
 *   # hygiene-cache-runid-ok: <reason>    — skip run-id-keyed actions/cache check for this file
 *   # hygiene-audit-glob-ok: <reason>     — skip bare-audit-dir-glob check for this workflow
 *   # hygiene-short-timeout-ok: <reason>  — (in the job) skip rule (r), short core-data job timeout (BRO-4266)
 *   # hygiene-unbounded-clone-ok: <reason> — (on the command line or the line above) skip rule (z) (BRO-5972)
 *
 * (ae) EXPRESSION-SIZE (BRO-7306): a `run:` block that contains any `${{ }}` is
 *      evaluated by GitHub as one expression, the whole script included, capped
 *      at 21,000 characters. Past the cap the workflow file is invalid: no
 *      schedule, dispatch or push run can start and nothing pages. BRO-7198
 *      took opening-night-orchestrator.yml's Polling loop from 15,866 to 21,020
 *      and the orchestrator could not run for a day. Fires at 19,000 bytes;
 *      fix by moving every `${{ }}` into the step `env:`. Covers workflows and
 *      composite actions. No exemption marker.
 *
 * No external deps. Parsed with plain regex, consistent with
 * audit-workflow-concurrency.js and audit-cron-health-coverage.js.
 *
 * (p) STAGE-WITHOUT-COMMIT (BRO-4897): a step that stages files (`git add`,
 *     `git rm --cached`, or a staging helper) and then calls push-with-retry.sh
 *     with no `git commit` / commit-or-amend.sh in between. push-with-retry.sh
 *     only pushes commits ("Before calling: add + commit must already be
 *     done"), so the staged files are silently never persisted while the run
 *     stays green. send-follow-notifications.yml did this: its digest never
 *     saved and one follower got the same Hamilton email 7 Mondays running.
 *     Exempt with `# hygiene-stage-no-commit-ok: <reason>`.
 * (bro-10307) A step that runs `cd <subdir>`, then a repo-relative scripts/ path.
 *     Exempt with `# hygiene-cd-script-ok: <reason>`.
 */
const fs = require('fs');
const { readWorkflowFilesOrFailClosed } = require('./lib/workflow-glob-guard.js');
const path = require('path');
const { scheduledCheckoutAdvisory } = require('./lib/root-checkout-retry.js');
const https = require('https');
const { findNeverRunWorkflows, hasNeverRunOkMarker, findRunRetentionHorizon } = require('./lib/workflow-run-coverage');
const {
  indentOf,
  findJobBoundaries,
  runLineMatches,
  findMissingGitIdentityCommits,
  findCoreFileWritesWithoutPush,
  findDeadCommitSteps,
  findPipefailDeadExitCodeEcho,
  extractSingleQuotedEvalBodies,
  findUnescapedDoubleQuotesInDoubleQuotedEval,
  findBareAuditDirectoryGlobs,
  findFullBlobFullHistoryCheckouts,
  findShortCoreDataJobTimeouts,
  CORE_DATA_JOB_MIN_TIMEOUT,
  findGitDiffOnIgnoredPaths,
  findNodeTeeWithoutPipefail,
  findMaskedPushFailures,
  findRestFallbackUnprovenPaths,
  findPushWithoutWritePermission,
  findDispatchWithoutActionsWrite,
  findScriptWithoutDispatchToken,
  findStringInputInterpolation,
  findOutsiderTextInScripts,
  findCompositeShellHazards,
  findUnboundedGitNetworkCommands,
  findGitNetUsedBeforeSource,
  findMissingTopLevelPermissions,
  findUnpinnedActionUses,
  findUnpinnedSupabaseCli,
  findEolNodeVersions,
  findStrictAdvisoryWithoutAlert,
  findOversizedExpressionRunBlocks,
  EXPRESSION_MAX_LENGTH,
} = require('./lib/audit-workflow-hygiene-rules');
const { scanWorkflow: scanPaidProviders } = require('./lib/paid-provider-push-scan');
const { execFileSync } = require('child_process');
const { checkBudget } = require('./lib/github-api-budget.js');

const WORKFLOW_DIR = process.env.HYGIENE_WORKFLOW_DIR || path.join(__dirname, '..', '.github', 'workflows'); // env override: CLI exit-code tests
// Rule (m) also audits composite actions. The bug that motivated it
// (BRO-3887) lived in .github/actions/checkout-core-data/action.yml, which a
// workflows-only scan would never have seen.
const ACTIONS_DIR = path.join(__dirname, '..', '.github', 'actions');

/**
 * Rule (m): an actions/cache key containing `github.run_id` (BRO-3887).
 *
 * A run-id-keyed cache never dedupes — every job of every run mints a new
 * entry. .github/actions/checkout-core-data did exactly this across 284
 * invocations in 191 workflow files, saving a 3.4 GiB clone each time. The repo
 * hit 28.06 GiB against GitHub's 10 GiB per-repo limit, so LRU eviction cleared
 * the whole namespace roughly hourly. The visible damage was scraper spend, not
 * build time: the 22 KB SERP cache (scripts/lib/serp-cache.js) never survived
 * between runs, so gather-reviews.js re-paid for the same SERP queries 8x a day
 * and went from 360 to 9,178 credits/day on flat dispatch volume.
 *
 * Pure and exported so tests/unit can assert against the real matcher.
 * Returns [{ line, key, message }]. Deliberately narrow: only `key:` lines
 * (never `restore-keys:`, where a run-id prefix is meaningless) belonging to an
 * actions/cache step. A deliberate per-run cache (vercel-deploy.yml keys one
 * per deploy on purpose) exempts itself with `# hygiene-cache-runid-ok:`.
 */
function findRunIdKeyedCaches(raw) {
  const lines = raw.split('\n');
  const hits = [];

  // Exemption is SCOPED to a step, not the whole file (ship-check finding): a
  // single file-level comment used to exempt every cache in the file, so a
  // future 3.4 GiB cache added to gather-reviews.yml — which legitimately has
  // two tiny run-id caches — would have shipped silently. The marker must sit
  // inside the step, or in the comment block immediately above it.
  const EXEMPT = 'hygiene-cache-runid-ok:';

  const indentOf = (l) => (l.match(/^(\s*)/) || ['', ''])[1].length;
  const isComment = (l) => /^\s*#/.test(l);
  const isBlank = (l) => /^\s*$/.test(l);

  // Does a `- ` step starting at `i` carry the exemption, either in its own body
  // or in the contiguous comment block directly above it?
  function stepIsExempt(i, stepIndent, bodyEnd) {
    for (let j = i; j < bodyEnd; j++) if (lines[j].includes(EXEMPT)) return true;
    for (let j = i - 1; j >= 0; j--) {
      if (isBlank(lines[j])) continue;
      if (!isComment(lines[j])) break;
      if (lines[j].includes(EXEMPT)) return true;
    }
    return false;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (isComment(line)) continue;
    const item = line.match(/^(\s*)-\s/);
    if (!item) continue;
    const stepIndent = item[1].length;

    // Find where this step's body ends: the next `- ` at the same-or-lower
    // indent, or the next non-comment line at a strictly lower indent (a
    // dedented map key ends the list). This also fixes the false positive where
    // a later bare `key:` outside the step was still attributed to it.
    let bodyEnd = lines.length;
    for (let j = i + 1; j < lines.length; j++) {
      if (isBlank(lines[j]) || isComment(lines[j])) continue;
      const ind = indentOf(lines[j]);
      const isItem = /^\s*-\s/.test(lines[j]);
      if ((isItem && ind <= stepIndent) || ind < stepIndent) { bodyEnd = j; break; }
    }

    const body = lines.slice(i, bodyEnd);
    // Quotes are optional around `uses:` (ship-check finding).
    const usesCache = body.some((l) =>
      /^\s*-?\s*uses:\s*['"]?actions\/cache(\/(restore|save))?@/.test(l),
    );
    if (!usesCache) continue;
    if (stepIsExempt(i, stepIndent, bodyEnd)) continue;

    for (let k = 0; k < body.length; k++) {
      const m = body[k].match(/^(\s*)key:\s*(.*)$/);
      if (!m) continue;
      let value = m[2].trim();
      // Block scalars (`key: >-`, `|`, `>`, `|-`) put the value on the FOLLOWING
      // more-indented lines. Matching only the `key:` line captured the literal
      // ">-" and returned zero hits — a one-line bypass of this entire guard
      // (ship-check finding, confirmed by mutation).
      if (/^[|>][-+]?\d*$/.test(value)) {
        const keyIndent = m[1].length;
        const parts = [];
        for (let n = k + 1; n < body.length; n++) {
          if (isBlank(body[n])) { parts.push(''); continue; }
          if (indentOf(body[n]) <= keyIndent) break;
          parts.push(body[n].trim());
        }
        value = parts.join(' ').trim();
      }
      if (/github\.run_id/.test(value)) {
        const lineNo = i + k + 1;
        hits.push({
          line: lineNo,
          key: value,
          message: `line ${lineNo}: actions/cache key is run-id-scoped (${value}) — a new entry every job of every run`,
        });
      }
    }
  }
  return hits;
}
const REPO = 'thomaspryor/Broadwayscore';
const NEVER_RUN_MIN_AGE_DAYS = 30;
const NEVER_RUN_SNAPSHOT_PATH = path.join(__dirname, '..', 'data', 'audit', 'workflow-run-coverage.json');
const NEVER_RUN_CONCURRENCY = 8;

// Triggers that make a workflow user-visible enough to require failure notifications.
const NOTIFICATION_TRIGGERS = ['schedule:', 'push:', 'workflow_dispatch:', 'workflow_run:', 'pull_request:'];

/** Return true if the workflow's top-level `on:` block contains any of the listed triggers. */
function hasNotificationTrigger(raw) {
  const lines = raw.split('\n');
  const onIdx = lines.findIndex((l) => /^['"]?on['"]?\s*:/.test(l) && indentOf(l) === 0);
  if (onIdx === -1) return false;
  const onIndent = indentOf(lines[onIdx]);
  for (let i = onIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') continue;
    if (indentOf(line) <= onIndent) break; // left the `on:` block
    for (const trigger of NOTIFICATION_TRIGGERS) {
      if (line.includes(trigger)) return true;
    }
  }
  return false;
}

/**
 * Read push-core-data's live CORE_FILES list straight from its action.yml
 * (the single `CORE_FILES="..."` assignment in the "Sync core data files to
 * checkout" step) so this gate never carries its own second copy to drift
 * out of sync — that drift is exactly what made
 * scripts/migrate-add-core-data-push.js's hardcoded 9-file list stale (task
 * #1442).
 */
function getCoreFilesFromPushAction() {
  const actionPath = path.join(__dirname, '..', '.github', 'actions', 'push-core-data', 'action.yml');
  const raw = fs.readFileSync(actionPath, 'utf8');
  const match = raw.match(/CORE_FILES="([^"]+)"/);
  if (!match) {
    throw new Error(`Could not find CORE_FILES="..." in ${actionPath}`);
  }
  return match[1].split(/\s+/).filter(Boolean);
}

/**
 * Rule (j): validate every embedded `-e '...'`/`-p '...'` eval body — EXACTLY
 * as bash would parse it, via extractSingleQuotedEvalBodies's real quote-
 * splitting (not a line-oriented guess) — as syntactically valid JS via
 * `node --check`. A stray apostrophe/single-quote anywhere in the body
 * (prose in a comment is the common case) closes the bash string early and
 * always leaves a broken JS fragment behind, which fails `node --check` with
 * a real SyntaxError — this is what broke check-cron-health.yml's
 * `resolveCondition()` call on every single run in BRO-450 (run 32253007200:
 * `SyntaxError: Unexpected end of input`). Needs a live `node` binary
 * (process access — why this lives here, not in the pure rules lib).
 */
function findUnescapedApostrophesInSingleQuotedEval(raw) {
  const violations = [];
  for (const { startLine, body, esm } of extractSingleQuotedEvalBodies(raw)) {
    if (!body.trim()) continue;
    const args = esm ? ['--input-type=module', '--check', '-'] : ['--check', '-'];
    try {
      execFileSync(process.execPath, args, {
        input: body,
        stdio: ['pipe', 'ignore', 'pipe'],
      });
    } catch (err) {
      const stderr = err.stderr ? err.stderr.toString() : err.message;
      const firstMeaningfulLine =
        stderr.split('\n').find((l) => /Error/.test(l)) || stderr.split('\n')[0] || 'node --check failed';
      violations.push({ startLine, message: firstMeaningfulLine.trim() });
    }
  }
  return violations;
}

const DEFAULT_PUSH_DEADLINE_SEC = 240; // push-with-retry.sh's own PUSH_DEADLINE_SEC default

/**
 * The last step of a job has no next sibling step to bound its body slice —
 * `lines.length` was used instead, which bleeds the NEXT job's preamble
 * (its `needs:`/`if:`/`runs-on:`/`timeout-minutes:` job-level keys, which sit
 * between that job's own header and its first `- name:` step) into the
 * PRECEDING job's last step. That falsely attributed an unrelated job's
 * `timeout-minutes:` to a push-with-retry.sh step in a different job
 * entirely (BRO-3389 ship-check finding — caught a real false positive on
 * update-show-status.yml's catchup-zero-review-shows job). Job keys sit at
 * 2-space indent (`  job-name:`), one level shallower than a step's 6-space
 * `      - name:`, so the first such line at or after a step's start caps
 * the slice.
 */
function capEndAtNextJobBoundary(lines, startLine, endLine) {
  for (let i = startLine + 1; i < endLine; i++) {
    if (/^ {2}\S.*:\s*$/.test(lines[i]) || /^ {2}\S.*:\s+\S/.test(lines[i])) return i;
  }
  return endLine;
}

/**
 * Rule (i): a step whose `run:` block calls push-with-retry.sh but declares
 * `timeout-minutes:` at or below the script's own internal push deadline —
 * zero buffer for the step to be killed BEFORE the script's own graceful
 * exit, risking a mid-rebase SIGKILL that leaves a stale REBASE_HEAD marker
 * for the next push step in the job to trip over. Step-scoped (name-indent
 * 6, matching this file's other step-level rules) rather than job-scoped —
 * `timeout-minutes:` is a per-step key, and a single job can legitimately mix
 * a tight-timeout non-push step with a properly-buffered push step.
 */
function findShortPushTimeoutSteps(raw) {
  const violations = [];
  const lines = raw.split('\n');

  const stepStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^ {6}- name:\s*(.+?)\s*$/);
    if (m) stepStarts.push({ name: m[1].replace(/^['"]|['"]$/g, ''), startLine: i });
  }

  for (let idx = 0; idx < stepStarts.length; idx++) {
    const { name, startLine } = stepStarts[idx];
    const rawEndLine = idx + 1 < stepStarts.length ? stepStarts[idx + 1].startLine : lines.length;
    const endLine = capEndAtNextJobBoundary(lines, startLine, rawEndLine);
    const bodyLines = lines.slice(startLine, endLine);
    const bodyText = bodyLines.join('\n');

    const pushLine = bodyLines.find((l) => /push-with-retry\.sh/.test(l) && !l.trimStart().startsWith('#'));
    if (!pushLine) continue;

    const timeoutMatch = bodyText.match(/^\s*timeout-minutes:\s*(\d+)\s*$/m);
    if (!timeoutMatch) continue; // no explicit step timeout — inherits job-level, a different (already-known) concern
    const timeoutSec = parseInt(timeoutMatch[1], 10) * 60;

    const deadlineMatch = pushLine.match(/PUSH_DEADLINE_SEC=(\d+)/);
    const deadlineSec = deadlineMatch ? parseInt(deadlineMatch[1], 10) : DEFAULT_PUSH_DEADLINE_SEC;

    if (timeoutSec <= deadlineSec) {
      violations.push({
        name,
        lineNum: startLine + 1,
        timeoutMin: parseInt(timeoutMatch[1], 10),
        deadlineSec,
      });
    }
  }

  return violations;
}

/**
 * Rule (y): a step that runs scripts/rebuild-all-reviews.js with a step
 * `timeout-minutes:` too small for the rebuild (BRO-5426). One rebuild takes
 * 3.5-5 min on CI (2026-10-15); the poller's fast_path step sat at 5 and failed
 * about half its runs mid-rebuild, paging the owner once per failure streak.
 * Requires 20 min for one rebuild call and 5 + 10 per call beyond that (a step
 * that retries the rebuild needs 25): a cold rebuild takes 14-19 min (BRO-7117). Steps with no explicit timeout inherit the job
 * timeout and are not flagged. Only real (non-comment) `node ...rebuild-all-reviews.js`
 * invocations count, so `paths:` lists and alert text that name the file do not.
 */
const REBUILD_CALL_RE = /\bnode\s+(?:\.\/)?scripts\/rebuild-all-reviews\.js\b/;
function findShortRebuildTimeoutSteps(raw) {
  const violations = [];
  const lines = raw.split('\n');
  const stepStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^ {6}- name:\s*(.+?)\s*$/);
    if (m) stepStarts.push({ name: m[1].replace(/^['"]|['"]$/g, ''), startLine: i });
  }
  for (let idx = 0; idx < stepStarts.length; idx++) {
    const { name, startLine } = stepStarts[idx];
    const rawEndLine = idx + 1 < stepStarts.length ? stepStarts[idx + 1].startLine : lines.length;
    const endLine = capEndAtNextJobBoundary(lines, startLine, rawEndLine);
    const bodyLines = lines.slice(startLine, endLine);
    const calls = bodyLines.filter((l) => !l.trimStart().startsWith('#') && REBUILD_CALL_RE.test(l)).length;
    if (calls === 0) continue;
    // Step-level key only (8-space indent), so a `with:` input of the same name is
    // not read as the step's timeout; tolerate quotes and a trailing comment.
    const timeoutMatch = bodyLines.join('\n').match(/^ {8}timeout-minutes:\s*['"]?(\d+)['"]?\s*(?:#.*)?$/m);
    if (!timeoutMatch) continue;
    const timeoutMin = parseInt(timeoutMatch[1], 10);
    // BRO-7117: a cold rebuild (row cache invalidated by any code change in its
    // require graph) took 14-19 min on CI on 2026-12-13 and killed two poller runs at
    // a 15-min cap. Floor: 20 min for one call, 5 + 10 per call after that.
    const requiredMin = Math.max(20, 5 + 10 * calls);
    if (timeoutMin < requiredMin) {
      violations.push({ name, lineNum: startLine + 1, timeoutMin, requiredMin, calls });
    }
  }
  return violations;
}

/**
 * Rule (y2) (BRO-8012, blocking since BRO-8013): a step that runs scripts/rebuild-all-reviews.js
 * with no restore of the fingerprint memo (.cache/rebuild-fp-cache.json) earlier
 * in the same job. Cold, the rebuild re-runs ~165s+ of cleanText work and took
 * 12-34 min on the opening-night poller, past its 10-min step timeout, which
 * paged the owner on every review night. A wall-clock budget is flaky on shared
 * runners; a cold rebuild is the structural cause, so this flags that instead.
 * Exempt a job with `# hygiene-rebuild-memo-ok: <reason>` anywhere in it.
 */
const MEMO_PATH_RE = /rebuild-fp-cache\.json/;

// Split an `if:` expression on top-level `&&` (outside parentheses).
function splitTopLevel(expr, op) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < expr.length; i++) {
    const c = expr[i];
    if (c === '(') depth++;
    if (c === ')') depth--;
    if (depth === 0 && expr.startsWith(op, i)) {
      parts.push(cur);
      cur = '';
      i += op.length - 1;
      continue;
    }
    cur += c;
  }
  parts.push(cur);
  return parts.map((p) => p.trim().replace(/\s+/g, ' ')).filter(Boolean);
}
function stripOuterParens(expr) {
  if (!expr.startsWith('(') || !expr.endsWith(')')) return expr;
  let depth = 0;
  for (let i = 0; i < expr.length; i++) {
    if (expr[i] === '(') depth++;
    if (expr[i] === ')') depth--;
    if (depth === 0 && i < expr.length - 1) return expr;
  }
  return expr.slice(1, -1).trim();
}
function conjuncts(ifExpr) {
  if (!ifExpr) return [];
  const e = ifExpr.replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim();
  return splitTopLevel(e, '&&');
}
/**
 * True when the restore step runs whenever the rebuild step runs, judged
 * conservatively from their `if:` lines: every top-level conjunct of the
 * restore's condition must be a top-level conjunct of the rebuild's, or a
 * parenthesized `a || b` with one disjunct that is.
 */
function restoreCoversRebuild(restoreIf, rebuildIf) {
  // A restore with no `if:` runs only on success(); a rebuild gated on always()
  // still runs after an earlier failure, cold (BRO-8013 review).
  // GitHub adds an implicit success() to any `if:` with no status function, so a
  // restore like `x == 'true'` is skipped after an earlier failure too.
  const STATUS_FN = /\b(?:always|failure|cancelled|success)\s*\(/;
  if (!STATUS_FN.test(restoreIf || '') && /\b(?:always|failure)\s*\(\)|!\s*cancelled\s*\(\)/.test(rebuildIf || '')) return false;
  const have = new Set(conjuncts(rebuildIf));
  return conjuncts(restoreIf).every((c) => {
    if (have.has(c)) return true;
    const inner = stripOuterParens(c);
    return inner !== c && splitTopLevel(inner, '||').some((d) => have.has(d));
  });
}

/** Step bounds and single-line `if:` for the step that contains line i. */
function stepAt(lines, i, jobStart) {
  let start = i;
  while (start > jobStart && !/^ {6}- /.test(lines[start])) start--;
  let end = i + 1;
  while (end < lines.length && !/^ {6}- /.test(lines[end]) && !/^ {0,2}\S/.test(lines[end])) end++;
  let ifExpr = null;
  for (let k = start; k < end; k++) {
    const m = lines[k].match(/^ {6}(?:- | {2})if:\s*(.+?)\s*$/);
    if (!m) continue;
    if (/^[|>][-+]?$/.test(m[1])) {
      // Block-scalar `if: |` / `if: >`: the expression is the indented lines below.
      const body = [];
      for (let j = k + 1; j < end && (/^ {10,}\S/.test(lines[j]) || !lines[j].trim()); j++) if (lines[j].trim()) body.push(lines[j].trim());
      ifExpr = body.join(' ');
    } else {
      ifExpr = m[1].replace(/^['"]|['"]$/g, '');
    }
    break;
  }
  // Only a cache restore step restores the memo (a save or rm step that names the file does not).
  const isRestore = lines.slice(start, end).some((l) => /^ {6}(?:- | {2})uses:\s*actions\/cache(?:\/restore)?@/.test(l));
  return { start, ifExpr, isRestore };
}

function findRebuildWithoutMemoRestore(raw) {
  const violations = [];
  const lines = raw.split('\n');
  let inJobs = false;
  let jobName = null;
  let jobStart = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\S/.test(line)) { inJobs = /^jobs:\s*$/.test(line); jobName = null; continue; }
    const jm = inJobs && line.match(/^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (jm) { jobName = jm[1]; jobStart = i; continue; }
    if (!jobName || line.trimStart().startsWith('#') || !REBUILD_CALL_RE.test(line)) continue;
    let jobEnd = i + 1;
    while (jobEnd < lines.length && !/^ {0,2}\S/.test(lines[jobEnd])) jobEnd++;
    if (lines.slice(jobStart, jobEnd).join('\n').includes('hygiene-rebuild-memo-ok:')) continue;
    const rebuildStep = stepAt(lines, i, jobStart);
    let covered = false;
    let gated = false;
    for (let k = jobStart; k < rebuildStep.start && !covered; k++) {
      if (lines[k].trimStart().startsWith('#') || !MEMO_PATH_RE.test(lines[k])) continue;
      const restoreStep = stepAt(lines, k, jobStart);
      if (!restoreStep.isRestore) continue;
      if (restoreCoversRebuild(restoreStep.ifExpr, rebuildStep.ifExpr)) covered = true;
      else gated = true;
    }
    if (!covered) {
      violations.push({
        job: jobName,
        lineNum: i + 1,
        text: line.trim(),
        reason: gated ? 'memo restore is gated on a condition the rebuild step does not share' : 'no memo restore earlier in the job',
      });
    }
  }
  return violations;
}

/**
 * Rule (bro-10307): `cd <subdir>` followed by a repo-relative `scripts/...`
 * call in the same run block. The path does not exist there, so the call exits
 * 127, and continue-on-error hides it: audit-cross-production.yml lost its
 * weekly commit that way. Subshells `(cd x && ...)` do not match; any later
 * `cd` to a parent, a variable or an absolute path resets the state.
 */
function findCdThenRepoScript(raw) {
  const hits = [];
  let dir = null;
  raw.split('\n').forEach((line, i) => {
    if (/^\s*#/.test(line)) return;
    let text = line;
    if (/^\s*- [\w-]+:/.test(line) || /^\s*run:/.test(line)) {
      dir = null;
      const inline = line.match(/^\s*(?:- )?run:\s*(.*)$/);
      if (!inline) return;
      text = inline[1];
    }
    // `cd x && cmd` on one line: look at each command in turn.
    for (const cmd of text.split(/&&|;/)) {
      const cd = cmd.match(/^\s*cd\s+([^\s)]+)/);
      if (cd) dir = /^["']?(\.\.|-|\/|~|\$)/.test(cd[1]) || cd[1] === '.' ? null : cd[1];
      else if (dir && /\b(bash|sh|node|source|npx tsx)(\s+-\S+)*\s+(\.\/)?scripts\//.test(cmd)) hits.push({ dir, lineNum: i + 1, text: line.trim() });
    }
  });
  return hits;
}

/**
 * Rule (p): stage, then push-with-retry.sh, with no commit in between (BRO-4897).
 * Step-scoped, same step parsing as rule (i). Comment lines are ignored.
 */
const STAGE_RE = /\bgit (add|rm --cached)\b|stage-data-changes\.sh|git-add-existing\.sh/;
const COMMIT_RE = /\bgit commit\b|commit-or-amend\.sh/;
function findStageWithoutCommitSteps(raw) {
  const violations = [];
  const lines = raw.split('\n');
  const stepStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^ {6}- name:\s*(.+?)\s*$/);
    if (m) stepStarts.push({ name: m[1].replace(/^['"]|['"]$/g, ''), startLine: i });
  }
  for (let idx = 0; idx < stepStarts.length; idx++) {
    const { name, startLine } = stepStarts[idx];
    const rawEndLine = idx + 1 < stepStarts.length ? stepStarts[idx + 1].startLine : lines.length;
    const endLine = capEndAtNextJobBoundary(lines, startLine, rawEndLine);
    const body = lines.slice(startLine, endLine).map((l) => (/^\s*(#|echo\b|printf\b)/.test(l) ? '' : l));
    for (let i = 0; i < body.length; i++) {
      if (!/push-with-retry\.sh/.test(body[i])) continue;
      let lastStage = -1;
      for (let j = i - 1; j >= 0; j--) {
        if (STAGE_RE.test(body[j])) { lastStage = j; break; }
      }
      if (lastStage === -1) continue;
      const committed = body.slice(lastStage, i + 1).some((l) => COMMIT_RE.test(l));
      if (!committed) violations.push({ name, lineNum: startLine + i + 1 });
    }
  }
  return violations;
}

// Mirrors scripts/llm-scoring/index.ts's mode-aware defaults. Kept as literals
// (this file is a standalone CI gate and must not import a TS module), and
// asserted against the real constants by the unit test so they cannot drift.
const BATCH_MODE_POLL_MINUTES = 20;
const INLINE_POLL_MINUTES = 0;

/**
 * Rule (k): a scoring step whose batch POLL BUDGET is not smaller than the
 * `timeout-minutes:` box around it.
 *
 * scripts/llm-scoring/index.ts drains an in-flight vendor batch at the start of
 * EVERY invocation (not just --batch runs). That drain polls for up to its
 * budget, then returns cleanly. If the budget is >= the step's own timeout, the
 * clean return is unreachable: Actions kills the step first, the step's
 * $GITHUB_OUTPUT counters are never written, and the opening-night pipeline gate
 * reads the missing counters as a hard stage failure — which is exactly how a
 * run with a green gather/collect/rebuild/deploy paged the owner as
 * "score: all 1 failed" on 2026-08-29..31.
 *
 * The budget is resolved the same way index.ts resolves it, so DELETING an
 * explicit flag can't bypass the rule — absence falls back to the mode default.
 */
function findShortBatchPollTimeoutSteps(raw) {
  const violations = [];
  const lines = raw.split('\n');

  const stepStarts = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^ {6}- name:\s*(.+?)\s*$/);
    if (m) stepStarts.push({ name: m[1].replace(/^['"]|['"]$/g, ''), startLine: i });
  }

  for (let idx = 0; idx < stepStarts.length; idx++) {
    const { name, startLine } = stepStarts[idx];
    const rawEndLine = idx + 1 < stepStarts.length ? stepStarts[idx + 1].startLine : lines.length;
    const endLine = capEndAtNextJobBoundary(lines, startLine, rawEndLine);
    const bodyLines = lines.slice(startLine, endLine).filter((l) => !l.trimStart().startsWith('#'));
    const bodyText = bodyLines.join('\n');

    if (!/llm-scoring\/index\.ts/.test(bodyText)) continue;

    const timeoutMatch = bodyText.match(/^\s*timeout-minutes:\s*(\d+)\s*$/m);
    if (!timeoutMatch) continue; // inherits the job timeout — a different concern
    const timeoutMin = parseInt(timeoutMatch[1], 10);

    // The flag may be assembled into an ARGS variable in a SEPARATE step and
    // interpolated here (llm-ensemble-score.yml builds `args` that way), so fall
    // back to a whole-file lookup before assuming the default. Over-approximating
    // toward the explicit value is the safe direction: it can only make the rule
    // read a real configured budget instead of a guessed one.
    const pollMatch =
      bodyText.match(/--batch-poll-minutes=(\d+)/) || raw.match(/--batch-poll-minutes=(\d+)/);
    const batchMode = /--batch(?![\w-])/.test(bodyText) || /--batch(?![\w-])/.test(raw);
    const budgetMin = pollMatch
      ? parseInt(pollMatch[1], 10)
      : batchMode
        ? BATCH_MODE_POLL_MINUTES
        : INLINE_POLL_MINUTES;

    if (budgetMin >= timeoutMin) {
      violations.push({
        name,
        lineNum: startLine + 1,
        timeoutMin,
        budgetMin,
        explicit: Boolean(pollMatch),
      });
    }
  }

  return violations;
}

const API_TIMEOUT_MS = 10_000;

/**
 * Minimal GitHub REST GET with a hard request timeout. Mirrors the shape of
 * audit-workflow-activity.js's apiGet but kept local — this file is a
 * standalone CI gate and shouldn't import a sibling script. A stalled
 * socket must not be able to hold this job open indefinitely (ship-check
 * finding, task #737): without a timeout, one hung connection burns the
 * entire lint-workflows job budget.
 */
function apiGet(url, token) {
  return new Promise((resolve, reject) => {
    const opts = {
      headers: {
        Authorization: `token ${token}`,
        Accept: 'application/vnd.github.v3+json',
        'User-Agent': 'bwsc-audit-workflow-hygiene',
      },
      timeout: API_TIMEOUT_MS,
    };
    const req = https
      .get(url, opts, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('error', reject);
        res.on('end', () => {
          if (res.statusCode === 200) {
            try {
              resolve(JSON.parse(body));
            } catch (err) {
              reject(err);
            }
          } else {
            reject(new Error(`GitHub API ${res.statusCode} for ${url}: ${body.slice(0, 200)}`));
          }
        });
      })
      .on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`GitHub API request timed out after ${API_TIMEOUT_MS}ms: ${url}`));
    });
  });
}

/** Bounded-concurrency map, matching the pool style in audit-workflow-activity.js. */
async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  const queue = items.map((item, i) => [item, i]);
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const [item, i] = queue.shift();
      results[i] = await fn(item);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Fetches every registered workflow's { file, createdAt } plus a lifetime
 * run count, then applies the pure detector. Returns { skipped: true,
 * reason } when there's no token or this is an ordinary push-triggered CI
 * run (kept fast); otherwise { skipped: false, offenders, totalChecked }.
 * Never throws — a network/API failure degrades to skipped, since this
 * check must never be able to fail the CI gate.
 */
async function checkNeverRunWorkflowCoverage(files) {
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (!token) {
    return { skipped: true, reason: 'no GH_TOKEN/GITHUB_TOKEN in env' };
  }
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (eventName === 'push' || eventName === 'pull_request') {
    return {
      skipped: true,
      reason: `live scan skipped on '${eventName}' trigger to keep lint-workflows fast (runs on schedule + manual)`,
    };
  }
  // BRO-4654: the scan costs ~1 call per workflow plus the listing pages, all
  // on a token whose hourly quota landings and deploys also need. Skip it
  // when that quota can't cover it plus a reserve for the required work.
  // +12: findRunRetentionHorizon's binary search (~log2 of the day range).
  const budget = await checkBudget({ cost: files.length + 15, token });
  if (!budget.ok) return { skipped: true, reason: `GitHub API budget: ${budget.reason}` };

  try {
    const workflows = [];
    let page = 1;
    for (;;) {
      const data = await apiGet(
        `https://api.github.com/repos/${REPO}/actions/workflows?per_page=100&page=${page}`,
        token,
      );
      const batch = data.workflows || [];
      for (const wf of batch) {
        const file = path.basename(wf.path);
        if (files.includes(file)) workflows.push({ file, createdAt: wf.created_at });
      }
      if (batch.length < 100) break;
      page++;
    }

    // Per-workflow failures (403/429/timeout/malformed body) resolve to
    // `null` here rather than throwing — one flaky run-count request must
    // never collapse the entire scan to "skipped" (ship-check finding,
    // task #737). A `null` count means "unknown", not "zero"; those
    // workflows are excluded from offender consideration below rather than
    // risking a false positive.
    const runCountEntries = await mapWithConcurrency(workflows, NEVER_RUN_CONCURRENCY, async (wf) => {
      try {
        const data = await apiGet(
          `https://api.github.com/repos/${REPO}/actions/workflows/${encodeURIComponent(wf.file)}/runs?per_page=1`,
          token,
        );
        return [wf.file, typeof data.total_count === 'number' ? data.total_count : null];
      } catch {
        return [wf.file, null];
      }
    });
    const unknownCountFiles = runCountEntries.filter(([, count]) => count === null).map(([file]) => file);
    const runCountsByFile = Object.fromEntries(
      runCountEntries.filter(([, count]) => count !== null),
    );
    const knownWorkflows = workflows.filter((wf) => !unknownCountFiles.includes(wf.file));

    // BRO-8728: a manual tool meant to sit idle until pressed opts out with a
    // `# never-run-ok: <reason>` line in its own file.
    const exemptFiles = knownWorkflows
      .map((wf) => wf.file)
      .filter((file) => {
        try {
          return hasNeverRunOkMarker(fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', file), 'utf8'));
        } catch {
          return false;
        }
      });
    // BRO-9200: GitHub prunes this repo's old runs on a sliding window, so a
    // workflow registered before the oldest retained run can read zero runs
    // only because its runs aged out. Find that horizon; a lookup failure
    // leaves it null (old behavior: flag, never hide).
    let retentionHorizon = null;
    try {
      const createdTimes = knownWorkflows.map((wf) => Date.parse(wf.createdAt)).filter(Number.isFinite);
      if (createdTimes.length) {
        retentionHorizon = await findRunRetentionHorizon({
          earliest: Math.min(...createdTimes),
          now: Date.now(),
          hasRunsBefore: async (isoDay) => {
            const data = await apiGet(
              `https://api.github.com/repos/${REPO}/actions/runs?per_page=1&created=${encodeURIComponent('<' + isoDay)}`,
              token,
            );
            return Array.isArray(data.workflow_runs) && data.workflow_runs.length > 0;
          },
        });
      }
    } catch (err) {
      console.warn(`[Workflow coverage] retention-horizon lookup failed (${err.message}); flagging every zero-run workflow`);
      retentionHorizon = null;
    }
    const detectorArgs = {
      workflows: knownWorkflows,
      runCountsByFile,
      now: Date.now(),
      minAgeDays: NEVER_RUN_MIN_AGE_DAYS,
      exemptFiles,
    };
    const offenders = findNeverRunWorkflows({ ...detectorArgs, retentionHorizon });
    // Zero-run workflows the horizon hid (their runs may have aged out): kept in the snapshot so the hiding is auditable.
    const retentionSuppressed = retentionHorizon === null
      ? []
      : findNeverRunWorkflows(detectorArgs).filter((f) => !offenders.includes(f));

    return {
      skipped: false,
      offenders,
      retentionSuppressed,
      retentionHorizon: retentionHorizon === null ? null : new Date(retentionHorizon).toISOString(),
      totalChecked: knownWorkflows.length,
      unknownCount: unknownCountFiles.length,
    };
  } catch (err) {
    return { skipped: true, reason: `API error: ${err.message}` };
  }
}

/**
 * Pure: does this CLI run do rule (f)'s live API scan? Only on explicit
 * opt-in (HYGIENE_NEVER_RUN_SCAN=1). health-check.js runs the same scan daily
 * and persists it, so a CLI scan is a duplicate unless someone asks for it.
 */
function neverRunCliScanDecision(env = {}) {
  if (env.HYGIENE_NEVER_RUN_SCAN === '1') return { run: true, reason: 'HYGIENE_NEVER_RUN_SCAN=1' };
  return {
    run: false,
    reason: 'live scan is opt-in here (HYGIENE_NEVER_RUN_SCAN=1); health-check.js runs it daily and persists the result',
  };
}

async function main() {
  const files = readWorkflowFilesOrFailClosed(WORKFLOW_DIR, { includeYaml: true })
    .sort();

  // BRO-5431: advisory first. Keep this separate from the blocking total and
  // isolate parser failures so this new rule cannot arm itself accidentally.
  try {
    const { auditDirectory } = require('./lib/missing-deps');
    const deps = auditDirectory(WORKFLOW_DIR, path.join(__dirname, '..'));
    for (const hit of deps.findings) {
      console.log(`::warning::missing-deps: ${hit.workflow} job ${hit.job} runs ${hit.script} before installing dependencies: ${hit.packages.join(', ')}. Use ./.github/actions/setup-node before this step.`);
    }
    if (deps.errors.length) console.log(`::warning::missing-deps: ${deps.errors.length} graph inspection error(s); coverage is incomplete. First: ${deps.errors[0].script}: ${deps.errors[0].error}`);
    console.log(`missing-deps (advisory): ${deps.scripts.length} script invocation(s), ${deps.findings.length} unmet eager dependency graph(s), ${deps.errors.length} inspection error(s)`);
  } catch (err) {
    console.log(`::warning::missing-deps inspection unavailable: ${err.message}`);
  }

  const violations = {
    notifyFailure: [],
    playwright: [],
    pushRetry: [],
    gitIdentity: [],
    echoExitcode: [],
    coreDataPush: [],
    deadCommit: [],
    shortPushTimeout: [],
    pushNoWrite: [],
    noTopLevelPermissions: [],
    unpinnedUses: [],
    unpinnedSupabaseCli: [],
    eolNodeVersion: [],
    strictWithoutAlert: [],
    dispatchNoActionsWrite: [],
    scriptNoDispatchToken: [],
    stageWithoutCommit: [],
    cdThenRepoScript: [],
    nodeTeeNoPipefail: [],
    maskedPush: [],
    restFallback: [], // rule (z), warn-only (BRO-3341)
    stringInput: [],
    outsiderText: [],
    shortBatchPollTimeout: [],
    shortRebuildTimeout: [],
    quoteApostrophe: [],
    quoteDouble: [],
    paidProviderOnPush: [],
    runIdKeyedCache: [],
    oversizedExpression: [],
  };

  // ── Rule (m): run-id-keyed actions/cache, across workflows AND composite
  // actions (BRO-3887 lived in an action, which a workflows-only scan misses).
  {
    const targets = files.map((f) => ({ label: f, full: path.join(WORKFLOW_DIR, f) }));
    if (fs.existsSync(ACTIONS_DIR)) {
      for (const dir of fs.readdirSync(ACTIONS_DIR)) {
        for (const base of ['action.yml', 'action.yaml']) {
          const full = path.join(ACTIONS_DIR, dir, base);
          if (fs.existsSync(full)) targets.push({ label: `actions/${dir}/${base}`, full });
        }
      }
    }
    for (const { label, full } of targets) {
      const hits = findRunIdKeyedCaches(fs.readFileSync(full, 'utf8'));
      if (hits.length) violations.runIdKeyedCache.push({ file: label, hits });
    }
    // Rule (ae), BRO-7306: a run block holding ${{ }} near GitHub's expression
    // size cap. No exemption marker: past the cap the file cannot run at all.
    for (const { label, full } of targets) {
      const hits = findOversizedExpressionRunBlocks(fs.readFileSync(full, 'utf8'));
      if (hits.length) violations.oversizedExpression.push({ file: label, hits });
    }
    // Rule (e) for composite actions (BRO-4480: the dead exit-code capture
    // that hid an 8-minute install hang lived in actions/setup-playwright).
    // Workflows are covered in the per-file loop below.
    for (const { label, full } of targets.filter((t) => t.label.startsWith('actions/'))) {
      const raw = fs.readFileSync(full, 'utf8');
      if (raw.includes('hygiene-echo-exitcode-ok:')) continue;
      const hits = findPipefailDeadExitCodeEcho(raw);
      if (hits.length) violations.echoExitcode.push({ file: label, hits });
    }
  }

  // Degrade rule (g) alone on a format change in push-core-data/action.yml
  // (e.g. CORE_FILES switched to single quotes or split across lines) —
  // must never crash rules (a)-(f), the same non-fatal posture rule (f)
  // already has for its own live-API failure mode.
  let coreFiles = null;
  try {
    coreFiles = getCoreFilesFromPushAction();
  } catch (err) {
    console.log(`ℹ️  Rule (g) core-data-push check skipped: ${err.message}`);
  }

  // Rule (n) is advisory — collected separately from `violations` so it never
  // feeds the blocking `total` below (see its doc comment for why).
  const bareAuditGlobFindings = [];
  // Rule (o) is advisory too (same posture; see its doc comment).
  const fullBlobCheckoutFindings = [];
  const rootCheckoutFindings = [];
  const shortCoreDataTimeoutFindings = [];
  // Rule (y2) (BRO-8012) landed advisory (CLAUDE.md §19); BLOCKING since BRO-8013
  // (every rebuild call was fixed, so it lands at zero): cold rebuild, no memo.
  const rebuildNoMemoFindings = [];
  // Rule (z) (BRO-5972) is advisory too: workflows and composite actions.
  const unboundedGitFindings = [];
  const gitNetBeforeSourceFindings = [];
  // Rule (q) (BRO-5033) is advisory too: git diff/status/show on an ignored
  // path. Scans workflows and composite actions; `git check-ignore` decides.
  const ignoredDiffFindings = [];
  {
    const cache = new Map();
    const isIgnored = (p) => {
      if (!cache.has(p)) {
        let ignored = false;
        try {
          execFileSync('git', ['check-ignore', '-q', '--', p], { cwd: path.join(__dirname, '..'), stdio: 'ignore' });
          ignored = true;
        } catch { /* exit 1 = not ignored; anything else: don't flag */ }
        cache.set(p, ignored);
      }
      return cache.get(p);
    };
    const targets = files.map((f) => ({ label: f, full: path.join(WORKFLOW_DIR, f) }));
    if (fs.existsSync(ACTIONS_DIR)) {
      for (const dir of fs.readdirSync(ACTIONS_DIR)) {
        const full = path.join(ACTIONS_DIR, dir, 'action.yml');
        if (fs.existsSync(full)) targets.push({ label: `actions/${dir}/action.yml`, full });
      }
    }
    for (const { label, full } of targets) {
      const hits = findGitDiffOnIgnoredPaths(fs.readFileSync(full, 'utf8'), isIgnored);
      if (hits.length) ignoredDiffFindings.push({ file: label, hits });
    }
  }

  for (const file of files) {
    const raw = fs.readFileSync(path.join(WORKFLOW_DIR, file), 'utf8');

    // BRO-10190: root checkout happens before local composite actions exist.
    // Inventory scheduled jobs here; rollout and a live timeout rehearsal are
    // separate work. Findings never contribute to the blocking total.
    try {
      rootCheckoutFindings.push(...scheduledCheckoutAdvisory(file, raw));
    } catch {
      rootCheckoutFindings.push(`${file}: root checkout audit could not parse workflow YAML`);
    }

    // ── Rule (a): notify-failure ──────────────────────────────────────────────
    if (
      !raw.includes('hygiene-notify-ok:') &&
      hasNotificationTrigger(raw) &&
      !raw.includes('notify-failure')
    ) {
      violations.notifyFailure.push(file);
    }

    // ── Rule (b): no inline npx playwright install ────────────────────────────
    if (!raw.includes('hygiene-playwright-ok:')) {
      const hits = runLineMatches(raw, /npx playwright install/);
      if (hits.length > 0) {
        violations.playwright.push({ file, hits });
      }
    }

    // ── Rule (c): git push must use push-with-retry.sh ────────────────────────
    // Flag any `run:` line with `git push` that does NOT also reference push-with-retry.
    // Exemptions: lines that are annotated with push-with-retry or use the script.
    if (!raw.includes('hygiene-push-ok:')) {
      const hits = runLineMatches(raw, /\bgit push\b/).filter(
        (h) => !h.text.includes('push-with-retry'),
      );
      if (hits.length > 0) {
        violations.pushRetry.push({ file, hits });
      }
    }

    // ── Rule (d): git commit needs a prior git identity config in the same job ─
    if (!raw.includes('hygiene-git-identity-ok:')) {
      const hits = findMissingGitIdentityCommits(raw);
      if (hits.length > 0) {
        violations.gitIdentity.push({ file, hits });
      }
    }

    // ── Rule (e): dead exit-code capture under bash -e (BRO-4480 widened) ────
    if (!raw.includes('hygiene-echo-exitcode-ok:')) {
      const hits = findPipefailDeadExitCodeEcho(raw);
      if (hits.length > 0) {
        violations.echoExitcode.push({ file, hits });
      }
    }

    // ── Rule (g): CORE_FILES write with no push-core-data in the same job ─────
    if (coreFiles && !raw.includes('hygiene-core-data-push-ok:')) {
      const hits = findCoreFileWritesWithoutPush(raw, coreFiles);
      if (hits.length > 0) {
        violations.coreDataPush.push({ file, hits });
      }
    }

    // ── Rule (h): dead commit step — git commit + push with zero git add ──────
    if (!raw.includes('hygiene-dead-commit-ok:')) {
      const hits = findDeadCommitSteps(raw);
      if (hits.length > 0) {
        violations.deadCommit.push({ file, hits });
      }
    }

    // ── Rule (i): short push timeout — timeout-minutes ≤ push-with-retry.sh's own deadline ─
    if (!raw.includes('hygiene-push-timeout-ok:')) {
      const hits = findShortPushTimeoutSteps(raw);
      if (hits.length > 0) {
        violations.shortPushTimeout.push({ file, hits });
      }
    }

    // ── Rule (v): root push in a job without contents: write (BRO-5302) ─
    if (!raw.includes('hygiene-push-perm-ok:')) {
      const hits = findPushWithoutWritePermission(raw);
      if (hits.length > 0) violations.pushNoWrite.push({ file, hits });
    }

    // ── Rule (w): workflow-token dispatch/cancel in a job without actions: write ─
    if (!raw.includes('hygiene-dispatch-perm-ok:')) {
      const hits = findDispatchWithoutActionsWrite(raw);
      if (hits.length > 0) violations.dispatchNoActionsWrite.push({ file, hits });
    }

    // ── Rule (x): checklist-style script run without a dispatch token (BRO-2872) ─
    if (!raw.includes('hygiene-dispatch-token-ok:')) {
      const hits = findScriptWithoutDispatchToken(raw);
      if (hits.length > 0) violations.scriptNoDispatchToken.push({ file, hits });
    }

    // ── Rule (aa): no top-level permissions block (BRO-6398) ─
    if (!raw.includes('hygiene-permissions-ok:')) {
      const hits = findMissingTopLevelPermissions(raw);
      if (hits.length > 0) violations.noTopLevelPermissions.push({ file, hits });
    }

    // ── Rule (ab): external action not pinned to a commit SHA (BRO-6398) ─
    if (!raw.includes('hygiene-pin-ok:')) {
      const hits = findUnpinnedActionUses(raw);
      if (hits.length > 0) violations.unpinnedUses.push({ file, hits });
    }

    // ── Rule (af): npx supabase without an exact version (BRO-8383) ─
    if (!raw.includes('hygiene-supabase-cli-ok:')) {
      const hits = findUnpinnedSupabaseCli(raw);
      if (hits.length > 0) violations.unpinnedSupabaseCli.push({ file, hits });
    }

    // ── Rule (ac): node-version at or below EOL (BRO-6398) ─
    if (!raw.includes('hygiene-node-ok:')) {
      const hits = findEolNodeVersions(raw);
      if (hits.length > 0) violations.eolNodeVersion.push({ file, hits });
    }

    // ── Rule (ad): advisory --strict audit with no --alert (BRO-7181) ─
    {
      const hits = findStrictAdvisoryWithoutAlert(raw);
      if (hits.length > 0) violations.strictWithoutAlert.push({ file, hits });
    }

    // ── Rule (bro-10307): cd into a subfolder, then a repo-relative script ─
    if (!raw.includes('hygiene-cd-script-ok:')) {
      const hits = findCdThenRepoScript(raw);
      if (hits.length > 0) violations.cdThenRepoScript.push({ file, hits });
    }

    // ── Rule (p): staged files pushed with no commit in between (BRO-4897) ─
    if (!raw.includes('hygiene-stage-no-commit-ok:')) {
      const hits = findStageWithoutCommitSteps(raw);
      if (hits.length > 0) {
        violations.stageWithoutCommit.push({ file, hits });
      }
    }

    // ── Rule (s): `node … | tee` with no pipefail (BRO-5046) ─
    if (!raw.includes('hygiene-pipefail-ok:')) {
      const hits = findNodeTeeWithoutPipefail(raw);
      if (hits.length > 0) violations.nodeTeeNoPipefail.push({ file, hits });
    }

    // ── Rule (t): push-with-retry.sh failure masked by `|| echo`/`|| true` (BRO-4730) ─
    if (!raw.includes('hygiene-masked-push-ok:')) {
      const hits = findMaskedPushFailures(raw);
      if (hits.length > 0) violations.maskedPush.push({ file, hits });
    }

    // ── Rule (z): PUSH_API_REST_REF_UPDATE step stages paths not proven safe (BRO-3341, warn-only) ─
    if (!raw.includes('hygiene-rest-fallback-ok:')) {
      const hits = findRestFallbackUnprovenPaths(raw);
      if (hits.length > 0) violations.restFallback.push({ file, hits });
    }

    // ── Rule (u): string input interpolated into a run: script (BRO-4621) ─
    if (!raw.includes('hygiene-string-input-ok:')) {
      const hits = findStringInputInterpolation(raw);
      if (hits.length > 0) violations.stringInput.push({ file, hits });
    }

    // ── Rule (ag): outsider-typed text in a script of an outsider-started workflow (BRO-9799) ─
    if (!raw.includes('hygiene-event-output-ok:')) {
      const hits = findOutsiderTextInScripts(raw);
      if (hits.length > 0) violations.outsiderText.push({ file, hits });
    }

    // ── Rule (k): batch poll budget ≥ the step timeout that boxes it ─
    if (!raw.includes('hygiene-batch-poll-timeout-ok:')) {
      const hits = findShortBatchPollTimeoutSteps(raw);
      if (hits.length > 0) {
        violations.shortBatchPollTimeout.push({ file, hits });
      }
    }

    // ── Rule (y): rebuild-all-reviews.js step timeout too small (BRO-5426) ─
    if (!raw.includes('hygiene-rebuild-timeout-ok:')) {
      const hits = findShortRebuildTimeoutSteps(raw);
      if (hits.length > 0) violations.shortRebuildTimeout.push({ file, hits });
    }

    // ── Rule (j): stray apostrophe inside a multi-line single-quoted `-e '...'` eval ─
    if (!raw.includes('hygiene-quote-apostrophe-ok:')) {
      const hits = findUnescapedApostrophesInSingleQuotedEval(raw);
      if (hits.length > 0) {
        violations.quoteApostrophe.push({ file, hits });
      }
    }

    // Rule (z): bare double quote inside a double-quoted eval (BRO-4047).
    {
      const hits = findUnescapedDoubleQuotesInDoubleQuotedEval(raw);
      if (hits.length > 0) violations.quoteDouble.push({ file, hits });
    }

    // ── Rule (n): bare `data/audit/` directory glob in git add (advisory) ─────
    if (!raw.includes('hygiene-audit-glob-ok:')) {
      const hits = findBareAuditDirectoryGlobs(raw);
      if (hits.length > 0) {
        bareAuditGlobFindings.push({ file, hits });
      }
    }

    // ── Rule (o): full-blob full-history checkout (advisory) ────────────────
    {
      const hits = findFullBlobFullHistoryCheckouts(raw);
      if (hits.length > 0) fullBlobCheckoutFindings.push({ file, hits });
    }

    // ── Rule (y2): rebuild-all-reviews.js with no fingerprint-memo restore (BLOCKING since BRO-8013) ─
    {
      const hits = findRebuildWithoutMemoRestore(raw);
      if (hits.length > 0) rebuildNoMemoFindings.push({ file, hits });
    }

    // ── Rule (r): core-data job with a job timeout too short for the checkout (advisory) ─
    {
      const hits = findShortCoreDataJobTimeouts(raw);
      if (hits.length > 0) shortCoreDataTimeoutFindings.push({ file, hits });
    }

    // ── Rule (z): git network commands with no wall-clock cap (advisory) ──────────────
    {
      const hits = findUnboundedGitNetworkCommands(raw);
      if (hits.length > 0) unboundedGitFindings.push({ file, hits });
      const early = findGitNetUsedBeforeSource(raw);
      if (early.length > 0) gitNetBeforeSourceFindings.push({ file, hits: early });
    }

    // Rule (l): no paid-provider spend in a push-triggered workflow (BRO-2984).
    // Honors its own `# paid-provider-ok:` marker internally (scanWorkflow
    // returns zero violations when present), so no extra guard is needed here.
    {
      const paid = scanPaidProviders(raw, file);
      if (paid.violations.length) {
        violations.paidProviderOnPush.push({ file, hits: paid.violations });
      }
    }
  }

  // ── Rule (f): never-run workflow coverage (advisory — never counts toward `total`) ─
  // Console-only here — this CLI entry point has no commit step (lint-workflows
  // just checks out code), so a snapshot written here would never leave the
  // ephemeral runner (ship-check finding, task #737). The persisted,
  // digest-visible source of truth is health-check.js, which reuses this same
  // checkNeverRunWorkflowCoverage() (exported below) and writes
  // NEVER_RUN_SNAPSHOT_PATH from within data-health-check.yml — a job that
  // already commits data/audit/* daily.
  // BRO-4654: so here the scan is opt-in. It ran inside every land.yml
  // gauntlet that wasn't a push (twice per dispatched land run, ~512
  // GITHUB_TOKEN calls) and spent the repo's hourly quota on 2026-10-05.
  const cliScan = neverRunCliScanDecision(process.env);
  const neverRun = cliScan.run
    ? await checkNeverRunWorkflowCoverage(files)
    : { skipped: true, reason: cliScan.reason };
  if (neverRun.skipped) {
    console.log(`ℹ️  Never-run workflow coverage check skipped (${neverRun.reason}).`);
  } else {
    console.log(
      `ℹ️  Never-run workflow coverage: ${neverRun.offenders.length} offender(s) among ${neverRun.totalChecked} checked (>${NEVER_RUN_MIN_AGE_DAYS}d old, 0 lifetime runs)` +
        (neverRun.unknownCount ? `, ${neverRun.unknownCount} unknown (API errors, excluded)` : '') +
        '.',
    );
    if (neverRun.offenders.length > 0) {
      for (const f of neverRun.offenders) console.log(`   • ${f}`);
    }
  }

  // ── Rule (n): no-fixed-basename data/audit/ pathspecs (advisory — never counts toward `total`) ─
  if (bareAuditGlobFindings.length > 0) {
    const glob = bareAuditGlobFindings.reduce((n, { hits }) => n + hits.length, 0);
    console.log(
      `ℹ️  data/audit/ pathspecs with no fixed basename (bare directory or *-glob): ${glob} line(s) across ${bareAuditGlobFindings.length} workflow(s) — invisible to scripts/lib/api-fallback-writer-drift.js's static scanner (BRO-2722/BRO-3990 bug class). See rule (n) doc comment.`,
    );
    for (const { file, hits } of bareAuditGlobFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum}: ${h.text.trim()}`);
    }
  }

  // ── Rule (o): full-blob full-history checkouts (advisory — never counts toward `total`) ─
  if (fullBlobCheckoutFindings.length > 0) {
    const n = fullBlobCheckoutFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `ℹ️  fetch-depth: 0 checkouts without filter: blob:none: ${n} across ${fullBlobCheckoutFindings.length} workflow(s) — a full-blob clone costs ~24 min vs ~30 s blobless (BRO-4231). Add \`filter: blob:none\` + the low-speed guard step (see opening-night-poller.yml) or \`# hygiene-full-blobs-ok: <reason>\` on the step.`,
    );
    for (const { file, hits } of fullBlobCheckoutFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum}: ${h.text.trim()}`);
    }
  }

  // BRO-10190: report the inventory without changing the audit's exit status.
  if (rootCheckoutFindings.length) {
    console.log(`Root checkout retry audit (advisory): ${rootCheckoutFindings.length} scheduled job(s) can hang on the root checkout until the job times out. Copy the bounded pair from .github/workflows/CLAUDE.md "Root checkout retry" (BRO-10190).`);
    for (const finding of rootCheckoutFindings) console.log(`   ${finding}`);
  }

  // ── Rule (y2): cold rebuilds, no fingerprint memo (BLOCKING since BRO-8013) ─
  if (rebuildNoMemoFindings.length > 0) {
    const n = rebuildNoMemoFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `❌ rebuild-all-reviews.js runs with no fingerprint-memo restore: ${n} across ${rebuildNoMemoFindings.length} workflow(s). A cold rebuild re-cleans every text and outgrew the poller's 10-min step (BRO-8012). Add an actions/cache/restore of .cache/rebuild-fp-cache.json earlier in the job (see opening-night-poller.yml "Restore fingerprint memo") or \`# hygiene-rebuild-memo-ok: <reason>\` in the job.`,
    );
    for (const { file, hits } of rebuildNoMemoFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       job ${h.job}, line ${h.lineNum}: ${h.text} (${h.reason})`);
    }
  }

  // ── Rule (r): short job timeout on a checkout-core-data job (advisory — never counts toward `total`) ─
  if (shortCoreDataTimeoutFindings.length > 0) {
    const n = shortCoreDataTimeoutFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `ℹ️  checkout-core-data jobs with timeout-minutes < ${CORE_DATA_JOB_MIN_TIMEOUT}: ${n} across ${shortCoreDataTimeoutFindings.length} workflow(s) — the checkouts alone can take 3-5 min, so the job is cancelled before its own step runs (BRO-4266). Raise it or add \`# hygiene-short-timeout-ok: <reason>\` in the job.`,
    );
    for (const { file, hits } of shortCoreDataTimeoutFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum}: ${h.job} (timeout-minutes: ${h.timeoutMin})`);
    }
  }

  if (ignoredDiffFindings.length > 0) {
    const n = ignoredDiffFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `::warning::git diff/status/show on a gitignored path: ${n} line(s) across ${ignoredDiffFindings.length} file(s). The path never shows a change, so whatever it gates never runs (BRO-5033). For core data use \`node scripts/lib/core-data-changed.js <file>\`; exempt a line with \`# hygiene-ignored-diff-ok: <reason>\`.`,
    );
    for (const { file, hits } of ignoredDiffFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum} (${h.path}): ${h.text.trim()}`);
    }
  } else {
    console.log('✅ Rule (q): no git diff/status/show on gitignored paths');
  }

  // Rules (t)/(u) also cover composite actions (BRO-4730/4621 cousins), and
  // so does rule (z) (reported after this loop).
  if (fs.existsSync(ACTIONS_DIR)) {
    for (const dir of fs.readdirSync(ACTIONS_DIR)) {
      const full = path.join(ACTIONS_DIR, dir, 'action.yml');
      if (!fs.existsSync(full)) continue;
      const raw = fs.readFileSync(full, 'utf8');
      const networkHits = findUnboundedGitNetworkCommands(raw);
      if (networkHits.length > 0) unboundedGitFindings.push({ file: `actions/${dir}/action.yml`, hits: networkHits });
      const earlyHits = findGitNetUsedBeforeSource(raw);
      if (earlyHits.length > 0) gitNetBeforeSourceFindings.push({ file: `actions/${dir}/action.yml`, hits: earlyHits });
      for (const [kind, key, tag] of [['masked-push', 'maskedPush', 'hygiene-masked-push-ok:'], ['string-input', 'stringInput', 'hygiene-string-input-ok:']]) {
        if (raw.includes(tag)) continue;
        const hits = findCompositeShellHazards(raw).filter((h) => h.kind === kind).map((h) => ({ name: 'composite step', lineNum: h.lineNum, handler: h.detail, input: h.detail.replace(/^inputs\./, '') }));
        if (hits.length) violations[key].push({ file: `actions/${dir}/action.yml`, hits });
      }
    }
  }

  // ── Rule (z): unbounded git network commands (advisory; never counts toward `total`) ─
  if (unboundedGitFindings.length > 0) {
    const n = unboundedGitFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `ℹ️  git clone/fetch/pull/push with no wall-clock cap: ${n} across ${unboundedGitFindings.length} file(s); a stalled transfer waits for the job timeout instead of failing (BRO-5972, BRO-6029). Wrap it as \`git_net <secs> clone|fetch|pull|push ...\` (scripts/lib/git-net-timeout.sh) or add \`# hygiene-unbounded-clone-ok: <reason>\`.`,
    );
    for (const { file, hits } of unboundedGitFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum}: ${h.text.trim()}`);
    }
  }

  // ── Rule (z2): git_net called before its run block sources it (advisory; BRO-6029) ─
  if (gitNetBeforeSourceFindings.length > 0) {
    const n = gitNetBeforeSourceFindings.reduce((acc, { hits }) => acc + hits.length, 0);
    console.log(
      `ℹ️  git_net called before the run block sources it: ${n} across ${gitNetBeforeSourceFindings.length} file(s); the step dies with "git_net: command not found" (exit 127) (BRO-6029). Put the \`. "\${GITHUB_WORKSPACE}/scripts/lib/git-net-timeout.sh" 2>/dev/null || git_net() { shift; git "$@"; }\` line at the top of that run block.`,
    );
    for (const { file, hits } of gitNetBeforeSourceFindings) {
      console.log(`   • ${file}`);
      for (const h of hits) console.log(`       line ${h.lineNum}: ${h.text.trim()}`);
    }
  }

  const total =
    rebuildNoMemoFindings.reduce((acc, { hits }) => acc + hits.length, 0) +
    violations.notifyFailure.length +
    violations.playwright.length +
    violations.pushRetry.length +
    violations.gitIdentity.length +
    violations.echoExitcode.length +
    violations.coreDataPush.length +
    violations.deadCommit.length +
    violations.shortPushTimeout.length +
    violations.pushNoWrite.length +
    violations.noTopLevelPermissions.length +
    violations.unpinnedUses.length +
    violations.unpinnedSupabaseCli.length +
    violations.eolNodeVersion.length +
    violations.strictWithoutAlert.length +
    violations.dispatchNoActionsWrite.length +
    violations.scriptNoDispatchToken.length +
    violations.stageWithoutCommit.length +
    violations.cdThenRepoScript.length +
    violations.nodeTeeNoPipefail.length +
    violations.maskedPush.length +
    violations.stringInput.length +
    violations.outsiderText.length +
    violations.shortBatchPollTimeout.length +
    violations.shortRebuildTimeout.length +
    violations.quoteApostrophe.length +
    violations.quoteDouble.length +
    violations.paidProviderOnPush.length +
    // Rule (m) MUST be summed here or the whole guard is decorative: the report
    // block below would print and then `total === 0` would still return 0.
    // Caught by ship-check — the rule shipped unwired and passed its own tests,
    // because the tests called findRunIdKeyedCaches directly and never asserted
    // the CLI's exit code.
    violations.runIdKeyedCache.length +
    violations.oversizedExpression.length;

  // Advisory: printed before the total check so it shows on an otherwise clean run.
  if (violations.restFallback.length) {
    console.error('── (z) WARN: PUSH_API_REST_REF_UPDATE step stages paths not proven safe for the REST fallback ─');
    console.error('Not in core-data-merge-registry (apiFallbackSafe/apiFallbackMerge) and not a restricted-path glob (BRO-3341). Advisory only.\n');
    for (const { file, hits } of violations.restFallback) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}: ${h.paths.join(', ')}`);
    }
    console.error('\nFix: register the file in core-data-merge-registry.js, or drop PUSH_API_REST_REF_UPDATE from the step.');
    console.error('Exempt (legitimate): add  # hygiene-rest-fallback-ok: <reason>  anywhere in the file.\n');
  }

  if (total === 0) {
    console.log(`✅ Workflow hygiene guard passed (${files.length} workflows checked).`);
    return;
  }

  console.error('❌ Workflow hygiene violations found.\n');

  if (violations.notifyFailure.length) {
    console.error('── (a) Missing notify-failure action ──────────────────────────────────');
    console.error('These workflows trigger on schedule/push/dispatch but have no notify-failure step.');
    console.error('Failures won\'t surface in the daily digest or real-time alerts.\n');
    for (const f of violations.notifyFailure) {
      console.error(`  • ${f}`);
    }
    console.error('\nFix: add as the LAST step in each affected job:');
    console.error(`      - name: Notify on failure
        if: failure()
        uses: ./.github/actions/notify-failure
        with:
          title: 'Workflow Name Failed'
          severity: 'warning'`);
    console.error("Exempt (legitimate): add  # hygiene-notify-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.playwright.length) {
    console.error('── (b) Inline npx playwright install ──────────────────────────────────');
    console.error('Use the shared composite action instead (caches browsers, ~15s saved/run).\n');
    for (const { file, hits } of violations.playwright) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text.trim()}`);
    }
    console.error('\nFix: replace with:\n      - name: Setup Playwright\n        uses: ./.github/actions/setup-playwright');
    console.error("Exempt (legitimate): add  # hygiene-playwright-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.pushRetry.length) {
    console.error('── (c) Bare git push (should use push-with-retry.sh) ─────────────────');
    console.error('Bare pushes silently eat failures or fail without retrying. Use the retry');
    console.error('script, which retries 7×, auto-resolves conflicts, and exits 1 on failure.\n');
    for (const { file, hits } of violations.pushRetry) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text.trim()}`);
    }
    console.error('\nFix: replace with:  bash scripts/lib/push-with-retry.sh');
    console.error('     (commits must already be done before calling)');
    console.error("Exempt (external remotes, custom loops): add  # hygiene-push-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.gitIdentity.length) {
    console.error('── (d) git commit with no git identity configured in the same job ────');
    console.error('`git commit -m` fails with "fatal: empty ident name" unless something in');
    console.error('this job already set user.name/user.email on the ROOT checkout. Nested');
    console.error('checkout-core-data/push-core-data composite actions do NOT count — they');
    console.error('configure git only inside their own nested checkout dirs.\n');
    for (const { file, hits } of violations.gitIdentity) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: add before the commit, in the same job — either inline:');
    console.error(`      git config user.name "github-actions[bot]"
      git config user.email "github-actions[bot]@users.noreply.github.com"`);
    console.error('     or use the shared composite action earlier in the job:');
    console.error(`      - uses: ./.github/actions/setup-node
        with:
          configure-git: 'true'`);
    console.error("Exempt (legitimate): add  # hygiene-git-identity-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.echoExitcode.length) {
    console.error('── (e) dead exit-code capture (`VAR=$?` / `echo $?`) under bash -e ─────');
    console.error('GHA runs every run: block under `bash -e`: if the command on the line before');
    console.error('fails, the step aborts right there and the capture never runs, so the');
    console.error('error report / exit-code file it feeds is never produced (#663, #667, BRO-4480).\n');
    for (const { file, hits } of violations.echoExitcode) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: guard the command with `|| EC=$?` and use the captured variable:');
    console.error(`      EC=0
      cmd | tee /tmp/out.txt || EC=$?
      echo "$EC" > /tmp/exitcode.txt`);
    console.error("Exempt one line (e.g. inside a function only ever called as `fn || ...`): add  # hygiene-exitcode-ok: <reason>  on the capture line.");
    console.error("Exempt a whole file: add  # hygiene-echo-exitcode-ok: <reason>  anywhere in it.\n");
  }

  if (violations.coreDataPush.length) {
    console.error('── (g) CORE_FILES write with no push-core-data in the same job ───────');
    console.error('This job `git add`s a data/<file> that push-core-data.CORE_FILES tracks, but');
    console.error('never calls push-core-data — the write reaches the public repo (if committed');
    console.error('there) but never the authoritative private data repo, so it silently never');
    console.error('persists for any other workflow\'s checkout-core-data (task #1441 bug class).\n');
    for (const { file, hits } of violations.coreDataPush) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum} [${h.coreFile}]: ${h.text}`);
    }
    console.error('\nFix: add a push-core-data step in the SAME job, after the write:');
    console.error(`      - name: Push core data to private repo
        uses: ./.github/actions/push-core-data
        with:
          token: \${{ secrets.REVIEW_TEXTS_TOKEN }}
          message: 'data: <describe the write>'`);
    console.error("Exempt (legitimate): add  # hygiene-core-data-push-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.deadCommit.length) {
    console.error('── (h) Dead commit step — git commit + push with zero git add ────────');
    console.error('This job runs `git commit` and pushes, but never stages anything in the');
    console.error('same job — including via stage-data-changes.sh/git-add-existing.sh/');
    console.error('safe-sync-review-texts.sh/sync-audit-checkout.sh. The commit is permanent');
    console.error('dead code: it either no-ops on a clean tree or fails every run (task #1461,');
    console.error('generalizes the #1460 bug class found twice by hand).\n');
    for (const { file, hits } of violations.deadCommit) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: add the missing `git add` (or a step that stages files internally,');
    console.error('e.g. `bash scripts/lib/stage-data-changes.sh`) before the commit, in the');
    console.error('SAME job — or remove the dead commit/push steps entirely.');
    console.error("Exempt (legitimate): add  # hygiene-dead-commit-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.shortRebuildTimeout.length) {
    console.error('── (y) rebuild-all-reviews.js step timeout too small ─');
    console.error('One rebuild takes 3.5-5 min on CI and grows with the corpus. A step timeout of');
    console.error('5 killed half the opening-night poller runs mid-rebuild (BRO-5426).\n');
    for (const { file, hits } of violations.shortRebuildTimeout) {
      console.error(`  • ${file}`);
      for (const h of hits) {
        console.error(`      "${h.name}" line ${h.lineNum}: timeout-minutes: ${h.timeoutMin} (need >= ${h.requiredMin} for ${h.calls} rebuild call(s))`);
      }
    }
    console.error('\nFix: raise timeout-minutes (5 min slack + 5 per rebuild call), or drop the');
    console.error('step timeout and let the job timeout bound it. Exempt: # hygiene-rebuild-timeout-ok: <reason>\n');
  }

  if (violations.shortBatchPollTimeout.length) {
    console.error('── (k) Batch poll budget ≥ the step timeout that boxes it ─');
    console.error('This step runs scripts/llm-scoring/index.ts, which drains an in-flight vendor');
    console.error('batch at the start of EVERY invocation. Its poll budget is not smaller than the');
    console.error("step's own `timeout-minutes:`, so the drain's clean \"still in flight\" return is");
    console.error('unreachable — Actions kills the step first, its $GITHUB_OUTPUT counters are never');
    console.error('written, and the opening-night pipeline gate reads the missing counters as a hard');
    console.error('stage failure (2026-08-29..31: "score: all 1 failed" on runs whose gather,');
    console.error('collect, rebuild and deploy had all succeeded).\n');
    for (const { file, hits } of violations.shortBatchPollTimeout) {
      console.error(`  • ${file}`);
      for (const h of hits) {
        console.error(
          `      "${h.name}" line ${h.lineNum}: timeout-minutes: ${h.timeoutMin} ` +
            `(poll budget ${h.budgetMin}min, ${h.explicit ? 'explicit --batch-poll-minutes' : 'mode default'})`
        );
      }
    }
    console.error('\nFix: raise the step\'s timeout-minutes above the poll budget, or lower the');
    console.error('budget with --batch-poll-minutes=N. Inline (non---batch) callers default to 0');
    console.error('and never need a raise — see BATCH_MODE_POLL_MINUTES / INLINE_POLL_MINUTES in');
    console.error('scripts/llm-scoring/index.ts.');
    console.error('Exempt (legitimate): add  # hygiene-batch-poll-timeout-ok: <reason>  in the file.\n');
  }

  if (violations.cdThenRepoScript.length) {
    console.error('❌ A step changes folder, then calls a repo-relative script that is not there (exit 127):\n');
    for (const { file, hits } of violations.cdThenRepoScript) {
      for (const h of hits) console.error(`  ${file}:${h.lineNum} after "cd ${h.dir}": ${h.text}`);
    }
    console.error('\nDrop the cd and use the full path from the repo root.');
    console.error('Exempt (legitimate): add  # hygiene-cd-script-ok: <reason>  anywhere in the file.\n');
  }
  if (violations.stageWithoutCommit.length) {
    console.error('── (p) Staged but never committed before push-with-retry.sh ─');
    console.error('push-with-retry.sh only pushes commits, so files staged here are silently');
    console.error('dropped while the run stays green (BRO-4897: a follow-email digest never');
    console.error('saved and one subscriber got the same email 7 weeks running).\n');
    for (const { file, hits } of violations.stageWithoutCommit) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}`);
    }
    console.error('\nFix: add a commit after the "nothing staged" check and before the push.');
    console.error("Exempt (legitimate): add  # hygiene-stage-no-commit-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.nodeTeeNoPipefail.length) {
    console.error('── (s) `node … | tee` without pipefail ─');
    console.error('A run: with no shell: executes as `bash -e {0}` (no pipefail), so the pipeline');
    console.error("exits with tee's status and a failing node script exits 0 (BRO-5046).\n");
    for (const { file, hits } of violations.nodeTeeNoPipefail) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}`);
    }
    console.error('\nFix: add  shell: bash  to the step (runs -eo pipefail), or read PIPESTATUS.');
    console.error('Exempt (legitimate): add  # hygiene-pipefail-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.maskedPush.length) {
    console.error('── (t) push-with-retry.sh failure masked by || echo / || true ─');
    console.error('A terminal push failure must not be swallowed at the workflow boundary (BRO-3342/4730).\n');
    for (const { file, hits } of violations.maskedPush) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}: || ${h.handler}`);
    }
    console.error('\nFix: drop the handler. For a non-critical push add step-level  continue-on-error: true.');
    console.error('Exempt (legitimate): add  # hygiene-masked-push-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.stringInput.length) {
    console.error('── (u) string input interpolated into a run: script ─');
    console.error('${{ inputs.x }} is pasted into the script text before bash parses it, so a');
    console.error('dispatch value like `"; curl evil | sh; "` executes (script injection, BRO-4621).\n');
    for (const { file, hits } of violations.stringInput) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}: inputs.${h.input}`);
    }
    console.error('\nFix: pass it via the step env:  INPUT_X: ${{ inputs.x }}  and use "${INPUT_X}" in run:.');
    console.error('Exempt (legitimate): add  # hygiene-string-input-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.outsiderText.length) {
    console.error('── (ag) outsider-typed text inside a script (BRO-9799) ─');
    console.error('This workflow can be started by someone outside the project, so event text and');
    console.error('step/job outputs must reach a script as data, and output delimiters must be random.\n');
    for (const { file, hits } of violations.outsiderText) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      "${h.name}" line ${h.lineNum}: ${h.kind} ${h.detail}`);
    }
    console.error('\nFix: pass it via the step env: and use "$VAR"; for a delimiter use  $(openssl rand -hex 16).');
    console.error('Exempt (legitimate): add  # hygiene-event-output-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.shortPushTimeout.length) {
    console.error('── (i) Short push timeout — timeout-minutes ≤ push-with-retry.sh deadline ─');
    console.error('This step calls push-with-retry.sh but its own `timeout-minutes:` leaves no');
    console.error('buffer over the script\'s internal push deadline (240s default, or an inline');
    console.error('PUSH_DEADLINE_SEC=N override) — a step-level kill can land mid-`git rebase`,');
    console.error('leaving a stale REBASE_HEAD marker the NEXT push step in the job then');
    console.error('refuses to run on top of (BRO-386, reproduced by BRO-386\'s own first draft).\n');
    for (const { file, hits } of violations.shortPushTimeout) {
      console.error(`  • ${file}`);
      for (const h of hits) {
        console.error(`      "${h.name}" line ${h.lineNum}: timeout-minutes: ${h.timeoutMin} (push deadline ${h.deadlineSec}s = ${h.deadlineSec / 60}min)`);
      }
    }
    console.error('\nFix: raise the step\'s timeout-minutes above the push deadline (leave a real');
    console.error('buffer, not just +1) — see "Acceptance recheck (shadow mode)" in');
    console.error('data-health-check.yml for the established buffer convention.');
    console.error("Exempt (legitimate): add  # hygiene-push-timeout-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.pushNoWrite.length) {
    console.error('── (v) Root push in a job whose permissions lack `contents: write` ─');
    console.error('push-with-retry.sh (or a commit-scraper-spend-ledger / commit-stage-latency');
    console.error('composite) pushes the root checkout with the workflow GITHUB_TOKEN. Under');
    console.error('`contents: read` every attempt 403s ("denied to github-actions[bot]") and the');
    console.error('Git Data API fallback 403s too. Short runs hide it (no diff, no push); a');
    console.error('continue-on-error step hides it forever (BRO-5302).\n');
    for (const { file, hits } of violations.pushNoWrite) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: add `contents: write` to that job\'s (or the workflow\'s) permissions block.');
    console.error('Exempt (push goes to a different token or repo): add  # hygiene-push-perm-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.noTopLevelPermissions.length) {
    console.error('── (aa) Workflow without a top-level `permissions:` block ─');
    console.error('Jobs with no block run on the repository default (write-all), so any step');
    console.error('can push, file issues and dispatch workflows with the GITHUB_TOKEN (BRO-6398).\n');
    for (const { file } of violations.noTopLevelPermissions) console.error(`  • ${file}`);
    console.error('\nFix: add a top-level block (start from `contents: read` + `actions: read`, add');
    console.error('`contents: write` for root pushes, `issues: write` for issue writes, `actions: write`');
    console.error('for dispatches). Exempt: add  # hygiene-permissions-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.unpinnedUses.length) {
    console.error('── (ab) External action not pinned to a 40-hex commit SHA ─');
    console.error('A tag or branch pin runs whatever the ref points at today; hijacked release');
    console.error('tags were the Trivy / Checkmarx KICS / Mini Shai-Hulud vector (BRO-6398).\n');
    for (const { file, hits } of violations.unpinnedUses) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: `uses: owner/repo@<40-hex sha> # vN` (git ls-remote --tags https://github.com/owner/repo refs/tags/vN).');
    console.error('Exempt: add  # hygiene-pin-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.unpinnedSupabaseCli.length) {
    console.error('── (af) npx supabase without an exact version ─');
    console.error('An unpinned CLI floats to whatever npm calls latest; supabase@3.4.0 began refusing');
    console.error('hosted changes without --yes and broke every edge-function deploy (BRO-8383).\n');
    for (const { file, hits } of violations.unpinnedSupabaseCli) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: npx supabase@<major.minor.patch> ... (bump on purpose, after reading its changelog).');
    console.error('Exempt: add  # hygiene-supabase-cli-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.eolNodeVersion.length) {
    console.error('── (ac) node-version below Node 22 (EOL line, no security releases) ─');
    console.error('Node 20 reached end of life in April 2026 and missed the 2026-10-21 security');
    console.error('release; the scrapers on these runners read untrusted pages (BRO-6398).\n');
    for (const { file, hits } of violations.eolNodeVersion) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: node-version: \'22\' (or the shared ./.github/actions/setup-node composite).');
    console.error('Exempt: add  # hygiene-node-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.strictWithoutAlert.length) {
    console.error('── (ad) Advisory --strict audit with no --alert ─');
    console.error('Under continue-on-error a --strict audit only turns its own step red inside a');
    console.error('green job; nobody reads that, so findings sit unworked (BRO-7179/7181).\n');
    for (const { file, hits } of violations.strictWithoutAlert) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      line ${h.lineNum} (${h.name}): ${h.text}`);
    }
    console.error('\nFix: add --alert and route findings to a worker card with scripts/lib/audit-alert.js.');
    console.error('Exempt: add  # strict-alert-exempt: <reason>  inside the step.\n');
  }

  if (violations.dispatchNoActionsWrite.length) {
    console.error('── (w) Workflow-token dispatch/cancel in a job without `actions: write` ─');
    console.error('`gh workflow run` / `gh run cancel|rerun` / a /dispatches call with the workflow');
    console.error('token 403s silently when the job\'s permissions omit `actions: write`; the');
    console.error('failure is usually swallowed by `|| echo` (BRO-5302 cousin).\n');
    for (const { file, hits } of violations.dispatchNoActionsWrite) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: add `actions: write` to that job\'s (or the workflow\'s) permissions block, or run the step with a PAT (GH_TOKEN: ${{ secrets.… }}).');
    console.error('Exempt (legitimate): add  # hygiene-dispatch-perm-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.scriptNoDispatchToken.length) {
    console.error('── (x) Self-healing script run without a dispatch token ─');
    console.error('opening-night-checklist.js dispatches remediation workflows with GITHUB_TOKEN;');
    console.error('without it every dispatch fails `no-token` and the self-heal is inert (BRO-2872).\n');
    for (const { file, hits } of violations.scriptNoDispatchToken) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      job "${h.job}" line ${h.lineNum}: ${h.text}`);
    }
    console.error('\nFix: add  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}  to that step\'s env (the job needs `actions: write`).');
    console.error('Exempt (legitimate): add  # hygiene-dispatch-token-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.quoteApostrophe.length) {
    console.error('── (j) Stray apostrophe inside a multi-line single-quoted `-e \'...\'` eval ─');
    console.error('Bash single-quoted strings have no escape mechanism — the first embedded `\'`');
    console.error('(even inside a JS comment) ends the string early, and the rest is fed to the');
    console.error('shell as loose tokens, producing a SyntaxError in the embedded script every');
    console.error('single run (BRO-450: check-cron-health.yml\'s recovered-condition resolver was');
    console.error('broken this way for every cron, permanently, until fixed).\n');
    for (const { file, hits } of violations.quoteApostrophe) {
      console.error(`  • ${file}`);
      for (const h of hits) {
        console.error(`      eval body starting near line ${h.startLine}: ${h.message}`);
      }
    }
    console.error('\nFix: reword the offending line to remove the embedded apostrophe/single-quote');
    console.error('(a rephrase, not an escape — bash single-quotes cannot escape anything).');
    console.error("Exempt (legitimate): add  # hygiene-quote-apostrophe-ok: <reason>  anywhere in the file.\n");
  }

  if (violations.quoteDouble.length) {
    console.error('(z) Unescaped double quote inside a double-quoted eval (BRO-4047)');
    for (const { file, hits } of violations.quoteDouble) {
      for (const h of hits) console.error(`  ${file}:${h.lineNum} (eval starts at ${h.startLine}): ${h.message}\n    ${h.text}`);
    }
    console.error('Fix: escape source double quotes for bash, including quotes in JS comments.');
  }

  if (violations.paidProviderOnPush.length) {
    console.error('\u2500\u2500 (l) Paid-provider spend in a push-triggered workflow \u2500\u2500\u2500');
    console.error('These workflows run on EVERY push and can bill a metered third-party API.');
    console.error('BRO-2984: test.yml ran validate-show-venue.js --all-provisional with');
    console.error('SCRAPINGBEE_API_KEY + BRIGHTDATA_TOKEN in scope on every push to main \u2014');
    console.error('222 scraper-spend-ledger rows attributed to "Test Suite" in ~2 days.\n');
    for (const { file, hits } of violations.paidProviderOnPush) {
      console.error(`  \u2022 ${file}`);
      for (const h of hits) console.error(`      ${h.message}`);
    }
    console.error('\nFix: move the work to a cron workflow (see');
    console.error('.github/workflows/audit-provisional-venues.yml for the pattern).');
    console.error('Exempt (legitimate): add  # paid-provider-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.runIdKeyedCache.length) {
    console.error('── (m) actions/cache key scoped to github.run_id ───');
    console.error('A run-id-keyed cache never dedupes: every job of every run mints a new entry.');
    console.error('BRO-3887: .github/actions/checkout-core-data saved a 3.4 GiB clone this way on');
    console.error('284 invocations across 191 workflows. The repo reached 28.06 GiB against');
    console.error("GitHub's 10 GiB limit, so LRU eviction wiped the whole cache namespace hourly —");
    console.error('including the 22 KB SERP cache, which took gather-reviews.js from 360 to 9,178');
    console.error('scraper credits/day on flat dispatch volume.\n');
    for (const { file, hits } of violations.runIdKeyedCache) {
      console.error(`  • ${file}`);
      for (const h of hits) console.error(`      ${h.message}`);
    }
    console.error('\nFix: key on content (hashFiles) or drop the cache if it does not pay for itself');
    console.error('— measure the restore+save step durations against a cold build before keeping it.');
    console.error('Exempt (legitimate): add  # hygiene-cache-runid-ok: <reason>  anywhere in the file.\n');
  }

  if (violations.oversizedExpression.length) {
    console.error('── (ae) run: block with ${{ }} near the expression size cap ───');
    console.error('GitHub evaluates a run block that contains any ${{ }} as ONE expression,');
    console.error(`the whole script included, capped at ${EXPRESSION_MAX_LENGTH} characters. Past the cap the`);
    console.error('workflow file is invalid: nothing can start it and nothing pages (BRO-7306:');
    console.error('the opening-night orchestrator could not run for a day).\n');
    for (const { file, hits } of violations.oversizedExpression) {
      console.error(`  • ${file}`);
      for (const h of hits) {
        console.error(`      run block at line ${h.lineNum}: ${h.bytes} bytes as an expression, ${h.expressions} \${{ }} (first at line ${h.firstExpressionLine})`);
      }
    }
    console.error('\nFix: move every ${{ }} out of the script into the step env: and read it as');
    console.error('"$NAME". A block with no ${{ }} is a plain string and is not capped this way.');
    console.error('There is no exemption marker for this rule.\n');
  }

  process.exit(1);
}

module.exports = {
  checkNeverRunWorkflowCoverage,
  neverRunCliScanDecision,
  NEVER_RUN_MIN_AGE_DAYS,
  NEVER_RUN_SNAPSHOT_PATH,
  findCoreFileWritesWithoutPush,
  getCoreFilesFromPushAction,
  findDeadCommitSteps,
  runLineMatches,
  findMissingGitIdentityCommits,
  findPipefailDeadExitCodeEcho,
  findShortPushTimeoutSteps,
  findStageWithoutCommitSteps,
  findCdThenRepoScript,
  findShortBatchPollTimeoutSteps,
  findShortRebuildTimeoutSteps,
  findRebuildWithoutMemoRestore,
  restoreCoversRebuild,
  BATCH_MODE_POLL_MINUTES,
  INLINE_POLL_MINUTES,
  findUnescapedApostrophesInSingleQuotedEval,
  findRunIdKeyedCaches,
};

if (require.main === module) {
  const { hasHelpFlag } = require('./lib/cli-help.js');
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/audit-workflow-hygiene.js\n\nChecks every .github/workflows/*.yml against the hygiene rules documented at the top of this file. No arguments — always audits the full workflow directory. Exits 1 on any violation.');
  } else {
    main().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  }
}
