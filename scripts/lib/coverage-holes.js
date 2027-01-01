'use strict';
/**
 * coverage-holes.js (BRO-4849) — the predicates behind the "found reviews that never reach the site" sweep.
 *
 * Affluenza (BRO-4838) showed 15 of 20 reviews: three were found but their text never arrived, one real review was
 * rejected as a preview, and a customer review was in the pile. A sweep of every show open or opened in the last 120
 * days found the same classes at scale. Each class is a pure predicate over one review-text record, so the audit
 * (scripts/audit-coverage-holes.js) and the tests share ONE definition.
 *
 * Built ON explainExclusion / hasValidScore / isScoreable (scripts/lib/review-guards.js), never beside them: the
 * rebuild's own rule chain decides what counts as excluded or scored, so the sweep cannot disagree with it. (An earlier
 * draft re-derived those rules by hand and over-counted C by 34 and A by 20.) Siblings: scripts/exclusion-rule-census.js
 * (every excluded file by rule) and scripts/audit-nonreview-cv-conflict.js (the isNonReview-vs-verification shape).
 *
 *   A noUsableText        the rebuild drops it for having neither text nor a score signal (noTextOrScoreSignal,
 *                         wrongContentNoUsableSignal): found, but it can never show. Bucketed by incompleteReason
 *   B rejectedYetVerified isNonReview / rejected as not_a_review while the content verification says it IS a review
 *                         (high confidence, not manually cleared) and the rebuild still excludes it. `blockedBy` is the
 *                         rule that actually keeps it off (clearing the non-review flag alone does not publish a file
 *                         that is also wrongProduction or duplicateOf); `urlOtherShow` separates "repair the URL" from
 *                         "read the text"
 *   C neverScored         includable and scoreable, with no valid score by the rebuild's own definition
 *   D blockedUrlUnflagged the URL is on a blocked host (aggregator, ticketing, social...) and carries no exclusion flag.
 *                         The rebuild drops these at runtime (blockedReviewUrl), so the HARM is only when one is
 *                         published (the audit joins reviews.json); the rest is hygiene. `kind` separates a
 *                         relayed-rating carrier (leave alone) from junk (exclude)
 *   E uncapturedStar      (BRO-4838) a star printed in the text but never stored as the rating
 *   F scoreOutsideBand    (BRO-4838) the published score sits outside the critic's own rating band
 *   G teaserTwin          (BRO-7131) a short post that only points to the critic's full review elsewhere ("Read my full
 *                         London Theatre review here") counted beside that same critic's full review of the show under
 *                         another outlet: one critic, two scores. Cross-file, so the audit pairs it (teaserTwin below)
 */
const { hasExcerpt } = require('./excerpt-fields');

// An explicit decision stored on the record: D's "no exclusion flag" test.
const EXCLUSION_FLAGS = ['wrongProduction', 'wrongShow', 'isNonReview', 'isNotReview', 'nonReviewFlag', 'duplicateOf', 'isRoundupArticle', 'fabricatedEntry', 'isSyndicatedDuplicate', 'crossOutletDuplicate', 'rejectionReason', 'rejectedAt', 'suspectedMisattribution'];
const NO_TEXT_REASONS = ['url_content_mismatch', 'scraper_garbage', 'scraper_timeout', 'not_attempted', 'no_url', 'bot_blocked', 'route_capped', 'code_error'];
const NO_SIGNAL_RULES = ['noTextOrScoreSignal', 'wrongContentNoUsableSignal'];

const has = (v) => v !== null && v !== undefined && v !== '' && v !== 0;
const guards = () => require('./review-guards');
const isFlagged = (d) => EXCLUSION_FLAGS.some((f) => !!d[f]);

/** A: the rebuild drops it for lack of text and score signal. Returns the incompleteReason bucket or null. */
function noUsableText(d, show, filePath) {
  if (!d || typeof d !== 'object') return null;
  if (!NO_SIGNAL_RULES.includes(guards().explainExclusion(d, show, filePath))) return null;
  return NO_TEXT_REASONS.includes(d.incompleteReason) ? d.incompleteReason : 'other';
}

/** The content verification's own verdict that this file is a genuine review. */
function cvSaysReview(d) {
  const cv = d && d.contentVerification;
  return !!cv && cv.articleType === 'review' && (cv.articleTypeConfidence || cv.confidence) === 'high';
}

/**
 * A recorded manual verdict that an approved data plan stamped for THIS content (BRO-8381). The reason string alone is
 * never trusted, and a legacy stamp with no boundTo is not either: it could still be hiding a refetched real review.
 */
function isBoundManualVerdict(d) {
  // BRO-9070: the automatic settler records its teaser exclusions the same way, as "auto (not a review): ...".
  if (!/^(manual|auto) \(not a review/i.test(String(d.isNonReviewReason || '')) || d.isNonReview !== true) return false;
  const { approvedFixStillBound } = require('./approved-fix-flag');
  return Array.isArray(d.approvedFixes) && d.approvedFixes.some((f) => f && f.field === 'isNonReview' && f.newValue === true && f.boundTo && approvedFixStillBound(f, d));
}

/** The verification itself reports the text reviews another production, with high confidence, and no person overrode it. */
function isConfirmedWrongProduction(d) {
  const cv = d.contentVerification;
  if (d.wrongProduction !== true || !cv || cv.wrongProduction !== true) return false;
  if ((cv.confidence || cv.articleTypeConfidence) !== 'high') return false;
  return !(d.wrongProductionManualClear || d.wrongProductionOverride || d.humanReviewedWrongProduction === false);
}

/** B: rejected as a non-review although the verification says review, and still kept off the site. */
function rejectedYetVerified(d, show, filePath) {
  if (!d || typeof d !== 'object') return null;
  const rejected = d.isNonReview === true || d.rejectionReason === 'not_a_review';
  if (!rejected || d.nonReviewManualClear === true || !cvSaysReview(d)) return null;
  // BRO-8381: two rejections that are right however "review-like" the text reads. (1) A manual verdict ("manual (not a
  // review): ...") that an approved data plan stamped, bound to the current url + body (a refetched body unbinds it,
  // so a real review that replaced it surfaces again; the reason string alone is never trusted). (2) wrongProduction
  // that the verification ITSELF also reports (the text reviews another production, e.g. a London run filed under the
  // Broadway show): the repair is the URL, not a clear. A wrongProduction flag the verification does not back stays B.
  if (isBoundManualVerdict(d) || isConfirmedWrongProduction(d)) return null;
  // A stale isNonReview flag the rebuild already ignores (a newer high-confidence review verdict beats an older
  // classifier verdict) reaches the site, so it is not a hole. rejectionReason has no such demotion yet: those stay.
  if (d.isNonReview === true && !d.rejectionReason && guards().isNonReviewDemotedByFreshCV(d)) return null;
  const blockedBy = guards().explainExclusion(d, show, filePath);
  if (!blockedBy) return null; // the rebuild includes it: it is on the site
  // The verification itself can say the stored URL is another article (wrongArticle): then the rejection is right and
  // the URL is what needs repair. Otherwise a slug naming a different show says the same.
  let urlOtherShow = d.contentVerification.wrongArticle === true;
  if (!urlOtherShow && d.url && show && show.title) {
    try { urlOtherShow = require('./review-normalization').slugLooksLikeDifferentShow(d.url, { showTitle: show.title }) === true; } catch { /* unknown: not flagged */ }
  }
  return { urlOtherShow, how: d.isNonReview === true ? 'isNonReview' : 'rejectionReason', blockedBy };
}

/** C: would be scored, has no valid score by the rebuild's own definition. `queued` = already needsRescore. */
function neverScored(d, show, filePath) {
  if (!d || typeof d !== 'object') return null;
  if (!require('./is-scoreable').isScoreable(d, show, filePath) || guards().hasValidScore(d)) return null;
  return { queued: d.needsRescore === true };
}

/** D: blocked-host URL with no exclusion flag. `kind`: 'relay-star' (carries a relayed rating) or 'junk'. */
function blockedUrlUnflagged(d) {
  if (!d || !d.url || !require('./domain-filters').isBlockedReviewUrl(d.url) || isFlagged(d)) return null;
  return { kind: has(d.aggregatorStars) || has(d.originalScore) || has(d.bwwThumb) || has(d.dtliThumb) ? 'relay-star' : 'junk' };
}

/**
 * E (BRO-4838): a star printed in the review's own text that was never stored as its rating, so the review scored
 * unanchored (Affluenza, Theatre and Tonic "★" scored 42). Same predicate the capture pass uses
 * (capture-published-stars.js in enrich-reviews.yml), so a row here means that pass has not run since, or cannot.
 */
function uncapturedStar(d, show, filePath) {
  if (!d || typeof d !== 'object') return null;
  if (guards().explainExclusion(d, show, filePath)) return null;
  let found = null;
  try { found = require('./published-star-capture').findPublishedStarInText(d, { show, filePath }); } catch { found = null; }
  return found ? { star: found.originalScore } : null;
}

/**
 * F (BRO-4838): the PUBLISHED score sits outside the critic's own rating band (a high-reliability rating; a relay
 * alone does not bind). Judged on the reviews.json row the site shows, not the file, so the audit passes it in.
 */
function scoreOutsideBand(d, publishedScore) {
  if (!d || typeof publishedScore !== 'number') return null;
  const v = require('./published-score-star-band').publishedScoreViolation(d, publishedScore);
  return v && v.kind === 'star-band' ? { score: publishedScore, band: `${v.floor}-${v.ceiling}`, rating: v.detail, queued: d.needsRescore === true } : null;
}

/**
 * BRO-5825: a Talkin' Broadway forum announcement thread (allthatchat_new/d.php) is a teaser plus a "Link" to the real
 * review page, never the review itself. When the show already holds an INCLUDED file from the same outlet at a non-forum
 * URL, the review it announces is on the site and the thread file is a leftover, not a hole. 21 of the 24 such A rows
 * on 2026-12-09 were exactly this; the other 3 (no real page on file yet) stay A rows for the t1-silent-gaps recovery.
 * `includedSiblings`: the show's other files the rebuild includes, as { outletId, url }.
 */
function supersededForumHusk(d, includedSiblings) {
  const { isForumThreadUrl } = require('./talkinbroadway-forum-link');
  if (!d || !isForumThreadUrl(d.url)) return false;
  return (includedSiblings || []).some((e) => e && e.outletId && e.outletId === d.outletId && e.url && !isForumThreadUrl(e.url));
}

/** Which classes a record falls in, for the audit. `publishedScore`: the reviews.json score for this file, if any. */
function classify(d, show, filePath, publishedScore) {
  const out = {};
  const a = noUsableText(d, show, filePath); if (a) out.A = { bucket: a };
  const b = rejectedYetVerified(d, show, filePath); if (b) out.B = b;
  const c = neverScored(d, show, filePath); if (c) out.C = c;
  const e = blockedUrlUnflagged(d); if (e) out.D = e;
  const s = uncapturedStar(d, show, filePath); if (s) out.E = s;
  const f = scoreOutsideBand(d, publishedScore); if (f) out.F = f;
  return out;
}

/** Shows open, or opened within `days` (default 120) and not still announced: the audit's scope. */
function isCurrentShow(show, now = Date.now(), days = 120) {
  if (!show || !show.id) return false;
  const status = String(show.status || '');
  if (status === 'open' || status === 'previews') return true;
  if (status === 'announced' || status === 'upcoming') return false;
  const opened = Date.parse(show.openingDate || '');
  return Number.isFinite(opened) && opened <= now + 30 * 864e5 && now - opened < days * 864e5;
}

// G: a pointer post. Short (a real review this short with a link-out phrase is a teaser) and says where the full review is.
const TEASER_POINTER_MAX_CHARS = 1500;
const POINTER_RE = /read (?:my|the|our) (?:full|complete|entire) [^.]{0,40}review here|(?:full|complete) review (?:is )?(?:here|at|on)\b|read (?:my|the|our) (?:full |complete )?review (?:here|at|on)\b/i;
function isTeaserPointer(d) {
  const t = d && typeof d.fullText === 'string' ? d.fullText : '';
  return t.length > 0 && t.length <= TEASER_POINTER_MAX_CHARS && POINTER_RE.test(t);
}

/** One critic across outlets: "Cheryl Markosky" and a blog's "Cherylmarkosky" both compact to cherylmarkosky. */
function criticKeys(name) {
  const n = String(name || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  if (!n.trim() || /^(unknown|staff|anonymous)\b/.test(n.trim()) || /\bstaff\b/.test(n)) return null;
  const compact = n.split(/[^a-z]+/).filter(Boolean).join('');
  return compact.length >= 6 ? compact : null; // a lone first name or initials is not enough to pair two outlets
}
function sameCritic(a, b) {
  const x = criticKeys(a);
  return !!x && x === criticKeys(b);
}

/**
 * G. @param {object} d the record; @param {Array<{file, outletId, criticName}>} included the show's OTHER files the
 * rebuild includes. Returns {twin} (the counted full review's file) or null. The caller passes only included files and
 * only calls this for a record the rebuild itself includes, so a teaser already excluded never shows.
 */
function teaserTwin(d, included) {
  if (!isTeaserPointer(d)) return null;
  // The twin must be the full review: if both are pointers, flagging both would drop the critic entirely.
  const twin = (included || []).find((o) => o.outletId !== d.outletId && !o.teaser && sameCritic(o.criticName, d.criticName));
  return twin ? { twin: twin.file, twinOutlet: twin.outletId } : null;
}


/** Days a new hole is left to the automated retries before it counts as stalled (same window as T1 gaps, BRO-5825). */
const IN_FLIGHT_DAYS = 7;
/** A C row the scorer has queued gets longer (the scoring queue drains over days), but not forever. */
const QUEUED_IN_FLIGHT_DAYS = 14;
/** A review only just made scoreable (its text arrived, or a vote released it) waits for the next nightly scoring runs. */
const READY_IN_FLIGHT_DAYS = 3;
/** A review whose new text the scorer just refused goes to the settler's model vote, which runs every 6 hours. */
const REFUSED_IN_FLIGHT_DAYS = 1;

/** When an old file last became scoreable: its text was fetched, a repair queued it, or a vote cleared the flag that hid it (ms, or NaN). */
function becameScoreableAt(d, nowMs) {
  const released = ((d && d.approvedFixes) || []).filter((f) => f && ['wrongProduction', 'wrongShow', 'showNotMentioned'].includes(f.field) && f.newValue === false).map((f) => f.at);
  // A repair can hand a file over with no new text: its junk page went and its listed quote is scored (Oh, Mary!, 2026-12-30).
  const handedOver = d && d.needsRescore ? d.rescoreFlaggedAt : null;
  const ts = [d && d.textFetchedAt, handedOver, ...released].map((t) => Date.parse(t || '')).filter((t) => Number.isFinite(t) && t <= nowMs);
  return ts.length ? Math.max(...ts) : NaN;
}

/**
 * BRO-5825: a hole the automation is still working on is not a stall. The daily
 * health row counted every A (no usable text) and C (never scored) row the day
 * it appeared, while the empty-body retry and the scorer were still on it, so
 * the row could never clear and its card sat for two months. In flight:
 *   - A: first seen under IN_FLIGHT_DAYS ago (the text retries run daily);
 *   - C: the file arrived under IN_FLIGHT_DAYS ago, or the scorer has it queued and it
 *     arrived under QUEUED_IN_FLIGHT_DAYS ago.
 * Older rows stay unexplained: those are real stalls. A missing or unparseable
 * firstSeenAt is never in flight (fail visible).
 * @returns {{verdict:string, reason:string}|null}
 */
function inFlight(cls, d, row, now = Date.now()) {
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  if (cls !== 'A' && cls !== 'C') return null;
  // BRO-10359: an old file a vote released an hour before the check read as "never scored" for its first-seen date.
  if (cls === 'C' && row && row.scorer === 'queued' && nowMs - becameScoreableAt(d, nowMs) < READY_IN_FLIGHT_DAYS * 86400000) {
    return { verdict: 'in-flight', reason: `became scoreable in the last ${READY_IN_FLIGHT_DAYS}d; the scorer has it queued` };
  }
  // BRO-5825: The Lives of Others, 2026-12-31: a reader's review from November was fetched again and refused by the scorer
  // 33 minutes before the check, and was listed before the settler had its turn. Once the settler failed on this text, it is a stall.
  if (cls === 'C' && row && row.scorer !== 'queued' && row.hasText === true && nowMs - becameScoreableAt(d, nowMs) < REFUSED_IN_FLIGHT_DAYS * 86400000
    && !require('./coverage-hole-settlement').failureCount(d, 'C')) {
    return { verdict: 'in-flight', reason: 'its text or its release is new and the scorer refused it; the settler votes on it next' };
  }
  const first = Date.parse((d && d.firstSeenAt) || '');
  if (!Number.isFinite(first) || !Number.isFinite(nowMs)) return null;
  const days = (nowMs - first) / 86400000;
  if (days < 0) return null;
  // Queued is the scorer's eligibility, not progress (ship-check): a stopped scorer must surface, so it expires too.
  if (cls === 'C' && row && row.scorer === 'queued' && days < QUEUED_IN_FLIGHT_DAYS) return { verdict: 'in-flight', reason: `the scorer has it queued (stalled after ${QUEUED_IN_FLIGHT_DAYS}d)` };
  if (days >= IN_FLIGHT_DAYS) return null;
  return { verdict: 'in-flight', reason: `found ${Math.floor(days)}d ago; automated ${cls === 'A' ? 'text retries' : 'scoring'} still running (stalled after ${IN_FLIGHT_DAYS}d)` };
}

/**
 * A C row with no text at all, whose stored excerpt the scorer refuses for good (an aggregator's plot blurb is not an
 * opinion). Nothing scores it and the settler needs a text, so it stayed listed. Explained only when its own record proves why:
 *   - outlet-counted      the show already publishes this same article under this outlet. The Outsiders, 2026-12-31: one
 *                         Hollywood Reporter review saved under two critics, the second address without its article number;
 *   - text-unrecoverable  every way to fetch it is spent and closed, still valid for this url (gap-terminal.js; never a running show).
 */
function terminalC(d, row, { published = [] } = {}) {
  if (!d || !row || row.hasText !== false || row.scorer !== 'terminal_text_gate_block') return null;
  // One address may lack the article number the other ends in. Two different numbers (or BroadwayWorld's -20260503 dates)
  // are two articles, so the number is dropped only when the other address has none.
  const clean = (u) => String(u || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const ID = /-\d{9,}$/;
  const same = (a, b) => sameArticle(a, b) || (ID.test(a) !== ID.test(b) && sameArticle(a.replace(ID, ''), b.replace(ID, '')));
  if (d.outletId && d.url && (published || []).some((r) => r && r.outletId === d.outletId && r.url && same(clean(d.url), clean(r.url)))) {
    return { verdict: 'outlet-counted', reason: 'no text to score, and the show already publishes this article from this outlet' };
  }
  if (!d.textUnrecoverable || !require('./gap-terminal').validateTerminal(d).valid) return null;
  return { verdict: 'text-unrecoverable', reason: `no text to score, and every way to fetch it is spent (${d.textUnrecoverable.reason})` };
}

/** An A row's automatic verdict holds this long (after it was found, or after its last fetch attempt), then rechecks. */
const RETRY_SCHEDULED_MAX_DAYS = 30;
const TERMINAL_A_RECHECK_DAYS = 30;
/** The bucket where a page WAS fetched and its text checked against the show. Garbage HTML proves nothing, so not scraper_garbage. */
const PAGE_CHECKED_BUCKETS = new Set(['url_content_mismatch']);
const UNNAMED_CRITIC_RE = /^(unknown|anonymous|staff|staff writer|n\/?a|)$/i;
const normA = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();

/** The record's latest fetch activity (ms): the newest of found, last retry, next retry and URL-recovery stamps. */
function lastFetchActivity(d, nowMs) {
  // Future stamps (a scheduled fetchRetryAfter, a clock-skewed firstSeenAt) are not activity: they cannot extend a verdict.
  const ts = [d.firstSeenAt, d.textRetryAttemptedAt, d.fetchRetryAfter, d.aggUrlRecoveryAt, d.forumLinkRecoveryAt]
    .map((t) => Date.parse(t || '')).filter((t) => Number.isFinite(t) && t <= nowMs);
  return ts.length ? Math.max(...ts) : NaN;
}

/**
 * The show's core title in a page <title>, as a whole-word match after dropping "the musical/play" suffixes and
 * brackets ("One Day – The Musical" -> "one day"). Deliberately looser than showEvidence(): it only BLOCKS a verdict.
 */
function titleNamesCore(htmlTitle, showTitle) {
  const norm = (t) => String(t || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const core = norm(String(showTitle || '').replace(/\([^)]*\)/g, ' ').replace(/[–—:-]?\s*(the\s+)?(new\s+)?(musical|play|opera)\s*$/i, ''));
  return core.length >= 3 && ` ${norm(htmlTitle)} `.includes(` ${core} `);
}

/**
 * True when `url` is the same article as `publishedUrl`: equal once a trailing .html is dropped (Vulture serves a 404
 * without it), or one path step below it (WordPress photo pages, /amp, /comments, /2). The parent must end in an
 * article slug (3+ hyphens), so a section or date index never claims the articles under it.
 */
function sameArticle(url, publishedUrl) {
  const strip = (u) => normA(u).replace(/\.html?$/, '');
  const a = strip(url);
  const b = strip(publishedUrl);
  if (!a || !b) return false;
  if (a === b) return true;
  return a.startsWith(`${b}/`) && !a.slice(b.length + 1).includes('/') && (b.split('/').pop().match(/-/g) || []).length >= 3;
}

/**
 * BRO-5825: the name (show/file.json) this record had when a ledger decision may have been written about it. A byline
 * backfill renames the file ("unknown" to the critic) and the decision, keyed by name, no longer matched, so settled rows
 * came back as undecided. Null when it was not renamed, or when nothing proves it is still the same article (another url, or
 * an old stamp that recorded none): that is a new question.
 */
function decidedUnderName(d) {
  const r = d && d._renamedFrom;
  if (!r || !r.file || !normA(r.url) || normA(r.url) !== normA(d.url)) return null;
  return String(r.file);
}

/** The URL changed since the failure: the file was renamed from another URL, or its failed-fetch entry is for another URL. */
function urlChanged(d, fetchFailure) {
  if (d._renamedFrom && d._renamedFrom.url && normA(d._renamedFrom.url) !== normA(d.url)) return true;
  return !!(fetchFailure && fetchFailure.url && normA(fetchFailure.url) !== normA(d.url));
}

/** A URL-recovery pass ran after the last recorded failure (or no failure time is stored at all): the 404 may be stale. */
function recoveredSinceFailure(d, fetchFailure) {
  const rec = [d.aggUrlRecoveryAt, d.forumLinkRecoveryAt].map((t) => Date.parse(t || '')).filter(Number.isFinite);
  if (!rec.length) return false;
  const fail = [fetchFailure && fetchFailure.lastFailedAt, d.textRetryAttemptedAt].map((t) => Date.parse(t || '')).filter(Number.isFinite);
  return !fail.length || Math.max(...rec) > Math.max(...fail);
}

/**
 * BRO-5825 root cause: B, C, F and G rows have an automatic settler (BRO-9070), but an A row (found, no usable text)
 * only had the 7-day in-flight grace. After that every abandoned fetch on a newly opened show was "unexplained" until
 * a session wrote a ledger line by hand, so nine passes cleared the backlog and it refilled within days. This gives an
 * A row the verdict its OWN stored record already proves, so only a real stall stays on the health row:
 *   - retry-scheduled  not abandoned, the next retry (fetchRetryAfter) is in the future, found under 30 days ago;
 *   - outlet-counted   abandoned, and the show already publishes THIS review: same article (sameArticle), or same named critic at the
 *                      same outlet (a second critic at a counted outlet is new coverage and stays a hole);
 *   - url-dead         abandoned, and the URL answered 404/410 (or url_dead), the URL has not changed since, and no
 *                      URL-recovery pass ran after the last failure;
 *   - unverified       abandoned as url_content_mismatch, the file's own failed-fetches.json entry captured the page
 *                      <title> for the current URL, and NOTHING
 *                      stored ties it to this show (abandoned-review-rescue.js showEvidence(), incl. that entry's page
 *                      title). URL words never count (BRO-8696).
 * outlet-counted, url-dead and unverified hold TERMINAL_A_RECHECK_DAYS after the last past fetch activity, then the row rechecks (a person
 * or a fresh fetch must settle it again). Left unexplained on purpose: an abandoned row WITH stored show evidence (a real
 * review nothing recovers), scraper_garbage / bot_blocked / timeout rows, and rows with no failed-fetch entry.
 * Pure: the caller passes the show's published reviews.json rows and the file's failed-fetches.json entry.
 * @param {Array<{outletId?:string, criticName?:string, url?:string}>} [published] this show's published rows
 * @returns {{verdict:string, reason:string, recheckAfter?:string}|null}
 */
function terminalA(d, show, { published = [], fetchFailure = null, bucket = null, now = Date.now() } = {}) {
  if (!d || typeof d !== 'object' || !show) return null;
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  if (d.fetchDiscoveryAbandoned !== true) {
    const next = Date.parse(d.fetchRetryAfter || '');
    const first = Date.parse(d.firstSeenAt || '');
    if (Number.isFinite(next) && next > nowMs && Number.isFinite(first) && first <= nowMs && nowMs - first < RETRY_SCHEDULED_MAX_DAYS * 864e5) {
      return { verdict: 'retry-scheduled', reason: `next text retry is scheduled for ${new Date(next).toISOString().slice(0, 10)} (stalled after ${RETRY_SCHEDULED_MAX_DAYS}d)` };
    }
    return null;
  }
  // Every automatic verdict on an abandoned row is bounded: TERMINAL_A_RECHECK_DAYS after the last (past) fetch activity.
  const last = lastFetchActivity(d, nowMs);
  if (!Number.isFinite(last) || nowMs - last >= TERMINAL_A_RECHECK_DAYS * 864e5) return null;
  const recheckAfter = new Date(last + TERMINAL_A_RECHECK_DAYS * 864e5).toISOString();
  const named = !UNNAMED_CRITIC_RE.test(String(d.criticName || '').trim());
  const same = d.outletId && (published || []).find((r) => r && r.outletId && r.outletId === d.outletId
    && ((d.url && r.url && sameArticle(d.url, r.url)) || (named && sameCritic(r.criticName, d.criticName))));
  if (same) return { verdict: 'outlet-counted', reason: 'fetch abandoned, but the show already publishes this critic\'s review from this outlet', recheckAfter };
  const status = Number(d.httpStatus);
  if ((status === 404 || status === 410 || d.incompleteReason === 'url_dead') && !urlChanged(d, fetchFailure) && !recoveredSinceFailure(d, fetchFailure)) {
    return { verdict: 'url-dead', reason: `fetch abandoned: the URL answered ${status === 404 || status === 410 ? status : 'as dead'}; nothing to fetch`, recheckAfter };
  }
  const b = bucket || d.incompleteReason;
  // The failed fetch must have captured the page's <title> for THIS url: an entry without one proves nothing about the page.
  const titled = fetchFailure && typeof fetchFailure.htmlTitle === 'string' && fetchFailure.htmlTitle.trim() !== ''
    && fetchFailure.url && d.url && normA(fetchFailure.url) === normA(d.url);
  if (titled && PAGE_CHECKED_BUCKETS.has(b)) {
    const { showEvidence } = require('./abandoned-review-rescue');
    if (!showEvidence(d, show, fetchFailure) && !titleNamesCore(fetchFailure.htmlTitle, show.title)) {
      return { verdict: 'unverified', reason: `fetch abandoned (${b}); the fetched page did not name the show and nothing stored ties the URL to it`, recheckAfter };
    }
  }
  return null;
}

module.exports = { decidedUnderName, terminalA, terminalC, sameArticle, RETRY_SCHEDULED_MAX_DAYS, TERMINAL_A_RECHECK_DAYS, inFlight, IN_FLIGHT_DAYS, QUEUED_IN_FLIGHT_DAYS, supersededForumHusk, isTeaserPointer, sameCritic, teaserTwin, EXCLUSION_FLAGS, NO_TEXT_REASONS, NO_SIGNAL_RULES, hasExcerpt, noUsableText, cvSaysReview, rejectedYetVerified, neverScored, blockedUrlUnflagged, uncapturedStar, scoreOutsideBand, classify, isCurrentShow };
