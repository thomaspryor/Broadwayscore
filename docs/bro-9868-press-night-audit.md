# BRO-9868: December 23 press-night record

The Nutcracker and the Mouse King is an Off-West End production, outside the original Broadway and Off-Broadway audit. Its press-night record remains UNKNOWN and the night must not be reported as clean.

The record's assumed embargo is 21:00 UTC on December 23. The +2h reference captured at 23:00:33 UTC has `count: 0`, `coverage: null`, and `censusNote: "archive only"`. The end reference captured at 03:00:45 UTC on December 24 has the same values. For this market the census builder reads the archive only; the live BWW fallback is for NYC markets. The record does not establish whether no relevant roundup existed or the archive was unavailable, so neither explanation should be presented as fact.

- **coverage-2h:** UNKNOWN because the capture contains no census denominator. Two live reviews at the +2h sample do not establish how many reviews an aggregator listed at that time.
- **same-night-completeness:** UNKNOWN because the recorded review files were live in time, but the missing +2h census prevents checking them against the aggregator's listings. The December 24 audit comment checked two live reviews, but that later check cannot establish the historical listing.
- **coverage-end:** UNKNOWN and informational because the end capture likewise has no census denominator. The probe stopped at approximately +6h; it did not measure +24h coverage.

The three gates stay UNKNOWN: a later census cannot by itself establish what an aggregator listed at +2h, and setting them to PASS would manufacture evidence. The night is not logged as clean.

**Update 2026-12-30.** Since BRO-10002 (commit 667c7f5027) the acceptance command reports the night as UNMEASURABLE and exits 0: the probe window is over and the only required gaps are missing census evidence, so there is nothing left to repair. `scripts/linear-brain.js create` now records an audit whose only open nights are UNMEASURABLE in the routine-log ledger (BRO-6130) instead of filing a work card; FAIL and UNKNOWN nights still get a card.
