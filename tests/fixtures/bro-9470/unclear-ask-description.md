UNPARKED (BRO-8925 2026-12-07, owner answer on file): was parked: \[dead-end-handler BRO-8498\] Waits on a written decision (see the DECISION NEEDED in its last pause report). Comment on the card to reopen it.

DECISION NEEDED: May West End 2015-16 closing dates be estimated from the last Theatre Record A-Z issue that lists each show?
Why this is your call: it breaks the standing rule that run dates come only from Theatre Record and are never guessed, and it affects the published data. Option A - Allow estimates (flagged as estimated, within one fortnightly issue, about 158 titles within 16 days): unblocks promotion of roughly 46 real shows and the 2015-16 pipeline (\~$40) / dates are approximate and could be wrong by up to two weeks.
Option B: Keep the rule, skip closing dates: no guessed data / only 2 shows (Groundhog Day, Breakfast at Tiffany's) can be promoted, season stays SEASON FAIL.
My recommendation: Option A, with the estimate flagged on each row, because season coverage matters more than a two-week date error on closed shows.
Default: nothing changes; the card stays paused.

OWNER ANSWERED 2026-12-07: "Is there some other source for these? We shouldn't estimate." Do not estimate closing dates. Worker task: look for another real source for 2015-16 West End run dates (Theatre Record issue text for the missing A-Z issues 159, 160, 163, [theatre.reviews](<http://theatre.reviews>), Stagedoor, The Stage, London Box Office) and promote only shows with a sourced date. If none exists for a show, leave its closing date blank and say so on the card.

Original question (closed, kept for history): estimate 2015-16 closing dates from the last Theatre Record A-Z issue that lists each show.

Continuation of BRO-6268 (owner Option B, hard cap $350 external spend; $0 spent so far).

## Findings (BRO-6268 session, 2026-10-26)

* OCR is NOT needed for 2010-2016. Every TR PDF probed (volume/35 = Sept 2015 fortnightly issue, 68 pages; issue/531 = 1994, 80 pages) has an embedded text layer (6,100-6,650 chars/page). pdftotext reads them; text carries ordinary OCR typos (e.g. "infonnative", "ifs"). The $50-80 OCR build is not required. Tesseract is still free in CI (apt tesseract-ocr; 200 dpi, \~95% mean confidence, \~8 s/page) if a page ever has an empty text layer.
* TR search has no date filter (fields: query, title/synopsis/people/location checkboxes, order=oldest|newest). Hits link /archive/volume/V/page/N (V=29:2009 ... 35:2015) or /archive/issue/N#page=P (pre-2009). Both download as the whole fortnightly issue PDF using the PHPSESSID cookie.
* WOS cannot supply 2015-16: discover-historical-shows-we.js --season=2015-2016 gives 2 listings, 0 promotable, 5 unlisted reviews (all Jul-Aug 2016).
* Best enumeration source: every issue ends with "A-Z of productions running in London at <date>" listing each London production: TITLE (caps), type (New musical/Revival/Transfer/UK premiere), venue, "opened dd.mm.yy (pNNN)" or "season dd.mm-dd.mm.yy", plus box-office/press phone numbers. pdftotext -layout interleaves its columns, so lines mix entries; parse with raw mode or column crop, then use title -> resolve-we-unlisted-tr.js style TR lookup to get venue + run dates (dates only from TR, never review dates).

## Plan

1. Add scripts/enumerate-tr-az-productions.js (CI only, TR login): for each Theatre Record issue Sept 2015 - Aug 2016 (issue ids from /archive/2015/ and /archive/2016/ pages; probe modes @path and @dump:<hit>:az:N in scripts/probe-tr-scanned.js show structure), pdftotext the A-Z section, extract caps titles with type + "opened/season" dates, dedupe across issues, drop long-runners already in shows.json and retired ids, write data/audit/we-historical-tr-az-2015-2016.json (titles, types, dates, page refs; no prose). Unit-test the parser with require() on masked real text.
2. Feed titles into the review-led chain (resolve-we-unlisted-tr.js -> we-historical-review-led-2015-2016.json -> promote-historical-we.js --plan -> execute-approved-fix.yml apply), validate-show-venue.js before every row.
3. Then the BRO-5851 pipeline for 2015-16 to SEASON PASS: gather, review-refresh tr_show_filter batches, collect, llm-ensemble-score (max_cost=6), posters, metadata, fact-check sample (\~$3), audit-we-historical-season.js --season=2015-2016. Estimated \~$40 for the season, then 2014-15 down to 2010-11 the same way (volumes 30-34, same issue format).
4. Not needed: OCR build.

## Acceptance criteria

All 2015-16 West End historical listings have been enumerated from Theatre Record A-Z sections, deduplicated, resolved against TR venue and run-date records, promoted to shows.json, and validated. The pipeline has run through to SEASON PASS metadata enrichment (reviews refreshed, LLM scores computed, posters collected, fact-check sample reviewed).

VERIFY: `node scripts/validate-data.js --strict`

Filed by: session (kind: enumerate listings promote run pipeline season pass)