'use strict';
/**
 * Critic's Picks proven by data we already hold (BRO-10461).
 *
 * The NYT spotlight page only lists the latest ~100 picks (back to about April
 * 2024), and the review-page pass only looks at the last 3 days, so an older
 * NYT review we add never gets its badge. Aggregators often copied the label in
 * front of the quote ("CRITIC'S PICK: ..."), and that excerpt is on file.
 *
 * Only a label that OPENS an aggregator excerpt counts. A mention further in
 * ("named the show a critic's pick in 2019") is about something else, and the
 * full text and old `designation` values are not evidence (page chrome, ~10%
 * false positives, see cloud-memory/feedback_nyt_critics_pick_source.md).
 */
const { canonicalPickUrl, isFlagged } = require('./nyt-pick-refresh-needed');

const EXCERPT_FIELDS = ['showScoreExcerpt', 'bwwExcerpt', 'dtliExcerpt'];
const OPENING_LABEL_RE = /^[\s"'“”‘’*]*(?:NY\s?Times\s+)?critic(?:['’‘]s|s['’‘])\s+pick\b/i;
// Older reviews are on file as http:// and theater.nytimes.com links too. A dated path
// or an .html page is required, so a guessed link never enters the append-only list.
const NYT_URL_RE = /^https?:\/\/(?:www\.|theater\.)?nytimes\.com\/(?:\d{4}\/\d{2}\/\d{2}\/\S+|\S+\.html)(?:%20)?$/i;
/** Same article whatever the scheme or host; the list keeps the link as stored, because the rebuild matches it exactly. */
const articleKey = (u) => u.replace(/^https?:\/\/[^/]+/i, '').replace(/%20$/, '').toLowerCase();

const isNyt = (r) => Boolean(r) && /^nytimes(?:$|-)/.test(String(r.outletId || ''));

/** The excerpt field whose opening words are the label, or null. Pure. */
function heldPickEvidence(review) {
  // UTF-8 read as Latin-1 on one import; the apostrophe arrives as these three characters.
  return EXCERPT_FIELDS.find(f => OPENING_LABEL_RE.test(String((review && review[f]) || '').replace(/â\u0080\u0099/g, '’'))) || null;
}

/**
 * Picks proven by excerpts on file, one show at a time. If two different NYT
 * articles of one show both carry the label, the excerpt was copied onto the
 * wrong one and we cannot tell which, so neither is added. `excluded` holds URLs
 * a check showed are not picks (the file's _meta.notPicks); without it a
 * removed URL would come back on the next run. Pure.
 */
function findHeldPicks({ shows, pickUrls, excluded = [] }) {
  const notPicks = new Set(excluded.map(u => articleKey(canonicalPickUrl(u))));
  const onFile = new Set((pickUrls || []).map(canonicalPickUrl));
  const picks = new Set();
  const ambiguous = [];
  for (const { showId, reviews } of shows) {
    const urls = new Set();
    for (const r of reviews) {
      if (!isNyt(r) || isFlagged(r) || !heldPickEvidence(r)) continue;
      const url = canonicalPickUrl(r.url);
      if (NYT_URL_RE.test(url) && !notPicks.has(articleKey(url))) urls.add(url);
    }
    if (new Set([...urls].map(articleKey)).size > 1) { ambiguous.push({ showId, urls: [...urls].sort() }); continue; }
    for (const url of urls) if (!onFile.has(url)) picks.add(url);
  }
  return { picks: [...picks].sort(), ambiguous };
}

module.exports = { heldPickEvidence, findHeldPicks };
