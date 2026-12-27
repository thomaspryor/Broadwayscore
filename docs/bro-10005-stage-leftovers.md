# BRO-10005: Stage collection leftovers

Status on 2026-12-27: selection defect fixed locally; seven article recoveries
remain unverified. Passing the unit command does not establish that all nine
reviews have been recovered. No private review records were changed.

## Cause and change

`collect-review-texts.js` detects garbage in stored text before calling
`mayShortCircuitCollected()` in `scripts/lib/url-corrected-refetch.js`.
Its complete-text branch respects that detection, but its scored-text branch
ignored it. A score obtained separately could therefore protect an account wall
from recollection. The fix makes the scored branch respect `hasGarbageText` too.
The existing retry ledger, provider caps and protected corrected-file handling
still apply. No new collection route, scheduled job or API integration was added.

The new `tests/unit/stage-leftover-wall.test.mjs` uses synthetic fixtures and the
real detector, scored-review predicate, collection predicate and retry gate.
It covers Stage account walls, other outlets' consent/error pages, clean recovered
text, explicit protection, unscored walls and abandonment.

## Historical evidence

- `node scripts/codex/lookup.js gh run 51965184565` returned a successful
  `collect-reviews-single` job, ID `160667198522`, on commit `e08f63ccf`.
- `node scripts/codex/lookup.js gh log 160667198522 --tail 400` returned only the
  final 400 of 40,716 lines, after collection. Larger tails were refused.
- GitHub's connected `fetch_workflow_job_logs` tool, with
  `repo_full_name=thomaspryor/Broadwayscore` and `job_id=160667198522`, returned
  the complete log. Line references below refer to that log.
- The run used an empty `REVIEW_FILTER`, `MAX_REVIEWS=40` (line 2809), and loaded
  six Stage cookies (line 34419). The account was not universally failing:
  other Stage articles passed collection and verification during this run.

| Record | Observed cause and current disposition |
| --- | --- |
| [44](https://www.thestage.co.uk/long-reads/how-theatres-harness-the-power-of-pantomime-to-connect-with-communities) | Log line 3031: `skippedFetchAbandoned`, `url_content_mismatch`, four failures. Stored diagnostic says zero show mentions in 16,703 characters; current body is empty. This is a content-mismatch investigation, not evidence that cookies failed. Still needs source verification before a terminal data verdict. |
| [Brilliant Jerks](https://www.thestage.co.uk/reviews/brilliant-jerks-review-at-southwark-playhouse-london-from-joseph-charlton) | Lines 35113-35119: `showNotMentioned` triggered URL discovery; no acceptable alternative was found, so no fetch followed. Now recovered: 2,720 characters, `contentTier=complete`, subscriber-session fetch at 2026-12-27T07:09:30Z, and garbage detection is false. No additional data edit needed for full text. |
| [Meetings](https://www.thestage.co.uk/reviews/meetings-review-orange-tree-london-2023-mustapha-matura-kalungi-ssebandeke-kevin-n-golding-martina-laird-bethan-mary-james) | Lines 34873-34894: discovery replaced the candidate with an Arcola review; the fetched page was rejected as the wrong production. Now recovered: 2,970 characters, `contentTier=complete`, subscriber-session fetch at 2026-12-27T07:07:45Z, and garbage detection is false. No additional data edit needed for full text. |
| [The Present](https://www.thestage.co.uk/reviews/2017/cate-blanchett-in-the-present-review-at-barrymore-theatre/) | No Stage processing entry for this URL in the full run log. Current record has empty text, `needsRefetch=true`, an earlier corrected URL, `showNotMentioned=true`, and `httpStatus=404`. The run was limited to 40 candidates; the log does not establish its exact selection exclusion. Needs a live check of both stored URL candidates, not a permanent verdict based on the old 404 alone. |
| [The Scottsboro Boys](https://www.thestage.co.uk/reviews/the-scottsboro-boys-review-at-lyceum-theatre-new-york) | Log line 31091: `skippedFetchAbandoned`, `all_tiers_timeout`, one failure. Current text remains empty. Needs a targeted authenticated retry; an old timeout does not prove permanent unavailability. |
| [Bad Cinderella](https://www.thestage.co.uk/reviews/bad-cinderella-review-at-imperial-theatre-new-york-from-andrew-lloyd-webber) | Stored account wall, score present: reproduced incorrect scored-text skip. Fixed selection branch now reaches the retry ledger, which still has three garbage failures and `fetchDiscoveryAbandoned=true`. Needs targeted authenticated recovery. |
| [Romeo + Juliet](https://www.thestage.co.uk/reviews/romeo-juliet-review-at-circle-in-the-square-new-york-kit-connor-rachel-zegler-jack-antonoff) | Stored account wall, score present: reproduced incorrect scored-text skip. Fixed selection branch no longer skips it. No current failed-fetch ledger row was found for this file. Actual authenticated recovery remains unverified. |
| [Showstopper](https://www.thestage.co.uk/reviews/showstopper-the-improvised-musical-review-at-the-other-palace-london--hugely-entertaining) | Stored account wall, score present: reproduced incorrect scored-text skip. Fixed branch now reaches the retry ledger, which still has three garbage failures and `fetchDiscoveryAbandoned=true`. Recovery must also verify production identity against the recorded publication date and venue. |
| [Suffs](https://www.thestage.co.uk/reviews/suffs-review-at-music-box-theatre-new-york-by-shaina-taub) | Log line 25910: `skippedFetchAbandoned`, three garbage failures. Stored wall has no assigned score, so the scored-skip defect does not affect it. Needs targeted authenticated recovery. |

`loadCookiesForDomain('thestage.co.uk')` returned zero cookies in this worker.
`BRIGHTDATA_TOKEN` and `SCRAPINGBEE_API_KEY` are absent. Authenticated collection
and private-data writes were therefore not performed. No article was declared
permanently unavailable merely because it exhausted a retry budget.

## Reproduce the real-data effect without writes or fetches

This compares the actual main implementation with the working-tree implementation.
Run before landing; after landing, substitute the preceding revision for
`origin/main`. It prints metadata and decisions only, never review text.

```sh
node - <<'JS'
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Module = require('node:module');
const file = path.resolve('scripts/lib/url-corrected-refetch.js');
const old = new Module(file);
old.filename = file;
old.paths = Module._nodeModulePaths(path.dirname(file));
old._compile(execFileSync('git', ['--no-lazy-fetch', 'show', 'origin/main:scripts/lib/url-corrected-refetch.js'], { encoding: 'utf8' }), file);
const current = require(file);
const { isGarbageContent } = require('./scripts/lib/content-quality');
const { shouldSkipScoredReview } = require('./scripts/lib/review-guards');
const ids = ['44-off-broadway-2025', 'brilliant-jerks-off-west-end-2023', 'meetings-off-west-end-2023', 'the-present-2017', 'the-scottsboro-boys-2010', 'bad-cinderella-2023', 'romeo-juliet-2024', 'showstopper-the-improvised-musical-west-end-2023', 'suffs-2024'];
let changed = 0, beforeGarbageSkips = 0, afterGarbageSkips = 0;
for (const id of ids) {
  const dir = path.join('data/review-texts', id);
  for (const name of fs.readdirSync(dir).filter(n => n.startsWith('thestage--') && n.endsWith('.json'))) {
    const d = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    const options = {
      isTruncated: ['truncated', 'needs-rescrape'].includes(d.contentTier) || d.textQuality === 'truncated' || d.textStatus === 'truncated',
      hasGarbageText: !!d.fullText && isGarbageContent(d.fullText).isGarbage,
      completeSkip: d.contentTier === 'complete' || d.textQuality === 'full',
      scoredSkip: shouldSkipScoredReview(d, 0), datelessDateRetry: false,
    };
    const before = old.exports.mayShortCircuitCollected(d, options);
    const after = current.mayShortCircuitCollected(d, options);
    changed += Number(before !== after);
    beforeGarbageSkips += Number(options.hasGarbageText && before);
    afterGarbageSkips += Number(options.hasGarbageText && after);
    console.log(JSON.stringify({ id, garbage: options.hasGarbageText, before, after }));
  }
}
console.log(JSON.stringify({ changed, beforeGarbageSkips, afterGarbageSkips }));
JS
```

Measured result: three changed decisions, garbage skips **3 -> 0**. Examples:
Bad Cinderella, Romeo + Juliet and Showstopper change from skipped to reaching
the retry controls. The other six decisions are unchanged. Review records
modified: zero. Full-text recoveries by this change: zero verified.

A separate read-only corpus sweep, `node .scratch-bro-10005/effect.cjs`, used
`Module._compile` on the actual HEAD implementation and compared it with the
working-tree helper. It also supplied the collector's existing soft-404,
consent-prefix and paywall-completeness checks. Across 101,318 records (86,995
with text), 108 decisions changed: the three Stage records and 105 cousins at
other outlets. Of these, 83 had garbage text, 13 had garbage plus soft-404 text,
and 12 had consent prefixes. Fifty-three still had `fetchDiscoveryAbandoned`;
wrong-content filters can exclude others. These are not 108 new network requests.
Examples: `1984-2017/theatermania--adam-feldman.json`,
`700-sundays-2004/ap--mark-kennedy.json`, and
`a-little-night-music-2009/ap--ben-brantley.json`.
The temporary sweep script was removed at cleanup; the nine-record probe above
remains reproducible from this report.

## Verification and scope

- Acceptance: `node --test tests/unit/stage-pagesonstages-extractor.test.mjs tests/unit/stage-leftover-wall.test.mjs`: 12 passed, zero failed.
- Explicit red/green check: temporarily restored the main helper, ran
  `node --test tests/unit/stage-leftover-wall.test.mjs`, then restored the fix
  and repeated it. Main: three passed, five failed, exit 1. Fix: eight passed,
  zero failed, exit 0.
- Related tests: `node --test --test-timeout 300000 tests/unit/stage-leftover-wall.test.mjs tests/unit/stage-pagesonstages-extractor.test.mjs tests/unit/stage-extractor.test.mjs scripts/lib/article-extractor-thestage-plain.test.mjs scripts/lib/browser-outlet-adapters.test.mjs scripts/lib/url-corrected-refetch.test.mjs tests/unit/url-corrected-refetch-drain.test.mjs`: 66 passed, zero failed.
- `node scripts/live-data-lane.js --verify-changed --refuse-undeclared --files=tests/unit/stage-leftover-wall.test.mjs`: zero undeclared live tests, zero stale markers.
- `node scripts/audit-test-yml-manifest-paths.js`: no gaps or orphans.
- `node scripts/audit-orphan-tests.js`: all 3,532 unit test files registered.
- `GAUNTLET_GATES=lint-workflows bash scripts/lib/land-gauntlet.sh "$PWD/.scratch-bro-10005/gauntlet"`: completed in 338 seconds; the gate recorded exit 1 for exactly two missing tools, `actionlint` and `gitleaks`. The wrapper itself exited zero. Other workflow gates passed; no workflow file was changed.
- Independent review found no blocking issue and ran
  `node --test tests/unit/stage-leftover-wall.test.mjs scripts/lib/url-corrected-refetch.test.mjs tests/unit/url-corrected-refetch-drain.test.mjs`: 25 passed, zero failed.
- `git diff --check`: passed. No TypeScript, UI, scoring formula or content-quality pattern array was changed.
- Initially the second path was absent from main. This worker's Node command
  still exited zero with only four smoke tests, so that exit was not evidence
  that the missing regression existed or that collection was fixed.
- Cousins: `grep -rn -E 'scoredSkip.*!isTruncated|shouldSkipScoredReview|mayShortCircuitCollected' src/ scripts/ data/ tests/ .github/ --exclude-dir=review-texts` found one production caller and one faulty scored branch. The same shared fix covers consent/error-page cousins without changing detection patterns.
- Main check: `git --no-lazy-fetch diff origin/main -- scripts/lib/url-corrected-refetch.js` was empty before editing. The new guard fails against that implementation. `git log -S` could not finish because historical objects are absent from the partial clone and its Git object directory is read-only.
- Wiring: the existing collector calls `mayShortCircuitCollected` at its collected-text decision. No new production function, script or flag requires registration. Unit tests are automatically collected.
- Cost: the helper and tests make zero paid fetches, LLM calls or API calls. They can expose previously skipped garbage to existing collection, including its scheduled runs. The three Stage decisions above are candidates, not three guaranteed paid requests; two still have abandoned ledgers. Actual paid-call delta was not measured because no authenticated collection ran.

REMAINING: Authenticated recovery or evidence-backed terminal verdict for the seven unresolved URLs above. Keep BRO-10005 open until these data outcomes are verified.
