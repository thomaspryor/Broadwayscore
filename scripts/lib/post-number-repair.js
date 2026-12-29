/**
 * Find the live address of a review whose stored link has the right headline
 * but the wrong post number (BRO-10189).
 *
 * TheaterMania addresses end in a post number: /news/<headline>_1817329/. Links
 * that reach us through AI web search can carry a wrong number
 * (<headline>_1760431). The site answers those with HTTP 200 and "It seems we
 * can't find what you're looking for", so a status check calls the link fine,
 * every paid fetch tier returns the page footer, and the collector retired the
 * review as garbage. The headline is right, and the site's public WordPress
 * listing can be asked for it.
 *
 * Only "review-..." headlines of 5+ words count. A bare show title ("evita",
 * "golden-boy") matches whichever production the site covered under it.
 *
 * Dependency-free: fetch is injected, so the tests need no network.
 */

const SITES = [
  { host: /(^|\.)theatermania\.com$/, api: 'https://www.theatermania.com/wp-json/wp/v2/news' },
];

// WordPress's "nothing found" template. A review never opens its page with it.
const NOT_FOUND_TEMPLATE = /it seems we can(?:['’]|&rsquo;|&#8217;|&#0?39;)t find what you(?:['’]|&rsquo;|&#8217;|&#0?39;)re looking for/i;

function siteFor(url) {
  try {
    const { hostname } = new URL(url);
    return SITES.find((s) => s.host.test(hostname)) || null;
  } catch { return null; }
}

const MIN_HEADLINE_WORDS = 5;

function isReviewHeadline(slug) {
  return slug.startsWith('review-') && slug.split('-').length >= MIN_HEADLINE_WORDS;
}

/** Post slug and id from ".../<slug>_<id>/" or ".../<slug>_<id>.html". */
function postSlug(url) {
  let path;
  try { path = new URL(url).pathname; } catch { return null; }
  const m = /\/([^/]+)_(\d+)(?:\.html?)?\/*$/.exec(path);
  return m ? { slug: m[1].toLowerCase(), id: m[2] } : null;
}

/** Can this URL be looked up at all? Lets a caller skip reading the body. */
function canLookUpPost(url) {
  const post = postSlug(url);
  return Boolean(siteFor(url) && post && isReviewHeadline(post.slug));
}

/**
 * @param {string} url  stored review URL
 * @param {string} body HTML that URL served with HTTP 200
 * @param {(url: string) => Promise<any>} fetchJson
 * @returns {Promise<string|null>} the post's current address, or null when the
 *   page is alive, the site is not listed above, or the listing has no single match
 */
async function findLivePost(url, body, fetchJson) {
  const site = siteFor(url);
  const old = postSlug(url);
  if (!canLookUpPost(url) || !NOT_FOUND_TEMPLATE.test(String(body || ''))) return null;
  const posts = await fetchJson(`${site.api}?slug=${encodeURIComponent(old.slug)}&_fields=slug,link`);
  if (!Array.isArray(posts) || posts.length !== 1) return null;
  const { slug, link } = posts[0];
  const now = postSlug(link);
  if (slug !== old.slug || !now || now.slug !== old.slug || now.id === old.id) return null;
  return siteFor(link) === site ? link : null;
}

module.exports = { findLivePost, canLookUpPost };
