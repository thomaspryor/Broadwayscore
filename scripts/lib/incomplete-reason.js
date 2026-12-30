/**
 * Classify WHY a review is incomplete.
 *
 * Separate module to avoid linter conflicts with content-quality.js.
 * Uses detectPaywall from content-quality.js for paywall text detection.
 */

const { detectPaywall, TRUNCATION_SIGNALS, assessTextQuality } = require('./content-quality');
const { effectiveFailureReason } = require('./failed-fetch-policy');

// Known hard-paywall domains where incomplete content is almost certainly paywall-truncated.
const KNOWN_PAYWALL_DOMAINS = new Set([
  'wsj.com',
  'ft.com',
  'newyorker.com',
  'thetimes.co.uk',
  'telegraph.co.uk',
]);

// Timestamp fields the manual-clear tooling has written over time (BRO-2890).
const MANUAL_VERIFY_TS_FIELDS = [
  'manualVerifiedAt', 'manualClearedAt', 'manualClearAt', 'manualVerificationDate', 'contentVerifiedAt',
];
// Reasons written by collectors, not derivable here; a human verification never erases them.
const COLLECTOR_REASONS = new Set(['multi_show_section_not_found', 'non_review']);

// Date-only strings ('2026-09-09') count as end of that UTC day.
function parseVerifyTs(v) {
  if (!v) return NaN;
  const t = Date.parse(v);
  if (Number.isNaN(t)) return NaN;
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? t + 86399999 : t;
}

/**
 * True when the review's stored text was fetched AFTER the failed-fetch entry's last failure, so that failure
 * describes an older attempt, not the text on file (BRO-9091). Missing or unparseable timestamps return false
 * (keep the failure), so a ledger entry is only ignored on positive evidence.
 */
function failureSupersededByFetch(review, failedFetchEntry) {
  if (!review || !failedFetchEntry) return false;
  const fetched = Date.parse(review.textFetchedAt || '');
  const failed = Date.parse(failedFetchEntry.lastFailedAt || '');
  return !Number.isNaN(fetched) && !Number.isNaN(failed) && fetched > failed;
}

/**
 * BRO-10319: a junk page logged BEFORE the stored text was fetched says nothing about that text. Three
 * Stage notices (Birdland, Linda, Simon Callow's Christmas Carol) stayed off the site because an October
 * junk fetch outranked the good text fetched in November. The text must still pass the junk checks itself: this label
 * is what keeps junk away from the scorer.
 */
const MIN_REPLACED_WORDS = 100;
function garbageReplacedByGoodText(review, failedFetchEntry) {
  if (!failureSupersededByFetch(review, failedFetchEntry)) return false;
  const text = typeof review.fullText === 'string' ? review.fullText : '';
  if (text.trim().split(/\s+/).length < MIN_REPLACED_WORDS) return false;
  if (!review.showId) return false; // no show to check the text against
  // 'valid' alone allows one serious issue (another show's article, a page that is not about theater), so ask for none.
  // Review files carry no title, and the bare id ("posh-west-end-2012") never appears in a review.
  const title = review.showId.replace(/-(?:19|20)\d\d$/, '').replace(/-(?:off-west-end|off-broadway|broadway|west-end|regional|tour)$/, '').replace(/-/g, ' ');
  if (!title) return false;
  // A one-word title is also found inside other words ("home" in "homes"), so it must stand alone with a capital.
  if (!title.includes(' ') && !new RegExp(`\\b(?:${title[0].toUpperCase()}${title.slice(1)}|${title.toUpperCase()})\\b`).test(text)) return false;
  const { quality, issues } = assessTextQuality(text, review.showId, title, { url: review.url, publishDate: review.publishDate });
  return quality === 'valid' && issues.length === 0;
}

/**
 * True when review.manuallyVerified is set AND the newest manual timestamp is at
 * or after textFetchedAt (a missing textFetchedAt counts as older). BRO-2890.
 */
function isManuallyVerifiedAfterFetch(review) {
  if (!review || review.manuallyVerified !== true) return false;
  const stamps = MANUAL_VERIFY_TS_FIELDS.map(f => parseVerifyTs(review[f])).filter(t => !Number.isNaN(t));
  if (!stamps.length) return false;
  const verified = Math.max(...stamps);
  const fetched = review.textFetchedAt ? Date.parse(review.textFetchedAt) : NaN;
  return Number.isNaN(fetched) || verified >= fetched;
}

/**
 * Classify WHY a review is incomplete.
 *
 * @param {Object} review - Review data object from the JSON file
 * @param {Object|null} failedFetchEntry - Entry from failed-fetches.json, or null
 * @returns {{ incompleteReason: string, incompleteDetail: string } | null}
 *   Returns null if contentTier is 'complete'.
 */
function classifyIncompleteReason(review, failedFetchEntry) {
  // BRO-2890: a manual verification newer than the last fetch is durable: do not
  // re-stamp a machine reason over it. Real wrong-content flags, dead URLs and
  // content mismatches still surface, and collector-written reasons are kept.
  const ffReason = failedFetchEntry?.failureReason;
  if (isManuallyVerifiedAfterFetch(review)
    && !review.wrongShow && !review.wrongProduction
    && ffReason !== 'url_content_mismatch' && ffReason !== 'url_dead_404' && ffReason !== 'url_dead_410') {
    return COLLECTOR_REASONS.has(review.incompleteReason)
      ? { incompleteReason: review.incompleteReason, incompleteDetail: review.incompleteDetail || '' }
      : null;
  }

  const tier = review.contentTier;
  // url_content_mismatch can occur even on previously-complete reviews (CDN misroutes, content swaps).
  // Always surface it regardless of contentTier so Browserbase escalation fires on next run.
  // BRO-9091: but only when that mismatch is NEWER than the stored text. Writers that heal a file outside the
  // collector (ingest-review-from-url, gap recovery, subscriber sessions) leave its failed-fetches.json entry
  // behind, so a mismatch logged before a later successful fetch re-stamped every rebuild on a complete, scored
  // review (Maria Stuarda Bachtrack: failed 15:36, fetched 22:22, re-stamped 22:27; 649 such files corpus-wide).
  if (tier === 'complete' && (failedFetchEntry?.failureReason !== 'url_content_mismatch'
    || failureSupersededByFetch(review, failedFetchEntry))) return null;

  const hasUrl = !!review.url;
  // A failed fetch never sets fetchMethod/textFetchedAt but does stamp a retry
  // time; without it a just-failed file read as "never scraped" (BRO-6585).
  const hasFetchHistory = !!(review.fetchMethod || review.textFetchedAt || review.fetchRetryAfter || review.fetchPrePubFailures);
  const fullText = review.fullText || '';
  const failureReason = failedFetchEntry ? effectiveFailureReason(failedFetchEntry) : undefined;

  // Priority 1: Wrong content
  // A wrongShow flag a person cleared (wrongShowExplicitlyCleared) is not wrong
  // content; stamping it kept hand-cleared reviews out of scoring (BRO-4317).
  // Lazy require: review-guards loads a large dependency graph.
  const wrongShowLive = review.wrongShow && !require('./review-guards').wrongShowExplicitlyCleared(review);
  if (wrongShowLive || review.wrongProduction) {
    const detail = review.wrongProductionReason
      || review.wrongShowReason
      || review.contentMismatchNote
      || (review.wrongProduction ? 'Wrong production' : 'Wrong show');
    return { incompleteReason: 'wrong_content', incompleteDetail: detail };
  }

  // Priority 1.5 (BRO-7171 Stage 4): a valid terminal record. The collector
  // skips 'permanently_unavailable' (collect-review-texts.js). Recency is
  // enforced when the record is written and by the gap classifier.
  // Never over a garbage fetch: scraper_garbage is what keeps the garbage
  // fullText away from the scorer (is-scoreable.js).
  if (failureReason !== 'garbage_content' && require('./gap-terminal').validateTerminal(review).valid) {
    return { incompleteReason: 'permanently_unavailable', incompleteDetail: review.textUnrecoverable.reason };
  }

  // Priority 2: URL dead
  if (failureReason === 'url_dead_404' || failureReason === 'url_dead_410') {
    return {
      incompleteReason: 'url_dead',
      incompleteDetail: `${failureReason} (${failedFetchEntry.failureCount} attempts)`
    };
  }

  // Priority 3: Scraper garbage (but reclassify as paywall if garbage reason mentions paywall)
  if (failureReason === 'garbage_content' && !garbageReplacedByGoodText(review, failedFetchEntry)) {
    const garbageDetail = failedFetchEntry.garbageReason || 'Unknown garbage';
    if (/paywall|subscribe|login|sign.in|members?\s+only/i.test(garbageDetail)) {
      return { incompleteReason: 'paywall', incompleteDetail: `Garbage classified as paywall: ${garbageDetail}` };
    }
    // Also check if the URL is a known paywall domain
    const ffUrl = failedFetchEntry.url || review.url;
    if (ffUrl) {
      try {
        const hostname = new URL(ffUrl).hostname;
        for (const domain of KNOWN_PAYWALL_DOMAINS) {
          if (hostname === domain || hostname.endsWith('.' + domain)) {
            return { incompleteReason: 'paywall', incompleteDetail: `Garbage from paywall domain: ${domain}` };
          }
        }
      } catch (e) { /* malformed URL */ }
    }
    return { incompleteReason: 'scraper_garbage', incompleteDetail: garbageDetail };
  }

  // Priority 3.5: URL content mismatch (server served wrong page — Browserbase escalation on next run)
  if (failureReason === 'url_content_mismatch') {
    const detail = failedFetchEntry?.mismatchReason || 'Content did not mention show';
    return { incompleteReason: 'url_content_mismatch', incompleteDetail: detail };
  }

  // Priority 4: No URL
  if (!hasUrl) {
    return { incompleteReason: 'no_url', incompleteDetail: 'No URL on review file' };
  }

  // Priority 4.5: the needed route (Browserbase) was never tried because a
  // session cap was spent (BRO-5222). Retried on a later day, never "blocked".
  if (failureReason === 'route_not_attempted_cap') {
    return {
      incompleteReason: 'route_capped',
      incompleteDetail: `Browserbase not attempted: ${failedFetchEntry.routeCapped || 'session'} cap reached`
    };
  }

  // Priority 5: Scraper timeout
  if (failureReason === 'all_tiers_timeout') {
    return {
      incompleteReason: 'scraper_timeout',
      incompleteDetail: `${failedFetchEntry.failureCount} timeout attempts`
    };
  }

  // Our own code threw (BRO-5933): not the site's doing.
  if (failureReason === 'code_error') {
    return {
      incompleteReason: 'code_error',
      incompleteDetail: `collector exception (${failedFetchEntry.codeErrorDeferrals || 1} deferrals)`
    };
  }

  // Priority 6: Bot blocked / fetch error
  if (failureReason === 'all_tiers_failed' || failureReason === 'fetch_error') {
    return {
      incompleteReason: 'bot_blocked',
      incompleteDetail: `${failureReason} (${failedFetchEntry.failureCount} attempts)`
    };
  }

  // Priority 7: Paywall (multi-layered detection)
  // Layer A: Known hard-paywall domain
  try {
    const hostname = new URL(review.url).hostname;
    for (const domain of KNOWN_PAYWALL_DOMAINS) {
      if (hostname === domain || hostname.endsWith('.' + domain)) {
        if (tier === 'truncated' || tier === 'excerpt' || tier === 'stub' || !tier) {
          return {
            incompleteReason: 'paywall',
            incompleteDetail: `Known paywall domain: ${domain}`
          };
        }
      }
    }
  } catch (e) { /* malformed URL */ }
  // Layer A.5: Bot-detection stubs embedded in partial review text — NOT a subscriber paywall.
  // These stubs appear at 90-95% of the file (after real article prose), past the normal
  // severe-truncation scan window. Requires CAPTCHA-solving tier (Browserbase), NOT Archive.org.
  // Check both truncationSignals (populated after classifyContentTier) AND fullText directly
  // (fallback when rebuild hasn't yet propagated signals into the data object).
  const truncSignalsEarly = review.truncationSignals || [];
  const hasNytBotStub = truncSignalsEarly.includes('nyt_bot_stub') ||
    (fullText && TRUNCATION_SIGNALS.severeAnywhere &&
      TRUNCATION_SIGNALS.severeAnywhere.some(p => p.test(fullText)));
  if (hasNytBotStub) {
    return {
      incompleteReason: 'bot_blocked',
      incompleteDetail: 'NYT bot-detection JS-loader stub detected in review text'
    };
  }
  // Layer A.6: WSJ paywall CTA before 90% of text — article cut off at subscription wall.
  // At ≥90% the CTA is footer chrome on a complete review; before 90% = genuine truncation.
  const hasWsjPaywallCta = truncSignalsEarly.includes('wsj_paywall_cta') ||
    (fullText && (() => {
      const wsjPat = /reading\s+your\s+article\s+with\s*a?\s+WSJ\s+(?:membership|subscription)/i;
      const m = wsjPat.exec(fullText);
      return m && m.index < fullText.length * 0.9;
    })());
  if (hasWsjPaywallCta) {
    return {
      incompleteReason: 'bot_blocked',
      incompleteDetail: 'WSJ paywall CTA before 90% of text — article truncated at subscription wall'
    };
  }
  // Layer B: Explicit paywall signals in text
  if (fullText) {
    const paywallCheck = detectPaywall(fullText);
    if (paywallCheck.detected) {
      return {
        incompleteReason: 'paywall',
        incompleteDetail: `Paywall text detected: ${paywallCheck.match}`
      };
    }
  }
  // Layer C: Truncation signals
  const truncSignals = truncSignalsEarly; // same reference; declared in A.5
  if (truncSignals.includes('paywall_or_login_prompt')) {
    return {
      incompleteReason: 'paywall',
      incompleteDetail: 'Truncation signal: paywall_or_login_prompt'
    };
  }

  // Priority 8: Roundup article
  if (review.isRoundupArticle && tier !== 'complete') {
    return {
      incompleteReason: 'roundup_only',
      incompleteDetail: 'Content is a multi-show roundup article'
    };
  }

  // Priority 9: Partial text (fetched but incomplete, non-paywall)
  if (hasFetchHistory && (tier === 'truncated' || tier === 'excerpt' || tier === 'stub')) {
    const wordCount = review.wordCount || 0;
    return {
      incompleteReason: 'partial_text',
      incompleteDetail: `Fetched via ${review.fetchMethod || 'unknown'}, ${wordCount} words, tier: ${tier}`
    };
  }

  // Priority 10: Not attempted
  if (!hasFetchHistory && !failedFetchEntry) {
    return {
      incompleteReason: 'not_attempted',
      incompleteDetail: hasUrl ? 'Has URL but never scraped' : 'No URL and never scraped'
    };
  }

  // Fallback
  return {
    incompleteReason: 'unknown',
    incompleteDetail: `tier=${tier}, fetchMethod=${review.fetchMethod || 'none'}, failureReason=${failureReason || 'none'}`
  };
}

/**
 * Set or remove incompleteReason/incompleteDetail on `review` from
 * classifyIncompleteReason, the way rebuild-all-reviews.js re-derives them: a
 * null result removes a reason left on the file (BRO-5261 retro-review of
 * BRO-2241: the collector kept a stale reason the classifier had just dropped).
 * Mutates `review`.
 * @returns {{ incompleteReason: string, incompleteDetail: string } | null}
 */
function applyIncompleteReason(review, failedFetchEntry) {
  const result = classifyIncompleteReason(review, failedFetchEntry);
  if (result) {
    review.incompleteReason = result.incompleteReason;
    review.incompleteDetail = result.incompleteDetail;
  } else {
    delete review.incompleteReason;
    delete review.incompleteDetail;
  }
  return result;
}

module.exports = {
  isManuallyVerifiedAfterFetch,
  failureSupersededByFetch,
  classifyIncompleteReason,
  applyIncompleteReason,
  KNOWN_PAYWALL_DOMAINS,
};
