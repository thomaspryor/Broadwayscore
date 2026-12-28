# Codex lane measurement, December 10-17, 2026

This is a partial, read-only audit for Tom. The measurement period is December 10 through December 17 inclusive, UTC. The original runner summaries and Linear issue histories were unavailable to this worker, so the figures below are previously recorded findings, not a fresh reconstruction of every run or state transition.

## Runner results

The BRO-9517 finding preserved in `scripts/lib/codex-runner.js` says that, during December 10-17, Codex had 44 failed attempts and 43 landings. Of the failed attempts, 14 involved cards claimed and left open by at least two earlier non-Codex workers: 10 were blocked without changes and four were rejected or ran out of time. Two of the 43 landings were on such cards. The landing ledger independently records **58 distinct Codex-lane landings** in the same UTC date window, 15 more than the quoted 43 (see inventory below). The reason for this discrepancy is unknown from the available sources. Do not treat 43 as the whole week's landing total or combine it with 58 to calculate a success rate. These are attempt and landing counts, not necessarily unique issue counts; the source does not supply per-day totals or a complete breakdown of the other outcomes.

The card's December 18 comments report a subsequent worked-over filter and a change to prevent a Codex hand-back from counting as a failed attempt when a Claude worker selects its model. Those are later responses to the measurement, not December 10-17 results. The comments report 37 of 84 Codex-tried cards would start on Sonnet instead of Opus under the latter change; the population and period for that comparison are not specified as the measurement window.

## Linear issue transitions

A complete list of issue transitions during the window cannot be reconstructed from the supplied card comments. The recorded 43 landings and 44 failed attempts are outcomes, not proof of corresponding Linear state transitions. The available card history says BRO-9517 was claimed on December 17 at 14:43 UTC; a claim alone does not establish a state change. A December 22 comment says it was moved from In Progress back to Todo after abandonment, outside the measurement period. The original issue histories and runner-log comments are needed to quantify transitions during the period.

## Main branch changes

### Codex-lane landing inventory

Source: `data/audit/landings.jsonl`, matching rows at lines 8494-9310 in this checkout. Select `ts >= 2026-12-10T00:00:00Z` and `ts < 2026-12-18T00:00:00Z`, with `branch` starting `land/codex-`; count each `(branch, sha)` pair once. Use the landed `sha`, not the branch `tip`. The ledger contains 60 matching rows and **58 distinct landings**. Two rows repeat existing pairs: `land/codex-bro-9273` / `510f7d885` on December 14 (lines 8861 and 8863) and `land/codex-bro-9385` / `2435f99d7` on December 15 (lines 9120 and 9123).

This is a ledger-based main-landing inventory; the ledger may omit commits that reached main by other routes. Its writer is `appendLanding()` in `scripts/lib/landings-ledger.js`, called by `.github/workflows/land.yml` and `scripts/land-train.js`. Shallow Git history does not prevent reporting the landings recorded here. These rows measure landings, not unique cards or confirmed Linear state changes. In particular, `land/codex-pr-1220` is a PR landing, not a card; branches landing again with different SHAs remain separate entries.

| UTC date | Distinct landings |
| --- | ---: |
| 2026-12-10 | 4 |
| 2026-12-11 | 2 |
| 2026-12-12 | 6 |
| 2026-12-13 | 6 |
| 2026-12-14 | 6 |
| 2026-12-15 | 9 |
| 2026-12-16 | 12 |
| 2026-12-17 | 13 |
| **Total** | **58** |

| UTC date | Branch | Landed SHA |
| --- | --- | --- |
| 2026-12-10 | `land/codex-bro-9128` | `32beb513c` |
| 2026-12-10 | `land/codex-bro-9077` | `8d283c044` |
| 2026-12-10 | `land/codex-bro-9135` | `779c706d1` |
| 2026-12-10 | `land/codex-bro-9012` | `195a9ba31` |
| 2026-12-11 | `land/codex-bro-9094` | `d1aa34a99` |
| 2026-12-11 | `land/codex-bro-9014` | `463e1a563` |
| 2026-12-12 | `land/codex-bro-9169` | `f5bfb3eaf` |
| 2026-12-12 | `land/codex-bro-9195` | `6150639c6` |
| 2026-12-12 | `land/codex-bro-9194` | `fdfbf8fa9` |
| 2026-12-12 | `land/codex-bro-9229` | `3bf41a50f` |
| 2026-12-12 | `land/codex-pr-1220` | `e05d33ee6` |
| 2026-12-12 | `land/codex-bro-9070` | `75507812f` |
| 2026-12-13 | `land/codex-bro-9063` | `1be8d02ae` |
| 2026-12-13 | `land/codex-bro-9257` | `bba52796b` |
| 2026-12-13 | `land/codex-bro-9233` | `384c27033` |
| 2026-12-13 | `land/codex-bro-9265` | `c96b12494` |
| 2026-12-13 | `land/codex-bro-9228` | `1d1b41c57` |
| 2026-12-13 | `land/codex-bro-9199` | `172837d51` |
| 2026-12-14 | `land/codex-bro-8284` | `57c6d1780` |
| 2026-12-14 | `land/codex-bro-9189` | `8976e00e3` |
| 2026-12-14 | `land/codex-bro-9182` | `b2b5a0ddb` |
| 2026-12-14 | `land/codex-bro-9262` | `b5952a21c` |
| 2026-12-14 | `land/codex-bro-6298` | `c2ea05572` |
| 2026-12-14 | `land/codex-bro-9273` | `510f7d885` |
| 2026-12-15 | `land/codex-bro-8890` | `1cf021343` |
| 2026-12-15 | `land/codex-bro-9332` | `ba0b2b0f0` |
| 2026-12-15 | `land/codex-bro-9307` | `d13893af4` |
| 2026-12-15 | `land/codex-bro-9334` | `513965e37` |
| 2026-12-15 | `land/codex-bro-9034-v2` | `39052d430` |
| 2026-12-15 | `land/codex-bro-9245` | `e4cd69f13` |
| 2026-12-15 | `land/codex-bro-9386` | `36a0d3954` |
| 2026-12-15 | `land/codex-bro-9385` | `2435f99d7` |
| 2026-12-15 | `land/codex-bro-9379` | `610534775` |
| 2026-12-16 | `land/codex-bro-9248` | `8f36de446` |
| 2026-12-16 | `land/codex-bro-4919` | `8870df065` |
| 2026-12-16 | `land/codex-bro-4856` | `8e7f221d5` |
| 2026-12-16 | `land/codex-bro-9428` | `1da12933e` |
| 2026-12-16 | `land/codex-bro-9187` | `9147b609b` |
| 2026-12-16 | `land/codex-bro-9367` | `cc0231491` |
| 2026-12-16 | `land/codex-bro-9376` | `88a87b51a` |
| 2026-12-16 | `land/codex-bro-9443` | `5f9b1abf0` |
| 2026-12-16 | `land/codex-bro-9264` | `d472d471e` |
| 2026-12-16 | `land/codex-bro-9233` | `22a5ec858` |
| 2026-12-16 | `land/codex-bro-9459` | `86814e13b` |
| 2026-12-16 | `land/codex-bro-5823` | `01aa2ca02` |
| 2026-12-17 | `land/codex-bro-9292` | `9f685bdc5` |
| 2026-12-17 | `land/codex-bro-9457` | `8a02b1406` |
| 2026-12-17 | `land/codex-bro-7560-v2` | `22bd83a76` |
| 2026-12-17 | `land/codex-bro-9273` | `5c47b0185` |
| 2026-12-17 | `land/codex-bro-6298` | `0209840fb` |
| 2026-12-17 | `land/codex-bro-9408` | `776173754` |
| 2026-12-17 | `land/codex-bro-9449` | `c2e58da14` |
| 2026-12-17 | `land/codex-bro-9454` | `333947840` |
| 2026-12-17 | `land/codex-bro-9511` | `dcf270897` |
| 2026-12-17 | `land/codex-bro-9068` | `baa70d254` |
| 2026-12-17 | `land/codex-bro-7976` | `b5e018945` |
| 2026-12-17 | `land/codex-bro-5825` | `a3996bafd` |
| 2026-12-17 | `land/codex-bro-9453` | `4b75df0e8` |

### Changes to the runner's own code

Separately, `data/audit/landed-change-proof.jsonl` (lines 5247 and 5717-5719) records these four landed changes whose file lists include Codex runner paths. This table describes runner implementation changes, not the lane's output, and is not added to the 58-landing total above.

| UTC landing date | Commit | Recorded subject |
| --- | --- | --- |
| Dec 13 | `dbddb742b` | Sparse-checkout jobs get `src/lib`; hygiene rule checks their require graph (BRO-9288). |
| Dec 14 | `2258c9ba9` | BRO-7356 startup watch handles an immediately ended child and reads the PID from the log. |
| Dec 14 | `4c71d05db` | BRO-7356 launcher appends to the child log and startup watch handles zombies. |
| Dec 14 | `27b33f341` | BRO-7356 cloud Codex runner detaches from the launching tool shell. |

## Evidence gaps and follow-up

On December 22 the following read-only lookups were retried. Each exited 3 and returned exactly `UNAVAILABLE: the look-up helper is not running in this run. Report the live step as REMAINING.`:

```sh
node scripts/codex/lookup.js linear search --text 'Codex runner log' --limit 50
node scripts/codex/lookup.js linear comments BRO-9517 --limit 100
node scripts/codex/lookup.js gh runs --workflow codex-runner.yml --limit 100
```

Retrieve the original runner summaries for December 10-17 and issue state histories before treating this as a complete period audit. The ledger inventory above is available now; reconciling its 58 distinct landings with the quoted 43 still needs the original measurement's population and method. The card's December 19 comment also says a full-week re-measure was scheduled for December 25; that is outside this period and was still in the future as of this audit.
