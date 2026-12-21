# BRO-9589 regional opera triage (worked as BRO-9639)

No review text appears in this file. Plan ids are in `data/pending-fixes/`.

## Cause

Fetched page text kept inline script, style and ad-tag residue (Metro Weekly pages carried consent strings, ad slots and another show's teasers). The ensemble then judged mixed text and rejected real reviews as wrong production.

## Code fix (landed)

- `scripts/lib/script-residue.js` cuts script, CSS and ad-tag residue; wired into `stripTrailingJunk` (`text-cleaning.js`) and flagged by `isGarbageContent` (`content-quality.js`).
- Guard test: `scripts/lib/script-residue.test.mjs` (synthetic fixtures, fails with the fix reverted).
- Repair script: `scripts/strip-script-residue.js`, run through plans A and B.
- Listing guard: `non-review-url-patterns.js` now refuses `dctheatrescene.com/show/<slug>`.

## Per-file verdicts

| File | Verdict | Plan |
|---|---|---|
| nixon-in-china-regional-2026/metro-weekly--kate-wingfield | Residue cut (23,679 to 6,053 chars). wrong_production rejection cleared (residue caused it). Rescored 62 to 66. | bro-9639-a |
| madama-butterfly-regional-2026/metro-weekly--kate-wingfield | Residue cut (to 5,770 chars). Not rejected. Rescore queued (was 95). | bro-9639-a |
| mj-2022/rollingstone--david-browne, a-bronx-tale-2007/broadway-and-me--janice-c-simpson, titanique-2026/guardian--adrian-horton | Residue cut, rescore queued. | bro-9639-a |
| 276 other rows with residue | Residue cut, multi-show flag cleared where the cleaned text is no longer multi-show, rescore queued. | bro-9639-b |
| madama-butterfly-regional-2026/dctheatrescene--unknown | Classified not_a_review. It is a show listing page (no byline). Ingested by the audit-show-review-gap auto-ingest because no `/show/<slug>` listing pattern existed for this host. Guard added. | bro-9639-b |
| nixon-in-china-regional-2026/wsj--heidi-waleson, madama-butterfly-regional-2026/wsj--heidi-waleson | Paywalled teaser (about 737 chars). Stays excluded; no paywall workaround. The tooling has no teaser or paywalled label (incompleteReason and contentTier are not editable), so the existing wrong_production exclusion stands. | none |

## Rejections reviewed and left standing

The ensemble reasoning for every other residue-adjacent rejection cites a real non-review (press release, obituary, news roundup, another show or film page). They stand.

## Left for follow-up

- Raw HTML dumps (1 Minute Critic x5, purewow schmigadoon): the cleaner skips text with 30 or more tags. hells-kitchen Matthew Wexler file duplicates the clean Ryan Leeds file for the same URL, so delete it.
- urinetown-2001/variety--charles-isherwood-bway: real review under site nav chrome, rejected garbage_text.
- 33 locked rows with residue (skipped by design).
- All-code files and single-declaration WSJ CSS fragments the cleaner cannot cut without leaving under 2 percent.
