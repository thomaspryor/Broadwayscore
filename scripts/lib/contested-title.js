'use strict';
/**
 * BRO-9420: which of several same-titled productions is a feed item about, when only its title was matched?
 *
 * NYSR's "A Christmas Carol: Not Entirely Faithful ..." (2026-12-04 02:02 UTC) reviews the Perelman's production, but that
 * show carried a placeholder opening date, was outside the opening window, and the 03:49 run filed the review on "A Christmas
 * Carol the Musical" at the Players Theatre, the only same-titled show left to match. The wrong file then owned the url, so
 * later runs refused the right show ("cross-show-url-owned") for five days. "Triumph" (2026-10-19) went to the Almeida's
 * instead of the Public's the same way. So a title match is checked against EVERY same-titled show running that day, in the
 * window or not, and the article page's house decides.
 *
 * Fail-open: no page, or no rival's house on it, leaves the matches as they were.
 */
const {
  titleForms, venueForms, pageNamesHouse, pageConfirmsShow, publishedWhileRunning, itemNamesShowHouse,
} = require('./outlet-listing-helpers');
const { toDateMs } = require('./date-utils');

const houseForms = (show) => venueForms(show).filter((f) => f.split(/\s+/).length >= 2);
const sameTitle = (a, b) => { const theirs = titleForms(b); return titleForms(a).some((f) => theirs.includes(f)); };
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Other shows of the same title that were running when the item was published and whose house a page could name. */
function runningSameTitleRivals(show, allShows, publishDate) {
  if (!publishDate) return [];
  return (allShows || []).filter((o) => o && o.id !== show.id && o.status !== 'announced' && sameTitle(o, show)
    && publishedWhileRunning(o, publishDate) && houseForms(o).length > 0);
}

/** A house's other name in brackets: "PAC NYC" of "Perelman Performing Arts Center (PAC NYC)". Two or more words, as for a house. */
const bracketedNames = (show) => [...String((show && show.venue) || '').matchAll(/\(([^()]+)\)/g)].map((m) => m[1].trim().toLowerCase()).filter((x) => /\s/.test(x));

/** The page gives the show's house loosely: by its bracketed name, or "at the Booth" by its first word alone. */
function pageNamesHouseShort(text, show) {
  if (bracketedNames(show).some((n) => String(text || '').toLowerCase().includes(n))) return true;
  return houseForms(show).some((f) => {
    const lead = f.replace(/^the\s+/, '').split(/\s+/)[0];
    return lead.length >= 4 && !GENERIC_LEAD.has(lead.toLowerCase()) && new RegExp(`\\bat (?:the )?${escapeRe(lead)}\\b`, 'i').test(String(text || ''));
  });
}

// "St. Ann's Warehouse" and "Nov. 4" do not end a sentence.
const SENTENCE_END = /(?:(?<!\b(?:St|Dr|Mr|Mrs|Ms|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec))\.|[!?])+(?=\s|$)|\u2029/;
/** First words of a house name that review prose says about any house ("at the theatre"). */
const GENERIC_LEAD = new Set(['theatre', 'theater', 'studio', 'stage', 'center', 'centre', 'playhouse', 'house', 'royal', 'public']);

/** A sentence about an earlier run ("which first opened at the Old Vic in 2017") says nothing of where this one plays. */
const isHistory = (sentence, year) => /\b(?:first|originally|previously|formerly|premiered|ago|(?:that|which) opened|last (?:year|season|spring|summer|fall|autumn|winter))\b/i.test(sentence)
  || (sentence.match(/\b(?:19|20)\d\d\b/g) || []).some((y) => Number(y) < year - 1);

/**
 * "Triumph opened October 8, 2026, at the Public Theater and runs through ...": the page says outright where the show plays.
 * That beats a second house it only mentions (the same review notes a "simultaneous production at London's Almeida
 * Theatre"; the Perelman Carol is "the Old Vic rendition"). A name in brackets counts too ("... Center (PAC NYC)").
 */
function pageStatesHouse(text, show, publishDate = null) {
  const year = new Date(toDateMs(publishDate) || Date.now()).getUTCFullYear();
  // venueForms drops apostrophes ("st anns warehouse"), so the page drops them too.
  const sentences = String(text || '').replace(/['\u2019]/g, '').split(SENTENCE_END).filter((x) => !isHistory(x, year));
  return [...houseForms(show), ...bracketedNames(show)].some((f) => {
    const name = f.split(/\s+/).map((w) => (/^theat(?:er|re)$/.test(w) ? 'theat(?:er|re)' : escapeRe(w))).join("[\\s'\u2019.\\-]+");
    const re = new RegExp(`\\b(?:opened|opens|now playing|is playing|runs|running)\\b[^!?\\u2029]{0,40}\\bat (?:the )?${name}\\b`, 'i');
    return sentences.some((x) => re.test(x));
  });
}

/**
 * @param {string} text   visible page text (pageText)
 * @param {Array} direct  shows matched on the title alone
 * @param {Array} rivals  same-titled running shows that were not matched
 * @returns {{drop: Array, add: Array}} drop: matches whose house the page does not give while it gives a same-titled show's;
 *   add: rivals whose house it names and whom the full page check confirms (only where a match was dropped for them)
 */
function settleByHouse(text, direct, rivals, { nowMs = Date.now(), otherShows = [], publishDate = null } = {}) {
  const all = [...direct, ...rivals];
  const stated = all.filter((s) => pageStatesHouse(text, s, publishDate));
  const housed = stated.length ? stated : all.filter((s) => pageNamesHouse(text, s));
  const drop = direct.filter((s) => !housed.includes(s) && houseForms(s).length > 0 && (stated.length > 0 || !pageNamesHouseShort(text, s))
    && housed.some((o) => sameTitle(o, s)));
  const add = rivals.filter((o) => housed.includes(o) && drop.some((s) => sameTitle(o, s))
    && pageConfirmsShow(text, o, { nowMs, otherShows }));
  return { drop, add };
}

/**
 * Settle an item's title-only matches. ctx.readPage(url) returns the article's visible text or null (free fetch, capped by
 * the caller); holdShow(showId) remembers a refused show so the next run does not read the page again.
 * @returns {Promise<{drop: Array, add: Array}>}
 */
async function settleContestedTitles({ url, headline = '', urlSlug = '', publishDate = null }, direct, ctx) {
  const none = { drop: [], add: [] };
  const { allShows = [], rivalPool = [], readPage, isFiled = () => false, skipCandidate = () => false, holdShow = () => {}, mayAdd = () => true, nowMs = Date.now(), log = console.log } = ctx;
  if (!readPage || !publishDate || !direct.length) return none;
  const ids = new Set(direct.map((s) => s.id));
  // An item that gives the house itself was settled by preferNamedVenue.
  const contested = direct.filter((s) => !itemNamesShowHouse(s, headline, urlSlug))
    .map((s) => [s, runningSameTitleRivals(s, allShows, publishDate)]).filter(([, r]) => r.length);
  if (!contested.length) return none;
  const shows = contested.map(([s]) => s);
  const rivals = [...new Map(contested.flatMap(([, r]) => r).filter((o) => !ids.has(o.id)).map((o) => [o.id, o])).values()];
  // Settled by an earlier run: one of them holds the review, and every match is filed or was refused.
  if (shows.every((s) => skipCandidate(s.id)) && [...shows, ...rivals].some((s) => isFiled(s.id))) {
    return { drop: shows.filter((s) => !isFiled(s.id)), add: [] };
  }
  const text = await readPage(url);
  if (!text) return { drop: shows.filter((s) => skipCandidate(s.id) && !isFiled(s.id)), add: [] }; // refused before stays refused
  const { drop, add } = settleByHouse(text, shows, rivals, { nowMs, otherShows: rivalPool, publishDate });
  for (const s of drop) {
    holdShow(s.id);
    log(`  [same-title] ${s.id}: page names another production's house, not filed: "${(headline || url).slice(0, 80)}"`);
  }
  const added = add.filter(mayAdd);
  for (const s of added) log(`  [same-title] page names its house: "${(headline || url).slice(0, 80)}" → ${s.id}`);
  return { drop, add: added };
}

module.exports = { runningSameTitleRivals, pageNamesHouseShort, pageStatesHouse, settleByHouse, settleContestedTitles };
