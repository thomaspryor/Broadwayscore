'use strict';
/**
 * joint-article-copies.js (BRO-10468): one article reviews several shows and has no headings to cut it at.
 *
 * Vulture on Waiting for Lefty and Specky Clark, the New Yorker on Hole and Spring Awakening: the first show the article
 * was filed under owned its URL, every other show was refused ("cross-show-url-owned"), and the splitter needs headings,
 * captions or a clean hand-over. The other shows' pages went without a review the site already held.
 *
 * When the splitter cannot cut the article, the whole text is filed under each other show it reviews, marked as the
 * established joint review (isCombinedReview + combinedWith) the scorer and every URL check already read.
 *
 * A show counts only when all of these hold:
 *   1. the article's web address names it AND the show it is filed under, each on its own words;
 *   2. it was running, or had just opened or closed, when the article ran;
 *   3. the text prints it as a title at least twice, or once beside three of its own people ("Much Ado" after that);
 *   4. the text names that production's people or house (the poller's own page check).
 */
const { slugify } = require('./url-names-other-show');

const DAY = 86400000;
const BEFORE_OPENING_DAYS = 14;
const AFTER_CLOSING_DAYS = 30;
const NO_CLOSING_DAYS = 120;
const MIN_TEXT = 1200;
const MAX_TEXT = 25000;
const MAX_OTHERS = 4;
const MIN_ONE_WORD_TITLE = 7;

function marketOf(category) {
  const c = String(category || '').toLowerCase();
  if (c === 'broadway' || c === 'off-broadway') return 'nyc';
  if (c === 'west-end' || c === 'off-west-end') return 'london';
  return c || null;
}

/** Last part of the address, words only: " spring-awakening-theatre-review-hole ". */
function addressWords(url) {
  try {
    const parts = decodeURIComponent(new URL(/^https?:/i.test(url) ? url : `https://${url}`).pathname).split('/').filter(Boolean);
    return `-${slugify(parts.pop() || '')}-`;
  } catch { return ''; }
}

/** How an address may spell the title: whole, without its subtitle, and "waiting-for-lefty" for "Clifford Odets' Waiting for Lefty". */
function addressForms(title) {
  const t = String(title || '');
  const bare = t.match(/^(?:\S+\s){0,3}\S+(?:['’]s|s['’])\s+(\S+\s+\S.*)$/);
  return [...new Set([t, t.split(/\s*[:(]\s*/)[0], bare && !/^(?:a|an|the|no|my|our|your|his|her|their)\s/i.test(t) ? bare[1] : '']
    .map((x) => slugify(x.replace(/['’]/g, ''))).filter(Boolean))];
}

/** [start, end) of each place the address spells one of the forms. */
function formSpans(address, forms) {
  const out = [];
  for (const f of forms) {
    let i = address.indexOf(`-${f}-`);
    while (i !== -1) { out.push([i + 1, i + 1 + f.length]); i = address.indexOf(`-${f}-`, i + 1); }
  }
  return out;
}
const plain = (t) => ` ${slugify(String(t || '').replace(/['’]/g, '')).replace(/-/g, ' ')} `;
const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];

/** The run an article can be about: [first day, last day] in ms, null when the show has no start date. */
function runWindow(show) {
  const starts = [show.previewsStartDate, show.openingDate].map((d) => Date.parse(d || '')).filter(Number.isFinite);
  if (!starts.length) return null;
  const opening = Date.parse(show.openingDate || '');
  const close = Date.parse(show.closingDate || '');
  const last = Number.isFinite(close) ? close + AFTER_CLOSING_DAYS * DAY : (Number.isFinite(opening) ? opening : Math.min(...starts)) + NO_CLOSING_DAYS * DAY;
  return [Math.min(...starts) - BEFORE_OPENING_DAYS * DAY, last];
}

// The sweep asks about thousands of articles against one catalogue: each show is read once per list (callers do not change it).
const PREPARED = new WeakMap();
function prepared(shows) {
  let rows = PREPARED.get(shows);
  if (!rows) {
    rows = [];
    for (const show of shows) {
      const run = show && show.id && show.title ? runWindow(show) : null;
      if (run) rows.push({ show, run, market: marketOf(show.category), words: slugify(show.title), forms: addressForms(show.title) });
    }
    PREPARED.set(shows, rows);
  }
  return rows;
}

/**
 * PURE and cheap: shows running at `ms` that the article's address names beside the filed show's own title.
 * @returns {{named: {show:object, spans:number[][]}[], running: object[]}}
 */
function showsNamedByAddress(data, shows, ownShowId, ms) {
  const none = { named: [], running: [] };
  const address = addressWords(data.url);
  if (address.length < 12 || !Number.isFinite(ms)) return none;
  const own = shows.find((s) => s.id === ownShowId);
  const ownSpans = own ? formSpans(address, addressForms(own.title)) : [];
  if (!ownSpans.length) return none;
  const market = marketOf(own.category);
  const running = prepared(shows).filter((r) => ms >= r.run[0] && ms <= r.run[1] && r.market === market);
  const named = [];
  for (const { show, words, forms } of running) {
    if (show.id === ownShowId || (!words.includes('-') && words.length < MIN_ONE_WORD_TITLE)) continue;
    const spans = formSpans(address, forms).filter((sp) => !ownSpans.some((o) => overlaps(o, sp)));
    if (spans.length) named.push({ show, spans });
  }
  // "The Story" inside "The Story of My Life": the longer title owns those words.
  const longest = named.filter((n) => n.spans.some((sp) => !named.some((o) => o !== n
    && o.spans.some((os) => overlaps(os, sp) && os[1] - os[0] > sp[1] - sp[0]))));
  return { named: longest, running: running.map((r) => r.show) };
}

/** Is this file a live, whole article a person or a check has not ruled on? */
function mayCopy(data) {
  return !!data && typeof data.fullText === 'string' && data.fullText.length >= MIN_TEXT && data.fullText.length <= MAX_TEXT && !!data.url
    && !data.multiShowSplitProcessed && !data.multiShowSplitChild && !data.multiShowSplitParent && !data.multiShowTextIsolated
    && !data.wrongShow && !data.wrongProduction && !data.wrongAttribution && !data.isRoundupArticle && !data.isNonReview && !data.isNotReview
    && !data.duplicateOf && !data.duplicateTextOf && !data.fabricatedEntry && !data.rejectionReason && data._locked !== true
    && !['invalid', 'stub', 'excerpt', 'truncated'].includes(data.contentTier);
}

/**
 * PURE. The other shows this article reviews: show records, none when in doubt.
 * @param {object} data review record
 * @param {object[]} shows catalogue
 * @param {string} ownShowId
 */
function jointArticleShows(data, shows, ownShowId) {
  if (!mayCopy(data)) return [];
  const { toDateMs } = require('./date-utils');
  const ms = toDateMs(data.publishDate);
  if (!Number.isFinite(ms)) return [];
  const { named: kept, running } = showsNamedByAddress(data, shows, ownShowId, ms);
  if (!kept.length) return [];
  const { pageConfirmsShow, titleMentions, commonTitlePrinted, creditNames } = require('./outlet-listing-helpers');
  const hay = plain(data.fullText);
  const confirmed = kept.filter(({ show }) => {
    const printed = commonTitlePrinted(data.fullText, show);
    const times = printed == null ? titleMentions(data.fullText, show) : printed;
    const people = () => [...new Set(creditNames(show, ms))].filter((n) => hay.includes(plain(n)) || hay.includes(`${plain(n).trimEnd()}s `)).length;
    return (times >= 2 || (times === 1 && people() >= 3))
      && pageConfirmsShow(data.fullText, show, { nowMs: ms, otherShows: running });
  }).map((n) => n.show);
  // Two running productions of one title: the article cannot be filed under both on its address.
  const byTitle = new Map();
  for (const s of confirmed) byTitle.set(slugify(s.title), (byTitle.get(slugify(s.title)) || 0) + 1);
  const out = confirmed.filter((s) => byTitle.get(slugify(s.title)) === 1);
  return out.length > MAX_OTHERS ? [] : out;
}

/** The copy filed under one other show. */
function buildJointCopy(data, showId, allIds, ownShowId, now = new Date().toISOString()) {
  const copy = {
    showId,
    outletId: data.outletId,
    outlet: data.outlet,
    criticName: data.criticName,
    url: data.url,
    publishDate: data.publishDate,
    fullText: data.fullText,
    source: 'joint-article-copy',
    jointCopyOfShowId: ownShowId,
    jointCopyAt: now,
    isMultiShowReview: true,
    isCombinedReview: true,
    combinedWith: allIds.filter((id) => id !== showId).sort(),
    contentTier: 'complete',
    contentTierReason: `Whole joint review, also filed under ${ownShowId}`,
    wordCount: data.fullText.split(/\s+/).filter(Boolean).length,
    isFullReview: true,
    textStatus: 'complete',
    textQuality: 'full',
  };
  copy.textWordCount = copy.wordCount;
  for (const k of ['textFetchedAt', 'firstSeenAt']) if (data[k]) copy[k] = data[k];
  require('./rescore-flagging').markRescoreNeeded(copy, 'joint article: whole text filed under each show it reviews', now);
  copy.needsRescoreReason = 'joint article: whole text filed under each show it reviews';
  return copy;
}

module.exports = { jointArticleShows, showsNamedByAddress, mayCopy, buildJointCopy };
