#!/usr/bin/env node
/**
 * Outlet Listing Poller
 *
 * Outlet-first daily sweep: for each qualifying outlet, fetch their recent
 * theater review listing (RSS feed, WordPress API, or SERP), then match each
 * article to ALL currently-open shows — filing a stub under every show that
 * matches, not just the first.
 *
 * This fixes the cross-show article gap: a WSJ piece covering both "New Born"
 * and "What Happened Was" gets filed under both shows, not just whichever one
 * the per-show SERP poller happened to be processing at the time.
 *
 * Outlet discovery:
 *   - Qualifying outlets are derived from reviews.json at runtime: any outlet
 *     that has reviewed ≥5 distinct shows opened in the last 4 months.
 *   - Three strategies (cheapest first):
 *       rss     — Free RSS/Atom feed (Guardian, Vulture)
 *       wp-api  — WordPress REST API (NYSR)
 *       serp    — SERP site: query (all others, including paywalled)
 *   - Two outlets are skipped (have dedicated scrapers/pollers): broadwayworld, loureviews.
 *       BroadwayWorld's London reviews are read in opening-window mode (BRO-8126, WINDOW_SKIP_OUTLETS).
 *     (london-theatre is polled via its /reviews listing, BRO-7470)
 *
 * Usage:
 *   node scripts/outlet-listing-poller.js [options]
 *
 * Options:
 *   --dry-run               Preview free sources only, without saving reviews or feed health
 *   --allow-paid            With --dry-run only: spend credits on paid pages and searches
 *                           Daily preview uses normal daily limits. A window cap of 0 always wins.
 *   --opening-window        Check recently opened shows, without paid search
 *   --max-paid N            Opening window shared page budget (0 disables reserves too)
 *   --lookback-days N       Days back to check (default 7)
 *   --outlets id1,id2,...   Only run for specific outlet IDs
 *   --market broadway|west-end|off-broadway  Filter active shows to one market
 *   --min-show-count N      Min shows reviewed in last 4 months (default 5)
 *
 * Outputs NEW_STUBS=N to $GITHUB_OUTPUT if running in GitHub Actions.
 *
 * Environment:
 *   SCRAPINGBEE_API_KEY   — Required for SERP queries
 *   BRIGHTDATA_TOKEN      — Fallback for SERP queries
 *   BRIGHTDATA_ZONE       — Bright Data zone name
 */

'use strict';

require('./lib/cli-help').exitOnHelp(module); // BRO-8865: --help ran a real paid poll + wrote review stubs
const fs = require('fs');
const { validateArgs } = require('./lib/strict-cli-flags');
const { toDateMs } = require('./lib/date-utils'); // BRO-8865: ordinal-safe publishDate parse
const path = require('path');
const https = require('https');

const { unwrapBrowserText } = require('./lib/browser-wrapped-text');
const { fetchPage } = require('./lib/scraper');
const { serpQuery } = require('./lib/url-discovery');
const { createOrMergeReviewFile } = require('./lib/review-file-writer');
const {
  normalizeOutlet,
  normalizeCritic,
  generateReviewFilename,
  findExistingReviewFile,
  isFlaggedMergeTarget,
} = require('./lib/review-normalization');
const { normalizeUrl, sameArticleUrl } = require('./lib/url-utils');
const { dailyLaneFeedConfigs, laneFeedAccepts } = require('./lib/daily-lane-feeds');
const { GUARDIAN_REVIEWS_FEED } = require('./lib/opening-night-lane/lane-sources');
const { extractPublishDate } = require('./lib/article-extractor');
const ow = require('./lib/outlet-opening-window');
const { decideFiling, pageBudgetFor } = require('./lib/outlet-item-filing');
const { resolveNewsItems } = require('./lib/google-news-decode'); // BRO-8126
const { cdnStaleness, cacheAgeUnknown, cacheBustUrl } = require('./lib/cdn-staleness'); // BRO-7470, BRO-9430
const { describeSkip } = require('./lib/ingest-skip-classify');
const censusListing = require('./lib/outlet-listing-census');
const {
  findMatchingShows,
  venueHeadlineMatches,
  preferNamedMarket,
  preferOutletHomeMarket, outletHomeMarketCounts,
  preferNamedVenue,
  findPageConfirmCandidates,
  dropShowsOutrankedByConfirmed,
  itemReadsAsReview,
  headlineLooksLikeNews,
  pageConfirmsShow,
  confirmLogicFingerprint,
  pageText,
  pageNamesTitle,
  publishedInRunWindow,
  pageNamesHouse,
  titleOnlyHookFor,
  deriveQualifyingOutlets,
  mergeAlwaysOnOutlets,
  parseRssFeed,
  outletCritics, // BRO-8125
  feedItemCritic,
  collisionBylineRetry, // BRO-7821
  looksLikeFeed,
  looksLikeSitemap,
  parseWpApiPosts, sitemapYearsDone,
  parseSitemapXml,
  extractListingUrls,
  buildSerpQuery,
  buildPerShowSerpQuery,
  buildPerShowSerpQueries,
  perShowHeadlineNamesShow,
  PER_SHOW_SERP_QUERY_MAX,
  perShowSerpTargets,
  PER_SHOW_SERP_OUTLETS,
  OUTLET_FEED_HEALTH_REL,
  FEED_STALE_DAYS,
  OUTLET_ALIVE_DAYS,
  newestItemDate,
  oldestItemDate,
  latestReviewDateByOutlet,
  isFeedStale,
  bulkTouchedLastmod, undateItems, feedMatchCandidates, // BRO-7470
  slugNamesOtherHouse, // BRO-9179
  titleForms, hyphenSpaced, // BRO-8126
} = require('./lib/outlet-listing-helpers');

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const SHOWS_PATH = path.join(__dirname, '..', 'data', 'shows.json');
const REVIEWS_PATH = path.join(__dirname, '..', 'data', 'reviews.json');
const { feedHealthLists, movedFeedHost, FEED_FAIL_STREAK } = require('./lib/outlet-feed-health-lists');
const FEED_HEALTH_PATH = path.join(__dirname, '..', OUTLET_FEED_HEALTH_REL);
const REGISTRY_PATH = path.join(__dirname, '..', 'data', 'outlet-registry.json');
const REVIEW_TEXTS_DIR = path.join(__dirname, '..', 'data', 'review-texts');
// Rejected-URL cache: when the shared writer's classifier rejects a URL as
// cross-market (or any other 'skipped' reason that isn't transient), we record
// the URL here so the next poll cycle doesn't re-discover and re-process it.
// Without this we burn time + log noise every cycle on the same dead URLs.
// FIFO-capped at REJECTED_URL_CACHE_MAX entries. Schema:
//   [{ url, showId, outletId, reason, rejectedAt }]
const REJECTED_URL_CACHE = path.join(__dirname, '..', 'data', 'audit', 'outlet-poller-rejected-urls.json');
const { REJECTED_URL_CACHE_MAX } = require('./lib/merge-state-files');
// BRO-10310: the cache now survives between CI runs, so a wrong rejection must age out.
const REJECTED_URL_TTL_MS = 14 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Outlet strategy overrides (all other qualifying outlets fall back to serp)
// ---------------------------------------------------------------------------

// Outlets with dedicated aggregator scrapers — skip entirely
// loureviews: owned by poll-loureviews.yml (full-text WP ingest + its own tested
// matcher, scripts/lib/loureviews-match.js) — polling it here too made two
// writers for one outlet (BRO-4185 plan review).
// london-theatre was listed here as "dedicated scraper" but none exists (BRO-7470):
// Ceilidh, Julius Caesar and Dogstar were all missed by the first pass and only
// found later by audit-aggregator-gap. It is polled via its /reviews listing below.
// london-box-office was listed here too, but its dedicated scraper (scrape-london-box-office-roundups.js) only
// runs on the 05:00/17:00 heavy ticks and the WE poller only in the press-night windows. LBO's own byline review
// goes up midday the day after press night (09:47, 12:38, 12:42 UTC on The Afronauts, Adriana Mater, Monument),
// in neither, so the hourly audit-aggregator-gap sweep found all three (BRO-9179). It is polled via its news
// sitemap below (free direct fetch, so the --max-paid 0 hourly window tick reads it).
const SKIP_OUTLETS = new Set(['broadwayworld', 'loureviews']);
// BRO-8126: the daily run leaves BroadwayWorld to its roundup scrapers, but nothing read its London reviews during an
// opening window except the per-show poller's site search, which stops with the press-night polls. BWW posts one to three
// days later, so the hourly gap sweep found 9 London reviews first (Oct-Dec 2026). Window runs read its London feed.
const WINDOW_SKIP_OUTLETS = new Set([...SKIP_OUTLETS].filter((id) => id !== 'broadwayworld'));
// Google News carries every BWW London review, dated, with BWW's own headline. BWW itself answers datacenter IPs with 403, so
// its listing page would cost a paid fetch and the free hourly tick could not read it.
const BWW_LONDON_NEWS_FEED = 'https://news.google.com/rss/search?q=site:broadwayworld.com/westend+intitle:Review+when:10d&hl=en-GB&gl=GB&ceid=GB:en';
const BWW_WESTEND_REVIEW_URL_FILTER = /broadwayworld\.com\/westend\/article\/(?:BWW-)?Review-(?!Roundup-)[^/?#]+$/;

// Per-outlet fetch strategies. Each entry declares a strategy + required URL/config.
// Outlets not listed here fall back to SERP. All strategy fetches are wrapped in
// try/catch — on exception the poller falls back to SERP automatically (S3-T1).
//
// strategy: 'rss'          — fetch an RSS/Atom feed, optional urlFilter + titleOrUrlFilter (headline or slug)
// strategy: 'sitemap'      — fetch an annual XML sitemap, filter by urlFilter + <lastmod>
// strategy: 'listing-html' — fetch a known listing page via fetchPage() (BD→SB→Playwright)
//
// After adding new entries here, run a one-time historical backfill:
//   gh workflow run outlet-listing-poller.yml -f lookback_days=365
// and record it in data/audit/outlet-feed-backfill.json (BRO-9575: scripts/lib/outlet-feed-backfill.test.mjs fails a feed host
// with no row). Feeds keep ~10-20 items, so a lookback run cannot reach back; prefer an outlet-census source for the host.
// Theater Scene review paths: .net /plays|musicals/..., .com /reviews/<slug>/ (BRO-7435). Exported for the class guard.
const THEATER_SCENE_URL_FILTER = /\/(plays|musicals|reviews)\//;
// BRO-9246: the100wordreview.com review slugs end "-at-<venue>" or carry "-presented-by-". Exported for the class guard.
const THE_100_WORD_REVIEW_URL_FILTER = /the100wordreview\.com\/[a-z0-9-]*(-at-|-presented-by-)[a-z0-9-]+$/;
// BRO-9466: theatrely's /category/reviews holds its reviews; "Review Refreshers" revisit long-runners and roundups (and "-reviews" slugs) cover several shows. Exported for the class guard.
const THEATRELY_REVIEW_URL_FILTER = /theatrely\.com\/post\/(?![a-z0-9-]*(?:refreshers?|round-?up|-reviews\/?$))[a-z0-9-]+\/?$/;
// BRO-9179: LBO individual review URLs, never round-ups (exported for the class guard).
const LBO_INDIVIDUAL_REVIEW_URL_FILTER = /londonboxoffice\.co\.uk\/news\/post\/(?!review-round-?up)(?:review-[^/?#]+|[^/?#]+-review)\/?$/i;

// Squarespace feeds cap at 20 posts; ?page=N walks back (BRO-8828). Use for any busy Squarespace review feed.
const squarespaceDeepPages = (feedUrl, pages = [2, 3, 4]) => pages.map(n => ({ url: `${feedUrl}${feedUrl.includes('?') ? '&' : '?'}page=${n}`, noPaid: true }));
const WEBF_DEEP_PAGES = squarespaceDeepPages('https://www.westendbestfriend.co.uk/news?format=rss');
// Sitemaps list every article, so only slugs that say "review" are taken from them (the topic page is reviews-only and stays unfiltered).
const { WHATSONSTAGE_REVIEW_URL_FILTER } = require('./lib/whatsonstage-review-url'); // BRO-9430
// BRO-8348: opera and stage comedy reviews sit in their own sections (A Masked Ball, Bill Bailey at the Haymarket).
const STANDARD_REVIEW_URL_FILTER = /standard\.co\.uk\/culture\/(?:theatre|opera|comedy|dance)\/[^/?#]*(?<!p)review[^/?#]*-b\d+\.html/; // exported for the class guard (BRO-8952)
const AMNY_REVIEW_LABEL = /^\s*review\s*[|:]|\/review-/i; // BRO-9429; never "2026 YEAR IN REVIEW: ..."
const ARTSDESK_REVIEW_URL_FILTER = /\/(?:theatre|dance|opera|comedy)\/[^/]+-review-/; // BRO-9429
// BRO-9429: some reviews never say "review" ("Triumph / Golden Boy, Almeida Theatre - the Almeida fires ..."). Kept only in
// the site's review headline shape, "<Title>, <House> - <standfirst>", which features and news do not use ("Robert Icke on
// staging ...", "First Person: ..."); TV and round-ups are out by slug. pageConfirmUnlabelled then page-checks each one.
const ARTSDESK_UNLABELLED_REVIEW = {
  url: /\/(?:theatre|dance|opera|comedy)\/(?!theartsdesk-|(?:[^/]*-)?(?:reviews|preview|interview|bbc|itv|netflix|podcast)(?:-|$))[^/?#]+$/,
  headline: /^[^:]+, [^:]+? [-\u2013] \S/,
};
// BRO-9436: /NYC_Broadway/<Show>/<id> show pages carry the review blurb too (Spring Awakening 1421, Kilgallen 1417); pageConfirmAll checks each.
// BRO-9436: Vulture theater reviews have freeform slugs (review-a-view-from-the-bridge-..., the-verge-needs-to-be-much-weirder-than-this) that
// no keyword catches, and the sitemap also lists film/TV. Take every /article/ and let the slug match + page check (pageConfirmAll) pick the shows.
// Slugs that say they are not a review (interview, backstage, recap, ...) stay out so page-confirm fetches are not spent on them (ship-check BRO-9436).
const VULTURE_ARTICLE_URL_FILTER = /vulture\.com\/article\/(?![^/?#]*(?:interview|backstage|recap|podcast|profile|q-and-a|-qa-|essay|explained|ranked|best-)[^/?#]*\.html)[^/?#]+\.html/i;
// BRO-9436: new reviews live at /newyork/news/(broadway|theater|off-broadway)-review-<show>-<MMDDYY>, linked from /newyork/theater (the reviews index only links evergreen /theater/ pages).
const TIMEOUT_NY_REVIEW_URL_FILTER = /\/newyork\/theater\/[^/]+-review(?!s)[^/]*$|\/newyork\/news\/(?:off-)?(?:broadway|theater)-review-[^/?#]+$/;
// BRO-9748: the reviews index also links some reviews as the show's bare page (/newyork/theater/<show>), the same shape
// as a plain listing for a show nobody has reviewed. The index keeps those links too; decideFiling files one only for a
// Broadway/Off-Broadway show near its opening, after the page check finds a review with a named critic (barePageUrl).
const TIMEOUT_NY_BARE_PAGE_URL = /timeout\.com\/newyork\/theater\/(?!new-york-theater-and-broadway-reviews)[^/?#]+\/?(?:[?#].*)?$/;
const TIMEOUT_NY_INDEX_URL_FILTER = new RegExp(`${TIMEOUT_NY_REVIEW_URL_FILTER.source}|${TIMEOUT_NY_BARE_PAGE_URL.source}`);
// BRO-8348: Time Out London files fringe/Off-West-End reviews as /london/theatre/<show>-review (on the reviews
// index), but big West End press-night reviews as news articles, /london/news/<slug>-review-<date> (The Lives of
// Others 2026-11-03, One Day 2026-12-11). Those never reach the index; the /london/theatre hub links them while new.
// The hub is read through this filter only: it keeps the news-form review and drops the hub's guides and evergreen
// pages (hamilton-tickets-and-review). A trailing slash, query or fragment on the link still passes.
// Its slug takes two forms: <show>-review-<date> and review-<show>-at-<venue>-<date> (The Afronauts 2026-11-24; 10 of the
// 2026 press-night reviews). A few carry no "review" at all (Electra/Persona, The Oresteia): those are kept by their
// tile headline, "Review: ..." (TIMEOUT_LONDON_REVIEW_HEADLINE).
const TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER = /\/london\/news\/(?![^/?#]*round-?up)(?:review-[^/?#]+|[^/?#]+-review-[^/?#]+)\/?(?:[?#].*)?$/;
const TIMEOUT_LONDON_REVIEW_HEADLINE = { headline: /^\s*review:/i, url: /\/london\/news\/[^/?#]+/ };
// Every stage-review page form, whatever the section: dance-led shows sit under /london/dance/ (Matthew Bourne's
// Cinderella). Used on search hits, where film, restaurant, ticket and New York pages come back too.
const TIMEOUT_LONDON_ANY_REVIEW_URL_FILTER = new RegExp(`timeout\\.com/london/(?:theatre|dance|comedy|kids|music)/(?![^/?#]*(?:tickets|round-?up))[^/?#]+-review(?:-[^/?#]+)?/?(?:[?#].*)?$|${TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER.source}`);
const CITITOUR_URL_FILTER = /cititour\.com\/NYC_(?:News|Broadway)\/[^/?#]+\/\d+/; // exported for the class guard (BRO-8945)
// BRO-9419: more Guardian stage feeds. urlFilter keeps out the culture feed's film/TV and the weekly /culture/ "entertainment guide",
// tagged stage/theatre, which matched Anything Goes on 2026-12-19.
const GUARDIAN_STAGE_URL_FILTER = /theguardian\.com\/stage\//;
// GUARDIAN_REVIEWS_FEED (lane-sources.js) is the primary: every stage review the Guardian prints is in it.
const GUARDIAN_EXTRA_FEEDS = [
  // noPaid: best-effort extra reads must never spend the paid-fetch chain (Guardian RSS answers plain fetches).
  { url: 'https://www.theguardian.com/stage/rss', urlFilter: GUARDIAN_STAGE_URL_FILTER, noPaid: true, rescuesPrimary: true },
  { url: 'https://www.theguardian.com/stage/theatre/rss', urlFilter: GUARDIAN_STAGE_URL_FILTER, noPaid: true },
  { url: 'https://www.theguardian.com/stage/musicals/rss', urlFilter: GUARDIAN_STAGE_URL_FILTER, noPaid: true },
  { url: 'https://www.theguardian.com/stage/off-broadway/rss', urlFilter: GUARDIAN_STAGE_URL_FILTER, noPaid: true },
  { url: 'https://www.theguardian.com/us/culture/rss', urlFilter: GUARDIAN_STAGE_URL_FILTER, noPaid: true },
];
// BRO-9215: londonbornandbred headlines that are never reviews ("Christmas Shows 2026: ...", "Adult Pantomime 2026: ...",
// "... UPDATE - NOW CANCELLED", interviews). A headline carrying "review" is always kept ("Review of The Interview").
// Exported for the class guard.
const LBB_NOT_REVIEW_HEADLINE = /^(?=.*\breview)|^(?!.*(?:\b20\d\d:|\bupdate\b|\bcancell?ed\b|\binterview|\bin conversation\b|\bthings to do\b|\bbest\b.*\bshows\b|\bwhat['’]?s on\b))/i;
// BRO-9541: Musical Theatre Musings headlines that are not a review of a stage production.
const MTM_NOT_REVIEW_HEADLINE = /^(?!.*(?:\bgift guide\b|\bround[ -]?up\b|\bshows to see\b|\bpro-?shot\b|\bon (?:the big )?screen\b|\bexhibition at\b|\bafternoon tea\b|\bsocial\s+–|\bis watching\b|^could\b|\binterview|\bin conversation\b|\bcast (?:announced|announcement|recording)\b|\bannounc(?:es|ed|ement)\b))/i;

const OUTLET_STRATEGY_CONFIG = {
  // RSS strategies
  // BRO-9419: the primary is the Guardian's own "stage + reviews" tag feed. /stage/rss is a hand-picked front that leaves
  // reviews out (Spring Awakening, 2026-12-14), and the theatre/musicals/off-broadway feeds miss dance (Matthew Bourne's
  // Cinderella, 2026-12-11, is tagged only stage/dance). It is the primary so that a blocked runner's one paid read gets
  // the complete list. The section feeds stay as extras. Exported GUARDIAN_EXTRA_FEEDS for the class guard.
  guardian:            { strategy: 'rss', url: GUARDIAN_REVIEWS_FEED, extraUrls: GUARDIAN_EXTRA_FEEDS },
  'one-minute-critic': { strategy: 'rss', url: 'https://1minutecritic.com/feed' },
  // culturesauce: use .net canonical (registry domain); urlFilter guards against film/TV posts
  culturesauce:        { strategy: 'rss', url: 'https://culturesauce.net/feed', urlFilter: /\/[^/]*-review\b/ },
  // NYT Theater RSS is a 21-item rolling window; the filter drops features/news from the feed.
  // BRO-8125: NYT review headlines rarely say "Review" ("In 'Much Ado,' Tom Hiddleston and Hayley
  // Atwell Will Make You Swoon"); the word is in the URL slug (.../waiting-for-lefty-review-odets.html).
  // A headline-only filter dropped Waiting for Lefty and Ms. Blakk, found later by audit-aggregator-gap.
  // BRO-10444: NYT files opera reviews under /arts/music/, read from the Music feed. That feed is mostly concerts and
  // albums, so its items can only be filed to an opera whose house the headline or address names (showTypes, side-feed-pool.js).
  // noPaid: the feed read never spends the paid chain.
  nytimes:             { strategy: 'rss', url: 'https://rss.nytimes.com/services/xml/rss/nyt/Theater.xml', extraUrls: [{ url: 'https://rss.nytimes.com/services/xml/rss/nyt/Music.xml', urlFilter: /nytimes\.com\/\d{4}\/\d{2}\/\d{2}\/arts\/music\//, showTypes: ['opera'], noPaid: true }], urlFilter: /nytimes\.com\/\d{4}\/\d{2}\/\d{2}\/theater\//, titleOrUrlFilter: /\b(review|critic['’]?s[\s-]+pick)\b/i, unlabeledByCritic: true },
  // TheaterMania: /rss.xml → 302 → sitemap.rss (site-wide feed, no reviews).
  // Listing page at /news/?categories=reviews is SSR; plain fetch returns review anchors.
  // theatermania: WP_API_CONFIG below (BRO-6921). The /news/?categories=reviews
  // listing showed only its newest 5 items and ignored paging, so a review that
  // dropped off it between daily polls (Fish, The Ask) was never seen.
  // Variety theater-specific RSS — /v/theater/ path is review-only, no filter needed
  variety:             { strategy: 'rss', url: 'https://variety.com/v/theater/feed/' },
  // BRO-9519: FT's theatre and dance streams have free RSS whose headlines name the show ("Jumpers — moral
  // philosophy meets..."). The per-show SERP alone (BRO-8034) still missed Jumpers (2026-12-08), and the feed is
  // free, so it also runs in opening-window mode. perShowSerp keeps the SERP beside the feeds.
  // BRO-8034: opera reviews (Adriana Mater, missed 2026-11-28) run in the music stream, among album reviews and news, so
  // each match there needs a star-rated article page (starsOnly).
  financialtimes:      { strategy: 'rss', url: 'https://www.ft.com/theatre?format=rss', extraUrls: ['https://www.ft.com/dance?format=rss', { url: 'https://www.ft.com/music?format=rss', starsOnly: true, noPaid: true }], urlFilter: /ft\.com\/content\//, perShowSerp: true,
    // The feeds mix reviews with features and obituaries: a match must read as a review (itemReadsAsReview), or its
    // article page must carry FT's star rating (starsProof, BRO-8034).
    titleLedReviews: true, starsProof: true },
  // TheWrap theater section RSS (the old /tag/theater/feed/ froze in June 2026, BRO-6340).
  // urlFilter keeps "-review/" and "-broadway-review-<names>/" slugs, drops news, ticket and roundup pieces.
  thewrap:             { strategy: 'rss', url: 'https://www.thewrap.com/creative-content/theater/feed/', urlFilter: /-review(?:\/|-(?!roundup|bomb))/ },
  // TheReviewsHub: 100-item RSS covering all UK theater; no urlFilter needed — findMatchingShows guards FPs
  thereviewshub:       { strategy: 'rss', url: 'https://www.thereviewshub.com/feed/' },
  // Theater Scene: /plays/ and /musicals/ paths are reviews; /features/ /columns/ /multimedia/ are not
  // reviewsOnly (BRO-6921): every item after the filter is a review, so page
  // confirmation needs no "review" word in the headline. Set only where true.
  // BRO-7435: the site also publishes on theaterscene.com, /reviews/<slug>/ (no section path, no critic segment); Parcel from
  // America and 2:22 - A Ghost Story were filed there only, so the .net-only feed + /plays|musicals/ filter never saw them.
  // BRO-7435: Theater Scene publishes on three hosts. theaterscene.org posts reviews and news under /YYYY/MM/<slug>/ (Rope,
  // The Unbelievers, Aftermath), so that feed takes its own date-path filter and is not reviewsOnly: its items are read like a
  // titleLedReviews feed's (a match must read as a review, itemReadsAsReview), so a news post naming a show is not filed.
  'theater-scene':     { strategy: 'rss', url: 'https://www.theaterscene.net/feed/', extraUrls: ['https://theaterscene.com/feed/', { url: 'https://theaterscene.org/feed/', urlFilter: /theaterscene\.org\/\d{4}\/\d{2}\/[^/?#]+\/?(?:[?#]|$)/, reviewsOnly: false }], urlFilter: THEATER_SCENE_URL_FILTER, reviewsOnly: true },
  // Theatre Weekly (UK): read through WP_API_CONFIG below (BRO-8618), not its 10-item RSS feed.
  // Pages on Stages: theater review blog; no URL discriminator, findMatchingShows guards noise
  'pages-on-stages':   { strategy: 'rss', url: 'https://pagesonstages.com/feed' },
  // Theater Life: covers shows + occasional ballet galas; findMatchingShows guards non-show content
  'theater-life':      { strategy: 'rss', url: 'https://theaterlife.com/feed' },
  // Front Row Center: covers theater + classical + cabaret; findMatchingShows guards non-theater content
  // NOT reviewsOnly (BRO-7402 ship-check): the feed also carries classical/cabaret news, and its show-titled reviews
  // are caught by findMatchingShows or the bare-title candidate rule (titleForms, incl. the author-possessive form).
  // BRO-8749: "It's a Wonderful Life – a Radio Play" is Broadway's "It's A Wonderful Life: A Live Radio Play". The shortened
  // subtitle matched only the London show of the plain title, whose write was refused, so the review was dropped until the
  // sweep found it. markets: its reviews are of New York shows (814 of 816 on file, 2026-12). titleLedCandidates: a headline
  // that leads with the title is page-checked. Not titleLedReviews: over its last 400 posts that lost 5 real reviews
  // ("Masticate at The Players Theatre").
  'front-row-center':  { strategy: 'rss', url: 'https://thefrontrowcenter.com/feed', markets: ['broadway', 'off-broadway'], titleLedCandidates: true },
  // NY Post theater-specific RSS; urlFilter keeps only slugs with "review" (drops news/awards coverage)
  nypost:              { strategy: 'rss', url: 'https://nypost.com/theater/feed/', urlFilter: /review/ },
  // Observer: observer.com/theater/feed/ stopped in June 2026 and the outlet's reviews now
  // come from observer.co.uk, which has no feed; its sitemap carries every theatre article
  // with a lastmod (BRO-6340). Year-independent URL, so fetchViaSitemap fetches it once.
  observer:            { strategy: 'sitemap', urlTemplate: () => 'https://observer.co.uk/sitemap.xml', urlFilter: /\/culture\/theatre\/article\// },
  // amNewYork theater category RSS; reviews use /review- slug prefix
  // BRO-9429 cousin: amNY labels reviews in the headline ("Review | 'Seven Guitars' gives ..."), and only sometimes in the slug.
  amny:                { strategy: 'rss', url: 'https://www.amny.com/entertainment/theater/feed/', titleOrUrlFilter: AMNY_REVIEW_LABEL },
  // TheatreCat: UK theater review aggregator; pure review content, no filter needed
  theatrecat:          { strategy: 'rss', url: 'https://theatrecat.com/feed/' },
  // Theater Pizzazz: NYC/Broadway review site; pure theater content, no filter needed
  // titleLedCandidates (BRO-8749): its "Penelope" review of Penelope: An Epic New Musical (2026-12) matched nothing.
  'theater-pizzazz':   { strategy: 'rss', url: 'https://theaterpizzazz.com/feed/', titleLedCandidates: true },
  // Front Mezz Junkies: NYC theater features + reviews; findMatchingShows guards non-review content
  frontmezzjunkies:    { strategy: 'rss', url: 'https://frontmezzjunkies.com/feed/' },

  // Sitemap strategy — Vulture's /rss/tag/theater.xml returns 404 since their CMS migration.
  // URL patterns for Vulture theater reviews:
  //   theater-review-*   (most reviews — explicit theater-review slug prefix)
  //   *-reviewed.*       (multi-show reviews: "The Receptionist and The Fever Reviewed")
  //   broadway*review*   (reviews with "broadway" in slug like "becky-shaw-broadway-play-review")
  // BRO-9179: LBO's news sitemap lists every article with a lastmod (~5k URLs, ~1MB). Only individual byline
  // reviews are taken ("<show>-<venue>-review" or "review-<show>-<venue>"); review-round-up pages quote other
  // outlets and stay with scrape-london-box-office-roundups.js. Exported for the class guard.
  // No pageConfirmAll: LBO's lastmod is its publish time (every one of the 45 review items since 2026-09-01 is the
  // current production, 2026-12-11), a bulk re-touch is already caught by bulkTouchedLastmod, and the page check
  // does not confirm LBO's Royal Court pages (dry run: Monument and The Afronauts both dropped).
  'london-box-office': { strategy: 'sitemap', urlTemplate: () => 'https://www.londonboxoffice.co.uk/news-sitemap.xml', urlFilter: LBO_INDIVIDUAL_REVIEW_URL_FILTER, slugNamesVenue: true,
    headingProof: /^\s*(Review: .{3,200}?) - West End Theatre News/ },
  // BRO-9246: Squarespace site with no feed (probe-outlet-feeds tried 21 URLs). Its sitemap lists every post with a
  // lastmod, and a review slug is "<show>-at-<venue>" (or "...-presented-by-<company>"). The index, commentary and
  // essay posts do not match. The First pass missed The Good Thief, Fantasma and The Conversation (all found later
  // by audit-aggregator-gap) because the outlet was SERP-only and opening-window runs skip SERP-only outlets.
  // No pageConfirmAll (same call as london-box-office): the slug must name show and venue to match, and a 100-word
  // page carries too little cast text to pass the page check. `markets`: it reviews US stages only; without it its Studio
  // Seaview Garry Starr review was filed to the London run (2026-12-17) and NYCB's Nutcracker matched a London one.
  'the-100-word-review': { strategy: 'sitemap', urlTemplate: () => 'https://www.the100wordreview.com/sitemap.xml', urlFilter: THE_100_WORD_REVIEW_URL_FILTER, markets: ['broadway', 'off-broadway', 'regional', 'tour'] },
  vulture:             { strategy: 'sitemap', urlTemplate: year => `https://www.vulture.com/sitemaps/sitemap-${year}.xml`, urlFilter: VULTURE_ARTICLE_URL_FILTER, pageConfirmAll: true },

  // Listing-page HTML strategies (known-good review index URLs)
  // nytg: /reviews redirects to /reviews/broadway; plain fetch gets 12 review links per page.
  // urlFilter: keep only individual review slugs (they all end in -review, dropping category pages)
  // BRO-6921: off-Broadway reviews sit on their own list (The Ask, ANON were never on /broadway).
  // BRO-9494: each list page holds only 10 reviews (page 0 = newest), so a busy opening week pushes a review off page 0;
  // ?page=2 is the second page (?page=1 repeats page 0). Guard: tests/unit/nytg-first-pass.test.mjs.
  nytg:              { strategy: 'listing-html', url: 'https://www.newyorktheatreguide.com/reviews/broadway', extraUrls: ['https://www.newyorktheatreguide.com/reviews/off-broadway', 'https://www.newyorktheatreguide.com/reviews/broadway?page=2', 'https://www.newyorktheatreguide.com/reviews/off-broadway?page=2'], urlFilter: /\/reviews\/[^/]+-review/, usePlainFetch: true, reviewsOnly: true },
  // BRO-9466: theatrely (Webflow, no feed) was SERP-only, then read its sitemap, which Webflow rebuilds only on a full site
  // publish: on 2027-01-01 it was still the 2026-12-14 copy, 4 posts behind. /category/reviews (newest 100) updates with every
  // post. Its printed dates are the authors' join dates, so items go in undated and the page's own date decides. www only:
  // the bare host refuses TLS (keepHost). capsTitles: titles are printed in capitals, which names WANTED, a common word.
  theatrely:           { strategy: 'listing-html', url: 'https://www.theatrely.com/category/reviews', urlFilter: THEATRELY_REVIEW_URL_FILTER, usePlainFetch: true, altHeadline: true, keepHost: true, capsTitles: true, reviewsOnly: true, pageConfirmAll: true },
  // BRO-9178: columbiaspectator has no feed (site RSS has no arts items; probed 2026-12-11) and was SERP-only, so
  // the opening-window runs skipped it and The Fantasticks, Much Ado and To the Playground were found days later.
  // The arts section is SSR (plain fetch 200); review slugs start with "review-".
  columbiaspectator: { strategy: 'listing-html', url: 'https://www.columbiaspectator.com/arts-and-culture/', urlFilter: /\/arts-and-culture\/\d{4}\/\d{2}\/\d{2}\/review-/, usePlainFetch: true, perShowSerp: true },
  // thestage: SSR listing page; 18 reviews per page, BD fetches directly
  // urlFilter keeps /reviews/<slug> paths; drops /review-round-ups/ multi-show roundup pages
  thestage:          { strategy: 'listing-html', url: 'https://www.thestage.co.uk/reviews', urlFilter: /\/reviews\/[^/]+/ },
  // timeout (NY): SSR reviews index page — 21 individual reviews confirmed via plain fetch;
  // usePlainFetch avoids BD/SB overhead; urlFilter keeps individual review slugs (*-review,
  // *-review-*) and drops the aggregate listing page itself (*-reviews plural).
  timeout:           { strategy: 'listing-html', url: 'https://www.timeout.com/newyork/theater/new-york-theater-and-broadway-reviews', urlFilter: TIMEOUT_NY_INDEX_URL_FILTER, extraUrls: [{ url: 'https://www.timeout.com/newyork/theater', urlFilter: TIMEOUT_NY_REVIEW_URL_FILTER }], usePlainFetch: true, barePageUrl: TIMEOUT_NY_BARE_PAGE_URL, barePageExclude: TIMEOUT_NY_REVIEW_URL_FILTER },
  // timeout-london: SSR reviews index (~36 links). BRO-8348: plain fetch (same host as NY timeout, which plain-reads
  // in every CI run) so the hourly window tick reads it at no cost. The 3h tick lost Robin Hood (posted between the
  // 16:05 and 18:27 runs on 2026-12-01) and Fly You Fools (11-30) to the hourly sweep. Guard: tests/unit/nytimes-hourly-tick.test.mjs.
  // The news-form press-night reviews (see TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER) come from the /london/theatre hub. Not the
  // critics' choice page: it lists evergreen long-runners (Hamilton, Les Mis) that match other markets' productions.
  // Guard: tests/unit/timeout-london-news-reviews.test.mjs.
  // perShowSerp (daily run only): no page we can read links the /london/dance/ reviews, and the sitemaps refuse our client (401).
  // Matthew Bourne's Cinderella (posted 2026-12-11) was found 11 days late; the per-show query returns it. Search hits are
  // page-confirmed. mainPageCovers: what the unfiltered index links (read by scripts/audit-feed-urlfilter-recall.js only).
  'timeout-london':  { strategy: 'listing-html', url: 'https://www.timeout.com/london/theatre/london-theatre-reviews', mainPageCovers: /\/london\/theatre\//,
    extraUrls: [{ url: 'https://www.timeout.com/london/theatre', urlFilter: TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER, orHeadline: TIMEOUT_LONDON_REVIEW_HEADLINE }], usePlainFetch: true, paidFallback: true,
    perShowSerp: true, perShowSerpRules: { urlFilter: TIMEOUT_LONDON_ANY_REVIEW_URL_FILTER, orHeadline: TIMEOUT_LONDON_REVIEW_HEADLINE, markets: ['west-end', 'off-west-end'], pageConfirm: true } },
  // BroadwayWorld's London reviews (BRO-8126), window runs only (WINDOW_SKIP_OUTLETS). headlineStrip: Google's source suffix and BWW's own template tail ("... at N/A, UK / West End").
  broadwayworld:     { strategy: 'rss', url: BWW_LONDON_NEWS_FEED, titleFilter: /^(?:BWW )?Review:/i, reviewsOnly: true, pageConfirmAll: true, headlineProof: 'file', markets: ['west-end', 'off-west-end'],
    googleNews: { urlFilter: BWW_WESTEND_REVIEW_URL_FILTER, headlineStrip: /(?: at (?:N\/A|\S+@\S+))?(?:, UK \/ West End)?\s+-\s+BroadwayWorld\s*$/i } },
  // londontheatre.co.uk (BRO-7470): SSR /reviews index, plain fetch OK; lists West End AND fringe/Off-West-End
  // reviews as /reviews/<show>-review-<venue>. Page 1 carries the newest 10. Served with stale-while-revalidate,
  // so plain reads go through fetchFreshPlain (re-read on a STALE copy, BRO-7470 Nine Night).
  'london-theatre':  { strategy: 'listing-html', url: 'https://www.londontheatre.co.uk/reviews', urlFilter: /\/reviews\/[^/?#]+-review[^/?#]*$/, usePlainFetch: true },
  // londontheatrereviews.co.uk (BRO-8619): fringe/Off-West-End specialist, slugless /post.cfm?p=N URLs, so SERP
  // slug matching never found it (Nero, Relative Motion, Club NVRLND all found later by audit-aggregator-gap).
  // The homepage card grid mixes "<Show> - Review - <Venue>" posts with Interview and News cards, so titleLedReviews
  // makes a match read as a review (itemReadsAsReview) before it is filed.
  'london-theatre-reviews': { strategy: 'listing-html', url: 'https://www.londontheatrereviews.co.uk/', urlFilter: /\/post\.cfm\?p=\d+$/, usePlainFetch: true, titleLedReviews: true },
  // BRO-8945: Cititour (Brian Scott Lipton) has no feed and 403s plain fetch, so it was SERP-only and skipped in
  // opening-window mode: Waiting for Lefty, Much Ado About Nothing and Kilgallen were all found later. /NYC_News/
  // (via fetchPage, not usePlainFetch) lists every post of the last ~3 weeks. The home page, read until 2026-12-22, is
  // a curated subset: it dropped posts 11277, 11280 and 11281, and a run 41 minutes after the Spring Awakening review
  // matched nothing there. Reviews (headlines carry no "review" word: "Donna Vivino Kills It in Kilgallen") are mixed
  // with restaurant news, so every title match is page-confirmed (pageConfirmAll: the page must carry the show's
  // cast/director). altHeadline: read the story-title or image alt, never a "Details"/"HOT TICKET" label.
  // bylinedReviews: only its reviews open with this byline (7 of 7 on 2026-12-31, none of the ~60 news posts), so a
  // bylined post whose headline matched no show ("It's the Right Time for Waiting for Lefty", "... Want to See Wanted",
  // "Kowalksi Brings Drama") is read and matched to the show that just opened (bylinedReviewCandidates).
  // markets: it reviews New York only; every row it ever had on a tour, regional or London show was another production.
  cititour:            { strategy: 'listing-html', url: 'https://cititour.com/NYC_News/', urlFilter: CITITOUR_URL_FILTER, pageConfirmAll: true, altHeadline: true, bylinedReviews: /\bBy\s+Brian\s+Scott\s+Lipton/i, markets: ['broadway', 'off-broadway'] },
  // Evening Standard UK theatre reviews topic page — SSR, reviews-only (avoids news/features on /culture/theatre)
  // BRO-8952: the topic page is curated (Speculations b1303733 never appeared on it) and the monthly
  // sitemap lags (the December one was empty on 12-07), so the 24h sitemap-recent is read as well.
  standard:          { strategy: 'listing-html', url: 'https://www.standard.co.uk/topic/theatre-reviews', mainPageCovers: /\/culture\/theatre\//, usePlainFetch: true,
                       sitemapUrlFilter: STANDARD_REVIEW_URL_FILTER, serpUrlFilter: STANDARD_REVIEW_URL_FILTER, extraSitemaps: ['https://www.standard.co.uk/sitemaps/sitemap-recent.xml'] },
  // WhatsOnStage: /news/?categories=reviews is a React SPA — plain fetch returns only the shell.
  // /news/feed/ is a WordPress RSS feed with reviews mixed in; urlFilter keeps review slugs.
  // BRO-9430: the big London openings slug as "<show>-review-<standfirst>_NNN" ("one-day-musical-review-more-of-an-
  // amiable-west-end-fling-..._1739399"), not "<show>-at-<venue>-review_NNN". The old /-review_\d+/ dropped them, so
  // The Lives of Others, One Day, Lear, The Jungle Book and Eurotrash were all found later by other paths.
  // "review-round-up" multi-show pieces stay out.
  whatsonstage:      { strategy: 'rss', url: 'https://www.whatsonstage.com/news/feed/', urlFilter: WHATSONSTAGE_REVIEW_URL_FILTER,
                       // ~24 items span ~4 days; page 2 (free, never paid) keeps a slow window tick from losing a review.
                       extraUrls: [{ url: 'https://www.whatsonstage.com/news/feed/?paged=2', noPaid: true }] },
  // ArtsDesk: SSR theatre listing; review URLs contain "-review-" in path after the show/venue slug
  // BRO-9429: reviews of dance-led productions sit under /dance/ and /opera/, not /theatre/: Matthew Bourne's Cinderella
  // (/dance/matthew-bournes-cinderella-sadlers-wells-review-...) never reached the first pass and was found 4 days later
  // by audit-aggregator-gap. Read those sections too, and let the filter keep their slugs. Stage comedy sits under
  // /comedy/ (Bill Bailey at the Haymarket, missed 6 days). /new-music/ is albums and gigs, so it is left out.
  artsdesk:          { strategy: 'listing-html', url: 'https://theartsdesk.com/theatre', extraUrls: ['https://theartsdesk.com/dance', 'https://theartsdesk.com/opera', 'https://theartsdesk.com/comedy'], urlFilter: ARTSDESK_REVIEW_URL_FILTER, orHeadline: ARTSDESK_UNLABELLED_REVIEW, pageConfirmUnlabelled: true, usePlainFetch: true, perShowSerp: true },
  // British Theatre Guide: /reviews/ serves an Atom feed to non-browser User-Agents — use RSS strategy
  'british-theatre': { strategy: 'rss', url: 'https://www.britishtheatreguide.info/reviews/' },

  // --- Additional outlets (previously on SERP-only) ---

  // Theatre Reviews Limited: Broadway/off-Broadway reviews; mix of reviews + news, findMatchingShows guards
  'theatre-reviews-limited': { strategy: 'rss', url: 'https://www.theatrereviews.com/feed/' },
  // The Recs: UK theatre review site; pure review content
  // titleLedCandidates (BRO-8749): its "Penelope" review of Penelope: An Epic New Musical (2026-12) matched nothing.
  'the-recs':               { strategy: 'rss', url: 'https://therecs.co.uk/feed/', titleLedCandidates: true },
  // New York Classical Review: classical music + opera + some Broadway; show matching guards non-theater
  'new-york-classical-review': { strategy: 'rss', url: 'https://www.newyorkclassicalreview.com/feed/' },
  // Operawire: opera news + reviews; show matching keeps only matched Broadway/WE opera productions
  // OperaWire: WP_API_CONFIG below (BRO-10468). Its feed is the last 10 posts of any kind, under a day's worth.
  // Stage and Cinema: theater + film coverage; findMatchingShows guards film-only items
  stageandcinema:           { strategy: 'rss', url: 'https://www.stageandcinema.com/feed/' },
  // Slant Magazine: film + music + theater criticism. The /theater/ feed is Cloudflare-blocked on every
  // provider (BRO-6953), so read the all-site feed through the proxy chain and keep /theater/ slugs only.
  slantmagazine:            { strategy: 'rss', url: 'https://slantmagazine.com/feed/', urlFilter: /\/theater\// },
  // David Cote (Cote Notices) Substack: theater criticism newsletter; all content is theater
  'cote-notices':           { strategy: 'rss', url: 'https://davidcote1.substack.com/feed' },
  // City A.M.: London business paper; theatre category RSS has West End reviews
  'city-am':                { strategy: 'rss', url: 'https://www.cityam.com/category/theatre/feed/' },
  // LondonTheatre1: covered by WP_API_CONFIG (wp-json/wp/v2/posts?categories=14) — no entry needed here

  // --- Feed-first batch (BRO-4185, 2026-09-27) ---
  // Found by scripts/probe-outlet-feeds.js and checked by hand. These were
  // SERP-only: "site:domain theater review" returned 0 for 31/69 SERP outlets
  // on 2026-09-26 while these feeds held the reviews (Off Off Online → The
  // Holes, First Night → Table 17, TWI-NY → Delirium, London Unattached →
  // Catarina). Re-run the probe to find more; leave general-news feeds
  // (thejc, lightingandsoundamerica) and forums (theatreboard) on SERP.
  'off-off-online':          { strategy: 'rss', url: 'https://offoffonline.com/offoffonline?format=rss' },
  'this-week-in-new-york':   { strategy: 'rss', url: 'https://twi-ny.com/feed/' },
  // La Voce di New York: WP_API_CONFIG below (BRO-10468). Its RSS feed holds one post, usually Italian news.
  'the-interested-bystander': { strategy: 'rss', url: 'https://www.interestedbystander.com/feeds/posts/default' },
  'firstnightmagazine':      { strategy: 'rss', url: 'https://firstnightmagazine.com/feed/' },
  'london-unattached':       { strategy: 'rss', url: 'https://www.london-unattached.com/feed/' },
  // Squarespace: /news is the review collection (the probe's first hit was /shop)
  // BRO-8828: the Squarespace feed holds only the latest 20 posts (~3 days at ~7 posts/day). Lear (posted 12-02) had
  // scrolled off page 1 by the first window run after the show was added to shows.json (2026-12-05). Day-4+ West End
  // reviews were a separate gap (WINDOW_DAYS_BY_CATEGORY in lib/outlet-opening-window.js).
  // ?page=2..4 reach back ~11 days; extraUrls dedupes by url and a dead page never fails the primary read.
  'west-end-best-friend':    { strategy: 'rss', url: 'https://www.westendbestfriend.co.uk/news?format=rss', extraUrls: WEBF_DEEP_PAGES, urlFilter: /review/i },
  'all-that-dazzles-uk':     { strategy: 'rss', url: 'https://www.allthatdazzles.co.uk/blog-feed.xml' },
  'plays-international':     { strategy: 'rss', url: 'https://playsinternational.org.uk/feed/' },
  // BRO-9465: /feed/ holds only 10 items across film/TV/ads (~1 day), so Ceilidh, Nine Night and Cinderella
  // scrolled off before a poll saw them (all arrived days later via audit-aggregator-gap). The theatre category
  // feed is theatre-only, ~2 weeks a page. The deep pages and /feed/ are backups, so noPaid: when the site began answering
  // 403 (2026-12-28) they spent up to 3 of a run's 8 shared paid reads on items page 1 already had. /feed/ is a
  // second front (rescuesPrimary): if the category feed dies, its items are kept.
  theupcoming:               { strategy: 'rss', url: 'https://www.theupcoming.co.uk/category/theatre/feed/', extraUrls: [
    { url: 'https://www.theupcoming.co.uk/category/theatre/feed/?paged=2', noPaid: true }, { url: 'https://www.theupcoming.co.uk/category/theatre/feed/?paged=3', noPaid: true },
    { url: 'https://www.theupcoming.co.uk/feed/', noPaid: true, rescuesPrimary: true }] },
  // BRO-8216: Theatre and Tonic (Squarespace, live on the .co.uk alias) posts press-night reviews
  // 0-6 days late and SERP never surfaced them (Desire Under the Elms, Eurotrash, A Homo Alone 2).
  // /blog?format=rss lists every review; the filter keeps reviews only (interviews/features dropped). Headline OR
  // slug: "Are You Even Indian? at Riverside Studios Review" has a slug with no "review" (/are-you-even-indian-at-riverside-studios).
  theatreandtonic:           { strategy: 'rss', url: 'https://theatreandtonic.co.uk/blog?format=rss', extraUrls: squarespaceDeepPages('https://theatreandtonic.co.uk/blog?format=rss'), titleOrUrlFilter: /\breviews?\b/i }, // BRO-8828: 20 items = 1.5 days, read ?page=2..4
  // BRO-9656: theatre-south-east had no listing strategy (SERP-only, skipped in opening-window runs) and the first
  // pass missed It's a Wonderful Life, One Day and Sherlock's Last Tape (found days later by audit-aggregator-gap).
  // The Reviews category feed carries only reviews, so no slug filter: /feed/ filtered on "-review" slugs dropped 2 of the
  // outlet's 66 reviews of Aug-Dec 2026 (/sherlock-holmes-the-12-days-of-christmas/), and news used up part of its 10 items.
  'theatre-south-east':      { strategy: 'rss', url: 'https://theatresoutheast.com/category/reviews/feed/', reviewsOnly: true },
  // BRO-8509: London Living Large (Blogger) posts press-night reviews days late and SERP never
  // surfaced them (Desire Under the Elms, Eurotrash, The Afronauts all arrived via audit-aggregator-gap).
  // The Blogger Atom feed lists every post with the show and star rating in the title.
  // The feed also carries star-rated gallery/exhibition posts (Tate Britain, Courtauld...), so those
  // headlines are dropped before show matching; max-results=100 keeps a busy opening week in one page.
  londonlivinglarge:         { strategy: 'rss', url: 'https://www.londonlivinglarge.com/feeds/posts/default?max-results=100',
    titleFilter: /^(?!.*\b(?:Gallery|Tate|Museum|Courtauld|Royal Academy|Somerset House|V&A|Whitechapel|Serpentine|Hayward|Barbican Art)\b)/i },
  // BRO-9541: musicaltheatremusings had no listing strategy (SERP-only); first pass missed Jack and the Beanstalk,
  // Miss Bennet, Sherlock's Last Tape. Reviews are titled "<Show> at <Venue>" with no "review" word. Requiring " at " (the
  // first version) dropped the other titles ("Sophie's Surprise Christmas Party", "The Comedy About Spies", found 13 and
  // 122 days later by SERP), so every headline is read except lists, essays, screenings, exhibitions, interviews and
  // announcements, and every item is filed only when its article page names the production (amateur stagings: "Be More
  // Chill By Sedos"). No " at "/" – " shortcut: titles carry those words too ("Miss Bennet: Christmas at Pemberley").
  // markets: a UK blog; "Aladdin at Floral Pavillion" (a panto) was filed to Broadway's Aladdin.
  musicaltheatremusings:     { strategy: 'rss', url: 'https://musicaltheatremusings.co.uk/feed/', titleFilter: MTM_NOT_REVIEW_HEADLINE, reviewsOnly: true, pageConfirmUnlabelled: true,
    markets: ['west-end', 'off-west-end', 'regional', 'tour'], headlineAliases: [[/\bBennett\b/gi, 'Bennet']] },
  // BRO-9215: London Born & Bred (Wix blog) posts Off-West End reviews days late and SERP never surfaced them
  // (Fly You Fools, Dick Whittington And His Cat, Stick Man all arrived via audit-aggregator-gap).
  // blog-feed.xml lists the latest 20 posts. Many reviews carry no "review" word at all: headline is the bare title
  // ("Sherlock's Last Tape", "Cinderella: Buttons Undone!", "Sophie's Surprise Christmas Party", "JACK AND THE BEANSTALK
  // AT THE HACKNEY EMPIRE"), so a review-word filter dropped them (Sherlock's Last Tape missed 2026-12-16 after the first
  // fix). Instead drop only what is not a review (dated listicles, interviews, update/cancelled notices) and let
  // titleLedReviews + show matching decide: a headline must be the show title, lead with it, or carry "review".
  // pageConfirmUnlabelled: with no review word required, a bare "Cinderella" or a show-titled interview could reach a
  // same-titled production, so an item with no review word is checked on the article page (which production it is
  // about). The page check does not prove review-ness (LBB pages carry no reliable marker: stars on some, none on the
  // Hackney review); an interview about the real production is left to content verification (isNonReview, contamination-gate.js). Not pageConfirmAll: the
  // page check refuses labelled reviews (Miss Bennet, Potted Panto) that the review word already proves.
  // titleAtHouseReviews: "JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE" (exactly title + own house) reads as a review, as do
  // "<Title> at <own house>: <verdict>" (A Dickens of a Christmas) and "<Title> - <tagline>" (CEILIDH, Jonathan Larson Project).
  // houseInArticle: its pages often name nobody we have on file (The Choir of Man, Memoriam, The Pianist) but print the
  // venue's address, so an article giving the show's own house and a postcode confirms it (Yippee Ki Yay's Salford one does not).
  londonbornandbred:         { strategy: 'rss', url: 'https://www.londonbornandbred.co.uk/blog-feed.xml', titleFilter: LBB_NOT_REVIEW_HEADLINE, titleLedReviews: true,
    titleAtHouseReviews: true, pageConfirmUnlabelled: true, houseInArticle: /\bRelated Posts\b/ },
  // BRO-8611: Red Bus Londinium Life (WordPress) posts Off-West End press-night reviews days late and
  // SERP never surfaced them (The Bridge, Goblin, Attention all arrived via audit-aggregator-gap).
  // /feed/ lists the latest 10 posts; reviews carry "/review-" in the slug, pantomime/news posts do not.
  redbuslondinium:           { strategy: 'rss', url: 'https://redbuslondinium.uk/feed/', urlFilter: /\/review-/i },
  // BRO-8521: previously SERP-only. Mixed feeds require page confirmation.
  stagetopage:               { strategy: 'rss', url: 'https://www.stagetopage.co.uk/feeds/posts/default', pageConfirmAll: true },
  cherylmarkosky:            { strategy: 'rss', url: 'https://cherylmarkosky.com/feed/', pageConfirmAll: true },
  adriandimanlig:            { strategy: 'rss', url: 'https://www.adriandimanlig.com/feed/', pageConfirmAll: true },
  'seeing-dance':            { strategy: 'rss', url: 'https://www.seeingdance.com/feed/', pageConfirmAll: true },
  // RULE21 / BRO-9903: nine SERP-only outlets missed two opening-window passes each.
  // Page-confirm every candidate, including bare-title reviews on the theatre blogs.
  bachtrack:                { strategy: 'rss', url: 'https://bachtrack.com/rss.xml', urlFilter: /bachtrack\.com\/(?:[a-z]{2}(?:_[a-z]{2})?\/)?review-[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  // The theatre category retains the past misses; the site-wide ten-item feed is mostly film/TV.
  // No "review" requirement in the slug: Franz and Marie, Jeeves Takes Charge and The Children lack it.
  cineramafilm:              { strategy: 'rss', url: 'https://cineramafilm.com/category/theatre-arts/theatre-reviews/feed/', urlFilter: /cineramafilm\.com\/\d{4}\/\d{2}\/\d{2}\/[^/?#]+\/?(?:[?#].*)?$/i, titleLedReviews: true, pageConfirmAll: true },
  jolienstheatrediary:       { strategy: 'rss', url: 'https://www.jolienstheatrediary.com/reviews?format=rss', extraUrls: squarespaceDeepPages('https://www.jolienstheatrediary.com/reviews?format=rss'), urlFilter: /jolienstheatrediary\.com\/reviews\/[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  liftedleg:                { strategy: 'rss', url: 'https://www.liftedleg.com/feed.rss', urlFilter: /liftedleg\.com\/\d{4}\/\d{2}\/[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  // Canonical registry ID, not "morning-star". Reviews have editorial slugs with no review word.
  'the-morning-star':        { strategy: 'rss', url: 'https://morningstaronline.co.uk/rss.xml', urlFilter: /morningstaronline\.co\.uk\/article\/[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  chortle:                  { strategy: 'rss', url: 'https://www.chortle.co.uk/rss/', urlFilter: /chortle\.co\.uk\/review\/\d{4}\/\d{2}\/\d{2}\/\d+\/[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  // The probe's /rss/UK/interviews contains interviews only. /reviews/All holds both past misses.
  'theatre-news':           { strategy: 'rss', url: 'https://www.theatre-news.com/rss/UK/reviews/All', urlFilter: /theatre-news\.com\/review\/UK\/\d+\/(?:Theatre|Musicals|Dance|Opera)\/(?!Top-\d+-)[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  // Its theatre-category feed froze in October; the main feed still carries new theatre reviews.
  // Keep unlabelled stage pieces (Bourne's Cinderella), but drop explicit film articles and roundups.
  closeupculture:            { strategy: 'rss', url: 'https://closeupculture.com/feed/', urlFilter: /closeupculture\.com\/\d{4}\/\d{2}\/\d{2}\/(?![^/?#]*(?:\bfilms?\b|\bmovies?\b|\bcinema\b|\binterview\b|theatre-shows-we))[^/?#]+\/?(?:[?#].*)?$/i, titleLedReviews: true, pageConfirmAll: true },
  operationlivetheatre:      { strategy: 'rss', url: 'https://www.operationlivetheatre.com/blog-feed.xml', urlFilter: /operationlivetheatre\.com\/post\/[^/?#]+/i, titleLedReviews: true, pageConfirmAll: true },
  'sierz-co-uk':             { strategy: 'rss', url: 'https://sierz.co.uk/reviews/feed/' },
  liamodell:                 { strategy: 'rss', url: 'https://liamodell.com/feed/' },
  readaboutstuff:            { strategy: 'rss', url: 'https://readaboutstuff.com/feed/' },
  // Afridiziak mixes offers/interviews/news; reviews live under /reviews/
  'afridiziak-theatre-news': { strategy: 'rss', url: 'https://www.afridiziak.com/feed/', urlFilter: /\/reviews\// },
  'musical-theatre-review':  { strategy: 'rss', url: 'https://musicaltheatrereview.com/feed/' },
  'plays-to-see':            { strategy: 'rss', url: 'https://playstosee.com/feed/' },
  'a-youngish-perspective':  { strategy: 'rss', url: 'https://ayoungishperspective.co.uk/feed/' },
  monstagigz:                { strategy: 'rss', url: 'https://monstagigz.com/feed/' },
  'north-west-end':          { strategy: 'rss', url: 'https://northwestend.com/feed/' },
  // South London Press: local news site; theatre reviews carry "review" in the slug
  'south-london':            { strategy: 'rss', url: 'https://southlondon.co.uk/feed/', urlFilter: /review/i },
  'theatre-vibe':            { strategy: 'rss', url: 'https://theatrevibe.co.uk/feed/' },
  'west-end-wilma':          { strategy: 'rss', url: 'https://westendwilma.com/feed/' },
  pinkprincetheatre:         { strategy: 'rss', url: 'https://www.pinkprincetheatre.com/blog-feed.xml' },
  viewfromthegods:           { strategy: 'rss', url: 'https://viewfromthegods.co.uk/feed/' },
  fairypoweredproductions:   { strategy: 'rss', url: 'https://fairypoweredproductions.com/feed/' },
  adventuresintheatreland:   { strategy: 'rss', url: 'https://www.adventuresintheatreland.com/blog-feed.xml' },
  unmissabletheatre:         { strategy: 'rss', url: 'https://unmissabletheatre.co.uk/reviews?format=rss' },
  theartsdispatch:           { strategy: 'rss', url: 'https://theartsdispatch.substack.com/feed' },
  jackstage:                 { strategy: 'rss', url: 'https://www.jackstage.co.uk/blog-feed.xml' },
  rolandcat:                 { strategy: 'rss', url: 'https://rolandcat.substack.com/feed' },
  revstanstheatreblog:       { strategy: 'rss', url: 'https://revstanstheatreblog.co.uk/feed/' },
  matineemouse:              { strategy: 'rss', url: 'https://matineemouse.substack.com/feed' },
  'rhombus-rota':            { strategy: 'rss', url: 'https://rhombusrota.co.uk/feed/' },
  'harry-theatre-life':      { strategy: 'rss', url: 'https://www.harrytheatrelife.co.uk/blog-feed.xml' },
  onin:                      { strategy: 'rss', url: 'https://onin.london/feed/' },
  // BRO-6921: these were SERP-only, so a review reached us only if a search
  // engine had indexed it inside the lookback (totaltheater1 Fish, Arts Fuse
  // Slam Frank, Exeunt Creation Stories were all hand-ingested). Feeds probed 200.
  totaltheater1:             { strategy: 'rss', url: 'https://totaltheater1.wordpress.com/feed/' },
  // pageConfirmAll: general-arts feeds (film, books, Boston stages). A feed
  // match alone is not trusted here: every match must also page-confirm.
  artsfuse:                  { strategy: 'rss', url: 'https://artsfuse.org/feed/', titleFilter: /\b(theat(er|re)|review|stage|play|musical|off-broadway)\b/i, pageConfirmAll: true },
  // BRO-7217: the site-wide /feed/ went empty (0 items) when Exeunt moved reviews to a custom post type; /reviews/feed/ carries them.
  'exeunt-magazine':         { strategy: 'rss', url: 'https://exeuntnyc.com/reviews/feed/', pageConfirmAll: true },
  // BRO-7051: frequent Off-Broadway / Off-West End reviewers that were SERP-only, so the
  // 3-hourly opening-window run (feed + listing only, no SERP) could not see them.
  // Feeds probed 200 with items on 2026-11-06 (probe-outlet-feeds.js). Mixed feeds page-confirm.
  londonpubtheatres:         { strategy: 'rss', url: 'https://www.londonpubtheatres.com/feed/rss2' },
  // BRO-9810: /feed/ carries only interviews/news (newest item 5+ weeks stale); reviews live on the custom
  // post type feed /review/feed/ (100 items, ~3 months deep). Relative Motion, Attention and Sherlock's
  // Last Tape were all found days late by audit-aggregator-gap because of the wrong feed.
  // Bare-title headlines on a UK-wide feed (Brighton/Scotland too): page-confirm so a regional "Peter Pan" can't reach a same-titled show.
  fringereview:              { strategy: 'rss', url: 'https://fringereview.co.uk/review/feed/', titleLedReviews: true, pageConfirmUnlabelled: true },
  // BRO-8610: reviewsgate had no listing strategy, so The Moth, Dogstar and Relative Motion were all
  // found days late by audit-aggregator-gap. The site (now Squarespace; reviewsgate.com is a different,
  // unrelated site and /feed/ 404s) serves its reviews as RSS at /all-reviews?format=rss.
  // pageConfirmAll: mixed feed (concerts, opera) and venue addresses name other shows ("Swiss Cottage" matched The Cottage).
  // headlineAliases: Squarespace joins the page's title lines with nothing between them ("The Mothby Paul HerzbergThe Finborough
  // Theatre", "Fire Fireby John Webber", 2026-10-30), so the title was never a whole word. The cut-off lead is put in front and
  // the headline kept, so a title that really ends in "by" ("Whitby Rose") still matches.
  reviewsgate:               { strategy: 'rss', url: 'https://www.reviewsgate.co.uk/all-reviews?format=rss', pageConfirmAll: true,
    // Two passes, so an inner capital ("L'Amour", "McQueen") cannot stop the "by" cut: the first cuts before the glued "by",
    // the second cuts the leading part at a joined capital. Every cut is kept in front of the original.
    headlineAliases: [[/^([^|]{1,80}?[\p{L}\d!?.)"'’”](?=by \p{Lu}))/u, '$1 | $1'], [/^([^|]{1,80}?[\p{Ll}\d!?.)"'’”](?=\p{Lu}))/u, '$1 | $1']] },
  // BRO-8695: Once A Week Theatre (WordPress, Edward Lukes) had no listing strategy, so it was
  // SERP-only: skipped by the opening-window runs, never surfaced by SERP. Dogstar, Relative Motion
  // and Are You Even Indian? all arrived days late via audit-aggregator-gap. /feed/ lists the
  // latest 10 posts, every one a review titled "“Show” at the Venue".
  // The critic also backdates posts to the night of the visit: Cloud 9 (post id 9441) went up after the Dec 8 post (id 9438)
  // dated 2026-11-29, and Rent (9412) after Dogstar (9402) dated 2026-10-31. A 7-day cut on the stamped date never
  // sees such a post, so this feed's 10 items are read back 60 days (rssItemsInWindow). Every slug ends in the house.
  onceaweektheatre:          { strategy: 'rss', url: 'https://onceaweektheatre.com/feed/', lookbackDays: 60, slugNamesVenue: true },
  'partially-obstructed-view': { strategy: 'rss', url: 'https://partially-obstructed-view.blogspot.com/feeds/posts/default' },
  stagebuddy:                { strategy: 'rss', url: 'https://stagebuddy.com/feed', pageConfirmAll: true },
  'the-knockturnal':         { strategy: 'rss', url: 'https://theknockturnal.com/feed/', pageConfirmAll: true },
  'lighting-and-sound-america': { strategy: 'rss', url: 'https://lightingandsoundamerica.com/news/rss.asp', titleFilter: /\b(review|theat(er|re)|broadway|musical|play)\b/i, pageConfirmAll: true },
  // BRO-7051: New York Sun reviews appear at /article/<slug> (25 OB reviews in 6 months) but the
  // site has no RSS/WP API we could find, and nysun.com answered 429 to every probe from the
  // sandbox, so the arts section page is read instead. Unverified from here: confirm with a
  // dispatch of outlet-listing-poller.yml (dry_run, outlets=new-york-sun) and adjust the url.
  // BRO-8189 (2): /section/culture shows ~9 mixed arts items (film, music, boxing), so a theatre review rolls
  // off within hours: The Dead, 1904 (published 2026-12-02 12:08 UTC) was never picked up by the four window
  // reads after it (Dec 2 15:12 to Dec 3 10:14 UTC), though its slug names the show.
  // The chief critic's author page lists only her last 12 pieces (about 3 weeks, ~95% of the Sun's 2026
  // reviews are hers). Page 1 only: the site's pagination is broken (scripts/lib/author-pages/nysun.js).
  'new-york-sun':            { strategy: 'listing-html', url: 'https://www.nysun.com/section/culture', urlFilter: /nysun\.com\/article\//, pageConfirmAll: true,
    extraUrls: ['https://www.nysun.com/author/elysa-gardner'],
    // BRO-8189 (3): article pages are metered for the fetcher (headline, deck, caption and lede only), so the
    // cast/director check refused The Dead, 1904 and cached the refusal for a week. See titleOnlyAtOpening.
    titleOnlyAtOpening: true,
    // BRO-8189: A Few Good Men, 2:22 and Blue Man Group were all missed by the first pass. The
    // culture page is a Next.js shell that 429s plain fetches (its links are unverified), and NY Sun
    // slugs often omit the show ("a-blue-streak-of-staleness"), so a listing can never name the show.
    // Per-show SERP (by title) runs beside the listing and its headline carries the show.
    perShowSerp: true },
};

// Outlets where we use WordPress REST API (separate — API approach, no URL scraping needed)
const WP_API_CONFIG = {
  nysr: {
    apiBase: 'https://nystagereview.com/wp-json/wp/v2/posts',
    // No category filter — NYSR only posts theater reviews
    params: 'per_page=50&orderby=date&order=desc',
    reviewsOnly: true,
  },
  // TheaterMania (BRO-6921): custom post type "news", category 157 = Reviews (the
  // id scripts/lib/theatermania-discovery.js uses). Replaces the 5-item listing
  // page, which dropped reviews between polls. Like every WP_API outlet there is
  // no SERP fallback: an API error counts in "Outlets with errors".
  theatermania: {
    apiBase: 'https://www.theatermania.com/wp-json/wp/v2/news',
    params: 'categories=157&per_page=100&_fields=link,date,title&orderby=date&order=desc',
    urlFilter: /\/news\/review-/,
    reviewsOnly: true,
  },
  // Times Square Chronicles and Gay City News (BRO-6921 follow-up) had no feed and
  // were SERP-only, so a review whose headline had no "review" word (TSC's Phyl,
  // 2026-10-23) was never seen. Their categories (TSC 504 Theater, 298 Off Broadway,
  // 283 Broadway; GCN 24 Theater) mix reviews with news, so not reviewsOnly: a
  // headline counts as a review when it leads with the title (titleLedReviews),
  // and the page check still has to find the title plus a credit.
  'times-square-chronicles': {
    apiBase: 'https://t2conline.com/wp-json/wp/v2/posts',
    params: 'categories=504,298,283&per_page=100&_fields=link,date,title&orderby=date&order=desc',
    titleLedReviews: true,
    keepSerp: true,
  },
  'gay-city-news': {
    apiBase: 'https://gaycitynews.com/wp-json/wp/v2/posts',
    params: 'categories=24&per_page=50&_fields=link,date,title&orderby=date&order=desc',
    titleLedReviews: true,
    keepSerp: true,
  },
  // La Voce di New York (BRO-10468): the RSS feed holds ONE post of the whole bilingual paper, so its English theater
  // reviews were only ever found by search. Tag 14367 = "New York theater". Its critics often review two or three shows
  // under a headline that names none ("Three Shows at the SoHo Playhouse ..."): countRoundups reads those pages.
  'la-voce-di-new-york': {
    apiBase: 'https://lavocedinewyork.com/wp-json/wp/v2/posts',
    params: 'tags=14367&per_page=50&_fields=link,date,title&orderby=date&order=desc',
    urlFilter: /\/en\//,
    countRoundups: true,
    keepSerp: true,
  },
  // OperaWire (BRO-10468): category 73 = Stage Reviews. Houses everywhere stage the same titles (Wexford's Much Ado
  // About Nothing matched Broadway's), so every match is checked on the page.
  operawire: {
    apiBase: 'https://operawire.com/wp-json/wp/v2/posts',
    params: 'categories=73&per_page=100&_fields=link,date,title&orderby=date&order=desc',
    pageConfirmAll: true,
    keepSerp: true,
  },
  'nyt-theater': {
    apiBase: 'https://newyorktheater.me/wp-json/wp/v2/posts',
    params: 'per_page=50&orderby=date&order=desc',
  },
  // LondonTheatre1: WP REST API, category 14 = reviews
  londontheatre1: {
    apiBase: 'https://www.londontheatre1.com/wp-json/wp/v2/posts',
    params: 'categories=14&per_page=50&orderby=date&order=desc',
  },
  // Everything Theatre (BRO-7401): Off-West End's most prolific fringe outlet, category 3799 = Reviews.
  // It was census-only, so the 3-hourly opening-window run never read it and the once-a-day run
  // (cron fires ~17:00 UTC) lost the race to the aggregator-gap sweep on Ceilidh, The Moth,
  // Speculations and Dogstar. Headlines ("Review: <Title>, <Venue>") also hit other shows of the same
  // name (Mean Girls in Sheffield -> Girls at the Young Vic, Wicked Fridays -> Wicked), so every
  // match is checked on the page (title plus credit or venue), like the census path did.
  'everything-theatre': {
    apiBase: 'https://everything-theatre.co.uk/wp-json/wp/v2/posts',
    params: 'categories=3799&per_page=100&_fields=link,date,title&orderby=date&order=desc',
    urlFilter: /\/review-/,
    reviewsOnly: true,
    pageConfirmAll: true,
    // BRO-7401: every headline is "Review: <Title>, <House>". Its page often names no credit on file (Nutcracker, London
    // Coliseum) or writes the house short (Orlando, "New Diorama"), and those two real reviews were refused unseen.
    headlineProof: 'page',
    // The daily run still reads the census source every day (the feed sees only running shows and
    // one page of posts; the census also matches runs that closed in the lookback, and covers a
    // failed or blocked feed).
    keepCensus: true,
  },
  // Theatre Weekly (BRO-8618): the first pass kept missing its Off-West End reviews (Cranford, Nine Night,
  // Club NVRLND; the aggregator-gap sweep found each a day or two later). Its RSS feed carries only the 10
  // newest posts, news and first-look pieces included, so a review fell off the feed before the run read it
  // ("0 items in window"), while the WP API census source saw it but is report-only. Read the posts API
  // (100 newest, /review- slugs only) in the opening-window lane; headlines name the show and venue, so every
  // match is checked on the page, like Everything Theatre.
  'theatre-weekly': {
    apiBase: 'https://theatreweekly.com/wp-json/wp/v2/posts',
    params: 'per_page=100&_fields=link,date,title&orderby=date&order=desc',
    urlFilter: /\/review-/,
    reviewsOnly: true,
    pageConfirmAll: true,
    keepCensus: true,
  },
  // The Spy in the Stalls (BRO-8820): the first pass missed Speculations, A Homo Alone 2 and Jack and The Beanstalk
  // (each found a day later by audit-aggregator-gap). Its RSS feed holds only the 2 newest posts, so a review
  // fell off the feed before the run read it. The posts API lists 100 newest; slugs are /YYYY/MM/<show>/ with the
  // show, stars and venue in the title markup, so every match is checked on the page, like Theatre Weekly.
  'the-spy-in-the-stalls': {
    apiBase: 'https://thespyinthestalls.com/wp-json/wp/v2/posts',
    params: 'per_page=100&_fields=link,date,title&orderby=date&order=desc',
    urlFilter: /thespyinthestalls\.com\/\d{4}\/\d{2}\/[^/?#]+\/?(?:[?#]|$)/,
    reviewsOnly: true,
    pageConfirmAll: true,
    keepCensus: true,
  },
  // OpeningNight.Online (BRO-9900): no entry, so it was SERP-only (skipped by the opening-window runs) and the
  // aggregator-gap sweep found Kate, Allie and the '86 Mets, Inter Alia and Rowling In It days later. The site mixes
  // press releases and music in one feed; categories 28 Theater, 31 Off Broadway, 590 Broadway, 609 Musical Theater
  // hold the stage reviews. Titles are the bare show title ("Rowling In It: Villain In Progress"), so no review word
  // to filter on: every match is checked on the page.
  openingnight: {
    apiBase: 'https://openingnight.online/wp-json/wp/v2/posts',
    params: 'categories=28,31,590,609&per_page=100&orderby=date&order=desc&_fields=link,date,title',
    reviewsOnly: true,
    pageConfirmAll: true,
  },
  // Chicago Tribune: WP REST API, category 135 = Theater (confirmed 9000+ posts)
  chicagotribune: {
    apiBase: 'https://www.chicagotribune.com/wp-json/wp/v2/posts',
    params: 'categories=135&per_page=20&orderby=date&order=desc',
  },
};

// BRO-6965: every feed the opening-night lane reads is also read here, daily, on the lane's rules
// (market, review word, reviewsOnly, titledReviews). Derived from LANE_FEEDS so the two lists cannot drift;
// tests/unit/daily-lane-feeds.test.mjs fails when a LANE_FEEDS outlet is not read here.
Object.assign(OUTLET_STRATEGY_CONFIG, dailyLaneFeedConfigs({ ...OUTLET_STRATEGY_CONFIG, ...WP_API_CONFIG }, SKIP_OUTLETS));

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function freePreview(opts) {
  return opts.dryRun && (!opts.allowPaid || (opts.openingWindow && opts.maxPaid === 0));
}

function wholeNumber(value, flag) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error(flag + ' requires a nonnegative whole number');
  return Number(value);
}

function parseArgs(args = process.argv.slice(2)) {
  // Validate before consuming values. A missing --outlets value must never swallow --dry-run.
  const { error, help } = validateArgs(args, {
    flags: ['--dry-run', '--allow-paid', '--opening-window'],
    valueFlags: ['--lookback-days', '--outlets', '--market', '--min-show-count', '--max-paid'],
  });
  if (error || help) throw new Error('Invalid poller arguments. See --help.');
  const seen = new Set();
  const opts = {
    dryRun: false,
    allowPaid: false,
    lookbackDays: 7,
    outlets: null,
    market: null,
    minShowCount: 5,
    openingWindow: false, // BRO-7051: 0-3 days past opening (West End and Off-West End 0-7, BRO-7401/8828), free feeds/listings only, capped paid fetches
    maxPaid: ow.DEFAULT_MAX_PAID,
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (seen.has(flag)) throw new Error('Repeated poller option: ' + flag);
    seen.add(flag);
    switch (flag) {
      case '--dry-run': opts.dryRun = true; break;
      case '--allow-paid': opts.allowPaid = true; break;
      case '--lookback-days': opts.lookbackDays = wholeNumber(args[++i], flag); break;
      case '--outlets': opts.outlets = args[++i].split(',').map(s => s.trim()); break;
      case '--market': opts.market = args[++i]; break;
      case '--min-show-count': opts.minShowCount = wholeNumber(args[++i], flag); break;
      case '--opening-window': opts.openingWindow = true; break;
      case '--max-paid': opts.maxPaid = wholeNumber(args[++i], flag); break;
    }
  }
  if (opts.allowPaid && !opts.dryRun) throw new Error('--allow-paid requires --dry-run');
  if (seen.has('--max-paid') && !opts.openingWindow) throw new Error('--max-paid requires --opening-window');
  if (freePreview(opts)) opts.maxPaid = 0; // Also passed to reservedFeedOutlets.
  return opts;
}

// ---------------------------------------------------------------------------
// HTTP helpers (simple, no BD/SB — used for RSS and WP API)
// ---------------------------------------------------------------------------

function fetchSimple(url, timeoutMs = 15000, redirectsLeft = 5) {
  return fetchSimpleWithHeaders(url, timeoutMs, redirectsLeft).then(r => r.body);
}

// Same request as fetchSimple, resolving { body, headers } so a caller can read the CDN's cache headers.
function fetchSimpleWithHeaders(url, timeoutMs = 15000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const mod = urlObj.protocol === 'https:' ? require('https') : require('http');
    const req = mod.get(
      { hostname: urlObj.hostname, port: urlObj.port || undefined, path: urlObj.pathname + urlObj.search, headers: { 'User-Agent': 'BroadwayScorecard/1.0 (+https://broadwayscorecard.com)', Accept: 'application/rss+xml, application/atom+xml, application/json, text/html' } },
      res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error(`Too many redirects for ${url}`));
          // Location may be relative (e.g. Squarespace "/offoffonline?format=rss").
          const next = new URL(res.headers.location, url).toString();
          return fetchSimpleWithHeaders(next, timeoutMs, redirectsLeft - 1).then(resolve, reject);
        }
        if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode} for ${url}`)); }
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => resolve({ body: Buffer.concat(chunks).toString('utf-8'), headers: res.headers }));
      }
    );
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error(`Timeout fetching ${url}`)); });
    req.on('error', reject);
  });
}

// BRO-7470: a plain listing read that the CDN answered from a stale copy (londontheatre.co.uk sends
// s-maxage=180 + stale-while-revalidate=43200, so it can be hours old: the list as of our previous read)
// waits for the re-render that read triggered and reads again. Nine Night's review was up at 09:43Z;
// the 09:46Z and 11:01Z window reads both got a list without it.
const STALE_REFETCH_DELAY_MS = 6000;
const STALE_REFETCH_MAX = 2;
async function fetchFreshPlain(url, timeoutMs = 20000, { fetcher = fetchSimpleWithHeaders, sleep = (ms) => new Promise(r => setTimeout(r, ms)), delayMs = STALE_REFETCH_DELAY_MS, maxRefetch = STALE_REFETCH_MAX } = {}) {
  let res = await fetcher(url, timeoutMs);
  for (let i = 0; i < maxRefetch; i++) {
    const st = cdnStaleness(res && res.headers);
    if (!st.stale) break;
    console.log(`  [listing-html] stale CDN copy (${st.reason}), re-reading in ${Math.round(delayMs / 1000)}s`);
    await sleep(delayMs);
    try { res = await fetcher(url, timeoutMs); } catch (err) { console.warn(`  [listing-html] re-read failed (${err.message}), keeping the stale copy`); break; }
    if (i === maxRefetch - 1 && cdnStaleness(res && res.headers).stale) console.warn(`  ⚠ [listing-html] still a stale CDN copy after ${maxRefetch} re-reads: newest reviews may be missing until the next run`);
  }
  return res ? res.body : '';
}

// BRO-9430: a feed answered from a page cache that does not say how old its copy is gets one more free read past the
// cache (see cacheAgeUnknown). A failed or non-feed second read keeps the first.
async function fetchFreshFeed(url, timeoutMs, { fetcher = fetchSimpleWithHeaders, isExpected = () => true, now = Date.now() } = {}) {
  const res = await fetcher(url, timeoutMs);
  const past = cacheAgeUnknown(res.headers) ? cacheBustUrl(url, now) : null;
  if (!past) return res.body;
  try {
    const fresh = await fetcher(past, timeoutMs);
    if (isExpected(fresh.body)) return fresh.body;
    console.warn('  [rss] read past the page cache was not a feed, keeping the cached copy');
  } catch (err) { console.warn(`  [rss] read past the page cache failed (${err.message}), keeping the cached copy`); }
  return res.body;
}

// ---------------------------------------------------------------------------
// Rejected-URL cache (cross-market / classifier rejects)
// ---------------------------------------------------------------------------

let _rejectedCache = null;       // Set<string>: "url|||showId" keys for fast lookup
let _rejectedCacheList = null;   // Array<{url,showId,outletId,reason,rejectedAt}>: ordered FIFO

// Count paid page attempts. Uncapped on ordinary daily runs, capped in the opening
// window and disabled in both modes for previews unless explicitly opted in.
function runPaidBudget(opts) {
  if (freePreview(opts)) return ow.createPaidBudget(0);
  return ow.createPaidBudget(opts.openingWindow ? opts.maxPaid : Infinity);
}

let paidBudget = ow.createPaidBudget(Infinity);
// reserveKey (BRO-8742): an outlet id holding a reserved slot (withFeedReserve) spends that slot, not the shared cap.
// BRO-10231: freePreview sets the budget to zero at this single boundary for XML
// proxy retries, direct/backup listings, article checks and the census callback.
// Search uses a different provider and has its own two guards below.
async function paidFetchPage(url, o, reserveKey) {
  if (!paidBudget.attempt(reserveKey)) {
    const e = new Error('paid fetch budget exhausted');
    e.code = 'PAID_BUDGET';
    throw e;
  }
  return fetchPage(url, o);
}

// BRO-8742: in an opening-window run the outlets go in show-count order, so a low-volume outlet whose feed
// blocks the CI runner (New York Notebook on Substack) asked for a paid retry after the shared cap (max_paid,
// 8 per run) was spent, read 'paid fetch budget exhausted', and its review was found ~12h later by the
// aggregator-gap sweep (Rope, Ms. Blakk for President, Inter Alia). Each known-blocked feed now holds one
// reserved paid slot for its primary feed read, outside the shared cap. Owner chose this (Option A) over
// raising max_paid for everyone. Pinned outlets first, then any rss feed the last health snapshot saw blocked.
// Cost (rss feeds): at most min(FEED_RESERVE_MAX, maxPaid) extra paid calls per window run (8 blocked feeds on 2026-12-11,
// ~8 window runs/day while a show is in the window: ~1.9k calls/month, ~$3 worst case at $1.50/1k).
// maxPaid 0 (the hourly tick, or a no-spend dispatch) reserves nothing.
const RESERVED_FEED_OUTLETS = ['new-york-notebook', 'slantmagazine', 'front-row-center'];
const FEED_RESERVE_MAX = 8;
// BRO-8035: the three WordPress outlets on SiteGround share one runner-IP bot check: they all answer HTTP 202 (or time
// out) together, on 17 of 90 window runs (2026-12-26..30). The WP read never passed its reserve key, so on the 9 blocked
// full runs openingnight was refused by the spent shared cap 9 times and times-square-chronicles 7; londontheatre1 got
// through only because it is read earlier. The block follows the runner, not the outlet, so last run's health cannot
// predict it: these are pinned, on top of FEED_RESERVE_MAX so no blocked rss feed loses its slot. A slot costs nothing
// unless the direct read fails: about 3 calls on 1 full run in 5 (~180 calls/month, ~$0.27). maxPaid 0 still reserves nothing.
const RESERVED_WP_OUTLETS = ['londontheatre1', 'openingnight', 'times-square-chronicles'];
function reservedFeedOutlets(runOutlets, previousHealth, { pinned = RESERVED_FEED_OUTLETS, maxPaid = Infinity } = {}) {
  const max = Math.max(0, Math.min(FEED_RESERVE_MAX, Number.isFinite(maxPaid) ? maxPaid : FEED_RESERVE_MAX));
  const inRun = new Set(runOutlets || []);
  const prev = (previousHealth && previousHealth.outlets) || {};
  const blocked = Object.keys(prev).filter(id => prev[id] && prev[id].directBlocked && prev[id].strategy === 'rss').sort();
  const out = [];
  for (const id of [...pinned, ...blocked]) {
    if (out.length >= max) break;
    if (inRun.has(id) && !out.includes(id)) out.push(id);
  }
  out.push(...RESERVED_WP_OUTLETS.filter(id => inRun.has(id) && !out.includes(id)).slice(0, max));
  return out;
}
/** One reserved paid attempt per outlet id; anything else (and a second attempt) goes to the budget's own cap. */
function withFeedReserve(budget, outletIds) {
  const left = new Set(budget.max === 0 ? [] : outletIds || []);
  const shared = budget.attempt.bind(budget);
  budget.reserved = [...left];
  budget.reserveUsed = 0;
  budget.attempt = (key) => {
    if (key && left.has(key)) { left.delete(key); budget.reserveUsed++; return true; }
    return shared();
  };
  return budget;
}

function unexpiredRejections(entries, now = Date.now()) {
  return entries.filter(e => e && now - Date.parse(e.rejectedAt) < REJECTED_URL_TTL_MS);
}

function _loadRejectedCache() {
  if (_rejectedCache) return _rejectedCache;
  _rejectedCache = new Set();
  _rejectedCacheList = [];
  try {
    if (fs.existsSync(REJECTED_URL_CACHE)) {
      const raw = JSON.parse(fs.readFileSync(REJECTED_URL_CACHE, 'utf-8'));
      if (Array.isArray(raw)) {
        _rejectedCacheList = unexpiredRejections(raw);
        for (const e of _rejectedCacheList) {
          if (e && e.url && e.showId) _rejectedCache.add(`${e.url}|||${e.showId}`);
        }
      }
    }
  } catch (e) {
    console.warn(`  ⚠ Could not load rejected-URL cache (${e.message}); starting empty`);
    _rejectedCache = new Set();
    _rejectedCacheList = [];
  }
  return _rejectedCache;
}

function isRejectedCached(url, showId) {
  _loadRejectedCache();
  return _rejectedCache.has(`${url}|||${showId}`);
}

function recordRejection({ url, showId, outletId, reason }) {
  _loadRejectedCache();
  const key = `${url}|||${showId}`;
  if (_rejectedCache.has(key)) return;  // Already recorded
  _rejectedCache.add(key);
  _rejectedCacheList.push({
    url,
    showId,
    outletId,
    reason,
    rejectedAt: new Date().toISOString(),
  });
  // FIFO cap: drop oldest entries when over the limit.
  while (_rejectedCacheList.length > REJECTED_URL_CACHE_MAX) {
    const removed = _rejectedCacheList.shift();
    if (removed) _rejectedCache.delete(`${removed.url}|||${removed.showId}`);
  }
}

function flushRejectedCache() {
  if (!_rejectedCacheList) return;
  try {
    const dir = path.dirname(REJECTED_URL_CACHE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(REJECTED_URL_CACHE, JSON.stringify(_rejectedCacheList, null, 2) + '\n');
  } catch (e) {
    console.warn(`  ⚠ Could not write rejected-URL cache: ${e.message}`);
  }
}

/**
 * Heuristic: is this 'skipped' reason worth caching? Transient failures
 * (e.g. domain-mismatch on URL that may later be corrected) shouldn't pin a
 * URL forever. Classifier rejections (cross-market) are durable — the URL
 * isn't going to magically become a different market on retry.
 */
function shouldCacheSkipReason(reason) {
  if (!reason) return false;
  // credited-person-as-critic is durable in the same sense: the byline is a
  // credited member of this show's creative team, and retrying the same URL
  // cannot change that. Without it the poller re-attempts every cycle forever.
  return /cross-market|junk-outlet|suspicious-outlet-id|credited-person-as-critic/.test(reason);
}

// ---------------------------------------------------------------------------
// Stub file creation
// ---------------------------------------------------------------------------

function buildStubPath(showId, outletId) {
  return path.join(REVIEW_TEXTS_DIR, showId, generateReviewFilename(outletId, 'unknown'));
}

/**
 * After the writer refuses a write with 'flagged-filename-collision' (BRO-3182):
 * is the flagged file that blocked it for this SAME url? Classification only,
 * never a skip. Same-url refusals are usually an already-rejected URL
 * re-matched daily (26 on 2026-09-26), but some carry a FALSE flag (Table 17 /
 * First Night, BRO-4185), so they stay visible as a count; a false flag is
 * fixed at read time in review-guards, not by suppressing rediscovery here.
 */
function isSameUrlFlaggedTarget(showId, outletId, url, reviewTextsDir = REVIEW_TEXTS_DIR) {
  const filepath = path.join(reviewTextsDir, showId, generateReviewFilename(outletId, 'unknown'));
  let data;
  try { data = JSON.parse(fs.readFileSync(filepath, 'utf-8')); } catch { return false; }
  return isFlaggedMergeTarget(data) && !!data.url && normalizeUrl(data.url) === normalizeUrl(url);
}

/**
 * Check idempotency: does a stub already exist for this outlet + URL in this show's dir?
 * Returns true if we should SKIP (already filed).
 * This check is per-show-dir — so the same URL can be filed under Show A and Show B independently.
 */
function alreadyFiled(showId, outletId, url, reviewTextsDir = REVIEW_TEXTS_DIR) {
  const showDir = path.join(reviewTextsDir, showId);
  const existing = findExistingReviewFile(showDir, outletId, 'unknown');
  const existingUrl = existing && existing.data && existing.data.url;
  if (existingUrl && sameArticleUrl(existingUrl, url)) return true;
  // BRO-7471: the URL may already sit under a named critic (the sweep files "whatsonstage--rachel-agyekum.json",
  // and feed stubs now carry the feed's byline). The 'unknown' lookup above never sees those.
  return outletFileWithUrl(showDir, outletId, url) !== null;
}

/** Basename of a file in showDir for this outlet whose url is `url`, else null. */
function outletFileWithUrl(showDir, outletId, url) {
  let names;
  try { names = fs.readdirSync(showDir); } catch { return null; }
  let want;
  try { want = normalizeUrl(url); } catch { want = url; }
  for (const name of names) {
    if (!name.startsWith(`${outletId}--`) || !name.endsWith('.json')) continue;
    try {
      const u = JSON.parse(fs.readFileSync(path.join(showDir, name), 'utf-8')).url;
      if (u && (u === url || normalizeUrl(u) === want || sameArticleUrl(u, url))) return name;
    } catch { /* unreadable file: not a match */ }
  }
  return null;
}

/**
 * BRO-7471: the critic name a feed stub is filed under. The feed's byline, unless that critic's slot already
 * holds a DIFFERENT url: the writer would merge into it (a flagged slot keeps its flags, a complete one refuses
 * the url swap) and the review would be lost silently. Then it files as Unknown, as before.
 */
function stubCriticName(showId, outletId, feedCritic, url, reviewTextsDir = REVIEW_TEXTS_DIR) {
  if (!feedCritic) return 'Unknown';
  const slot = path.join(reviewTextsDir, showId, generateReviewFilename(outletId, feedCritic));
  let data;
  try { data = JSON.parse(fs.readFileSync(slot, 'utf-8')); } catch { return feedCritic; }
  if (!data || !data.url) return feedCritic;
  try { return normalizeUrl(data.url) === normalizeUrl(url) ? feedCritic : 'Unknown'; } catch { return 'Unknown'; }
}

function createStub(showId, outletId, outletDisplayName, url, headline, publishDate, isMultiShow, nytCriticsPick, dryRun, criticName = null, { allowCrossShowUrl = false } = {}) {
  // Route through the shared writer so the cross-market/same-title classifier
  // (classifyMarketRouting in market-routing.js) runs on every poller stub.
  // Without this the poller can file an article under the wrong production of
  // a same-titled revival (Codex flagged this in plan-review of bc88039868).
  const fields = {
    publishDate: publishDate || null,
  };
  if (isMultiShow) fields.isMultiShowReview = true;
  if (nytCriticsPick) fields.nytCriticsPick = true;
  // The page was read and reviews each of these shows (BRO-10468): one address, several shows, all real.
  if (allowCrossShowUrl) fields.allowCrossShowUrl = true;

  const result = createOrMergeReviewFile(showId, {
    outletId,
    outlet: outletDisplayName,
    // BRO-7471: the feed's own byline when the outlet's feed carries one (feedItemCritic), else Unknown.
    criticName: criticName || 'Unknown',
    url,
    source: 'outlet-listing-poller',
    publishDate: publishDate || null,
    fields,
  }, { dryRun });

  if (dryRun) {
    if (result.action === 'skipped') {
      console.log(`  [DRY RUN] Skipped ${showId}/${outletId}: ${result.reason}`);
    } else {
      console.log(`  [DRY RUN] Would ${result.action}: ${showId}/${result.filepath ? path.basename(result.filepath) : outletId} (${url})`);
      if (isMultiShow) console.log(`            isMultiShowReview: true`);
    }
    return result;
  }

  if (result.action === 'skipped') {
    console.log(`  ⤼ Skipped ${showId}/${outletId}: ${result.reason}`);
  } else if (result.action === 'new') {
    console.log(`  ✓ Filed: ${showId}/${path.basename(result.filepath || '')}`);
  } else if (result.action === 'updated') {
    console.log(`  ↻ Merged: ${showId}/${path.basename(result.filepath || '')}`);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Per-outlet fetch strategies
// ---------------------------------------------------------------------------

/**
 * Fetch a feed or sitemap directly; if the outlet blocks the CI runner (Substack,
 * Slant, Front Row Center 403'd for 30+ days; Observer's sitemap 403s, BRO-6340),
 * retry once through the shared provider chain. The proxied body is accepted only
 * when `isExpected` recognises its XML root, so a block page still throws and the
 * caller falls back to SERP instead of reading "no new reviews".
 */
async function fetchXmlWithProxyRetry(url, label, isExpected, { proxyRetry = true, timeoutMs, health, ignoreDomainSkips, reserveKey } = {}) {
  try {
    const body = label === 'rss' ? await fetchFreshFeed(url, timeoutMs, { isExpected }) : await fetchSimple(url, timeoutMs);
    // A 200 challenge/block page (slantmagazine's Cloudflare "Just a moment...",
    // BRO-6352) parsed to 0 items and read as "no new reviews". Treat it like a
    // failed fetch: proxy retry, then the caller's SERP fallback.
    if (!isExpected(body)) throw new Error(`direct fetch returned a non-${label} page`);
    return body;
  } catch (err) {
    if (!proxyRetry) throw err;
    if (health) health.directBlocked = true;
    if (paidBudget.max !== 0) console.log(`  [${label}] direct fetch failed (${err.message}); retrying via fetchPage`);
    const result = await paidFetchPage(url, { renderJs: false, ...(ignoreDomainSkips ? { ignoreDomainSkips } : {}) }, reserveKey);
    const content = result && unwrapBrowserText(result.content);
    if (!isExpected(content)) {
      throw new Error(`fetchPage returned an unexpected page for ${url}`);
    }
    console.log(`  [${label}] via fetchPage (${result.source || 'unknown'})`);
    return content;
  }
}

/**
 * Note a failed feed read in this run's health map. BRO-7574: a feed that needs a paid retry and was refused by the
 * budget (the --max-paid 0 hourly tick) says nothing about the feed, so its entry is dropped and the window run's
 * partial merge keeps the last real reading instead of overwriting it hourly with "paid fetch budget exhausted".
 */
function recordFeedFailure(feedHealth, outletId, err) {
  if (err && err.code === 'PAID_BUDGET') { delete feedHealth[outletId]; return; }
  if (feedHealth[outletId]) feedHealth[outletId].error = String((err && err.message) || err).slice(0, 200);
}

// Keep only the items an outlet's config accepts (shared by the in-window list
// and the cutoff-free health read, so both apply the same filters).
function urlPath(u) { try { return new URL(u).pathname; } catch { return String(u || ''); } }

function applyRssFilters(items, config) {
  let out = items;
  if (config.urlFilter) out = out.filter(i => config.urlFilter.test(i.url));
  if (config.titleFilter) out = out.filter(i => config.titleFilter.test(i.headline));
  // titleOrUrlFilter (BRO-8125): keep an item whose headline OR URL slug matches.
  if (config.titleOrUrlFilter) out = out.filter(i => config.titleOrUrlFilter.test(i.headline) || config.titleOrUrlFilter.test(urlPath(i.url)));
  return out;
}

// BRO-8125: items the review-word filter dropped, for an outlet that prints some reviews without the word. Candidates
// only: decideFiling still needs a critic's byline, the show named by the headline or a feed tag (never the URL), a date
// 0-10 days after opening, and an article page that names the show and reads as a review. Page unreadable: not filed.
function unlabeledFeedItems(items, config) {
  if (!config.unlabeledByCritic || !config.titleOrUrlFilter) return [];
  const labeled = new Set(applyRssFilters(items, config).map(i => i.url));
  return applyRssFilters(items, { ...config, titleOrUrlFilter: null }).filter(i => !labeled.has(i.url)).map(i => ({ ...i, unlabeled: true }));
}

// An extraUrls entry (BRO-7435): a bare url reads with the outlet's own filters; an object overrides urlFilter/reviewsOnly.
function extraFeedConfig(config, entry) {
  if (typeof entry === 'string') return { url: entry, cfg: config };
  const cfg = { ...config };
  if ('urlFilter' in entry) cfg.urlFilter = entry.urlFilter;
  if ('reviewsOnly' in entry) cfg.reviewsOnly = entry.reviewsOnly;
  return { url: entry.url, cfg, noPaid: !!entry.noPaid, starsOnly: !!entry.starsOnly, showTypes: entry.showTypes };
}

/** Every feed url an rss config reads: its url, then each extraUrls entry's url. */
function configFeedUrls(config) {
  return [config.url, ...(config.extraUrls || []).map(e => (typeof e === 'string' ? e : e.url))].filter(Boolean);
}

// BRO-8695: `lookbackDays` on an rss config keeps items dated before the run's own cutoff, for a feed whose critic
// backdates posts. Those items are tagged pastLookback: decideFiling files them only to a show already running on that
// date. Per outlet on purpose: a 45-day read of all 98 feeds mostly added wrong matches (one Coventry A Christmas Carol
// filed to four US productions).
function outletCutoff(config, cutoff, now = Date.now()) {
  const own = config && config.lookbackDays ? new Date(now - config.lookbackDays * 24 * 60 * 60 * 1000) : cutoff;
  return own < cutoff ? own : cutoff;
}
function rssItemsInWindow(xml, config, cutoff, now = Date.now()) {
  const own = outletCutoff(config, cutoff, now);
  if (own >= cutoff) return parseRssFeed(xml, cutoff);
  const fresh = new Set(parseRssFeed(xml, cutoff).map(i => i.url));
  return parseRssFeed(xml, own).map(i => (fresh.has(i.url) ? i : { ...i, pastLookback: true }));
}

// `health` (optional, BRO-6352): filled with the feed's newest item date
// ignoring the lookback cutoff, so a frozen feed is visible, not "no reviews".
async function fetchViaRss(outletId, config, cutoff, { proxyRetry = true, health } = {}) {
  const url = config.url;
  if (health) health.url = url;
  console.log(`  [rss] Fetching ${url}`);
  // A dead primary feed must not hide the extra feeds (BRO-7435 ship-check): throw only when every feed fails.
  let xml = '';
  let primaryErr = null;
  try {
    xml = await fetchXmlWithProxyRetry(url, 'rss', looksLikeFeed, { proxyRetry, health, reserveKey: outletId });
  } catch (err) {
    if (!(config.extraUrls || []).length) throw err;
    primaryErr = err;
    console.warn(`  ⚠ primary feed ${url} failed: ${err.message}`);
    if (health) (health.feedErrors = health.feedErrors || []).push({ url, error: String(err.message).slice(0, 200) });
  }
  const primary = xml ? rssItemsInWindow(xml, config, cutoff) : [];
  let items = [...applyRssFilters(primary, config), ...unlabeledFeedItems(primary, config)];
  let healthXml = xml;
  let extraOk = false;
  // extraUrls (BRO-7435): more feeds of the same outlet (Theater Scene runs .net and .com). A dead extra feed never
  // fails the primary read.
  // An entry is a url (same filters as the primary) or { url, urlFilter, reviewsOnly } for a host laid out differently.
  const extraMatching = [];
  for (const entry of config.extraUrls || []) {
    const { url: extra, cfg, noPaid, starsOnly, showTypes } = extraFeedConfig(config, entry);
    try {
      console.log(`  [rss] Fetching ${extra}`);
      // noPaid (BRO-8828): deep pages are best-effort, a dead one must not spend the paid-fetch budget.
      const exml = await fetchXmlWithProxyRetry(extra, 'rss', looksLikeFeed, { proxyRetry: proxyRetry && !noPaid });
      const have = new Set(items.map(i => i.url));
      const tag = (i) => (starsOnly ? { ...i, starsOnly: true } : showTypes ? { ...i, showTypes } : cfg.reviewsOnly === config.reviewsOnly ? i : { ...i, notReviewsOnly: !cfg.reviewsOnly });
      items = items.concat(applyRssFilters(rssItemsInWindow(exml, cfg, cutoff), cfg).filter(i => !have.has(i.url)).map(tag));
      // A feed mostly about something else says nothing about the outlet's theatre feed being fresh. Its failure is still recorded below.
      if (starsOnly || showTypes) continue;
      if (health) extraMatching.push(...applyRssFilters(parseRssFeed(exml, new Date(0)), cfg));
      healthXml += '\n' + exml;
      // A deep page never rescues a dead primary: the newest posts live only on the primary (BRO-8828).
      // BRO-9419: rescuesPrimary marks a full second front (not a deep page) that keeps its items when the primary dies.
      if (!noPaid || entry.rescuesPrimary) extraOk = true;
    } catch (err) {
      console.warn(`  ⚠ extra feed ${extra} failed: ${err.message}`);
      // One healthy feed must not hide another's outage: the failed feed is named in the health record.
      if (health) (health.feedErrors = health.feedErrors || []).push({ url: extra, error: String(err.message).slice(0, 200) });
    }
  }
  if (primaryErr && !extraOk) throw primaryErr;
  if (health) {
    const all = parseRssFeed(healthXml, new Date(0));
    const matching = (xml ? applyRssFilters(parseRssFeed(xml, new Date(0)), config) : []).concat(extraMatching);
    health.newestAny = newestItemDate(all);
    health.oldestAny = oldestItemDate(all);
    // Unfiltered items: a urlFilter that names the old address would hide the move. A Google News link names Google, not the outlet.
    health.movedHost = config.googleNews ? null : movedFeedHost(all, (u) => require('./lib/url-discovery').validateUrlDomain(u, outletId).valid);
    health.newestFiltered = newestItemDate(matching);
    health.filteredCount = matching.length;
    health.anyCount = all.length;
  }
  console.log(`  [rss] ${items.length} items in window`);
  return items;
}

const SAME_ARTICLE_DAYS = 3;
/**
 * Is this feed item already on file for the show? A usable file (not flagged as another production or a duplicate) from the
 * outlet, with an article URL, dated within SAME_ARTICLE_DAYS of the item. A later review of a new cast is a new item.
 */
function hasFiledArticle(showId, outletId, urlFilter, publishDate, reviewTextsDir = REVIEW_TEXTS_DIR) {
  const showDir = path.join(reviewTextsDir, showId);
  let names;
  try { names = fs.readdirSync(showDir); } catch { return false; }
  return names.some((name) => {
    if (!name.startsWith(`${outletId}--`) || !name.endsWith('.json')) return false;
    try {
      const d = JSON.parse(fs.readFileSync(path.join(showDir, name), 'utf-8'));
      return urlFilter.test(String(d.url || '')) && !isFlaggedMergeTarget(d) && Math.abs(toDateMs(d.publishDate) - toDateMs(publishDate)) <= SAME_ARTICLE_DAYS * 86400000;
    } catch { return false; }
  });
}

/** BRO-8126: a feed read through Google News: BWW's own headline, and BWW's URL for the items that name a pool show. */
async function resolveGoogleNewsArticles(articles, sc, shows, { health = null, decodeImpl, reviewed = () => false } = {}) {
  const { headlineStrip, urlFilter } = sc.googleNews;
  const clean = articles.map((a) => ({ ...a, headline: String(a.headline || '').replace(headlineStrip, '').trim(), description: null }));
  // A show whose review is already filed needs no link: every hourly run would decode the same ten again.
  const named = shows.map((s) => [s, titleForms(s)]);
  const r = await resolveNewsItems(clean, { wanted: (a) => { const h = ` ${hyphenSpaced(a.headline)} `; return named.some(([s, forms]) => forms.some((f) => h.includes(` ${f} `)) && !reviewed(s, a)); }, accept: (u) => urlFilter.test(u), ...(decodeImpl ? { decodeImpl } : {}) });
  console.log(`  [google-news] ${r.wanted} of ${articles.length} items name a window show with no review on file; ${r.decoded} links decoded, ${r.items.length} kept`);
  // Every link failing means Google changed the decode: the feed would look healthy and file nothing.
  if (health && (r.stopped || (r.wanted > 0 && r.decoded === 0))) health.error = `${r.decoded} of ${r.wanted} Google News links decoded`;
  return r.items;
}

function looksLikeWpPostList(body) {
  try { return Array.isArray(JSON.parse(String(body || '').trim())); } catch { return false; }
}

async function fetchViaWpApi(outletId, config, cutoff) {
  const after = cutoff.toISOString();
  const url = `${config.apiBase}?${config.params}&after=${encodeURIComponent(after)}`;
  console.log(`  [wp-api] Fetching ${url}`);
  // A bot challenge in place of the JSON (t2conline.com's SiteGround "sg-captcha"
  // answers Node's TLS client with HTTP 202 while curl gets 200) retries through
  // fetchPage, like the RSS and sitemap strategies.
  const json = await fetchXmlWithProxyRetry(url, 'wp-api', looksLikeWpPostList, { reserveKey: outletId });
  const posts = JSON.parse(json);
  if (!Array.isArray(posts)) return [];
  let items = parseWpApiPosts(posts, cutoff);
  if (config.urlFilter) items = items.filter(i => config.urlFilter.test(i.url));
  console.log(`  [wp-api] ${items.length} items in window`);
  return items;
}

async function fetchViaSitemap(outletId, config, cutoff, { proxyRetry = true, health } = {}) {
  const thisYear = new Date().getUTCFullYear();
  // Try current year first; if no matching entries, check prior year (reviews near year boundary).
  // BRO-10468: when the window itself reaches into last year, read both. On Jan 1 Vulture's new file already held two
  // matching articles, so the run stopped there and December's last reviews were never read.
  const tried = new Set();
  const found = [];
  for (const year of [thisYear, thisYear - 1]) {
    const url = config.urlTemplate(year);
    if (tried.has(url)) continue; // year-independent sitemap (observer): fetch once
    tried.add(url);
    console.log(`  [sitemap] Fetching ${url}`);
    if (health && !health.url) health.url = url;
    try {
      const xml = await fetchXmlWithProxyRetry(url, 'sitemap', looksLikeSitemap, { proxyRetry, timeoutMs: 30000, health });
      let items = parseSitemapXml(xml, cutoff, config.urlFilter);
      const bulk = bulkTouchedLastmod(items);
      if (config.ignoreLastmod || bulk.bulk) {
        if (bulk.bulk) console.log(`  [sitemap] lastmod is bulk-touched (${bulk.count} items on ${bulk.day}): dating those items from their pages (BRO-7470)`);
        items = config.ignoreLastmod ? undateItems(items) : undateItems(items, bulk.days);
      }
      if (health) recordSitemapHealth(health, xml, config.urlFilter);
      console.log(`  [sitemap] ${items.length} items in window (${year})`);
      found.push(...items);
      if (sitemapYearsDone(found, cutoff, thisYear)) return found;
    } catch (err) {
      console.log(`  [sitemap] ${year} failed: ${err.message}`);
    }
  }
  if (health && health.filteredCount === undefined) health.error = 'every sitemap fetch failed';
  const seen = new Set();
  return found.filter((i) => !seen.has(i.url) && seen.add(i.url));
}

// Merge one sitemap file's cutoff-free newest dates into `health` (the poller
// may read the current and the prior year's sitemap; the newest across both counts).
function recordSitemapHealth(health, xml, urlFilter) {
  const all = parseSitemapXml(xml, new Date(0), null);
  const matching = urlFilter ? parseSitemapXml(xml, new Date(0), urlFilter) : all;
  const maxDate = (a, b) => (!a ? b : !b ? a : (a > b ? a : b));
  const minDate = (a, b) => (!a ? b : !b ? a : (a < b ? a : b));
  health.newestAny = maxDate(health.newestAny || null, newestItemDate(all));
  health.oldestAny = minDate(health.oldestAny || null, oldestItemDate(all));
  health.newestFiltered = maxDate(health.newestFiltered || null, newestItemDate(matching));
  health.filteredCount = (health.filteredCount || 0) + matching.length;
  health.anyCount = (health.anyCount || 0) + all.length;
}

async function fetchViaListingHtml(outletId, listingUrl, urlFilter, usePlainFetch, { plainFetch = fetchFreshPlain, paidFetch = paidFetchPage, paidFallback = false, altHeadline = false, keepHost = false } = {}) {
  console.log(`  [listing-html] Fetching ${listingUrl}`);
  let html;
  if (usePlainFetch && paidFallback) {
    // BRO-8348: plain first (free, so the --max-paid 0 hourly tick can read it), but keep the paid path the
    // 3h/daily ticks had before: a throw or a short body retries via paidFetch, which the budget refuses at
    // --max-paid 0 (then the plain failure propagates as before).
    let plainErr = null;
    try { html = await plainFetch(listingUrl, 20000); } catch (e) { plainErr = e; }
    if (!html || html.length < 500) {
      if (paidBudget.max !== 0) console.log(`  [listing-html] plain read ${plainErr ? 'failed (' + plainErr.message + ')' : 'too short'}; trying paid fetch`);
      try {
        const result = await paidFetch(listingUrl, { timeout: 25000 });
        html = result && typeof result === 'object' ? result.content : result;
      } catch (e) {
        if (e.code !== 'PAID_BUDGET') throw e;
        console.log(`  [listing-html] paid fallback refused (budget)`);
        if (plainErr) throw plainErr;
      }
    }
  } else if (usePlainFetch) {
    // SSR pages accessible without JS rendering — skip BD/SB/Playwright overhead.
    // Let errors propagate — the try/catch in fetchOutlet handles them and
    // falls back to SERP. Swallowing here would prevent that fallback.
    html = await plainFetch(listingUrl, 20000);
  } else {
    const result = await paidFetchPage(listingUrl, { timeout: 25000 });
    // fetchPage returns {content, format, source} or null on all-tiers failure
    html = result && typeof result === 'object' ? result.content : result;
  }
  if (!html || html.length < 500) {
    console.log(`  [listing-html] Empty or too-short response`);
    return [];
  }
  const { hostname } = new URL(listingUrl);
  const domain = keepHost ? hostname : hostname.replace(/^www\./, '');
  let items = extractListingUrls(html, domain, { altHeadline });
  if (urlFilter) items = items.filter(i => urlFilter.test(i.url));
  console.log(`  [listing-html] ${items.length} links extracted`);
  return items;
}

/** Does an item pass a urlFilter, or an orHeadline rule (its url AND its headline match)? No urlFilter keeps everything. */
function keepsItem({ url, headline }, urlFilter, orHeadline) {
  return !urlFilter || urlFilter.test(url) || (!!orHeadline && orHeadline.url.test(url) && orHeadline.headline.test(headline || ''));
}

// A listing-html config: its main url, then any extraUrls (deduped). The main
// url's errors propagate (SERP fallback); an extra list failing only warns.
// An extraUrls entry is a url (read with the config's urlFilter) or { url, urlFilter } for a page that mixes reviews
// with other links (BRO-8348 Time Out London hub); its orHeadline also keeps a tile by headline (keepsItem). `listingFetch` is injectable for tests.
async function fetchViaListingConfig(outletId, sc, { listingFetch = fetchViaListingHtml } = {}) {
  // sc.orHeadline (BRO-9429) applies to the main list and to every extra list given as a bare url.
  const articles = (await listingFetch(outletId, sc.url, sc.orHeadline ? null : sc.urlFilter, sc.usePlainFetch, { altHeadline: !!sc.altHeadline, keepHost: !!sc.keepHost, paidFallback: !!sc.paidFallback }))
    .filter(a => !sc.orHeadline || keepsItem(a, sc.urlFilter, sc.orHeadline));
  const seen = new Set(articles.map(a => a.url));
  for (const entry of sc.extraUrls || []) {
    const extra = typeof entry === 'string' ? entry : entry.url;
    const filter = typeof entry === 'string' || !('urlFilter' in entry) ? sc.urlFilter : entry.urlFilter;
    const orHeadline = typeof entry === 'object' ? entry.orHeadline : sc.orHeadline;
    try {
      for (const a of await listingFetch(outletId, extra, orHeadline ? null : filter, sc.usePlainFetch, { altHeadline: !!sc.altHeadline, keepHost: !!sc.keepHost, paidFallback: !!sc.paidFallback })) {
        if (orHeadline && !keepsItem(a, filter, orHeadline)) continue;
        if (!seen.has(a.url)) { seen.add(a.url); articles.push(a); }
      }
    } catch (err) { console.warn(`  ⚠ extra listing ${extra} failed: ${err.message}`); }
  }
  // BRO-8952: sitemaps read alongside a curated listing page; a failure only warns.
  for (const sm of sc.extraSitemaps || []) {
    try {
      console.log(`  [listing-html] extra sitemap ${sm}`);
      const xml = await fetchXmlWithProxyRetry(sm, 'sitemap', looksLikeSitemap, { timeoutMs: 30000, proxyRetry: false });
      for (const a of parseSitemapXml(xml, new Date(0), sc.sitemapUrlFilter || sc.urlFilter)) {
        if (!seen.has(a.url)) { seen.add(a.url); articles.push(a); }
      }
    } catch (err) { console.warn(`  ⚠ extra sitemap ${sm} failed: ${err.message}`); }
  }
  return articles;
}

// BRO-8189: a listing-html config with perShowSerp also runs the per-show SERP (never in
// opening-window mode, which is free-only) and merges by URL. A failing listing no longer
// loses the outlet: the SERP half still returns its results.
// perShowSerpRules (BRO-8348) are for search hits only: urlFilter/orHeadline pick the review pages (in place of
// sc.urlFilter), markets the shows searched, pageConfirm sends a hit the listing lacks through the page and date check.
// As that check can refuse a hit (an earlier run's review), one hit does not end the search. Two phrasings run instead
// (reviewFirst), the "review" one first: it alone found Bourne and One Day, and every show is sure of its first query.
async function fetchViaListingConfigWithSerp(outletId, sc, domain, cutoff, opts, win, shows, serp = serpQuery, now = Date.now(), primary = () => fetchViaListingConfig(outletId, sc)) {
  if (!sc.perShowSerp || win || !domain || freePreview(opts)) return primary();
  let listing = [];
  let listingErr = null;
  try { listing = await primary(); } catch (err) { listingErr = err; console.warn(`  ⚠ listing failed (${err.message}); per-show SERP still runs`); }
  const rules = sc.perShowSerpRules || {};
  const scoped = ow.poolForMarkets(opts.market ? shows.filter(s => s.category === opts.market || s.market === opts.market) : shows, rules.markets);
  const accept = rules.urlFilter ? (item) => keepsItem(item, rules.urlFilter, rules.orHeadline) : undefined;
  let perShow = [];
  try { perShow = await fetchViaSerpPerShow(outletId, domain, cutoff, opts, scoped, serp, now, undefined, { accept, reviewFirst: !!rules.pageConfirm }); } catch (err) { if (listingErr) throw listingErr; console.warn(`  ⚠ per-show SERP failed: ${err.message}`); }
  const key = (u) => { try { return normalizeUrl(u); } catch { return u; } };
  const byUrl = new Map(listing.map(a => [key(a.url), a]));
  const filter = accept ? null : sc.urlFilter; // accept already ran on every hit
  for (const a of perShow) {
    if (filter && !filter.test(a.url)) continue;
    const have = byUrl.get(key(a.url));
    // Same URL from both: the listing headline may not name the show ("a-blue-streak-of-staleness"); the SERP title does.
    // BRO-8034: a music-stream item the per-show query also found is judged like any SERP hit, as before that stream was read.
    if (have && have.starsOnly) { delete have.starsOnly; have.viaSerp = true; }
    if (have) { if (a.headline && !String(have.headline || '').includes(a.headline)) have.headline = `${have.headline || ''} ${a.headline}`.trim(); continue; }
    const item = { ...a, viaSerp: true, ...(rules.pageConfirm ? { publishDate: null, dateUntrusted: true } : {}) };
    byUrl.set(key(a.url), item); listing.push(item);
  }
  // Listing failed and SERP found nothing: surface it so the outlet counts as failed (and the non-window run falls back to its generic SERP).
  if (listingErr && listing.length === 0) throw listingErr;
  return listing;
}

// BRO-8034: one SERP query per show for opaque-URL outlets (financialtimes). Results are
// merged by URL; each item's SERP headline carries the show title, which is what
// findMatchingShows matches on (the ft.com/content/<uuid> slug has nothing to match).
function onOutletDomain(url, domain) {
  try { const h = new URL(url).hostname.replace(/^www\./, ''); const d = String(domain).replace(/^www\./, ''); return h === d || h.endsWith(`.${d}`); } catch { return false; }
}
async function fetchViaSerpPerShow(outletId, domain, cutoff, opts, shows, serp = serpQuery, now = Date.now(), queryMax = PER_SHOW_SERP_QUERY_MAX, { accept = () => true, reviewFirst = false } = {}) {
  if (freePreview(opts)) return [];
  const seen = new Map();
  const targets = perShowSerpTargets(shows, undefined, now, outletId);
  let budget = Math.max(queryMax, 0);
  for (let i = 0; i < targets.length; i++) {
    const show = targets[i];
    // BRO-8034: up to 3 phrasings per show (bare, + review, + venue); stop at the first whose on-outlet hit names
    // the show. Every show keeps its first query (shows left after this one each hold one back); fallbacks spend the rest.
    const phrasings = buildPerShowSerpQueries(domain, show);
    const queries = reviewFirst ? [...phrasings.filter(q => / review$/.test(q)), ...phrasings.filter(q => !/ review$/.test(q)).reverse()].slice(0, 2) : phrasings;
    for (let q = 0; q < queries.length; q++) {
      if (q > 0 && budget - (targets.length - i - 1) <= 0) break;
      if (budget <= 0) break;
      budget--;
      const query = queries[q];
      console.log(`  [serp-per-show] Query: ${query}`);
      let results = null;
      try {
        results = await serp(query, { dateRange: { dateMin: cutoff, dateMax: new Date() }, nbResults: 10, log: msg => console.log(`    ${msg}`) });
      } catch (err) { console.warn(`  ⚠ per-show SERP failed for ${show.id}: ${err.message}`); break; } // a failing vendor fails every phrasing
      let named = false;
      for (const r of results || []) {
        const url = r.url || r.link || '';
        // When the quoted title has no hit on the outlet, Google drops site: and answers with instagram/facebook
        // pages (Adriana Mater, 2026-11-30 run): those can never be this outlet's review, so they stop here.
        if (!url.startsWith('http') || !onOutletDomain(url, domain)) continue;
        // Only a hit whose headline names the queried show is kept. The bare-title phrasings also return the
        // outlet's unrelated pieces, and the matcher would file them on any show a word fits: the 2026-12-08 dry
        // run matched FT's "Transcript: Will Kevin Warsh ruin Christmas?" to KEVIN!!!!!.
        if (!perShowHeadlineNamesShow(r.title, show)) continue;
        // BRO-8348: a ticket or feature page is no answer, so the next phrasing still runs.
        if (!accept({ url, headline: r.title || '' })) continue;
        named = true;
        if (!seen.has(url)) seen.set(url, { url, headline: r.title || '', publishDate: null });
      }
      if (named && !reviewFirst) break;
    }
  }
  console.log(`  [serp-per-show] ${seen.size} results (${Math.max(queryMax, 0) - budget} queries)`);
  return [...seen.values()];
}

/**
 * The backup search (used when an outlet's own listing refuses us) answers with anything on the site. An outlet with a
 * serpUrlFilter keeps only its review addresses: the Standard's "what the critics said" round-up under /showbiz/ was
 * filed as its review of the Palladium Cinderella (BRO-8348).
 */
function serpHitAllowed(outletId, url) {
  const filter = OUTLET_STRATEGY_CONFIG[outletId] && OUTLET_STRATEGY_CONFIG[outletId].serpUrlFilter;
  return !filter || filter.test(url);
}

async function fetchViaSerp(outletId, domain, cutoff, opts) {
  if (freePreview(opts)) return [];
  // UK outlets (thestage, times-uk) use "theatre" spelling; US outlets use "theater"
  const query = buildSerpQuery(domain);
  const dateRange = { dateMin: cutoff, dateMax: new Date() };
  console.log(`  [serp] Query: "${query}" (last ${opts.lookbackDays}d)`);

  const results = await serpQuery(query, {
    dateRange,
    nbResults: 10,
    log: msg => console.log(`    ${msg}`),
  });

  if (!results || results.length === 0) {
    console.log(`  [serp] 0 results`);
    return [];
  }

  const items = results.map(r => ({
    url: r.url || r.link || '',
    headline: r.title || '',
    publishDate: null, // SERP doesn't return dates reliably
  })).filter(r => r.url && r.url.startsWith('http') && serpHitAllowed(outletId, r.url));

  console.log(`  [serp] ${items.length} results`);
  return items;
}


// ---------------------------------------------------------------------------
// Page confirmation (BRO-6921)
// ---------------------------------------------------------------------------

// Cap on article pages fetched per run. A candidate needs a title form in the
// headline or slug plus a run-window date, so a normal day yields a handful.
const PAGE_CONFIRM_MAX_FETCHES = (() => { const n = parseInt(process.env.PAGE_CONFIRM_MAX_FETCHES || '30', 10); return Number.isFinite(n) && n >= 0 ? n : 30; })(); // a typo'd value must not remove the cap (BRO-7083)

// looksRight: the plain-fetch page must pass it (it names a candidate's title),
// otherwise it is a bot wall, paywall stub or JS shell and the scraper chain runs.
async function fetchArticleHtml(url, looksRight = () => true) {
  try {
    const html = await fetchSimple(url, 20000);
    if (html && html.length >= 2000 && looksRight(html)) return html;
  } catch { /* fall through to the scraper chain */ }
  const result = await paidFetchPage(url, { timeout: 25000 });
  return result && typeof result === 'object' ? result.content : result;
}

// A page that was fetched and did NOT confirm a show is not fetched again for
// that show for a week (the poll's lookback), so a daily run does not re-spend
// paid fetches on the same "Creation Stories" vs "Stories" page. Committed by
// outlet-listing-poller.yml next to the feed-health snapshot.
const UNCONFIRMED_CACHE = path.join(__dirname, '..', 'data', 'audit', 'outlet-page-confirm-unconfirmed.json');
const UNCONFIRMED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const unconfirmedKey = (url, showId) => `${normalizeUrl(url)}|${showId}`;
// An unreadable page (fetch failed, or no candidate title in its text) is marked
// for one day, so a dead or walled URL does not spend paid fetches every run.
const FAILED_SHOW_ID = '*unreadable*';
// BRO-8945: a bylined review read against every new show. Kept UNCONFIRMED_TTL_MS (7 days), so a post that stays listed for
// ~3 weeks is fetched 3 times at most; an unreadable page keeps the 1-day retry above.
const BYLINED_READ_ID = '*bylined*';
const FAILED_TTL_MS = 24 * 60 * 60 * 1000;
function loadUnconfirmedCache(file = UNCONFIRMED_CACHE, nowMs = Date.now(), logic = confirmLogicFingerprint()) {
  let raw = {};
  // BRO-7372: a verdict reached by older confirmation rules is not a verdict under the current
  // ones (the venue fix left Exeunt's ripple review "unconfirmed" for a week). A cache stamped
  // with different rules, or with no stamp at all, is dropped whole.
  try { const j = JSON.parse(fs.readFileSync(file, 'utf-8')); if (j.logic === logic) raw = j.entries || {}; } catch { /* first run */ }
  const live = {};
  for (const [k, at] of Object.entries(raw)) {
    const ttl = k.endsWith(`|${FAILED_SHOW_ID}`) ? FAILED_TTL_MS : UNCONFIRMED_TTL_MS;
    if (nowMs - Date.parse(at) < ttl) live[k] = at;
  }
  return live;
}
// BRO-8125: a label-less item's failed page is held for its own shows only (same one-day life), so it cannot hold back
// another show, or a labeled copy of the article matched to one.
const heldKey = (url, showId) => `${unconfirmedKey(url, showId)}|${FAILED_SHOW_ID}`;
/** BRO-10446: the page reviews another staging. Its own key, so a page that could not be read never drops a title match. */
const elsewhereKey = (url, showId) => `${unconfirmedKey(url, showId)}|*elsewhere*`;
function isUnconfirmedCached(cache, url, showId) { return [unconfirmedKey(url, showId), heldKey(url, showId), unconfirmedKey(url, FAILED_SHOW_ID)].some((k) => !!cache[k]); }
/** The hold decideFiling keeps on a bylined item it has read (BRO-8945): one entry per article, whatever shows were tried. */
function bylinedHold(cache, url, { write = true } = {}) {
  return {
    isHeld: () => isUnconfirmedCached(cache, url, BYLINED_READ_ID),
    holdItem: () => { if (write) cache[unconfirmedKey(url, BYLINED_READ_ID)] = new Date().toISOString(); },
  };
}
/** Is this show not to be tried for this item: already filed, rejected by the writer, or recently not confirmed? */
function skipFilingCandidate({ showId, outletId, url, unconfirmedCache = null, reviewTextsDir = REVIEW_TEXTS_DIR, isRejected = isRejectedCached }) {
  return alreadyFiled(showId, outletId, url, reviewTextsDir) || isRejected(url, showId) || (!!unconfirmedCache && isUnconfirmedCached(unconfirmedCache, url, showId));
}
function saveUnconfirmedCache(cache, file = UNCONFIRMED_CACHE, logic = confirmLogicFingerprint()) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ note: 'BRO-6921: url|showId pages that did not confirm the show; skipped for 7 days, or until the confirmation rules change (logic, BRO-7372)', logic, entries: cache }, null, 2) + '\n');
  } catch (err) {
    console.warn(`  ⚠ could not save ${file}: ${err.message}`);
  }
}

/**
 * Fetch the article once and keep the candidate shows its text confirms
 * (pageConfirmsShow). Shows it does not confirm go into unconfirmedCache.
 * @param {{fetcher?: (url: string) => Promise<string>, activeShows?: Array,
 *   publishDate?: string|null, unconfirmedCache?: object}} [opts]
 */
async function confirmOnPage(url, candidates, stats, { headline = '', fetcher = fetchArticleHtml, activeShows = [], rivalShows = activeShows, publishDate = null, unconfirmedCache = null, maxFetches = PAGE_CONFIRM_MAX_FETCHES, titleOnly = null, readsAsReview = null, htmlReadsAsReview = null, titleKnown = false, byline = null } = {}) {
  if (stats.fetched >= maxFetches) { stats.overBudget += candidates.length; return []; }
  stats.fetched++;
  const markUnreadable = () => {
    stats.failed++;
    const keys = readsAsReview ? candidates.map(({ show }) => heldKey(url, show.id)) : [unconfirmedKey(url, FAILED_SHOW_ID)];
    if (unconfirmedCache) for (const k of keys) unconfirmedCache[k] = new Date().toISOString();
    return [];
  };
  // titleKnown (BRO-8034): the item's headline matched the show, and titleOnly proves the page is its review.
  const names = (t, show) => pageNamesTitle(t, show) || (titleKnown && !!titleOnly && titleOnly(show, { pageDate: publishDate, pageText: t }));
  const namesACandidate = (h) => { const t = pageText(h); return byline ? byline.test(t) : candidates.some(({ show }) => names(t, show)); };
  let html;
  try { html = await fetcher(url, namesACandidate); } catch (err) {
    // Out of paid budget is not a verdict on the page: leave it unmarked so the next run retries.
    if (err.code === 'PAID_BUDGET') { stats.fetched--; stats.overBudget += candidates.length; return []; }
    console.log(`  [page-confirm] fetch failed ${url}: ${err.message}`);
  }
  if (!html) return markUnreadable();
  const text = pageText(html);
  // No candidate's title anywhere on the page: not a verdict on the show, an
  // unreadable page. Never record it as "does not confirm" for a week.
  // BRO-8945: for a bylined review the byline is that proof instead. A review of something else (a cabaret, an untracked
  // show) names no candidate and was still read; a wall ("the page you wanted ...") can name one and was not.
  if (byline ? !byline.test(text) : !candidates.some(({ show }) => names(text, show))) return markUnreadable();
  // BRO-8125: a label-less item must also read as a review. A cut-off page looks the same as a feature, so it is held a day, not a week.
  if (readsAsReview && !readsAsReview(text)) {
    console.log(`  [page-confirm] held, page does not read as a review: ${url}`);
    return markUnreadable();
  }
  // BRO-9748: a show's bare page is a plain listing until the outlet puts a review on it. Not cached: the next run
  // must see a review posted minutes later, and the re-read is a free plain fetch of a handful of pages.
  if (htmlReadsAsReview && !htmlReadsAsReview(html)) {
    console.log(`  [page-confirm] held, page carries no review: ${url}`);
    stats.unconfirmed += candidates.length;
    return [];
  }
  // Undated (listing) items: the page's own date stands in, and must be in the run.
  const pageDate = publishDate ? null : extractPublishDate(html, url);
  const nowMs = toDateMs(publishDate || pageDate) || Date.now();
  const out = [];
  out.pageDate = pageDate;
  out.text = text;
  for (const { show, needsPageDate, pageDateOk, pastPressWeeks } of candidates) {
    // BRO-7574: past the press weeks a credit alone is not proof (a tour shares the writer and stars): the page names the house too.
    // pageDateOk: slugReviewNominee (BRO-8952).
    const dated = (!needsPageDate || (pageDate && (pageDateOk ? pageDateOk(pageDate) : publishedInRunWindow(show, pageDate)))) && (!pastPressWeeks || pageNamesHouse(text, show));
    // titleOnly gets the item's date (feed date, else the page's own) for titleOnlyAtOpening (BRO-8189).
    if (dated && (pageConfirmsShow(text, show, { nowMs, otherShows: rivalShows, headline }) || (titleOnly && names(text, show) && titleOnly(show, { pageDate: publishDate || pageDate, pageText: text })))) { out.push(show); stats.confirmed++; }
    else {
      stats.unconfirmed++;
      console.log(`  [page-confirm] not confirmed: "${(headline || url).slice(0, 80)}" → ${show.id}`); // BRO-7401: a refusal is cached a week, so say which
      // BRO-9748: a bare show page keeps its url when a new review replaces the old one: hold it a day, not a week.
      // BRO-8945: a byline item is held as a whole (holdItem), so its ~100 per-show refusals would never be read back.
      if (unconfirmedCache && !byline) unconfirmedCache[(htmlReadsAsReview ? heldKey : unconfirmedKey)(url, show.id)] = new Date().toISOString();
    }
  }
  return out;
}

// BRO-9420 / BRO-10446: pages read per run to tell a title match's production. Over the cap (or unreadable) the match stands,
// as before, so the cap grows with the lookback: a 45-day run used up the daily 20 and filed 5 more on the title alone.
const TITLE_PAGES_PER_WEEK = 60;
const titlePageCap = (lookbackDays) => TITLE_PAGES_PER_WEEK * Math.max(1, Math.ceil((lookbackDays || 7) / 7));
function sameTitlePageReader(stats, { fetcher = (u) => fetchSimple(u, 20000), max = titlePageCap(7) } = {}) {
  const read = new Map(); // one reader per item: two rules may ask for the same page
  return async (url) => {
    if (read.has(url)) return read.get(url);
    if (stats.fetched >= max) { stats.overBudget++; return null; }
    stats.fetched++;
    let text = null;
    try {
      const html = await fetcher(url);
      if (html && html.length >= 2000) text = pageText(html);
    } catch { /* counted below */ }
    if (!text) stats.failed++;
    read.set(url, text);
    return text;
  };
}

// ---------------------------------------------------------------------------
// NYT Critics Pick detection
// ---------------------------------------------------------------------------

function detectNytCriticsPick(html, url) {
  if (!html) return false;
  // NYT marks critics picks with a "critic's pick" label/class in listing HTML
  return /critics['’\s-]*pick/i.test(html.slice(Math.max(0, html.indexOf(url) - 500), html.indexOf(url) + 500));
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

function censusPageFetcher(opts) {
  return censusListing.makeCensusFetcher({
    plain: (u) => fetchSimple(u, 20000),
    paid: async (u) => { const r = await paidFetchPage(u, { timeout: 25000 }); return r && typeof r === 'object' ? r.content : r; },
    maxPaid: freePreview(opts) ? 0 : Math.max(0, parseInt(process.env.CENSUS_PAID_MAX || '30', 10) || 0),
  });
}

async function main() {
  const opts = parseArgs();
  paidBudget = runPaidBudget(opts);
  const cutoff = new Date(Date.now() - opts.lookbackDays * 24 * 60 * 60 * 1000);

  console.log(`\n=== Outlet Listing Poller${opts.openingWindow ? ' (opening window)' : ''} ===`);
  const win = opts.openingWindow;
  if (win && /^(1|true)$/i.test(process.env.OPENING_WINDOW_DISABLED || '')) {
    console.log('OPENING_WINDOW_DISABLED is set: kill switch, nothing fetched.');
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'new_stubs=0\n');
    return;
  }
  console.log(`Lookback: ${opts.lookbackDays} days (since ${cutoff.toISOString().slice(0, 10)})`);
  if (opts.dryRun) console.log(freePreview(opts)
    ? 'DRY RUN — incomplete coverage: skipping paid searches and paid page fetches. No reviews saved.'
    : 'DRY RUN — paid providers enabled. Calls can consume credits. No reviews saved.');

  // --- Load data ---
  const { shows: allShows } = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf-8'));
  const { reviews: allReviews } = JSON.parse(fs.readFileSync(REVIEWS_PATH, 'utf-8'));
  const { outlets: outletRegistry } = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf-8'));
  const outletMarkets = censusListing.outletMarketCounts(allReviews, allShows); // BRO-7083 census wrong-city guard
  const outletHomeMarkets = outletHomeMarketCounts(allReviews, allShows); // BRO-8742 same-title cross-market tie-break

  // Active shows only (open or previews), optionally filtered by market
  let activeShows = allShows.filter(s => s.status === 'open' || s.status === 'previews');
  // Every running show, whatever window or market narrows the match pool: they all share houses (BRO-7372).
  const liveShows = activeShows;
  let lateShows = [];
  if (win) {
    // Match only against shows 0-3 days past opening (West End and Off-West End 0-7); nothing in the window means no fetches at all.
    activeShows = ow.selectWindowShows(allShows);
    lateShows = ow.selectLateWindowShows(allShows); // BRO-7574: late publishers (LATE_PUBLISHER_WINDOW_DAYS) match a longer window
    if (activeShows.length === 0 && lateShows.length === 0) {
      console.log(`No shows in the opening window (0-3 days, West End and Off-West End 0-7, or 0-${ow.LATE_WINDOW_MAX_DAYS} for late publishers): nothing to fetch.`);
      console.log('OPENING_WINDOW_STATS fetches=0 paid=0');
      if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'new_stubs=0\n');
      return;
    }
    console.log(`Window shows: ${activeShows.map(s => `${s.id} (${s.openingDate})`).join(', ')}${lateShows.length ? ` | late-publisher window: ${lateShows.length} show(s)` : ''}`);
  }
  if (opts.market) { activeShows = activeShows.filter(s => s.category === opts.market || s.market === opts.market); lateShows = lateShows.filter(s => s.category === opts.market || s.market === opts.market); }
  console.log(`Active shows: ${activeShows.length}${opts.market ? ` (${opts.market})` : ''}`);

  // --- Census listing source (BRO-7076) ---
  // Report-only unless CENSUS_LISTING_WRITE=1: census items are matched and run through the writer
  // in dry-run mode, logged as "CENSUS would-add", and nothing is written or cached.
  const censusDisabled = win || censusListing.isDisabled();
  const censusWrite = /^(1|true)$/i.test(process.env.CENSUS_LISTING_WRITE || '');
  const censusOnly = new Set();
  const hasFeedEntry = (id) => !!(WP_API_CONFIG[id] || OUTLET_STRATEGY_CONFIG[id]);
  const censusStats = { outlets: 0, items: 0, wouldAdd: 0, added: 0, reasons: {}, incomplete: [] };
  // Paid retries stay capped per run (CENSUS_PROXY_MAX, default 6) so a blocked index cannot fan out into dozens of paid child fetches.
  let censusProxyLeft = Math.max(0, parseInt(process.env.CENSUS_PROXY_MAX || '6', 10) || 0);
  const censusDeps = { fetchText: (u, label, ok, o) => { const want = (o && o.proxyRetry) || label === 'sitemap'; const use = want && censusProxyLeft > 0; if (use) censusProxyLeft--; return fetchXmlWithProxyRetry(u, label, ok, { proxyRetry: use, timeoutMs: 30000 }); }, fetchViaSitemap }; // a sitemap that blocks the plain fetch (406) goes through the poller's own fetchPage retry
  if (censusListing.isDisabled()) console.log('CENSUS_LISTING_DISABLED is set: census listing sources are not read.');
  const latestByOutlet = latestReviewDateByOutlet(allReviews);
  // Census reads a whole window, so it also sees shows that closed inside it (a review of a
  // show that just closed is still a real miss). Announced shows have no dates to check.
  // BRO-7402: feed items get the same recently-closed shows (a show can close before its reviews post).
  // Window mode already matches by days past opening, whatever the status.
  const feedPool = win ? activeShows : ow.dailyFeedPool(activeShows, allShows, cutoff, { market: opts.market });
  // BRO-8743: still-"announced" shows, offered to feed items only through venueHeadlineMatches.
  const announcedShows = allShows.filter(s => s.status === 'announced' && (!opts.market || s.category === opts.market || s.market === opts.market));
  const censusShows = [...ow.dailyFeedPool(activeShows, allShows, cutoff, { market: opts.market }), ...announcedShows];
  // Census page checks have their own counters and a per-outlet cap, so they never use up the feed budget.
  const censusPageStats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 };
  const CENSUS_PAGE_MAX = (() => { const n = parseInt(process.env.CENSUS_PAGE_MAX_FETCHES || '80', 10); return Number.isFinite(n) && n >= 0 ? n : 80; })(); // a typo'd value must not remove the cap (BRO-7083)
  // BRO-7083 write-mode caps: at most CENSUS_MAX_ADDS census files per run (the rest stay
  // would-add), and at most CENSUS_PAID_MAX paid page fetches across all census outlets.
  const CENSUS_MAX_ADDS = Math.max(0, parseInt(process.env.CENSUS_MAX_ADDS || '40', 10) || 0);
  const censusFetch = censusPageFetcher(opts);

  // --- Derive qualifying outlets ---
  let qualifyingOutlets;
  if (win && !opts.outlets) {
    const sel = ow.windowRunOutlets({
      windowShows: activeShows, lateShows, allShows, allReviews,
      outletStrategyConfig: OUTLET_STRATEGY_CONFIG, wpApiConfig: WP_API_CONFIG, skipOutlets: WINDOW_SKIP_OUTLETS,
      minShowCount: opts.minShowCount,
    });
    qualifyingOutlets = sel.outlets;
    console.log(`Window outlets: ${qualifyingOutlets.length} feed/listing outlets (${sel.skippedSerp.length} SERP-only outlets skipped, daily run covers them)`);
  } else if (opts.outlets) {
    qualifyingOutlets = opts.outlets;
    console.log(`Targeting specific outlets: ${qualifyingOutlets.join(', ')}`);
  } else {
    const derived = deriveQualifyingOutlets(allReviews, allShows, SKIP_OUTLETS, {
      minShowCount: opts.minShowCount,
      lookbackDays: 120,
    });
    // Always-on outlets: any outlet we bothered to configure a dedicated strategy
    // for (RSS/sitemap/listing-html or WP API) is high-value and must be polled
    // EVERY run, regardless of the ≥minShowCount volume gate. The gate is for
    // SERP-fallback outlets discovered dynamically from reviews.json; a configured
    // outlet below the threshold (e.g. The Recs, a star-authoritative blog with a
    // low show count) would otherwise be skipped and depend solely on per-show
    // SERP timing — which silently drops late/low-rank reviews. That gap missed
    // The Recs' 5-star The Lost Boys review (opened late in a busy week, 2026-04).
    const configured = [...Object.keys(OUTLET_STRATEGY_CONFIG), ...Object.keys(WP_API_CONFIG)];
    qualifyingOutlets = mergeAlwaysOnOutlets(derived, configured, SKIP_OUTLETS);
    // BRO-7076: outlets with a free census source but no feed are read from that source
    // (census-only: no paid SERP sweep is added for them).
    if (!censusDisabled) {
      for (const id of censusListing.censusOnlyCandidates(hasFeedEntry)) {
        if (!SKIP_OUTLETS.has(id) && !qualifyingOutlets.includes(id) && outletRegistry[id]) { qualifyingOutlets.push(id); censusOnly.add(id); }
      }
    }
    const added = qualifyingOutlets.length - derived.length;
    console.log(`Qualifying outlets: ${qualifyingOutlets.length} (${derived.length} derived ≥${opts.minShowCount} shows/4mo + ${added} always-on configured)`);
  }

  // --- Per-outlet sweep ---
  let totalNewStubs = 0;
  let outletsFailed = 0;
  // Every source returned nothing. For SERP-only outlets that is NOT proof of
  // "no new reviews" (index lag, keyword mismatch) — listed in the summary so a
  // silent miss is visible; the fix is a feed entry (scripts/probe-outlet-feeds.js).
  const serpOnlyEmpty = [];
  let windowFetches = 0;
  const blockedCollisions = [];
  const sameUrlFlagged = [];
  // Per-outlet rss/sitemap feed health (BRO-6352), written to OUTLET_FEED_HEALTH_REL.
  const feedHealth = {};
  const pageConfirmStats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 };
  const latePageStats = { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 }; // BRO-8125: shows past the normal window
  const sameTitleStats = { fetched: 0, overBudget: 0, failed: 0 }; // BRO-9420
  const unconfirmedCache = loadUnconfirmedCache();
  const feedHealthFor = (outletId, sc) => (feedHealth[outletId] = { strategy: sc.strategy, url: null, newestAny: null, oldestAny: null, newestFiltered: null, directBlocked: false });

  if (win) {
    let prevHealth = null;
    try { prevHealth = JSON.parse(fs.readFileSync(FEED_HEALTH_PATH, 'utf-8')); } catch { prevHealth = null; }
    withFeedReserve(paidBudget, reservedFeedOutlets(qualifyingOutlets, prevHealth, { maxPaid: opts.maxPaid }));
    if (paidBudget.reserved.length) console.log(`Reserved paid feed slots (BRO-8742): ${paidBudget.reserved.join(', ')}`);
  }

  for (const outletId of qualifyingOutlets) {
    const censusPageBase = censusPageStats.fetched; // the census page-check cap is per outlet, so one big backlog cannot starve the rest
    const outletEntry = outletRegistry[outletId] || {};
    const domain = outletEntry.domain || outletEntry.url;
    const displayName = outletEntry.displayName || outletId;
    const accessModel = outletEntry.accessModel || 'free';
    const isPaid = accessModel === 'paywalled';

    console.log(`\n--- ${displayName} (${outletId}) ---`);
    if (win && !ow.windowStrategyFor(outletId, OUTLET_STRATEGY_CONFIG, WP_API_CONFIG)) { console.log('  Skipping: SERP-only outlet (not polled in opening-window mode)'); continue; }
    windowFetches++;

    let articles = [];
    let viaSerp = false; // SERP results are unfiltered, so never "reviews only"

    if (WP_API_CONFIG[outletId]) {
      // WordPress REST API — try directly, no SERP fallback (API errors are informative)
      try {
        articles = await fetchViaWpApi(outletId, WP_API_CONFIG[outletId], cutoff);
      } catch (err) {
        console.warn(`  ⚠ WP API failed for ${outletId}: ${err.message}`);
        outletsFailed++;
        if (!win && WP_API_CONFIG[outletId].keepCensus && !censusDisabled) articles = []; // BRO-7401: the census block below still covers it
        else if (win || !(WP_API_CONFIG[outletId].keepSerp && domain)) continue;
      }
      // keepSerp: a mixed review/news feed only admits review-shaped headlines
      // (titleLedReviews), so the SERP sweep this outlet had before keeps running
      // beside it and still finds the reviews titled any other way.
      if (!win && WP_API_CONFIG[outletId].keepSerp && domain) {
        try {
          const key = (u) => { try { return normalizeUrl(u); } catch { return u; } };
          const seen = new Set(articles.map(a => key(a.url)));
          for (const a of await fetchViaSerp(outletId, domain, cutoff, opts)) {
            // SERP found it too: file it on the SERP rules, as before keepSerp.
            const dup = articles.find(x => key(x.url) === key(a.url));
            if (dup) { if (!dup.viaSerp) dup.inFeed = true; dup.viaSerp = true; } // inFeed: the outlet's own feed listed it too
            else { seen.add(key(a.url)); articles.push({ ...a, viaSerp: true }); }
          }
        } catch (err) {
          console.warn(`  ⚠ SERP (keepSerp) failed for ${outletId}: ${err.message}`);
        }
      }

    } else {
      const sc = OUTLET_STRATEGY_CONFIG[outletId];

      if (sc) {
        // Try the outlet-specific strategy; fall back to SERP on any thrown error
        try {
          switch (sc.strategy) {
            // BRO-9519: an rss config with perShowSerp also runs the per-show SERP beside the feed (financialtimes).
            case 'rss':          articles = await fetchViaListingConfigWithSerp(outletId, sc, domain, cutoff, opts, win, liveShows, undefined, undefined, async () => {
              // A dead feed rescued by the per-show SERP is still a dead feed: record it for feed health.
              try { return await fetchViaRss(outletId, sc, cutoff, { health: feedHealthFor(outletId, sc) }); } catch (e) { recordFeedFailure(feedHealth, outletId, e); throw e; }
            }); break;
            case 'sitemap':      articles = await fetchViaSitemap(outletId, sc, cutoff, { health: feedHealthFor(outletId, sc) }); break;
            case 'listing-html': articles = await fetchViaListingConfigWithSerp(outletId, sc, domain, cutoff, opts, win, liveShows); break;
            default: console.warn(`  Unknown strategy "${sc.strategy}" for ${outletId}`);
          }
        } catch (err) {
          recordFeedFailure(feedHealth, outletId, err);
          const fallback = win ? 'no SERP in opening-window mode' : freePreview(opts) ? 'paid search skipped' : 'falling back to SERP';
          console.warn(`  ⚠ ${sc.strategy} failed (${err.message}); ${fallback}`);
          if (!win && !censusDisabled && (!domain || sc.laneRules) && censusListing.censusSourceFor(outletId)) {
            outletsFailed++; // BRO-7076: the census source can still cover this outlet (no SERP either way)
          } else if (win || !domain || sc.laneRules) { outletsFailed++; continue; } // lane-derived feeds never fall back to paid SERP (BRO-6965)
          else {
            try {
              viaSerp = true;
              articles = await fetchViaSerp(outletId, domain, cutoff, opts);
            } catch (serpErr) {
              console.warn(`  ⚠ SERP fallback also failed: ${serpErr.message}`);
              outletsFailed++;
              continue;
            }
          }
        }

      } else {
        // No outlet-specific strategy — SERP only (covers paywalled and uncharted outlets)
        if (censusOnly.has(outletId)) {
          // census-only outlet: read below from its census source, no paid SERP sweep
        } else if (!domain) { console.log(`  Skipping — no domain in registry`); continue; }
        else try {
          viaSerp = true;
          articles = PER_SHOW_SERP_OUTLETS.has(outletId)
            ? await fetchViaSerpPerShow(outletId, domain, cutoff, opts, (opts.market ? liveShows.filter(s => s.category === opts.market || s.market === opts.market) : liveShows))
            : await fetchViaSerp(outletId, domain, cutoff, opts);
        } catch (err) {
          console.warn(`  ⚠ SERP failed for ${outletId}: ${err.message}`);
          outletsFailed++;
          continue;
        }
      }
    }

    const newsCfg = OUTLET_STRATEGY_CONFIG[outletId];
    if (newsCfg && newsCfg.googleNews && !viaSerp && articles.length) {
      articles = await resolveGoogleNewsArticles(articles, newsCfg, ow.poolForMarkets([...activeShows, ...lateShows, ...announcedShows], newsCfg.markets), {
        health: feedHealth[outletId], reviewed: (show, a) => hasFiledArticle(show.id, outletId, newsCfg.googleNews.urlFilter, a.publishDate),
      });
    }

    // BRO-7076: read the outlet's free census source over the lookback when the feed is absent,
    // failed, stale or shorter than the lookback. Items join `articles` flagged viaCensus.
    if (!censusDisabled) {
      const why = censusListing.shouldUseCensus({
        outletId, hasFeed: hasFeedEntry(outletId) && !(WP_API_CONFIG[outletId] && WP_API_CONFIG[outletId].keepCensus), health: feedHealth[outletId] || null,
        latestReviewDate: latestByOutlet[outletId] || null, lookbackDays: opts.lookbackDays,
      });
      if (why.use) {
        try {
          const have = new Set(articles.map(a => { try { return normalizeUrl(a.url); } catch { return a.url; } }));
          const detail = await censusListing.enumerateCensusItemsDetailed(outletId, cutoff, censusDeps);
          if (!detail.complete) {
            censusStats.incomplete.push(outletId);
            console.warn(`  ⚠ [census] ${outletId}: listing read INCOMPLETE (${['failed', 'capped', 'partial', 'skipped'].flatMap(k => (detail[k] || []).map(x => `${k}: ${x}`)).slice(0, 4).join('; ')})`);
          }
          const got = detail.items
            .filter(a => { try { return !have.has(normalizeUrl(a.url)); } catch { return true; } });
          console.log(`  [census] ${why.reason}: ${got.length} extra item(s) from the census source in the lookback`);
          censusStats.outlets++; censusStats.items += got.length; censusStats.reasons[why.reason] = (censusStats.reasons[why.reason] || 0) + 1;
          articles = articles.concat(got);
        } catch (err) {
          console.warn(`  ⚠ census source failed for ${outletId}: ${err.message}`);
        }
      }
    }

    if (articles.length === 0) {
      const serpOnly = !WP_API_CONFIG[outletId] && !OUTLET_STRATEGY_CONFIG[outletId] && !censusOnly.has(outletId);
      if (freePreview(opts)) {
        console.log('  No free results — paid sources skipped, coverage incomplete');
        continue;
      }
      if (serpOnly) serpOnlyEmpty.push(outletId);
      console.log(serpOnly
        ? `  No articles found — SERP-only outlet, so this is unverified (add a feed entry: scripts/probe-outlet-feeds.js --outlets ${outletId})`
        : `  No articles found (normal if no new reviews this week)`);
      continue;
    }

    // Guard: warn if outlet normally active but returned suspiciously few results
    const MIN_EXPECTED_PER_WEEK = 2; // very conservative
    if (articles.length < MIN_EXPECTED_PER_WEEK) {
      console.warn(`  ⚠ Only ${articles.length} article(s) — scraper may have broken`);
    }

    // --- Match each article to shows ---
    let outletNewStubs = 0;
    const critics = articles.some(a => a.unlabeled) ? outletCritics(allReviews, outletId) : new Set();

    const outletCfg = WP_API_CONFIG[outletId] || OUTLET_STRATEGY_CONFIG[outletId] || {};
    // BRO-8695: an outlet read further back also needs the shows that closed since (page-checked like any closed show).
    const outletPool = outletCfg.lookbackDays && !win ? ow.dailyFeedPool(activeShows, allShows, outletCutoff(outletCfg, cutoff), { market: opts.market }) : feedPool;
    for (const article of articles) {
      const { url, headline, publishDate, description, author, viaSerp: itemViaSerp, viaCensus } = article;
      const fromFeed = !viaSerp && !itemViaSerp;
      // Census items run report-only unless CENSUS_LISTING_WRITE=1: dry writer, plain fetches, no cache writes.
      const { censusDry, itemDry } = censusListing.censusItemMode({ viaCensus, censusWrite, dryRun: opts.dryRun, added: censusStats.added, maxAdds: CENSUS_MAX_ADDS });
      // The filing decision is scripts/lib/outlet-item-filing.js; this loop owns the budgets, caches and writes.
      const { matchedShows, stubDate, roundup } = await decideFiling(article, {
        outletId, outletCfg, win, activeShows, lateShows, feedPool: outletPool, censusShows, liveShows, announcedShows, allShows, outletMarkets, outletHomeMarkets, critics, viaSerp,
        isFiled: (showId) => alreadyFiled(showId, outletId, url),
        ...bylinedHold(unconfirmedCache, url, { write: !censusDry }),
        // BRO-9420: same-titled shows are told apart by the page's house. Plain fetch only, so it never spends paid fetches.
        readPage: sameTitlePageReader(sameTitleStats, { max: titlePageCap(opts.lookbackDays) }),
        isElsewhere: (showId) => !!unconfirmedCache[elsewhereKey(url, showId)],
        holdElsewhere: (showId) => { unconfirmedCache[elsewhereKey(url, showId)] = new Date().toISOString(); },
        holdShow: (showId) => { unconfirmedCache[unconfirmedKey(url, showId)] = new Date().toISOString(); },
        skipCandidate: (showId) => skipFilingCandidate({ showId, outletId, url, unconfirmedCache: censusDry ? null : unconfirmedCache }),
        confirm: (u, candidates, { lateOnly, ...o }) => {
          const { stats, maxFetches } = pageBudgetFor({ viaCensus, lateOnly }, {
            main: { stats: pageConfirmStats, maxFetches: PAGE_CONFIRM_MAX_FETCHES },
            late: { stats: latePageStats, maxFetches: ow.LATE_PAGE_CHECKS_PER_RUN },
            census: { stats: censusPageStats, maxFetches: censusPageBase + CENSUS_PAGE_MAX },
          });
          return confirmOnPage(u, candidates, stats, {
            ...o,
            maxFetches,
            unconfirmedCache: censusDry ? null : unconfirmedCache,
            // A dry run never spends paid scraper fetches: plain fetch only.
            fetcher: itemDry ? (x => fetchSimple(x, 20000)) : viaCensus ? censusFetch.fetcher : fetchArticleHtml,
          });
        },
      });

      if (matchedShows.length === 0) continue;

      const isMultiShow = matchedShows.length > 1;
      const nytCriticsPick = outletId === 'nytimes' && detectNytCriticsPick('', url);

      if (isMultiShow) {
        console.log(`  Cross-show article: "${(headline || url).slice(0, 80)}" → ${matchedShows.map(s => s.id).join(', ')}`);
      }

      for (const show of matchedShows) {
        if (alreadyFiled(show.id, outletId, url)) continue;
        // Skip URLs the classifier durably rejected on a prior cycle. The
        // writer would just reject them again and we'd burn classifier work.
        if (isRejectedCached(url, show.id)) continue;

        // Re-check the add cap per show: one census item can match several shows (BRO-7083).
        const showMode = viaCensus
          ? censusListing.censusItemMode({ viaCensus, censusWrite, dryRun: opts.dryRun, added: censusStats.added, maxAdds: CENSUS_MAX_ADDS })
          : { censusDry, itemDry };
        // BRO-7471: a cross-show article names one critic too; SERP/census items carry no byline (null → Unknown).
        const feedCritic = fromFeed && !viaCensus ? feedItemCritic(outletId, { description, author }) : null;
        let result = createStub(show.id, outletId, displayName, url, headline, stubDate, isMultiShow, nytCriticsPick, showMode.itemDry, stubCriticName(show.id, outletId, feedCritic, url), { allowCrossShowUrl: !!roundup });
        // BRO-7821: the unknown slot is held by a flagged file with another url. An item naming this show's own
        // house is filed under the critic read from its page instead of waiting for the sweep. So is one naming its title and
        // market ("'Spring Awakening' Off-Broadway review"), when its page proves the production (BRO-9494).
        if (result && result.action === 'skipped' && result.reason === 'flagged-filename-collision' && !showMode.censusDry
            && !isSameUrlFlaggedTarget(show.id, outletId, url)) {
          const retry = await collisionBylineRetry({
            show, url, headline, description, outletId, publishDate: stubDate,
            // Plain fetch only: a refused item recurs every run, so this must never spend paid fetches.
            fetchHtml: (u) => fetchSimple(u, 20000),
            slotCritic: (name) => stubCriticName(show.id, outletId, name, url),
            rivalShows: liveShows,
            write: (critic, pageDate) => createStub(show.id, outletId, displayName, url, headline, stubDate || pageDate, isMultiShow, nytCriticsPick, showMode.itemDry, critic, { allowCrossShowUrl: !!roundup }),
          });
          console.log(`  Collision retry (BRO-7821) ${show.id}/${outletId}: ${retry.retried ? `page byline "${retry.criticName}" → ${retry.result && retry.result.action}` : `not retried (${retry.reason})`}`);
          if (retry.retried && retry.result) result = retry.result;
        }
        if (viaCensus && result && result.action === 'new') {
          console.log(`  CENSUS ${!showMode.itemDry ? 'added' : 'would-add'}: ${show.id} / ${outletId}: ${url}`);
          if (!showMode.itemDry) censusStats.added++; else censusStats.wouldAdd++;
          if (showMode.censusDry) continue; // report-only or over the cap: not a new stub, no cache entries
        }
        // Only count NEW writes — the shared writer may also reject (cross-market
        // classifier), reroute, or merge into an existing file. None of those
        // are "new stubs" for the workflow output.
        if (result && result.action === 'skipped' && result.reason === 'flagged-filename-collision' && !showMode.censusDry) {
          if (isSameUrlFlaggedTarget(show.id, outletId, url)) sameUrlFlagged.push({ showId: show.id, outletId, url });
          else blockedCollisions.push({ showId: show.id, outletId, url });
        }
        if (result && result.action === 'new') {
          if (!opts.dryRun) outletNewStubs++;
          totalNewStubs++;
        } else if (result && result.action === 'skipped' && !showMode.itemDry
            && shouldCacheSkipReason(result.reason)) {
          // Record durable rejections (cross-market classifier, junk outlet,
          // domain mismatch) so the next poll cycle doesn't re-process them.
          recordRejection({ url, showId: show.id, outletId, reason: result.reason });
        }
      }
    }

    if (outletNewStubs > 0) console.log(`  → ${outletNewStubs} new stubs created`);
  }

  // --- Summary ---
  console.log(`\n=== Done ===`);
  console.log(`New stubs: ${totalNewStubs}`);
  if (win) console.log(`OPENING_WINDOW_STATS fetches=${windowFetches} paid=${paidBudget.used} paidRefused=${paidBudget.refused} cap=${paidBudget.max} paidTotal=${paidBudget.used + (paidBudget.reserveUsed || 0)} reservedUsed=${paidBudget.reserveUsed || 0}/${(paidBudget.reserved || []).length}`);
  if (pageConfirmStats.overBudget > 0) console.warn(`⚠ Page-confirm budget (${PAGE_CONFIRM_MAX_FETCHES} pages${paidBudget && paidBudget.refused ? ', paid cap ' + paidBudget.max : ''}) ran out: ${pageConfirmStats.overBudget} candidate(s) not checked this run`);
  console.log(`Census listing (BRO-7076): ${censusStats.outlets} outlet(s) read, ${censusStats.items} extra item(s), ${censusStats.wouldAdd} would-add, ${censusStats.added} added; page-confirm ${censusPageStats.fetched} fetched/${censusPageStats.confirmed} confirmed/${censusPageStats.overBudget} over cap; paid ${censusFetch.stats.paid}/${censusFetch.stats.paidRefused} refused; add cap ${CENSUS_MAX_ADDS}; mode=${censusDisabled ? 'disabled' : censusWrite ? 'write' : 'report-only'}; reasons=${JSON.stringify(censusStats.reasons)}; incomplete=${censusStats.incomplete.length}${censusStats.incomplete.length ? ' [' + censusStats.incomplete.join(',') + ']' : ''}`);
  if (win) console.log(`Page-confirm, shows past the normal window (BRO-8125): ${latePageStats.fetched}/${ow.LATE_PAGE_CHECKS_PER_RUN} pages, ${latePageStats.confirmed} confirmed, ${latePageStats.unconfirmed} not confirmed, ${latePageStats.overBudget} left for the next run, ${latePageStats.failed} unreadable`);
  console.log(`Page-confirm (BRO-6921): ${pageConfirmStats.fetched} pages fetched, ${pageConfirmStats.confirmed} confirmed, ${pageConfirmStats.unconfirmed} not confirmed, ${pageConfirmStats.overBudget} over budget, ${pageConfirmStats.failed} fetch failures`);
  console.log(`Title-match page reads (BRO-9420): ${sameTitleStats.fetched}/${titlePageCap(opts.lookbackDays)}, ${sameTitleStats.failed} unreadable, ${sameTitleStats.overBudget} over the cap`);
  if (outletsFailed > 0) console.warn(`Outlets with errors: ${outletsFailed}`);
  if (serpOnlyEmpty.length > 0) {
    console.warn(`SERP-only outlets with 0 results (unverified, not proof of no reviews): ${serpOnlyEmpty.length} — ${serpOnlyEmpty.join(', ')}`);
  }
  if (sameUrlFlagged.length > 0) {
    // Not suppressed: a same-url refusal can be a FALSE flag (Table 17 / First
    // Night, BRO-4185). Listed so the count is visible run over run.
    console.log(`Re-matched URLs whose file is already flagged (same url, refused by writer): ${sameUrlFlagged.length}`);
    for (const b of sameUrlFlagged) console.log(`  · ${b.showId} / ${b.outletId}: ${b.url}`);
  }
  if (blockedCollisions.length > 0) {
    console.warn(`\n⛔ ${blockedCollisions.length} new URL(s) blocked by a flagged file with a DIFFERENT url (most are other productions; the aggregator gap audit files the real ones, BRO-7821):`);
    for (const b of blockedCollisions) {
      console.warn(`  • ${describeSkip(b.showId, b.url, { reason: 'flagged-filename-collision' })}`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ⛔ blocked: \`${b.showId}\` / ${b.outletId}: ${b.url}\n`);
      }
    }
  }

  reportFeedHealth(feedHealth, allReviews, opts);

  // Persist rejected-URL cache (cross-market classifier rejects, etc.) so the
  // next poll cycle skips them upfront. Skip in dry-run since recordRejection
  // is already gated above.
  if (!opts.dryRun) flushRejectedCache();
  if (!opts.dryRun) saveUnconfirmedCache(unconfirmedCache);

  // Signal to GitHub Actions workflow
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `new_stubs=${totalNewStubs}\n`);
  }

  if (totalNewStubs > 0 && !opts.dryRun) {
    console.log('\nTip: run node scripts/rebuild-all-reviews.js to incorporate new stubs');
  }
}

/**
 * Decide staleness per feed and write data/audit/outlet-feed-health.json
 * (BRO-6352). A --outlets run merges into the existing file instead of
 * replacing it, so a targeted re-poll does not drop the other ~70 feeds.
 */
function buildFeedHealthReport(feedHealth, allReviews, { now = Date.now(), previous = null, partial = false, holdStreak = false } = {}) {
  const latestByOutlet = latestReviewDateByOutlet(allReviews);
  const checkedAt = new Date(now).toISOString();
  const outlets = partial && previous && previous.outlets ? { ...previous.outlets } : {};
  for (const [outletId, h] of Object.entries(feedHealth)) {
    const latestReviewDate = latestByOutlet[outletId] || null;
    const stale = !h.error && isFeedStale({ newestFiltered: h.newestFiltered, filteredCount: h.filteredCount, anyCount: h.anyCount, newestAny: h.newestAny, oldestAny: h.oldestAny, latestReviewDate, now });
    const prev = previous && previous.outlets && previous.outlets[outletId];
    // holdStreak (3-hourly window runs): FEED_FAIL_STREAK counts daily runs, so a window run must not bump it.
    const prevStreak = (prev && prev.failStreak) || 0;
    // An outlet read only in window runs (BRO-8126) has no daily run to count, so its window runs do.
    const windowOnly = SKIP_OUTLETS.has(outletId) && !WINDOW_SKIP_OUTLETS.has(outletId);
    const failStreak = h.error ? (holdStreak && !windowOnly ? prevStreak : prevStreak + 1) : 0;
    outlets[outletId] = { ...h, latestReviewDate, stale, failStreak, checkedAt };
  }
  const { stale, failing } = feedHealthLists(outlets, now);
  return { generatedAt: checkedAt, staleDays: FEED_STALE_DAYS, aliveDays: OUTLET_ALIVE_DAYS, stale, failing, outlets };
}

function reportFeedHealth(feedHealth, allReviews, opts) {
  if (Object.keys(feedHealth).length === 0) return;
  // Previous snapshot: carries failStreak, and is the merge base for --outlets runs.
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(FEED_HEALTH_PATH, 'utf-8')); } catch { previous = null; }
  const report = buildFeedHealthReport(feedHealth, allReviews, { previous, partial: !!opts.outlets || !!opts.openingWindow, holdStreak: !!opts.openingWindow });
  // BRO-7435: an outlet read from several feeds stays healthy while one of them is down; name the dead one.
  for (const [id, h] of Object.entries(feedHealth)) {
    for (const f of h.feedErrors || []) console.warn(`⚠ ${id}: feed ${f.url} failed (${f.error}); its other feed(s) were read`);
  }
  if (report.stale.length > 0) {
    console.warn(`\n⚠ Stale feeds (outlet still publishing, feed's newest matching item >${FEED_STALE_DAYS}d old or none): ${report.stale.length}`);
    for (const id of report.stale) {
      const o = report.outlets[id];
      const line = `${id}: feed newest ${o.newestFiltered || 'none'} (any item ${o.newestAny || 'none'}), latest review ${o.latestReviewDate} — ${o.url}`;
      console.warn(`  • ${line}`);
      if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ⚠ stale feed: ${line}\n`);
    }
  }
  if (report.failing.length > 0) {
    console.warn(`\n⚠ Failing feeds (outlet still publishing, feed fetch failed ${FEED_FAIL_STREAK}+ consecutive runs): ${report.failing.join(', ')}`);
  }
  if (opts.dryRun) return;
  fs.mkdirSync(path.dirname(FEED_HEALTH_PATH), { recursive: true });
  fs.writeFileSync(FEED_HEALTH_PATH, JSON.stringify(report, null, 2) + '\n');
  console.log(`Feed health: ${Object.keys(report.outlets).length} feed(s) → ${OUTLET_FEED_HEALTH_REL}`);
}

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch(err => {
      console.error('Fatal:', err);
      process.exit(1);
    });
}

// Exported for scripts/probe-outlet-feeds.js (lists SERP-only outlets) and tests.
module.exports = {
  rssItemsInWindow, outletCutoff, // BRO-8695
  unlabeledFeedItems, // BRO-8125
  LBB_NOT_REVIEW_HEADLINE, // BRO-9215
  MTM_NOT_REVIEW_HEADLINE, // BRO-9541
  freePreview, runPaidBudget, fetchViaSerp, fetchArticleHtml, censusPageFetcher,
  parseArgs, recordFeedFailure, // BRO-7574: the hourly-tick test parses the workflow's real args
  configFeedUrls, extraFeedConfig, reservedFeedOutlets, withFeedReserve, RESERVED_FEED_OUTLETS, RESERVED_WP_OUTLETS,
  _setPaidBudgetForTest: (b) => { paidBudget = b; },
  SKIP_OUTLETS, WINDOW_SKIP_OUTLETS, BWW_WESTEND_REVIEW_URL_FILTER, resolveGoogleNewsArticles, hasFiledArticle, VULTURE_ARTICLE_URL_FILTER, TIMEOUT_NY_REVIEW_URL_FILTER, TIMEOUT_LONDON_NEWS_REVIEW_URL_FILTER, TIMEOUT_LONDON_ANY_REVIEW_URL_FILTER, GUARDIAN_EXTRA_FEEDS, ARTSDESK_REVIEW_URL_FILTER, CITITOUR_URL_FILTER, STANDARD_REVIEW_URL_FILTER, WHATSONSTAGE_REVIEW_URL_FILTER, LBO_INDIVIDUAL_REVIEW_URL_FILTER, THE_100_WORD_REVIEW_URL_FILTER, OUTLET_STRATEGY_CONFIG, THEATRELY_REVIEW_URL_FILTER, WP_API_CONFIG, PER_SHOW_SERP_OUTLETS, applyRssFilters, isSameUrlFlaggedTarget, looksLikeWpPostList, serpHitAllowed,
  // feed fetchers, reused by scripts/outlet-feed-reconcile.js (BRO-5358)
  fetchViaRss, fetchViaWpApi, fetchViaSitemap, fetchViaListingHtml, fetchViaListingConfig, fetchXmlWithProxyRetry,
  fetchFreshPlain, // BRO-7470
  fetchFreshFeed, // BRO-9430
  confirmOnPage, sameTitlePageReader, titlePageCap, skipFilingCandidate, loadUnconfirmedCache, saveUnconfirmedCache, isUnconfirmedCached, bylinedHold,
  alreadyFiled, stubCriticName,
  shouldCacheSkipReason, unexpiredRejections, // BRO-10310
  buildFeedHealthReport, fetchViaSerpPerShow, fetchViaListingConfigWithSerp,
};
