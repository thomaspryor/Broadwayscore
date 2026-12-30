'use strict';

const { datesFromDiscoveredReviews } = require('./opening-signal');
const { toDateMs } = require('./date-utils');
const { isUncollectableOutlet } = require('./uncollectable-outlets');
const { isStrictlyUkUrl } = require('./market-routing');
const { inheritingPriorRuns } = require('./cross-market-guard');
const { isUsProductionUrlForUkShow } = require('./us-production-url');
const { findMatchingPriorRun } = require('./wrong-production-autoclear');
const { textHash } = require('./junk-page-settlement');
const { evaluateCurrentRunCorroboration } = require('./wrong-production-corroboration');

/** A flagged file published this many days before the run's first performance reviews another run (BRO-9665). */
const OTHER_RUN_MIN_DAYS = 90;
/** BRO-9180: a date-gate flagged file dated this many days before the first preview predates every performance. */
const PRE_PREVIEW_MIN_DAYS = 2;
/** ...and only when previews begin at least this many days before the opening (a recorded preview period). */
const MIN_PREVIEW_PERIOD_DAYS = 3;

/**
 * Date-independent detection of review URLs we discovered and then never fetched.
 *
 * Why this is separate from every other coverage monitor
 * -----------------------------------------------------
 * Every existing coverage check keys off a show's opening window, so all of
 * them share one failure mode: a show whose date field is null drops out of
 * scope silently, and a check that never runs never fails. On 2026-08-12 that
 * cost two Off-Broadway openings their entire review sets — The Winter's Tale
 * (11 discovered URLs, 0 collected) and An American Daughter (9 discovered, 0
 * collected) — with a live NYT review, a Playbill Verdict article and a BWW
 * roundup all pointing at them, and not one alert anywhere. The collection
 * queue sorted them behind 2,800 shows and the gap audit skipped them, both
 * for the same reason: `openingDate` was null.
 *
 * So the STRAND half of this module deliberately reads no date field of the
 * show. Its question is only: "we wrote down a URL for a live show — did we
 * ever fetch it?" A check that depends on no date cannot be silenced by a
 * missing one, and that is the part that must never regress.
 *
 * The totalBlackout ESCALATION is different and does consult dates, because
 * "this show has no critics at all" is only alarming once press night has
 * happened. It reads show.status/openingDate first and falls back to review
 * dates, so a null openingDate alone cannot silence it — but a show wrongly
 * marked `previews` with a late previewsStartDate can. That residual exposure
 * is deliberate and bounded: the strand list still fires underneath it.
 *
 * `incompleteReason: 'not_attempted'` is the collector's own marker for
 * "Has URL but never scraped", so it is exact rather than inferred.
 */

/** Live statuses whose reviews are supposed to be on the site right now. */
const LIVE_STATUSES = new Set(['open', 'previews']);

/**
 * Hours a discovered URL may sit unfetched before it counts as stranded.
 *
 * 12h ≈ 1.5 cycles of the 3×-daily collector (04:30/10:00/18:00 UTC): long
 * enough that ordinary queue latency is not an alert, short enough that a
 * blackout is caught the morning after press night rather than a day later.
 * A 24h default would not have flagged The Winter's Tale on the night the
 * owner found it by eye — its reviews were 14h old.
 */
const DEFAULT_MAX_AGE_HOURS = 12;

/**
 * True when this review file is a URL we discovered and never fetched.
 *
 * Deliberately narrow: files that carry a rejection/exclusion verdict were
 * looked at and judged, which is a decision, not a strand. Only 'not_attempted'
 * means nothing ever tried.
 *
 * BRO-10317: unless the file itself says it was fetched. The junk-page vote sets a
 * fetched page aside (wrongFullText) and scores the listed quote, and the tier pass
 * then reads the empty fullText as 'not_attempted' (Oh, Mary!, Broadway News). A
 * file still marked needsRefetch has a fetch owed and stays reported.
 *
 * @param {object} review parsed review-text JSON
 * @returns {boolean}
 */
function isNeverAttempted(review) {
  if (!review || typeof review !== 'object') return false;
  if (!review.url) return false;
  if ((review.fullText || '').length > 0) return false;
  if (fetchedThenSetAside(review)) return false;
  return review.incompleteReason === 'not_attempted';
}

/** BRO-10317: the junk-page vote's settled end state: page fetched, judged, set aside, no refetch owed. */
function fetchedThenSetAside(review) {
  const aside = review.junkPageSetAside;
  if (!aside || !aside.textHash || review.needsRefetch === true) return false;
  if (review.junkUrl) return false; // the judged link was removed, so the present one was never fetched
  // the text on file must still be the page the vote judged, as setAsidePageConfirmsByline checks (cross-outlet-triage.js)
  return !!review.wrongFullText && textHash(review.wrongFullText) === aside.textHash;
}

/**
 * True when a never-attempted file carries a terminal verdict that means it is
 * NOT supposed to be fetched, so leaving it unfetched is correct, not a strand.
 *
 * BRO-3719: 31 of the 32 "uncollected live review strands" on 2026-10-15 were
 * duplicate pointers. When a second file for the same URL is written (e.g.
 * `thestage--unknown.json` beside `thestage--matt-barton.json`), the writer
 * stamps `duplicateOf` and collect-review-texts.js deliberately skips it
 * (`skippedDuplicateOf`): the canonical sibling owns the fetch. The tombstone
 * keeps `incompleteReason: 'not_attempted'` forever, so isNeverAttempted alone
 * reported it as stranded every hour with no pipeline step able to clear it.
 *
 * A duplicate only counts as resolved when its pointer chain ends at a file
 * that exists in the same show folder and is not itself a duplicate. If that
 * canonical was never fetched either, the canonical is itself reported as a
 * strand, so the URL stays visible exactly once. A dangling pointer (canonical
 * missing) or a pointer cycle is still a strand: nothing owns that URL, and a
 * broken pointer must not buy an exemption.
 *
 * The other verdicts are the explicit non-review rejections ("looked at and
 * judged", per the isNeverAttempted doc). wrongProduction/wrongShow are left
 * out on purpose: those can be fallible pre-fetch guesses, and the strand list
 * is the backstop that must keep showing them.
 *
 * @param {object} review parsed review-text JSON
 * @param {Map<string, object>} siblings filename -> parsed review, same show folder
 * @returns {boolean}
 */
function hasTerminalVerdict(review, siblings) {
  if (!review || typeof review !== 'object') return false;
  // Only the explicit non-review verdict: wrong_show/wrong_production/garbage_text
  // can be fallible pre-fetch guesses and must stay visible.
  if (review.rejectionReason === 'not_a_review') return true;
  if (review.isNonReview === true || review.isNotReview === true) return true;
  return duplicateHasCanonical(review, siblings);
}

function normUrl(u) {
  return String(u || '').trim().toLowerCase().replace(/#.*$/, '').replace(/\/+$/, '');
}

// BRO-9778: the same article reached as http/https, with or without www., or with tracking
// params (utm_*, fbclid, gclid) is one URL. Other query params stay: WordPress ?p=123 names an article.
function looseUrlKey(u) {
  const base = normUrl(u);
  const m = base.match(/^(?:https?:\/\/)?(?:www\.)?([^?]*)(?:\?(.*))?$/);
  if (!m) return base;
  const kept = (m[2] || '').split('&').filter(p => p && !/^(?:utm_[^=]*|fbclid|gclid)(?:=|$)/.test(p));
  return (m[1].replace(/\/+$/, '')) + (kept.length ? `?${kept.sort().join('&')}` : '');
}

/**
 * BRO-7901: a never-attempted stub whose URL is already held by ANOTHER file in
 * the same show folder that WAS attempted (fetched, judged, quarantined) is a
 * leftover pointer, not an uncollected URL. The outlet-listing-poller re-seeds
 * `chicago-reader--unknown.json` after the fetch renamed the first file to
 * `chicago-reader--kelly-kleiman.json`, and the re-seeded stub carries no
 * duplicateOf, so it read as stranded every hour although the URL was fetched.
 * A sibling that is itself never-attempted does not count (the URL stays
 * reported, exactly once per file as before).
 */
// Positive proof the URL was fetched: text, quarantined text, an archive copy or a fetch timestamp.
// "Not never-attempted" is too loose (bot_blocked, awaiting-text-collection never fetched anything).
function wasFetched(r) {
  return (r.fullText || '').length > 200 || (r.wrongFullText || '').length > 0
    || !!r.textFetchedAt || !!r.archivePath;
}

// Only assessShow/findAgedStubs call this, never hasTerminalVerdict: the opening-night
// poller (poller-needs-collection.js) also uses hasTerminalVerdict on already-attempted files.
function urlAlreadyHandledBySibling(review, siblings) {
  const key = normUrl(review.url);
  if (!key || !siblings) return false;
  for (const other of siblings.values()) {
    if (!other || other === review || !other.url) continue;
    if (normUrl(other.url) !== key) continue;
    if (wasFetched(other)) return true;
  }
  return false;
}

function duplicateHasCanonical(review, siblings) {
  const seen = new Set();
  let ptr = review.duplicateOf;
  while (typeof ptr === 'string' && ptr) {
    if (seen.has(ptr) || !siblings || !siblings.has(ptr)) return false;
    seen.add(ptr);
    const next = siblings.get(ptr);
    if (!next || !next.duplicateOf) return true;
    ptr = next.duplicateOf;
  }
  return false;
}

/**
 * True when a discovered file is a verdict about a DIFFERENT production than
 * the one this show record tracks, so it can't be evidence of a blackout.
 *
 * BRO-5077: a touring production (All the Devils Are Here, tour 2024) inherits
 * every Broadway-aggregator URL for the earlier NYC run; all were rejected as
 * wrongProduction (correctly) and the alarm paged for 0 usable of 5 discovered.
 * These cases are safe to discount; the LLM-only verdict on a non-tour is NOT
 * (it is fallible, and a wrongly flagged real review set is exactly the
 * blackout this alarm exists to catch):
 *  - the deterministic date guards (pre-window / URL date before the show's
 *    earliest date), which never judge content, and
 *  - on a tour only, a wrongProduction file published >60d before the tour
 *    opened, or whose verdict says it reviews the earlier NYC run. A bare
 *    wrongProduction flag is NOT enough: real local tour reviews get that
 *    flag too and must still page when they are all that was discovered, and
 *  - on a tour only, a file the tour-integrity pass flagged uk-on-tour (BRO-7825).
 *  - on any show, a file flagged by a date gate (never an LLM) whose own
 *    publishDate is 90+ days before the first performance and outside every
 *    declared prior run (BRO-9665: a 2016 review on a December 2026 return run), and
 *  - off Broadway, the rebuild's London-outlet cross-market flag on a UK-hosted
 *    URL. The UK host is required because a US outlet mis-stamped region
 *    'london' gets the same note (BRO-133). Broadway is excluded: UK critics do
 *    travel to its openings, so that flag can sit on a real review of this run.
 *    The Guardian is excluded too: its US critics review New York under /stage.
 *    So is a show with a declared prior run, whose UK reviews may be inherited.
 *
 *  - on a UK show, a non-UK outlet's URL naming a Broadway/US production (BRO-9180, Dirty
 *    Dancing UK tour), flagged or not: rebuild does not flag slugs ending "-broadway.html".
 *    UK hosts still count: their critics write "...arrives-from-broadway" about the London run.
 *    A human clearance (allowCrossMarket, wrongProductionOverride) wins.
 *
 * @param {object} show
 * @param {object} review
 * @returns {boolean}
 */
function isOtherProductionEvidence(show, review) {
  if (!review) return false;
  if (isUsProductionUrlForUkShow(show, review.url) && !review.allowCrossMarket && !review.wrongProductionOverride) return true;
  if (review.wrongProduction !== true) return false;
  const note = [review.wrongProductionNote, review.incompleteDetail, review.contentTierReason]
    .filter(Boolean).join(' ');
  if (/pre-window date|URL date .* days before show earliest date/i.test(note)) return true;
  if (show && show.category === 'off-broadway' && !(inheritingPriorRuns(show.priorRuns) || []).length
    && /^Cross-market: London outlet/.test(review.wrongProductionNote || '')
    && isStrictlyUkUrl(review.url) && !/theguardian\.com/i.test(review.url)) return true;
  if (publishedLongBeforeRun(show, review)) return true;
  if (!show || (show.market !== 'tour' && show.category !== 'tour')) return false;
  // BRO-7825: the tour-integrity pass flags 'uk-on-tour' on a London/.uk
  // outlet, an overseas host, or UK text naming no stop of this tour, never on
  // an LLM verdict. Match the structured kind; the reason text covers flags
  // written before wrongProductionKind existed.
  if (review.wrongProductionDetectedBy === 'tour-integrity'
    && (review.wrongProductionKind === 'uk-on-tour'
      || /UK or overseas production reviewed/i.test(review.wrongProductionReason || ''))) return true;
  // Tour only. Local tour reviews are also LLM-flagged wrongProduction at times
  // (and-juliet-tour-2024, mrs-doubtfire-tour-2025), so a bare flag proves
  // nothing; require positive evidence the file is about the earlier run.
  const pub = toDateMs(review.publishDate);
  const open = toDateMs(show.openingDate);
  if (!Number.isNaN(pub) && !Number.isNaN(open) && pub < open - 60 * 86400000) return true;
  return /\b(original|earlier|prior|previous|off-)?\s*(Broadway|Off-Broadway|New York|NYC)\b[^.]{0,40}\b(production|run)\b/i.test(note)
    && /original|earlier|prior|previous|ran\b/i.test(note);
}

/** A date gate flagged the file, its publishDate is OTHER_RUN_MIN_DAYS+ before the run began, and no declared prior run covers it. */
function publishedLongBeforeRun(show, review) {
  if (review.wrongProductionReason !== 'anticipatory_pre_opening_post'
    && !/^Pre-opening guard:/.test(review.wrongProductionNote || '')) return false;
  const pub = toDateMs(review.publishDate);
  const starts = [show && show.previewsStartDate, show && show.openingDate].map(toDateMs).filter(Number.isFinite);
  if (!Number.isFinite(pub) || !starts.length) return false;
  // BRO-9180: with a known first preview, a post dated 2+ days before it can't review this run
  // (no performance yet: The Fantasticks' 2026-10-16 interview, first preview 10-22).
  // Without previewsStartDate the gap stays 90 days: openingDate alone can't tell a preview-week review from a pre-run post.
  // Only a real preview period is trusted: previews collapsed onto (or near) the opening are
  // often the same wrong date (Mother Russia OB 2026, both stored 03-03, reviews from 02-23;
  // opening-date-contradiction.js distrusts that shape too).
  const previewsMs = toDateMs(show && show.previewsStartDate);
  const openingMs = toDateMs(show && show.openingDate);
  const realPreviews = Number.isFinite(previewsMs) && Number.isFinite(openingMs)
    && previewsMs <= openingMs - MIN_PREVIEW_PERIOD_DAYS * 86400000;
  const minDays = realPreviews ? PRE_PREVIEW_MIN_DAYS : OTHER_RUN_MIN_DAYS;
  if (pub > Math.min(...starts) - minDays * 86400000) return false;
  // A misread date on a real review leaves other current-run evidence (Care, 2026-07-11).
  if (evaluateCurrentRunCorroboration({ review, show }).strength) return false;
  return !findMatchingPriorRun(new Date(pub), inheritingPriorRuns(show.priorRuns));
}

/**
 * BRO-9180: a URL the collector has not tried yet: no text, never fetched, no
 * verdict. Wider than isNeverAttempted on purpose: a freshly seeded file can
 * carry no incompleteReason at all (Downstate's nytg file, 3h old, 2026-11-12).
 * Any fetch attempt, quarantined text or flag means it was looked at.
 */
function isAwaitingFirstFetch(review) {
  if (!review || !review.url || (review.fullText || '').length > 0) return false;
  if (review.wrongProduction || review.wrongShow || review.wrongFullText) return false;
  if (Array.isArray(review.fetchAttempts) && review.fetchAttempts.length > 0) return false;
  if (review.textFetchedAt || review.archivePath) return false;
  return !review.incompleteReason || review.incompleteReason === 'not_attempted';
}

/**
 * Age in hours of a discovered-but-unfetched file, or null if undatable.
 *
 * @param {object} review
 * @param {number} nowMs
 * @returns {number|null}
 */
function strandAgeHours(review, nowMs) {
  const seen = review && review.firstSeenAt;
  if (!seen) return null;
  const t = Date.parse(seen);
  if (Number.isNaN(t)) return null;
  return (nowMs - t) / 3600000;
}

/**
 * Has this show's press night demonstrably happened?
 *
 * Two independent kinds of evidence, strongest first:
 *  1. The show record itself says `open` and its openingDate has arrived. This
 *     is the authoritative statement and needs no review data at all.
 *  2. A clean discovered review carries a date on/after previews began and that
 *     date has arrived.
 *
 * (2) alone is not enough, and assuming it was is how the first cut of this
 * function went wrong. Measured on the live corpus 2026-08-13: 95 of 99
 * `not_attempted` files carry no parseable date, and ALL shows then sitting in
 * blackout shape yielded zero dates — so keying solely on review dates silenced
 * the alarm corpus-wide, including Matilda (Theatre Row), genuinely open since
 * 2026-08-06 with two discovered URLs and nothing collected.
 *
 * (1) also covers the nastiest shape: when a real review set is wrongly flagged
 * wrongProduction/wrongShow, the flags both CAUSE the blackout and erase the
 * dated evidence, so review data can never license the alarm. The show record
 * is the only witness left.
 *
 * @param {object} show
 * @param {string[]} openedDates dates from datesFromDiscoveredReviews
 * @param {string} today YYYY-MM-DD
 * @returns {boolean}
 */
function hasOpened(show, openedDates, today) {
  if (show.status === 'open' && show.openingDate && show.openingDate <= today) return true;
  // A future or garbage date must not license the alarm — the sibling signal
  // openSignalFromDiscovery applies the same isDateReached guard.
  // BRO-7450: in previews, a write-up dated before the press night is not
  // press-night evidence (The Fantasticks, previews 10-22, opening 11-16, was
  // flagged from an 11-11 preview post). Only dates from one day before the
  // known opening count (outlets that publish a night early). Applies to
  // 'previews' with an ISO openingDate only; an 'open' show keeps the old rule.
  if (show.status === 'previews' && /^\d{4}-\d{2}-\d{2}$/.test(show.openingDate || '') && Number.isFinite(Date.parse(show.openingDate + 'T00:00:00Z'))) {
    const floor = addDays(show.openingDate, -1);
    return (openedDates || []).some(d => d >= floor && d <= today);
  }
  return (openedDates || []).some(d => d <= today);
}

function addDays(ymd, n) {
  return new Date(Date.parse(ymd + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
}

/**
 * Assess one show's review files.
 *
 * @param {{id: string, title?: string, status?: string}} show
 * @param {Array<{file: string, review: object}>} files
 * @param {{nowMs: number, maxAgeHours?: number}} opts
 * @returns {{showId: string, title: string, status: string, stranded: Array, usable: number, discovered: number, totalBlackout: boolean}|null}
 *          null when the show is not live (out of scope).
 */
function assessShow(show, files, { nowMs, maxAgeHours = DEFAULT_MAX_AGE_HOURS, siteCount } = {}) {
  if (!show || !LIVE_STATUSES.has(show.status)) return null;

  const stranded = [];
  let usable = 0;
  // Evidence the show's press night has actually happened: at least one clean
  // discovered review carrying a real date on/after previews began.
  //
  // Skipped entirely without previewsStartDate — datesFromDiscoveredReviews
  // only filters out prior-production dates when it has that boundary, so
  // without it a 2003 revival's review would read as this run's press night.
  // openSignalFromDiscovery refuses to guess in the same situation; the
  // show-record branch of hasOpened() still covers these shows.
  const openedDates = show.previewsStartDate
    ? datesFromDiscoveredReviews((files || []).map(f => f.review), show)
    : [];
  const today = new Date(nowMs).toISOString().slice(0, 10);
  const siblings = new Map((files || []).map(f => [f.file, f.review]));

  // BRO-9180: distinct URLs, not files. A writer re-seeding `outlet--unknown.json` beside
  // `outlet--critic.json` made one Fantasticks interview count as two discovered reviews.
  const discoveredUrls = new Set();
  // BRO-9180: counted URLs the collector has not had its turn at yet (dated, < maxAgeHours, never tried).
  let pendingCollection = 0;
  // Age of the show's oldest counted file; undated counts as old. Caps the grace per show, not per file.
  let oldestCountedAge = 0;
  for (const { file, review } of files || []) {
    if (review && review.url && !isOtherProductionEvidence(show, review)) {
      discoveredUrls.add(looseUrlKey(review.url));
      const age = strandAgeHours(review, nowMs);
      oldestCountedAge = Math.max(oldestCountedAge, age === null || age < 0 ? Infinity : age);
      // Only a file the collector WILL fetch is pending: duplicates, sibling-fetched URLs and
      // print-only outlets are skipped by design and would otherwise buy 12h of silence.
      if (isAwaitingFirstFetch(review) && age !== null && age >= 0 && age < maxAgeHours
        && !review.duplicateOf && !hasTerminalVerdict(review, siblings)
        && !urlAlreadyHandledBySibling(review, siblings) && !isUncollectableOutlet(review)) pendingCollection++;
    }
    if (review && (review.fullText || '').length > 200) usable++;
    if (!isNeverAttempted(review)) continue;
    // BRO-7901: print-only/defunct outlets are skipped by the collector by design; never fetched is the correct end state.
    if (hasTerminalVerdict(review, siblings) || urlAlreadyHandledBySibling(review, siblings) || isUncollectableOutlet(review)) continue;
    const ageHours = strandAgeHours(review, nowMs);
    // An undatable strand still counts — a missing timestamp must not buy a
    // file an exemption, which is the same "null field silences the check"
    // bug this whole module exists to close.
    if (ageHours === null || ageHours >= maxAgeHours) {
      stranded.push({ file, url: review.url, outlet: review.outlet || null, ageHours });
    }
  }

  // BRO-9180: the alarm title says "ZERO critic reviews on site" but `usable`
  // counts files on DISK. Ground truth for "on site" is reviews.json (what the
  // site renders). `siteCount` (optional, from loadSiteReviewCounts) lets the
  // audit (a) refuse to page a blackout while the site already shows critics
  // and (b) surface the opposite gap: text on disk, nothing on site.
  const discovered = discoveredUrls.size;
  const siteKnown = Number.isFinite(siteCount);
  const opened = hasOpened(show, openedDates, today);
  const siteHasCritics = siteKnown && siteCount > 0;

  return {
    showId: show.id,
    title: show.title || show.id,
    status: show.status,
    stranded,
    usable,
    discovered,
    siteCount: siteKnown ? siteCount : null,
    // Advisory (CLAUDE.md section 19): opened show, text collected, yet the site renders no critics.
    diskNotOnSite: siteKnown && siteCount === 0 && usable > 0 && opened,
    // The catastrophic shape: a live show the site shows no critics for at all,
    // while we hold its review URLs on disk. Threshold 2, not 3 — an
    // Off-Broadway show can have its whole press slate be two outlets, and a
    // blackout is a blackout at that size too.
    //
    // hasOpened() is load-bearing in BOTH directions, and the two failure modes
    // pull against each other:
    //   - Without it this fires on every show still in previews, which always
    //     has zero usable reviews. Abigail's Party tripped exactly that on
    //     2026-08-13 (previews 08-12, press night 08-19, six dead links to
    //     earlier revivals of the Mike Leigh play).
    //   - Keying it on review dates ALONE silences the alarm corpus-wide,
    //     because almost no uncollected file carries a parseable date. That
    //     over-correction shipped briefly the same day and hid a real blackout.
    // A monitor that cries wolf on unopened shows gets ignored; a monitor that
    // never fires is worse. Both are the failure that produced this incident.
    pendingCollection,
    //
    // BRO-9180: and not while the collector is still on its first pass. Every one of the
    // 14 first fires Aug-Dec 2026 had zero strands; Theater of the Mind and Dear Evan
    // Hansen (LA) paged 20-30 minutes after their URLs were discovered and cleared
    // within 5 hours once the hourly collector fetched them. The grace only holds
    // while EVERY counted file is younger than maxAgeHours, so fresh stubs trickling
    // in cannot extend it: a real blackout pages at most maxAgeHours after the
    // show's first counted URL (an undated or future-dated file gives no grace).
    totalBlackout: usable === 0 && discovered >= 2 && opened && !siteHasCritics
      && !(pendingCollection > 0 && oldestCountedAge < maxAgeHours),
  };
}

/** Hours a never-fetched stub may age before the any-status check flags it (BRO-6123). */
const AGED_STUB_MAX_AGE_HOURS = 48;

/**
 * Status-independent twin of the strand check: never-fetched files with a URL
 * that have waited at least `maxAgeHours`, for ANY show (closed ones included).
 *
 * assessShow only looks at open/previews shows, so 176 theatre.reviews stubs on
 * closed 2024-2026 West End shows sat unfetched through two collector runs with
 * nothing flagging them (BRO-6123). A file with no firstSeenAt counts as aged,
 * same rule as strands. Files with a terminal verdict or a duplicateOf pointer
 * are excluded exactly as in assessShow.
 *
 * @param {Array<{file: string, review: object}>} files one show's review files
 * @param {{nowMs: number, maxAgeHours?: number}} opts
 * @returns {Array<{file: string, url: string, outlet: string|null, ageHours: number|null}>}
 */
function findAgedStubs(files, { nowMs, maxAgeHours = AGED_STUB_MAX_AGE_HOURS } = {}) {
  const siblings = new Map((files || []).map(f => [f.file, f.review]));
  const out = [];
  for (const { file, review } of files || []) {
    if (!isNeverAttempted(review)) continue;
    if (Array.isArray(review.fetchAttempts) && review.fetchAttempts.length > 0) continue;
    // BRO-7901: print-only/defunct outlets are skipped by the collector by design; never fetched is the correct end state.
    if (hasTerminalVerdict(review, siblings) || urlAlreadyHandledBySibling(review, siblings) || isUncollectableOutlet(review)) continue;
    const ageHours = strandAgeHours(review, nowMs);
    if (ageHours === null || ageHours >= maxAgeHours) {
      out.push({ file, url: review.url, outlet: review.outlet || null, ageHours });
    }
  }
  return out;
}

/**
 * showId -> number of critic reviews the site renders (rows in reviews.json).
 * Returns null when the file is missing/unreadable so callers fall back to the
 * disk-only rule instead of treating "unknown" as zero.
 *
 * @param {string} reviewsJsonPath
 * @returns {Map<string, number>|null}
 */
function loadSiteReviewCounts(reviewsJsonPath) {
  try {
    const raw = JSON.parse(require('fs').readFileSync(reviewsJsonPath, 'utf8'));
    const rows = Array.isArray(raw) ? raw : raw.reviews;
    if (!Array.isArray(rows)) return null;
    // Only rows the site can render count: reviews without a numeric assignedScore are excluded by the engine.
    const m = new Map();
    let valid = 0;
    for (const r of rows) {
      if (!r || typeof r !== 'object' || !r.showId || !Number.isFinite(r.assignedScore)) continue;
      valid++;
      m.set(r.showId, (m.get(r.showId) || 0) + 1);
    }
    if (valid < 1000) return null; // truncated/stub/corrupt snapshot: unknown is never zero
    return m;
  } catch {
    return null;
  }
}

/**
 * Open `uncollected-blackout:<id>` ledger keys whose show is no longer in the
 * current blackout set. Nothing else ever resolves these (BRO-5077: 14 sat
 * open forever, so every card's "condition absent" acceptance check could
 * never pass even after the data was fixed).
 *
 * @param {Object<string, {status?: string}>} conditions ledger.conditions
 * @param {Iterable<string>} blackoutShowIds current blackouts
 * @returns {string[]} conditionKeys to resolve
 */
function staleBlackoutKeys(conditions, blackoutShowIds) {
  const live = new Set(blackoutShowIds || []);
  const prefix = 'uncollected-blackout:';
  return Object.keys(conditions || {}).filter(k =>
    k.startsWith(prefix) && conditions[k] && conditions[k].status === 'open' && !live.has(k.slice(prefix.length)));
}

module.exports = {
  loadSiteReviewCounts,
  looseUrlKey,
  findAgedStubs,
  AGED_STUB_MAX_AGE_HOURS,
  staleBlackoutKeys,
  LIVE_STATUSES,
  DEFAULT_MAX_AGE_HOURS,
  isNeverAttempted,
  hasTerminalVerdict,
  isOtherProductionEvidence,
  strandAgeHours,
  isAwaitingFirstFetch,
  assessShow,
};
