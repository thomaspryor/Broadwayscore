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
 * A closed show counts too: the site closes a show on its stored date, so a missed extension would
 * otherwise vanish on the day it starts to matter.
 */
const { laterRunEnds, saysEnding, fold, LONDON } = require('./closing-story-text');
const { isAnnouncedClose, storedCloseAsOf } = require('./closing-audit-triage');

const EXTEND_WORD = /\b(?:extend(?:s|ed|ing)?|extensions?)\b/i;
const DAY = /^\d{4}-\d{2}-\d{2}/;

/** The URL's path as words; host and query are not the headline. */
function slugWords(url) {
  try { return fold(new URL(url).pathname); } catch { return ''; }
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
 * Stricter than the pinned pass's namesVenue, which only needs the last word because models judge the
 * rest: "Clifton Street" is not the Jermyn Street Theatre. "The Golden Theatre" is the John Golden.
 */
function namesTheatre(text, venue) {
  const t = ` ${fold(text)} `;
  const words = fold(venue).split(' ').filter((w) => w.length > 1 && !/^(?:the|theatre|theater|playhouse|at|of|and|company|stage)$/.test(w));
  if (!words.length) return false;
  return words.every((w) => t.includes(` ${w} `)) || new RegExp(` ${words[words.length - 1]} (?:theatre|theater|playhouse) `).test(t);
}

/**
 * @param {object} show   shows.json entry
 * @param {object[]} files its data/review-texts/<id>/*.json contents
 * @param {{todayStr: string}} opts
 * @returns {{id: string, stored: string, claimed: string, source: string, from: 'held', publishedAt: string}|null}
 *   the newest held extension the stored date does not reflect
 */
function heldExtensionClaim(show, files, { todayStr }) {
  if (!show || !DAY.test(show.closingDate || '')) return null;
  const stored = show.closingDate.slice(0, 10);
  const title = show.title || show.name;
  const london = LONDON.has(show.category);
  const about = (files || []).filter((f) => f && f.url && f.fullText && !f.wrongShow)
    .map((f) => ({ url: f.url, slug: slugWords(f.url), text: String(f.fullText), publishedAt: publishedOn(f) }))
    .filter((f) => f.publishedAt && f.publishedAt <= todayStr && namesTitle(f.text, title) && namesTheatre(f.text, show.venue));

  const claims = [];
  for (const f of about) {
    if (!EXTEND_WORD.test(f.slug)) continue;
    const claimed = laterRunEnds(f.text, { after: stored, publishedAt: f.publishedAt, london }).sort().pop();
    if (claimed && claimed > todayStr) claims.push({ id: show.id, stored, claimed, source: f.url, from: 'held', publishedAt: f.publishedAt });
  }
  const claim = claims.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt) || a.claimed.localeCompare(b.claimed)).pop();
  if (!claim) return null;

  // The stored date was set by hand or from a closing announcement, no earlier than this article.
  const asOf = storedCloseAsOf({ updatedAt: show.closingDateUpdatedAt, source: show.closingDateSource, todayStr });
  if ((show.humanCorrectedClosingDate === true || isAnnouncedClose(show.closingDateSource)) && asOf && asOf >= claim.publishedAt) return null;
  // A later story says it ends sooner after all. That date is the one to compare: it can still be past ours.
  // Such stories recall old end dates too, so one past ours is preferred over one that is not.
  const cut = about.filter((f) => f.publishedAt > claim.publishedAt && saysEnding(f.slug))
    .map((f) => ({ f, dates: laterRunEnds(f.text, { after: f.publishedAt, before: claim.claimed, publishedAt: f.publishedAt, london }).sort() }))
    .map(({ f, dates }) => ({ f, date: dates.find((d) => d > stored) || dates[0] }))
    .filter((x) => x.date).sort((a, b) => a.f.publishedAt.localeCompare(b.f.publishedAt)).pop();
  if (!cut) return claim;
  return cut.date > stored && cut.date > todayStr ? { ...claim, claimed: cut.date, source: cut.f.url, publishedAt: cut.f.publishedAt } : null;
}

module.exports = { heldExtensionClaim, slugWords };
