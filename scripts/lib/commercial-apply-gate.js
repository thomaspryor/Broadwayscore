// Pure decision functions for apply-commercial-pending.js.
// Tested by tests/unit/commercial-apply-gate.test.mjs.

const { TRUSTED_RECOUPMENT_HOSTS } = require('./trusted-recoupment-domains');
const { VALID_DESIGNATIONS, canonicalDesignation, DESIGNATION_BASES, VALID_DESIGNATION_BASES, isLossDesignation, isUnrecoupedDesignation, lossDesignationFor, returnedEstimatePct, REPORTED_WIN_DESIGNATIONS } = require('./commercial-designations');
const { isReportedWeeklyCost, costSourceBasis, analystCostPatch } = require('./waltz-cost-gap-fill');
const { refuseClearedField } = require('./cleared-field-guard');
const { isRangeOnlyCost } = require('./cost-range');
const { checkRecoupmentProduction } = require('./recoupment-production-guard');
const { addedPlaceholderSources } = require('./commercial-sources');
const { capitalizationBasisFromText, retagCapitalizationBasis } = require('./public-source-text');

const { carryOurRecoupEstimate, ourRecoupRangePct } = require('./our-recoup-estimate');
const { nextResearchAttempts } = require('./commercial-gap-targets');
const { isLifecycleTrigger } = require('./commercial-lifecycle');

const CONFIDENCE_ORDER = { high: 3, medium: 2, low: 1 };

// recoupedDate must be YYYY or YYYY-MM (mirrors validate-data.js:2688). A claim
// without a parseable date is not auto-appliable — it produces recouped=true
// with no date, which validate-data.js rejects (line 2633), aborting the whole
// hourly RSS-poll run. Such claims fall through to manual review instead.
const RECOUPED_DATE_RE = /^\d{4}(-\d{2})?$/;

// LLM verdicts frequently emit the literal strings "null"/"undefined"/"" instead
// of JSON null. Left untouched, `entry.recoupedDate || null` keeps "null" (a
// truthy string) and writes it into commercial.json, which then fails the
// YYYY/YYYY-MM format check. Treat these sentinels as absent everywhere.
function cleanNullish(v) {
  if (v == null) return undefined;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '' || t.toLowerCase() === 'null' || t.toLowerCase() === 'undefined') return undefined;
    return t;
  }
  return v;
}

function meetsConfidenceThreshold(entry, minConfidence) {
  if (!minConfidence || minConfidence === 'all') return true;
  const entryLevel = CONFIDENCE_ORDER[entry.confidence] || 0;
  const threshold = CONFIDENCE_ORDER[minConfidence] || 0;
  return entryLevel >= threshold;
}

function hasRecoupedClaim(entry) {
  return entry.recouped === true || entry._recoupedClaim === true;
}

// BRO-8137: a research row that found no figure (no capitalization, weekly cost, recoupment date, recoupment
// estimate or recoupment claim) has nothing to publish. Holding it for a person just ages it into the health
// row "Commercial: rows held for a person"; it belongs in the rejected log.
function carriesNoFigures(entry) {
  if (!entry || hasRecoupedClaim(entry) || entry.recouped === false) return false; // "did not recoup" is a claim too
  const has = v => v !== null && v !== undefined && v !== '';
  return !['capitalization', 'weeklyRunningCost', 'recoupedDate', 'estimatedRecoupmentPct'].some(k => has(entry[k]));
}

// BRO-9171 (Dec 14): a research row for a show that already carries a final label never changes the label, but a
// figure the record lacks (capitalization or weekly cost) was thrown away with the rest of the row (Celebrity
// Autobiography: $3.8M found, record still blank). This returns the row cut down to the missing figures, their
// sources and the row's source list, or null when it fills nothing. The verified pass still checks each figure.
const GAP_FIGURES = [['capitalization', 'capitalizationSource'], ['weeklyRunningCost', 'weeklyRunningCostSource']];
function figuresGapFill(row, existing) {
  if (!row || !existing) return null;
  const has = v => v !== null && v !== undefined && v !== '';
  const out = {};
  for (const [f, src] of GAP_FIGURES) {
    // "Missing" means what the gap research targets mean (missingFigureTargets): not a finite number, so a sentinel
    // string such as "unknown" is filled too instead of being researched again and again.
    if (!has(row[f]) || Number.isFinite(existing[f])) continue;
    if (f === 'weeklyRunningCost' && isRangeOnlyCost(existing)) continue; // a private-source range is a known cost (BRO-9171)
    out[f] = row[f];
    if (has(row[src])) out[src] = row[src];
    // The row's own estimate flag and cost method travel with the figure, so an estimate is never published as reported.
    if (row.isEstimate && row.isEstimate[f] !== undefined) out.isEstimate = { ...out.isEstimate, [f]: row.isEstimate[f] };
    if (f === 'weeklyRunningCost' && has(row.costMethodology)) out.costMethodology = row.costMethodology;
  }
  if (!Object.keys(out).length) return null;
  for (const k of ['sources', 'confidence', 'researchedAt', 'lastResearchedAt', 'researchAttempts', '_selfReferenced']) if (row[k] !== undefined) out[k] = row[k];
  return out;
}

// BRO-8946: the class behind "rows held for a person" (BRO-8050, 8137, 8549, 8885). A research row that only says
// "did not recoup" (no figures) against a human-reviewed record that does not say it recouped adds nothing: the row
// can never be applied (human review wins) and no person has anything to decide. Archive it as a duplicate instead
// of letting it age into the health row. A contradiction (record says recouped:true) stays held.
function addsNothingToReviewedRecord(row, existing) {
  if (!row || !existing || existing.humanReviewedDesignation !== true) return false;
  if (hasRecoupedClaim(row) || row.recouped !== false) return false;
  if (existing.recouped === true || existing._recoupedClaim === true) return false;
  // A reviewed record that reads as a win contradicts "did not recoup"; a row asserting another designation is a claim.
  if (!isUnrecoupedDesignation(existing.designation)) return false;
  if (row.designation && canonicalDesignation(row.designation) !== canonicalDesignation(existing.designation)) return false;
  return carriesNoFigures({ ...row, recouped: null });
}

// Review holds are review REQUESTS about data already in commercial.json —
// never appliable, even via --show. Applying one would clobber the rich
// existing entry with the hold's sparse placeholder fields. The reviewer
// verifies per entry.notes, edits commercial.json directly, then deletes
// the hold. (Sprint 2 ship-check, 2026-07-13.)
// BRO-4990: a backfill pass that found nothing (noData) is the same: a
// record of the attempt with no figures, never appliable.
function isReviewHold(entry) {
  return entry._reviewHold === true || entry.noData === true;
}

// BRO-4990: backfilled research (older closed shows the event triggers never
// queued) is unreviewed LLM output about shows that never had a record. It
// must not reach live /biz in bulk (launch freeze, owner plan 2026-10-10), so
// it applies only one show at a time via --show=SLUG, after a human checks it.
// A legacy hold set only by the old self-reference rule no longer waits for a person (BRO-9171): the row is
// settled by the verified pass instead (needsPageCheck, figuresOnlyInVerifiedPass).
function requiresHumanReview(entry) {
  return entry.requiresHumanReview === true && !holdCameOnlyFromSelfReference(entry);
}

const BACKFILL_TAG = 'BRO-4990';

// BRO-5041: a held row is released by name (--release-held). Refuse when the
// record already carries something a person or a verified pass put there: a
// human-reviewed or non-TBD label, or a recoupment on file. Also refuse a row
// whose own label says the show recouped (Easy Winner/Windfall/Miracle): the
// release drops the row's recoupment claim, and validation requires
// recouped:true for those labels. Also refuse a row the BRO-5020 truth
// review stamped anything but "released" (held, cap-released, rejected): its
// figures or label were not stated on a fetched page, and releasing it anyway
// published a tax-credit back-solve and unsourced Flop/Fizzle labels
// (run 38126158629). An owner approval (ownerApproved: true on the row) is the
// only override. Null = may release.
const RECOUPED_LABELS = REPORTED_WIN_DESIGNATIONS;
function heldReleaseRefusal(existing, row) {
  const verdict = row && row.truthReview && row.truthReview.verdict;
  if (verdict && verdict !== 'released' && row.ownerApproved !== true) return `truth review verdict is "${verdict}", not "released"`;
  const rowLabel = row && (canonicalDesignation(cleanNullish(row.designation)) || cleanNullish(row.designation));
  if (rowLabel && RECOUPED_LABELS.includes(rowLabel)) return `row says "${rowLabel}", which needs a recoupment a person confirms`;
  if (!existing) return null;
  if (existing.humanReviewedDesignation === true) return 'designation was set by a human review';
  const designation = canonicalDesignation(cleanNullish(existing.designation)) || cleanNullish(existing.designation);
  if (designation && designation !== 'TBD') return `record already has designation "${designation}"`;
  if (existing.recouped === true || existing.humanReviewedRecouped === true) return 'record already has a recoupment on file';
  return null;
}

// A released row never publishes a "recouped" claim: research recoupment
// calls cited to forums or other shows are settled by a person (BRO-5041).
// A cited "did not recoup" stays, because a Flop/Fizzle label needs
// recouped:false (commercial-record-checks.js loss-designation policy).
// _recoupedClaim (the research's own "it recouped" flag) goes too, or the
// recouped-claim gate would still hold the row.
function withoutRecoupmentClaim(entry) {
  const { _recoupedClaim, ...row } = entry;
  if (row.recouped !== true) return row;
  const { recouped, recoupedDate, recoupedSource, ...rest } = row;
  return rest;
}

// BRO-9400: the recoupment claim of a backfill row the verified pass released automatically. Kept pending without
// the human-review hold, so the reconciler searches the trusted outlets for it (applied or archived as unverified).
function recoupmentClaimStub(entry) {
  const out = {};
  for (const k of ['title', 'slug', 'showId', 'recouped', 'recoupedDate', 'recoupedSource', '_recoupedClaim', 'sources', 'detectedBy', 'sourceHost', 'researchedAt', 'confidence']) {
    if (entry[k] !== undefined) out[k] = entry[k];
  }
  if (entry.backfill) out.claimFromBackfill = entry.backfill;
  return out;
}

// A released row fills gaps; the record's own notes stay, and so does its
// recoupment citation while the recoupment answer is unchanged (BRO-5041).
function keepExistingPublicText(entry, existing) {
  if (!existing) return entry;
  if (typeof existing.notes === 'string' && existing.notes.trim()) entry.notes = existing.notes;
  if (existing.recoupedSource && existing.recouped === entry.recouped) entry.recoupedSource = existing.recoupedSource;
  return entry;
}

// Mark a fresh research result as held backfill and count the attempt on the
// pending row (backfill shows have no commercial.json record to count on).
// `reset` mirrors --force, which restarts the count like the non-backfill path.
function holdForBackfill(entry, prior, { reset = false } = {}) {
  // person-hold-ok: a money label hold the verified pass in apply-commercial-pending releases or archives (BRO-9400)
  entry.requiresHumanReview = true;
  entry.backfill = BACKFILL_TAG;
  entry.researchAttempts = reset ? 1 : nextResearchAttempts(prior, new Date().toISOString());
  return entry;
}

// Every writer that REPLACES a pending row (instead of spreading the old one)
// must pass it through here, so a re-research never silently drops the hold
// and lets the weekly bulk apply publish unreviewed backfill.
// tests/unit/backfill-hold-coverage.test.mjs enforces this.
// A research answer that read or cited our own site (BRO-9171, Dec 14) is low confidence, so only its figures can
// publish, and only where the verified pass finds them on a fetched page (our own pages are dropped from its
// sources). It is never held for a person: Tom's rule is that checks and models settle disputes, not a hand read.
function markSelfReferenced(analysis, selfRefs) {
  analysis._selfReferenced = selfRefs && selfRefs.length ? selfRefs.slice(0, 5) : true;
  analysis.confidence = 'low';
  return analysis;
}

// A hold set by the old self-reference rule (before Dec 14) and by no other writer: not backfill, not a reader
// tip, not lifecycle research. Only such a hold is dropped when new research replaces the row.
function holdCameOnlyFromSelfReference(prev) {
  return Boolean(prev && prev._selfReferenced && !prev.backfill && !prev.tipIssue && !prev.truthReview
    && !(Array.isArray(prev.tipIssues) && prev.tipIssues.length) && !isLifecycleTrigger(prev.researchTrigger)
    && prev.detectedBy !== 'github-tip' && prev.ownerApproved !== true);
}

// A row that read our own site publishes nothing until a fetched page that is not ours confirms its figures, so
// only the verified pass may apply it. A recoupment claim the claim verifier confirmed on its own page is exempt.
function needsPageCheck(entry) {
  return Boolean(entry && entry._selfReferenced && !entry.claimVerifiedAt);
}

// In the verified pass only the figures are checked against a page, so a row that is low confidence, or that read
// our own site, publishes its figures alone: its label, recoupment and notes were never confirmed. This holds
// whatever --min-confidence says (the daily pass runs with the default, 'all', which let them through).
function figuresOnlyInVerifiedPass(row, minConfidence) {
  if (needsPageCheck(row)) return true;
  if (hasRecoupedClaim(row)) return false;
  return row.confidence === 'low' || !meetsConfidenceThreshold(row, minConfidence);
}

function carryHumanReviewHold(prev, next) {
  if (prev && prev.requiresHumanReview === true && !holdCameOnlyFromSelfReference(prev) && next.requiresHumanReview !== true) {
    // person-hold-ok: a money label hold the verified pass in apply-commercial-pending releases or archives (BRO-9400)
    next.requiresHumanReview = true;
    if (prev.backfill && !next.backfill) next.backfill = prev.backfill;
    if (prev.researchAttempts && !next.researchAttempts) next.researchAttempts = prev.researchAttempts;
  }
  return next;
}

// Recouped-claim entries normally require manual --show=SLUG. This bypass lets
// trusted Friday-pipeline sources auto-apply when ALL hold:
//   - autoApplyClaimsFrom (a non-empty array) contains entry.detectedBy
//   - entry.confidence === 'high'
//   - entry.sourceHost ∈ TRUSTED_RECOUPMENT_HOSTS
//
// `sourceHost` (not free-text `recoupedSource`) is the trusted-domain check
// field — recoupedSource is prose in many writers (see e.g.
// scripts/backfill-commercial-o4mini.js:57,69 which writes
// "Reddit post-mortem: did not come close…" there).
//
// `show` (REQUIRED: the shows.json record of the commercial.json key the
// claim will be written to) runs the BRO-4623 production check on claims
// already sitting in the queue: a recoupedDate before the production's first
// preview, or a recoupedSource URL about a tour / West End / Off-Broadway run
// (playbill.com/article/beetlejuice-national-tour-recoups on
// beetlejuice-2025), is never auto-applied. A claim whose show cannot be
// resolved is refused too (manual review): the check cannot run without it,
// and every auto-apply source (Friday scan, RSS poll) scans shows.json shows.
// BRO-9171: a production party's own page (a producer's portfolio saying the
// show recouped) is not trade press, so its host is never in
// TRUSTED_RECOUPMENT_HOSTS. scripts/verify-pending-recoupment-claims.js may
// still stamp such a row after a model vote: every voter must say the page is
// the production's own party, quote it near the show's title, and agree on a
// name that IBDB credits for this production (decidePartyVote in
// pending-claim-verify.js). The stamp is only honoured as a whole: the
// verifier's own detectedBy, a party-confirmed vote from 2+ models, a named
// party, and a vote URL on the same host as sourceHost. A hand-written row
// that copies part of it stays held.
const PARTY_CONFIRMED = 'party-confirmed';

function hostOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return null; }
}

function isTrustedClaimSource(entry) {
  if (!entry || !entry.sourceHost) return false;
  if (TRUSTED_RECOUPMENT_HOSTS.has(entry.sourceHost)) return true;
  const vote = entry.claimVote;
  if (entry.detectedBy !== 'pending-claim-verifier' || !vote || typeof vote !== 'object') return false;
  if (vote.verdict !== PARTY_CONFIRMED) return false;
  if (!Array.isArray(vote.models) || vote.models.length < 2) return false;
  if (typeof vote.party !== 'string' || !vote.party.trim()) return false;
  const host = hostOf(vote.url);
  return !!host && host === entry.sourceHost.replace(/^www\./, '');
}

// A verified claim leaves the record's own notes in place (the claim path never publishes research prose), so a
// note written before the recoupment ("No weekly running cost or recoupment has been reported.") would sit next to
// recouped=true on the public page (BRO-9171, Paranormal Activity dry run). Add one dated line saying what changed.
const NOTE_DENIES_RECOUPMENT = /\b(?:no|not|never|nor|yet to)\b[^.;]{0,80}\brecoup/i;
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function noteRecoupmentReported(entry, claim) {
  if (!entry || entry.recouped !== true || typeof entry.notes !== 'string' || !NOTE_DENIES_RECOUPMENT.test(entry.notes)) return entry;
  const m = String(entry.recoupedDate || '').match(/^(\d{4})(?:-(0[1-9]|1[0-2])(?:-\d{2})?)?$/);
  if (!m) return entry;
  const when = m[2] ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : m[1];
  const party = claim && claim.claimVote && claim.claimVote.verdict === PARTY_CONFIRMED;
  const who = party ? "a producer's own website" : (claim && claim.sourceHost) || 'a trade report';
  const line = `Update: ${who} reported that it recouped its Broadway capitalization (${when}).`;
  if (!entry.notes.includes(line)) entry.notes = `${entry.notes.trim()} ${line}`;
  return entry;
}

/** Freshness window for dating a recoupment by its article (BRO-9377): the poller's own 14-day re-surfacing guard. */
const CLAIM_MONTH_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/** YYYY-MM of a valid date in New York time (a 31 Dec 9 PM ET story is December), or null. */
function nyMonth(d) {
  if (!(d instanceof Date) || isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit' }).formatToParts(d);
  const y = parts.find((p) => p.type === 'year');
  const m = parts.find((p) => p.type === 'month');
  return y && m ? `${y.value}-${m.value}` : null;
}

/** A real calendar date from YYYY-MM-DD (or a full ISO time), not in the future. */
function parseRealDate(v, now) {
  const t = cleanNullish(v);
  if (!t) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) {
    const [y, mo, da] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const d = new Date(Date.UTC(y, mo - 1, da, 17)); // midday ET: the date as written stays in its month
    if (d.getUTCFullYear() !== y || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== da) return null;
    if (t.length > 10) { const full = new Date(t); if (!isNaN(full.getTime())) return full > now ? null : full; }
    return d > new Date(now.getTime() + 24 * 3600 * 1000) ? null : d;
  }
  const d = v instanceof Date ? v : new Date(t);
  return isNaN(d.getTime()) || d > now ? null : d;
}

/**
 * The recoupedDate for a trade-press recoupment claim (BRO-9377). The model
 * returns a date only when the article states one, but a recoupment
 * announcement reports something that just happened ("producers announced
 * December 15"), so a FRESH article's own date gives the month. Without this
 * the row has no date, isAutoApplyableClaim refuses it, and the claim waits for
 * a person (Buena Vista Social Club, 2026-12-15: three trusted outlets, held).
 * Order: a stated date (YYYY, YYYY-MM, or YYYY-MM-DD cut to its month), else
 * the article date the model read, else the feed's pubDate; the fallbacks only
 * for an article at most 14 days old, month in New York time.
 * @returns {string|null}
 */
function claimRecoupedDate(verdict, pubDate, now = new Date()) {
  const stated = cleanNullish(verdict && verdict.recoupedDate);
  if (stated && RECOUPED_DATE_RE.test(stated)) return stated;
  const statedDay = stated ? parseRealDate(stated, now) : null;
  if (statedDay && /^\d{4}-\d{2}-\d{2}/.test(stated)) return stated.slice(0, 7);
  if (stated) return null; // a date we cannot read: leave it for the gate to refuse, never guess
  const articleDay = parseRealDate(verdict && verdict.articleDate, now) || parseRealDate(pubDate, now);
  if (!articleDay || now.getTime() - articleDay.getTime() > CLAIM_MONTH_MAX_AGE_MS) return null;
  return nyMonth(articleDay);
}

/**
 * A dateless rss-poller recoupment row written before the poller stamped the
 * article month, dated by the month it was detected, only while that
 * detection is at most 14 days old (BRO-9377). Returns a copy or the row.
 */
function withRssClaimMonth(row, now = new Date()) {
  if (!row || row.detectedBy !== 'rss-poller' || row._recoupedClaim !== true) return row;
  if (cleanNullish(row.recoupedDate)) return row;
  const month = claimRecoupedDate({ recoupedDate: null }, row.detectedAt, now);
  return month ? { ...row, recoupedDate: month } : row;
}

function isAutoApplyableClaim(entry, autoApplyClaimsFrom, show) {
  if (!Array.isArray(autoApplyClaimsFrom) || autoApplyClaimsFrom.length === 0) return false;
  if (!autoApplyClaimsFrom.includes(entry.detectedBy)) return false;
  if (entry.confidence !== 'high') return false;
  if (!isTrustedClaimSource(entry)) return false;
  // A recoupment claim with no parseable date can't be applied without producing
  // invalid data (recouped=true + missing/garbage recoupedDate). Require a clean
  // YYYY/YYYY-MM date; otherwise route to manual review.
  const date = cleanNullish(entry.recoupedDate);
  if (!date || !RECOUPED_DATE_RE.test(date)) return false;
  if (!show) return false;
  if (!checkRecoupmentProduction({ show, recoupedDate: date, url: cleanNullish(entry.recoupedSource) }).ok) return false;
  return true;
}

/**
 * What a verified recoupment claim may do to the existing designation
 * (BRO-4623 item 5). classify-stale-closures.js auto-labels a closed show
 * "Fizzle" 30 days after closing when it finds no recoupment news; Purpose
 * then recouped ~9 months after closing via the revived NY State tax credit.
 *   'keep'  - no loss designation in the way; the claim overlays as before
 *   'reset' - an INFERRED loss label (classifiedBy classify-stale-closures,
 *             or designationBasis 'no-recoupment-announced', no human lock):
 *             the silence it was inferred from is gone, so the designation
 *             goes back to TBD for research/model to set (owner policy B,
 *             BRO-5020: a silence-based label must flip on recoupment news)
 *   'reset' too for any other loss or not-yet-recouped label, human-reviewed
 *             included (BRO-9400, owner 2026-12-15: a trusted outlet saying a
 *             show recouped settles it; nothing waits for a person). The claim
 *             only gets here verified (isAutoApplyableClaim, or the reconciler's
 *             trusted-outlet search with the production's opening year).
 * There is no 'block' any more: no verified recoupment waits for a person.
 */
function recoupClaimDesignationAction(existing) {
  if (!existing) return 'keep';
  const designation = canonicalDesignation(existing.designation) || existing.designation;
  // A verified recoupment contradicts every loss label (validate-data.js
  // rejects one with recouped:true).
  // Our estimate gives way to a verified recoupment, on any tier (BRO-6158).
  if (existing.designationBasis === DESIGNATION_BASES.MODEL_ESTIMATE && existing.humanReviewedDesignation !== true
    && designation && designation !== 'TBD') return 'reset';
  if (!isUnrecoupedDesignation(designation)) return 'keep';
  return 'reset';
}

/**
 * Decide, per figure, whether it prints as fact. A capitalization or weekly running cost is fact only when a
 * cited page was read and states it (figureEvidence[field].found), in which case the quote becomes its
 * source text; otherwise isEstimate is set and the AI-written source text is dropped. Mutates `result`.
 * Shared by apply-commercial-pending (verified evidence) and batch-commercial-research --apply (no verifier,
 * so every figure lands as an estimate): there is exactly one place that decides what may print as fact.
 */
const isSecFilingUrl = (url) => { try { const u = new URL(url); return /(^|\.)sec\.gov$/i.test(u.hostname) && /^\/Archives\/edgar\/data\//i.test(u.pathname); } catch { return false; } };

// Merged records start from the existing row, so a stale 'wayback' mark is cleared when the figure is re-read live or lost.
function setFigureVerifiedVia(result, field, via) {
  const next = { ...result.figureVerifiedVia };
  if (via) next[field] = via; else delete next[field];
  if (Object.keys(next).length) result.figureVerifiedVia = next; else delete result.figureVerifiedVia;
}

function applyFigureEvidence(result, entry, figureEvidence = {}, existing = null) {
  for (const field of ['capitalization', 'weeklyRunningCost']) {
    if (entry[field] == null) continue;
    if (field === 'weeklyRunningCost' && isRedditCost(entry)) continue;
    const evidence = figureEvidence[field];
    // BRO-6191: a figure a person cleared is not refilled by an uncited answer.
    if (refuseClearedField(existing, entry, field, evidence)) continue;
    const verified = evidence?.found === true && Boolean(evidence.quote && evidence.source?.url)
      && (field !== 'weeklyRunningCost' || (evidence.source.type !== 'reddit'
        && costSourceBasis(evidence.quote) !== 'reddit' && costSourceBasis(evidence.source.url) !== 'reddit'));
    result.isEstimate = { ...result.isEstimate, [field]: !verified || entry.isEstimate?.[field] === true };
    const sourceField = field === 'capitalization' ? 'capitalizationSource' : 'weeklyRunningCostSource';
    if (verified) {
      const host = new URL(evidence.source.url).hostname.replace(/^www\./, '');
      result[sourceField] = `${host}: "${evidence.quote}"`;
      result.sources = [evidence.source, ...(result.sources || []).filter(s => s.url !== evidence.source.url)];
      // A Form D tied to the show by another page (BRO-9171): keep that page as a source so the link stays checkable.
      if (evidence.linkSource && !result.sources.some(s => s.url === evidence.linkSource)) {
        result.sources.splice(1, 0, { type: 'trade', url: evidence.linkSource, date: null, excerpt: `Names ${evidence.secIssuer || 'the company that filed the Form D'} with the show` });
      }
      if (field === 'weeklyRunningCost') result.costMethodology = 'trade-reported';
      // BRO-6392: the figure was read from an archive copy because the live page blocks every fetcher.
      setFigureVerifiedVia(result, field, evidence.verifiedVia);
    } else {
      delete result[sourceField];
      setFigureVerifiedVia(result, field, undefined);
      if (field === 'weeklyRunningCost') result.costMethodology = 'deep-research';
    }
    // A Form D maximum or "up to" quote prints "up to $X" (BRO-5660). A
    // restated, unchanged figure whose new wording says neither keeps the
    // basis set for it (othello-2025's maximum has no "up to" in its source).
    if (field === 'capitalization') {
      const keep = existing && existing.capitalizationBasis && existing.capitalization === entry.capitalization
        && !capitalizationBasisFromText(result.capitalizationSource);
      if (keep) result.capitalizationBasis = existing.capitalizationBasis;
      else retagCapitalizationBasis(result);
      // BRO-5732: a Form D's headline figure is the offering MAXIMUM. When the
      // verified quote is a bare Form D number (neither "sold" nor "up to"
      // wording), default to the ceiling instead of printing it as the raise.
      if (verified && !result.capitalizationBasis && isSecFilingUrl(evidence.source.url)) result.capitalizationBasis = 'maximum';
    }
  }
  return result;
}

function isRedditCost(entry) {
  return entry.costMethodology === 'reddit-standard' || costSourceBasis(entry.weeklyRunningCostSource) === 'reddit';
}

// Build the commercial.json entry from a pending-review entry. When applying
// an auto-apply recoupment claim (the Friday pipeline hot path), the scraper
// only carries recoupment fields — start from the existing entry and overlay,
// or every other field (designation/capitalization/weeklyRunningCost/notes/
// sources) gets clobbered. Sources merge by URL dedupe so prior Reddit/SEC
// citations survive alongside the new trade-press article.
function buildCommercialEntry(entry, existing, opts = {}) {
  const { isClaimAutoApply = false, mergeExisting = false, normalizeSources = (x) => x, figureEvidence = {} } = opts;
  // mergeExisting (held-row release, BRO-5041) also starts from the record so
  // its sources, model* fields and figure sources survive the overlay.
  const overlay = (isClaimAutoApply || mergeExisting) && existing;
  const result = overlay ? { ...existing } : {};
  carryOurRecoupEstimate(result, existing);
  // cleanNullish() collapses "null"/"undefined"/"" sentinels to undefined so a
  // bad LLM field never overwrites an existing value or writes invalid data.
  const designation = canonicalDesignation(cleanNullish(entry.designation));
  const capitalizationSource = cleanNullish(entry.capitalizationSource);
  const costMethodology = cleanNullish(entry.costMethodology);
  const recoupedDate = cleanNullish(entry.recoupedDate);
  const recoupedSource = cleanNullish(entry.recoupedSource);
  const notes = cleanNullish(entry.notes);
  if (designation) {
    result.designation = designation;
  } else {
    const raw = cleanNullish(entry.designation);
    if (raw) console.warn(`  ⚠️  Rejected non-canonical designation "${raw}" (valid: ${VALID_DESIGNATIONS.join(', ')})`);
    // Never wipe a known designation on a from-scratch rebuild because the
    // pending entry's label was missing or invalid.
    if (!result.designation && existing?.designation) {
      result.designation = canonicalDesignation(existing.designation) || existing.designation;
    }
    // A brand-new record from a recoupment claim carries no label; TBD until
    // one is set (BRO-5824: Farinelli and Sunday in the Park were written with
    // no designation and failed validation).
    if (!result.designation) result.designation = 'TBD';
  }
  const costRefused = isRedditCost(entry) || (entry.weeklyRunningCost != null && refuseClearedField(existing, entry, 'weeklyRunningCost', figureEvidence.weeklyRunningCost));
  if (isRedditCost(entry) && Number.isFinite(entry.weeklyRunningCost) && entry.weeklyRunningCost > 0) {
    Object.assign(result, analystCostPatch(entry.weeklyRunningCost, entry.weeklyRunningCostSource || 'Reddit analyst estimate', entry.researchedAt?.slice(0, 10) || null));
  }
  if (entry.capitalization != null) result.capitalization = entry.capitalization;
  if (capitalizationSource) result.capitalizationSource = capitalizationSource;
  if (entry.weeklyRunningCost != null && !costRefused) result.weeklyRunningCost = entry.weeklyRunningCost;
  if (costMethodology && !costRefused) result.costMethodology = costMethodology;
  // An auto-apply claim never rewrites a recoupment already on record, dated
  // or human-locked: the claim's date is usually the article's month, later
  // than the real one. Its source URL still joins `sources` below. BRO-4657:
  // The Outsiders' sourced "2025-12" became the NYT story's "2026-01". A
  // recorded date that is wrong is corrected by an approved fix plan.
  const keepRecoupment = Boolean(isClaimAutoApply && existing && existing.recouped === true &&
    (cleanNullish(existing.recoupedDate) || existing.humanReviewedRecouped === true));
  if (!keepRecoupment) {
    if (entry.recouped != null) result.recouped = entry.recouped;
    if (recoupedDate) result.recoupedDate = recoupedDate;
    if (recoupedSource) result.recoupedSource = recoupedSource;
  }
  if (notes) result.notes = notes;
  // The overlay keeps the old record's recoupment evidence; a research row that
  // says it did not recoup must not leave a recoupment date or lock behind
  // (BRO-5639 review).
  if (overlay && !isClaimAutoApply && entry.recouped != null && entry.recouped !== true) {
    delete result.recoupedDate;
    delete result.recoupedSource;
    delete result.humanReviewedRecouped;
    if (result.isEstimate) { result.isEstimate = { ...result.isEstimate }; delete result.isEstimate.recoupedDate; }
  }
  // A research label replaces an inferred classify-stale-closures label, so the
  // overlay must not keep that inference's attribution (BRO-5639).
  if (overlay && !isClaimAutoApply && designation && existing.classifiedBy === 'classify-stale-closures') {
    delete result.classifiedBy;
    delete result.classifiedAt;
    delete result.classifiedReason;
  }
  if (isClaimAutoApply && entry.recouped === true && recoupClaimDesignationAction(existing) === 'reset') {
    // The inferred "closed, no recoupment found" Fizzle is contradicted by a
    // verified recoupment: drop it and its inference stamps.
    result.designation = designation || 'TBD';
    // A reviewed loss label the verified recoupment contradicts is no longer a reviewed label (BRO-9400).
    if (result.humanReviewedDesignation === true) {
      delete result.humanReviewedDesignation;
      result.designationResetBy = { reason: 'verified recoupment contradicted the reviewed loss label', from: existing.designation, at: new Date().toISOString() };
    }
    delete result.designationBasis;
    delete result.needsLossEvidence;
    delete result.classifiedBy;
    delete result.classifiedAt;
    delete result.classifiedReason;
  }
  if (Array.isArray(entry.sources) && entry.sources.length > 0) {
    // A placeholder link (homepage, Wikipedia, this site) cites nothing; the
    // automated writers drop any they would ADD, the same rule the plan runner
    // and tip writers refuse on (commercial-record-checks.js, BRO-5264).
    const existingSources = Array.isArray(existing?.sources) ? existing.sources : [];
    const incoming = normalizeSources(entry.sources);
    const dropped = addedPlaceholderSources(incoming, existingSources);
    for (const d of dropped) console.warn(`  ⚠️  Dropped ${d.kind} source link ${d.url} (cites nothing; link the article or filing)`);
    const droppedIdx = new Set(dropped.map(d => d.idx));
    const normalized = incoming.filter((s, i) => s && !droppedIdx.has(i));
    // Every new link was a placeholder: keep the record's own sources rather
    // than writing it with none.
    if (normalized.length === 0 && existingSources.length > 0 && !overlay) result.sources = existingSources;
    if (normalized.length > 0) {
      if (overlay && existingSources.length) {
        const existingUrls = new Set(existingSources.map(s => s.url).filter(Boolean));
        result.sources = [...existing.sources, ...normalized.filter(s => !existingUrls.has(s.url))];
      } else {
        result.sources = normalized;
      }
    }
  }
  // A loss label from research takes the size the record being written can
  // support, not the one the research named (owner 2026-10-18, BRO-5636): a
  // from-scratch write carries no estimate, so it is Did Not Recoup until one
  // is recorded. An owner's approved or locked label is a person's verdict.
  const locked = entry.ownerApproved === true || existing?.humanReviewedDesignation === true || result.humanReviewedDesignation === true;
  if (designation && isLossDesignation(result.designation) && !locked) {
    result.designation = lossDesignationFor(returnedEstimatePct(result));
  }
  if (ourRecoupRangePct(result) && result.recouped !== true && existing?.designationBasis === DESIGNATION_BASES.MODEL_ESTIMATE) {
    result.designation = existing.designation;
    result.recouped = existing.recouped;
  }
  stampDesignationBasis(result, entry, existing);
  if (ourRecoupRangePct(result) && result.recouped !== true && existing?.designationBasis === DESIGNATION_BASES.MODEL_ESTIMATE) {
    result.designationBasis = DESIGNATION_BASES.MODEL_ESTIMATE;
  }
  // A later automated research refresh must not erase a verdict waiting for
  // the closure window. A verified recoupment still supersedes the loss.
  if (result.recouped === true) {
    delete result.ownerDesignationAfterWindow;
    delete result.ownerDesignationReviewedAt;
  } else if (existing && isLossDesignation(existing.ownerDesignationAfterWindow)) {
    result.ownerDesignationAfterWindow = existing.ownerDesignationAfterWindow;
    result.ownerDesignationReviewedAt = existing.ownerDesignationReviewedAt;
    if (existing.designation === 'TBD' && entry.ownerApproved !== true) {
      result.designation = 'TBD';
      delete result.designationBasis;
      if (result.recouped === false) result.recouped = null;
      result.needsLossEvidence = true;
    }
  }
  applyFigureEvidence(result, entry, figureEvidence, existing);
  // RULE21: a successful quote match is not source precedence. Research used
  // to replace producer costs, then label them deep-research, letting Waltz
  // overwrite them on the next scrape. Preserve the whole reported bundle.
  const costEvidence = figureEvidence.weeklyRunningCost;
  const reportedEvidence = entry.weeklyRunningCost != null && entry.isEstimate?.weeklyRunningCost !== true && costEvidence?.found === true && costEvidence.quote
    && costEvidence.source?.url && costEvidence.source.type !== 'reddit'
    && costSourceBasis(costEvidence.source.url) !== 'reddit'
    && costSourceBasis(costEvidence.quote) !== 'reddit'
    && entry.costMethodology !== 'reddit-standard';
  if (existing && ((isReportedWeeklyCost(existing) && !reportedEvidence) || isRedditCost(entry))) {
    for (const field of ['weeklyRunningCost', 'weeklyRunningCostSource', 'weeklyRunningCostBasis', 'costMethodology']) {
      if (Object.hasOwn(existing, field)) result[field] = existing[field];
      else delete result[field];
    }
    result.isEstimate = { ...result.isEstimate };
    if (existing.isEstimate?.weeklyRunningCost !== undefined) result.isEstimate.weeklyRunningCost = existing.isEstimate.weeklyRunningCost;
    else delete result.isEstimate.weeklyRunningCost;
    setFigureVerifiedVia(result, 'weeklyRunningCost', existing.figureVerifiedVia?.weeklyRunningCost);
  }
  // BRO-9171: a private-source cost range is the owner's own figure; research never replaces it
  // (and a figure next to the range would publish what the range hides).
  if (existing && isRangeOnlyCost(existing)) {
    for (const field of ['weeklyRunningCost', 'weeklyRunningCostRange', 'weeklyRunningCostSource', 'weeklyRunningCostBasis', 'costMethodology']) {
      if (Object.hasOwn(existing, field)) result[field] = existing[field];
      else delete result[field];
    }
    result.isEstimate = { ...result.isEstimate };
    if (existing.isEstimate?.weeklyRunningCost !== undefined) result.isEstimate.weeklyRunningCost = existing.isEstimate.weeklyRunningCost;
    else delete result.isEstimate.weeklyRunningCost;
    setFigureVerifiedVia(result, 'weeklyRunningCost', existing.figureVerifiedVia?.weeklyRunningCost);
  }
  return result;
}

/**
 * Every loss label carries a designationBasis (owner policy B, BRO-5020).
 * Order: the pending entry's own valid basis, then the existing record's basis
 * when the label is unchanged, else 'no-recoupment-announced' (the cautious
 * default: the page then says the label rests on silence). Any other label
 * drops the basis; a label other than TBD also settles needsLossEvidence.
 */
function stampDesignationBasis(result, entry, existing) {
  const d = result.designation;
  // A model estimate (BRO-6158) rests on our figures, not on a source, and may
  // sit on a recouped-side tier too; it keeps its basis wherever it is stamped.
  if (d && d !== 'TBD' && result.recouped !== true && (
    (entry && entry.designationBasis === DESIGNATION_BASES.MODEL_ESTIMATE)
    || (existing && existing.designation === d && existing.designationBasis === DESIGNATION_BASES.MODEL_ESTIMATE
      && !(entry && entry.designationBasis))
  ) && (isLossDesignation(d) || d === 'Trickle' || d === 'Windfall')) {
    result.designationBasis = DESIGNATION_BASES.MODEL_ESTIMATE;
    delete result.needsLossEvidence;
    return;
  }
  if (isLossDesignation(d)) {
    if (VALID_DESIGNATION_BASES.includes(entry && entry.designationBasis)) {
      result.designationBasis = entry.designationBasis;
    } else if (existing && existing.designation === d && VALID_DESIGNATION_BASES.includes(existing.designationBasis)) {
      result.designationBasis = existing.designationBasis;
    } else {
      result.designationBasis = DESIGNATION_BASES.NO_RECOUPMENT_ANNOUNCED;
    }
    delete result.needsLossEvidence;
  } else {
    delete result.designationBasis;
    if (d && d !== 'TBD') delete result.needsLossEvidence;
  }
}

module.exports = {
  claimRecoupedDate,
  withRssClaimMonth,
  requiresHumanReview,
  BACKFILL_TAG,
  heldReleaseRefusal,
  withoutRecoupmentClaim,
  keepExistingPublicText,
  markSelfReferenced,
  holdCameOnlyFromSelfReference,
  figuresOnlyInVerifiedPass,
  figuresGapFill,
  needsPageCheck,
  holdForBackfill,
  carryHumanReviewHold,
  applyFigureEvidence,
  CONFIDENCE_ORDER,
  cleanNullish,
  VALID_DESIGNATIONS,
  canonicalDesignation,
  meetsConfidenceThreshold,
  hasRecoupedClaim,
  carriesNoFigures,
  addsNothingToReviewedRecord,
  isReviewHold,
  isAutoApplyableClaim,
  isTrustedClaimSource,
  PARTY_CONFIRMED,
  noteRecoupmentReported,
  recoupClaimDesignationAction,
  recoupmentClaimStub,
  buildCommercialEntry,
  stampDesignationBasis,
};
