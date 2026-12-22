# Codex lane measurement, December 10-17, 2026

This is a partial, read-only audit for Tom. The measurement period is December 10 through December 17 inclusive. The original runner summaries and Linear issue histories were unavailable to this worker, so the figures below are previously recorded findings, not a fresh reconstruction of every run or state transition.

## Runner results

The BRO-9517 finding preserved in `scripts/lib/codex-runner.js` says that, during December 10-17, Codex had 44 failed attempts and 43 landings. Of the failed attempts, 14 involved cards claimed and left open by at least two earlier non-Codex workers: 10 were blocked without changes and four were rejected or ran out of time. Two of the 43 landings were on such cards. These are attempt and landing counts, not necessarily unique issue counts; the source does not supply per-day totals or a complete breakdown of the other outcomes.

The card's December 18 comments report a subsequent worked-over filter and a change to prevent a Codex hand-back from counting as a failed attempt when a Claude worker selects its model. Those are later responses to the measurement, not December 10-17 results. The comments report 37 of 84 Codex-tried cards would start on Sonnet instead of Opus under the latter change; the population and period for that comparison are not specified as the measurement window.

## Linear issue transitions

A complete list of issue transitions during the window cannot be reconstructed from the supplied card comments. The recorded 43 landings and 44 failed attempts are outcomes, not proof of corresponding Linear state transitions. The available card history says BRO-9517 was claimed on December 17 at 14:43 UTC; a claim alone does not establish a state change. A December 22 comment says it was moved from In Progress back to Todo after abandonment, outside the measurement period. The original issue histories and runner-log comments are needed to quantify transitions during the period.

## Main branch changes

This checkout has shallow Git history, so its local `origin/main` log cannot establish the complete period. As an independent local lead, `data/audit/landed-change-proof.jsonl` records these landed changes during December 10-17 UTC whose file lists include Codex runner paths. The ledger is evidence of recorded landings, not a complete main-branch commit inventory:

| UTC landing date | Commit | Recorded subject |
| --- | --- | --- |
| Dec 13 | `dbddb742b` | Sparse-checkout jobs get `src/lib`; hygiene rule checks their require graph (BRO-9288). |
| Dec 14 | `2258c9ba9` | BRO-7356 startup watch handles an immediately ended child and reads the PID from the log. |
| Dec 14 | `4c71d05db` | BRO-7356 launcher appends to the child log and startup watch handles zombies. |
| Dec 14 | `27b33f341` | BRO-7356 cloud Codex runner detaches from the launching tool shell. |

## Evidence gaps and follow-up

On December 22 the read-only lookup helper returned `UNAVAILABLE: the look-up helper is not running in this run` for the runner-log search, BRO-9517 comments and GitHub runner runs. Retrieve the original runner summaries for December 10-17, issue state histories and a complete main commit history before treating this as a complete period audit. The card's December 19 comment also says a full-week re-measure was scheduled for December 25; that is outside this period and was still in the future as of this audit.
