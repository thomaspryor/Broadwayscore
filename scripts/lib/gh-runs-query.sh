#!/usr/bin/env bash
# gh-runs-query.sh — list a workflow's runs, newest-first, through the Actions REST endpoint.
#
# BRO-2771 (follow-on to BRO-2767). NEVER use `gh run list --limit=N` for run history on this
# repo. With 6,600+ test.yml runs on main the gh CLI's paginated run listing returns arbitrary,
# sometimes months-stale result SETS — not merely a mis-ordered page. Three identical invocations
# about a minute apart on 2026-09-04 returned Sep 3-4 runs, then Aug 26-29 runs, then Aug 5 runs,
# with the core rate limit at 5000/5000 and the documented full workflow path in use. Every
# consumer assumes newest-first, so a stale page silently produces a wrong verdict.
#
# BRO-2767 fixed the six JavaScript call sites in scripts/health-check.js (see ghRunsQuery there).
# This is the bash equivalent, and it deliberately emits the SAME field names that
# `gh run list --json` did, so callers' downstream jq expressions need no edits:
#
#     databaseId  headSha  createdAt  updatedAt  conclusion  status
#
# plus startedAt (BRO-8812): .run_started_at (falls back to created_at). createdAt is when the run
# was QUEUED, so createdAt..updatedAt includes time waiting on a concurrency group; a duration
# check must start from startedAt or it reports queue backlog as deploy slowness.
#
# Emitting raw REST keys (.id/.head_sha/.created_at) instead would silently blank every
# downstream `.createdAt` and make check-cron-health report "No successful runs found at all!"
# for every cron it watches.
#
# Sourcing this file requires a repo checkout. `.github/workflows/vercel-deploy.yml`'s
# `check-streak` job has no checkout step, so it carries an inline copy of the same query with a
# comment pointing here. Keep the two in sync.

# The jq program. Two invariants live here and nowhere else:
#   1. The result is an ARRAY. Raw REST returns an OBJECT ({total_count, workflow_runs}), and
#      `jq 'length'` on that object returns 2, not the run count — which is how a naive port of
#      check-cron-health's deploy-duration step would have errored and exited 1 on every daily run.
#   2. Newest-first is asserted here rather than inherited from the transport, matching
#      sortRunsNewestFirst() in scripts/health-check.js.
#   3. A run with a missing or unparseable created_at sorts LAST rather than
#      wherever lexical comparison happens to put it, matching sortRunsNewestFirst()
#      in scripts/health-check.js. Without this a null date sorts ahead of real ones
#      under `sort_by | reverse` and becomes the "newest" run.
GH_RUNS_JQ='[.workflow_runs[] | {databaseId: .id, headSha: .head_sha, createdAt: .created_at, updatedAt: .updated_at, startedAt: (.run_started_at // .created_at), conclusion: .conclusion, status: .status, displayTitle: .display_title}] | sort_by(if (.createdAt | type) == "string" and (.createdAt | test("^[0-9]{4}-")) then .createdAt else "" end) | reverse'

# gh_runs_query <repo> <workflow-file> <per-page> [key=value ...]
#
# <repo> is passed EXPLICITLY rather than resolved inside here, because the right answer differs
# by caller and neither default is safe everywhere:
#   - Inside a workflow, pass "$GITHUB_REPOSITORY". check-cron-health.yml already resolves the
#     repo that way at lines 170, 172 and 196 of the same bash step; using a different form for
#     the runs query would leave the state check reading one repo and the recency check another.
#   - Locally (scripts/ci-health-check.sh), pass the literal {owner}/{repo} placeholder, which gh
#     expands from the checkout. Note it is NOT env-immune: a GH_REPO in the environment overrides
#     it (purge-archives-history.yml:86, rotate-gitlab-token.yml:101 both set one).
#
# Extra key=value pairs are appended to the query string verbatim: status=success,
# status=completed, branch=main, event=push.
#
# VALUES ARE NOT URL-ENCODED (BRO-2780). They are concatenated into the query string exactly as
# given, so any character with a reserved meaning in a URL query must already be encoded by the
# caller. The one that comes up in practice is the `>` in a date filter: `gh run list`'s
# `--created=">$SINCE"` becomes `created=%3E$SINCE` here, NOT `created=>$SINCE`. Encoding is left
# to the caller rather than done here because every current caller passes plain alphanumeric
# values, and silently percent-encoding them would corrupt any value that is already encoded.
# The same is true of the two PATH components: <repo> and <workflow-file> are interpolated into
# the request path as given. Both are call-site literals today, not user input, so this is a
# documentation point rather than an injection surface.
#
# Also note the REST endpoint keys runs by workflow FILE NAME (or numeric id), not by the
# workflow's display `name:`. `gh run list --workflow="Collect Review Texts"` accepts the display
# name; this helper does not. Convert such call sites to the file name first.
#
# Prints a JSON array on stdout. Exits 2 on a bad per-page.
gh_runs_query() {
  local repo="$1" workflow="$2" per_page="$3"
  shift 3

  if [ -z "$repo" ] || [ -z "$workflow" ]; then
    echo "gh_runs_query: repo and workflow-file are required" >&2
    return 2
  fi

  # The REST endpoint silently CAPS per_page at 100 and returns a shorter window than asked for.
  # For a streak scan that reads as "the streak ended here", so fail loudly instead of quietly
  # measuring the wrong thing. Mirrors the same guard in ghRunsQuery() (scripts/health-check.js).
  case "$per_page" in
    ''|*[!0-9]*) echo "gh_runs_query: per-page must be an integer 1-100, got '${per_page}'" >&2; return 2 ;;
  esac
  if [ "$per_page" -lt 1 ] || [ "$per_page" -gt 100 ]; then
    echo "gh_runs_query: per-page must be 1-100 (REST caps it), got ${per_page}" >&2
    return 2
  fi

  local query="per_page=${per_page}"
  local pair
  for pair in "$@"; do
    [ -n "$pair" ] && query="${query}&${pair}"
  done

  # `gh api` prints the HTTP ERROR BODY to STDOUT on a non-2xx (raw, with --jq
  # bypassed) — `gh run list` printed nothing. So a caller writing
  # `gh_runs_query ... || echo '[]'` would get `{"message":"Not Found",...}[]`, and
  # `jq 'length'` on that yields a two-line string that makes `[ "$COUNT" -eq 0 ]`
  # error out and be SKIPPED under `set -e`, turning a 403 into a printed
  # "durations healthy". Buffer the output and emit it only on success, so a failed
  # query produces a non-zero status and NOTHING on stdout.
  local out
  if ! out=$(gh api "repos/${repo}/actions/workflows/${workflow}/runs?${query}" --jq "$GH_RUNS_JQ"); then
    return 1
  fi
  printf '%s\n' "$out"
}

# Absolute dir of this library, captured at source time (a caller may cd before calling).
GH_RUNS_QUERY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# gh_run_deploy_minutes <repo> <run_id>
# BRO-8812: minutes the run's `deploy` job took (jobs API), via scripts/lib/deploy-job-minutes.js.
# Prints the integer on success and returns 0. Prints NOTHING and returns 3 when the run has no
# measurable successful deploy job (skipped job: the normal case for most green runs), or 1 when
# the jobs query or node itself failed (auth/rate-limit/network). Callers skip on 3 and count 1 as
# an outage; neither may fall back to run wall time (it includes concurrency-queue wait).
gh_run_deploy_minutes() {
  local repo="$1" run_id="$2" jobs mins rc
  if ! jobs=$(gh api "repos/${repo}/actions/runs/${run_id}/jobs?filter=latest&per_page=100" --jq '.jobs'); then
    return 1
  fi
  mins=$(printf '%s' "$jobs" | node "${GH_RUNS_QUERY_DIR}/deploy-job-minutes.js")
  rc=$?
  if [ "$rc" -eq 3 ]; then return 3; fi
  if [ "$rc" -ne 0 ]; then return 1; fi
  printf '%s\n' "$mins"
}
