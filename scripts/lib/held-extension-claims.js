'use strict';
/**
 * held-extension-claims.js (BRO-10083)
 *
 * Articles announcing an extension land in data/review-texts, are rejected as "not a review", and
 * nothing read them again: Mother Russia's extension sat there from Dec 1 2026 while the site still
 * showed the old end date. This turns them into closing-date claims for audit-closing-date-claims.js.
 *
 * Precision over recall (a scan of all text for "extended" was half wrong):
 *   - the article's URL says extend/extension, so the extension is the story, not a passing mention;
 *   - the text names the show and its theatre (a wrongProduction flag is not trusted here: news from
 *     before the first preview often carries one, e.g. Speculations and Nine Night);
 *   - the date comes from laterRunEnds, which leaves out cast stints, tours and other cities;
 *   - a newer closing notice wins, held here (Downstate) or already behind the stored date.
 */
const { laterRunEnds, namesVenue, saysEnding, fold, LONDON } = require('./pinned-closing-extension');
const { isAnnouncedClose, storedCloseAsOf } = require('./closing-audit-triage');

const EXTEND_WORD = /\b(?:extend(?:s|ed|ing)?|extensions?)\b/i;
const RUNNING = new Set(['open', 'previews', 'upcoming']);
const DAY = /^\d{4}-\d{2}-\d{2}/;

/** The URL's path as words; host and query are not the headline. */
function slugWords(url) {
  try { return new URL(url).pathname.replace(/[^a-z0-9]+/gi, ' ').trim(); } catch { return ''; }
}

const publishedOn = (f) => {
  const d = [f.publishDate, f.firstSeenAt].find((x) => DAY.test(String(x || '')));
  return d ? String(d).slice(0, 10) : null;
};

function namesTitle(text, title) {
  const t = fold(title);
  return !!t && ` ${fold(text)} `.includes(` ${t} `);
}

/**
 * @param {object} show   shows.json entry
 * @param {object[]} files its data/review-texts/<id>/*.json contents
 * @param {{todayStr: string}} opts
 * @returns {{id: string, stored: string, claimed: string, source: string, from: 'held', publishedAt: string}|null}
 *   the newest held extension the stored date does not reflect
 */
function heldExtensionClaim(show, files, { todayStr }) {
  if (!show || !RUNNING.has(show.status) || !DAY.test(show.closingDate || '')) return null;
  const stored = show.closingDate.slice(0, 10);
  const title = show.title || show.name;
  const london = LONDON.has(show.category);
  const about = (files || []).filter((f) => f && f.url && f.fullText && !f.wrongShow)
    .map((f) => ({ url: f.url, slug: slugWords(f.url), text: String(f.fullText), publishedAt: publishedOn(f) }))
    .filter((f) => f.publishedAt && f.publishedAt <= todayStr && namesTitle(f.text, title));

  const claims = [];
  for (const f of about) {
    if (!EXTEND_WORD.test(f.slug) || !namesVenue(f.text, show.venue)) continue;
    const claimed = laterRunEnds(f.text, { after: stored, publishedAt: f.publishedAt, london }).sort().pop();
    if (claimed && claimed > todayStr) claims.push({ id: show.id, stored, claimed, source: f.url, from: 'held', publishedAt: f.publishedAt });
  }
  const claim = claims.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.claimed.localeCompare(b.claimed)).pop();
  if (!claim) return null;

  // The stored date was set by hand or from a closing announcement, no earlier than this article.
  const asOf = storedCloseAsOf({ updatedAt: show.closingDateUpdatedAt, source: show.closingDateSource, todayStr });
  if ((show.humanCorrectedClosingDate === true || isAnnouncedClose(show.closingDateSource)) && asOf && asOf >= claim.publishedAt) return null;
  // A later story says it ends sooner after all.
  const cutBack = about.some((f) => f.publishedAt > claim.publishedAt && saysEnding(f.slug)
    && laterRunEnds(f.text, { after: f.publishedAt, before: claim.claimed, publishedAt: f.publishedAt, london }).length > 0);
  return cutBack ? null : claim;
}

module.exports = { heldExtensionClaim, slugWords };
