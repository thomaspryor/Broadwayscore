'use strict';
/**
 * abandoned-review-rescue.js (BRO-7131) — the decisions behind scripts/rescue-abandoned-reviews.js.
 *
 * audit-coverage-holes.js counts class A ("found, but no usable text"): a review URL the pipeline found whose fetch
 * failed until the retry budget abandoned it for good (fetchDiscoveryAbandoned). Its header said those rows heal on
 * their own. They did not: nothing ever retried an abandoned file, and the T1 silent-gap sweep only covers tier 1-2
 * outlets. November 2026 found real reviews stuck this way on London openings (Bachtrack's Tosca, Medea and Parsifal;
 * a block page or a JS shell recorded as url_content_mismatch).
 *
 * Candidate selection uses stored record evidence and exclusion verdicts, never URL words (BRO-8696: a URL slug
 * with the show's words and "review" let a Google News link card and a film's Letterboxd reviews index through, and
 * each became a worker card). A record must carry stored evidence that it belongs to THIS show (showEvidence()):
 * a person sourced it, an aggregator listed it under the show, stored text names the show, or the fetcher recorded
 * that the page's own HTML <title> named it (content-quality.js titleMatch=true: a paywall or JS shell whose body
 * is empty, which is exactly the real review this rescue exists for: Bachtrack's Adriana Mater and Tosca). A search hit with no
 * such evidence (Bachtrack site search filed other operas under Tosca) is never retried or escalated.
 *   1. candidate()   a recent show's A row with a retryable failure, stored show evidence and a byline+date,
 *                    excluding known non-reviews and outlets already counted
 *   2. decide()      retry it through ingest-urls.yml (which bypasses the abandonment gate) at most MAX_ATTEMPTS
 *                    times, RETRY_SPACING_DAYS apart; after that, escalate to a worker card (some sites only serve a
 *                    machine outside GitHub: make-html-handoff-plan.js), never drop it silently
 *   3. the ledger    data/audit/abandoned-review-rescue.json records attempts per show/file (public data: show ids, file
 *                    names and URLs only, never review text)
 * Pure: no fs, no network. The runner and the test share these functions.
 */

const RETRYABLE_BUCKETS = ['url_content_mismatch', 'scraper_timeout', 'scraper_garbage', 'bot_blocked', 'route_capped'];
const MAX_ATTEMPTS = 2;
// A block page or JS shell comes back the same from the same scraper chain: one retry, then a worker.
const SINGLE_RETRY_BUCKETS = new Set(['url_content_mismatch', 'bot_blocked']);
function maxAttemptsFor(bucket) { return SINGLE_RETRY_BUCKETS.has(bucket) ? 1 : MAX_ATTEMPTS; }
const RETRY_SPACING_DAYS = 3;
const MIN_TIER = 3; // tier 1-2 belong to audit-t1-silent-gaps.js, which already recovers and alerts

const { toDateMs } = require('./date-utils');
const { textMentionsTitle, textMentionsShortTitle, buildShowTitleVariants, normalizeForMention, findVariantSpans } = require('./show-title-variants');

// An aggregator listed this record under the show (its excerpt or roundup link was stored for this show).
const AGGREGATOR_FIELDS = ['dtliExcerpt', 'dtliUrl', 'bwwExcerpt', 'bwwRoundupUrl', 'showScoreExcerpt', 'theatreReviewsExcerpt',
  'theStageExcerpt', 'westEndTheatreExcerpt', 'lboRoundupExcerpt', 'nycTheatreExcerpt', 'stagedoorExcerpt'];
// Discovery sources that read the review off the show's own aggregator page (not a search result). Checked against
// the `source` values in review-texts, 2026-12-03.
const AGGREGATOR_SOURCES = new Set(['show-score', 'show-score-playwright', 'showscore-roundup', 'theatre-record', 'playbill-verdict',
  'playbill-roundup', 'bww-roundup', 'bww-reviews', 'dtli', 'westendtheatre', 'lbo-individual', 'lbo-roundup', 'theatre-reviews',
  'theatre-reviews-roundup', 'nyc-theatre', 'thestage-roundup', 'stagedoor']);
// Stored headlines that, when they name the show, tie the record to it. Never wrongFullText/garbageFullText.
const HEADLINE_FIELDS = ['outletHeadline', 'showIdentityHeadline', 'headline', 'title'];
// Index pages, film review lists and link cards, whatever show they name ("Reviews of Wuthering Heights (2026) • Letterboxd").
const NON_REVIEW_HEADLINE_RE = /\b(?:reviews?\s+(?:index|archive|directory)|(?:index|archive|directory)\s+of\s+(?:film\s+)?reviews|link\s+card|reviews,\s+film\s+\+\s+cast)\b|^\W*reviews\s+of\b/i;

/** How many times `text` names the show (the most-mentioned title variant of 4+ chars). */
function titleMentions(text, title) {
  if (typeof text !== 'string' || !text) return 0;
  const norm = normalizeForMention(text);
  let best = 0;
  for (const v of buildShowTitleVariants(title)) if (v.length >= 4) best = Math.max(best, findVariantSpans(norm, v).length);
  return best;
}

// Generic core titles such as "One Day" are unsafe in body prose or mid-headline ("Just For One Day").
// Accept them only at the start of a headline, and only after removing a production-type suffix.
function namesShow(t, show) {
  if (typeof t !== 'string' || !t.trim()) return false;
  if (textMentionsTitle(t, show.title) || textMentionsShortTitle(t, show.title, 1)) return true;
  const title = String(show.title || '');
  const core = title.replace(/\s*[-–—:]\s*(?:the\s+)?(?:new\s+)?(?:musical|play|opera)\s*$/i, '');
  if (core === title) return false;
  const normalizedCore = normalizeForMention(core);
  const normalizedText = normalizeForMention(t);
  return normalizedCore.length >= 4 && (normalizedText === normalizedCore || normalizedText.startsWith(`${normalizedCore} `));
}

/**
 * Stored evidence that this record is a review of THIS show, or null. URL words never count.
 * @param {object} data review-text record
 * @param {object} show shows.json entry
 * @param {object} [fetchFailure] its failed-fetches.json entry (holds the fetched page's <title> as htmlTitle)
 * @returns {string|null} 'manual', 'aggregator:<field|source>', 'text:<field>' or 'page-title'
 */
function showEvidence(data, show, fetchFailure) {
  if (!data || !show) return null;
  if (data.ingestOrigin === 'manual') return 'manual';
  for (const f of AGGREGATOR_FIELDS) if (typeof data[f] === 'string' && data[f].trim()) return `aggregator:${f}`;
  for (const src of [data.source, ...(Array.isArray(data.sources) ? data.sources : [])]) {
    if (AGGREGATOR_SOURCES.has(src)) return `aggregator:${src}`;
  }
  for (const f of HEADLINE_FIELDS) if (namesShow(data[f], show) && !NON_REVIEW_HEADLINE_RE.test(data[f])) return `text:${f}`;
  // A body counts only when it names the show at least twice, never one passing mention. Title variants only: the
  // collector's mention count also counts showId words ("national", "opera"), so a Figaro review passed it for Tosca.
  if (titleMentions(data.fullText, show.title) >= 2) return 'text:fullText';
  // The fetched page's own <title>: "A village hall Tosca at English National Opera | Bachtrack" for a paywall shell.
  // Never the titleMatch=true diagnostic in incompleteDetail: it is a substring test on any showId word, and the
  // Bachtrack Figaro page filed under Tosca carried it too.
  const htmlTitle = fetchFailure && fetchFailure.htmlTitle;
  if (namesShow(htmlTitle, show) && !NON_REVIEW_HEADLINE_RE.test(htmlTitle)) return 'page-title';
  return null;
}

// A wrongProduction a person overrode is not an exclusion (coverage-holes.js isConfirmedWrongProduction).
const EXCLUDED_FLAGS = ['isNonReview', 'isNotReview', 'nonReviewFlag', 'isRoundupArticle', 'wrongShow', 'fabricatedEntry', 'duplicateOf'];
const wrongProductionStands = (d) => !!d.wrongProduction && !(d.wrongProductionManualClear || d.wrongProductionOverride);

/**
 * @param {object} p
 * @param {object} p.row        coverage-holes A row ({file, show, outletId, recent, bucket})
 * @param {object} p.data       the review-text record
 * @param {object} p.show       shows.json entry
 * @param {number|null} p.tier  outlet tier
 * @param {Set<string>} p.countedOutlets outlet ids that already have a published review for this show
 * @param {object} [p.fetchFailure] the file's failed-fetches.json entry
 * @returns {null|{reason: string}} null when it is a rescue candidate, else why not
 */
function candidate({ row, data, show, tier, countedOutlets, fetchFailure }) {
  if (!row || !data || !show) return { reason: 'missing' };
  if (!row.recent) return { reason: 'not-recent' };
  if (!RETRYABLE_BUCKETS.includes(row.bucket)) return { reason: `bucket:${row.bucket}` };
  if (!data.url) return { reason: 'no-url' };
  if (tier != null && tier < MIN_TIER) return { reason: 'tier-1-2-has-own-sweep' };
  if (countedOutlets && countedOutlets.has(row.outletId)) return { reason: 'outlet-already-counted' };
  if (EXCLUDED_FLAGS.some((flag) => data[flag]) || wrongProductionStands(data)) return { reason: 'excluded-record' };
  if ([data.title, data.headline, data.outletHeadline].some((v) => typeof v === 'string' && NON_REVIEW_HEADLINE_RE.test(v))) return { reason: 'index-or-link-card' };
  const evidence = showEvidence(data, show, fetchFailure);
  if (!evidence) return { reason: 'no-show-evidence' };
  const outlet = String(data.outlet || row.outletId || '').trim();
  const critic = String(data.criticName || '').trim();
  const hasByline = critic && !/^(unknown|anonymous|staff writer|n\/?a)$/i.test(critic);
  const dated = typeof data.publishDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.publishDate) && Number.isFinite(toDateMs(data.publishDate));
  // A byline and date are not needed when a person sourced it or an aggregator stored an excerpt of it. A bare source
  // tag is not enough: Benjamin Button's publictheater.org production page carried a playbill-verdict tag, no byline.
  const strong = evidence === 'manual' || AGGREGATOR_FIELDS.some((f) => evidence === `aggregator:${f}`);
  if (!outlet || (!(hasByline && dated) && !strong)) return { reason: 'insufficient-evidence' };
  return null;
}

/**
 * @param {object|undefined} entry ledger entry for this file ({attempts, lastAttemptAt, escalatedAt})
 * @param {number} now ms
 * @param {string} [bucket] the row's failure bucket (block-page buckets get one retry)
 * @returns {'retry'|'wait'|'escalate'|'escalated'}
 */
function decide(entry, now, bucket) {
  const attempts = (entry && entry.attempts) || 0;
  if (attempts >= maxAttemptsFor(bucket)) return entry && entry.escalatedAt ? 'escalated' : 'escalate';
  const last = toDateMs((entry && entry.lastAttemptAt) || '');
  if (Number.isFinite(last) && now - last < RETRY_SPACING_DAYS * 864e5) return 'wait';
  return 'retry';
}

function recordAttempt(ledger, key, meta, now) {
  const prev = ledger[key] || { attempts: 0 };
  ledger[key] = { ...prev, ...meta, attempts: prev.attempts + 1, lastAttemptAt: new Date(now).toISOString() };
  return ledger[key];
}

module.exports = { RETRYABLE_BUCKETS, MAX_ATTEMPTS, maxAttemptsFor, RETRY_SPACING_DAYS, MIN_TIER, showEvidence, candidate, decide, recordAttempt };
