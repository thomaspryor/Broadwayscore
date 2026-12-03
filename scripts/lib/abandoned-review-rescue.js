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
const { textMentionsTitle, textMentionsShortTitle } = require('./show-title-variants');

// An aggregator listed this record under the show (its excerpt or roundup link was stored for this show).
const AGGREGATOR_FIELDS = ['dtliExcerpt', 'dtliUrl', 'bwwExcerpt', 'bwwRoundupUrl', 'showScoreExcerpt', 'theatreReviewsExcerpt',
  'theStageExcerpt', 'westEndTheatreExcerpt', 'lboRoundupExcerpt', 'nycTheatreExcerpt', 'stagedoorExcerpt'];
// Discovery sources that read the review off the show's own aggregator page (not a search result).
const AGGREGATOR_SOURCES = new Set(['show-score', 'show-score-playwright', 'showscore-roundup', 'theatre-record', 'playbill-verdict',
  'playbill-roundup', 'bww-roundup', 'bww-reviews', 'dtli', 'westendtheatre', 'lbo-individual', 'lbo-roundup', 'theatre-reviews',
  'theatre-reviews-roundup', 'nyc-theatre', 'thestage-roundup', 'stagedoor']);
// Stored text that, when it names the show, ties the record to it. Never wrongFullText/garbageFullText.
const TEXT_FIELDS = ['fullText', 'outletHeadline', 'showIdentityHeadline', 'headline', 'title', 'metaExcerpt'];

/**
 * Stored evidence that this record is a review of THIS show, or null. URL words never count.
 * @returns {string|null} what the evidence is ('manual', 'aggregator:<field|source>', 'text:<field>', 'page-title')
 */
function showEvidence(data, show) {
  if (!data || !show) return null;
  if (data.ingestOrigin === 'manual') return 'manual';
  for (const f of AGGREGATOR_FIELDS) if (typeof data[f] === 'string' && data[f].trim()) return `aggregator:${f}`;
  for (const src of [data.source, ...(Array.isArray(data.sources) ? data.sources : [])]) {
    if (AGGREGATOR_SOURCES.has(src)) return `aggregator:${src}`;
  }
  for (const f of TEXT_FIELDS) {
    const t = data[f];
    if (typeof t === 'string' && t && (textMentionsTitle(t, show.title) || textMentionsShortTitle(t, show.title, 1))) return `text:${f}`;
  }
  // The fetch saw the page's <title> name the show even though the body did not (content-quality.js).
  if (typeof data.incompleteDetail === 'string' && /\btitleMatch=true\b/.test(data.incompleteDetail)) return 'page-title';
  return null;
}

const EXCLUDED_FLAGS = ['isNonReview', 'isNotReview', 'nonReviewFlag', 'isRoundupArticle', 'wrongShow', 'wrongProduction', 'fabricatedEntry', 'duplicateOf'];

/**
 * @param {object} p
 * @param {object} p.row        coverage-holes A row ({file, show, outletId, recent, bucket})
 * @param {object} p.data       the review-text record
 * @param {object} p.show       shows.json entry
 * @param {number|null} p.tier  outlet tier
 * @param {Set<string>} p.countedOutlets outlet ids that already have a published review for this show
 * @returns {null|{reason: string}} null when it is a rescue candidate, else why not
 */
function candidate({ row, data, show, tier, countedOutlets }) {
  if (!row || !data || !show) return { reason: 'missing' };
  if (!row.recent) return { reason: 'not-recent' };
  if (!RETRYABLE_BUCKETS.includes(row.bucket)) return { reason: `bucket:${row.bucket}` };
  if (!data.url) return { reason: 'no-url' };
  if (tier != null && tier < MIN_TIER) return { reason: 'tier-1-2-has-own-sweep' };
  if (countedOutlets && countedOutlets.has(row.outletId)) return { reason: 'outlet-already-counted' };
  if (EXCLUDED_FLAGS.some((flag) => data[flag])) return { reason: 'excluded-record' };
  const headline = [data.title, data.headline].filter((v) => typeof v === 'string').join(' ');
  if (/\b(?:reviews?\s+(?:index|archive|directory)|(?:index|archive|directory)\s+of\s+(?:film\s+)?reviews|link\s+card)\b/i.test(headline)) return { reason: 'index-or-link-card' };
  const outlet = String(data.outlet || row.outletId || '').trim();
  const critic = String(data.criticName || '').trim();
  const hasByline = critic && !/^(unknown|anonymous|n\/?a)$/i.test(critic);
  const dated = typeof data.publishDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.publishDate) && Number.isFinite(toDateMs(data.publishDate));
  if (!outlet || (!(hasByline && dated) && data.ingestOrigin !== 'manual')) return { reason: 'insufficient-evidence' };
  if (!showEvidence(data, show)) return { reason: 'no-show-evidence' };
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
