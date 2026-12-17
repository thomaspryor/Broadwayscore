/**
 * gap-plan-order.js — BRO-7942: the gap-recovery driver's run order, retry
 * backoff and URL_FIND time slice. Pure functions; the driver feeds them
 * ledger rows and candidates.
 *
 * Order (owner 2026-11-20, "give it a full order"):
 *   band 1  floor outlets, recent shows
 *   band 2  other recent shows
 *   band 3  floor outlets, historic shows
 *   band 4  the rest, by outlet tier (T1 > T2 > T3 > T4)
 * Inside a band a never-attempted gap goes before a retry.
 *
 * Backoff: a (review, strategy) pair that ended in no_evidence / rejected
 * (including fetch_error), or in a recovery that did not raise the tier,
 * waits BASE * 2^(n-1) hours (n = consecutive no-gain tries, capped), so it
 * never takes a slot two nights running. New evidence (the review's url
 * changed since the last try) or a reopen resets it.
 */
'use strict';

const { isMajorFulltextOutlet, isRecentProductionShow } = require('./outlet-fulltext');

const BACKOFF_BASE_H = 36; // > one night (the nightly starts ~24h apart, a try ends mid-run)
const BACKOFF_CAP_H = 21 * 24;
const NO_GAIN_OUTCOMES = new Set(['no_evidence', 'rejected']);
const INERT = new Set(['URL_FIND_PROBE']);
const ATTEMPT_OUTCOMES = new Set(['no_evidence', 'rejected', 'pending_push', 'recovered']);
// Only these strategies store the review's own url on their rows (URL_FIND / URL_REDISCOVER store the found link).
const STORED_URL_STRATEGIES = new Set(['REFETCH_FREE', 'ARCHIVE', 'PAID_FETCH', 'BROWSER_SESSION']);
// Identical-refetch proof: this many REFETCH_FREE refusals with the same fetched-text hash.
const IDENTICAL_REFETCH_PROOF = 2;
const NOT_LONGER_REASONS = new Set(['not_longer', 'not_materially_longer']);

const ms = (v) => { const t = Date.parse(v || ''); return Number.isFinite(t) ? t : 0; };

/** 1..4, see the header. Needs c.outletId and c.recency ('recent' | other). */
function bandOf(c) {
  const major = isMajorFulltextOutlet(c.outletId);
  const recent = c.recency === 'recent';
  // Band 1 is exactly what check-outlet-fulltext-floors counts (a major outlet on a 2025/26
  // production, BRO-7702); a major outlet on an older recent show is "other recent".
  const showId = String(c.showId || String(c.reviewKey || '').split('/')[0]);
  if (recent) return major && isRecentProductionShow(showId) ? 1 : 2;
  return major ? 3 : 4;
}

/**
 * BRO-8277: recovery tries made before the ledger existed (it starts 2026-11-09).
 * Older tools left their marks on the review file; without reading them the
 * planner called 4,000+ long-worked gaps "never attempted".
 *   recovery tries  a link search given up (fetchDiscoveryAbandoned), a failed
 *                   fetch (fetchAttempts with success:false, not a skipped tier),
 *                   a web search retry (serpRetryCount), a text retry
 *                   (textRetryAttemptedAt), an abandonment (fetchAbandonmentReason),
 *                   an archive lookup beside a non-archive fetch (archiveOrgUrl).
 *                   Each kind counts once.
 *   first fetch     textFetchedAt / fetchMethod / successful fetchAttempts only,
 *                   or an archive.org fetch (fetchMethod 'archive'): the collector's
 *                   one fetch that produced the stored excerpt. Reported, never
 *                   counted as a try (it is how a gap starts).
 * Engine stamps (fetchMethod gap-recovery-*) are ledger tries already: skipped.
 * Absence proves little: a later success clears the failure marks
 * (clear-failure-flags.js). Only textRetryAttemptedAt carries a date, so most
 * legacy tries have lastTryMs 0 (the least recently tried).
 * @returns {{tries:number, lastTryMs:number, evidence:string[], firstFetchOnly:boolean}}
 */
function legacyTryFacts(review) {
  const r = review || {};
  const evidence = [];
  const method = String(r.fetchMethod || '');
  if (r.fetchDiscoveryAbandoned === true) evidence.push('link_search_given_up');
  const fa = Array.isArray(r.fetchAttempts) ? r.fetchAttempts : [];
  if (fa.some((a) => a && a.success === false && !a.skipped)) evidence.push('fetch_failed');
  if (Number(r.serpRetryCount) > 0) evidence.push('web_search_retried');
  if (r.textRetryAttemptedAt) evidence.push('text_retry');
  if (r.fetchAbandonmentReason) evidence.push('abandoned');
  if (r.archiveOrgUrl && method !== 'archive') evidence.push('archive_looked_up');
  const engine = /^gap-recovery/.test(method);
  const fetched = !engine && (!!r.textFetchedAt || !!method || !!r.archiveOrgUrl || fa.some((a) => a && a.success === true));
  const lastTryMs = evidence.length ? ms(r.textRetryAttemptedAt) : 0;
  return { tries: evidence.length, lastTryMs, evidence, firstFetchOnly: !evidence.length && fetched };
}

/**
 * Attempt facts from a review's live ledger rows (already past the last reopen),
 * plus its pre-ledger tries (BRO-8277). The legacy marks count as ONE prior try
 * (the engine's own URL_REDISCOVER bumps serpRetryCount too, so their number is
 * no try count). A reopen resets them like it resets the ledger rows, unless the
 * mark is dated after the reopen.
 * @param {object[]} liveRows
 * @param {{review?: object|null, reopenedAtMs?: number}} [o]
 */
function attemptFacts(liveRows, { review = null, reopenedAtMs = 0 } = {}) {
  // Only real tries: a browser_unavailable / auth_failed / vanished-file row is not an attempt.
  const rows = (liveRows || []).filter((r) => !INERT.has(r.strategy) && ATTEMPT_OUTCOMES.has(r.outcome));
  let lastTryMs = 0;
  for (const r of rows) lastTryMs = Math.max(lastTryMs, ms(r.ts));
  let legacy = review ? legacyTryFacts(review) : { tries: 0, lastTryMs: 0, evidence: [], firstFetchOnly: false };
  if (reopenedAtMs && legacy.tries && !(legacy.lastTryMs > reopenedAtMs)) legacy = { tries: 0, lastTryMs: 0, evidence: [], firstFetchOnly: legacy.firstFetchOnly };
  return {
    attempts: rows.length + (legacy.tries ? 1 : 0), lastTryMs: Math.max(lastTryMs, legacy.lastTryMs),
    ledgerAttempts: rows.length, legacyTries: legacy.tries, legacyEvidence: legacy.evidence, firstFetchOnly: legacy.firstFetchOnly,
  };
}

/**
 * BRO-8529 intake lane (always on): a gap that ARRIVED in the last `days` (the review file's
 * firstSeenAt) and has no try of any kind goes before everything else, so a new excerpt-only
 * review is tried the next night instead of queueing behind the whole backlog. Measured
 * 2026-11-30: of 945 gaps first seen in 21 days, first try p50 14h but p90 254h (new reviews
 * of older shows sat in bands 3-4 behind every recent-show retry). Inflow is ~45/day, so the
 * lane cannot starve the backlog. Inside the lane, and outside it, the base order holds. Not used for
 * the paid URL_FIND slots (gap-url-find.planUrlFindWork), where it could. Off: GAP_INTAKE_LANE_DISABLED=1.
 * @param {(a,b)=>number} base
 * @param {{nowMs?:number, days?:number}} [o]
 */
function intakeFirst(base, { nowMs = Date.now(), days = 7, env = process.env } = {}) {
  if (env.GAP_INTAKE_LANE_DISABLED === '1') return base; // rollback switch
  const since = nowMs - days * 864e5;
  const fresh = (c) => (c.attempts || 0) === 0 && Number(c.firstSeenMs) >= since;
  return (a, b) => {
    const fa = fresh(a); const fb = fresh(b);
    if (fa !== fb) return fa ? -1 : 1;
    return base(a, b);
  };
}

/**
 * BRO-8277 one-off batch order (driver --fresh-first): a gap with no try of any
 * kind goes before every retry, across bands; inside each half the base order holds.
 */
function freshFirst(base) {
  return (a, b) => {
    const na = (a.attempts || 0) === 0; const nb = (b.attempts || 0) === 0;
    if (na !== nb) return na ? -1 : 1;
    return base(a, b);
  };
}

/**
 * The candidate comparator. Candidate fields: recency, outletId, tier (number|null),
 * attempts, lastTryMs, showDate, strategy, reviewKey.
 * @param {{costOf?: (strategy:string|null)=>number}} [o]
 */
function compareByBand(o = {}) {
  const costOf = o.costOf || (() => 0);
  const tier = (c) => { const n = Number(c.tier); return Number.isFinite(n) && n > 0 ? n : 9; };
  return (a, b) => {
    const ba = bandOf(a); const bb = bandOf(b);
    if (ba !== bb) return ba - bb;
    const na = (a.attempts || 0) === 0; const nb = (b.attempts || 0) === 0;
    if (na !== nb) return na ? -1 : 1; // never attempted before retries
    if (ba === 4 && tier(a) !== tier(b)) return tier(a) - tier(b);
    if (!na && (a.lastTryMs || 0) !== (b.lastTryMs || 0)) return (a.lastTryMs || 0) - (b.lastTryMs || 0); // least recently tried first
    if (ms(a.showDate) !== ms(b.showDate)) return ms(b.showDate) - ms(a.showDate);
    const ca = costOf(a.strategy); const cb = costOf(b.strategy);
    if (ca !== cb) return ca - cb;
    return String(a.reviewKey).localeCompare(String(b.reviewKey));
  };
}

/** Consecutive trailing no-gain tries of `strategy` in a review's live rows. */
function noGainStreak(liveRows, strategy, { reviewUrl = null } = {}) {
  const mine = (liveRows || []).filter((r) => r.strategy === strategy);
  let n = 0; let last = null;
  for (let i = mine.length - 1; i >= 0; i--) {
    const r = mine[i];
    const noGain = NO_GAIN_OUTCOMES.has(r.outcome)
      || (r.outcome === 'recovered' && r.detail && r.detail.tierImproved === false);
    if (!noGain) {
      if (r.outcome === 'recovered') break; // a landed tier gain ends the chain
      if (r.outcome === 'pending_push') continue; // publication step of an attempt: neutral
      continue; // non-evidence (no browser, no key, vanished file): neither counts nor resets
    }
    if (!last) last = r;
    n++;
  }
  // New evidence: the stored url changed since the last failed try.
  if (last && reviewUrl && last.url && STORED_URL_STRATEGIES.has(strategy) && require('./url-change-invariant').urlCanonicallyChanged(last.url, reviewUrl)) return { n: 0, lastTs: null, newEvidence: true };
  return { n, lastTs: last ? last.ts : null, newEvidence: false };
}

function backoffHours(n, { baseH = BACKOFF_BASE_H, capH = BACKOFF_CAP_H } = {}) {
  if (n <= 0) return 0;
  return Math.min(capH, baseH * 2 ** (n - 1));
}

/**
 * Is (review, strategy) inside its backoff window?
 * fixedGapH (BRO-9487): settled closed shows, from gap-settled-retry-gap.retryGapOpts.
 * @returns {{ok:boolean, reason:string, n:number, waitH:number}}
 */
function backoffGate(liveRows, strategy, { nowMs = Date.now(), reviewUrl = null, baseH = BACKOFF_BASE_H, fixedGapH = null } = {}) {
  const { n, lastTs } = noGainStreak(liveRows, strategy, { reviewUrl });
  if (!n) return { ok: true, reason: 'no_backoff', n: 0, waitH: 0 };
  // BRO-9487: a settled closed show's route waits a fixed gap (gap-settled-retry-gap.js) for its first
  // FIXED_GAP_MAX_STREAK no-gain tries, then falls back to the capped doubling.
  const fixed = Number(fixedGapH) > 0 && n <= require('./gap-settled-retry-gap').FIXED_GAP_MAX_STREAK;
  const waitH = fixed ? Number(fixedGapH) : backoffHours(n, { baseH });
  if (nowMs - ms(lastTs) < waitH * 3600e3) return { ok: false, reason: 'retry_backoff', n, waitH };
  return { ok: true, reason: 'backoff_elapsed', n, waitH };
}

/**
 * Two identical refetches are proof the text is complete: REFETCH_FREE refused
 * `not_longer` / `not_materially_longer` at least twice with the same hash of
 * the fetched text. Rows without a hash never count (no proof without one).
 */
function identicalRefetchProof(liveRows, { need = IDENTICAL_REFETCH_PROOF, reviewUrl = null } = {}) {
  const counts = new Map();
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  for (const r of liveRows || []) {
    if (reviewUrl && r.url && urlCanonicallyChanged(r.url, reviewUrl)) continue; // proof belongs to the url it was fetched from
    if (r.strategy !== 'REFETCH_FREE' || r.outcome !== 'rejected' || !NOT_LONGER_REASONS.has(r.reason)) continue;
    const h = r.detail && r.detail.fetchedHash;
    if (h) counts.set(h, (counts.get(h) || 0) + 1);
  }
  for (const [hash, n] of counts) if (n >= need) return { ok: true, hash, n };
  return { ok: false, hash: null, n: 0 };
}


// BRO-7997: what a logged-in subscriber-browser read proves. Bright Data cannot
// log in, so once the subscriber browser has read this review's stored url the
// other routes add nothing:
//   complete    the browser's text equals the stored text (not_longer, equal
//               length, stored text unchanged since): the stored text IS the
//               article the subscriber sees. Close the gap, no escalation.
//   wrong_page  the browser read the stored url and it is not this show's
//               review (show_not_mentioned / wrong_article): re-fetching the
//               same url by any other route reads the same wrong page. Only a
//               new url (URL_FIND, then the browser on it) can help.
const SUBSCRIBER_WRONG_PAGE_REASONS = new Set(['show_not_mentioned', 'wrong_article']);
const { sha16 } = require('./text-hash'); // BRO-8691: one fingerprint shared with the tier classifier

/** True when the gate's not_longer message says both lengths are equal: "(2455 >= 2455)". */
function equalLengthNotLonger(code, reason) {
  if (code !== 'not_longer') return false;
  const m = /\((\d+) >= (\d+)\)/.exec(String(reason || ''));
  return !!m && m[1] === m[2];
}

/**
 * Extra ledger detail for a BROWSER_SESSION gate refusal. `equalToStored` needs the
 * gate's own "(N >= N)" AND the browser's cleaned text hashing to the stored cleaned
 * text: equal length alone could be any article of that size (review, BRO-7997).
 */
function subscriberReadDetail({ code, reason, storedText, storedCleaned = null, fetchedCleaned = null }) {
  const sameText = storedCleaned != null && fetchedCleaned != null && sha16(storedCleaned) === sha16(fetchedCleaned);
  return { storedHash: sha16(storedText), ...(equalLengthNotLonger(code, reason) && sameText ? { equalToStored: true } : {}) };
}

// Gate refusals that come AFTER the show-identity check: the page was this show's review.
const IDENTITY_PASSED_REASONS = new Set(['byline_conflict', 'date_implausible', 'not_materially_longer', 'tier_downgrade', 'tier_invalid', 'url_change_refused']);
// A stored paywall teaser equal to a browser read may mean the browser was logged out: no "complete" proof there.
const NO_COMPLETE_PROOF_CLASSES = new Set(['PAYWALL_PAGE', 'PAYWALL_TRUNCATED', 'BLOCKED']);

/**
 * @returns {{kind:'complete'|'wrong_page'|null, ts:string|null}} from the review's
 * LATEST conclusive BROWSER_SESSION refusal at the stored url (a later row that shows
 * the right article was read supersedes an older wrong_page).
 */
function subscriberReadProof(liveRows, { reviewUrl = null, storedText = '' } = {}) {
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  const mine = (liveRows || []).filter((r) => r.strategy === 'BROWSER_SESSION' && r.outcome === 'rejected' && r.url
    && !(reviewUrl && urlCanonicallyChanged(r.url, reviewUrl)));
  for (let i = mine.length - 1; i >= 0; i--) {
    const r = mine[i];
    if (r.reason === 'not_longer') {
      if (r.detail && r.detail.equalToStored && r.detail.storedHash === sha16(storedText) && !NO_COMPLETE_PROOF_CLASSES.has(r.gapClass)) return { kind: 'complete', ts: r.ts };
      continue; // a shorter / different browser text proves nothing
    }
    if (SUBSCRIBER_WRONG_PAGE_REASONS.has(r.reason)) return { kind: 'wrong_page', ts: r.ts };
    if (IDENTITY_PASSED_REASONS.has(r.reason)) return { kind: null, ts: r.ts };
  }
  return { kind: null, ts: null };
}

/** Retry vs new-item slot split over the work list (a retry has a live ledger row). */
function slotSplit(work) {
  let retry = 0; let fresh = 0;
  for (const c of work) { if ((c.attempts || 0) > 0) retry++; else fresh++; }
  return { retry, new: fresh };
}

/**
 * URL_FIND time slice. Each attempt runs 3-6 minutes for ~0% yield; once the
 * night's URL_FIND time passes the slice the rest wait for another night.
 */
// BRO-7986: the 15-min slice was sized for the 90-min nightly (a sixth of the
// run). A shorter run (a 20-min batch round) gets the same sixth, never more
// than 15 min; GAP_URL_FIND_SLICE_MIN set explicitly always wins. The run
// length is read exactly as gap-recovery-driver reads it (parseInt, 60 unset).
const URL_FIND_SLICE_MAX_MIN = 15;
const URL_FIND_SLICE_SHARE = 1 / 6;
function runBudgetMin(env = process.env) {
  return parseInt(env.TIME_BUDGET_MIN || '60', 10) || 60;
}
/**
 * @param {object} [env]
 * @param {{only?: string|null}} [opts]  the driver's --strategy filter: a run
 *   that does nothing but URL_FIND has no other strategy to share time with,
 *   so the slice is the whole run.
 */
// BRO-8690: sized from measured cost. Once MEASURE_MIN_ITEMS URL_FIND items
// have run, the slice is what GAP_URL_FIND_TARGET_PER_RUN (default 100) items
// cost at this run's measured loop time per item, never below the flat slice
// above and never above URL_FIND_SLICE_MAX_SHARE of the run. The loop time is
// what the other strategies wait: searches run ahead concurrently
// (gap-url-find-pool), so a search finished before the loop reaches it costs ~0.
const URL_FIND_SLICE_MAX_SHARE = 1 / 3;
const URL_FIND_MEASURE_MIN_ITEMS = 5;
function urlFindTargetPerRun(env = process.env) {
  const n = parseInt(env.GAP_URL_FIND_TARGET_PER_RUN || '100', 10);
  return Number.isFinite(n) && n >= 0 ? n : 100;
}
function urlFindSliceMs(env = process.env, { only = null, measured = null } = {}) {
  const raw = env.GAP_URL_FIND_SLICE_MIN;
  const n = Number(raw);
  if (raw != null && String(raw).trim() !== '' && Number.isFinite(n) && n >= 0) return n * 60000;
  if (only === 'URL_FIND') return runBudgetMin(env) * 60000;
  const flat = Math.round(Math.min(URL_FIND_SLICE_MAX_MIN, runBudgetMin(env) * URL_FIND_SLICE_SHARE) * 60000);
  if (!measured || !(measured.items >= URL_FIND_MEASURE_MIN_ITEMS) || !(measured.spentMs >= 0)) return flat;
  const perItem = measured.spentMs / measured.items;
  const want = Math.round(perItem * urlFindTargetPerRun(env));
  const cap = Math.round(runBudgetMin(env) * URL_FIND_SLICE_MAX_SHARE * 60000);
  return Math.max(flat, Math.min(want, cap));
}
/**
 * The slice opts for a run: URL_FIND gets the whole run when it is all the run
 * plans (--strategy=URL_FIND, or a --class whose items all plan URL_FIND).
 * Pure.
 */
function urlFindSliceOpts(work, only = null) {
  const all = only === 'URL_FIND' || (Array.isArray(work) && work.length > 0 && work.every((c) => c && c.strategy === 'URL_FIND'));
  return { only: all ? 'URL_FIND' : only };
}
function urlFindSliceExhausted(spentMs, env = process.env, opts = {}) {
  return spentMs >= urlFindSliceMs(env, opts);
}

/**
 * BRO-7943: group the run's BROWSER_SESSION items by adapter. Every adapter
 * session holds the one cookie-renew lock, so the driver closes one before it
 * opens another; four nightly adapters share a band, so one show's gaps came
 * out as ft, telegraph, thestage, times and each switch relaunched Chrome and
 * re-ran the auth probe. Only browser items move, and only among the slots
 * browser items already held: non-browser items keep their places, and
 * within an adapter the priority order is kept. Adapters go in the order of
 * their first item, inside each (band, fresh/retry) partition. Apply after --limit.
 * @param {Array<{strategy:string}>} work
 * @param {(c:object)=>string|null} adapterNameOf
 * @returns {Array} a new array
 */
function groupBrowserSessions(work, adapterNameOf) {
  // Grouping stays inside a priority partition (band, fresh vs retry): a run
  // that stops early on its time budget or ceiling must not have spent it on a
  // historic retry pulled forward past a fresh band-1 gap (review).
  const partOf = (c) => `${bandOf(c)}:${(c.attempts || 0) > 0 ? 'retry' : 'fresh'}`;
  const slots = [];
  const items = [];
  const partFirst = new Map();
  const groupFirst = new Map();
  work.forEach((c, i) => {
    if (c.strategy !== 'BROWSER_SESSION') return;
    const p = partOf(c);
    const g = `${p}|${adapterNameOf(c) || ''}`;
    if (!partFirst.has(p)) partFirst.set(p, i);
    if (!groupFirst.has(g)) groupFirst.set(g, i);
    slots.push(i);
    items.push({ c, i, p: partFirst.get(p), g: groupFirst.get(g) });
  });
  const ordered = items.sort((x, y) => x.p - y.p || x.g - y.g || x.i - y.i).map((x) => x.c);
  const out = work.slice();
  slots.forEach((slot, j) => { out[slot] = ordered[j]; });
  return out;
}

module.exports = {
  groupBrowserSessions,
  bandOf, attemptFacts, legacyTryFacts, intakeFirst, freshFirst, compareByBand, noGainStreak, backoffHours, backoffGate, identicalRefetchProof, subscriberReadProof, subscriberReadDetail, equalLengthNotLonger,
  slotSplit, urlFindSliceMs, urlFindSliceExhausted, urlFindSliceOpts, runBudgetMin, urlFindTargetPerRun, URL_FIND_SLICE_MAX_SHARE, URL_FIND_MEASURE_MIN_ITEMS,
  BACKOFF_BASE_H, BACKOFF_CAP_H, IDENTICAL_REFETCH_PROOF,
};
