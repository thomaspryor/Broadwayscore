'use strict';
// BRO-8524: a BWW roundup URL belongs to exactly one show, in one market. The write-once cache
// (bww-roundup-persistence.js) took the Broadway roundup for "It's a Wonderful Life: A Live Radio
// Play" and stored it on the same-titled Jermyn Street (London) show, and "Girls" (London) kept the
// Cherry Lane "Two Girls" roundup. The gap audit then cited a Broadway review list as missing from
// the London show. Refuse the write when another show already holds the URL, or when the URL's own
// slug names the other market.

function urlKey(u) {
  return String(u || '').split('?')[0].split('#')[0].replace(/\/+$/, '').replace(/^https?:\/\/(www\.)?/i, '').toLowerCase();
}

const UK_CATEGORIES = new Set(['west-end', 'off-west-end', 'uk-tour', 'west-end-tour']);
function isUkShow(show) {
  return !!show && (UK_CATEGORIES.has(show.category) || show.market === 'west-end' || show.market === 'uk');
}

// BWW roundup slugs end in "-on-broadway" / "-off-broadway" / "-in-london" / "-in-the-west-end".
function urlMarket(url) {
  const k = urlKey(url);
  if (/-(on|off|off-off)-broadway(-\d+)?$/.test(k)) return 'us';
  if (/-(in-london|in-the-west-end)(-\d+)?$/.test(k)) return 'uk';
  return null;
}

/** Reason string when `url` must not be stored on `showId`, else null. */
function roundupUrlConflict(showId, url, shows) {
  const key = urlKey(url);
  if (!showId || !key) return null;
  const me = (shows || []).find((s) => s && s.id === showId);
  for (const s of shows || []) {
    if (s && s.id !== showId && s.bwwRoundupUrl && urlKey(s.bwwRoundupUrl) === key) return `held-by:${s.id}`;
  }
  const m = urlMarket(url);
  if (me && m && (m === 'us') === isUkShow(me)) return `market-mismatch:${m}-url-on-${me.category || me.market}`;
  return null;
}

/** Every roundup URL stored on more than one show, or on a show in the other market. */
function auditRoundupOwners(shows) {
  const out = [];
  for (const s of shows || []) {
    if (!s || !s.bwwRoundupUrl) continue;
    const why = roundupUrlConflict(s.id, s.bwwRoundupUrl, shows);
    if (why) out.push({ showId: s.id, url: s.bwwRoundupUrl, why });
  }
  return out;
}

/**
 * Reason string when an aggregator ARTICLE the gap audit discovered must not be read for `show`.
 * Playbill Verdict covers New York only, and a roundup slug names its market; a SERP hit on a
 * same-titled production in the other market (its-a-wonderful-life-off-west-end-2026 pulled the
 * Broadway "read-the-reviews-for-its-a-wonderful-life-on-broadway" article) is not this show's.
 */
function aggregatorArticleConflict(show, url) {
  if (!show || !url) return null;
  const uk = isUkShow(show);
  if (uk && /^https?:\/\/(www\.)?playbill\.com\/article\/(read|what|reviews|critics)/i.test(String(url))) return 'playbill-verdict-is-us-only';
  const m = urlMarket(url);
  if (m && (m === 'us') === uk) return `market-mismatch:${m}-url-on-${show.category || show.market}`;
  return null;
}

module.exports = { aggregatorArticleConflict, roundupUrlConflict, auditRoundupOwners, urlMarket, urlKey, isUkShow };
