'use strict';
/**
 * gap-corroborated-complete.js — BRO-8691: a stored review text that independent
 * fetches keep matching is complete; close the gap instead of retrying it forever.
 *
 * Before this the gap-recovery driver re-fetched ~900 open "Text cut off" /
 * "Text is short, unverified" reviews every night (free refetch, archive, paid
 * scraper, then URL_FIND) and each copy came back `not_longer` /
 * `not_materially_longer`: the stored text already IS the article, the tier
 * flag was a false positive. PAID_FETCH spent 24 of 25 paid requests on them.
 *
 * Pure: the driver feeds live ledger rows (gap-recovery-ledger liveRows) and the
 * fresh review record; scripts/gap-close-corroborated.js does the writes.
 *
 * A ledger row CORROBORATES when it is a gate refusal `not_longer` /
 * `not_materially_longer` of the review's OWN stored url (a copy found at
 * another url may be a truncated syndication) by a fetch route, taken while the
 * stored text was the one on disk now, and its copy matches the stored body:
 *   - new rows carry detail.storedCoverage (share of the stored text's 5-word
 *     runs found in the copy, gap-acceptance) and detail.storedHash; >= 0.9 matches.
 *   - older rows have no coverage: only the gate's "no material new prose"
 *     refusal counts there. It comes after the identity checks (show named, not
 *     another article, byline, date) and after a length gain over the stored
 *     text, and says the copy's prose is the stored prose: the copy is the
 *     stored text plus page chrome. The other `not_materially_longer` (a gain
 *     under 3%) and a bare `not_longer` (refused BEFORE identity) carry no body
 *     overlap check and prove nothing (ship-check 2026-12-02; BRO-7997).
 *
 * Closing needs two independent source families (live free, archive, paid,
 * subscriber browser). One is enough only with recorded coverage evidence and a
 * stored text with no truncation marker at all. Never for a paywall/blocked
 * class, a stored text that carries a paywall/teaser marker (every copy may be
 * the same teaser), or a review whose latest subscriber read says wrong page.
 *
 * The verdict is revocable, never a person's pin: classifyContentTier honours the
 * breadcrumb only while its storedHash matches the text (content-quality.js), so
 * any new text, or a severe signal, reclassifies it normally.
 */

const ELIGIBLE_CLASSES = new Set(['TRUNCATED_OTHER', 'SHORT_UNVERIFIED']);
const NOT_LONGER = new Set(['not_longer', 'not_materially_longer']);
const FAMILY = Object.freeze({ REFETCH_FREE: 'live', ARCHIVE: 'archive', PAID_FETCH: 'paid', BROWSER_SESSION: 'subscriber' });
const MIN_STORED_COVERAGE = 0.9;
// gap-acceptance step 9's refusal text: the copy is longer but adds no new prose.
const NO_NEW_PROSE_RE = /no material new prose/;
const NEED_FAMILIES = 2;
// Signals that a stored text is a wall/teaser, never complete however many copies agree.
const TAIL_CHARS = 300;
const TAIL_POINTER_RE = /read (?:my|the|our) (?:full|complete|entire) [^.]{0,40}review|(?:full|complete|entire) review (?:is )?(?:here|at|on|in)\b|read (?:my|the|our) (?:full |complete )?review (?:here|at|on|in)\b|click here to read/i;
const TEASER_SIGNALS = new Set(['paywall_or_login_prompt', 'nyt_bot_stub', 'wsj_paywall_cta']);

/** Same normalisation as gap-plan-order's sha16 (whitespace-collapsed sha1, 16 hex). */
function storedHash(text) {
  return require('./text-hash').sha16(text);
}

/**
 * Truncation signals on the stored text, split into teaser (blocks closing) and
 * any (an end marker: one source is then not enough).
 */
function storedTextSignals(text, outletId) {
  const t = String(text || '');
  const { detectTruncationSignals } = require('./content-quality');
  const pw = require('./paywall-detector');
  const sig = detectTruncationSignals(t, { outletId });
  const teaser = sig.signals.filter((s) => TEASER_SIGNALS.has(s));
  if (pw.isRegistrationWallStub(t) || pw.hasRegistrationWallTail(t)) teaser.push('registration_wall');
  const hard = pw.detectHardPaywall(t, '');
  if (hard && hard.detected) teaser.push(`hard_paywall:${hard.marker || ''}`);
  // A pointer to the full review elsewhere ("Full review on DC Theatre Scene", "Read my full review
  // here", hand probe 2026-12-02) or a subscribe/continue-reading tail: the copy is a teaser by design.
  if (require('./coverage-holes').isTeaserPointer({ fullText: t }) || TAIL_POINTER_RE.test(t.slice(-TAIL_CHARS))) teaser.push('pointer_to_full_review');
  if (require('./paywall-completeness').PAYWALL_TAIL_RE.test(t.slice(-TAIL_CHARS))) teaser.push('paywall_tail');
  if (/(?:\.\.\.|\u2026)\s*$|\bread more\W*$/i.test(t.trim())) teaser.push('ends_with_ellipsis_or_read_more');
  return { teaser, any: sig.signals };
}

/**
 * Does this ledger row corroborate the CURRENT stored text?
 * @returns {{ok:boolean, why:string, family?:string}}
 */
function rowCorroborates(r, { review, urlChanged }) {
  if (!r || r.outcome !== 'rejected' || !NOT_LONGER.has(r.reason)) return { ok: false, why: 'not_a_not_longer_refusal' };
  const family = FAMILY[r.strategy];
  if (!family) return { ok: false, why: `strategy ${r.strategy} fetches another url` };
  if (!r.url || !review.url || urlChanged(r.url, review.url)) return { ok: false, why: 'copy is from another url' };
  const d = r.detail || {};
  if (d.fetchedTeaser === true) return { ok: false, why: 'copy carries a paywall/teaser marker' };
  const text = String(review.fullText || '');
  if (d.storedHash) {
    if (d.storedHash !== storedHash(text)) return { ok: false, why: 'stored text changed since this copy' };
  } else if (Number(r.bytesBefore) !== text.length) {
    return { ok: false, why: 'stored text changed since this copy' };
  }
  if (typeof d.storedCoverage === 'number') {
    if (d.storedCoverage < MIN_STORED_COVERAGE) return { ok: false, why: `copy covers ${d.storedCoverage.toFixed(2)} of the stored text` };
    return { ok: true, why: `copy covers ${d.storedCoverage.toFixed(2)} of the stored text`, family, measured: true };
  }
  if (r.reason === 'not_materially_longer' && NO_NEW_PROSE_RE.test(String(r.error || ''))) return { ok: true, why: 'identity-checked copy: stored prose plus chrome', family, measured: false };
  return { ok: false, why: 'no body-match evidence' };
}

/**
 * @param {Array} liveRows  the review's live ledger rows (a reopen resets them)
 * @param {{review:object, gapClass:string}} ctx
 * @returns {{ok:boolean, reason:string, sources:Array<{strategy:string, family:string, ts:string, reason:string, via:string|null, why:string}>}}
 */
function corroboratedComplete(liveRows, { review, gapClass } = {}) {
  const no = (reason, sources = []) => ({ ok: false, reason, sources });
  if (!review || !review.fullText) return no('no_stored_text');
  if (!ELIGIBLE_CLASSES.has(gapClass)) return no(`class_${gapClass}_not_eligible`);
  if (review.manualContentTier || review._locked === true) return no('owned_record');
  const sig = storedTextSignals(review.fullText, review.outletId);
  if (sig.teaser.length) return no(`stored_teaser_marker:${sig.teaser.join(',')}`);
  // The latest conclusive subscriber read outranks older copies (gap-plan-order BRO-7997).
  if (require('./gap-plan-order').subscriberReadProof(liveRows, { reviewUrl: review.url || null, storedText: review.fullText }).kind === 'wrong_page') return no('subscriber_read_wrong_page');
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  const sources = [];
  const seen = new Set();
  for (const r of liveRows || []) {
    const v = rowCorroborates(r, { review, urlChanged: urlCanonicallyChanged });
    if (!v.ok) continue;
    if (seen.has(v.family)) continue;
    seen.add(v.family);
    sources.push({ strategy: r.strategy, family: v.family, ts: r.ts || null, reason: r.reason, via: (r.detail && r.detail.via) || null, why: v.why, measured: v.measured });
  }
  if (sources.length >= NEED_FAMILIES) return { ok: true, reason: `${sources.length}_independent_copies`, sources };
  if (sources.length === 1 && sources[0].measured && sig.any.length === 0) return { ok: true, reason: 'one_copy_no_truncation_marker', sources };
  if (sources.length === 1 && !sources[0].measured) return no('one_unmeasured_copy', sources);
  if (sources.length === 1) return no(`one_copy_and_stored_marker:${sig.any.join(',')}`, sources);
  return no('no_corroborating_copy');
}

/**
 * The breadcrumb the closer writes; the closer then sets the tier through
 * classifyTierWriteBack, the rebuild's own write-back. No manualContentTier: that is a person's pin that
 * every guard defers to and nothing ever revokes. classifyContentTier honours the
 * breadcrumb while storedHash still matches the text (content-quality.js).
 */
function corroboratedCompletePatch(review, proof, { nowIso = new Date().toISOString() } = {}) {
  return {
    corroboratedComplete: {
      at: nowIso,
      rule: proof.reason,
      priorTier: review.contentTier || null,
      storedHash: storedHash(review.fullText),
      storedLength: String(review.fullText || '').length,
      sources: proof.sources.map((s) => ({ strategy: s.strategy, via: s.via, ts: s.ts, reason: s.reason })),
    },
  };
}

/**
 * Re-check a breadcrumb already on disk against today's stored-text rule. The
 * closer runs this every night, so tightening the teaser rule withdraws earlier
 * closes too (therese-raquin-2015 "Full review in DC Theatre Scene", 2026-12-02).
 * A changed text needs nothing here: the classifier ignores a stale hash.
 * @returns {{revoke:boolean, reason:string}}
 */
function breadcrumbToRevoke(review) {
  const cc = review && review.corroboratedComplete;
  if (!cc || !review.fullText || cc.storedHash !== storedHash(review.fullText)) return { revoke: false, reason: 'no_live_breadcrumb' };
  const sig = storedTextSignals(review.fullText, review.outletId);
  if (sig.teaser.length) return { revoke: true, reason: `stored_teaser_marker:${sig.teaser.join(',')}` };
  return { revoke: false, reason: 'holds' };
}

/**
 * BRO-8691: a paid fetch of the stored url adds nothing once a free copy of the
 * same url (free refetch or archive) already came back no longer than the stored
 * text. Paywalled classes keep it (the free copy there is the teaser).
 */
function paidFetchRedundant(liveRows, { review, gapClass } = {}) {
  if (!review || !review.url || gapClass === 'PAYWALL_PAGE' || gapClass === 'PAYWALL_TRUNCATED') return false;
  const { urlCanonicallyChanged } = require('./url-change-invariant');
  return (liveRows || []).some((r) => (r.strategy === 'REFETCH_FREE' || r.strategy === 'ARCHIVE')
    && r.outcome === 'rejected' && NOT_LONGER.has(r.reason) && r.url && !urlCanonicallyChanged(r.url, review.url));
}

module.exports = {
  corroboratedComplete, corroboratedCompletePatch, breadcrumbToRevoke, rowCorroborates, paidFetchRedundant, storedHash, storedTextSignals,
  ELIGIBLE_CLASSES, MIN_STORED_COVERAGE, NEED_FAMILIES,
};
