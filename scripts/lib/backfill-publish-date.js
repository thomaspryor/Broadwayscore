/**
 * publishDate backfill for a review file with no publishDate (BRO-4252).
 *
 * URL digits are usually the publication date, but a compact YYYYMMDD can be an
 * article id (Albany Times Union 'review-20161207.php' while the text said Feb 19,
 * 2025). A real URL date can never be LATER than the publication date, so for the
 * compact (article-id-prone) pattern only, a strict single dateline in the text that
 * is later than the URL date and not after the fetch time replaces it. Text dates
 * earlier than the URL date (a past event or production) never override, and the
 * text is never used when the URL gives nothing. Never falls back to the opening date.
 *
 * @returns {{ date: string, source: string } | null}
 */
const { extractDateFromUrl } = require('./rebuild-helpers');
const { extractSingleDate } = require('./text-single-date');

function resolveBackfillPublishDate(data) {
  const urlDate = extractDateFromUrl(data && data.url);
  if (!urlDate || !urlDate.date) return null;
  if (urlDate.source === 'url-compact' && typeof data.fullText === 'string') {
    const textDate = extractSingleDate(data.fullText);
    if (textDate && textDate > urlDate.date) {
      const fetched = Date.parse(data.textFetchedAt || data.firstSeenAt || '');
      if (Number.isNaN(fetched) || Date.parse(textDate) <= fetched + 86400000) {
        return { date: textDate, source: 'text-over-url-compact' };
      }
    }
  }
  return { date: urlDate.date, source: urlDate.source };
}

/**
 * The rebuild pre-opening pass's effective review date (BRO-4855): the guarded
 * publishDate (an LLM-guessed date is never the sole basis, BRO-4473), else a
 * FULL YYYY-MM-DD resolved from the url (never a bare year or YYYY-MM).
 * Shared by rebuild-all-reviews.js and scoring-delta.js's replay so the two
 * cannot disagree about whether a review "has a usable date".
 *
 * @param {object} data - review record
 * @param {object|null} show - shows.json record
 * @returns {Date|null}
 */
function resolveGuardReviewDate(data, show) {
  const { parseDate } = require('./date-utils');
  const { guardPublishDate } = require('./date-guard');
  if (!data) return null;
  const pd = parseDate(guardPublishDate(data, show).publishDate);
  if (pd && !isNaN(pd.getTime())) return pd;
  const urlDate = data.url ? resolveBackfillPublishDate(data) : null;
  if (urlDate && urlDate.date && /^\d{4}-\d{2}-\d{2}$/.test(urlDate.date)) {
    const parsed = parseDate(urlDate.date);
    if (parsed && !isNaN(parsed.getTime())) return parsed;
  }
  // An undated review can carry a page date refused as outside the run.
  // Give the production guard that evidence, without publishing the date or
  // replacing a stored date that disagrees with it.
  const candidate = data.pageDateCandidate;
  const source = data.pageDateCandidateSource;
  // A page-wide date does not date an individual review on a rolling page
  // or a page that covers multiple productions.
  const rollingPage = /^https?:\/\/(?:www\.)?maratapp\.org\/theater-raves\/?(?:[?#]|$)/i.test(data.url || '');
  if (!data.publishDate && typeof candidate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(candidate)
      && !rollingPage && data.isCombinedReview !== true && data.isMultiShowReview !== true
      && typeof source === 'string' && /^(?:html-|page-)/.test(source)
      && !require('./stale-flag-after-url-correction').isAwaitingUrlCorrectionRefetch(data)) {
    const parsed = new Date(`${candidate}T00:00:00Z`);
    const { earliestShowDate, PRE_WINDOW_DAYS } = require('./date-guard');
    const earliest = earliestShowDate(show);
    const start = earliest && new Date(`${earliest}T00:00:00Z`);
    const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
    if (!isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === candidate
        && parsed.getTime() <= Date.now() + 86400000 && start && !isNaN(start.getTime())
        && (start - parsed > PRE_WINDOW_DAYS * 86400000
          || isWithinPriorRun(parsed, show.priorRuns) || isWithinTourLeg(parsed, show.tourLegs))) return parsed;
  }
  return null;
}

module.exports = { resolveBackfillPublishDate, resolveGuardReviewDate };
