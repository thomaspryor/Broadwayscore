# BRO-10404: merged-tree timeout evidence

The merged-tree gate explicitly excluded `ETIMEDOUT` from its one retry for
incomplete runs. Land therefore refused an otherwise checked branch after one
14-minute timeout. The fix permits one retry in Land, using the same checkout,
test selection and cap. A reported test failure, repeated timeout or killed
child still blocks. Local merges retain their single attempt because their
15-minute push lock cannot cover two full runs. Land already supplies
`MERGE_TEST_GATE_NO_LOAD_SCALING=1` and has a 30-minute outer cap.

## Last 30 days

Window: 2026-12-02T23:05:46.502Z through 2027-01-01T23:05:46.502Z, ending at the
latest retained landing. `data/audit/landings.jsonl` contains 4,043 successful
landing records in that window and **zero records with `failedCheck`**. It
cannot directly supply the refusal count requested by the card.

The retained alert ledger names six branches with merged-tree refusals in
that window. Read-only GitHub look-ups confirm **five timeout refusals**:
three without a reported assertion failure, and two with real red tests too.
This is an observed count from retained alerts, not a claim that no unrecorded
refusal occurred. The look-up helper lists at most 30 recent runs and has no
date filter or pagination, so an exhaustive historical count remains unproven.

Each row was checked with `node scripts/codex/lookup.js gh run RUN_ID` and
`node scripts/codex/lookup.js gh log JOB_ID --tail 400`:

| Run ID | Land job ID | Observed result |
| --- | --- | --- |
| 49410360753 | 152103932654 | New email-design test failure; no timeout refusal |
| 49421309340 | 152162908982 | Colocated email test failure; no timeout refusal |
| 49635419276 | 152890021638 | Timeout only, 14m3s; two timed-out checks in the run |
| 50999016908 | 157461766256 | Timeout plus three reported test failures, 14m3s |
| 52859479978 | 163650380242 | Timeout only, 14m3s |
| 52942795050 | 163925918381 | Timeout only, 14m2s; the card's incident |
| 52997313165 | 164108086686 | Timeout plus outlet-name test failure, 14m2s; two checks |

Run 51010032479 was also inspected: Checks failed and Land was skipped.
The branch discovery commands were
`node scripts/codex/lookup.js gh runs --workflow land.yml --status failure --branch BRANCH --limit 10`,
for `land/bro-9171-money-email`, `land/bro-9409-we-opening-drafts-v2`,
`land/bro-9750-hourly-live-tests`, `land/job/linear-BRO-10310-myaof5zk` and
`land/bro-10310-audit-reports`.
`node scripts/codex/lookup.js gh runs --workflow land.yml --status failure --limit 30`
returned only January 1 runs, confirming it does not cover the requested window.

The card's job log confirms the full recheck was selected because main and
the branch both changed `data/outlet-registry.json`. The successful landing
ledger records `land/fewer-publishes-v2` at `a112e7ce56bee8c1f59d19e4bab4486b858d8426`
in run 52950231622 at 2026-12-31T11:39:47.070Z.

## Reproduction and before/after

HEAD and origin/main were both `070a5867ed76475d76313b939c00de1355480f30`.
`node --test scripts/lib/merged-tree-timeout.test.mjs` initially failed because
the file did not exist. `git show origin/main:scripts/lib/merge-post-merge-test-gate.js`
confirmed the timeout exclusion was still present.
`git log -S 'killed before finishing' --oneline -5` could not complete: the
partial clone tried to fetch absent blobs into a read-only shared Git store
(`Unable to create temporary file .../.git/objects/pack/tmp_pack_XXXXXX`).

A `node -` replay loaded origin/main's actual `runTestGate` and the changed
function, parsed the status and spawn error from the three timeout-only job
logs above, and injected those outcomes into the real function on a fixture
checkout. Each simulated second attempt timed out too, to prove it could not
silently pass. The measured number of records receiving a retry changed from
**0 to 3**. Each run, 49635419276, 52859479978 and 52942795050, changed from zero
retries to one; all remained refused when the second attempt timed out.
This measures retry eligibility, not a claim that historical deployments
were rerun or would necessarily finish green. No production records changed.

The fixture class guard separately checks recovery on green, real red after
a retry, partial red before a timeout, repeated timeouts, misleading zero
exit statuses, the retry opt-out, the local lock limit and a real timed-out
child followed by a complete passing test run.

## Caller, cousins and cost

`scripts/lib/land-branch.js:747` invokes the gate; its CLI calls `runTestGate`.
The existing caller supplies the CI cap setting, so no workflow or flag was
added. The new test is in the existing `scripts/lib/*.test.mjs` CI collection.

The whole-repo search was:

```sh
grep -rnI -E 'killedByTimeout|killed before finishing|merged-tree-tests.*ETIMEDOUT|timeout-killed merged run' src/ scripts/ data/ tests/ .github/
```

It found one production exclusion and the old tests that required no retry.
Those expectations were updated. The adjacent status-zero test also allowed
a killed child to pass; it now requires refusal. Existing fixture directories
are cleaned up with retrying removal.

No paid fetches, LLM calls or service API calls are added. The extra work is
at most one test-process execution after a qualifying Land timeout, with the
existing 14-minute per-run and 30-minute outer caps. No cron is added. A retry
that then needs a baseline comparison can still hit the outer cap and refuse;
the change does not weaken that limit or waive any real failure.

## Verification

- `node --test scripts/lib/merged-tree-timeout.test.mjs`: 12 passed. With the
  implementation restored from origin/main: 5 passed, 7 failed; after restoring
  the fix: 12 passed, 0 failed.
- `node --test --test-timeout 300000 scripts/lib/merge-post-merge-test-gate.test.mjs scripts/lib/merged-tree-timeout.test.mjs scripts/lib/land-branch.test.mjs scripts/lib/tmpdir-for-tests.test.mjs scripts/lib/tap-failure-parser.test.mjs tests/unit/merge-worktree-push-verification.test.mjs`:
  223 passed, 0 failed.
- `bash scripts/lib/merge-worktree-to-main.post-merge-test-gate.test.sh`:
  10 passed, 0 failed.
- `node --test tests/unit/tmp-git-repo-teardown-retries.test.mjs tests/unit/ci-config-hygiene.test.mjs`:
  27 passed, 0 failed.
- `node scripts/live-data-lane.js --verify-changed --refuse-undeclared --files=scripts/lib/merged-tree-timeout.test.mjs,scripts/lib/merge-post-merge-test-gate.test.mjs`:
  traced both files, test exit 0, zero undeclared live tests, zero stale markers.
- `node scripts/audit-test-yml-manifest-paths.js`: no gaps or orphans.
- `node scripts/audit-orphan-tests.js`: all 3,812 unit files registered.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh /tmp/gauntlet`:
  exit 1 only for missing `actionlint` and `gitleaks`. The latter's scanner from
  origin/main was run independently and also exited 2 with
  `gitleaks is not installed; secret scan of code paths skipped`.
- `git diff --check`: passed. No TypeScript, UI, workflow or private data files
  changed. Runner review, complete historical enumeration and the missing-tool
  checks remain outside this worker's verified result.
