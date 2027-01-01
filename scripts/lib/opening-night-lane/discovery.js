'use strict';
/**
 * Discovery pass for the opening-night lane (BRO-4783, epic BRO-4210; design:
 * docs/opening-night-autonomy-review-2026-09-28.md section 6, "Discovery every 2 minutes, cheap first").
 *
 * One pass asks the cheap sources, in order of how fast they update: BWW homepage -> Review Roundup, DTLI
 * homepage -> show page, outlet RSS feeds, and plain-curl sweeps of T1 outlet section indexes (index pages beat
 * search for paywalled outlets). SERP only after +3 hours and only for T1/T2 outlets still missing.
 *
 * WHY THIS MODULE IS STRICT. Whatever it admits is stamped as an aggregator-verified lane review, and the corpus
 * guards (non-review, wrong-production, scraper-garbage ...) stand down for those files. A false positive here is
 * written to disk with no second line of defence, so every candidate has to clear, in order:
 *   1. a usable URL: tracking parameters stripped, one canonical key per article, redirect wrappers refused;
 *   2. for an aggregator page's links: only the ARTICLE body (not nav, footer, rails or ads), only hosts that
 *      resolve to a KNOWN outlet (unknown hosts are reported, never ingested blind);
 *   3. not a news/gallery/interview/tag/author URL, and for feed and index finds a positive "review" signal;
 *   4. for feed and index finds: published within opening night +/- 1 calendar day (trust model).
 * Missing a review here costs little: the normal pipeline and the aggregators still catch it. Admitting a
 * non-review costs a wrong score on the live site.
 *
 * Everything that touches the network goes through an injected `fetchText(url)`, wrapped here in a per-fetch
 * timeout and an overall pass deadline. Adapters are isolated: one failing source is recorded in `errors` and
 * never stops the pass.
 *
 * A pass returns what is NEW: not on disk, not in the night's ledger (`seen`), and not a final rejection recorded
 * in `memo`. Reuse over rewrite: the BWW, DTLI and feed parsers and the outlet resolver are the existing ones.
 */
const fs = require('fs');
const path = require('path');
const { showsJsonPath, readShowsList } = require('../shows-json-path');
const { NOOP_HEALTH, indexBodyProblem, feedBodyProblem } = require('./source-health');
const { findBWWRoundupLinkOnHomepage } = require('../bww-homepage-scan');
const { findDTLIShowLinkOnHomepage } = require('../dtli-homepage-scan');
const { parseFeedItems, titleMatchesShow, itemNamesShow } = require('../rss-discovery');
const { resolveOutletFromUrl, URL_HOST_ALIASES } = require('../review-normalization');

// Old host -> current host for outlets that serve one article on both (BRO-6872: The Independent was scored twice,
// once per host). Exact hosts only, after www is stripped; shared with normalizeUrl so the two never disagree.
const HOST_ALIAS = new Map(URL_HOST_ALIASES);

// BRO-7739: opt-in main-title matching for shows titled with a quoted subtitle ('Blue Man Group “A New Holiday
// Surprise”': TheaterMania's headline names only 'Blue Man Group'). The matcher needs every show title (closed too) to
// prove the main title is unique; read once per process. Without data/shows.json the fallback stays off.
// Read through showsJsonPath (BRO-8107) so a test's SHOWS_JSON_PATH fixture is honoured; cached per path.
let allShowTitlesCache;
let allShowTitlesPath;
function laneMatchOpts() {
  const showsPath = showsJsonPath();
  if (allShowTitlesCache === undefined || allShowTitlesPath !== showsPath) {
    allShowTitlesPath = showsPath;
    try {
      allShowTitlesCache = readShowsList(showsPath).map((x) => x && x.title).filter(Boolean);
    } catch { allShowTitlesCache = null; }
  }
  return allShowTitlesCache ? { fuzzy: true, mainTitle: true, allShowTitles: allShowTitlesCache } : { fuzzy: true };
}

const { isFeatureSectionReviewPath } = require('../domain-filters');
const { admitLaneCandidate, calendarDateIn } = require('./trust-model');
const laneSources = require('./lane-sources');
const ledger = require('./ledger');
const nearMiss = require('./near-miss');
const { corroboratedLeadWord } = require('./lead-word-match');

const SERP_AFTER_MS = 3 * 60 * 60 * 1000;
const SERP_COOLDOWN_MS = 30 * 60 * 1000;
const SERP_NIGHT_MAX = 20;
const DEFAULT_MAX_DATE_CHECKS = 10;
// Date checks a pass may still START after its deadline (BRO-7159). Without them a night whose adapters always ran past
// the deadline never dated an undated section-index find (TheaterMania, NYTG, Theatrely): each pass deferred it again.
// Each runs under its adapter's own timeout and outlives the pass; the next pass reads the answer (inFlight).
const LATE_DATE_CHECK_STARTS = 2;
const DEFAULT_FETCH_TIMEOUT_MS = 15000;
const DEFAULT_PASS_DEADLINE_MS = 90000;
const MAX_SOURCES_PER_ADAPTER = 12; // index pages per pass (Talkin' Broadway, section indexes)
// Feeds per pass, per kind: regular feeds (which may fall back to paid fetchers) keep the old cap of 12, and the lane's
// direct-only feeds get their own window (MAX_DIRECT_FEEDS_PER_PASS), so the added feeds never raise paid fetches per pass (BRO-6872),
// apart from the rested read of a feed the runner cannot reach (PAID_FEED_REST_PASSES).
const MAX_FEEDS_PER_PASS = 12;
// Direct-only feeds are plain fetches (no paid fallback but the rested read below, capped by PAID_FEED_RUN_MAX), so their
// window may be wider: 19 keeps every one of up to 38 feeds in every other pass, so adding a feed or two (BRO-7199 added
// four, BRO-7435 two, BRO-8776 one) cannot stretch each feed's cycle from two passes to three.
const MAX_DIRECT_FEEDS_PER_PASS = 19;
// A direct-only feed the runner cannot reach at all (connection refused or reset, DNS, timeout: JK's, Bob's and four more
// in every 2026-11-03 shadow, while they answer from anywhere else) is read through Bright Data instead, then rests at
// least this many passes (10 minutes or more: with more direct feeds than one pass's window each is in every other pass's window). A feed
// Bright Data also fails PAID_FEED_MAX_FAILS times in a row stops paying, and one run pays for at most PAID_FEED_RUN_MAX
// such reads, so a degraded runner network cannot run the night's Bright Data reserve down. HTTP refusals and challenge
// pages stay free except for feeds opted in with retryBlocked. Certificate errors also read as "fetch failed".
const PAID_FEED_REST_PASSES = 5;
const PAID_FEED_MAX_FAILS = 3;
const PAID_FEED_RUN_MAX = 90;
const PAID_FEED_TIERS = ['brightdata'];
// A regular feed (read through the paid chain) that fails CHAIN_FEED_MAX_FAILS reads in a row is read again on the
// CHAIN_FEED_REST_PASSES-th pass after the failure (it sits out the CHAIN_FEED_REST_PASSES - 1 passes between); another failure rests it again. feeds.washingtonpost.com answered 502 to every read of
// every 2026-11-03/04 shadow while Bright Data billed each one (56 of 56 in one five-show rerun) (BRO-6872).
const CHAIN_FEED_MAX_FAILS = 3;
const CHAIN_FEED_REST_PASSES = 10;
const MAX_DATE_CHECK_ATTEMPTS = 3;
const MAX_UNWRAP_TRIES = 3;
// A Google News wrapper opened in Playwright takes about 18 s: navigation, then fetchPage's own 15 s waitForSelector
// (scripts/lib/scraper.js), then the consent check. Under the 15 s default cap each was cut off: in the 2026-11-04
// five-show replays every unwrap that reached a publisher settled at 17.9-18.5 s and was thrown away (the New York
// Sun's A Few Good Men review three times, then given up for the night) (BRO-6872). The wrappers are opened
// GOOGLE_NEWS_UNWRAP_CONCURRENCY at a time, as in google-news-rss.js, so the longer cap still fits the 90 s pass.
// The cap is for the wrapper pages only. The RSS searches keep the pass default (GOOGLE_NEWS_SEARCH_TIMEOUT_MS), so one
// slow Google answer cannot eat the unwrap time. An unwrap is not started with less than GOOGLE_NEWS_MIN_UNWRAP_MS left
// in the pass: cut off by the deadline it earns no strike, and its orphaned fetch would carry on into the paid tiers.
const GOOGLE_NEWS_FETCH_TIMEOUT_MS = 35000;
const GOOGLE_NEWS_SEARCH_TIMEOUT_MS = DEFAULT_FETCH_TIMEOUT_MS;
const GOOGLE_NEWS_MIN_UNWRAP_MS = 20000;
const GOOGLE_NEWS_UNWRAP_CONCURRENCY = 3;
// DTLI and Show Score hit the 15 s cap in 14 and 6 passes of the 2026-10-22 shadow; the pass deadline still bounds them.
const SLOW_AGGREGATOR_TIMEOUT_MS = 45000;

// Hosts an aggregator page links to that are never reviews: social, ticketing, ads, affiliates, search, aggregators.
const NON_REVIEW_HOSTS = [
  'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'youtube.com', 'youtu.be', 'tiktok.com', 'linkedin.com',
  'pinterest.com', 'threads.net', 'bsky.app', 'reddit.com', 'google.com', 'apple.com', 'spotify.com', 'amazon.com',
  'amzn.to', 'doubleclick.net', 'googleadservices.com', 'googlesyndication.com', 'adservice.google.com',
  'ticketmaster.com', 'telecharge.com', 'todaytix.com', 'ticketweb.com', 'seatgeek.com', 'stubhub.com',
  'broadway.com', 'luckyseat.com', 'goldstar.com', 'vividseats.com', 'viagogo.com',
  'broadwayworld.com', 'didtheylikeit.com', 'playbill.com', 'showscore.com', 'show-score.com', 'wikipedia.org', 'ibdb.com',
];
// Short links and feed/redirect wrappers: the real article is only known after a fetch, so they are refused.
const WRAPPER_HOSTS = [
  'feedproxy.google.com', 'feeds.feedburner.com', 'feedburner.google.com', 'news.google.com', 't.co', 'bit.ly',
  'ow.ly', 'lnkd.in', 'tinyurl.com', 'buff.ly', 'dlvr.it', 'trib.al', 'go.redirectingat.com', 'l.facebook.com',
];
// mod and reflink: WSJ (Dow Jones) tags every feed and share link with them; without them one review held two keys (BRO-6872).
const TRACKING_PARAM = /^(utm_.*|fbclid|gclid|dclid|msclkid|igshid|mc_eid|mc_cid|ref|ref_src|referrer|partner|emc|smid|smtyp|cmp|cid|ocid|campaign|spm|_ga|_gl|taid|at_medium|at_campaign|share|shared|amp|output|cmpid|intcmp|iid|sr_share|rss|mod|reflink)$/i;
// URL path segments of pages that are not a review of one production.
const NON_REVIEW_SEGMENTS = new Set([
  'news', 'tag', 'tags', 'author', 'authors', 'category', 'categories', 'topic', 'topics', 'gallery', 'galleries',
  'photos', 'photo', 'slideshow', 'video', 'videos', 'podcast', 'podcasts', 'newsletter', 'newsletters', 'subscribe',
  'subscription', 'about', 'contact', 'tickets', 'interview', 'interviews', 'feature', 'features', 'preview', 'previews',
  'opinion', 'obituary', 'obituaries', 'live', 'search', 'login', 'signin', 'account', 'privacy', 'terms',
]);
// News-phrase words only. Plain nouns that can be a show's title ("Dead Outlaw", "The Lottery", "Ticket to Ride") are
// deliberately absent: rejecting them would drop real reviews of those shows.
const NON_REVIEW_SLUG = /\b(opens[-\s]tonight|extends|extension|extended|casting|cast[-\s]album|announces?|announced|first[-\s]look|photos?|photo[-\s]gallery|red[-\s]carpet|opening[-\s]night[-\s](?:photos|party|arrivals)|interview|q[-\s]?and[-\s]?a|behind[-\s]the[-\s]scenes|giveaway|obituary)\b/i;
// A slug that gathers other critics' reviews: never one outlet's review, even when an aggregator links it.
const ROUNDUP_SLUG = /\b(round[-\s]?ups?|reviews|critics[-\s](?:say|are|weigh)|what[-\s]the[-\s]critics)\b/i;
// Star marks count too (BRO-7199): The Recs heads its reviews "Show - Venue ★★★★" and New York Notebook "*** Show",
// with no review word, so their feeds' reviews were refused not-review-like. Asterisks only lead the headline (the
// string starts with it), so a starred word in a slug or a "**" in prose does not count.
const REVIEW_SIGNAL = /(\breview(?:s|ed)?\b|\bcritic'?s?[-\s]pick\b|\/reviews?\/|\b(?:\d|one|two|three|four|five)(?:\.5)?[-\s]stars?\b|[\u2605\u2606]{2,5}|^\s*\*{1,5}\s)/i;

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, '').toLowerCase(); } catch { return null; } };
const hostMatches = (host, list) => !!host && list.some((h) => host === h || host.endsWith(`.${h}`));

/**
 * One canonical form per article: https, no www, old outlet hosts mapped to current ones, tracking parameters dropped, remaining parameters sorted, no
 * fragment, no trailing slash, no AMP suffix. Returns null for redirect wrappers and anything unparseable: the real
 * article behind a wrapper is unknown, and guessing would split one review across two keys.
 */
function canonicalUrl(url) { return canonicalForm(url, true); }

/** canonicalUrl without folding outlet section variants: the URL's real path, for path classifiers (nonReviewReason,
 *  hasReviewSignal) that must still see /news/ or /features/ (BRO-9802 review: a folded /reviews/ key let news through). */
function canonicalPath(url) { return canonicalForm(url, false); }

function canonicalForm(url, foldSections) {
  let u;
  try { u = new URL(String(url).replace(/&amp;/g, '&').trim()); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const bare = u.hostname.replace(/^www\./, '').toLowerCase();
  const host = HOST_ALIAS.get(bare) || bare;
  if (!host || hostMatches(host, WRAPPER_HOSTS)) return null;
  u.protocol = 'https:';
  u.hostname = host;
  u.hash = '';
  const keep = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM.test(k)).sort(([a], [b]) => a.localeCompare(b));
  u.search = '';
  for (const [k, v] of keep) u.searchParams.append(k, v);
  let p = u.pathname.replace(/\/amp\/?$/i, '').replace(/\/+$/, '');
  // Variety serves one article under every section (/2026/legit/news/<slug>-<id> 301s to /2026/legit/reviews/<slug>-<id>):
  // the trailing id is the article, the section is not. Fold the section so both spellings are one key (BRO-9802: the
  // Balusters replay scored Brent Lang twice, once per section, counted as a duplicate AND a false positive).
  // Key only: the folded path is never classified or fetched (collect classifies canonicalPath of the raw URL).
  // 9+ digits, the id rule review-normalization.js canonicalArticleKey uses for Variety.
  if (foldSections && host === 'variety.com') p = p.replace(/^\/(\d{4})\/([a-z0-9-]+)\/[a-z0-9-]+\/([^/]*-\d{9,})$/i, '/$1/$2/reviews/$3');
  u.pathname = p === '' ? '/' : p;
  return u.toString().replace(/\/$/, '');
}

function resolveUrl(href, base) {
  try { return new URL(String(href).replace(/&amp;/g, '&').trim(), base).toString(); } catch { return null; }
}

function stripChrome(html) {
  const s = String(html || '').replace(/<!--[\s\S]*?-->/g, ' ');
  return s.replace(/<(script|style|noscript|nav|footer|aside|header|form|iframe|svg)\b[\s\S]*?<\/\1>/gi, ' ');
}

/** The article body of a page: <article> when there is one, else <main>, else the body, with page chrome removed. */
function bodyScope(html) {
  const s = stripChrome(html);
  const article = s.match(/<article\b[\s\S]*?<\/article>/i);
  if (article) return article[0];
  const main = s.match(/<main\b[\s\S]*?<\/main>/i);
  return main ? main[0] : s;
}

/** An index page's listing: <main> or the body, chrome removed. Not bodyScope: an index lists each story in its own
 *  <article> card, and taking the first card keeps one link (the Playbill bug, BRO-6066). */
function indexScope(html) {
  const s = stripChrome(html);
  const main = s.match(/<main\b[\s\S]*?<\/main>/i);
  return main ? main[0] : s;
}

/** Every <a href> in `html`, resolved against `pageUrl`, with its visible text. */
function extractAnchors(html, pageUrl) {
  const out = [];
  const re = /<a\b[^>]*?\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const url = resolveUrl(m[1], pageUrl);
    if (url) out.push({ url, text: m[2].replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/**
 * Why a URL cannot be one production's review, or null when nothing rules it out.
 * `aggregatorCited`: an aggregator lists this link as a review. Some outlets file every review under /news/
 * (TheaterMania "/news/review-...", Time Out "/newyork/news/broadway-review-..."), so for a cited link a news segment
 * stands down when the slug itself says review and the URL is not a review roundup (BRO-6066). An uncited feed or index
 * find under /news/ is still rejected: "/news/<show>-reviews-what-critics-say" carries the review word too.
 * `vettedOutlet`: the find is tied to a registry outlet by its source (Google News <source url>, BRO-6872). It opens
 * /news/ only for a slug that leads with the review ("review-860-...", "broadway-review-..."), never "week-in-review".
 */
const VETTED_NEWS_REVIEW_SLUG = /^(?:(?:off )?broadway |theat(?:er|re) )?review\b|\b(?:broadway|theat(?:er|re)) review\b/;
// Review-word slugs that are not one production's review ("review-the-year-in-theater", "review-of-the-week", "recap").
const VETTED_NEWS_NOT_REVIEW = /\b(?:year in|of the week|week in|recaps?|best of|podcast)\b/;
function nonReviewReason(url, { aggregatorCited = false, vettedOutlet = false, outletListed = false } = {}) {
  let u;
  try { u = new URL(url); } catch { return 'unparseable-url'; }
  if (u.pathname === '/' || u.pathname === '') return 'homepage';
  const segs = decodeURIComponent(u.pathname).toLowerCase().split('/').filter(Boolean);
  const words = segs.join(' ').replace(/[-_]+/g, ' ');
  // A /news/ path whose last slug names a review counts when an aggregator cites it, or when the find is already tied to
  // a registry outlet by its source (Google News <source url>): Time Out and TheaterMania file reviews under /news/, and
  // the regular pipeline refuses /news/ only for unvetted SERP sources (domain-filters.js). BRO-6872.
  const lastSlug = segs[segs.length - 1].replace(/[-_]+/g, ' ');
  const newsReviewSlug = aggregatorCited ? /\breview\b/.test(lastSlug) : vettedOutlet && VETTED_NEWS_REVIEW_SLUG.test(lastSlug) && !VETTED_NEWS_NOT_REVIEW.test(lastSlug);
  const citedNewsReview = (s) => s === 'news' && newsReviewSlug && !ROUNDUP_SLUG.test(words);
  // A /features/ section whose path names a review is a review (The Independent files its Broadway reviews under
  // /theatre-dance/features/; A Few Good Men 2026 was lost to this rule, BRO-6066). The regular pipeline's rule
  // (domain-filters.js isFeatureSectionReviewPath, BRO-6585), so the two paths agree; a round-up still never passes.
  const featureReview = (s) => (s === 'features' || s === 'feature') && isFeatureSectionReviewPath(segs.join('/')) && !ROUNDUP_SLUG.test(words);
  // `outletListed`: the outlet's own review listing, read by its parser (SECTION_INDEX_PARSERS), vouches for the link. Lighting
  // & Sound America serves every story, reviews included, as /news/story.asp?ID=..., so its index finds were all refused
  // (101 of 101 2025-26 rows, A Few Good Men 2026 missed on time). Only the news segment stands down.
  const listedNews = (s) => s === 'news' && outletListed;
  if (segs.some((s) => NON_REVIEW_SEGMENTS.has(s) && !citedNewsReview(s) && !featureReview(s) && !listedNews(s))) return 'non-review-path';
  // An explicit "review" in the slug wins over a news word ("...-review-photos"): the review signal is the stronger claim.
  if (NON_REVIEW_SLUG.test(words) && !REVIEW_SIGNAL.test(words)) return 'non-review-slug';
  return null;
}

// Outlets that publish nothing on a show but its review and title the review with the show alone, no review word
// ("SCHOOL GIRLS ... DELIGHTFUL", "FINALLY: WAITING FOR LEFTY HAS ARRIVED"). Evidence (BRO-6872): every 2025-26 row of
// theirs in reviews.json lacks a review word (theaterpizzazz 67/67, nystagereview 339/339, offoffonline 181/181,
// theaterscene.net 214/214, theaterlife 156/156, thefrontrowcenter 131/131, pagesonstages 131/131), and their feeds read
// 2026-11-04 carried show-titled reviews only. Not frontmezzjunkies: its feed carries show-titled non-reviews ("...
// I'm Already Kicking Myself About Missing Sleuth"). A host here still needs the show's title in the headline or slug.
const REVIEW_WITHOUT_WORD_HOSTS = ['theaterpizzazz.com', 'nystagereview.com', 'offoffonline.com', 'theaterscene.net', 'theaterscene.com', 'theaterlife.com', 'thefrontrowcenter.com', 'pagesonstages.com', 'thekomisarscoop.com'];

// Outlets whose review headlines and slugs often carry no review word, but whose article pages tag every review. Vulture
// titles reviews editorially ("God Help Us, Every One: It's a Wonderful Life on Broadway", its-a-wonderful-life-on-
// broadway-god-help-us-every-one.html) and tags them "theater review" in article:tag / parsely-tags; its news pieces carry
// no such tag (checked 2026-11-24 on the IAWL review, a Seven Guitars review and two Broadway news stories). 47 of 138
// Vulture reviews in reviews.json since 2025-06 have no review word in the URL. The lane refused the IAWL review
// not-review-like for 2.5 hours on 2026-11-23, though Vulture's theater index listed it. A section-index find from one of
// these hosts with no review signal (from the section index, Google News or SERP, all source 'outlet-index') is no longer
// refused outright: its page is fetched, even when a feed already dated it, and must carry the review tag. Use
// REVIEW_WITHOUT_WORD_HOSTS instead only for an outlet that publishes nothing on a show but its review.
const PAGE_TAGGED_REVIEW_HOSTS = ['vulture.com'];
// Whole tags only, and never a bare "review": a page tagged "movie review" or a generic "review" keyword is not a theater review.
const PAGE_REVIEW_TAG = /^(?:theater review|theatre review|featuretype:review)$/i;
// A code point past 0x10FFFF makes String.fromCodePoint throw RangeError (BRO-5261 S12): keep such an entity as-is.
const codePointOr = (cp, raw) => (Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : raw);
const decodeTagEntities = (t) => t.replace(/&#x([0-9a-f]+);/gi, (m, h) => codePointOr(parseInt(h, 16), m))
  .replace(/&#(\d+);/g, (m, n) => codePointOr(Number(n), m)).replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&');

/** True when the article page's own tag metadata (article:tag, parsely-tags, keywords) names it a review. */
function pageTagsSayReview(html) {
  if (typeof html !== 'string' || !html) return false;
  const lists = [];
  const metaRe = /<meta\b[^>]*>/gi;
  let m;
  while ((m = metaRe.exec(html))) {
    const tag = m[0];
    if (!/(?:name|property)\s*=\s*["'](?:article:tag|parsely-tags|keywords|news_keywords)["']/i.test(tag)) continue;
    const content = /(?:^|\s)content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (content) lists.push(content[1] ?? content[2]);
  }
  return lists.some((list) => decodeTagEntities(list).split(',').some((t) => PAGE_REVIEW_TAG.test(t.replace(/\s+/g, ' ').trim())));
}

/** An outlet find whose page tags decide whether it is a review, because its host titles reviews with no review word. */
function pageTagDecides(c) {
  return !!c && c.source === 'outlet-index' && hostMatches(hostOf(c.url), PAGE_TAGGED_REVIEW_HOSTS);
}

/** A review-only outlet's page about this show: its host is in REVIEW_WITHOUT_WORD_HOSTS and the show's title is in the headline or slug. */
function hostSignalsReview(url, title, showTitle) {
  if (!showTitle || !hostMatches(hostOf(url), REVIEW_WITHOUT_WORD_HOSTS)) return false;
  return itemNamesShow(title || '', url, showTitle, laneMatchOpts());
}

/**
 * The headline is the show's title alone, give or take a trailing "(Broadway)" or star marks: how a titledReviews feed
 * (Bob's Theater Blog) heads its reviews. "Theater Bulletin: 'School Girls' To Livestream..." is not.
 */
function headlineIsShowTitle(headline, showTitle) {
  const { cleanSearchTitle } = require('../title-normalization');
  const norm = (t) => cleanSearchTitle(String(t || '').replace(/&quot;|&#39;|&#8217;/g, "'").replace(/&amp;/g, '&').replace(/\s*\([^)]*\)\s*$/, '').replace(/[*\u2605]+\s*$/, '').trim())
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const h = norm(headline);
  return !!h && h === norm(showTitle);
}

/** A positive review signal in the URL or the headline: required for feed and index finds. */
function hasReviewSignal(url, title) {
  return REVIEW_SIGNAL.test(`${title || ''} ${(() => { try { return decodeURIComponent(new URL(url).pathname); } catch { return ''; } })()}`.replace(/[-_]+/g, ' '));
}

/**
 * BRO-7748: a link the strict matcher refused that still partly names the show is reported, never admitted. Only a
 * review-like link (review word, a reviews-only source, or a review-only outlet) on a KNOWN outlet's host, at most
 * candidates per adapter per pass (nearMiss.MAX_NEAR_MISS_CANDIDATES_PER_ADAPTER, a flood cap; the alert cap applies after dedupe).
 */
function nearMissFind(item, show, budget, extra = {}) {
  if (!item || !item.url || budget.left <= 0) return null;
  // BRO-7793: a Google News item's link is a news.google.com wrapper; extra.outletUrl (the item's <source url>) names the
  // outlet and carries the review signal, while item.url (the wrapper) is what the alert shows.
  const basis = extra.outletUrl || item.url;
  const outlet = resolveOutletFromUrl(basis);
  if (!outlet) return null;
  const ownSignal = extra.reviewSignalGiven || hasReviewSignal(basis, item.title);
  if (!(ownSignal || hostMatches(hostOf(basis), REVIEW_WITHOUT_WORD_HOSTS))) return null;
  // When the review signal is the host alone (a review-without-word outlet), its news, gallery or homepage URLs are not
  // reviews: an extension story naming the show ("Blue Man Group ... extends through January", nystagereview
  // /news/extension-news/, BRO-7781 sim night) would page as a missed review. Items with their own review word or a
  // reviews-only feed are not refused here: TheaterMania and WhatsOnStage file real reviews under /news/.
  if (!ownSignal) {
    // nonReviewReason throws on a "//" path or a malformed %-escape; an index page's nav anchors reach here, and one throw
    // would discard the whole adapter's pass (Promise.allSettled). On a throw, err toward alerting.
    let why = null;
    try { why = nonReviewReason(basis, { vettedOutlet: true }); } catch { why = null; }
    if (nearMiss.INTENDED_REJECTIONS.has(why)) return null;
  }
  const signals = nearMiss.nearMissSignals({ ...item, url: basis }, show);
  if (!signals.length) return null;
  budget.left -= 1;
  return { url: item.url, title: item.title || '', source: extra.source || 'outlet-index', outletId: extra.outletId || outlet.outletId, via: extra.via, nearMiss: signals };
}
const nearMissBudget = () => ({ left: nearMiss.MAX_NEAR_MISS_CANDIDATES_PER_ADAPTER });

// The ensemble refuses selected text under 50 chars (ensemble-scorer.ts prepareScoringInput).
const EXCERPT_MIN_CHARS = 50;
const EXCERPT_MAX_CHARS = 1500;
/**
 * The quote an aggregator prints with each review it cites, keyed by canonical URL: the anchor's own entry block
 * (BWW "<p>Critic, <a>Outlet:</a> quote</p>", DTLI "<div class=review-item><p>quote</p><a>READ THE REVIEW</a></div>")
 * with the cited link removed (same-site links keep their words). A block that cites more than one review is a listing,
 * not an entry, and gives nothing. A <div> counts only when it is a review card (class contains "review"): any other
 * container can hold the page's own prose next to a single link.
 * The lane scores this excerpt when the review's own page is a paywall teaser (BRO-6066: WSJ was lost for good).
 */
function citedExcerpts(scopedHtml, pageUrl) {
  const $ = require('cheerio').load(String(scopedHtml || ''));
  const pageHost = hostOf(pageUrl);
  const keyOf = (el) => { const u = resolveUrl($(el).attr('href') || '', pageUrl); const h = u && hostOf(u); return h && h !== pageHost ? canonicalUrl(u) : null; };
  const out = new Map();
  $('a[href]').each((_, el) => {
    const key = keyOf(el);
    if (!key || out.has(key)) return;
    const blocks = [$(el).closest('p, li, blockquote'), $(el).closest('div[class*="review" i]')];
    for (const block of blocks) {
      if (!block.length) continue;
      const cited = new Set(block.find('a[href]').map((__, a) => keyOf(a)).get().filter(Boolean));
      if (cited.size !== 1) continue;
      const copy = block.clone();
      copy.find('script, style, img').remove();
      // A review card's header (DTLI: outlet logo/name, "<h2>critic</h2>", "<h3>date</h3>") is attribution, not the
      // quote. Kept, it led the excerpt ("New York Daily News Chris Jones December 6, 2026 But sexing up...") and
      // became the published pull quote (galileo-2026, 2026-12-06). A <p>/<li>/<blockquote> block (BWW) has no headings.
      // Attribution is short and holds no paragraph; a long or <p>-bearing node is review prose and stays.
      if (block.is('div')) copy.find('h1, h2, h3, h4, h5, h6, [class*="header" i], [class*="review_image" i]')
        .filter((_, el) => $(el).find('p').length === 0 && $(el).text().replace(/\s+/g, ' ').trim().length <= 120)
        .remove();
      copy.find('br').replaceWith(' '); // DTLI writes the critic as "Helen<br />Shaw"
      copy.find('a[href]').each((__, a) => { if (keyOf(a)) $(a).remove(); else $(a).replaceWith($(a).text()); });
      const text = copy.text().replace(/\s+/g, ' ').trim();
      if (text.length < EXCERPT_MIN_CHARS || text.length > EXCERPT_MAX_CHARS) continue;
      out.set(key, text);
      return;
    }
  });
  return out;
}

/** The verdict one aggregator thumb image shows ('Up' | 'Meh' | 'Down'), or null. BWW prints an <img> beside each
 *  critic (uptrans/middletrans/downtrans, or like-button-icon/midlike-button-icon/dislike-button-icon, alt "Thumbs Up");
 *  DTLI prints BigThumbs_UP/MEH/DOWN. Same mapping as scrape-bww-reviews.js and re-extract-aggregator-reviews.js. */
function thumbFromImage(src, alt) {
  const s = String(src || '').toLowerCase();
  const big = s.match(/bigthumbs_(up|meh|down)/);
  if (big) return { up: 'Up', meh: 'Meh', down: 'Down' }[big[1]];
  if (s.includes('downtrans') || s.includes('dislike-button-icon')) return 'Down';
  if (s.includes('middletrans') || s.includes('midlike-button-icon')) return 'Meh';
  if (s.includes('uptrans') || s.includes('like-button-icon')) return 'Up';
  const a = String(alt || '').toLowerCase();
  if (a.includes('thumbs up')) return 'Up';
  if (a.includes('thumbs sideways') || a.includes('thumbs mid')) return 'Meh';
  if (a.includes('thumbs down')) return 'Down';
  return null;
}

/**
 * The verdict an aggregator prints beside each review it cites, keyed by canonical URL: the thumb image inside the
 * anchor's own entry block (the same single-citation <p>/<li>/<blockquote>/review-card rule as citedExcerpts). A block
 * that cites more than one review, or shows two different thumbs, gives nothing. The scorer reads it as context for a
 * partial copy (inline-score.js aggregatorThumbs; BRO-6626 wired that side, BRO-9088 this one).
 */
function citedThumbs(scopedHtml, pageUrl) {
  const $ = require('cheerio').load(String(scopedHtml || ''));
  const pageHost = hostOf(pageUrl);
  const keyOf = (el) => { const u = resolveUrl($(el).attr('href') || '', pageUrl); const h = u && hostOf(u); return h && h !== pageHost ? canonicalUrl(u) : null; };
  const out = new Map();
  const conflicted = new Set(); // a URL the page cites twice with different verdicts: no thumb, never the first one
  $('a[href]').each((_, el) => {
    const key = keyOf(el);
    if (!key) return;
    for (const block of [$(el).closest('p, li, blockquote'), $(el).closest('div[class*="review" i]')]) {
      if (!block.length) continue;
      const cited = new Set(block.find('a[href]').map((__, a) => keyOf(a)).get().filter(Boolean));
      if (cited.size !== 1) continue;
      // A wrapper wider than any one entry (a page-level div that happens to match "review") is not an entry.
      if (block.text().replace(/\s+/g, ' ').trim().length > EXCERPT_MAX_CHARS) continue;
      const thumbs = new Set(block.find('img').map((__, img) => thumbFromImage($(img).attr('src'), $(img).attr('alt'))).get().filter(Boolean));
      if (thumbs.size !== 1) continue;
      const t = [...thumbs][0];
      if (out.has(key) && out.get(key) !== t) conflicted.add(key);
      else out.set(key, t);
      return;
    }
  });
  for (const k of conflicted) out.delete(k);
  return out;
}

/**
 * The outbound links an aggregator page cites, within its article body: other hosts only, none from the non-review
 * host list or redirect wrappers, no bare homepages. Returned canonical, in order, without duplicates, each with the
 * excerpt the page prints beside it (or null).
 */
function extractCitedLinks(html, pageUrl, { excludeHosts = [], preScoped = false } = {}) {
  const pageHost = hostOf(pageUrl);
  const seen = new Set();
  const out = [];
  // `preScoped`: `html` is already the story body (aggregatorStoryBody). Running bodyScope on it again would let a card
  // <article> nested inside the story stand in for the whole roundup (ship-check).
  const scoped = preScoped ? stripChrome(html) : bodyScope(html);
  let excerpts = new Map();
  try { excerpts = citedExcerpts(scoped, pageUrl); } catch { /* an excerpt is a bonus; the links still count */ }
  let thumbs = new Map();
  try { thumbs = citedThumbs(scoped, pageUrl); } catch { /* so is a thumb */ }
  for (const a of extractAnchors(scoped, pageUrl)) {
    const host = hostOf(a.url);
    if (!host || host === pageHost || hostMatches(host, NON_REVIEW_HOSTS) || hostMatches(host, excludeHosts)) continue;
    const key = canonicalUrl(a.url);
    if (!key || seen.has(key) || nonReviewReason(key) === 'homepage') continue;
    seen.add(key);
    out.push({ url: key, rawUrl: a.url, text: a.text, excerpt: excerpts.get(key) || null, thumb: thumbs.get(key) || null });
  }
  return out;
}

/** The article's publish time as an ISO string, from JSON-LD, article:published_time, itemprop or <time datetime>. */
function extractPublishDate(html) {
  const s = String(html || '');
  // Strongest source first, and the FIRST source present decides: falling through to a weaker one would let a
  // sidebar "related story" date stand in for the article's own.
  const tries = [
    [/"datePublished"\s*:\s*"([^"]+)"/i, s],
    [/<meta[^>]+(?:property|name)=["']article:published_time["'][^>]*content=["']([^"']+)["']/i, s],
    [/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']article:published_time["']/i, s],
    [/<meta[^>]+itemprop=["']datePublished["'][^>]*content=["']([^"']+)["']/i, s],
    [/<time\b[^>]*\bdatetime=["']([^"']+)["']/i, bodyScope(s)],
  ];
  // Arc XP pages (Columbia Spectator) carry no structured data; the article itself is the Fusion.globalContent object and
  // its top-level display_date is the date. Parsed as JSON, never regex-matched: the page also embeds related stories, each
  // with its own display_date.
  const arcAt = s.indexOf('Fusion.globalContent=');
  if (arcAt >= 0) {
    const start = arcAt + 'Fusion.globalContent='.length;
    const end = s.indexOf(';Fusion.', start);
    try {
      const gc = end > start ? JSON.parse(s.slice(start, end)) : null;
      const arcDate = gc && [gc.display_date, gc.first_publish_date, gc.publish_date].find((v) => typeof v === 'string' && v);
      if (arcDate) tries.push([/^(.*)$/, arcDate]);
    } catch { /* not the shape we know: no date from it */ }
  }
  // Talkin' Broadway pages carry no structured data: the date is in the "Theatre Review by {Critic} - {Month D, YYYY}" byline.
  const tb = s.match(/Theatre Review by\s*(?:<[^>]*>\s*)*\p{L}[\p{L}\w.'\u2019-]*(?:\s+\p{L}[\p{L}\w.'\u2019-]*){0,3}\s*(?:<[^>]*>\s*)*-\s*(?:<[^>]*>\s*)*([A-Z][a-z]+\.?\s+\d{1,2},\s+\d{4})/u);
  if (tb) tries.push([/^(.*)$/, tb[1]]);
  // Bylines a CMS writes as a styled element with no structured data (BRO-7199): Theatrely (Webflow) writes
  // <div class="publish-date">November 8, 2026 10:00 PM</div>, The Stage <span class="aos-ArticleDate ...">Nov 3, 2026</span>.
  // On Wanted's night the lane saw Theatrely's review 2.5 minutes after it went up, could not date it, and dropped it after
  // three reads; it was found by hand 76 minutes later. Taken only when the page has one such element (or all agree), so a
  // related-story card can never date the article.
  const bylines = [...s.matchAll(/<(?:div|span|p|time)\b[^>]*\bclass=["'][^"']*\b(?:publish-date|aos-ArticleDate)\b[^"']*["'][^>]*>\s*([A-Z][a-z]+\.?\s+\d{1,2},\s+\d{4})/g)].map((m) => m[1]);
  if (bylines.length && new Set(bylines).size === 1) tries.push([/^(.*)$/, bylines[0]]);
  for (const [re, scope] of tries) {
    const m = scope.match(re);
    if (!m) continue;
    const raw = m[1].trim();
    const written = raw.match(/^([A-Z][a-z]+)\.?\s+(\d{1,2}),\s+(\d{4})$/);
    if (written) {
      const mo = MONTHS.indexOf(written[1].slice(0, 3).toLowerCase());
      return mo < 0 ? null : `${written[3]}-${String(mo + 1).padStart(2, '0')}-${String(written[2]).padStart(2, '0')}`;
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
    if (/(Z|[+-]\d{2}:?\d{2})$/i.test(raw) && !Number.isNaN(Date.parse(raw))) return new Date(raw).toISOString();
    // No zone: the instant is unknown, but the calendar date the outlet wrote is safe inside a +/-1 day window.
    const day = raw.match(/^(\d{4}-\d{2}-\d{2})T/);
    return day ? day[1] : null;
  }
  return null;
}

// ---- adapters: { name, kind, phase, discover({ show, night, fetchText, limit }) -> candidates[] } ---------------
// candidate: { url, source: 'aggregator'|'outlet-index', aggregatorCited?, publishDate?, title?, needsDate?, via, outletId? }

/** An aggregator page's cited links as candidates; `excerptField` is the review-file field (excerpt-fields.js) its quotes go in. */
// `thumbField` is the review-file field the aggregator's verdict goes in (bwwThumb / dtliThumb); null for an aggregator the
// scorer has no thumb field for (Playbill Verdict).
function citedCandidates(links, via, excerptField, aggregatorDate = null, thumbField = null) {
  return links.map((l) => ({ url: l.url, fetchUrl: l.rawUrl, title: l.text, source: 'aggregator', aggregatorCited: true, via, ...(aggregatorDate ? { aggregatorDate } : {}), ...(l.excerpt ? { excerpts: { [excerptField]: l.excerpt } } : {}), ...(thumbField && l.thumb ? { aggregatorThumbs: { [thumbField]: l.thumb } } : {}) }));
}

/**
 * The calendar date of the roundup page that cites a review (its own publish date, else the -YYYYMMDD BWW writes in its
 * article URL). The lane gives a cited review whose own page carries no date this one, marked provisional, instead of
 * holding it for hours (BRO-7587: Cititour's page has no date; the lane dropped it after 3 reads, the regular pipeline
 * stamped the same roundup date 3 hours later).
 */
function roundupPageDate(html, pageUrl, timeZone) {
  const iso = extractPublishDate(html);
  // extractPublishDate returns a UTC instant: a 10pm Eastern post is the next day in UTC, so read the calendar day in the market's zone.
  const day = iso ? calendarDateIn(iso, timeZone || undefined) : null;
  if (day) return day;
  const u = String(pageUrl || '').match(/-(20\d{2})(\d{2})(\d{2})(?:[/?#]|$)/);
  return u ? `${u[1]}-${u[2]}-${u[3]}` : null;
}

/**
 * A review roundup that cites no review on a known outlet is a page the lane cannot read (a layout change, a card picked as the
 * body), not a roundup without reviews: BWW's and Playbill's both parsed to one podcast or sidebar link for a whole
 * night, silently (BRO-6066). Throwing puts it in the pass's errors, so the shadow report names it.
 */
function requireKnownOutletLinks(links, pageUrl, name) {
  // A known outlet's review-shaped link: Broadway Podcast Network is a registered outlet, its episode page is not a review.
  if (!links.some((l) => resolveOutletFromUrl(l.url) && !nonReviewReason(l.url, { aggregatorCited: true }))) {
    throw new Error(`${name}: roundup ${pageUrl} parsed to ${links.length} cited link(s), no review on a known outlet; page layout changed?`);
  }
  return links;
}

// BRO-8672: how many passes a miss of the census's own roundup lookup (discoverBwwRoundupUrl) stands before it is asked
// again, and how many of its candidates are read per try.
const BWW_DISCOVER_RETRY_PASSES = 3;
const BWW_DISCOVER_MAX_PAGES = 2;
const BWW_REVIEWS_LISTING_URL = 'https://www.broadwayworld.com/reviews/';

function bwwRoundupAdapter({ homeUrl = 'https://www.broadwayworld.com/', discoverUrl = null } = {}) {
  const refusedStored = new Set();
  // BRO-8672 (Inter Alia 2026-12-01): the homepage did not link the roundup and the show had no stored URL, so the lane
  // never read it, while the watchdog census found it at 04:49Z through discoverBwwRoundupUrl (the BWW section page,
  // then the cheap /reviews/ listing). The adapter now asks the same lookup, through the lane's own fetch (recorded and
  // bounded; the paid Browserbase tier is never used), at most once per BWW_DISCOVER_RETRY_PASSES passes until a page
  // dated at this opening is found. A page dated elsewhere is refused for the night; an undated body stays retryable.
  const discover = discoverUrl || ((show, opts) => require('../bww-rr-discover').discoverBwwRoundupUrl(show, opts));
  // `found` keeps the URL only: the roundup is a live page that gains reviews all night, so every later pass re-reads it.
  // `skipSection` sends the next try straight to the /reviews/ listing when every section candidate failed the date
  // check (the section can list only older roundups of the same title, which would otherwise hide tonight's).
  let found = null; let missesSince = 0; let asked = false; let skipSection = false; const refused = new Set();
  const fromLookup = async (show, fetchText, homeHtml) => {
    if (found) return { page: found, html: null };
    if (asked && ++missesSince < BWW_DISCOVER_RETRY_PASSES) return null;
    asked = true; missesSince = 0;
    const { extractRoundupAnchors } = require('../bww-homepage-scan');
    const { sectionUrlForShow } = require('../bww-rr-discover');
    const anchorsAt = async (url) => {
      if (url === homeUrl && homeHtml) return extractRoundupAnchors(homeHtml);
      try { return extractRoundupAnchors(await fetchText(url)); } catch { return []; }
    };
    let res = null;
    try {
      res = await discover(show, {
        fetchSectionAnchors: (s) => (skipSection ? Promise.resolve([]) : anchorsAt(sectionUrlForShow(s))),
        fetchCheapAnchors: () => anchorsAt(BWW_REVIEWS_LISTING_URL),
        skipReviewsPhp: true, paidCanary: false,
      });
    } catch { res = null; }
    const urls = res ? [res.url, ...((res.candidates || []).map((c) => c && c.url))] : [];
    const pages = [...new Set(urls.filter((u) => typeof u === 'string' && /^https:\/\/(?:www\.)?broadwayworld\.com\//i.test(u)))];
    for (const page of pages.filter((p) => !refused.has(p)).slice(0, BWW_DISCOVER_MAX_PAGES)) {
      let html = '';
      try { html = await fetchText(page); } catch { continue; }
      if (pageDatedNear(html, show)) { found = page; return { page, html }; }
      if (html && extractPublishDate(html)) refused.add(page);
    }
    skipSection = !skipSection && !!res && res.via === 'section';
    return null;
  };
  return {
    name: 'bww-roundup', kind: 'aggregator', phase: 'cheap',
    async discover({ show, fetchText, timeZone }) {
      // The homepage only lists the last few days. A show that has scrolled off (a busy week, a layout change, any replay
      // older than a few days) falls back to the roundup URL the show already has on record (BRO-6872), then to the
      // census's lookup (BRO-8672).
      const homeHtml = await fetchText(homeUrl);
      let roundup = findBWWRoundupLinkOnHomepage(homeHtml, show.title, { openingDate: show.openingDate, showId: show.id });
      let html = null;
      if (!roundup) {
        // The stored URL is trusted only when the page itself is dated at this opening: a stored value can belong to
        // another production (a copied record, a revival), and the links it cites skip the night window.
        const stored = storedBwwRoundup(show);
        if (stored && !refusedStored.has(stored)) {
          const storedHtml = await fetchText(stored);
          if (pageDatedNear(storedHtml, show)) { roundup = stored; html = storedHtml; } else refusedStored.add(stored);
        }
      }
      if (!roundup) {
        const hit = await fromLookup(show, fetchText, homeHtml);
        if (!hit) return [];
        roundup = hit.page; html = hit.html;
      }
      const pageHtml = html || await fetchText(roundup);
      const links = requireKnownOutletLinks(storyCitedLinks(pageHtml, roundup, BWW_STORY), roundup, 'bww-roundup');
      return citedCandidates(links, roundup, 'bwwExcerpt', roundupPageDate(pageHtml, roundup, timeZone), 'bwwThumb');
    },
  };
}

function storedBwwRoundup(show) {
  const u = String((show && show.bwwRoundupUrl) || '');
  return /^https:\/\/(?:www\.)?broadwayworld\.com\/article\//i.test(u) ? u : null;
}

// An aggregator page reached by a fallback (not linked from today's homepage) counts only when it was published within
// this many days of the show's opening: DTLI and BWW publish a show's page on its opening night, and an older
// production's page under the same title is otherwise indistinguishable (BRO-6872 review: other-desert-cities-2026
// resolved to DTLI's 2011 page). Its cited links are admitted with no per-link date check, so this is the only guard.
const FALLBACK_PAGE_MAX_DAYS = 7;
// BRO-8782: a press night can be embargoed up to 30 days after openingDate (press-night-embargo.js), and the page is
// published when reviews drop, so the window is anchored on the show's press night as well as its openingDate.
// `anchor` is a date string, a list of them, or a show object ({ openingDate, reviewEmbargoAt, ... }).
function pageDatedNear(html, anchor, maxDays = FALLBACK_PAGE_MAX_DAYS) {
  let days = anchor;
  if (anchor && typeof anchor === 'object' && !Array.isArray(anchor)) {
    days = [anchor.openingDate];
    try { days.push(require('../press-night-embargo').pressNightDate(anchor)); } catch { /* openingDate alone */ }
  }
  const opens = [].concat(days).map((d) => Date.parse(String(d || '').slice(0, 10))).filter(Number.isFinite);
  if (!opens.length) return false;
  const when = Date.parse(extractPublishDate(html) || '');
  return Number.isFinite(when) && opens.some((open) => Math.abs(when - open) <= maxDays * 86400e3);
}

const DTLI_SLUG_SUFFIX = /^-(?:\d{1,2}|bway|broadway|\d{4})$/;
/**
 * DTLI show pages the sitemap offers for this show, newest-looking first: "<slug>-2", "<slug>-bway" before "<slug>".
 * With no title match, falls back to word runs of `show.title` that the sitemap lists (see below).
 */
function dtliSitemapPages(result, show) {
  const all = result && result.sitemapSlugs ? [...result.sitemapSlugs] : [];
  const out = [];
  let candidates = (result && result.candidates) || [];
  // No title match: DTLI may file the show under part of its title ("Billy Crystal 860" is "860-2"). Try the
  // title's leading and trailing word runs that the sitemap really has, longest first. Each page is still kept only
  // when it is dated at this opening, so an older show under that short name is never taken. A one-word run must
  // carry a digit ("860"): a common word ("night", "two") could name another show opening the same week, and a
  // dated page is admitted with its cited links. Not tried when a title match exists but is dated elsewhere.
  if (!candidates.length && show && show.title) {
    const words = require('../dtli-slug-discover').slugify(show.title).split('-').filter(Boolean);
    const runs = [];
    for (let n = words.length - 1; n >= 1; n--) runs.push(words.slice(0, n).join('-'), words.slice(words.length - n).join('-'));
    const has = (slug) => all.some((x) => x === slug || (x.startsWith(`${slug}-`) && DTLI_SLUG_SUFFIX.test(x.slice(slug.length))));
    // Multi-word: must not end on a filler word ("death-of"), nor start on one other than an article ("of-mice").
    const filler = /^(the|a|an|and|of|in|on|at|to|for)$/;
    const distinctive = (r) => {
      const w = r.split('-');
      if (w.length === 1) return /\d/.test(r) && r.length >= 3;
      return !filler.test(w[w.length - 1]) && (/^(the|a|an)$/.test(w[0]) || !filler.test(w[0]));
    };
    candidates = runs.filter((r, i) => runs.indexOf(r) === i && distinctive(r) && has(r))
      .map((slug) => ({ slug, listedOnly: true }));
  }
  for (const c of candidates) {
    const variants = all.filter((x) => x.startsWith(`${c.slug}-`) && DTLI_SLUG_SUFFIX.test(x.slice(c.slug.length)))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    // A fallback run gets at most 2 pages, so one run cannot use up the fetch cap before a later run is tried.
    const pages = c.listedOnly ? [...variants, c.slug].filter((x) => all.includes(x)).slice(0, 2) : [...variants, c.slug];
    for (const slug of pages) if (!out.includes(slug)) out.push(slug);
  }
  return out.map((slug) => `https://didtheylikeit.com/shows/${slug}/`);
}

// How many passes a DTLI sitemap miss stands before the sitemap is asked again (the show page can appear mid-night).
const DTLI_SITEMAP_RETRY_PASSES = 5;
const DTLI_SITEMAP_MAX_PAGES = 4;
function dtliAdapter({ homeUrl = 'https://didtheylikeit.com/', findInSitemap } = {}) {
  // The homepage lists recent shows only. When it does not link this show, DTLI's own sitemap is asked (the lookup
  // gather-reviews uses), at most once per DTLI_SITEMAP_RETRY_PASSES passes until a page dated at this opening is found.
  // Through the lane's own fetch, so the reads are recorded and bounded; the numbered-sitemap probe (up to 20 paid
  // fetches) is skipped when the sitemap index itself fails.
  const lookup = findInSitemap || (async (show, fetchText) => {
    const dtli = require('../dtli-slug-discover');
    let indexOk = false;
    const httpGet = async (u) => {
      if (!/sitemap_index\.xml$/.test(u) && !indexOk) return { ok: false, body: '' };
      try { const body = await fetchText(u); const ok = Boolean(body); if (/sitemap_index\.xml$/.test(u)) indexOk = ok; return { ok, body: body || '' }; } catch { return { ok: false, body: '' }; }
    };
    return dtliSitemapPages(await dtli.discoverDtliSlug(show, { fetchSlugs: () => dtli.fetchDtliShowSlugIndex({ httpGet }) }), show);
  });
  // A page dated at another opening keeps that publish date, so it is not fetched again on later sitemap retries.
  // An undated body (a challenge or error page) stays retryable.
  let found = null; let missesSince = 0; let asked = false; const refused = new Set();
  const fromSitemap = async (show, fetchText) => {
    if (found) return found;
    if (asked && ++missesSince < DTLI_SITEMAP_RETRY_PASSES) return null;
    asked = true; missesSince = 0;
    let pages = [];
    try { pages = [].concat((await lookup(show, fetchText)) || []); } catch { pages = []; }
    for (const page of pages.filter((p) => !refused.has(p)).slice(0, DTLI_SITEMAP_MAX_PAGES)) {
      let html = '';
      try { html = await fetchText(page); } catch { continue; }
      if (pageDatedNear(html, show)) { found = { page, html }; return found; }
      if (html && extractPublishDate(html)) refused.add(page);
    }
    return null;
  };
  return {
    name: 'dtli', kind: 'aggregator', phase: 'cheap', fetchTimeoutMs: SLOW_AGGREGATOR_TIMEOUT_MS,
    async discover({ show, fetchText }) {
      const linked = findDTLIShowLinkOnHomepage(await fetchText(homeUrl), show);
      const page = linked || (await fromSitemap(show, fetchText) || {}).page;
      if (!page) return [];
      return citedCandidates(extractCitedLinks(await fetchText(page), page), page, 'dtliExcerpt', null, 'dtliThumb');
    },
  };
}

// The shared feed parser returns pubDate as a Date, parsed in the SERVER's zone when the feed wrote none, and an Atom
// <updated> is the last edit, not the publish time. Neither is a trustworthy instant, so the raw text is re-read:
//   - RSS pubDate / dc:date WITH a zone: the instant, used as is.
//   - zoneless RSS date, or any Atom <updated>: only the calendar day the feed wrote, as a fallback; the article page
//     decides the date (needsDate) and the fallback stands only when the page has none.
const ZONE_SUFFIX = /(Z|GMT|UTC?|UT|[ECMP][SD]T|[+-]\d{2}:?\d{2})\s*$/i;
function writtenDay(raw) {
  const iso = String(raw).match(/^(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  const rfc = String(raw).match(/(\d{1,2})\s+([A-Za-z]{3})[a-z]*\.?\s+(\d{4})/);
  const mo = rfc ? MONTHS.indexOf(rfc[2].toLowerCase()) : -1;
  return mo < 0 ? null : `${rfc[3]}-${String(mo + 1).padStart(2, '0')}-${String(rfc[1]).padStart(2, '0')}`;
}
function feedDateInfo(raw, { atom, published }) {
  const text = String(raw || '').trim();
  if (!text) return { publishDate: null, fallbackDate: null, needsDate: true };
  // Atom <updated> is the last edit: the day the entry was PUBLISHED, when it says, is the better fallback.
  if (atom && published) return { publishDate: null, fallbackDate: writtenDay(published) || writtenDay(text), needsDate: true };
  if (!atom && ZONE_SUFFIX.test(text) && !Number.isNaN(Date.parse(text))) return { publishDate: new Date(text).toISOString(), fallbackDate: null, needsDate: false };
  return { publishDate: null, fallbackDate: writtenDay(text), needsDate: true };
}
/** parseFeedItems plus the date evidence above, keyed by the raw link of each item/entry block. */
function parseFeedEntries(xml) {
  const text = String(xml || '');
  const atom = text.includes('<feed') && text.includes('<entry');
  const dates = new Map();
  for (const m of text.matchAll(/<(item|entry)[\s>]([\s\S]*?)<\/\1>/gi)) {
    const block = m[2];
    const link = ((block.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/) || block.match(/<link[^>]*href=["']([^"']+)["']/) || block.match(/<link[^>]*>([\s\S]*?)<\/link>/) || [])[1] || '').trim();
    const grab = (tag) => (block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i')) || [])[1];
    const raw = atom ? (grab('updated') || grab('published')) : (grab('pubDate') || grab('dc:date'));
    const onlyPublished = atom && !grab('updated');
    if (link) dates.set(link, onlyPublished ? { ...feedDateInfo(raw, { atom: false }) } : feedDateInfo(raw, { atom, published: atom ? grab('published') : undefined }));
  }
  return parseFeedItems(text).map((it) => ({ ...it, date: dates.get(it.link) || feedDateInfo('', { atom }) }));
}

/**
 * Feeds and section pages come from lane-sources.js (BRO-6872): ALL_FEEDS for the market as before (the lane read no feed
 * at all on 2026-10-29 and missed New York Theater, BRO-6066), plus the outlet-listing poller's feeds and listing pages and
 * the lane's own extras, so every outlet that publishes on opening night has a source the lane polls.
 */
function defaultLaneFeeds(show) {
  return laneSources.laneFeeds(show);
}

function defaultLaneMissingOutlets(show) {
  const london = /west[-\s]?end/i.test(`${show?.market || ''} ${show?.category || ''}`);
  const domains = new Set();
  return Object.entries(require('../../../data/outlet-registry.json').outlets)
    .filter(([, o]) => o.tier <= 2 && o.domain && (o.isDualMarket || o.region === 'dual' ||
      (london ? o.region === 'london' : !o.region || ['us', 'nyc'].includes(o.region))))
    .sort((a, b) => a[1].tier - b[1].tier)
    // Sunday editions sharing a domain would issue the exact same site query.
    .filter(([, o]) => { if (domains.has(o.domain)) return false; domains.add(o.domain); return true; })
    .map(([id]) => id);
}

function defaultLaneSectionIndexes(show) {
  return laneSources.laneSectionIndexes(show, { eligibleT1: new Set(defaultLaneMissingOutlets(show)) });
}

/**
 * The next window of at most `max` sources, moving on each call, so a list longer than the cap is read in turn, a window
 * per pass, and every source is read within ceil(n / max) passes.
 */
/**
 * True when a direct fetch never got an HTTP answer: undici's "fetch failed" (refused, reset, DNS) or the 10 s direct
 * timeout. An HTTP status, a challenge page or the lane's own pass deadline is an answer, so it is false.
 */
function unreachableFromRunner(e) {
  if (!e) return false;
  if (e.name === 'TimeoutError' || e.name === 'AbortError') return true;
  // By message too: a recorded night replays errors from their message alone (recording-night.js replayFetchFrom).
  return /^fetch failed\b|^(?:The|This) operation was aborted/.test(String(e.message || ''));
}

function rotatingWindow(max) {
  let turn = 0;
  return (all) => {
    if (max <= 0) return [];
    if (all.length <= max) return all;
    const start = (turn++ * max) % all.length;
    return [...all, ...all].slice(start, start + max);
  };
}

/** Why a fetched body is not a readable feed (feedBodyProblem), or null. */
function notAFeed(body) {
  let items = [];
  try { items = parseFeedEntries(body); } catch { /* unparseable: judged on the body alone */ }
  return feedBodyProblem(body, items);
}

/** Shared by driver and shadow: only still-missing outlets can spend a SERP query. */
function laneMissingOutlets({ show, seen, adaptersConfig = {} }) {
  const have = new Set([...seen].map(u => (resolveOutletFromUrl(u) || {}).outletId).filter(Boolean));
  const registry = require('../../../data/outlet-registry.json').outlets;
  const haveDomains = new Set([...have].map(id => registry[id]?.domain).filter(Boolean));
  return (adaptersConfig.missingOutlets ?? defaultLaneMissingOutlets(show))
    .filter(id => !have.has(id) && !haveDomains.has(registry[id]?.domain));
}

/**
 * `feeds` omitted: defaultLaneFeeds(show). Regular and direct-only feeds each rotate in their own window of
 * MAX_FEEDS_PER_PASS and MAX_DIRECT_FEEDS_PER_PASS, so every feed is read within ceil(n / window) passes of its kind.
 */
function rssAdapter({ feeds, matchOpts } = {}) {
  const nextRegular = rotatingWindow(MAX_FEEDS_PER_PASS);
  const nextDirect = rotatingWindow(MAX_DIRECT_FEEDS_PER_PASS);
  const paid = new Map(); // feed url -> { at: pass of its last paid read, fails: paid reads failed in a row }
  const chain = new Map(); // regular feed url -> { fails: reads failed in a row, restUntil: first pass it is read again }
  let pass = 0; let paidReads = 0;
  return {
    name: 'rss', kind: 'feed', phase: 'cheap',
    async discover({ show, night, fetchText, slowFetchText, health = NOOP_HEALTH }) {
      const readDirectFeed = async (feed) => {
        const { url } = feed;
        try {
          const body = await fetchText(url, { directOnly: true });
          // BRO-8749: a captcha page can answer 200 (Front Row Center, all night on 2026-12-16 and 12-19), so it never threw.
          if (feed.retryBlocked && notAFeed(body)) throw new Error(`Direct fetch returned empty or blocked content (${notAFeed(body)})`);
          return body;
        } catch (e) {
          const p = paid.get(url) || { at: -Infinity, fails: 0 };
          const retryable = unreachableFromRunner(e) || (feed.retryBlocked && /^Direct fetch (?:failed: 403\b|returned empty or blocked content)/.test(String(e.message || '')));
          if (retryable && pass - p.at < PAID_FEED_REST_PASSES && p.fails === 0) {
            // BRO-7779 ship-check: a direct-only feed served by its paid read (resting between paid reads) is not a failing
            // source. Recording these would end and restart a failure streak every PAID_FEED_REST_PASSES passes.
            const rest = new Error(`resting between paid reads: ${(e && e.message) || e}`); rest.paidResting = true; throw rest;
          }
          if (!retryable || pass - p.at < PAID_FEED_REST_PASSES || p.fails >= PAID_FEED_MAX_FAILS || paidReads >= PAID_FEED_RUN_MAX) throw e;
          p.at = pass; paidReads += 1; paid.set(url, p);
          // Bright Data can take longer than the cheap 15 s cap, and a read cut off there is billed all the same.
          try {
            const body = await (slowFetchText || fetchText)(url, { tiers: PAID_FEED_TIERS });
            if (notAFeed(body)) throw new Error(`paid read returned no feed (${notAFeed(body)})`);
            p.fails = 0;
            return body;
          } catch (paidErr) {
            // Withheld by the pre-embargo window: nothing was read or billed, so ask again next pass.
            if (paidErr.laneDeferred) { paidReads -= 1; p.at = -Infinity; throw paidErr; }
            p.fails += 1;
            throw paidErr;
          }
        }
      };
      const out = [];
      const all = feeds || defaultLaneFeeds(show);
      pass += 1;
      const resting = (f) => !f.directOnly && (chain.get(f.url)?.restUntil ?? 0) > pass;
      const batch = [...nextRegular(all.filter((f) => !f.directOnly)), ...nextDirect(all.filter((f) => f.directOnly))].filter((f) => !resting(f));
      // BRO-7779 item 5: every feed is expected tonight; a failed read or an unparseable body is counted, never just skipped.
      health.expect(all.map((f) => f.url), { adapter: 'rss' });
      const readChainFeed = async (url) => {
        const c = chain.get(url) || { fails: 0, restUntil: 0 };
        try {
          const body = await fetchText(url);
          chain.delete(url);
          return body;
        } catch (e) {
          c.fails += 1;
          if (c.fails >= CHAIN_FEED_MAX_FAILS) c.restUntil = pass + CHAIN_FEED_REST_PASSES;
          chain.set(url, c);
          throw e;
        }
      };
      // Side by side: one after another, a dozen slow feeds could use up the pass deadline and starve the date checks that
      // run after the adapters (ship-check). A dead feed never hides the others.
      const bodies = await Promise.allSettled(batch.map((feed) => (feed.directOnly ? readDirectFeed(feed) : readChainFeed(feed.url))));
      const mo = matchOpts || laneMatchOpts();
      const budget = nearMissBudget();
      for (const [i, feed] of batch.entries()) {
        const hmeta = { adapter: 'rss', outletId: feed.outletId };
        if (bodies[i].status !== 'fulfilled' && bodies[i].reason && bodies[i].reason.paidResting) continue;
        if (bodies[i].status !== 'fulfilled') { health.record(feed.url, { ok: false, error: bodies[i].reason, ...hmeta }); continue; }
        let items;
        try { items = parseFeedEntries(bodies[i].value); } catch (e) { health.record(feed.url, { ok: false, error: `parse: ${(e && e.message) || e}`, ...hmeta }); continue; }
        const problem = feedBodyProblem(bodies[i].value, items);
        health.record(feed.url, problem ? { ok: false, error: problem, ...hmeta } : { ok: true, ...hmeta });
        for (const it of items) {
          if (!it.link) continue;
          // fuzzy: an outlet's own typo in headline + slug (CATERINA, BRO-4001).
          // BRO-7791: a one-word lead ("Review: Dollygram Glitters on Broadway") passes only with every corroboration.
          const leadOk = () => hostOf(it.link) === hostOf(feed.url) && corroboratedLeadWord({ url: it.link, title: it.title }, show,
            { night, direct: true, outletId: feed.outletId, reviewCue: feed.reviewsOnly === true || hasReviewSignal(it.link, it.title) }).admit;
          if (!itemNamesShow(it.title, it.link, show.title, mo) && !leadOk()) {
            const nm = hostOf(it.link) === hostOf(feed.url) && nearMissFind({ url: it.link, title: it.title }, show, budget, { via: feed.name || feed.url, outletId: feed.outletId, reviewSignalGiven: feed.reviewsOnly });
            if (nm) out.push(nm);
            continue;
          }
          // The feed's own item: same host, or a host the registry maps to the feed's outlet (Culture Sauce's feed is on
          // culturesauce.net, its reviews on culturesauce.com; Theater Scene's on .net and .com).
          const ownHost = hostOf(it.link) === hostOf(feed.url) || (!!feed.outletId && (resolveOutletFromUrl(it.link) || {}).outletId === feed.outletId);
          // A reviews-only feed's own item is a review whatever its headline says; a link off the feed's host is not vouched for.
          out.push({ url: it.link, title: it.title, source: 'outlet-index', ...it.date, via: feed.name || feed.url, outletId: ownHost ? feed.outletId : undefined, ...(ownHost ? { vettedOutlet: true } : {}), ...(ownHost && (feed.reviewsOnly || (feed.titledReviews && headlineIsShowTitle(it.title, show.title))) ? { reviewSignalGiven: true } : {}) });
        }
      }
      return out;
    },
  };
}

/**
 * Plain sweep of an outlet's own section index page(s): same-host links that name the show. Dates are confirmed per article.
 * Pinned pages (tier-1 outlets) are read every pass; the rest rotate in the remaining MAX_SOURCES_PER_ADAPTER slots, a
 * window per pass. The pass's pages are fetched side by side.
 */
/**
 * Outlets whose section index needs its own reader. Lighting & Sound America's story links carry no title or date words
 * (story.asp?ID=TNQ36D), and the date sits in the index card, not on the story page in a form extractPublishDate reads.
 * The regular pipeline's parser keeps only "Theatre in Review:" headlines naming the show and dates each from its card.
 */
const SECTION_INDEX_PARSERS = {
  'lighting-and-sound-america': (html, show) => require('../lighting-sound-america-discovery').parseLightingSoundAmericaIndex(html, show.title, show)
    .map((r) => ({ url: r.url, title: `Theatre in Review: ${show.title}`, publishDate: r.publishDate })),
};

function sectionIndexAdapter({ outlets, matchOpts } = {}) {
  let nextWindow = null; let slots = null;
  return {
    name: 'section-index', kind: 'outlet-index', phase: 'cheap',
    async discover({ show, night, fetchText, health = NOOP_HEALTH }) {
      const out = [];
      const all = outlets ?? defaultLaneSectionIndexes(show);
      health.expect(all.map((o) => o.indexUrl), { adapter: 'section-index' });
      const pinned = all.filter((o) => o.pinned);
      const free = Math.max(1, MAX_SOURCES_PER_ADAPTER - pinned.length);
      if (slots !== free) { slots = free; nextWindow = rotatingWindow(free); }
      const batch = [...pinned, ...nextWindow(all.filter((o) => !o.pinned))];
      const pages = await Promise.allSettled(batch.map((o) => fetchText(o.indexUrl, { directOnly: true })));
      const mo = matchOpts || laneMatchOpts();
      const budget = nearMissBudget();
      for (const [i, o] of batch.entries()) {
        if (pages[i].status !== 'fulfilled') { health.record(o.indexUrl, { ok: false, error: pages[i].reason, adapter: 'section-index', outletId: o.outletId }); continue; }
        const html = pages[i].value;
        const problem = indexBodyProblem(html);
        health.record(o.indexUrl, problem ? { ok: false, error: problem, adapter: 'section-index', outletId: o.outletId } : { ok: true, adapter: 'section-index', outletId: o.outletId });
        const host = hostOf(o.indexUrl);
        const parse = SECTION_INDEX_PARSERS[o.outletId];
        if (parse) {
          for (const r of parse(html, show)) out.push({ ...r, source: 'outlet-index', via: o.indexUrl, outletId: o.outletId, outletListed: true, vettedOutlet: true, reviewSignalGiven: true });
          continue;
        }
        for (const a of extractAnchors(indexScope(html), o.indexUrl)) {
          if (hostOf(a.url) !== host || new URL(a.url).pathname === new URL(o.indexUrl).pathname) continue;
          // BRO-7791: a one-word lead ("Review: Dollygram Glitters on Broadway") passes only with every corroboration.
          const leadOk = () => corroboratedLeadWord({ url: a.url, title: a.text }, show, { night, direct: true, outletId: o.outletId, reviewCue: hasReviewSignal(a.url, a.text) }).admit;
          if (!itemNamesShow(a.text, a.url, show.title, mo) && !leadOk()) {
            const nm = nearMissFind({ url: a.url, title: a.text }, show, budget, { via: o.indexUrl, outletId: o.outletId });
            if (nm) out.push(nm);
            continue;
          }
          // Same host as the outlet's own index page: tied to that registry outlet by its source, like a Google News <source url>
          // find. TheaterMania and Time Out file reviews under /news/ ("/news/review-...", "/newyork/news/broadway-review-..."),
          // so without this every TheaterMania index find was refused (309 of 309 2025-26 rows), BRO-6872.
          out.push({ url: a.url, title: a.text, source: 'outlet-index', publishDate: null, needsDate: true, via: o.indexUrl, outletId: o.outletId, vettedOutlet: true });
        }
      }
      return out;
    },
  };
}

/** Show Score: the "Read more" outlet links on the show's critic-review tiles. Show-page-vouched, so aggregator claims. */
function showScoreAdapter({ urlMap = {}, allShows = [] } = {}) {
  return {
    name: 'show-score', kind: 'aggregator', phase: 'cheap', fetchTimeoutMs: SLOW_AGGREGATOR_TIMEOUT_MS,
    async discover({ show, fetchText }) {
      const ss = require('../show-score-discover');
      // Without the curated map or the full show list the same-title guards are off, and a revival's constructed URL can be
      // its predecessor's page (these links are admitted with no date check). Refuse rather than guess.
      if (!(urlMap && urlMap[show.id]) && !(allShows && allShows.length)) return [];
      const page = ss.showScoreUrlForShow(show, urlMap, allShows);
      if (!page) return [];
      // fetchAllShowScoreReviewUrls swallows fetch errors; keep the first one so an outage is reported, not read as "no reviews".
      let firstError = null;
      const urls = await ss.fetchAllShowScoreReviewUrls(page, async (u) => { try { return await fetchText(u); } catch (e) { firstError = firstError || e; throw e; } });
      if (!urls.length && firstError) throw firstError;
      return urls.filter((u) => !hostMatches(hostOf(u), NON_REVIEW_HOSTS)).map((u) => ({ url: u, title: '', source: 'aggregator', aggregatorCited: true, via: page }));
    },
  };
}

/**
 * A Playbill article's own text. Playbill wraps its story in <main>, but the related-story cards on the page are each an
 * <article>, so bodyScope's "first <article>" is a one-link card and the roundup's citations were never read (BRO-6066,
 * The Imaginary Invalid: 0 links instead of 13). The story body is the page's `.prose` block. With no such block the
 * whole page goes to bodyScope as before. The block can hold more links than one card did; extractCitedLinks still drops
 * same-host links, and each off-host one must resolve to a known outlet.
 */
const PLAYBILL_STORY = 'main .prose';
function playbillArticleBody(html) {
  return aggregatorStoryBody(html, PLAYBILL_STORY) || html;
}

/** The blocks of a page matching `selector`, joined, or null when none match. */
function aggregatorStoryBody(html, selector) {
  const $ = require('cheerio').load(String(html || ''));
  const blocks = $(selector);
  return blocks.length ? blocks.map((_, el) => $.html(el)).get().join('\n') : null;
}

/** An aggregator page's cited links: from its story body when `selector` finds it, else from bodyScope as before. */
function storyCitedLinks(html, pageUrl, selector) {
  const story = aggregatorStoryBody(html, selector);
  return story ? extractCitedLinks(story, pageUrl, { preScoped: true }) : extractCitedLinks(html, pageUrl);
}

/**
 * A BWW Review Roundup's own text. The same trap as Playbill's: BWW now puts ticket-deal and podcast cards on the page as
 * <article> elements while the roundup body is a <div class="disnep-area"> inside <main>, so bodyScope's "first <article>"
 * read one podcast link and none of the ~20 reviews on 2026-10-29 (A Few Good Men; WSJ's BWW excerpt was lost with
 * them, BRO-6066). The roundup body is the page's `.disnep-area` block(s); with none the whole page goes to bodyScope.
 */
const BWW_STORY = '.disnep-area';
function bwwRoundupBody(html) {
  return aggregatorStoryBody(html, BWW_STORY) || html;
}

/** Playbill Verdict: the category page -> this show's "Read the reviews" roundup -> the links it cites. */
function playbillVerdictAdapter() {
  return {
    name: 'playbill-verdict', kind: 'aggregator', phase: 'cheap',
    async discover({ show, night, fetchText, timeZone }) {
      const { searchPlaybillVerdict } = require('../playbill-verdict-discover');
      const hit = await searchPlaybillVerdict(show, { fetchHtml: (u) => fetchText(u) });
      if (!hit) return [];
      const html = await fetchText(hit.articleUrl);
      // The title match is loose ("Hamlet"), and a roundup's links are admitted with no per-link date check: the roundup itself
      // has to be dated inside opening night +/- 1 day.
      const when = extractPublishDate(html);
      if (!when || !admitLaneCandidate({ source: 'outlet-index', aggregatorCited: false, publishDate: when, night, ...(timeZone ? { timeZone } : {}) }).admit) return [];
      const links = requireKnownOutletLinks(storyCitedLinks(html, hit.articleUrl, PLAYBILL_STORY), hit.articleUrl, 'playbill-verdict');
      return citedCandidates(links, hit.articleUrl, 'playbillVerdictExcerpt', roundupPageDate(html, hit.articleUrl, timeZone));
    },
  };
}

const unescapeJs = (v) => String(v).replace(/\\u003d/gi, '=').replace(/\\u0026/gi, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&');

/**
 * The publisher URL behind a Google News wrapper page, or null. Only a URL on the item's own source host counts (the
 * wrapper's opaque token is never read, and a page full of unrelated links is not a destination): canonical, og:url,
 * meta refresh, a JS location, data-n-au, then a single distinct anchor.
 */
function publisherUrlFromWrapperPage(html, sourceUrl, finalUrl, { vettedOutlet = false } = {}) {
  const sourceHost = hostOf(sourceUrl);
  if (!sourceHost) return null;
  const accept = (value) => {
    const u = resolveUrl(unescapeJs(value || ''), 'https://news.google.com/');
    const host = u && hostOf(u);
    if (!host || host === 'news.google.com' || !(host === sourceHost || host.endsWith(`.${sourceHost}`) || sourceHost.endsWith(`.${host}`))) return null;
    return /^https?:/i.test(u) && nonReviewReason(u) !== 'homepage' ? u : null;
  };
  const s = String(html || '');
  const single = [
    /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i, /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i,
    /<meta[^>]+property=["']og:url["'][^>]*content=["']([^"']+)["']/i, /<meta[^>]+content=["']([^"']+)["'][^>]*property=["']og:url["']/i,
    /<meta[^>]+http-equiv=["']refresh["'][^>]*content=["'][^"']*url=([^"']+)["']/i,
    /location\.(?:replace|assign)\(\s*["']([^"']+)["']\s*\)/i, /window\.location(?:\.href)?\s*=\s*["']([^"']+)["']/i,
  ];
  for (const re of single) { const u = accept((s.match(re) || [])[1]); if (u) return u; }
  // With no canonical on the page (a consent wall, or a publisher page without one), where the browser landed after
  // Google's JavaScript redirect is the answer (BRO-6066: Vulture, found by the regular pipeline only). It comes after the
  // canonical so a same-host login or consent redirect does not stand in for the article, and must not be a non-review path.
  const landed = finalUrl && accept(finalUrl);
  if (landed && !nonReviewReason(landed, { vettedOutlet })) return landed;
  const found = new Set();
  for (const m of s.matchAll(/data-n-au=["']([^"']+)["']/gi)) { const u = accept(m[1]); if (u) found.add(u); }
  for (const a of extractAnchors(s, 'https://news.google.com/')) { const u = accept(a.url); if (u) found.add(u); }
  if (found.size === 1) return [...found][0];
  // Last resort: a landed URL that names a review is returned even on a refused path, so the pass rejects it with a
  // recorded reason instead of the find vanishing here (BRO-6872: Time Out and TheaterMania /news/ reviews left no trace).
  return landed && hasReviewSignal(landed, '') ? landed : null;
}

/**
 * Google News RSS search. Every item link is a news.google.com wrapper: it is unwrapped through the item's own
 * <source url> host, and an item whose publisher cannot be resolved is dropped (the wrapper itself is never emitted).
 * Resolutions are cached for the process so a 2-minute loop does not re-open the same wrapper; a failed one is retried
 * up to MAX_UNWRAP_TRIES times. Fetches are capped per pass by `maxUnwrap`.
 */
const waitForPublisher = (host) => `link[rel="canonical"][href*="${host}"], meta[property="og:url"][content*="${host}"], a[href*="${host}"]`;
function outletTier(outletId) {
  const o = require('../../../data/outlet-registry.json').outlets[outletId];
  return (o && o.tier) || 3;
}

// Outlets whose theatre reviews carry neither the word "review" nor, often, the full show title in the headline
// ("Stellar Cast Makes 'School Girls' a Class Act"). The main Google News search ends in "review" and keeps only headlines
// that name the show, so it never returned one: the New York Sun was missed in every 2026 shadow replay (nysun.com itself
// answers 429 to datacenter fetches). For these hosts the lane also runs `"<title>" site:<host>` with no "review" word.
// Google matched the full title phrase in the article, so the headline test is skipped, and the review-word test is too
// (reviewSignalGiven); the scorer's not_a_review verdict and the night window still judge the page.
const GOOGLE_NEWS_SITE_QUERY_HOSTS = Object.freeze(['nysun.com']);

/**
 * The Google News queries that look for one outlet's review of a show. `"<title>" site:<host>` is exact-phrase: the
 * listing title "2:22 - A Ghost Story" has a hyphen where the Sun's headline has an em dash, so the phrase matched
 * nothing and the site search returned only the outlet's general news, never the review (BRO-7044: NY Sun on 2:22 was
 * missed for a day). A second query keeps the title's words and colons, drops the dash punctuation, and names the
 * outlet instead of using the site: operator; the caller still keeps only items whose publisher is that host.
 */
function googleNewsSiteQueries(show, host) {
  const title = String((show && show.title) || '').trim();
  const queries = [`"${title}" site:${host}`];
  const loose = title.replace(/[\u2012-\u2015-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const label = String(host || '').replace(/^www\./, '').replace(/\.[a-z.]+$/i, '');
  if (loose && label && loose !== title.replace(/\s+/g, " ")) queries.push(`"${loose}" ${label}`);
  return queries;
}

/** True when a feed date is a full date-time that admitLaneCandidate would refuse for this night. No night or no date: false. */
function outsideNightWindow(rawDate, night, timeZone) {
  if (!night) return false;
  const { publishDate } = feedDateInfo(rawDate, { atom: false });
  return !!publishDate && !admitLaneCandidate({ source: 'outlet-index', publishDate, night, ...(timeZone ? { timeZone } : {}) }).admit;
}

function googleNewsAdapter({ maxUnwrap = 8, decodeImpl = null, maxDecode = 3 * maxUnwrap, decodeBudgetMs = 30000, now = Date.now, siteQueryHosts = GOOGLE_NEWS_SITE_QUERY_HOSTS, fetchTimeoutMs = GOOGLE_NEWS_FETCH_TIMEOUT_MS, unwrapConcurrency = GOOGLE_NEWS_UNWRAP_CONCURRENCY, minUnwrapMs = GOOGLE_NEWS_MIN_UNWRAP_MS, searchTimeoutMs = GOOGLE_NEWS_SEARCH_TIMEOUT_MS, log = (m) => console.log(m) } = {}) {
  const resolved = new Map(); // wrapper link -> { url|null, tries }
  return {
    name: 'google-news', kind: 'feed', phase: 'cheap', fetchTimeoutMs,
    async discover({ show, fetchText, night, timeZone, remainingMs = () => Infinity }) {
      const london = /west[-\s]?end|london/i.test(String(show.category || ''));
      const searchFetch = withTimeout(fetchText, searchTimeoutMs);
      // Press titles too (show.akaTitles): critics reviewed Billy Crystal 860 as "860", and the listing-title search
      // found 1 of 13 (BRO-5891 fixed it in the regular pipeline's google-news-rss.js; BRO-5993 here).
      const { searchTitles, headlineNamesShow, headlineWithoutPublisher } = require('../google-news-rss');
      const titles = searchTitles(show);
      const locale = { hl: london ? 'en-GB' : 'en-US', gl: london ? 'GB' : 'US', ceid: london ? 'GB:en' : 'US:en' };
      const q = new URLSearchParams({ q: `${titles.map((t) => `"${t}"`).join(' OR ')} review`, ...locale });
      const xml = await searchFetch(`https://news.google.com/rss/search?${q}`);
      const sites = london ? [] : siteQueryHosts;
      // A site search that fails costs only its own outlet this pass; the main search failing still fails the adapter.
      const siteXml = await Promise.all(sites.map(async (host) => (await Promise.all(googleNewsSiteQueries(show, host).map((q) => searchFetch(`https://news.google.com/rss/search?${new URLSearchParams({ q, ...locale })}`).catch(() => '')))).join('\n')));
      const items = [];
      const nearMisses = []; // reported beside the results, never admitted
      const nearBudget = nearMissBudget();
      const seenLinks = new Set();
      for (const [feedXml, site] of [[xml, null], ...siteXml.map((x, i) => [x, sites[i]])]) {
        for (const m of String(feedXml).matchAll(/<item[\s>]([\s\S]*?)<\/item>/gi)) {
          const grab = (tag) => ((m[1].match(new RegExp(`<${tag}[^>]*>(?:<!\\[CDATA\\[)?([\\s\\S]*?)(?:\\]\\]>)?</${tag}>`, 'i')) || [])[1] || '').trim();
          const title = grab('title').replace(/&amp;/g, '&');
          const link = grab('link');
          const sourceUrl = ((m[1].match(/<source[^>]*\burl=["']([^"']+)["']/i) || [])[1] || '').trim();
          const outlet = sourceUrl && resolveOutletFromUrl(sourceUrl);
          if (hostOf(link) !== 'news.google.com' || !outlet || seenLinks.has(link)) continue; // unknown publishers are never ingested blind
          // Window first (BRO-7793): an old production's review headline must not become a near-miss or spend its budget.
          if (outsideNightWindow(grab('pubDate'), night, timeZone)) continue;
          if (site) {
            if (!hostMatches(hostOf(sourceUrl), [site])) continue; // a site search keeps only that outlet's items
          } else if (!headlineNamesShow(headlineWithoutPublisher({ title, sourceName: grab('source').replace(/&amp;/g, '&') }), show)) {
            // BRO-7793: a refusal here was silent; a review-like headline from a known outlet that still partly names the
            // show is reported (never admitted), as the feed and index paths do.
            const nm = nearMissFind({ url: link, title }, show, nearBudget, { outletUrl: sourceUrl, outletId: outlet.outletId, via: 'google-news', source: 'google-news' });
            if (nm) nearMisses.push(nm);
            continue;
          } // listing title, or a press title plus a listing word ("New Balance 860" is not 860)
          // An item Google dates outside the night window is never opened (BRO-6872). The School Girls replay's New York
          // Sun review sat behind about 40 such items (2017 Variety, 2023 Guardian, unrelated Sun stories) and waited three
          // passes for a decode. It also stops an old Google date from claiming a URL first: decoded, that find was kept
          // over a later feed or section-index sighting and refused for good as outside-night-window, so the in-window
          // sighting was never judged. Checked before seenLinks, so a skipped copy cannot shadow a same-link copy.
          seenLinks.add(link);
          items.push({ title, link, sourceUrl, pubDate: grab('pubDate'), tier: outletTier(outlet.outletId), siteQuery: !!site });
        }
      }
      // The unwrap budget goes to national outlets first, as in google-news-rss.js: in feed order smaller outlets could use it
      // up before a national outlet's wrapper was opened (BRO-6066). Stable sort, so feed order holds within a tier.
      // Within that, an item never tried goes before a retry of one that failed: otherwise up to maxUnwrap failing wrappers
      // take the whole budget for MAX_UNWRAP_TRIES passes before anything later in the feed is opened once (BRO-6872:
      // the NYTG review sat past the eighth item in a 15-pass replay). Resolved items cost nothing and keep their place.
      // Retries go fewest-tries first. Trade-off: a national wrapper that failed once waits behind new smaller outlets
      // for a pass; keeping national retries first would let failing paywalled wrappers starve the feed again.
      const triesOf = (it) => { const r = resolved.get(it.link); return r && !r.url ? r.tries : 0; };
      items.sort((a, b) => triesOf(a) - triesOf(b) || a.tier - b.tier);
      // Decodes call Google directly, outside the pass deadline's fetch wrapper, so they get their own count and time cap.
      let decodes = 0;
      let decoded = 0;
      const decodeUntil = now() + decodeBudgetMs;
      const toUnwrap = [];
      for (const it of items) {
        let r = resolved.get(it.link);
        // BRO-6589: Google's own two-request HTTP decode first (~150 ms, no browser, not counted against maxUnwrap);
        // the result must still land on the item's source host. The driver passes decodeGoogleNewsLink; tests stay offline.
        if (decodeImpl && (!r || (!r.url && r.tries < MAX_UNWRAP_TRIES)) && decodes < maxDecode && now() < decodeUntil) {
          decodes++;
          const raw = await decodeImpl(it.link).catch(() => null);
          const url = raw ? publisherUrlFromWrapperPage('', it.sourceUrl, raw, { vettedOutlet: true }) : null;
          if (url) { decoded++; r = { url, tries: ((r && r.tries) || 0) + 1 }; resolved.set(it.link, r); }
        }
        if ((!r || (!r.url && r.tries < MAX_UNWRAP_TRIES)) && toUnwrap.length < maxUnwrap) toUnwrap.push(it);
      }
      let unwrappedOk = 0;
      let lateSkipped = 0;
      const unwrapOne = async (it) => {
        const prior = resolved.get(it.link);
        if (remainingMs() < minUnwrapMs) { lateSkipped++; return; } // too late in the pass; no strike, opened next pass
        let url = null;
        try {
          const page = await fetchText(it.link, {
            preferPlaywright: true, skipVerify: true, withFinalUrl: true,
            // Wait for the publisher (or the interstitial's link to it), not the destination's network-idle, which
            // often never settles. Same selector google-news-rss.js uses.
            playwrightWaitForSelector: waitForPublisher(hostOf(it.sourceUrl)),
          });
          url = typeof page === 'string' ? publisherUrlFromWrapperPage(page, it.sourceUrl, null, { vettedOutlet: true }) : publisherUrlFromWrapperPage(page && page.content, it.sourceUrl, page && page.finalUrl, { vettedOutlet: true });
          if (!url && page && page.laneDirectOnly) return; // BRO-7282: the browser tier was withheld; retry without a strike
        } catch (e) {
          // Cut off by the pass deadline (not started, or given less than its own cap, as withTimeout's message says):
          // that says nothing about the wrapper, so it is no strike (three strikes give the item up for the night).
          if (e && e.laneDeferred) return; // BRO-7280: the pre-embargo window withheld the browser tier; no strike
          const msg = String((e && e.message) || e);
          const granted = Number((msg.match(/^fetch timed out after (\d+)ms/) || [])[1]);
          if (/deadline reached/.test(msg) || (granted && granted < fetchTimeoutMs)) return;
        }
        if (url) unwrappedOk++;
        resolved.set(it.link, { url, tries: ((prior && prior.tries) || 0) + 1 });
      };
      let next = 0;
      const worker = async () => { while (next < toUnwrap.length) await unwrapOne(toUnwrap[next++]); };
      await Promise.all(Array.from({ length: Math.min(Math.max(1, unwrapConcurrency), toUnwrap.length) }, worker));
      // Decoder and browser results, so a decoder Google has started refusing shows in the job log (google-news-decode.js).
      // Wrappers left for the next pass because too little of this one remained are counted apart, so a pass whose searches
      // keep eating the time shows as such instead of as failed unwraps.
      if (decodes || toUnwrap.length) log(`  google-news: decoded ${decoded}/${decodes}, unwrapped ${unwrappedOk}/${toUnwrap.length - lateSkipped} wrapper link(s)${lateSkipped ? `, ${lateSkipped} left for the next pass (under ${Math.round(minUnwrapMs / 1000)} s left)` : ''}`);
      const out = [...nearMisses];
      for (const it of items) {
        const r = resolved.get(it.link);
        if (!r || !r.url) continue;
        const date = feedDateInfo(it.pubDate, { atom: false });
        out.push({ url: r.url, title: it.title, source: 'outlet-index', ...date, via: it.siteQuery ? 'google-news-site' : 'google-news', vettedOutlet: true, ...(it.siteQuery ? { reviewSignalGiven: true } : {}) });
      }
      return out;
    },
  };
}

// Talkin' Broadway review pages are dated files, not slugs ("/page/ob/10_09_26.html"), and their link text is the show title
// with no "review" word, so the usual review-signal test cannot apply. The path shape stands in for it. The date comes from
// the page's "Theatre Review by ... - Month D, YYYY" byline (extractPublishDate), never from the filename.
const TB_REVIEW_PATH = /^\/page\/(?:ob|bwaybway|westend)\/\d{2}_\d{2}_\d{2}[a-z]?\.html?$/i;
// A Broadway review's named page ("/page/world/SchoolGirls.html") as listed on past.html; never index/past/archive.
function tbNamedReviewPage(pathname) {
  return /^\/page\/world\/[^/?#]+\.html$/i.test(pathname) && require('../talkinbroadway-index').isReviewHref(`https://www.talkinbroadway.com${pathname}`);
}
const TB_DIRECT_PROBE_EVERY_MS = 15 * 60 * 1000;
// BRO-8680: in the lane's first 75 minutes (it starts just before the embargo) the named pages are probed every 5 minutes.
// Inter Alia 2026-12-01: the 04:27 probe got a 404, the review was filed minutes later and the next probe, 04:44, was the
// first to find it, so it went live ~14 minutes after it could have. About 8 extra probes a night, all in the hour that counts.
const TB_HOT_PROBE_EVERY_MS = 5 * 60 * 1000;
const TB_HOT_WINDOW_MS = 75 * 60 * 1000;
// TB is read through Browserbase (BRO-6073): navigation plus the Cloudflare challenge wait runs past 45 s; still under
// the 90 s pass deadline, which caps it either way.
const TB_FETCH_TIMEOUT_MS = 75000;
const TB_PROBE_BATCH = 4; // named pages fetched side by side per probe (BRO-6872)
// A name whose fetch was blocked (Cloudflare challenge, rate limit, server error, timeout) has not been answered, so it
// is fetched again first at the next probe instead of waiting for the rotation to come back to it. School Girls replay
// 2026-11-04: the real page (SchoolGirls.html) drew a 403 challenge at its one turn, the rotation moved on, and the next
// turn fell after the window closed. Capped per name so a name that is always blocked cannot hold a slot forever.
const TB_MAX_CARRIES = 3;
function tbFetchWasBlocked(err) {
  const status = Number(err && (err.status || err.httpStatus));
  if (status === 404 || status === 410) return false;
  if (status === 403 || status === 429 || status >= 500) return true;
  const msg = String((err && err.message) || '');
  if (/^(?:404|410)\b|not found/i.test(msg)) return false;
  return /^(?:403|429|5\d\d)\b|challenge|timed? ?out|ETIMEDOUT|ECONNRESET|socket hang up/i.test(msg);
}
/**
 * Broadway reviews are also filed as named pages ("/page/world/TheImaginaryInvalid.html") that no index lists on the night,
 * which is how the regular pipeline found The Imaginary Invalid (BRO-6066). Those names are built by tb-direct-url and
 * probed at most every 15 minutes until one verifies (title, byline, date window); `/page/world/index.html` is TB's
 * rolling "latest review" page and is never a candidate. Bright Data answers TB slowly but does answer (83 of 107 index
 * fetches came back 200 after the old 15 s cap), so this adapter gets a longer per-fetch timeout.
 */
function talkinBroadwayAdapter({
  // /page/bwaybway/index.html answered 404 on every pass that got past the challenge (School Girls replay 2026-11-04).
  // Broadway reviews are listed on /page/world/past.html, the page collect-talkinbroadway-index.js reads.
  indexUrls = ['https://www.talkinbroadway.com/page/ob/index.html', 'https://www.talkinbroadway.com/page/world/past.html'],
  directProbeEveryMs = TB_DIRECT_PROBE_EVERY_MS, now = Date.now, fetchTimeoutMs = TB_FETCH_TIMEOUT_MS,
  hotProbeEveryMs = TB_HOT_PROBE_EVERY_MS, hotWindowMs = TB_HOT_WINDOW_MS,
} = {}) {
  let lastProbeAt = -Infinity;
  let firstProbeAt = null; // the lane's first probe: the hot window runs from here
  let found = null; // the verified named page, once one is found
  let cursor = 0; // where the rotation resumes in the name list, when there are more names than TB_PROBE_BATCH
  const blockedCount = new Map(); // name -> blocked fetches so far (never reset, so the cap holds)
  const carryNext = new Set(); // names blocked last time, fetched first at the next probe
  async function probeNamedPages(show, fetchText) {
    if (found) return [found];
    if (firstProbeAt == null) firstProbeAt = now();
    const every = now() - firstProbeAt < hotWindowMs ? Math.min(hotProbeEveryMs, directProbeEveryMs) : directProbeEveryMs;
    if (now() - lastProbeAt < every) return [];
    lastProbeAt = now();
    const { buildTbCandidateUrls, verifyTbPage } = require('../tb-direct-url');
    const year = String(show.openingDate || '').slice(0, 4);
    if (!/^\d{4}$/.test(year)) return [];
    let undated = null;
    // Up to TB_PROBE_BATCH names are fetched at once and judged in candidate order. Fetched one by one, a missing page
    // can take about a minute (the per-fetch timeout while a challenge is pending), so the 90 s pass deadline let only
    // the first name be tried each probe and a later name could starve for hours (BRO-6872). In one Browserbase session
    // the extra tabs cost no extra sessions; the cap bounds paid-scraper spend when the Browserbase route is off. Longer
    // name lists (subtitled or comma titles) are covered over successive probes by rotating the batch.
    const ranked = buildTbCandidateUrls(show.title, year).filter((url) => !/\/index\.html?$/i.test(url));
    // Fetch order (which batch a name lands in): the undated names first. TB mostly files a page under the bare title,
    // and for a "Title; Or, Subtitle" show under the bare short title ("SchoolGirls.html", "AWonderfulWorld.html"), which
    // the rank order put in the second or third batch. Judging still follows the rank order below, so a dated page beats
    // an undated one fetched in the same batch, and an undated page never ends the probing.
    const dated = (url) => url.endsWith(`${year}.html`) || url.endsWith(`${year.slice(-2)}.html`);
    const all = [...ranked.filter((url) => !dated(url)), ...ranked.filter(dated)];
    const size = Math.min(TB_PROBE_BATCH, all.length);
    // Names blocked last probe go first, then the rotation fills the rest of the batch.
    const picked = new Set(all.filter((url) => carryNext.has(url)).slice(0, size));
    for (let step = 0; picked.size < size && step < all.length; step++) {
      const url = all[cursor % all.length];
      cursor = (cursor + 1) % all.length;
      picked.add(url);
    }
    const names = ranked.filter((url) => picked.has(url)); // judged in the order tb-direct-url ranks them
    // A missing page is the normal answer before it is filed; a blocked one is asked again next probe.
    const pages = await Promise.all(names.map((url) => fetchText(url).then((html) => {
      carryNext.delete(url);
      return html;
    }, (err) => {
      carryNext.delete(url);
      if (err && err.laneDeferred) { carryNext.add(url); return null; } // BRO-7280: pre-embargo window, not a block: no count
      if (tbFetchWasBlocked(err)) {
        const n = (blockedCount.get(url) || 0) + 1;
        blockedCount.set(url, n);
        if (n <= TB_MAX_CARRIES) carryNext.add(url);
      }
      return null;
    })));
    for (const [i, url] of names.entries()) {
      const html = pages[i];
      if (typeof html !== 'string' || !html) continue;
      const verdict = verifyTbPage(html, { showTitle: show.title, openingDate: show.openingDate });
      if (!verdict.ok) continue;
      // TB prints the date in the byline ("Theatre Review by ... - October 22, 2026"), which verifyTbPage reads and the
      // meta-tag extractor does not.
      const tbDate = verdict.publishDate instanceof Date && !isNaN(verdict.publishDate) ? verdict.publishDate.toISOString() : null;
      const publishDate = extractPublishDate(html) || tbDate;
      const hit = { url, title: show.title, source: 'outlet-index', publishDate, needsDate: !publishDate, reviewSignalGiven: true, via: 'talkin-broadway-named-page', outletId: 'talkinbroadway', [PREFETCHED_PAGE]: html };
      // Only a dated page ends the probing. An undated one (an older production's page, say) is kept as a fallback and
      // the later names are still tried, so it cannot shadow the dated page every pass.
      if (publishDate) { found = hit; return [hit]; }
      undated = undated || hit;
    }
    return undated ? [undated] : [];
  }
  return {
    name: 'talkin-broadway', kind: 'outlet-index', phase: 'cheap', fetchTimeoutMs,
    async discover({ show, fetchText }) {
      const out = [];
      let failures = 0;
      // Index pages and named-page probes are independent; neither waits on the other.
      const [indexResults, named] = await Promise.all([
        Promise.all(indexUrls.slice(0, MAX_SOURCES_PER_ADAPTER).map((u) => fetchText(u).then((html) => ({ u, html }), (err) => {
          // BRO-8876: a pre-embargo deferral (the browser tier withheld on purpose) is not a failed read; counting it
          // made 3 passes in a row raise SOURCE FAILING before any press night read was even tried.
          if (!(err && err.laneDeferred)) failures++;
          return null;
        }))),
        probeNamedPages(show, fetchText).catch(() => []),
      ]);
      const budget = nearMissBudget();
      for (const r of indexResults) {
        if (!r) continue;
        for (const a of extractAnchors(indexScope(r.html), r.u)) {
          let u; try { u = new URL(a.url); } catch { continue; }
          if (hostOf(a.url) !== 'talkinbroadway.com' || !(TB_REVIEW_PATH.test(u.pathname) || tbNamedReviewPage(u.pathname))) continue;
          if (!titleMatchesShow(a.text, show.title, laneMatchOpts())) {
            const nm = nearMissFind({ url: a.url, title: a.text }, show, budget, { via: r.u, outletId: 'talkinbroadway', reviewSignalGiven: true });
            if (nm) out.push(nm);
            continue;
          }
          out.push({ url: a.url, title: a.text, source: 'outlet-index', publishDate: null, needsDate: true, reviewSignalGiven: true, via: r.u, outletId: 'talkinbroadway' });
        }
      }
      out.push(...named);
      if (failures && failures === Math.min(indexUrls.length, MAX_SOURCES_PER_ADAPTER) && !named.length) throw new Error('every Talkin\' Broadway index failed');
      return out;
    },
  };
}

/**
 * Site-restricted web search for T1/T2 outlets still missing (phase 'serp': the pass only runs it after +3h). `search(query)`
 * is injected and returns [{url,title}]. `limit` caps both the SEARCHES run and the results returned, so a burst of
 * missing outlets cannot burn SERP credits. Results carry no trustworthy date: it is read from the article.
 */
function serpAdapter({ search, domainFor, ledgerDir, now = Date.now } = {}) {
  if (typeof search !== 'function') throw new Error('serpAdapter: search(query) is required');
  const domain = domainFor || ((id) => {
    if (/\./.test(String(id))) return String(id).replace(/^www\./, '');
    const o = require('../../../data/outlet-registry.json').outlets[id];
    return o && o.domain ? String(o.domain).replace(/^www\./, '') : null;
  });
  const budgets = new Map();
  // Reserve before spending, including failed searches. The lane has one writer, but a
  // lock also makes overlapping restarts fail closed. Corrupt/unwritable state never resets
  // the budget. Keep this file alongside the night's ledger when resuming a run.
  function reserve(show, night, id) {
    const key = `${show.id}:${night}`;
    const file = ledgerDir && ledger.ledgerPath(ledgerDir, show.id, night).replace(/\.jsonl$/, '.serp.json');
    let lock;
    try {
      if (file) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        lock = fs.openSync(`${file}.lock`, 'wx');
      }
      let rows = budgets.get(key) || [];
      if (file) {
        try { rows = JSON.parse(fs.readFileSync(file, 'utf8')); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      }
      if (!Array.isArray(rows) || rows.some(r => !r || typeof r.outletId !== 'string' || !Number.isFinite(r.at))) {
        throw new Error('SERP: invalid night budget');
      }
      const at = Number(now());
      if (!Number.isFinite(at)) throw new Error('SERP: invalid clock');
      if (rows.length >= SERP_NIGHT_MAX || rows.some(r => r.outletId === id && at - r.at < SERP_COOLDOWN_MS)) return false;
      rows = [...rows, { outletId: id, at }];
      if (file) {
        const tmp = `${file}.${process.pid}.tmp`;
        try { fs.writeFileSync(tmp, JSON.stringify(rows)); fs.renameSync(tmp, file); }
        finally { fs.rmSync(tmp, { force: true }); }
      }
      budgets.set(key, rows);
      return true;
    } finally {
      if (lock !== undefined) { fs.closeSync(lock); fs.unlinkSync(`${file}.lock`); }
    }
  }
  return {
    name: 'serp', kind: 'serp', phase: 'serp',
    async discover({ show, night = show.openingDate || new Date(now()).toISOString().slice(0, 10), missingOutlets = [], limit = 5 }) {
      const out = [];
      let searches = 0; let failures = 0; let lastError = null;
      const budget = nearMissBudget();
      const nearMisses = []; // reported beside the results, never counted against `limit`
      for (const id of missingOutlets) {
        if (searches >= limit || out.length >= limit) break;
        const dom = domain(id);
        if (!dom) continue;
        if (!reserve(show, night, id)) continue;
        searches++;
        let results;
        try {
          // serpQuery's provider calls write the spend ledger, including retries/fallback.
          const { withSpendShow, withSpendOutlet } = require('../provider-telemetry');
          results = await withSpendShow(show.id, () => withSpendOutlet(id, () => search(`site:${dom} "${show.title}" review`)));
        } catch (e) { failures++; lastError = e; continue; }
        for (const r of results || []) {
          if (!r || !r.url || !(hostOf(r.url) === dom || (hostOf(r.url) || '').endsWith(`.${dom}`))) continue;
          if (!itemNamesShow(r.title || '', r.url, show.title, laneMatchOpts())) {
            const nm = nearMissFind({ url: r.url, title: r.title }, show, budget, { via: 'serp', outletId: id.includes('.') ? undefined : id });
            if (nm) nearMisses.push(nm);
            continue;
          }
          out.push({ url: r.url, title: r.title || '', source: 'outlet-index', publishDate: null, needsDate: true, via: 'serp', outletId: id.includes('.') ? undefined : id });
        }
      }
      if (searches && failures === searches) throw lastError;
      return [...out.slice(0, limit), ...nearMisses];
    },
  };
}

// ---- the pass --------------------------------------------------------------------------------------------------

/** SERP runs only once the lane has been up for 3 hours AND at least one T1/T2 outlet is still missing. */
function serpAllowed({ startedAt, now, missingOutlets = [], afterMs = SERP_AFTER_MS }) {
  const elapsed = new Date(now).getTime() - new Date(startedAt).getTime();
  return Number.isFinite(elapsed) && elapsed >= afterMs && missingOutlets.length > 0;
}

/**
 * The lane's `fetchText` over the shared scraper's fetchPage, used by both the driver and the shadow so the two cannot
 * drift. It returns the page text; with `{ withFinalUrl: true }` it returns `{ content, finalUrl }` instead, preserving
 * laneDirectOnly so date checks and wrapper unwraps can defer incomplete direct responses without strikes.
 */
function fetchTextFrom(fetchPage) {
  return async (url, opts = {}) => {
    const { withFinalUrl, recordAs, ...pageOpts } = opts || {}; // recordAs is for the fetch recorder (fetch-recording.js), not the fetcher
    let r;
    try {
      r = await fetchPage(url, pageOpts);
    } catch (e) {
      // undici says only "fetch failed"; the cause code (ECONNRESET, ENOTFOUND, UND_ERR_CONNECT_TIMEOUT) goes into the
      // shadow's fetch recording, so a feed the runner cannot reach says why.
      // Direct reads only: Talkin' Broadway's blocked check (tbFetchWasBlocked) reads ECONNRESET in a message as blocked.
      const code = pageOpts.directOnly && e && e.cause && (e.cause.code || e.cause.name);
      if (code && typeof e.message === 'string' && !e.message.includes(code)) { try { e.message = `${e.message} (${code})`; } catch { /* frozen */ } }
      throw e;
    }
    if (!r || !r.content) throw new Error(`fetchText: no content for ${url}`);
    return withFinalUrl ? { content: r.content, finalUrl: r.finalUrl || null, ...(r.laneDirectOnly ? { laneDirectOnly: true } : {}) } : r.content;
  };
}

/** Wrap a fetch so one hung request cannot hang the pass. The orphaned request is left to finish on its own. */
// unref: for a fetch that may outlive its pass (a carried date check), so its cap timer cannot hold the process open.
function withTimeout(fetchText, ms, remainingMs = () => Infinity, { unref = false } = {}) {
  return (url, opts) => {
    const budget = Math.min(ms, remainingMs());
    if (budget <= 0) return Promise.reject(new Error(`pass deadline reached before fetching ${url}`));
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`fetch timed out after ${budget}ms: ${url}`)), budget);
      if (unref && timer.unref) timer.unref();
    });
    // The timer is cleared on settle, so it never keeps the process alive past a finished fetch.
    return Promise.race([Promise.resolve().then(() => fetchText(url, opts)), timeout]).finally(() => clearTimeout(timer));
  };
}

// Final rejections are remembered so they are not re-fetched every 2 minutes; a dateless candidate gets a few tries.
// Per-URL claims a source can vouch for; collect() keeps them from every source that saw the URL.
const TRUST_FLAGS = ['vettedOutlet', 'outletListed', 'reviewSignalGiven'];
const FINAL_REASONS = new Set(['outside-night-window', 'non-review-path', 'non-review-slug', 'homepage', 'not-review-like', 'page-not-tagged-review', 'unknown-outlet-host', 'wrapped-url', 'unknown-source', 'not-cited-by-an-aggregator']);
const AGGREGATOR_FINAL = new Set(['non-review-path', 'non-review-slug', 'homepage', 'wrapped-url', 'unknown-outlet-host']);
// Date checks still running when a pass ends, kept on the memo object between passes (never saved: saveMemo writes only
// `rejected`). Talkin' Broadway answers a date check in 35-40 s through Bright Data; with the pass cut at 15 s, or at the
// pass deadline, the School Girls review was fetched, dated 2026-09-28, and thrown away twice (BRO-6872, p15 replay).
const DATE_CHECKS_IN_FLIGHT = Symbol('dateChecksInFlight');
// Date checks open at most this many pages at once, across passes (a carried check keeps its slot). A burst of ten paid
// fetches can trip a provider's concurrency limit, and that refusal reads as a real failure: a strike (BRO-6872 review).
const DATE_CHECK_CONCURRENCY = 3;
// The review page discovery already fetched (a date check, Talkin' Broadway's named-page probe), carried on the candidate so
// the lane scores it instead of fetching it again. A symbol key: object spread copies it through candidate merges, and
// JSON.stringify skips it, so page text never reaches a ledger, report or artifact. p17 replay: all three Talkin' Broadway
// reviews (School Girls, The Imaginary Invalid, Other Desert Cities) were found and dated, then lost because the second
// fetch of the same page, for scoring, drew a challenge five times running.
const PREFETCHED_PAGE = Symbol('prefetchedPage');
// Paid date checks a pending find (listed once, not listed since) may time out before it is dropped for the night.
const PENDING_MAX_TIMEOUTS = 3;
const dateFailsOf = (m) => (!m ? 0 : m.dateFails !== undefined ? m.dateFails : m.reason === 'date-check-failed' ? m.attempts : 0);

/**
 * A FIFO limiter: run(fn, tag) starts fn once fewer than `max` are running, and settles with it. dropQueued() removes
 * every entry not yet started and returns their tags, so a pass that ends leaves nothing queued to start a paid fetch
 * after the lane has stopped asking (BRO-6872 review). Started ones run to their cap and carry to the next pass.
 */
function makeLimiter(max) {
  let running = 0;
  let queue = [];
  const next = () => {
    if (running >= max || !queue.length) return;
    running++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve().then(fn).then(resolve, reject).finally(() => { running--; next(); });
  };
  const run = (fn, tag) => new Promise((resolve, reject) => { queue.push({ fn, resolve, reject, tag }); next(); });
  run.hasFreeSlot = () => running + queue.length < max;
  run.dropQueued = () => {
    const dropped = queue;
    queue = [];
    for (const e of dropped) e.reject(new Error('pass deadline reached before the date check started'));
    return dropped.map((e) => e.tag);
  };
  return run;
}

/** The not-review-like test: a sighting with no review signal from its source, its url/title, or its host. */
function looksReviewLike(c, show) {
  return c.reviewSignalGiven === true || hasReviewSignal(c.url, c.title) || hostSignalsReview(c.url, c.title, show && show.title);
}

/**
 * @param {object} args
 *   show {id,title}, night 'YYYY-MM-DD', now, startedAt (lane start), fetchText(url)->string, adapters[],
 *   seen Set<canonical url> (on disk + ledger), memo {rejected:{key:{reason,attempts}}} (mutated; persist between
 *   passes), timeZone, missingOutlets [] (T1/T2 outlets not yet captured), serpMax, maxDateChecks,
 *   fetchTimeoutMs, deadlineMs
 * @returns {{admitted, rejected, unknownHosts, errors, deferredDateChecks, serpRan, deadlineHit}}
 */
/** Calendar days between a publish date (in the market's zone) and the night; null when the date cannot be read. */
function nightDayOffset(publishDate, night, timeZone) {
  const date = calendarDateIn(publishDate, ...(timeZone ? [timeZone] : []));
  if (!date) return null;
  return Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${night}T00:00:00Z`)) / 86400000);
}

async function runDiscoveryPass({
  show, night, now = Date.now(), startedAt, fetchText: rawFetch, adapters = [], seen = new Set(), memo = { rejected: {} },
  timeZone, missingOutlets = [], serpMax = 5, maxDateChecks = DEFAULT_MAX_DATE_CHECKS, sourceHealth = NOOP_HEALTH,
  lateDateCheckStarts = LATE_DATE_CHECK_STARTS, fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS, deadlineMs = DEFAULT_PASS_DEADLINE_MS,
} = {}) {
  if (!show || !show.title) throw new Error('runDiscoveryPass: show.title is required');
  if (typeof rawFetch !== 'function') throw new Error('runDiscoveryPass: fetchText is required');
  memo.rejected = memo.rejected || {};
  const startedMs = Date.now();
  // Every fetch, in every adapter, is capped by the time left in the pass, so a slow adapter cannot outrun the deadline.
  const fetchText = withTimeout(rawFetch, fetchTimeoutMs, () => deadlineMs - (Date.now() - startedMs));
  const overDeadline = () => Date.now() - startedMs > deadlineMs;
  const errors = [];
  const byKey = new Map();
  const rejected = [];
  const unknownHosts = new Set();
  const nearMissByKey = new Map(); // BRO-7748: partial matches the strict matcher refused; reported, never judged
  let deadlineHit = false;

  const collect = (candidates, adapterName) => {
    for (const c of candidates || []) {
      if (!c || !c.url) continue;
      // A near-miss may be a Google News wrapper link (BRO-7793): no canonical form, so the wrapper itself is its key.
      const key = canonicalUrl(c.url) || (c.nearMiss && c.source === 'google-news' ? String(c.url) : null);
      if (!key) { if (!c.nearMiss) rejected.push({ url: c.url, adapter: adapterName, reason: 'wrapped-url' }); continue; }
      if (c.nearMiss) {
        if (!nearMissByKey.has(key)) nearMissByKey.set(key, { key, url: c.url, title: c.title || '', outletId: c.outletId, adapter: adapterName, via: c.via, signals: c.nearMiss });
        continue;
      }
      const prior = byKey.get(key);
      // fetch the URL as the outlet published it; dedupe on the canonical key; classify on the real path (canonicalPath keeps
      // the section the key may fold, so a Variety /news/ story is still judged as /news/, BRO-9802).
      // Only a form of this same article counts (its own key is key): elsewhere url stays the key, exactly as before.
      const realPath = [c.fetchUrl, c.url].map(canonicalPath).find((p) => p && canonicalUrl(p) === key) || key;
      const next = { ...c, url: realPath, fetchUrl: c.fetchUrl || c.url, adapter: adapterName };
      // The same article from several sources keeps the strongest claim: an aggregator citation beats an index sighting.
      // Every source's excerpt is kept, whichever claim wins: each is one more quote the scorer can read.
      const excerpts = (prior && (prior.excerpts || c.excerpts)) ? { ...(prior.excerpts || {}), ...(c.excerpts || {}) } : undefined;
      const kept = (!prior || (!prior.aggregatorCited && c.aggregatorCited)) ? next : prior;
      const other = kept === next ? prior : next;
      if (excerpts) kept.excerpts = excerpts;
      // Every aggregator's verdict is kept too (BWW and DTLI each print one), whichever claim wins.
      if (prior && (prior.aggregatorThumbs || c.aggregatorThumbs)) kept.aggregatorThumbs = { ...(prior.aggregatorThumbs || {}), ...(c.aggregatorThumbs || {}) };
      // What one source vouches for about the URL holds whichever source's claim is kept: a Google News sighting of an L&SA
      // story first must not drop the L&SA parser's outletListed and turn the find into a night-long 'non-review-path'.
      if (other) {
        for (const flag of TRUST_FLAGS) if (other[flag] === true) kept[flag] = true;
        if (!kept.publishDate && other.publishDate) { kept.publishDate = other.publishDate; kept.needsDate = false; }
        if (!kept.outletId && other.outletId) kept.outletId = other.outletId;
        if (!kept.aggregatorDate && other.aggregatorDate) kept.aggregatorDate = other.aggregatorDate;
        if (!kept[PREFETCHED_PAGE] && other[PREFETCHED_PAGE]) kept[PREFETCHED_PAGE] = other[PREFETCHED_PAGE];
        // Two paths of one article (a Variety /news/ and /reviews/ spelling, BRO-9802): judge it by the one that reads as
        // a review, so an uncited /news/ sighting seen first does not reject the article.
        if (other.url !== kept.url && nonReviewReason(kept.url) && !nonReviewReason(other.url)) { kept.url = other.url; kept.fetchUrl = other.fetchUrl; }
      }
      byKey.set(key, kept);
    }
  };

  // The cheap adapters run side by side: one after another, a slow source (Bright Data on Talkin' Broadway, DTLI, Show
  // Score) used up the 90 s pass before the sources after it ran (BRO-6066). Results are collected in adapter order once
  // all have settled, so which source's claim a duplicate keeps does not depend on which fetch came back first.
  // An adapter may set `fetchTimeoutMs` for sources that are slow but do answer; the pass deadline still caps it.
  const cheap = adapters.filter((x) => x.phase !== 'serp');
  const settled = await Promise.allSettled(cheap.map((a) => {
    const remaining = () => deadlineMs - (Date.now() - startedMs);
    const fetchForAdapter = a.fetchTimeoutMs ? withTimeout(rawFetch, a.fetchTimeoutMs, remaining) : fetchText;
    const slowFetchText = withTimeout(rawFetch, SLOW_AGGREGATOR_TIMEOUT_MS, remaining);
    return Promise.resolve().then(() => a.discover({ show, night, fetchText: fetchForAdapter, slowFetchText, timeZone, remainingMs: remaining, health: sourceHealth }));
  }));
  settled.forEach((r, i) => {
    // BRO-7779 item 5 cousin: a whole adapter failing pass after pass (an aggregator down, Google News blocked) alerts
    // during the night too, not only in the end-of-night summary.
    sourceHealth.record(`adapter:${cheap[i].name}`, r.status === 'fulfilled' ? { ok: true, adapter: cheap[i].name } : { ok: false, error: r.reason, adapter: cheap[i].name });
    if (r.status === 'fulfilled') collect(r.value, cheap[i].name);
    else errors.push({ adapter: cheap[i].name, error: String((r.reason && r.reason.message) || r.reason).slice(0, 200) });
  });
  if (overDeadline()) deadlineHit = true;
  let serpRan = false;
  if (!deadlineHit && serpAllowed({ startedAt, now, missingOutlets })) {
    for (const a of adapters.filter((x) => x.phase === 'serp')) {
      if (overDeadline()) { deadlineHit = true; break; }
      try {
        // `limit` goes to the adapter so it can cap the SEARCHES it runs, not just trim what came back.
        const got = (await a.discover({ show, night, fetchText, missingOutlets, limit: serpMax })) || [];
        collect([...got.filter((c) => !(c && c.nearMiss)).slice(0, serpMax), ...got.filter((c) => c && c.nearMiss)], a.name);
        serpRan = true;
      } catch (e) { errors.push({ adapter: a.name, error: String((e && e.message) || e).slice(0, 200) }); }
    }
  }

  const admitted = [];
  const deferredDateChecks = [];
  let dateChecks = 0;
  let lateStarts = 0;
  if (!memo[DATE_CHECKS_IN_FLIGHT]) Object.defineProperty(memo, DATE_CHECKS_IN_FLIGHT, { value: { checks: new Map(), pending: new Map(), timeouts: new Map(), limit: makeLimiter(DATE_CHECK_CONCURRENCY) }, enumerable: false });
  const { checks: inFlight, pending, timeouts, limit: limitDateCheck } = memo[DATE_CHECKS_IN_FLIGHT];
  const adapterCaps = new Map(adapters.filter((a) => a.fetchTimeoutMs).map((a) => [a.name, a.fetchTimeoutMs]));
  const checks = [];
  const judge = (c, key, publishDate, page = c[PREFETCHED_PAGE], dateFromPage = false) => {
    pending.delete(key);
    const verdict = admitLaneCandidate({ source: c.source, aggregatorCited: c.aggregatorCited === true, publishDate, night, ...(timeZone ? { timeZone } : {}) });
    if (verdict.admit) admitted.push({ url: c.fetchUrl || c.url, key, source: c.source, adapter: c.adapter, via: c.via, publishDate, outletId: c.outletId || (resolveOutletFromUrl(c.url) || {}).outletId || null, reason: verdict.reason, ...(dateFromPage === true && typeof page === 'string' && page && publishDate ? { publishDateFromPage: true } : {}), ...(c.aggregatorDate ? { aggregatorDate: c.aggregatorDate } : {}), ...(c.excerpts ? { excerpts: c.excerpts } : {}), ...(c.aggregatorThumbs ? { aggregatorThumbs: c.aggregatorThumbs } : {}), ...(typeof page === 'string' && page ? { [PREFETCHED_PAGE]: page } : {}) });
    // BRO-7779 item 6: how many days off tonight an outside-window find is dated, so near-miss.js can tell a wrong
    // openingDate (a review dated days off the night) from an old production's review.
    else reject(c, key, verdict.reason, verdict.reason === 'outside-night-window' ? nightDayOffset(publishDate, night, timeZone) : null);
  };
  const reject = (c, key, reason, dayOffset = null) => {
    pending.delete(key);
    rejected.push({ url: c.url, adapter: c.adapter, reason });
    const prev = memo.rejected[key] || { attempts: 0 };
    memo.rejected[key] = { reason, attempts: prev.attempts + 1, ...(prev.dateFails ? { dateFails: prev.dateFails } : {}), ...(Number.isFinite(dayOffset) ? { dayOffset } : {}) };
  };
  // A date check that failed or read no date (a challenge page has none) is a strike, and the find stays pending. Date
  // failures have their own count, carried through other rejections, so a find re-judged after a bare-title sighting
  // still gets three date checks and no more (BRO-6872 review: alternating sightings must not retry forever).
  const dateFail = (key) => {
    const prev = memo.rejected[key] || { attempts: 0 };
    memo.rejected[key] = { reason: 'date-check-failed', attempts: prev.attempts + 1, dateFails: dateFailsOf(prev) + 1 };
  };
  // Candidates not tried yet go first, so the date-check cap rotates through the backlog instead of re-checking the
  // same first few every pass.
  // An undated index find stays a candidate until its date is read, whether or not its index page loads again. Talkin'
  // Broadway's indexes come back as a challenge page on most passes: Other Desert Cities' review was listed, its date
  // check answered (2026-10-18) after the pass deadline, and no later pass listed it again to read the answer (p16 replay).
  // Pending finds live on the in-memory memo only: a lane restart forgets them until an index lists them again.
  const listed = new Set(byKey.keys());
  for (const [key, c] of pending) if (!byKey.has(key)) byKey.set(key, c);
  const ordered = [...byKey.entries()].sort(([ka], [kb]) => ((memo.rejected[ka] || {}).attempts || 0) - ((memo.rejected[kb] || {}).attempts || 0));
  try {
    for (const [key, c] of ordered) {
      if (seen.has(key)) { pending.delete(key); continue; }
      const memoed = memo.rejected[key];
      // An aggregator citation overrides rejections that only concerned an index sighting (no review word, wrong day).
      // A path rejected for an uncited sighting (a /news/ review Google News found first) is judged again now that it is
      // cited, since a citation is what lets a /news/ review through (BRO-6066).
      const citedNow = c.aggregatorCited && memoed && memoed.reason === 'non-review-path' && !nonReviewReason(c.url, { aggregatorCited: true });
      // Same for a vetted Google News, own-feed or own-index find, or an outlet parser's listing (outletListed), of a /news/
      // review another sighting saw first, or that an earlier deploy's code refused.
      const vettedNow = (c.vettedOutlet === true || c.outletListed === true) && memoed && memoed.reason === 'non-review-path'
        && !nonReviewReason(c.url, { vettedOutlet: c.vettedOutlet === true && !!resolveOutletFromUrl(c.url), outletListed: c.outletListed === true });
      // And a 'not-review-like' rejection, made for a sighting with no review signal (a Talkin' Broadway link on an index
      // page whose anchor text is the bare title), is judged again when this sighting has one (the TB named-page probe sets
      // reviewSignalGiven). Other Desert Cities, p15 replay: the probe found the review every pass and the memo refused it.
      // A page-tagged host's find refused not-review-like (by an earlier deploy's code) gets its one page check. Its own
      // verdict is 'page-not-tagged-review', which is final, so a news story is fetched once a night, not every pass.
      const reviewLikeNow = memoed && c.source !== 'aggregator' && ((memoed.reason === 'not-review-like' && (looksReviewLike(c, show) || pageTagDecides(c)))
        || (memoed.reason === 'page-not-tagged-review' && looksReviewLike(c, show)));
      // And a path rejection made for another spelling of this article (Variety's /news/ path, BRO-9802) when this
      // sighting's own path reads as a review. One spelling per key everywhere else, so this cannot fire there.
      const pathNow = memoed && memoed.reason === 'non-review-path' && !nonReviewReason(c.url);
      const rejudge = citedNow || vettedNow || reviewLikeNow || pathNow;
      const stands = memoed && !rejudge && (c.aggregatorCited ? AGGREGATOR_FINAL.has(memoed.reason) : FINAL_REASONS.has(memoed.reason));
      const tries = memoed && (memoed.reason === 'date-check-failed' ? dateFailsOf(memoed) : memoed.attempts);
      if (stands || (memoed && tries >= MAX_DATE_CHECK_ATTEMPTS && !c.aggregatorCited && !rejudge)) { pending.delete(key); continue; } // decided before
      // The deadline guards fetches only (the date check below). The checks before it are synchronous, so a candidate an
      // aggregator already cites is admitted even when the adapters ran long. Deferring every candidate on a late pass
      // starved the lane: each pass re-runs every adapter, so a night whose adapters take more than 90 s never admitted
      // anything (shadow run 39803830568, Billy Crystal 860: Google News link resolution took 108 s, 0 admitted).

      const bad = nonReviewReason(c.url, { aggregatorCited: c.aggregatorCited === true, vettedOutlet: c.vettedOutlet === true && !!resolveOutletFromUrl(c.url), outletListed: c.outletListed === true });
      if (bad) { reject(c, key, bad); continue; }
      if (c.source === 'aggregator') {
        // An aggregator page lists many links; only ones on a KNOWN outlet's host are taken, the rest are reported.
        if (!resolveOutletFromUrl(c.url)) { unknownHosts.add(hostOf(c.url)); reject(c, key, 'unknown-outlet-host'); continue; }
      } else if (!looksReviewLike(c, show)) {
        if (!pageTagDecides(c)) { reject(c, key, 'not-review-like'); continue; }
        c.pageReviewTagRequired = true; // judged on the date-check page below
      }

      if ((c.source === 'outlet-index' && !c.publishDate && c.needsDate) || c.pageReviewTagRequired) {
        let check = inFlight.get(key);
        pending.set(key, c); // until its date is read or it is given up, also when the date-check cap defers it
        if (!check) {
          if (dateChecks >= maxDateChecks) { deferredDateChecks.push(c.url); continue; } // tried first next pass: attempts is still 0
          if (overDeadline()) {
            deadlineHit = true;
            // A few reserved starts past the deadline, so slow adapters cannot starve date checks all night (BRO-7159).
            // Only into a free slot: a queued late start would be dropped at the read below (dropQueued) and do nothing.
            if (lateStarts >= lateDateCheckStarts || !limitDateCheck.hasFreeSlot()) { deferredDateChecks.push(c.url); continue; }
            lateStarts++;
          }
          dateChecks++;
          // The check runs under its adapter's own cap (TB: 75 s), not the pass's 15 s, and outlives the pass: a page that
          // answers after the pass deadline is read on the next pass instead of fetched (and paid for) all over again.
          const capMs = (adapterCaps.get(c.adapter) || fetchTimeoutMs);
          // The cap starts when the page is opened, not while the check waits for a slot.
          const fetching = limitDateCheck(() => withTimeout(rawFetch, capMs, undefined, { unref: true })(c.fetchUrl || c.url, { recordAs: 'date-check', withFinalUrl: true }), key);
          // `outcome` is set the moment the check settles, so a pass reads a finished check even after its deadline fired.
          check = { outcome: null };
          check.done = fetching.then((html) => { check.outcome = { html }; return check.outcome; }, (error) => { check.outcome = { error }; return check.outcome; });
          inFlight.set(key, check);
        }
        checks.push({ c, key, check });
        continue;
      }
      judge(c, key, c.publishDate || null);
    }
    // The date checks run side by side and are read in candidate order: one after another, two 40 s Talkin' Broadway checks
    // filled the 90 s pass and deferred every undated candidate behind them.
    if (checks.length) {
      let timer;
      const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(0, deadlineMs - (Date.now() - startedMs))); });
      const cancelDeadline = () => clearTimeout(timer);
      try {
        for (const { c, key, check } of checks) {
          const outcome = check.outcome || await Promise.race([check.done, deadline]) || check.outcome;
          if (!outcome) { deadlineHit = true; deferredDateChecks.push(c.url); continue; } // still running: read next pass, no strike
          inFlight.delete(key);
          let publishDate;
          let pageDated = false;
          const page = outcome.html;
          const html = page && typeof page === 'object' ? page.content : page;
          try {
            if (outcome.error) throw outcome.error;
            const pageDate = extractPublishDate(html);
            pageDated = !!pageDate;
            publishDate = pageDate || c.fallbackDate || null;
          } catch (e) {
            errors.push({ adapter: c.adapter, error: `date check ${c.url}: ${String((e && e.message) || e).slice(0, 150)}` });
            deferredDateChecks.push(c.url);
            // A timeout or the pass deadline says nothing about the article: no strike (three strikes end the candidate for the night).
            if (/timed out|deadline reached/.test(String(e && e.message))) {
              // A find no index listed this pass is fetched again only PENDING_MAX_TIMEOUTS times (each is a paid fetch);
              // a listed one keeps the adapter's own limits (TB: TB_MAX_CARRIES).
              if (/timed out/.test(String(e && e.message)) && !listed.has(key)) {
                const n = (timeouts.get(key) || 0) + 1;
                timeouts.set(key, n);
                if (n >= PENDING_MAX_TIMEOUTS) pending.delete(key);
              }
              continue;
            }
            if (e && e.laneDeferred) continue; // BRO-7280: the pre-embargo window withheld the paid tiers: no strike, tried again next pass
            dateFail(key);
            continue;
          }
          if (!publishDate) { // reported as before, but a strike that keeps the find pending: a challenge page has no date either
            if (page && page.laneDirectOnly) { deferredDateChecks.push(c.url); continue; } // BRO-7282: retry with the full chain after the window
            rejected.push({ url: c.url, adapter: c.adapter, reason: 'no-publish-date' });
            dateFail(key);
            deferredDateChecks.push(c.url);
            continue;
          }
          if (c.pageReviewTagRequired) {
            // A page that does not date itself may be a challenge page, which has no tags either: a strike, not a verdict.
            // BRO-7282: an incomplete direct-only response is retried with the full chain, no strike.
            if (!pageDated && page && page.laneDirectOnly) { deferredDateChecks.push(c.url); continue; }
            if (!pageDated) { dateFail(key); deferredDateChecks.push(c.url); continue; }
            // The tags must be this article's: a redirect to another page (a section front, a soft 404) is no verdict.
            const landed = page && typeof page === 'object' && page.finalUrl;
            if (landed && canonicalUrl(landed) !== key) { dateFail(key); deferredDateChecks.push(c.url); continue; }
            if (!pageTagsSayReview(html)) { reject(c, key, 'page-not-tagged-review'); continue; }
          }
          // Only a page that dates itself is carried for scoring: one dated by the index's fallback day may be a challenge
          // or interstitial page (BRO-6872 review).
          judge(c, key, publishDate, pageDated ? html : undefined, pageDated === true);
        }
      } finally { cancelDeadline(); }
    }
  } finally {
    // Checks still waiting for a slot are dropped, however the pass ends, not left to start later: they are asked again
    // next pass, no strike.
    for (const key of limitDateCheck.dropQueued()) inFlight.delete(key);
  }
  // BRO-7748: near-misses another source admitted, or already on disk / in the ledger, are not reported. Sightings are every
  // candidate this pass judged, for the found-vs-live gap check (near-miss.gapCandidates); nothing here fetches.
  const admittedKeys = new Set(admitted.map((x) => x.key));
  const nearMisses = [...nearMissByKey.entries()].filter(([key]) => !byKey.has(key) && !seen.has(key) && !admittedKeys.has(key)).map(([, n]) => n);
  // Reported URLs are as the outlet published them (the canonical key drops www and the trailing slash, which some
  // outlets then refuse); dedupe stays on the key.
  const sightings = [...byKey.entries()].filter(([key]) => !seen.has(key)).map(([key, c]) => ({
    url: c.fetchUrl || key, key, title: c.title || '', adapter: c.adapter, via: c.via, source: c.source,
    outletId: c.outletId || (resolveOutletFromUrl(c.url) || {}).outletId || null, knownOutlet: !!resolveOutletFromUrl(c.url),
    aggregatorCited: c.aggregatorCited === true, vettedOutlet: c.vettedOutlet === true || c.outletListed === true, reviewLike: looksReviewLike(c, show),
    admitted: admittedKeys.has(key), rejectedFor: (memo.rejected[key] || {}).reason || null,
    ...(Number.isFinite((memo.rejected[key] || {}).dayOffset) ? { rejectedDayOffset: memo.rejected[key].dayOffset } : {}),
  }));
  return { admitted, rejected, unknownHosts: [...unknownHosts].filter(Boolean).sort(), errors, deferredDateChecks, serpRan, deadlineHit, nearMisses, sightings };
}

/**
 * The rejection memo survives a restart: without it a restarted lane re-fetches every final rejection once more, and the
 * date-check rotation starts over. A missing or torn file is an empty memo (fail open to re-checking, never to admitting).
 */
function memoPath(ledgerDir, show, night) { return ledger.ledgerPath(ledgerDir, show, night).replace(/\.jsonl$/, '.memo.json'); }
function loadMemo(ledgerDir, show, night) {
  try {
    const m = JSON.parse(fs.readFileSync(memoPath(ledgerDir, show, night), 'utf8'));
    return { rejected: m && typeof m.rejected === 'object' && m.rejected ? m.rejected : {} };
  } catch { return { rejected: {} }; }
}
function saveMemo(ledgerDir, show, night, memo) {
  const file = memoPath(ledgerDir, show, night);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify({ rejected: (memo && memo.rejected) || {} }));
  fs.renameSync(tmp, file); // atomic: a crash mid-write never leaves a torn memo
  return file;
}

/** The set of keys the lane must not emit again: the night's ledger plus URLs already on disk, all canonicalised. */
function loadSeen(ledgerDir, show, night, onDiskUrls = []) {
  const seen = new Set();
  for (const u of onDiskUrls || []) { const k = canonicalUrl(u); if (k) seen.add(k); }
  for (const ev of ledger.readLedger(ledgerDir, show, night).events) seen.add(ev.reviewKey);
  return seen;
}

/**
 * BRO-8905: the outlet's own publish instant, so the press-night grader can start its clock at the real drop instead of
 * an assumed embargo. Only a full timestamp counts (a bare day says nothing about the hour), and it is the page's own
 * text, never the lane's clock. The published copy stays date-only (publish.js toCalendarDay).
 */
function publishMeta(a) {
  // Only a date read off the outlet's own page counts: feed, aggregator and merged dates may be edit or listing times.
  const d = a && a.publishDateFromPage === true ? a.publishDate : null;
  const ms = typeof d === 'string' && /T\d{2}:\d{2}/.test(d) ? Date.parse(d) : NaN;
  return {
    ...(a && a.outletId ? { outletId: a.outletId } : {}),
    ...(Number.isFinite(ms) ? { publishedAt: new Date(ms).toISOString() } : {}),
  };
}

/** Log each admitted URL as `discovered`. Ledger keys are canonical URLs so loadSeen sees them next pass. */
function recordDiscovered(ledgerDir, { show, night, admitted, now = Date.now() }) {
  for (const a of admitted) {
    ledger.appendEvent(ledgerDir, { show, night, reviewKey: a.key || canonicalUrl(a.url), stage: 'discovered', at: now, meta: { adapter: a.adapter, via: a.via || null, source: a.source, url: a.url, ...publishMeta(a) } });
  }
  return admitted.length;
}

module.exports = {
  SERP_AFTER_MS, SERP_COOLDOWN_MS, SERP_NIGHT_MAX, defaultLaneMissingOutlets, defaultLaneSectionIndexes, laneMissingOutlets,
  NON_REVIEW_HOSTS, WRAPPER_HOSTS, canonicalUrl, bodyScope, playbillArticleBody, bwwRoundupBody, storyCitedLinks, extractAnchors, citedExcerpts, extractCitedLinks, extractPublishDate, roundupPageDate, MAX_FEEDS_PER_PASS, MAX_DIRECT_FEEDS_PER_PASS, looksReviewLike,
  citedThumbs, thumbFromImage, nonReviewReason, nearMissFind, SECTION_INDEX_PARSERS, pageTagsSayReview, pageTagDecides, PAGE_TAGGED_REVIEW_HOSTS, headlineIsShowTitle, hasReviewSignal, hostSignalsReview, REVIEW_WITHOUT_WORD_HOSTS, pageDatedNear, dtliSitemapPages, defaultLaneFeeds, bwwRoundupAdapter, BWW_DISCOVER_RETRY_PASSES, dtliAdapter, rssAdapter, PAID_FEED_REST_PASSES, PAID_FEED_MAX_FAILS, PAID_FEED_RUN_MAX, CHAIN_FEED_MAX_FAILS, CHAIN_FEED_REST_PASSES, unreachableFromRunner, sectionIndexAdapter, showScoreAdapter, playbillVerdictAdapter, googleNewsAdapter, googleNewsSiteQueries, GOOGLE_NEWS_SITE_QUERY_HOSTS, GOOGLE_NEWS_FETCH_TIMEOUT_MS, GOOGLE_NEWS_SEARCH_TIMEOUT_MS, GOOGLE_NEWS_MIN_UNWRAP_MS, GOOGLE_NEWS_UNWRAP_CONCURRENCY, talkinBroadwayAdapter, TB_PROBE_BATCH, TB_MAX_CARRIES, tbFetchWasBlocked, serpAdapter,
  publisherUrlFromWrapperPage, parseFeedEntries, fetchTextFrom, serpAllowed, memoPath, loadMemo, saveMemo,
  runDiscoveryPass, LATE_DATE_CHECK_STARTS, loadSeen, recordDiscovered, PREFETCHED_PAGE,
};
