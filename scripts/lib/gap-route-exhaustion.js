'use strict';
/**
 * gap-route-exhaustion.js — BRO-8736: the ONE definition of "this recovery route
 * has been tried enough for this review". Pure (ledger rows in, verdict out).
 *
 * Before this, URL_FIND (paid search, ~2% yield) and the retry backoff never gave
 * up, so every open gap always had a route "left to try" and gap-terminal found 0
 * candidates of ~4,900: the backlog could never fall below its unrecoverable core.
 *
 * A route is EXHAUSTED for a review after K attempts that each ran cleanly and found
 * nothing (the method answered; an outage, index_down, auth failure, budget skip or
 * fetch error never counts), counted from the review's live ledger rows (a reopen
 * resets them) and since the route's last gain.
 *   URL_FIND      2  each with a trusted SERP answer AND at least one free method answering (3 until
 *                    2026-12-08: owner chose 2 on BRO-8949, giving up the ~2 in 100 a third search found)
 *   ARCHIVE       2  archive_empty, or a copy the gate refused
 *   REFETCH_FREE  3  the page answered and the gate refused it
 *   PAID_FETCH    2  same
 * URL_FIND also needs every method (Wayback, Common Crawl, ...) to have answered on at least one pass,
 * or (archive indexes only) to have failed on 4+ nights spread over 14+ days (INDEX_UNAVAILABLE_*).
 * Routes not listed (BROWSER_SESSION, URL_REDISCOVER, AGG_LINK) are never exhausted here.
 *
 * Config changes re-open a route for ONE more pass (like BRO-7943 route fingerprints
 * void terminal records): each route has a `since` date, and an exhausted verdict
 * needs at least one clean attempt on or after it. A search fix (e.g. BRO-8721) bumps
 * URL_FIND.since (and ROUTE_EXHAUSTION_VERSION); every exhausted review gets one more
 * try under the fixed code. URL_FIND rows also count as current only when they carry
 * a status for every method in gap-url-find METHODS, so adding a method re-opens too.
 *
 * Recent shows (owner rule: never terminal) are not written off: an exhausted route
 * on a recent show is re-checked at most every RECENT_RECHECK_DAYS days.
 */

const ROUTE_EXHAUSTION_VERSION = 7; // (BRO-9097, 2026-12-09, no bump: only adds exhaustions, as k 3->2 did; a Wayback pass with every query queued counts as answered, flagged in the evidence) 7: a URL_FIND pass is clean only when Wayback AND Common Crawl answered (error / pending_index never; BRO-8862, 2026-12-07): terminal records written under v6 are voided and re-judged; 6: index LOAD failures (transient / rate_limited tags, unconfirmed 5xx / fetch failed / partials) are never a review's own refusal, only a 'down:' tag or a non-load error is (BRO-8822, 2026-12-06); 5: BRO-8810 blocked_us / auth_required tags count as access too (BRO-8808, 2026-12-05); 4: index lookups blocked by ACCESS (IA needs auth, Common Crawl blocks our IP) never count toward unavailable (BRO-8808, 2026-12-05); 2: a long-failing archive index counts as unavailable (2026-12-03); 3: breaker-skip (index down) nights count too, given one real refusal (2026-12-04)
const ROUTE_EXHAUSTION = Object.freeze({
  URL_FIND: Object.freeze({ k: 2, since: '2026-11-09' }), // owner decision 2026-12-08 (BRO-8949): 2 clean passes, was 3
  ARCHIVE: Object.freeze({ k: 2, since: '2026-11-09' }),
  REFETCH_FREE: Object.freeze({ k: 3, since: '2026-11-09' }),
  PAID_FETCH: Object.freeze({ k: 2, since: '2026-11-09' }),
});
const RECENT_RECHECK_DAYS = 30;
// Skip reasons the planner writes (gap-open-disposition PERMANENT_SKIPS has the first).
const EXHAUSTED_REASON = 'route_exhausted';
const RECHECK_REASON = 'route_exhausted_recheck';

// Rejections that say nothing about the route's reach (engine-side bookkeeping).
const NOT_ROUTE_ANSWERS = new Set(['rolled_back_chrome_gain', 'excluded_record']);
const URL_FIND_NOT_FOUND = new Set(['url_not_found', 'url_not_found_all_methods']);
const STORED_URL_ROUTES = new Set(['REFETCH_FREE', 'ARCHIVE', 'PAID_FETCH']);
const GAIN = new Set(['recovered', 'pending_push']);
const URL_FIND_FOUND = new Set(['found', 'found_unreadable', 'more_candidates']);
// An archive index (Wayback CDX, Common Crawl) that failed on INDEX_UNAVAILABLE_MIN_NIGHTS
// different nights spread over INDEX_UNAVAILABLE_SPAN_DAYS days is unavailable for this
// review, not unanswered: since 2026-11-14 the Internet Archive refuses some publishers
// outright (archive-cdx.js) and answers others with 503 "Temporarily Offline" for days.
// Measured 2026-12-03: 1,419 of 2,685 historic URL_FIND reviews sit on outlets whose
// Wayback lookup never answered once, so "every method answered" kept them open forever.
// Outages seen so far lasted <= 5 days (11-26..11-30), hence two weeks. The review still
// goes to the owner batch (gap-terminal NOT_FINDABLE) with this stated in its evidence.
const INDEX_METHODS = new Set(['WAYBACK_CDX', 'COMMON_CRAWL']);
/**
 * How did this review's index lookup fail on this pass? Pure. 'sent': the lookup was really
 * SENT and refused/failed (incl. the failure that opened the breaker and failed probes,
 * '[index_down_this_run] METHOD msg'). 'down': a breaker skip ('index_down_this_run'
 * exactly): no query was sent because the index had just failed 8 lookups in a row that run,
 * so the index was down that night. null: not a failure (answered, our own time budget ran
 * out, or a "partial" where most queries answered, url-find-method-health isMostlyAnswered).
 * v3 (2026-12-04 sweep): 65 of 88 Common Crawl and 58 of 75 Wayback failures in the first
 * sweep hour were breaker skips; excluding them meant a review could never qualify while the
 * archive stayed down. Down nights count, but only for a review refused on INDEX_MIN_SENT_NIGHTS
 * different nights itself: the breaker is global per method, so a down night alone says
 * nothing about this outlet (review 2026-12-04).
 */
// BRO-8808: a lookup we could not make because OUR access is blocked says nothing about the archive or the
// review: Wayback prefix CDX answers 403 "requires authorization", Common Crawl refuses this IP. Never a failed
// night (v4); the method stays unanswered, so the review stays open until a lookup really answers.
const ACCESS_BLOCKED_NEVER_COUNTS = true;
const ACCESS_BLOCKED_STATUSES = new Set(['archive_auth_required', 'index_ip_blocked']);
const ACCESS_BLOCKED_ERR_RE = /^\s*(?:\[index_down_this_run\]\s+\w+\s+)?(?:archive_auth_required|index_ip_blocked)/;
// v5: the BRO-8810 classifier's tags say the same thing ('<METHOD> blocked_us: ...' = refused here, answered from a
// second IP; 'auth_required: ...' = needs login). Live probe 2026-12-05: every Common Crawl / Wayback error that night
// was tagged blocked_us, none of them read as access by v4.
const ACCESS_BLOCKED_CLASSES = new Set(['blocked_us', 'auth_required']);
/** Was this index lookup failure OUR access problem (never evidence about the archive)? Pure. */
function isAccessBlockedLookup(status, err) {
  if (ACCESS_BLOCKED_STATUSES.has(status)) return true;
  const e = String(err || '');
  if (ACCESS_BLOCKED_ERR_RE.test(e)) return true;
  return ACCESS_BLOCKED_CLASSES.has(require('./url-find-failure-class').failureClassFromError(e));
}
function indexLookupFailed(status, err) {
  if (isAccessBlockedLookup(status, err)) return null;
  // BRO-8949: the host refused the prefix scan this review needs (recorded by the lane only with IA keys sent): a real
  // refusal on this night. Never an answer; 'unavailable' still needs INDEX_UNAVAILABLE_MIN_NIGHTS over the span.
  // The lane caches a host refusal for REFUSED_HOST_TTL_MS (7d), so nights >= 14 days apart need at least two separate
  // lane refusals a week apart (each sent with IA keys). No ROUTE_EXHAUSTION_VERSION bump: this only adds exhaustions.
  if (status === 'prefix_refused') return 'sent';
  if (status !== 'error') return null;
  const H = require('./url-find-method-health');
  const e = String(err || '');
  if (/method_time_budget/.test(e) || H.isMostlyAnswered(e)) return null;
  // BRO-8542: 'collinfo: ...' = Common Crawl's index LIST failed to load, so no query for this review was sent:
  // an index-down night, never this review's own refusal.
  if (H.isBreakerSkip(e) || /^collinfo:/.test(e)) return 'down';
  // v6 (BRO-8822): load failures are not refusals. A second IP answered ('transient:') or we were throttled
  // ('rate_limited:', HTTP 429): never counts. An unconfirmed 5xx / fetch failed / timeout / mostly-failed partial
  // (the 16-shard sweep draws these from Wayback while a direct probe answers in 0.5s) is an index-trouble night at
  // most, never this review's own refusal. A refusal ('sent') is a 'down:' tag (failed from both IPs) or a
  // non-load error.
  const cls = require('./url-find-failure-class').failureClassFromError(e);
  if (cls === 'transient' || cls === 'rate_limited') return null;
  if (cls === 'down') return 'sent';
  const bare = e.replace(/^\s*\[index_down_this_run\]\s+/, '').replace(/^[A-Z_]+\s+/, '');
  if (/^HTTP 429\b/.test(bare)) return null;
  if (UNCONFIRMED_LOAD_RE.test(bare)) return 'down';
  return 'sent';
}
// An index failure that says "busy / unreachable just now", not "refused": 5xx (incl. 'data.commoncrawl.org HTTP 503'),
// network, timeouts, partials; and a Common Crawl prefix too broad to scan (BRO-8822: never searched, not a refusal).
const UNCONFIRMED_LOAD_RE = /^(?:(?:[\w.-]+ )?HTTP 5\d\d\b|cc_prefix_too_broad\b|(?:proxy )?fetch failed|partial: |method_time_budget|.*\b(?:timeout|timed out|aborted|ECONNRESET|ETIMEDOUT|socket hang up|other side closed)\b)/i;
const INDEX_UNAVAILABLE_MIN_NIGHTS = 4;
// BRO-8949: an ARCHIVE try whose capture lookup the Internet Archive refused (auth-style or plain CDX 403).
const ARCHIVE_REFUSED_RE = /^archive_unavailable: (?:archive_auth_required|CDX HTTP 403)\b/;
const INDEX_UNAVAILABLE_SPAN_DAYS = 14;
const INDEX_MIN_SENT_NIGHTS = 2; // v3: own refusals needed before index-down nights count

const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

function urlFindLib() { return require('./gap-url-find'); }

// BRO-8862: the archive indexes a clean URL_FIND pass needs an answer from, and what counts as one.
const ARCHIVE_METHODS = Object.freeze(['WAYBACK_CDX', 'COMMON_CRAWL']);
const ARCHIVE_ANSWERS = new Set(['no_candidates', 'candidates_refused', 'not_applicable', 'found_no_gain']); // BRO-8950: found_no_gain = read, nothing better
// BRO-9097 (owner 2026-12-09, "one-off big batch, don't wait"): a Wayback pass whose prefix queries were ALL queued for
// the slow lane counts as Wayback's answer. The lane drains ~43 calls/h (archive.org throttles), so waiting for it held
// ~800 historic reviews open for ~13 days, and WAYBACK_CDX found 16 of the reviews recovered Dec 4-9 (vs ~600 by the
// other methods). The lane keeps answering for reviews still open. Only a row carrying detail.waybackQueue (written
// since BRO-9097) with every query queued counts: a query parked after failing, over the per-review cap, or on a host
// that refuses prefix scans is never asked, and an older row cannot tell those apart ('pending_index' covered all).
// 'error' / a partial failure is still not an answer (BRO-8862).
const QUEUED_WAYBACK = 'pending_index';
/** Was every open Wayback query of this pass queued for the lane (so the lane will ask it)? Pure. */
function waybackAllQueued(wq) {
  return !!wq && wq.queued > 0 && !wq.parked && !wq.overCap && !wq.refused;
}
/** Did archive method `k` answer on a pass with status `st` (method error `err`, Wayback breakdown `wq`)? Pure. */
// BRO-8741 (owner Option A): Wayback 'scan_infeasible' (a prefix scan 504'd on both tries while its sibling queries
// answered, wayback-scan-infeasible.js) counts as searched ONLY when the row's breakdown shows those scans were all that
// was left (nothing queued, parked, refused or over the cap) and the method had no error. A real outage (siblings
// failed too, or only one try failed) is parked/open, never this status. Only adds exhaustions: no version bump.
function waybackScanInfeasibleAnswered(st, err, wq) {
  return st === require('./wayback-scan-infeasible').SCAN_INFEASIBLE && !err && require('./wayback-scan-infeasible').onlyScanInfeasibleLeft(wq);
}
function archiveAnswered(k, st, err, wq) {
  return ARCHIVE_ANSWERS.has(st) || (k === 'WAYBACK_CDX' && st === QUEUED_WAYBACK && !err && waybackAllQueued(wq))
    || (k === 'WAYBACK_CDX' && waybackScanInfeasibleAnswered(st, err, wq));
}
/** Did every archive method answer on this pass (no error; Wayback may be all-queued, BRO-9097)? Pure. */
function archivesAnswered(methods, exempt = [], errs = {}, wq = null) {
  const m = methods || {};
  return ARCHIVE_METHODS.every((k) => exempt.includes(k) || archiveAnswered(k, m[k], (errs || {})[k], wq));
}

/**
 * Did this one ledger row run its route cleanly and find nothing? Pure.
 * @param {object} row ledger row
 * @param {{exempt?: string[]}} [o] archive methods proven unavailable for this review (routeExhaustion): not required to answer
 * @returns {{clean:boolean, current:boolean}} current = also counts under today's config
 */
function cleanAttempt(row, { exempt = [] } = {}) {
  const r = row || {};
  const no = { clean: false, current: false };
  const cfg = ROUTE_EXHAUSTION[r.strategy];
  if (!cfg) return no;
  const sinceOk = ms(r.ts) >= ms(cfg.since);
  if (r.strategy === 'URL_FIND') {
    if (r.outcome !== 'no_evidence') return no;
    const UF = urlFindLib();
    const d = r.detail || {};
    if (d.policy !== UF.URL_FIND_POLICY) return no;
    const m = UF.urlFindRowMethods(r); // BRO-8950: a found link read and refused on content is an answer
    // url_found_unreadable counts only when every found link was such an answer (no wall, nothing left to read)
    const vals = Object.values(m);
    if (!URL_FIND_NOT_FOUND.has(r.reason) && !(r.reason === 'url_found_unreadable' && vals.includes(UF.FOUND_NO_GAIN) && !vals.some((st) => URL_FIND_FOUND.has(st)))) return no;
    if (m.SERP !== 'no_candidates' && m.SERP !== 'candidates_refused' && m.SERP !== UF.FOUND_NO_GAIN) return no; // the paid search must have run and answered
    // a refusal judged under an older refusal policy is not trusted evidence (gap-url-find refusalTrusted)
    if (Object.values(m).includes('candidates_refused') && !UF.refusalTrusted(r)) return no;
    const freeAnswered = UF.METHODS.some((k) => k !== 'SERP' && (m[k] === 'no_candidates' || m[k] === 'candidates_refused' || m[k] === UF.FOUND_NO_GAIN));
    if (!freeAnswered) return no;
    // BRO-8862: every archive index must have answered too. The 16-shard sweep wrote 2,491 rows with COMMON_CRAWL
    // 'error' on 1,865 and WAYBACK_CDX out of time on 1,079, and an AGG_LINK no_candidates was enough to count them
    // clean: K such passes closed reviews the archives never searched. 'error' / 'pending_index' / missing are not answers.
    if (!archivesAnswered(m, exempt, d.methodErrors, d.waybackQueue)) return no;
    // A search answered under an older SERP_POLICY (before the BRO-8721 fix) still counts toward K,
    // but only a pass under today's search code makes the verdict current: one more pass after a fix.
    return { clean: true, current: sinceOk && UF.serpEvidenceTrusted(r) && UF.METHODS.every((k) => k in m) };
  }
  if (r.outcome === 'rejected') {
    if (NOT_ROUTE_ANSWERS.has(r.reason)) return no;
    return { clean: true, current: sinceOk };
  }
  if (r.strategy === 'ARCHIVE' && r.outcome === 'no_evidence' && /^archive_empty/.test(String(r.reason || ''))) return { clean: true, current: sinceOk };
  return no; // fetch_error, soft_404, *_unavailable, budget_capped, auth_failed, browser_unavailable ...
}

/**
 * Is `strategy` exhausted for a review? Pure.
 * @param {object[]} liveRows the review's live ledger rows (gap-recovery-ledger liveRows)
 * @param {string} strategy
 * @param {{reviewUrl?: string|null, tally?: boolean}} [o] tally:false = the strict same-pass rule only (tests of its sub-rules)
 * @returns {{tracked:boolean, exhausted:boolean, tally?:boolean, clean:number, k:number|null, lastCleanTs:string|null, unanswered?:string[], evidence:string[]}}
 */
function routeExhaustion(liveRows, strategy, { reviewUrl = null, tally = true } = {}) {
  const cfg = ROUTE_EXHAUSTION[strategy];
  if (!cfg) return { tracked: false, exhausted: false, clean: 0, k: null, lastCleanTs: null, evidence: [] };
  const mine = (liveRows || []).filter((r) => r && r.strategy === strategy);
  // A gain on this route restarts the count (the next try may extend it again).
  // URL_FIND: a pass that FOUND a link (found / found_unreadable / more_candidates) restarts it
  // too: the earlier empty passes are contradicted, the row waits on that link (login, cooldown).
  // BRO-8950: a link read and refused on content (no more text than ours) is an answer, not a find: no restart.
  const foundLink = (r) => strategy === 'URL_FIND' && Object.values(urlFindLib().urlFindRowMethods(r)).some((st) => URL_FIND_FOUND.has(st));
  let start = 0;
  mine.forEach((r, i) => { if (GAIN.has(r.outcome) || foundLink(r)) start = i + 1; });
  const changed = (u) => {
    if (!reviewUrl || !u || !STORED_URL_ROUTES.has(strategy)) return false;
    return require('./url-change-invariant').urlCanonicallyChanged(u, reviewUrl);
  };
  let clean = 0; let current = 0; let lastCleanTs = null;
  const evidence = [];
  const answered = new Set(); // URL_FIND: methods that answered on at least one clean pass
  const failedDays = new Map(); // URL_FIND: index method -> UTC days its lookup was really sent and failed
  const sentDays = new Map(); // URL_FIND: index method -> UTC days its own lookup was really sent and refused (down nights need 2 of these)
  const answeredAny = new Set(); // URL_FIND: methods that answered on ANY pass (clean or not): never "unavailable"
  const live = mine.slice(start).filter((r) => !changed(r.url)); // attempts on a url the review no longer carries prove nothing about this one
  for (const r of live) {
    if (strategy === 'URL_FIND') {
      const errs = (r.detail && r.detail.methodErrors) || {};
      for (const [m, st] of Object.entries(urlFindLib().urlFindRowMethods(r))) {
        if (urlFindLib().methodAnswered(st)) answeredAny.add(m);
        const how = INDEX_METHODS.has(m) && ms(r.ts) ? indexLookupFailed(st, errs[m]) : null;
        if (!how) continue;
        if (!failedDays.has(m)) failedDays.set(m, new Set());
        failedDays.get(m).add(new Date(ms(r.ts)).toISOString().slice(0, 10));
        if (how === 'sent') { if (!sentDays.has(m)) sentDays.set(m, new Set()); sentDays.get(m).add(new Date(ms(r.ts)).toISOString().slice(0, 10)); }
      }
    }
  }
  // URL_FIND: an index whose lookup failed for weeks (refused here on 2+ nights) is unavailable: it is
  // neither required to have answered on some pass nor (BRO-8862) on each clean pass.
  const unavailable = [];
  const unavailableEvidence = [];
  if (strategy === 'URL_FIND') {
    for (const m of urlFindLib().METHODS) {
      const days = [...(failedDays.get(m) || [])].sort();
      if (answeredAny.has(m) || (sentDays.get(m) || new Set()).size < INDEX_MIN_SENT_NIGHTS || days.length < INDEX_UNAVAILABLE_MIN_NIGHTS) continue;
      if (ms(days[days.length - 1]) - ms(days[0]) < INDEX_UNAVAILABLE_SPAN_DAYS * 864e5) continue;
      unavailable.push(m);
      unavailableEvidence.push(`${m}: unavailable, its lookup failed on ${days.length} nights from ${days[0]} to ${days[days.length - 1]} (refused on ${sentDays.get(m).size}, archive down on the rest)`);
    }
  }
  for (const r of live) {
    // `answered` (which methods ever answered on an otherwise-clean pass) keeps its pre-BRO-8862 meaning, so
    // `unanswered` still names the index that never answered rather than every method.
    if (strategy === 'URL_FIND' && cleanAttempt(r, { exempt: ARCHIVE_METHODS }).clean) {
      const errs = (r.detail && r.detail.methodErrors) || {};
      for (const [m, st] of Object.entries(urlFindLib().urlFindRowMethods(r))) if (urlFindLib().methodAnswered(st) || (ARCHIVE_METHODS.includes(m) && archiveAnswered(m, st, errs[m], r.detail && r.detail.waybackQueue))) answered.add(m);
    }
    const a = cleanAttempt(r, { exempt: unavailable });
    if (!a.clean) continue;
    clean++;
    if (a.current) current++;
    if (!lastCleanTs || ms(r.ts) > ms(lastCleanTs)) lastCleanTs = r.ts;
    const wst = strategy === 'URL_FIND' ? urlFindLib().urlFindRowMethods(r).WAYBACK_CDX : null;
    const siTargets = ((r.detail && r.detail.waybackQueue && r.detail.waybackQueue.scanInfeasibleTargets) || []).join(', ');
    const queuedNote = wst === QUEUED_WAYBACK ? ' (Wayback queued for the slow lane, not yet answered: BRO-9097)'
      : wst === require('./wayback-scan-infeasible').SCAN_INFEASIBLE ? ` (Wayback scan_infeasible: ${siTargets || 'section scan'} 504'd on every try while sibling queries answered: BRO-8741)` : '';
    evidence.push(`${strategy}: ${r.outcome} (${r.reason || '?'}) ${String(r.ts || '').slice(0, 10)} run ${r.runId || '?'}${queuedNote}`);
  }
  // URL_FIND: every method must have answered on at least one of the passes. Replay of the
  // ledger (2026-12-03): every link found after an earlier failed search came on a night the
  // Wayback / Common Crawl index had errored on the earlier passes. (answered is a subset of answeredAny,
  // so `unavailable`, computed above from answeredAny, never names an answered method.)
  // BRO-8949: ARCHIVE on a site the Internet Archive refuses outright (CDX 403 for this url, auth body or plain: guardian,
  // nbcnewyork, womanaroundtown...; 0 answers in ~4,100 tries since 11-20) never had a clean try, so it was retried
  // nightly forever. Same bar as an archive index: refused on INDEX_UNAVAILABLE_MIN_NIGHTS nights over
  // INDEX_UNAVAILABLE_SPAN_DAYS, and no try on this url ever answered (no clean try, no gain since `start`).
  if (strategy === 'ARCHIVE' && clean === 0) {
    const days = [...new Set(live.filter((r) => r.outcome === 'non_evidence' && ARCHIVE_REFUSED_RE.test(String(r.reason || '')) && ms(r.ts) >= ms(cfg.since))
      .map((r) => new Date(ms(r.ts)).toISOString().slice(0, 10)))].sort();
    if (days.length >= INDEX_UNAVAILABLE_MIN_NIGHTS && ms(days[days.length - 1]) - ms(days[0]) >= INDEX_UNAVAILABLE_SPAN_DAYS * 864e5) {
      const ev = `ARCHIVE: unavailable, the Internet Archive refused this url's capture lookup on ${days.length} nights from ${days[0]} to ${days[days.length - 1]} and never answered`;
      return { tracked: true, exhausted: true, clean: 0, k: cfg.k, lastCleanTs: `${days[days.length - 1]}T00:00:00.000Z`, unanswered: [], unavailable: ['ARCHIVE'], evidence: [ev] };
    }
  }
  const unanswered = strategy === 'URL_FIND' ? urlFindLib().METHODS.filter((m) => !answered.has(m) && !unavailable.includes(m)) : [];
  const exhausted = clean >= cfg.k && current >= 1 && !unanswered.length;
  if (!exhausted && tally && strategy === 'URL_FIND') {
    const t = urlFindTriedTally(live, { k: cfg.k, since: cfg.since, unavailable });
    if (t.exhausted) return { tracked: true, exhausted: true, tally: true, clean, k: cfg.k, lastCleanTs: t.lastTs, unanswered: [], unavailable, evidence: [...t.evidence, ...unavailableEvidence] };
  }
  return { tracked: true, exhausted, clean, k: cfg.k, lastCleanTs, unanswered, unavailable, evidence: [...evidence.slice(-cfg.k), ...unavailableEvidence] };
}

// BRO-8949 (owner rule 2026-12-11: "2 to 3 real tries including archives, never wait on slow processes").
// The clean-pass rule above needs the paid search AND both archives to answer in the SAME pass. On 2026-12-23 that
// held 1,867 historic reviews open with 0 closable: the nightly runs the paid step only while its URL_FIND time slice
// lasts (82 of 289 searches that night; the rest are recorded 'skipped_paid'), and Wayback errors or waits on its slow
// lane on most passes, so the two rarely line up. This tally counts each method across passes instead:
//   the paid search answered with nothing on K separate passes (>= 1 under today's search code), and
//   every other method either answered once, or was really tried (any status but missing / skipped_paid) on
//   TALLY_TRIED_PASSES passes over >= TALLY_TRIED_DAYS UTC days without answering.
// A found link still restarts the count (routeExhaustion `start`). Replay over the ledger: 0 reviews found by a later
// pass after this rule would have stopped (see the BRO-8949 close comment). Only adds exhaustions: no version bump.
const TALLY_TRIED_PASSES = 3;
const TALLY_TRIED_DAYS = 2;
const SERP_NOTHING = new Set(['no_candidates', 'candidates_refused']);
/** Per-method tally over a review's live URL_FIND rows (since the last gain / found link). Pure. */
function urlFindTriedTally(live, { k, since, unavailable = [] }) {
  const UF = urlFindLib();
  const no = { exhausted: false, evidence: [], lastTs: null };
  let serp = 0; let serpCurrent = 0; let lastTs = null;
  const answeredM = new Set();
  const tried = new Map(); // method -> {n, days:Set, last}
  for (const r of live || []) {
    if (!r || r.strategy !== 'URL_FIND' || !URL_FIND_EVIDENCE_OUTCOMES.has(r.outcome)) continue;
    const d = r.detail || {};
    if (d.policy !== UF.URL_FIND_POLICY) continue;
    const m = UF.urlFindRowMethods(r);
    if (Object.values(m).includes('candidates_refused') && !UF.refusalTrusted(r)) continue; // untrusted refusal: not evidence
    // same outcome bar as cleanAttempt: a 'nothing found' row (or a found link read and refused as no gain)
    const vals = Object.values(m);
    const notFound = URL_FIND_NOT_FOUND.has(r.reason) || (r.reason === 'url_found_unreadable' && vals.includes(UF.FOUND_NO_GAIN) && !vals.some((st) => URL_FIND_FOUND.has(st)));
    if (r.outcome === 'no_evidence' && notFound && (SERP_NOTHING.has(m.SERP) || m.SERP === UF.FOUND_NO_GAIN)) {
      serp++;
      if (ms(r.ts) >= ms(since) && UF.serpEvidenceTrusted(r) && UF.METHODS.every((x) => x in m)) serpCurrent++;
      if (!lastTs || ms(r.ts) > ms(lastTs)) lastTs = r.ts;
    }
    const day = ms(r.ts) ? new Date(ms(r.ts)).toISOString().slice(0, 10) : null;
    for (const x of UF.METHODS) {
      if (x === 'SERP') continue;
      const st = m[x];
      if (st == null || st === 'skipped_paid') continue;
      const errs = d.methodErrors || {};
      // ship-check: a lookup that was never sent is not a try (breaker skip: the index failed 8 in a row that run;
      // our own time budget ran out first). A refusal, an outage answer, an access refusal or a queued slow-lane
      // query was sent (owner rule: never wait on slow processes).
      if (st === 'error' && (!errs[x] || notSentLookup(errs[x]))) continue; // no recorded error text: cannot show it was sent
      if (ARCHIVE_METHODS.includes(x) ? archiveAnswered(x, st, errs[x], d.waybackQueue) : UF.methodAnswered(st)) answeredM.add(x);
      if (!tried.has(x)) tried.set(x, { runs: new Set(), days: new Set(), last: null });
      const e = tried.get(x); e.runs.add(r.runId || r.ts); if (day) e.days.add(day); e.last = st; // one try per run (a 16-shard sweep night writes many rows)
    }
  }
  if (serp < k || serpCurrent < 1) return no;
  const evidence = [`URL_FIND: the paid search answered with nothing on ${serp} passes (last ${String(lastTs || '').slice(0, 10)}); owner rule 2026-12-11, 2 to 3 real tries (BRO-8949)`];
  for (const x of UF.METHODS) {
    if (x === 'SERP' || answeredM.has(x) || unavailable.includes(x)) continue;
    const e = tried.get(x);
    if (!e || e.runs.size < TALLY_TRIED_PASSES || e.days.size < TALLY_TRIED_DAYS) return no;
    evidence.push(`${x}: tried on ${e.runs.size} passes over ${e.days.size} days, never answered (last status ${e.last})`);
  }
  return { exhausted: true, evidence, lastTs };
}
const URL_FIND_EVIDENCE_OUTCOMES = new Set(['no_evidence', 'rejected']);
/** Was this method error a lookup we never sent (breaker skip / our time budget / Common Crawl index list not loaded)? Pure. */
function notSentLookup(err) {
  const e = String(err || '');
  if (!e) return false;
  const H = require('./url-find-method-health');
  return H.isBreakerSkip(e) || /method_time_budget/.test(e) || /^collinfo:/.test(e);
}

/**
 * Planner gate. Historic shows: an exhausted route is never planned again
 * (route_exhausted, permanent). Recent or undated shows: re-checked once its last
 * clean try is RECENT_RECHECK_DAYS old (route_exhausted_recheck until then). Pure.
 * @param {object[]} liveRows
 * @param {string} strategy
 * @param {{recency?: string|null, reviewUrl?: string|null, nowMs?: number, recheckDays?: number}} [o]
 * @returns {{ok:boolean, reason:string}}
 */
function exhaustionGate(liveRows, strategy, { recency = null, reviewUrl = null, nowMs = Date.now(), recheckDays = RECENT_RECHECK_DAYS } = {}) {
  const ex = routeExhaustion(liveRows, strategy, { reviewUrl });
  if (!ex.exhausted) return { ok: true, reason: ex.tracked ? 'route_not_exhausted' : 'route_untracked' };
  if (recency === 'historic') return { ok: false, reason: EXHAUSTED_REASON };
  if (nowMs - ms(ex.lastCleanTs) >= recheckDays * 864e5) return { ok: true, reason: 'route_recheck_due' };
  return { ok: false, reason: RECHECK_REASON };
}

module.exports = { urlFindTriedTally, TALLY_TRIED_PASSES, TALLY_TRIED_DAYS, ARCHIVE_REFUSED_RE, ARCHIVE_METHODS, ARCHIVE_ANSWERS, QUEUED_WAYBACK, waybackAllQueued, archiveAnswered, archivesAnswered, indexLookupFailed, ACCESS_BLOCKED_NEVER_COUNTS, ACCESS_BLOCKED_CLASSES, isAccessBlockedLookup, ACCESS_BLOCKED_STATUSES, ACCESS_BLOCKED_ERR_RE, INDEX_MIN_SENT_NIGHTS, INDEX_UNAVAILABLE_MIN_NIGHTS, INDEX_UNAVAILABLE_SPAN_DAYS, ROUTE_EXHAUSTION_VERSION, ROUTE_EXHAUSTION, RECENT_RECHECK_DAYS, EXHAUSTED_REASON, RECHECK_REASON, cleanAttempt, routeExhaustion, exhaustionGate };
