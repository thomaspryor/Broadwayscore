/**
 * What the diagnosis step needs to judge a report about an AUDIENCE rating (BRO-10023).
 *
 * On 2026-12-28 a reader said Suffs showed its off-Broadway run's Show Score reviews and Marjorie
 * Prime far too few. Both were right. The diagnosis compared the count with critic reviews, or added
 * up other audience sites, and answered "not a bug, high confidence". It could not know better: the
 * prompt held our stored number but nothing on where it came from or when it was last read.
 *
 * Pure: callers pass the loaded data.
 */
'use strict';

const { findScorelessClosedShows, findUnsettledClosedRatings } = require('./showscore-gap-detector');

const SHOW_SCORE_RE = /\bshow[\s-]?scores?\b/i;
const SITE_NOT_OUR_SCORE = [
  /\bshow-score\b|\bshow-?score\.com\b/i,
  /\bshow\s?score\s+(?:audience\s+|member\s+|user\s+)?(?:reviews?|ratings?)\b/i,
  /\b(?:reviews?|ratings?)\s+(?:on|from|at)\s+show\s?score\b/i,
  /\b(?:\d{1,3},\d{3}|\d{2,})\+?\s+(?:(?!critic)\w+\s+)?(?:reviews?|ratings?)\b/i,
];
const OTHER_SOURCE_RE = /\b(?:mezzanine|theatr|seatplan|broadway\.com|audience (?:review|rating|score|grade)s?)\b/i;

// Show Score lists New York and London productions; tours and regional runs have no page to find.
const HAS_PAGES = new Set(['broadway', 'off-broadway', 'west-end', 'off-west-end']);

/** Is the report about audience ratings, and which site? "show score" also means our own score, so the wording must point at the site or at a pile of member reviews. "Show score of 100 does not match the critic reviews" is about ours. */
function audienceSourceNamed(message) {
  const text = String(message || '');
  if (SHOW_SCORE_RE.test(text) && SITE_NOT_OUR_SCORE.some((re) => re.test(text))) return 'showScore';
  return OTHER_SOURCE_RE.test(text) ? 'other' : null;
}

/**
 * One line of facts per production about its Show Score rating, plus whether that state is suspect.
 * @returns {{showId: string, text: string, suspect: boolean}[]}
 */
function showScoreEvidence(showIds, { shows, urls, buzz, now = Date.now(), correctedAt = {} }) {
  const missing = findScorelessClosedShows(shows, urls, buzz, now);
  const stale = findUnsettledClosedRatings(shows, urls, buzz, now, correctedAt);
  const missingIds = new Set(missing.map((h) => h.id));
  const staleIds = new Set(stale.map((h) => h.id));
  const category = new Map((shows || []).map((s) => [s.id, s.category]));
  return (showIds || []).map((id) => {
    const url = (urls && urls[id]) || null;
    const stored = buzz && buzz[id] && buzz[id].sources && buzz[id].sources.showScore;
    const parts = [`${id}: Show Score page on file: ${url || 'none'}`];
    parts.push(stored ? `we show ${stored.score}% from ${stored.reviewCount} ratings, last read ${stored.lastUpdated || 'on an unknown date (old)'}` : 'we show no Show Score rating');
    const rec = (buzz && buzz[id]) || {};
    // The scraper has seen the page and it has no ratings yet, or is still London's.
    const nothingToRead = !!(rec.showScoreNoRatingsAt || rec.showScoreUkPageAt);
    if (missingIds.has(id)) parts.push(`SUSPECT: it has its own page but no rating (${missing.length} closed shows are in this state)`);
    else if (staleIds.has(id)) parts.push(`SUSPECT: the rating was never read again after the run ended or its page was corrected (${stale.length} closed shows are in this state), so it may be too low or a sibling production's`);
    else if (!stored && !nothingToRead && HAS_PAGES.has(category.get(id))) parts.push(url ? 'SUSPECT: it has a page but no rating' : 'SUSPECT: no page was ever found for it');
    return { showId: id, text: parts.join('; '), suspect: /SUSPECT/.test(parts.join(' ')) };
  });
}

/** The prompt section, or '' when the report is not about Show Score. */
function audiencePromptSection(message, evidence) {
  if (audienceSourceNamed(message) !== 'showScore' || !evidence.length) return '';
  return `## Show Score audience ratings
This report is about the audience ratings we take from show-score.com (audienceBuzz.sources.showScore), a separate site from critic reviews, Mezzanine and Theatr.
${evidence.map((e) => `- ${e.text}`).join('\n')}
Judge ONLY the Show Score number. Never answer it with critic review counts, and never add other audience sites together to reach the reader's number. A reader who quotes a count is reading show-score.com today; our number can be old. If a production is marked SUSPECT, or the reader's count is well above ours, this is a data bug (fixType "data"), not "not-a-bug".`;
}

/**
 * The model may still answer "not a bug". When our own records say the rating is missing or was never
 * re-read, that verdict is not allowed to stand. Returns the diagnosis, corrected when needed.
 */
function applyAudienceFloor(diagnosis, message, evidence) {
  const suspects = (evidence || []).filter((e) => e.suspect);
  if (!diagnosis || diagnosis.fixType !== 'not-a-bug' || audienceSourceNamed(message) !== 'showScore' || !suspects.length) return diagnosis;
  return {
    ...diagnosis,
    fixType: 'data',
    confidence: 'low',
    summary: 'The Show Score audience rating we hold is missing or out of date, so the report is probably right',
    whatsHappening: `Our own records show the Show Score rating needs reading again. ${suspects.map((e) => e.text).join('. ')}`,
    proposedFix: `Read the Show Score page again: dispatch update-show-score.yml with shows=${suspects.map((e) => e.showId).join(',')} and skip_fresh_hours=0, then compare with the page.`,
    findings: [...suspects.map((e) => e.text), ...(diagnosis.findings || []).map((f) => `Model's first reading (overruled): ${f}`)],
    overruled: 'not-a-bug',
  };
}

module.exports = { audienceSourceNamed, showScoreEvidence, audiencePromptSection, applyAudienceFloor };
