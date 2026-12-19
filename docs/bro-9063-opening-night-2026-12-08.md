# Opening-night audit: 8 December 2026

The press-night records for Hole!, Divine: Beyond the Flamingos, and Potted
Panto remain UNKNOWN. This is a measurement limitation, not a clean
press-night result.

- Hole! and Divine used the Off-Broadway market default embargo of 03:00 UTC
  on 9 December. Their lane records first found a review at 01:43:25 UTC and
  02:03:20 UTC respectively. These observations do not establish whether the
  actual embargo was earlier or the reviews were published early. Do not infer
  an embargo override from them; the first-live delay cannot be measured.
- Both Off-Broadway records report no BWW roundup found at the +2h and +6h
  captures. Potted Panto's captures used the archive only and also found no
  census. An empty census does not prove complete coverage. Consequently +2h
  coverage and same-night completeness remain UNKNOWN for all three, as does
  the optional end coverage. A current roundup cannot establish what was
  available at those historical capture times.
- All three records report stability PASS. Potted Panto also reports first-live
  PASS, three minutes after its assumed embargo. These results do not resolve
  the missing census.

The later slow-market audit is a separate, current coverage check. With the
12 December 23:58 UTC gap audit snapshot and 13 December core data, Hole! had
11 live reviews and Potted Panto had 6, with no cited missing reviews in either
audit. Divine had 5 live reviews but remained BLIND because no Verdict or BWW
article was found, so its zero cited gaps is not evidence of complete coverage.
Anthony DeVito: Jersey Boy had zero live reviews and zero census candidates;
the slow-market PASS does not establish that reviews were published. These
counts do not backfill the missing opening-night census.

Reproduce with `node scripts/press-night-record.js --show=ID --night=2026-12-08 --check`
for each of the three shows and
`node scripts/slow-market-grade.js --opened-from=2026-12-08 --opened-to=2026-12-09 --check-fails`.
The latter requires the generated `data/audit/show-review-gap.json` snapshot.
