'use strict';

/**
 * census-hidden-match.js (BRO-8829): which review is a Google result, when the
 * provider hid its link?
 *
 * Since 2026-11-16 Scrapingdog hands back about two in three organic results as
 * opaque google.com/url?...&url=CAES tokens. url-discovery drops them, and the
 * resolver (serp-opaque-resolve.js) is throttled after ~3 GETs, so the weekly
 * recall measurement read "Google no longer finds these reviews" when Google
 * did. The hidden row still carries its title and Google's breadcrumb, which is
 * enough to recognise a review we ALREADY know. These helpers only ever credit
 * a known URL; they never produce a new one, so a wrong guess cannot add a
 * review anywhere.
 *
 * reviewIdentity is the measurement's one rule for "same article": www,
 * trailing slash, .html and tracking parameters do not make a second review.
 *
 * PURE. Tested by census-hidden-match.test.mjs.
 */

const { canonicalArticleKey } = require('./review-normalization');
const { titleTokens } = require('./show-title-tokens');

/** Identity key of a review URL for recall counting. */
function reviewIdentity(url) {
  const key = canonicalArticleKey(url) || String(url || '').toLowerCase();
  const q = key.indexOf('?');
  const base = (q === -1 ? key : key.slice(0, q)).replace(/\/+$/, '').replace(/\.html?$/, '');
  return q === -1 ? base : `${base}${key.slice(q)}`;
}

const ELLIPSIS = /\s*(?:\.\.\.|…)\s*$/;

/** "https://site.com › a › b-c..." → {host, segments:[{text, truncated}]}, or null without a host. */
function parseBreadcrumb(displayedLink) {
  const m = String(displayedLink || '').trim().match(/^(?:https?:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?=$|[\s/›])(.*)$/i);
  if (!m) return null;
  const segments = m[2].split(/[›/]/).map((s) => s.trim()).filter(Boolean)
    .map((s) => ({ text: s.replace(ELLIPSIS, ''), truncated: ELLIPSIS.test(s) }))
    .filter((s) => s.text);
  return { host: hostOf(`https://${m[1]}/`), segments };
}

/** Host as reviewIdentity sees it (www and registry aliases folded). */
function hostOf(url) {
  return reviewIdentity(url).split(/[/?#]/)[0];
}

function pathSegments(url) {
  return reviewIdentity(url).split('?')[0].split('/').slice(1).filter(Boolean);
}

/** A page slug, as opposed to the site's own label ("Reviews", "London Shows") or a bare section/date. */
function isSlug(seg) {
  return !/[A-Z\s]/.test(seg.text) && /[a-z][a-z0-9]*[-_]/.test(seg.text) && seg.text.length >= 8;
}

/** The segment naming the article: the last one with a word-word slug, else the last. */
function articleSegment(url) {
  const segs = pathSegments(url);
  return segs.filter((s) => /[a-z][a-z0-9]*[-_]/.test(s)).pop() || segs[segs.length - 1] || '';
}

function bySlug(onHost, text, truncated) {
  const want = text.toLowerCase().replace(/\.html?$/, '');
  const hits = onHost.filter((u) => { const a = articleSegment(u); return truncated ? a.startsWith(want) : a === want; });
  return hits.length === 1 ? hits[0] : null;
}

function overlap(a, b) {
  let n = 0;
  for (const t of a) if (b.has(t)) n++;
  return n;
}

/**
 * The known review URL a hidden (or breadcrumb-rebuilt) result stands for.
 *
 * 1. Same host only.
 * 2. Breadcrumb ends in a page slug: that decides. One known URL must carry it
 *    (as a prefix when Google cut it short); none, or several, is no match.
 * 3. Breadcrumb shows only site labels ("loureviews.blog › Theatre"): the
 *    headline decides. The headline and the URL's slug must share three or more
 *    words covering 3/4 of the shorter one, or, when this is the only review we
 *    know on that host, the headline must name the show (two or more title
 *    words) and call itself a review.
 *
 * @param {{title?:string, displayed_link?:string}} row
 * @param {Iterable<string>} knownUrls reviews of this show already known
 * @param {{showTitle?:string}} [opts]
 * @returns {string|null} the member of knownUrls it matches
 */
function matchHiddenRow(row, knownUrls, { showTitle = '' } = {}) {
  const crumb = parseBreadcrumb(row && row.displayed_link);
  if (!crumb) return null;
  const onHost = [...knownUrls].filter((u) => hostOf(u) === crumb.host);
  if (!onHost.length) return null;

  const last = crumb.segments[crumb.segments.length - 1];
  if (last && isSlug(last)) return bySlug(onHost, last.text, last.truncated);

  const headline = String((row && row.title) || '');
  const words = new Set(titleTokens(headline.replace(ELLIPSIS, '')));
  const scored = onHost.map((url) => {
    const own = new Set(titleTokens(articleSegment(url).replace(/[-_]/g, ' ')).filter((t) => !/^\d+$/.test(t)));
    const shared = overlap(own, words);
    return { url, shared, strong: shared >= 3 && shared / Math.min(own.size, words.size) >= 0.75 };
  });
  const strong = scored.filter((s) => s.strong).sort((a, b) => b.shared - a.shared);
  if (strong.length) return strong.length === 1 || strong[0].shared > strong[1].shared ? strong[0].url : null;

  return onHost.length === 1 && titleTokens(showTitle).length >= 2 && readsAsReviewOf(row, showTitle) ? onHost[0] : null;
}

/** Headline carries every title word of the show, and the headline or breadcrumb says "review". */
function readsAsReviewOf(row, showTitle) {
  const crumb = parseBreadcrumb(row && row.displayed_link);
  const headline = String((row && row.title) || '');
  const words = new Set(titleTokens(headline));
  const show = titleTokens(showTitle);
  return show.length > 0 && show.every((t) => words.has(t))
    && (/\breview/i.test(headline) || !!crumb && crumb.segments.some((s) => /\breviews?\b/i.test(s.text)));
}

/**
 * The same article under another path: url-discovery rebuilds some URLs from the
 * breadcrumb, which omits parts ("theguardian.com/stage/dec/<slug>" for
 * "/stage/2026/dec/14/<slug>"). Same host and same article slug, one candidate.
 */
function matchRebuiltUrl(url, knownUrls) {
  const a = articleSegment(url);
  if (!isSlug({ text: a })) return null;
  const host = hostOf(url);
  return bySlug([...knownUrls].filter((u) => hostOf(u) === host), a, false);
}

/**
 * Turn one show's raw arm results into the reviews each arm really found.
 *
 * - One review counts once, whatever its URL spelling.
 * - A URL whose every stored file is flagged as another production, another show
 *   or a roundup is not this show's review: it leaves the ground truth and every
 *   arm (cinderella-west-end-2026 held 68 such files of 80 and was two thirds of
 *   the 2026-12-20 sample).
 * - A hidden result is credited to its arm when it is a review we know.
 *
 * @param {object} p
 * @param {Array<{url:string, offShow:boolean}>} p.disk stored files
 * @param {Array<{urls:Iterable<string>, hidden?:Array<object>}>} p.arms accepted URLs and hidden rows per SERP arm
 * @param {string} p.showTitle
 * @returns {{disk:string[], offShow:number, arms:Array<{urls:string[], hiddenMatched:number, hiddenUnknown:Array<object>}>}}
 *   one URL per review; `hiddenUnknown` rows read as a review of this show on a
 *   page we do not know (possible misses, reported but not in the ground truth
 *   because without a link they cannot pass the wrong-production checks).
 */
function settleShowArms({ disk = [], arms = [], showTitle = '' }) {
  const known = new Map(); // identity -> representative URL
  const onShow = new Set();
  const stored = new Set();
  const add = (url) => { const id = reviewIdentity(url); if (!known.has(id)) known.set(id, url); return id; };
  for (const d of disk) { const id = add(d.url); stored.add(id); if (!d.offShow) onShow.add(id); }
  const storedUrls = [...known.values()];
  const idsPerArm = arms.map((arm) => new Set([...arm.urls].map((url) => {
    if (known.has(reviewIdentity(url))) return reviewIdentity(url);
    const same = matchRebuiltUrl(url, storedUrls);
    return same ? reviewIdentity(same) : add(url);
  })));
  const all = [...known.values()];
  const counts = (id) => !stored.has(id) || onShow.has(id);
  const settled = arms.map((arm, i) => {
    let hiddenMatched = 0;
    const hiddenUnknown = [];
    for (const row of arm.hidden || []) {
      const hit = matchHiddenRow(row, all, { showTitle });
      if (!hit) { if (readsAsReviewOf(row, showTitle)) hiddenUnknown.push(row); continue; }
      hiddenMatched++;
      idsPerArm[i].add(reviewIdentity(hit));
    }
    return { urls: [...idsPerArm[i]].filter(counts).map((id) => known.get(id)), hiddenMatched, hiddenUnknown };
  });
  return { disk: [...onShow].map((id) => known.get(id)), offShow: stored.size - onShow.size, arms: settled };
}

/** explainExclusion() codes that mean "not a review of this production" (a stub, a duplicate or an unscored file still is one). */
const OFF_SHOW_CODES = new Set(['wrongProduction', 'wrongShow', 'isRoundupArticle', 'roundupPageAsReview', 'nonReview', 'namedNonReviewUrl', 'listingPageUrl']);

/**
 * Is this stored file something other than a review of this production?
 * `code` is explainExclusion()'s verdict, so a cleared or overridden flag
 * (code null) keeps the review in the count.
 */
function isOffShowRecord(rec, code) {
  if (!rec || !code) return false;
  return OFF_SHOW_CODES.has(code) || rec.wrongProduction === true || rec.wrongShow === true || rec.isRoundupArticle === true;
}

module.exports = { reviewIdentity, parseBreadcrumb, matchHiddenRow, matchRebuiltUrl, settleShowArms, isOffShowRecord };
