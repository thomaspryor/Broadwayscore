/**
 * ingest-skip-classify.js — is an ingest no-op benign, or a data conflict?
 *
 * Born 2026-08-09 from a live coverage hole. ingest-review-from-url.js exits 0
 * for every skip class, so audit-show-review-gap.js could only tell "a file
 * landed" from "no file landed" and lumped ALL non-landing exits into one
 * benign `noop` bucket (added ship-check 2026-08-06 to stop a chronic hourly
 * alarm). That was right for "no-changes" and wrong for `cross-show-url-owned`:
 *
 *   I'm Every Woman's Guardian, Times and Evening Standard reviews were filed
 *   under the-car-man-west-end-2026 by an in-place URL upgrade. Cross-show URL
 *   ownership therefore refused every attempt to file them under the show that
 *   actually owns them. The hourly audit tried, was vetoed, printed "no-op",
 *   and repeated — for days. The gap WAS counted (those URLs stay in
 *   `missing`, so `uncollected` saw them); what was missing is that nothing
 *   said the collection attempt was being structurally blocked, or by whom, so
 *   every run looked like "still waiting on a fetch" instead of "two shows
 *   claim this URL and a human must pick one".
 *
 * Three buckets, because two was one too few (ship-check on the first version,
 * 2026-08-09):
 *
 *   CONFLICT           two records disagree about reality, so exactly one of
 *                      them is wrong and a fix exists. Retrying never resolves
 *                      it. Loud, and counted as a residual gap until fixed.
 *   EXPECTED-REJECTION the write was refused and that refusal is CORRECT and
 *                      PERMANENT — no human action changes it. Visible in the
 *                      per-run log so it is never invisible, but never added to
 *                      `residual`: inflating the residual tally with these is
 *                      exactly the chronic hourly alarm the 2026-08-06
 *                      ship-check removed, and re-creating it would retrain the
 *                      owner to ignore the warning that matters.
 *   BENIGN             the desired end state already holds, or the URL
 *                      legitimately isn't a review. Quiet.
 *
 * The reason strings are a CONTRACT with scripts/lib/review-file-writer.js.
 * ingest-skip-classify.test.mjs greps that file for every `reason:` literal it
 * can emit and fails if one is in no list — so adding a skip reason there
 * without classifying it here breaks CI instead of silently defaulting to
 * quiet (which is the exact failure mode this module exists to remove).
 *
 * BLIND SPOT the grep cannot close (BRO-3182 ship-check): it only scans
 * review-file-writer.js's own `reason: '...'` literals, so a value computed
 * from ANOTHER module's return ­— `reason: (writeResult && writeResult.skipped)
 * || 'write-guard-refused'`, where writeResult.skipped originates in
 * review-write-guard.js as e.g. 'date_implausible'/'cross_market_
 * contamination' — is invisible to it; the string 'write-guard-refused'
 * never sits directly after `reason:` in the source text either. These are
 * classified by hand below (all in CONFLICT_REASONS) precisely because CI
 * cannot verify the list stays complete for them — a new safeWriteReview
 * quarantine reason added later needs a matching hand-add here, with no test
 * to catch a missed one.
 *
 * That grep is itself load-bearing, and its FIRST version was too narrow to see
 * two real literals: `onMerge-aborted` (capital M) and `empty-unknown: no URL,
 * no text, unknown critic` (colon + spaces inside the quoted literal). A
 * contract test that cannot see part of its contract is worse than none — it
 * reports coverage it does not have. Both the producer grep and the classifier
 * are therefore case-insensitive and colon-tolerant, and reasons are compared
 * lower-cased on both sides.
 *
 * Pure per CLAUDE.md §15 — audit-show-review-gap.js wires it, the test
 * require()s it.
 */

'use strict';

// CONFLICT = two records disagree about reality; exactly one is wrong.
// Retrying never fixes these, and staying quiet caps coverage silently.
const CONFLICT_REASONS = [
  // Another show's directory already owns this URL (emitted as
  // `cross-show-url-owned:<owningShowId>`). Either that show is contaminated
  // or this citation is wrong — always a real data bug.
  'cross-show-url-owned',
  // The resolved outlet's registered domain doesn't match the URL's host
  // (emitted as `domain-mismatch: <prose>`). A misrouted outlet id, or a
  // registry entry missing a domain the outlet actually publishes on — e.g. an
  // outlet that moved to Substack. Drops a real review on the floor.
  'domain-mismatch',
  // BRO-8393: a Time Out city edition with no registered outlet
  // (timeout.com/chicago) under a Time Out New York/London id. Real review,
  // unusable attribution — needs a registry outlet for that city.
  'timeout-edition-mismatch',
  // No outlet could be resolved at all — the review is discarded. With
  // ingest-review-from-url.js's provisional fallback this should be rare, and
  // when it happens it means a URL we cannot attribute.
  'no-outlet',
  // Outlet id failed the slug sanity check (garbage provisional slug). Real
  // review, unusable attribution — needs a registry entry.
  'suspicious-outlet-id',
  // The URL is on a known aggregator domain while the resolved outlet is a
  // real outlet — the aggregator_url_mismatch contamination class (guard added
  // to createOrMergeReviewFile 2026-08-09). Same shape as 'cross-market':
  // refusing the write is correct, but a CITED review was dropped, and the
  // citation usually means the outlet's own URL was never resolved — the
  // roundup link stood in for it. Visible, not quiet.
  'aggregator-url-mismatch',
  // Same class, refinement side: the URL's domain resolved to an AGGREGATOR
  // outlet, so the writer refused to rewrite the real outlet onto it AND
  // refused the write. Also a CONFLICT, not an expected rejection — a cited
  // review was dropped and the roundup link stood in for the outlet's own URL.
  'aggregator-url-refinement-refused',
  // BRO-3182: the canonical outlet--critic filename is already claimed by a
  // flagged/rejected record (wrongProduction/duplicateOf/rejectionReason)
  // with no confirmed critic match to the incoming write — refused rather
  // than guessing which is right. A human must inspect the flagged file: if
  // its rejection was wrong, clear the flag; if the incoming write is
  // actually a different critic's piece, this filename collision itself is
  // the bug to fix (two reviews cannot share one outlet--critic slot).
  // Retrying never resolves it on its own.
  'flagged-filename-collision',
  // The target show directory is tracked but outside this SPARSE review-texts
  // checkout (sparse-checkout-guard.js, 2026-09-25): creating it would replace
  // origin's files wholesale. Not a data problem, an environment one: re-run
  // from a full checkout (or add the show to the sparse set). Conflict so it
  // stays visible rather than silently looking like an expected rejection.
  'show-dir-outside-sparse-checkout',
  // Same environment problem caught one level lower, in safeWriteReview():
  // the target FILE is tracked but outside the sparse set.
  'hidden-by-sparse-checkout',
  // safeWriteReview() refused to overwrite a file whose on-disk copy has git
  // conflict markers (it can't merge it, so one side would be lost). A human
  // resolves the markers; then the ingest works.
  'on-disk-conflict-markers',
  // BRO-3182: safeWriteReview() quarantined the write to `_pending/` instead
  // of landing it — the publish date looked implausible for this show's
  // run window. A human must look at the quarantined file: either correct
  // the date and re-ingest, or the URL is a different production entirely.
  'date_implausible',
  // BRO-3182: safeWriteReview() quarantined the write to `_pending/` as
  // suspected cross-market contamination (a West End review landing on a
  // Broadway show, or vice versa) — same "inspect the quarantine" shape as
  // date_implausible.
  'cross_market_contamination',
  // BRO-2559: safeWriteReview() quarantined the write to `_pending/` because
  // a sibling in the same show directory recorded (via _urlChangedClear) that
  // this EXACT url was previously excluded (wrongProduction/wrongShow/
  // wrongAttribution/wrongFullText) before that sibling's own url moved away
  // from it — the recreate-drops-a-flag shape a scraper hits when it
  // rediscovers a stale/legacy url a byline-correction had already moved past.
  // Same "inspect the quarantine" shape as date_implausible.
  'recreated_previously_excluded_url',
  // BRO-3182: generic fallback when safeWriteReview() returned `wrote:
  // false` without a specific `skipped` reason attached. Should be rare in
  // practice (safeWriteReview's own refusal paths all set `skipped`); kept
  // as a CONFLICT rather than BENIGN because a write the caller explicitly
  // requested did not happen, and the specific reason is unknown without
  // reading the write-guard's own log line for this run.
  'write-guard-refused',
];

// EXPECTED REJECTION = the write was correctly refused and no human action
// changes that. Printed once per occurrence so it is never invisible, but
// deliberately NOT residual — see the three-bucket note in the header.
const EXPECTED_REJECTION_REASONS = [
  // BRO-4317: the id is not in shows.json, so a new folder for it would never reach
  // the site. Correct to refuse until the show row exists; then the write succeeds.
  'unknown-show-id',
  // BRO-10209: the excerpt is a quote of another production's review. The listing
  // says the same thing every run, so refusing it is permanent.
  'excerpt-other-run',
  // Cross-market guard refused the write. On a genuine cross-market leak this
  // is the right answer forever; counting it as an unresolved conflict re-arms
  // the chronic hourly alarm on every show that legitimately has one.
  'cross-market',
  // The URL is a section/index page, not an article (BRO-4596,
  // review-file-writer.js listing-page guard). Refusing it is permanent.
  'listing-page-url',
  // BRO-4458: Google /goto redirect or cache/AMP wrapper, no fetchable article.
  'unresolvable-redirect-url',
  // BRO-3410: URL is in the show's _blocklist.json; an operator deleted it on purpose.
  'blocklisted-url',
  // A caller's onMerge hook aborted the merge (review-file-writer.js:752).
  // The caller decided not to write; that is its prerogative, not a data
  // disagreement. Lower-cased here because classifyIngestSkip lower-cases the
  // captured reason and the literal is `onMerge-aborted`.
  'onmerge-aborted',
  // Nothing to write at all: no URL, no text, unknown critic
  // (review-file-writer.js:532). No review was dropped because there was no
  // review — but it stays visible, since a caller producing these in bulk
  // means an upstream extractor is returning empty.
  'empty-unknown',
  // Tour/regional contamination guard refused the write
  // (review-file-writer.js:396, hoisted from gather-reviews by task #1150).
  // A tour-stop or regional-mounting review filed under this show is not a
  // review of this production — the refusal is correct and permanent, same
  // footing as cross-market.
  'tour-review',
  // BRO-4101: the URL structurally matches a NAMED_NON_REVIEW_URL_PATTERNS
  // entry (non-review-url-patterns.js) — a ticketing/venue-production/
  // event-listing page on a host that may ALSO publish real reviews under a
  // different path (e.g. londontheatre.co.uk/show/NNNN is a ticket page;
  // /reviews/ on the same host is not). This specific URL shape never was a
  // review to begin with, so the refusal is correct and permanent — same
  // footing as tour-review/cross-market. Stays visible per-occurrence: a
  // caller producing these in bulk means an upstream SERP-discovery query is
  // surfacing junk it should be filtering before ever reaching ingest.
  'named-non-review-url',
  // A NEW review-form submission on a curated non-review page or ticket
  // reseller (review-file-writer.js, 2026-09-25). Correct and permanent, same
  // footing as named-non-review-url.
  'submitted-non-review-url',
  // A site's root utility page (/submit/, /contact-us, /subscribe ...), any
  // source, NEW files only (review-file-writer.js, BRO-3106). Never a review.
  'site-utility-url',
  // A sport / obituary / film-news newspaper section, any source, NEW files
  // only (review-file-writer.js, BRO-6082). Never a theatre review.
  'off-topic-section-url',
  // BRO-2717: unregistered outlet on a listing/ticketing/venue/PR URL. Correct and permanent.
  'unregistered-outlet-non-review-url',
  // The byline is a CREATIVE TEAM member of this same show
  // (review-file-writer.js Guard F2, BRO-2915) — a mis-parsed roundup row, not
  // a review. validate-data.js ERRORS on the same shape, so writing it would
  // red the trunk; refusing it is correct and permanent. EXPECTED rather than
  // CONFLICT: the two records do not disagree about reality, the row is simply
  // not a review. It stays visible per-occurrence because the other way to
  // reach it — a wrongly scraped creativeTeam credit — is a real data bug the
  // operator should see.
  'credited-person-as-critic',
  // BRO-8883: a page on a fan-archive mirror (jasonraize.net) is a reprint of another paper's
  // review, never a record of the mirror outlet (lib/archive-mirror-guard.js). Permanent.
  'archive-mirror-reprint',
  // BRO-5134: a Time Out listing blurb (or another critic's capsule) served at
  // the review URL shape; the page, not the URL, tells (lib/timeout-capsule.js).
  'timeout-listing-capsule',
  // A multi-outlet roundup page (Playbill "what do the critics think of", WOS/
  // Stage/LBO/WET round-ups, BWW Review-Roundup) under the roundup host's OWN
  // outletId (review-file-writer.js Guard E0, isRoundupPageAsReview). The page
  // quotes other critics; it is never a review by that outlet. Permanent.
  'roundup-page-as-review',
  // BRO-5627: ingest-review-from-url.js --require-publish-date found no publish
  // date on the page. The gap audit sets it only when the show has an
  // earlier-dated citation, so an undated page may be the prior run's review.
  // Correct until the page carries a date (NOT durable: a later run can ingest it).
  'publish-date-unresolved',
  // BRO-6588: a news/feature page dated before opening on an outlet whose
  // reviews say "review" in the url (review-file-writer.js). NOT durable: the
  // verdict depends on openingDate, which can move.
  'pre-opening-non-review',
  // BRO-7874: a short announcement (closing date, cancellation, a star's return, a closing-night bow)
  // refused before any write by scripts/lib/news-post-guard.js. NOT durable: a fuller later fetch of
  // the same url may carry review prose.
  'news-post',
];

// Desired end state already holds, or the URL legitimately isn't a review.
// BRO-2926: the EXPECTED rejections that are a property of the url or byline
// itself, so retrying can never change them. A poller may remember these and
// stop fetching (scripts/lib/ingest-rejection-cache.js). Left out on purpose:
// unknown-show-id (the show row can be added), onmerge-aborted (a per-run
// caller decision), empty-unknown (an extractor that came back empty once),
// blocklisted-url (an operator can lift the block).
const DURABLE_REJECTION_REASONS = [
  'cross-market',
  'listing-page-url',
  'unresolvable-redirect-url',
  'tour-review',
  'named-non-review-url',
  'submitted-non-review-url',
  'site-utility-url',
  'off-topic-section-url',
  'unregistered-outlet-non-review-url',
  'credited-person-as-critic',
  'roundup-page-as-review',
  'archive-mirror-reprint',
];

/** True when a writer skip reason is a permanent refusal (see DURABLE_REJECTION_REASONS). */
function isDurableRejection(rawReason) {
  const c = classifyReason(rawReason);
  return c.kind === 'expected' && DURABLE_REJECTION_REASONS.includes(c.reason);
}

const BENIGN_REASONS = [
  'no-changes',                     // identical content already on disk
  'junk-outlet',                    // ticket sellers / listing pages
  'unregistered-outlet-empty-stub', // no text to lose; nothing was dropped
  'unknown-no-url-outlet-already-covered', // BRO-7569 guard F3: an Unknown no-url placeholder beside a usable named review adds nothing
  'merged-duplicate-url',           // URL already merged into a sibling (BRO-4414); refusing is the desired end state
];

// Shared verdict lookup — both public entry points below reduce to this.
function classify(reasonLower, detail) {
  if (CONFLICT_REASONS.includes(reasonLower)) return { kind: 'conflict', reason: reasonLower, detail };
  if (EXPECTED_REJECTION_REASONS.includes(reasonLower)) return { kind: 'expected', reason: reasonLower, detail };
  if (BENIGN_REASONS.includes(reasonLower)) return { kind: 'benign', reason: reasonLower, detail };
  // Deliberately NOT benign: an unrecognised reason is a contract drift, and
  // defaulting it to quiet is how the original silent veto survived. The audit
  // counts these separately and prints them.
  return { kind: 'unclassified', reason: reasonLower, detail };
}

/**
 * Classify one ingest attempt from the child process's stdout.
 *
 * ingest-review-from-url.js prints `⚠️  Skipped: <reason>` on the skip path.
 * Emitted shapes that carry something after the reason:
 *   `cross-show-url-owned:<showId>`                     — no space, machine-readable
 *   `domain-mismatch: <human prose>`                    — space, prose (detail stays null)
 *   `empty-unknown: no URL, no text, unknown critic`    — same prose shape
 * so the detail group deliberately requires NO space after the colon; prose
 * variants classify correctly with detail === null. `onMerge-aborted` carries a
 * capital letter, so the reason charset is case-insensitive and the captured
 * reason is lower-cased before lookup (every list below is lower-case).
 *
 * @param {string} stdout  combined child stdout (may be '' when unavailable)
 * @returns {{kind: 'conflict'|'expected'|'benign'|'unclassified', reason: string|null, detail: string|null}}
 */
function classifyIngestSkip(stdout) {
  const text = String(stdout || '');
  const m = text.match(/Skipped:\s*([a-z0-9-]+)(?::(\S+))?/i);
  if (!m) return { kind: 'unclassified', reason: null, detail: null };
  return classify(m[1].toLowerCase(), m[2] || null);
}

/**
 * Classify a raw `reason` field the way createOrMergeReviewFile returns it
 * directly (scripts/lib/review-file-writer.js's `{ action: 'skipped', reason }`)
 * — for callers that hold the structured result in hand and never round-trip
 * through a child process's stdout. Same shapes, same three-bucket contract,
 * same lower-casing as classifyIngestSkip; only the input differs.
 *
 * Born from BRO-205: 6 scrape-*.js callers checked `result.action === 'skipped'`
 * (or special-cased only `domain-mismatch`) and filed every OTHER conflict
 * reason — cross-show-url-owned, no-outlet, suspicious-outlet-id,
 * aggregator-url-mismatch, aggregator-url-refinement-refused — under a generic
 * "already have it" counter. That is the same silent veto the gap audit fixed
 * in audit-show-review-gap.js, just reached through a different call shape.
 *
 * @param {string|null|undefined} rawReason  e.g. 'cross-show-url-owned:show-id', 'domain-mismatch: prose', 'junk-outlet'
 * @returns {{kind: 'conflict'|'expected'|'benign'|'unclassified', reason: string|null, detail: string|null}}
 */
function classifyReason(rawReason) {
  const text = String(rawReason || '');
  const m = text.match(/^([a-z0-9-]+)(?::(\S+))?/i);
  if (!m) return { kind: 'unclassified', reason: null, detail: null };
  return classify(m[1].toLowerCase(), m[2] || null);
}

/**
 * Human-readable, action-bearing line for a skip — used in the audit's
 * ::error::/::warning:: and any alert body. Never phrase a skip as "no-op": the
 * operator must be able to tell from the message alone whether there is
 * something to do, and if so what.
 *
 * Covers conflicts AND expected rejections. An expected-rejection message says
 * plainly that no action is needed, so a reader can stop there instead of
 * re-deriving that conclusion every run.
 */
function describeSkip(showId, url, { reason, detail }) {
  if (reason === 'cross-show-url-owned') {
    return `${showId}: ${url} is already owned by ${detail || 'another show'} — one of the two is contaminated. `
      + `Inspect data/review-texts/${detail || '<owner>'}/ for this URL; if that copy is the misfiled one, flag it `
      + `wrongShow with a manual wrongShowReason (that releases ownership), then re-ingest here.`;
  }
  if (reason === 'excerpt-other-run') {
    return `${showId}: the excerpt matches a dated review of another production${detail ? ` (data/review-texts/${detail})` : ''}. Expected rejection, no action needed; if this production's review really says the same, ingest it with its full text.`;
  }
  if (reason === 'domain-mismatch') {
    return `${showId}: ${url} was rejected because the resolved outlet's registered domain doesn't match the URL host `
      + `— add the host to that outlet's domainAliases in data/outlet-registry.json, or pass the correct --outlet.`;
  }
  if (reason === 'no-outlet' || reason === 'suspicious-outlet-id') {
    return `${showId}: ${url} could not be attributed to a usable outlet (${reason}) — add a registry entry for its host.`;
  }
  if (reason === 'timeout-edition-mismatch') {
    return `${showId}: ${url} is a Time Out city edition with no registered outlet, so it was not filed as Time Out New York/London `
      + `— register that city's outlet in data/outlet-registry.json and TIMEOUT_CITY_OUTLETS (scripts/lib/review-normalization.js).`;
  }
  if (reason === 'unknown-show-id') {
    return `${showId}: ${url} was refused because ${showId} is not a shows.json id, so the review would sit in a folder the site never reads. Add the show row (scripts/validate-show-venue.js first) or write it under the right existing id.`;
  }
  if (reason === 'cross-market') {
    return `${showId}: ${url} was refused by the cross-market guard — expected rejection, no action needed unless this outlet really does cover this market (then fix its region in data/outlet-registry.json).`;
  }
  if (reason === 'blocklisted-url') {
    return `${showId}: ${url} is in this show's _blocklist.json, so the write was refused. Expected rejection: an operator deleted it on purpose; remove the entry (scripts/block-review.js) only if the review really belongs to this production.`;
  }
  if (reason === 'listing-page-url') {
    return `${showId}: ${url} is a section or index page, not an article, so it was refused. Expected rejection: find the outlet's own article URL for this review and ingest that instead.`;
  }
  if (reason === 'unresolvable-redirect-url') {
    return `${showId}: ${url} is a Google redirect/cache wrapper, not the article, so it was refused. Expected rejection: find the outlet's real article URL and ingest that instead.`;
  }
  if (reason === 'onmerge-aborted') {
    return `${showId}: ${url} — the calling script's onMerge hook aborted the write. Expected rejection: the caller decided not to merge, no action needed here.`;
  }
  if (reason === 'empty-unknown') {
    return `${showId}: ${url} carried no URL, no text and no critic, so there was nothing to write. Expected rejection; if a caller produces these in bulk its extractor is returning empty.`;
  }
  if (reason === 'tour-review') {
    return `${showId}: ${url} looks like a tour-stop or regional-mounting review (BWW city subdirectory / local-paper tour coverage), not a review of this production — refused by the tour-contamination guard. Expected rejection; if this outlet genuinely reviewed THIS production, ingest with the correct production URL or fix isLikelyTourReview in review-guards.js.`;
  }
  if (reason === 'named-non-review-url') {
    return `${showId}: ${url} was refused because its URL structurally matches a known non-review page shape${detail ? ` (${detail})` : ''} (ticketing/venue-production/event-listing) — refused by the named-non-review-url guard. Expected rejection; if this host genuinely publishes reviews at a different path, that path is unaffected — only this exact URL shape is blocked. If this pattern is now wrong (the host changed what it publishes there), fix the entry in scripts/lib/non-review-url-patterns.js.`;
  }
  if (reason === 'publish-date-unresolved') {
    return `${showId}: ${url} has no readable publish date and this show has an earlier-dated citation (a prior production), so the undated page was refused rather than filed where it could be scored as this run's review. Expected rejection; if it IS this production's review, ingest it with --publish-date=YYYY-MM-DD.`;
  }
  if (reason === 'pre-opening-non-review') {
    return `${showId}: ${url} is dated before this show's opening on a review outlet and its URL has no review/critic word, so it was read as a pre-opening news, feature or interview page (BRO-6588, non-review-url-patterns.js preOpeningNonReviewReason). Expected rejection; if it IS an early-published review, ingest it with --allow-non-review-url.`;
  }
  if (reason === 'news-post') {
    return `${showId}: ${url} is a short announcement (closing date, cancellation, a cast return, a closing-night bow), not a review, so it was refused before any write (lib/news-post-guard.js, BRO-7874). Expected rejection; if it IS a review, the guard's phrase list in news-post-guard.js is wrong for this page.`;
  }
  if (reason === 'timeout-listing-capsule') {
    return `${showId}: ${url} is a Time Out listing capsule, not a review (lib/timeout-capsule.js). Expected rejection; no action needed unless Time Out later publishes a full review at this URL, which a later audit will then ingest.`;
  }
  if (reason === 'roundup-page-as-review') {
    return `${showId}: ${url} is a multi-outlet roundup page filed under the roundup host's own outlet (review-file-writer.js Guard E0), so it was refused. Expected rejection; ingest the quoted critics' own review URLs instead.`;
  }
  if (reason === 'archive-mirror-reprint') {
    return `${showId}: ${url} is on a fan-archive mirror that only reprints other papers' reviews, so it was not filed under the mirror outlet (lib/archive-mirror-guard.js). Expected rejection; ingest the original outlet's own review URL instead.`;
  }
  if (reason === 'credited-person-as-critic') {
    return `${showId}: ${url} was refused because its byline is a creative team member of this same show${detail ? ` (${detail})` : ''} — the mis-parsed-roundup-row shape validate-data.js errors on. Expected rejection; if this person genuinely reviewed the show, ingest it with scripts/ingest-manual-review.js (operator entries are exempt). If the name is wrong on the SHOW side instead, fix that credit in shows.json.`;
  }
  if (reason === 'aggregator-url-mismatch') {
    return `${showId}: ${url} is an aggregator roundup page, so it was refused rather than filed as an outlet's own review `
      + `— find that outlet's own article URL (the roundup links to it) and ingest that instead. `
      + `Filing the roundup URL under a real outlet is the aggregator_url_mismatch defect validate-review-texts.js fails the trunk on.`;
  }
  if (reason === 'aggregator-url-refinement-refused') {
    return `${showId}: ${url} sits on an aggregator's roundup domain, so it is not that outlet's own review — the write was refused rather than silently refiled as the aggregator's review. `
      + `Find the outlet's own article URL (the roundup links to it) and ingest that. `
      + `A legitimate aggregator star-stub (aggregatorStars/originalScore present) is NOT refused — it lands under its true outlet instead (task #1325); this refusal only fires when there is no score to preserve.`;
  }
  if (reason === 'hidden-by-sparse-checkout') {
    return `${showId}: ${url} targets a review file that is tracked but outside this sparse review-texts checkout — refused so it can't replace origin's copy. Re-run from a full checkout; nothing is wrong with the data.`;
  }
  if (reason === 'on-disk-conflict-markers') {
    return `${showId}: ${url} could not be written — the existing review file in data/review-texts/${showId}/ contains git conflict markers. Resolve the markers by hand (keep both sides' real fields), then re-run.`;
  }
  if (reason === 'show-dir-outside-sparse-checkout') {
    return `${showId}: ${url} was routed to a show whose folder is outside this sparse review-texts checkout — refused so it can't replace that show's files on origin. Re-run from a full checkout (or add the show to the sparse set); nothing is wrong with the data.`;
  }
  if (reason === 'submitted-non-review-url') {
    return `${showId}: ${url} was submitted through the review form but is a ticket, venue, listing or press-release page${detail ? ` (${detail})` : ''} — expected rejection, no action needed. If it really is a review, re-run scripts/ingest-review-from-url.js with --allow-non-review-url.`;
  }
  if (reason === 'site-utility-url') {
    return `${showId}: ${url} is a site utility page (submit/contact/subscribe/login...), not a review${detail ? ` (${detail})` : ''} — expected rejection (BRO-3106), no action needed. If it really is a review, re-run scripts/ingest-review-from-url.js with --allow-non-review-url.`;
  }
  if (reason === 'off-topic-section-url') {
    return `${showId}: ${url} sits in a sport, obituary or film-news section, not a theatre review${detail ? ` (${detail})` : ''} — expected rejection (BRO-6082), no action needed. If it really is a review, re-run scripts/ingest-review-from-url.js with --allow-non-review-url.`;
  }
  if (reason === 'unregistered-outlet-non-review-url') {
    return `${showId}: ${url} was refused because its outlet is not in outlet-registry.json and the URL is a listing, ticketing, venue or PR-firm page${detail ? ` (${detail})` : ''} — expected rejection (BRO-2717), no action needed. If the site really publishes reviews, register the outlet first, or re-run with --allow-non-review-url.`;
  }
  if (reason === 'flagged-filename-collision') {
    return `${showId}: ${url} could not be filed — the canonical outlet--critic filename for this write already belongs to a flagged/rejected file (wrongProduction/duplicateOf/rejectionReason) with no confirmed critic match (BRO-3182). `
      + `Inspect the existing file in data/review-texts/${showId}/: if it was wrongly rejected, clear the flag; if it's genuinely a different piece, the collision retry (BRO-7821) or the aggregator gap audit files it under its critic's name.`;
  }
  if (reason === 'date_implausible') {
    return `${showId}: ${url} was quarantined to _pending/ — its publish date is implausible for this show's run window. Inspect the quarantined file: correct the date and re-ingest, or confirm this URL is actually a different production.`;
  }
  if (reason === 'cross_market_contamination') {
    return `${showId}: ${url} was quarantined to _pending/ as suspected cross-market contamination (West End review on a Broadway show, or vice versa). Inspect the quarantined file and confirm the outlet's market before re-ingesting.`;
  }
  if (reason === 'recreated_previously_excluded_url') {
    return `${showId}: ${url} was quarantined to _pending/ — a sibling file in this show's directory recorded that this exact url was previously excluded (wrongProduction/wrongShow/wrongAttribution) before it moved on to a different url. Inspect the quarantined file and the sibling's _urlChangedClear breadcrumb before deciding whether to re-ingest.`;
  }
  if (reason === 'write-guard-refused') {
    return `${showId}: ${url} was refused by the write-guard with no specific reason attached — check this run's log for the safeWriteReview warning that explains why, then decide whether to re-ingest.`;
  }
  return `${showId}: ${url} skipped as ${reason}${detail ? ` (${detail})` : ''}.`;
}

module.exports = {
  classifyIngestSkip,
  classifyReason,
  isDurableRejection,
  DURABLE_REJECTION_REASONS,
  describeSkip,
  CONFLICT_REASONS,
  EXPECTED_REJECTION_REASONS,
  BENIGN_REASONS,
};
