/**
 * Show Score page validation decision for scrape-show-score-audience.js (BRO-262).
 *
 * Deterministic pass first (skipLlm: year-mismatch + short-title partial-match
 * guards). The Gemini heading tiebreaker was rejecting genuinely correct pages
 * (0% success), so it only runs when the page has no JSON-LD name to vouch for
 * it (jsonLdName already passed titlesMatch() in the caller).
 */
const { validatePageMatchesShow } = require('./page-validator');
const { checkPageProductionWindow } = require('./show-score-production-window');
const { subtitleHeadMatch } = require('./show-score-search');

async function checkShowScorePage(html, show, { jsonLdName = null, url = null, allShows = null, validate = validatePageMatchesShow } = {}) {
  // BRO-5866: same title, different production (Safe House 2026 on the 2025
  // St. Ann's page). The title/year checks below can't see it; the review
  // dates can. productionMismatch tells the caller the stored rating came
  // from another production and must go too.
  const window = checkPageProductionWindow(html, show, url);
  if (!window.ok) return { valid: false, productionMismatch: true, reason: window.reason };
  const opts = {
    openingYear: show.openingDate ? new Date(show.openingDate).getFullYear() : null,
    pageType: 'audience-aggregator',
  };
  const deterministic = await validate(html, show.title, { ...opts, skipLlm: true });
  if (deterministic.valid) return { valid: true, reason: deterministic.reason };
  const head = headFallback(deterministic, jsonLdName, show, allShows);
  if (head.valid) return { valid: true, reason: head.reason };
  if (jsonLdName) return { valid: false, reason: deterministic.reason };
  const llm = await validate(html, show.title, opts);
  return { valid: !!llm.valid, reason: llm.reason };
}

/**
 * BRO-9224: Show Score bills "Shuffle Along, Or The Making of ..." as "Shuffle
 * Along", which the deterministic heading check refuses. Shared by discovery and
 * scrape: turns a failed heading check into a pass when the page's JSON-LD name
 * is the title head (subtitleHeadMatch). Only overrides a pure wording
 * rejection; year, category and sibling rejections say "different show or
 * production", not "different wording".
 * @param {{valid:boolean, reason:string}} result  validatePageMatchesShow result
 */
function headFallback(result, jsonLdName, show, allShows) {
  if (!result || result.valid) return result;
  // Only a wording rejection (page-validator's "no match" / "don't match").
  // Year, category, containing-title sibling and partial-match rejections stand.
  const reason = result.reason || '';
  if (!/^no match: headings |^headings .* don't match /.test(reason)) return result;
  const head = subtitleHeadMatch(jsonLdName, show, allShows);
  if (!head) return result;
  return { valid: true, headMatch: true, reason: `page names title head "${head}" (heading check said: ${result.reason})` };
}

module.exports = { checkShowScorePage, headFallback };
