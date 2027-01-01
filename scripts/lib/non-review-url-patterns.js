'use strict';

/**
 * non-review-url-patterns.js — canonical "this URL is never a review" host
 * and path patterns.
 *
 * Single source of truth shared by two callers that used to hand-maintain
 * their own copies:
 *   - audit-show-review-gap.js's isReviewUrl() — the discovery-time gate that
 *     runs BEFORE a URL is even considered a candidate (S1 recall harness,
 *     opening-night discovery, the S5 adversarial probe's own naive query).
 *   - coverage-adversarial-probe.js's classifyNonReviewUrl() — the S5 probe's
 *     post-lookup fallback classifier, which runs AFTER an on-disk match
 *     attempt fails, right before a candidate would otherwise read as a gap.
 *
 * Extracted 2026-08 (task #907 ship-check finding, Codex adversarial review):
 * the probe originally carried its own hand-written duplicate of a subset of
 * these patterns. Two independently-maintained copies of the same "is this a
 * review" policy WILL drift — a future ticketing host added to one and not
 * the other either leaves the probe reporting false gaps, or lets a
 * probe-only exclusion hide a real review from the discovery-time filter.
 * (Same lesson as memory: includability predicates must be canonical.)
 *
 * Zero heavy deps (no fs/network) — safe for coverage-adversarial-probe.js's
 * "pure, fixture-testable" pure-decision-layer contract to require directly.
 */

// Ticket-seller hosts are owned by the WRITE PATH's list, not duplicated here
// — see the note in classifyReviewUrl. domain-filters.js has no network deps and
// reads data/outlet-registry.json lazily (blog-host exemptions, BRO-5273); pass
// `declaredHosts` to isBlockedReviewUrl for fully deterministic fixtures.
const { TICKET_DOMAINS, LOOKALIKE_CONTENT_FARM_DOMAINS, CENSUS_JUNK_DOMAINS, matchesDomainSet, isBlockedReviewUrl, isNycTheatreReviewUrl } = require('./domain-filters');
const { platformSuffixOf, multipartSuffixOf, stripCosmeticPrefixes, canonicalPublicationHost } = require('./host-suffix-lists');
const { isNonReviewUrl } = require('./serp-non-review-url');

// Non-review domains ignored inside aggregator articles (platform widgets,
// social, navigation, store links, internal Playbill/BWW article navigation).
const NON_REVIEW_HOST_PATTERNS = [
  /^facebook\.com$/, /^instagram\.com$/, /^twitter\.com$/, /^x\.com$/,
  /^youtube\.com$/, /^tiktok\.com$/, /^threads\.net$/, /^bsky\.app$/, /^linkedin\.com$/,
  // Ticket resellers span every regional TLD (BRO-5355: viagogo.pl, me-ticket.com/ko|ms
  // event pages slipped past the .com/.dk-only domain list as 'missing' reviews).
  /^viagogo\./, /^me-ticket\./,
  /^pinterest\./, /^reddit\.com$/, /^t\.me$/, /^whatsapp\./,
  // Podcast platforms (BRO-4540: redcircle.com/shows/a-thousand-natural-shocks-
  // with-gabe-s-dunn was a census gap). 0 of 26,591 reviews.json URLs.
  /^redcircle\.com$/, /^podcasts\.apple\.com$/, /^podbean\.com$/, /^buzzsprout\.com$/,
  /^playbillder\.com$/, /^playbillstore\.com$/, /^playbilltravel\.com$/,
  /^stagemag\.broadwayworld\.com$/, /^broadwayworldshop\.com$/,
  /^forum\.broadwayworld\.com$/, /^data\.broadwayworld\.com$/,
  /^wisdomdigital\.com$/, /^cur8\.com$/, /^jt-pr-dot-yamm-track\.appspot\.com$/,
  // BRO-7147: affiliate click-redirect trackers (Commission Junction, Awin,
  // Partnerize). Show Score's ticket buttons route through them; a Ceilidh
  // tkqlhce.com/click-... link was counted as a missing review and proposed as a
  // new outlet. 0 of the reviews.json URLs use these hosts.
  /(^|\.)(tkqlhce|jdoqocy|kqzyfj|emjcd)\.com$/, /(^|\.)(anrdoezrs|dpbolvw|qksrv)\.net$/,
  /(^|\.)awin1\.com$/, /^prf\.hn$/,
  // venue & box-office (not reviews)
  /\.org$/, // catches many venue domains; allow-list known critic .orgs below
  /^ci\.ovationtix\.com$/,
  // ticketing / box-office hosts — aggregator "Get Tickets" links, never reviews.
  // Before 2026-06-05 these were skipped only because their unknown outlet was
  // skipped; with auto-onboard they would be ingested as bogus "telecharge" /
  // "todaytix" provisional outlets, so they must be filtered at the source.
  /^telecharge\.com$/, /^ticketmaster\.com$/, /(^|\.)todaytix\.com$/,
  /^seatgeek\.com$/, /^stubhub\.com$/, /^broadwaydirect\.com$/,
  /(^|\.)ticketmaster\./, /^ovationtix\.com$/, /^web\.ovationtix\.com$/,
  /^tickets\./, /^boxoffice\./,
  // Second wave, measured 2026-08-02 (task #872): the naive un-scoped census
  // arm reaches deeper into the SERP than the site:-scoped arms ever did, so
  // it surfaces the ticketing/listing/reference layer that sits between the
  // real reviews. Every host here was an accepted "gap" in the recall harness
  // on The Car Man / Brainiac Live / Tao of Glass and is never a review.
  // (londontheatre.co.uk is deliberately NOT here — it publishes real reviews
  // under /reviews/.)
  /^seatplan\.com$/, /^lovetheatre\.com$/, /^lovetovisit\.com$/,
  /^comparetheticketprice\.com$/, /^skiddle\.com$/, /^ticketsource\./,
  /^nimaxtheatres\.com$/, /(^|\.)londontheatres\.co\.uk$/,
  /^sadlerswells\.com$/, /^improbable\.co\.uk$/,
  /^imdb\.com$/, /(^|\.)wikipedia\.org$/, /(^|\.)tripadvisor\./,
  /^theatreboard\.(?:com|co\.uk)$/, /^officiallondontheatre\.com$/,
  // News aggregator: /article/<slug> pages re-host another outlet's review
  // (BRO-6909: Memoriam counted Ground News's copy of The Spy in the Stalls).
  /(^|\.)ground\.news$/,
  /(^|\.)london-theatreland\.co\.uk$/, /^ma\.to$/,
  // Our own site is never a source for our own gap list.
  /(^|\.)broadwayscorecard\.com$/,
  // Book/consumer-review sites: a naive "<title> review" for a title that is
  // also a book ("The Gruffalo") pulls these in wholesale.
  // (hostOf/registrableHost strips "www." before these run — never add a
  // www-prefixed pattern, it can only ever be dead.)
  /(^|\.)goodreads\.com$/, /(^|\.)thebookbag\.co\.uk$/,
  /(^|\.)fantasybookreview\.co\.uk$/,
  // Remaining chaff measured in the first full recall run's newFromNaive
  // (data/audit/serp-census-recall.json, 2026-08-02): social, resellers,
  // experience marketplaces and venue own-sites.
  /^threads\.com$/, /(^|\.)atgtickets\.com$/, /(^|\.)getyourguide\./,
  /(^|\.)klook\.com$/, /(^|\.)headout\.com$/, /(^|\.)yelp\./,
  /(^|\.)justluxe\.com$/, /(^|\.)whichmuseum\./, /(^|\.)theotherpalace\.co\.uk$/,
  // Fourth wave (task #71 residual-gap triage, 2026-08-05): page-asset
  // chaff measured in data/audit/show-review-gap.json's "missing" lists
  // across ~150 audited shows — fonts/CDN/maps/forms embedded in an
  // aggregator article's HTML. show-score.com is DELIBERATELY NOT added
  // here despite its own catalog/nav links leaking through the same way —
  // ship-check adversarial review caught that coverage-adversarial-probe.js's
  // onDiskByUrlFor() relies on isReviewUrl() to index legitimately-captured
  // Show Score star-stub review files by URL (aggregator-domains.js's
  // AGGREGATOR_DOMAINS carries show-score.com as a valid outlet-URL pair);
  // blocking the whole host here would make the S5 probe stop recognizing
  // those on-disk records and misreport them as gaps. See the header comment
  // on classifyNonReviewUrl() in coverage-adversarial-probe.js.
  /(^|\.)cloudfront\.net$/, /(^|\.)gstatic\.com$/, /(^|\.)googleapis\.com$/,
  /(^|\.)google\.com$/, /(^|\.)todaytixgroup\.com$/,
  // Fifth wave (task #71): UK ticketing/tourism-listing platforms and ad-tech,
  // measured on WE family/kids shows (Dog Man - The Musical, A Midsummer
  // Night's Dream) — never review outlets, unlike londontheatredirect.com
  // (deliberately NOT added here — it also publishes /news/*-review posts).
  // southlondon.co.uk is ALSO deliberately excluded from this wave — ship-check
  // adversarial review caught that it's a registered Tier 4 outlet
  // ("south-london" in outlet-registry.json) with 7 real scored reviews under
  // /lifestyle/review-*; the sampled dog-man URL was its unrelated /area/
  // listing section, not evidence the whole host is non-review.
  /^doubleclick\.net$/, /^showify\.uk$/, /^showpass\.com$/,
  /^showtours\.co\.uk$/, /^bookitplease\.com$/, /^visitlondon\.com$/,
];

const ALLOWED_ORG_HOSTS = new Set([
  'artsfuse.org', 'npr.org', 'exeuntnyc.org', // edge cases that ARE review outlets
]);

const NON_REVIEW_PATH_PATTERNS = [
  // NOTE: `/^\/article(\/|$)/` was here, commented "playbill article nav", but
  // these patterns are matched HOST-AGNOSTICALLY against every URL — and
  // /article/ is where several major critic outlets publish. It dropped 736 of
  // 18841 existing reviews when measured against reviews.json, including 144
  // Vulture, 88 Entertainment Weekly, 33 Wall Street Journal, 106 New York Sun.
  // Vulture's review URLs are literally vulture.com/article/theater-review-*.
  //
  // The intended case is already covered, correctly and host-scoped, by the
  // playbill.com/broadwayworld.com 'aggregator-internal-nav' check in
  // classifyReviewUrl() below. Do not re-add a bare /article/ rule here; scope
  // any aggregator-nav rule to the aggregator's host.
  /^\/reviews\/?$/,   // BWW landing
  /^\/industry-/, /^\/theatre-auditions/, /^\/youth-theater/,
  /^\/newsroom/, /^\/newsletter/,
  /\/tickets?(\/|$|-)/i, // "Get Tickets" / box-office links, not reviews
  // NOTE (OWE opening audit 2026-08-06): do NOT add host-agnostic "-tickets"
  // or "/whats-on/" rules here — same trap as the removed bare /article/ rule
  // above. Full-corpus check found real reviews at BOTH shapes: Express UK and
  // Digital Spy review slugs end in "-tickets" (Operation Mincemeat scored
  // 100), and Manchester Evening News / Liverpool Echo / London Mums publish
  // reviews under /whats-on/ sections. The ticket-page cases are host-scoped
  // in NAMED_NON_REVIEW_URL_PATTERNS below (westendtheatre.com show pages,
  // londonboxoffice.co.uk root ticket slugs).
  //
  // News-announcement slugs (2026-09-25): a West Wales Chronicle
  // "dog-man-the-musical-releases-production-photos-and-announces-new-tour-dates"
  // post sat in dog-man-the-musical-west-end-2026 as an includable, forever-
  // unscored "review". Measured against all 21,083 reviews.json URLs: 0 hits
  // for each of these three shapes (bare "first-look" had 1 real review, so it
  // is deliberately NOT here).
  /(^|[-/])announc(es|ed|ement)([-/]|$)/i,
  /production-photos/i,
  /new-tour-dates/i,
  // "<show>-is-coming-to-59e59-theaters" (BRO-4679 openingnight.online census
  // gap). 0 of 26,591 reviews.json URLs.
  /(^|[-/])(is|are)-coming-to-(?!terms|life|grips)/i,
  // Photo galleries: openingnight.online/photos-becoming-hamlet-celebrates-
  // opening-night-off-broadway/ was Becoming Hamlet's residual census "gap".
  // 0 of 21,083 reviews.json URLs have a path segment starting "photo(s)-".
  /(^|\/)photos?-/i,
  // Mid-slug photo-release news: 24-ore.com/en/todrick-halls-midnight-begins-
  // off-broadway-previews-first-photos-released-after-one-week-delay/ was
  // Midnight's residual census "gap" (BRO-5134). 0 of 27,151 reviews.json URLs.
  // ("begins-...-previews" alone is NOT here: 1 real frontmezzjunkies review.)
  /(^|[-/])first-photos([-/]|$)/i,
  /(^|[-/])photos-(are-)?released([-/]|$)/i,
  // BRO-7603: preview-day and preview-delay news. Multi-word on purpose: frontmezzjunkies' real reviews rarely say
  // "review" in the slug, and broadwaynews has undated real reviews, so a bare "arrives"/"preview" token is unsafe.
  // 0 of 47,729 reviews.json urls match either shape (2026-11-16).
  /(^|[-/])delays?-(?:its-|their-)?first-(?:broadway-)?(?:preview|performance)/i,
  /(^|[-/])arrives-on-broadway-tonight/i,
];

// A site's own utility page at the path root: /submit/, /contact-us, /about,
// /subscribe, /privacy-policy, /login ... (BRO-3106: The Spectator's /submit/
// editorial contact page, a list of staff emails, was ingested by
// outlet-listing-poller as a T2 review of the-story-west-end-2026 and pinned a
// rescore loop). Single-segment only, so /about/<slug>/ or a review slug
// containing "contact" is untouched. 0 of 26,519 reviews.json URLs match.
const SITE_UTILITY_PATH_RE = /^\/(submit|contact(-us)?|about(-us)?|subscribe|subscriptions?|privacy(-policy)?|terms(-of-(use|service))?|terms-and-conditions|advertise|advertising|login|log-in|sign-?in|sign-?up|register|my-account|account|newsletters?)\/?$/i;
NON_REVIEW_PATH_PATTERNS.push(SITE_UTILITY_PATH_RE);

/**
 * 'site-utility-page' when the URL is a site's root utility page, else null.
 * @param {string} url
 * @returns {string|null}
 */
function siteUtilityPathReason(url) {
  if (typeof url !== 'string' || !url) return null;
  try { return SITE_UTILITY_PATH_RE.test(new URL(url).pathname) ? 'site-utility-page' : null; } catch { return null; }
}

// A newspaper section that never carries theatre criticism (BRO-6082): title-
// word discovery filed thetimes.co.uk/sport/football/...-score-... under The
// Score and independent.co.uk/.../films/news/tom-skerritt-dead-...-picket-
// fences-... (an obituary) under Fences. Both were T1/T2 silent-gap rows no
// session could close. 0 of 29,347 reviews.json URLs match any of the three.
// Bare /football/ is left out (msn.foxsports.com/nfl/ carried a real review).
const OFF_TOPIC_SECTION_RE = /\/(sports?|obituar(y|ies))\/|\/films?\/news\//i;
NON_REVIEW_PATH_PATTERNS.push(OFF_TOPIC_SECTION_RE);

// BRO-7027: The Times files hard news under a section + subsection
// (/uk/politics/article/<slug>, /world/europe/article/<slug>, /money/tax/...),
// and title-word discovery filed a politics story about the City Bridge
// Foundation under the play "Bridge". Its arts pages live under /culture/ or a
// bare /uk/article/<slug> (Lehman Trilogy), and a theatre story in a news
// section names the stage in its slug, so a slug with a theatre cue or a London
// postcode is left alone. Host-scoped: other papers use these words for arts.
// Replayed over the 581 Times URLs in reviews.json: only the Bridge story and a
// student-loans piece filed under Proof (2026) match. /sport/ is already above.
const TIMES_HOST_RE = /(^|\.)thetimes\.(co\.uk|com)$/i;
const TIMES_NEWS_SECTION_RE = /^\/(?:(?:uk|world|us)\/[^/]+|money|business(?:-money)?|comment|life-style|sunday-times-rich-list|edition\/news)\/(?:[^/]+\/)*article\/(?![a-z0-9-]*(?:review|theat|stage|musical|opera|ballet|danc|play|comedy|panto|-at-|wc\d|se\d|sw\d|ec\d|nw\d|-w\d|-n\d))[a-z0-9-]+\/?$/i;

// BRO-7078 (pending noise): title-word site search filed Hollywood Reporter
// film/TV reviews (Outlander "Blood of My Blood", the In the Heights film,
// "Girls Like Girls") and TheWrap film pieces as no-byline _pending stubs for
// the plays of the same name: 55 of 690 no-byline stubs for in-window shows on
// 2026-11-20, still arriving in November. Host-scoped: THR filed its 2009-2012
// theater reviews under /movies/movie-reviews/<slug>-theater-review-<id>/ and a
// real 2012 review under /tv/tv-news/, so a slug with a theatre cue is left
// alone and /tv/tv-news/ is not covered. Over reviews.json: 0 rows match.
const SCREEN_REVIEW_HOST_RE = /(^|\.)(hollywoodreporter\.com|thewrap\.com)$/i;
const SCREEN_REVIEW_SECTION_RE = /^\/(?:movies|tv\/tv-reviews|creative-content\/(?:movies|tv))\//i;
const THEATRE_SLUG_CUE_RE = /theat|stage|broadway|west-?end|musical|opera|ballet|danc|panto|(?:^|-)play(?:-|$)/i;

// BRO-8023: the same title-word site search filed Entertainment Weekly film/TV/
// music pages and its section indexes (/tv/tv-reviews-recommendations/,
// /movie-reviews-recommendations/) under same-titled plays, Hollywood Reporter
// /t/<tag>/ index pages ("classic-reviews"), and Deadline festival film reviews
// ("pretty-lethal-review-...-sxsw-") as no-byline _pending stubs. EW's real
// stage reviews under /movies/ and /music/ all carry a theatre cue in the slug
// (diana-the-musical-review, junk-broadway-review, springsteen-on-broadway), so
// the same cue exemption applies. Over reviews.json's 49,794 urls: 0 rows match.
const EW_HOST_RE = /(^|\.)ew\.com$/i;
const EW_SCREEN_SECTION_RE = /^\/(?:movies|tv|music|books|movie-reviews-recommendations|tv-reviews-recommendations)(?:\/|$)/i;
const THR_TAG_INDEX_RE = /^\/t\/[^/]+\/?$/i;
const DEADLINE_HOST_RE = /(^|\.)deadline\.com$/i;
const FILM_FESTIVAL_SLUG_RE = /-review-[a-z0-9-]*?(?:^|-)(?:sxsw|sundance|cannes|venice|tiff|toronto-film|berlinale|tribeca|telluride)(?:-|$)/i;
const SCREEN_TRADE_HOST_RE = /(^|\.)(deadline\.com|hollywoodreporter\.com|variety\.com|indiewire\.com|thewrap\.com|ew\.com|collider\.com|screenrant\.com)$/i;
const SCREEN_BOX_OFFICE_HOST_RE = /(^|\.)(deadline\.com|ew\.com|hollywoodreporter\.com|variety\.com)$/i;

function screenSectionHit(u) {
  const slug = u.pathname.split('/').filter(Boolean).pop() || '';
  if (SCREEN_REVIEW_HOST_RE.test(u.hostname) && SCREEN_REVIEW_SECTION_RE.test(u.pathname)) return !THEATRE_SLUG_CUE_RE.test(slug);
  if (EW_HOST_RE.test(u.hostname) && EW_SCREEN_SECTION_RE.test(u.pathname)) return !THEATRE_SLUG_CUE_RE.test(slug);
  if (/(^|\.)hollywoodreporter\.com$/i.test(u.hostname) && THR_TAG_INDEX_RE.test(u.pathname)) return true;
  if (DEADLINE_HOST_RE.test(u.hostname) && FILM_FESTIVAL_SLUG_RE.test(slug) && !THEATRE_SLUG_CUE_RE.test(slug)) return true;
  // A screen-trade slug that says what it is ("spellbound-film-review"): the play "Midnight Movie" is why this is host-scoped.
  if (SCREEN_TRADE_HOST_RE.test(u.hostname) && !/\/legit\//i.test(u.pathname) && /(?:^|-)(?:film|movie|tv|series)-review(?:-|$)/i.test(slug) && !THEATRE_SLUG_CUE_RE.test(slug)) return true;
  // Box-office grosses stories are news, never a review (deadline broadway-box-office-..., ew box-office-preview-...).
  if (SCREEN_BOX_OFFICE_HOST_RE.test(u.hostname) && /(?:^|-)box-office(?:-|$)/i.test(slug) && !/(?:^|-)review(?:-|$)/i.test(slug)) return true;
  return false;
}

/**
 * 'off-topic-section' when the URL sits in a sport/obituary/film-news section
 * (any host), a Times hard-news section (BRO-7027), or a Hollywood Reporter /
 * TheWrap film or TV section with no theatre cue in the slug (BRO-7078), else null.
 * @param {string} url
 * @returns {string|null}
 */
/**
 * BRO-8065: a bot-wall interstitial (SiteGround sgcaptcha: /.well-known/captcha/?y=...&r=<encoded path>) recorded as
 * if it were the article. Google News RSS resolution and a url "upgrade" stored 15 such urls; the slug then named no
 * show, so the drain settled real reviews as url-token-mismatch. Returns the article url the wall was guarding
 * (origin + decoded r=), or null when the url is not a challenge page. Pure.
 */
function unwrapChallengeUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch { return null; }
  if (!/^\/\.well-known\/(?:sg)?captcha\/?$/i.test(u.pathname)) return null;
  const r = u.searchParams.get('r');
  if (!r || !r.startsWith('/') || r.startsWith('//') || r.includes('\\')) return null;
  let out;
  try { out = new URL(r, u.origin); } catch { return null; }
  // Same origin only (a "/\\other.host" r= would otherwise resolve off-site),
  // and a bare root is a homepage, not an article (a query-routed /?p=123 WordPress post is one).
  if (out.origin !== u.origin || (out.pathname === '/' && !out.search) || isChallengeUrl(out.href)) return null;
  return out.href;
}
/** Is this url a bot-wall interstitial rather than an article? Pure. */
function isChallengeUrl(url) {
  try { return /^\/\.well-known\/(?:sg)?captcha\b/i.test(new URL(String(url || '')).pathname); } catch { return false; }
}

function offTopicSectionReason(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const u = new URL(url);
    if (OFF_TOPIC_SECTION_RE.test(u.pathname)) return 'off-topic-section';
    if (TIMES_HOST_RE.test(u.hostname) && TIMES_NEWS_SECTION_RE.test(u.pathname)) return 'off-topic-section';
    if (screenSectionHit(u)) return 'off-topic-section';
    return null;
  } catch { return null; }
}

/**
 * Third wave, measured task #907 (day-one live triage of the S5 probe's
 * first CI run — 6 of 9 first-run "gaps" were exactly this class) plus its
 * own fix's live --sample re-run (broadway.com, theatermania.com/shows/).
 * Unlike NON_REVIEW_HOST_PATTERNS above, some entries are host+path pairs:
 * a host that DOES publish real reviews under one path (theatermania.com's
 * /news/review-.../, londontheatre.co.uk's /reviews/) but never under
 * another (their own ticketing/show-info page) — so only the specific path
 * is excluded, not the whole host. `reason` is a stable label surfaced by
 * the S5 probe's classifyNonReviewUrl() when a candidate is named-excluded.
 */
// Time Out New York listing capsules are NOT listed here on purpose
// (BRO-5222): /newyork/theater/<slug> is also where 407 real reviews live, so
// the URL cannot tell them apart. The page can: scripts/lib/timeout-capsule.js
// is checked by the collector after fetch.
const NAMED_NON_REVIEW_URL_PATTERNS = [
  // Its /reviews/NNNN pages are single named reviews: isNycTheatreReviewUrl, checked in namedNonReviewReason.
  { host: /(^|\.)newyorkcitytheatre\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)newbrunswicktheater\.com$/, reason: 'ticketing-reseller' },
  // BRO-5134: Midnight (off-Broadway 2026) alerted on a ticket page the SERP
  // census surfaced, and a file for one already sat in its dir.
  { host: /(^|\.)broadway-show-tickets\.com$/, reason: 'ticketing-reseller' },
  // BRO-5349: Jena Friedman: Motherfucker alerted on ticket/event pages the SERP
  // census surfaced (ticketsmarter/axs were already wrongShow-flagged in its dir).
  { host: /(^|\.)captainticket\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)thecomedybureau\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)oklahomatickets\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)ticketsmarter\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)axs\.com$/, path: /^(\/[a-z]{2}(-[a-z]{2})?)?\/events\//i, reason: 'ticketing-reseller' }, // BRO-5377: /uk/events/ locale prefix
  { host: /(^|\.)ticketx\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)viptickets\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)ticketwarehouse\.com$/, reason: 'ticketing-reseller' },
  // BRO-9413: One Day (West End) listed seven usefanpath.com event pages and a
  // stereoboard.com ticket page as "still not counted" reviews in the owner's
  // Reddit draft email. Neither has ever held a review (0 of 56,980 reviews.json urls).
  { host: /(^|\.)usefanpath\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)stereoboard\.com$/, path: /-tickets\/?$/i, reason: 'ticketing-reseller' },
  // Page Six celebrity gossip ("...join forces to produce ... Midnight to rave
  // reviews", BRO-5134): a press-release rewrite, never a critic review.
  { host: /(^|\.)pagesix\.com$/, path: /^\/\d{4}\/\d\d\/\d\d\/celebrity-news\//, reason: 'celebrity-news' },
  // BRO-5617: NY Post also exposes the Midnight producer story without the
  // Page Six section. "Rave reviews" in producer news fooled site search.
  { host: /(^|\.)nypost\.com$/, path: /^\/\d{4}\/\d\d\/\d\d\/[^/]+-join-forces-to-produce-[^/]+\/?$/i, reason: 'producer-news' },
  { host: /(^|\.)nationaltheatre\.org\.uk$/, path: /^\/productions\//, reason: 'venue-production-page' },
  { host: /(^|\.)middlesexcountyculture\.com$/, path: /^\/event\//, reason: 'event-listing' },
  // BRO-8830: two listing shapes that held the adversarial probe at gaps-found (La Gringa, The Gin Game).
  { host: /(^|\.)repertorio\.nyc$/, path: /^\/show\//, reason: 'venue-production-page' },
  { host: /(^|\.)pulsd\.com$/, path: /^\/[^/]+\/events\//, reason: 'event-listing' },
  // BRO-5829: New Jersey Stage per-showtime calendar pages (/events/YYYY/MM/DD/...-on-DATE-TIME) are
  // listings, never reviews; the SERP census kept re-alerting four of them for The Unexpected 3rd.
  { host: /(^|\.)newjerseystage\.com$/, path: /^\/events\/\d{4}\/\d\d\/\d\d\//, reason: 'event-listing' },
  // An events-calendar entry ("UPCOMING ... Event information supplied by the
  // originating source") at a bare title slug. Opening Night Online's real reviews
  // use the same shape (/the-invention-of-love/), so only this page is named (BRO-4679).
  { host: /(^|\.)openingnight\.online$/, path: /^\/crazy-mama-a-true-story-of-love-and-madness\/?$/, reason: 'event-listing' },
  { host: /(^|\.)londontheatre\.co\.uk$/, path: /^\/show\/\d+/, reason: 'ticketing-listing' },
  // BRO-3964: UK Theatre Web show listings, /<City>/<Venue>/<Type>/<Show>/L<id>/
  // (live or under /archive/). Booking pages, never a review; UKTW's reviews
  // live under /news/. De Profundis held one as an empty-body "recoverable" row.
  { host: /(^|\.)uktw\.co\.uk$/, path: /^\/(archive\/)?[^/]+\/[^/]+\/[^/]+\/[^/]+\/L\d+\/?$/i, reason: 'ticketing-listing' },
  // BRO-3719: Variety's ticket-buying guide came in as a "review" for several shows.
  { host: /(^|\.)variety\.com$/, path: /^\/shop\//, reason: 'ticketing-listing' },
  { host: /(^|\.)broadway\.com$/, reason: 'ticketing-reseller' },
  { host: /(^|\.)theatermania\.com$/, path: /^\/shows\//, reason: 'venue-production-page' },
  // Section index pages stored as review urls on Theatre Record print rows
  // (BRO-5374): dailymail.co.uk/tvshowbiz/index.html, /mailonsunday/index.html;
  // express.co.uk/latest/theatre. Real articles are /<section>/article-<id>/...
  // and /entertainment/theatre/<id>/<slug>.
  { host: /(^|\.)dailymail\.(co\.uk|com)$/, path: /^\/[a-z]+\/index\.html?$/i, reason: 'section-index-page' },
  { host: /(^|\.)express\.co\.uk$/, path: /^\/latest\/[^/]+\/?$/i, reason: 'section-index-page' },
  // BRO-4053: Daily Mail discovery filed celebrity/crime articles as West End reviews (Nov 2026: a-christmas-carol
  // premiere red carpet, Florence Pugh catsuit/surgery, "Baby P" crime story). Real DM theatre reviews are
  // /tvshowbiz|tv|home/.../article-N/<headline>, so (a) sections that never carry theatre and (b) red-carpet / gossip
  // slugs with no review or critic signal are rejected. Measured over 272 DM reviews.json rows 2026-12-17: the
  // slug rule hits 2 non-reviews (a premiere party, a "joins" gala), 0 of the real reviews (the "opening night" hit
  // 'Opening-Night-review...' and Paddington 'PATRICK-MARMION-reviews' carry review signals and are excluded).
  { host: /(^|\.)dailymail\.(co\.uk|com)$/, path: /^\/(crime-desk|femail|sport|health|money|sciencetech|travel|wires|lifestyle)\//i, reason: 'non-theatre-section', allSources: true },
  { host: /(^|\.)dailymail\.(co\.uk|com)$/, path: /^\/(?:tvshowbiz|tv|home\/event)\/article-\d+\/(?![^/]*(?:review|marmion|georgina|gore-langton|letts|theatre|musical|west-end|stage))[^/]*(?:red-carpet|premiere|after-?party|opening-night|turns-heads|steps-out|catsuit|plunging|gown|surgery|nepo|stuns|dazzles|flaunts|braless|bikini)/i, reason: 'celebrity-gossip', allSources: true },
  // Cast announcements live under /news/ beside real reviews (/news/review-...),
  // so only the announcement slug is blocked. One submitted via the review form
  // held The Body of Mary's TheaterMania slot and blocked the real review
  // (BRO-4430).
  { host: /(^|\.)theatermania\.com$/, path: /^\/news\/(?:cast-announced|casting-announced|full-cast-announced)-/i, reason: 'cast-announcement' },
  // BRO-7197: TheaterMania video features ("Watch: Inside Wanted on Broadway...") sit under /news/ beside the real
  // reviews (/news/review-...). On Wanted's opening night (2026-11-08) one held a census slot pre-embargo and the gap
  // audit ingested it as Seth Walters' "review". 0 of 634 reviews.json theatermania /news/ rows use either prefix
  // (checked 2026-11-09). The 7-digit id keeps pre-2020 reviews of "Watch on the Rhine" (/news/watch-on-the-rhine_80029/) out. allSources: a video page is not a review whoever cited it.
  { host: /(^|\.)theatermania\.com$/, path: /^\/news\/(?:watch|video)-[^/]*_\d{7,}\/?$/i, reason: 'video-feature', allSources: true },
  // BRO-7603: news pieces the SERP census counted as Downstate "missing reviews" (2026-11-16). Each shape was
  // measured against all 47,729 reviews.json urls (2026-11-16): 0 hits. A bare "/news/ slug without 'review'" rule is
  // NOT safe (3 real theatermania /news/<slug>_<7 digits>/ reviews, 500+ LSA/WOS ones), so these are named shapes.
  // Deadline's old undated permalink /<slug>-<10 digit id> is how its news posts are built; its reviews are
  // /YYYY/MM/<slug>-review-<id>/ (0 of 369 corpus deadline.com rows are undated).
  { host: /(^|\.)deadline\.com$/, path: /^\/(?![^/]*review)[a-z0-9-]+-\d{10}\/?$/i, reason: 'news-article', allSources: true },
  // "<Show> Sets Broadway Premiere With <cast>" casting/date news under /news/ beside /news/review-... pieces.
  { host: /(^|\.)theatermania\.com$/, path: /^\/news\/[^/]*-sets-(?:broadway|off-broadway)-(?:premiere|opening|run)\b/i, reason: 'news-announcement', allSources: true },
  // BRO-8478: TheaterMania /news/ also carries interviews and gimmick features ("We Asked ChatGPT to Review ...") under
  // modern 7-digit ids. Live sweep 2026-11-29: 1 counted leak (mcneal-2024, a ChatGPT parody scored 76 via a Playbill
  // Verdict link), 0 regional rows; interview- pieces already sit flagged in review-texts. Named shapes only: of 713
  // reviews.json theatermania /news/ rows only that 1 leak uses these prefixes, and a bare "no review- prefix" rule is unsafe (art-2025's
  // real review slug is "white-a-blank-page-..."). allSources: a feature is not a review whoever cited it.
  { host: /(^|\.)theatermania\.com$/, path: /^\/news\/(?:interview|we-asked-chatgpt)-[^/]*_\d{7,}\/?$/i, reason: 'news-feature', allSources: true },
  // BRO-8478 cousin: NY Daily News "Q&A:" interviews carry a dated /YYYY/MM/DD/qa-<slug>/ path. Measured 2026-11-29: 1 of 134
  // dated nydailynews rows in reviews.json (lend-me-a-tenor-2010, an actor Q&A scored 76), 0 real reviews use the prefix.
  { host: /(^|\.)nydailynews\.com$/, path: /^\/\d{4}\/\d{2}\/\d{2}\/qa-[^/]+\/?$/i, reason: 'interview', allSources: true },
  // BRO-7197: Stage and Street's /<section>/shows/<slug>/ and /broadway/(off-broadway|theaters|resources)/<slug>/ pages are show/venue guides ("WANTED Broadway Musical: Tickets, Cast
  // & Reviews"), never one critic's review. The SERP census listed Wanted's on its opening night. 0 reviews.json rows
  // carry this host (2026-11-09).
  { host: /(^|\.)stageandstreetnyc\.com$/, path: /^\/(?:(?:[^/]+\/)?shows|broadway\/(?:off-broadway|theaters|resources))\/[^/]+\/?$/i, reason: 'venue-production-page', allSources: true },
  // Sixth wave (task #1073, 2026-08-05 — Pass/Disruption/Vessel coverage audit):
  // BWW /shows/{id}/... (cast/synopsis/videos) pages are listing pages, never
  // reviews — the-vessel had one ingested via SERP as a "review" whose 920-char
  // synopsis blurb then host-masked the real coverage check. Mirrors the
  // theatermania.com/shows/ entry above and rebuild-all-reviews.js's
  // isShowListingUrl (which already names broadwayworld.com/shows/ a listing).
  // BWW /reviews/{slug} critics-HUB pages are handled by review-guards
  // isRoundupUrl (composed in classifyReviewUrl below), not duplicated here.
  // Sub-path REQUIRED (/shows/{id}/cast etc.) — the bare /shows/Title-123.html
  // shape hosts 3 currently-scored real reviews (Oliver!, Something Rotten!,
  // Titanique — QA ship-check 2026-08-06), so only the listing sub-pages are
  // blocked, never the bare page.
  { host: /(^|\.)broadwayworld\.com$/, path: /^\/shows?\/[^/]+\/.+/, reason: 'venue-production-page' },
  { host: /(^|\.)borninthecity\.com$/, reason: 'merch-store' },
  // Ticket-seller PRODUCT pages (BRO-4386, 2026-09-29): both hosts also publish
  // real /blog/ posts, so only the product-page shapes are blocked, never the
  // host. theatrebookings.com/play/<slug> and bestoftheatre.co.uk/<slug> (one
  // top-level segment; reviews/roundups live under /blog/post/) were scored
  // off promo copy (The Standard of Living: 50 Negative and 85 Rave, no critic,
  // no publishDate). Measured on the review-texts repo: every top-level
  // bestoftheatre.co.uk/<slug> file is house copy; 45 /blog/ URLs unaffected.
  { host: /(^|\.)theatrebookings\.com$/, path: /^\/play\//i, reason: 'ticket-seller-product-page', allSources: true },
  // Theater Scene tag archives (BRO-5097): theaterscene.net/tag/<show>/ lists a
  // show's posts (a Chip Deffaa column about a different play was ingested from
  // one as a "review"). Its reviews live at /<section>/<category>/<slug>/<critic>/.
  // Host-scoped: other sites' reviews do sit at /tag/ urls (twi-ny.com, offoffonline),
  // and none of 357 theaterscene.net corpus reviews is a /tag/ url.
  { host: /(^|\.)theaterscene\.net$/, path: /^\/tags?\/[^/]+\/?$/i, reason: 'tag-index-page', allSources: true },
  { host: /(^|\.)bestoftheatre\.co\.uk$/, path: /^\/(?!blog(\/|$))[^/]+\/?$/i, reason: 'ticket-seller-product-page', allSources: true },
  // SeatPlan ticket pages (/<city>/<show>-tickets/): one reached the scores
  // through /submit-review (BRO-2716). Its editorial reviews live under
  // /<city>/news/<show>-review-.../ (9 scored, 2026-10-13), so the write path
  // refuses only this shape (the census list above still skips the host).
  { host: /(^|\.)seatplan\.com$/, path: /^\/[^/]+\/[^/]+-tickets\/?$/i, reason: 'ticket-seller-product-page', allSources: true },
  { host: /(^|\.)eventticketscenter\.com$/, reason: 'ticketing-reseller' },
  // Stagebuddy publishes real reviews under /theater/reviews/…; its
  // theater-feature section is previews/features, not reviews (Disruption
  // census counted one as a missing review, 2026-08-05).
  { host: /(^|\.)stagebuddy\.com$/, path: /^\/theater\/theater-feature\//, reason: 'feature-not-review' },
  // MyReviewer's /DVD/ and /Blu-ray/ sections review home-video releases — for
  // theatre, a filmed earlier production (the Globe's As You Like It DVD was
  // ingested onto the 2026 Globe run, 2026-08-15). Never a live-run review.
  { host: /(^|\.)myreviewer\.com$/, path: /^\/(dvd|blu-?ray|4k)\//i, reason: 'home-video-review' },
  // BRO-5863: cbsnews.com/video/ pages are TV-segment players (no article text; the
  // fetch returns only the "browser not supported" banner). Other Desert Cities and
  // Boop held unscored T2 cbsnews slots from them. Corpus: 0 scored cbsnews /video/ files.
  { host: /(^|\.)cbsnews\.com$/, path: /^\/([a-z-]+\/)?video\//i, reason: 'video-segment' },
  // The Stage's /news/ section is news; its reviews live under /reviews/.
  // Found 2026-09-25: three live "reviews" carried /news/ URLs (serp-discovery
  // star stubs on kiss-of-the-spider-woman-1993 and mamma-mia-2001 pointing at
  // news of later revivals; a westendtheatre-sourced Mousetrap stub) plus a
  // Disruption file holding an Edinburgh Fringe "travel disruption" news item.
  { host: /(^|\.)thestage\.co\.uk$/, path: /^\/news\//, reason: 'news-article' },
  // BRO-7034: The Independent's modern /news/ section (article ids "-b<digits>.html")
  // is hard news; its reviews live under /arts-entertainment/ or /independentpremium/.
  // A Lion King "theatre evacuated" bomb-threat story was stored as Paul Taylor's 1999
  // review url, and the url-repair validator could not prove it wrong. Pre-2010 archive
  // pieces under /news/uk/<slug>-<7 digits>.html (a 1994 Sunset Boulevard review) carry
  // no "b" id and stay allowed. Corpus 2026-11-15: 0 reviews.json rows match.
  { host: /(^|\.)independent\.co\.uk$/, path: /^\/news\/(?:[^/]+\/)*[^/]*-b\d{6,}\.html$/i, reason: 'news-article' },
  // TheatreVibe files news and reviews under the same /YYYY/MM/DD/ path and
  // prefixes the slug: news-... vs review-... (BRO-4190: a news-... casting
  // post held the Last Ship 2026 review's slot).
  { host: /(^|\.)theatrevibe\.co\.uk$/, path: /^\/\d{4}\/\d{2}\/\d{2}\/news-/i, reason: 'news-article' },
  // Census auto-ingest junk, 2026-09-25 backlog pass (each read at file level):
  // NYTG /show/<id>-<slug> is a ticket listing ("La Traviata Tickets ... 90%") —
  // three were LIVE scored "reviews" (la-traviata-off-broadway-2026 90,
  // the-infinite-wrench-off-broadway-2025 82, the-house-of-the-negro-insane 49);
  // its reviews live under /reviews/. The rest: 0 live reviews each.
  { host: /(^|\.)newyorktheatreguide\.com$/, path: /^\/show\//, reason: 'ticketing-listing' },
  // NYTG /theatre-news/ is news (cast announcements); its reviews live under /reviews/.
  // creation-stories-off-broadway-2026: a flagged nytg--unknown.json holding a
  // /theatre-news/news/cast-set-for-... url blocked Caroline Cao's real review
  // (stale-flag-on-existing-file) for hours on opening night, 2026-10-01.
  { host: /(^|\.)newyorktheatreguide\.com$/, path: /^\/theatre-news\//, reason: 'news-article' },
  { host: /(^|\.)gigantic\.com$/, reason: 'ticketing-reseller' },
  // BRO-5500: nyc.com /events/<slug>.<id>/ is a ticketing event page (the Playbill/BWW
  // roundup for sea-wall-off-broadway-2026 linked one); it failed ingest as a zero-char
  // provisional outlet and held roundup-gap:all open.
  { host: /(^|\.)nyc\.com$/, path: /^\/events\//i, reason: 'ticketing-listing' },
  { host: /(^|\.)concordtheatricals\.com$/, reason: 'licensing-listing' },
  { host: /(^|\.)abouttheartists\.com$/, reason: 'production-database-listing' },
  { host: /(^|\.)traverse\.co\.uk$/, path: /^\/whats-on\//, reason: 'venue-production-page' },
  { host: /(^|\.)artsatmarblearch\.com$/, path: /^\/events\//, reason: 'venue-production-page' },
  // BRO-5133: Soho Theatre (London) event pages, filed as "reviews" for Elf Lyons, Hit Machine, Spellbound.
  { host: /(^|\.)sohotheatre\.com$/, path: /^\/events\//, reason: 'venue-production-page' },
  // BRO-309: huddlepin.com /events/ pages are what's-on listings, surfaced as a probe gap for Savage & Simon Says.
  { host: /(^|\.)huddlepin\.com$/, path: /^\/events\//, reason: 'venue-production-page' },
  // Seventh wave (2026-08-06 — Cats/NYSM/I'm Every Woman OWE opening audit,
  // first live exercise of #1073): ticketing/listing hosts that reached the
  // census "missing" lists — groupon deal pages and one was auto-INGESTED as a
  // provisional "groupon" outlet before downstream guards flagged it. All
  // measured zero hits across the 18,860 scored review URLs in reviews.json.
  // No $ anchor on purpose: groupon sells under many ccTLDs (groupon.com,
  // groupon.co.uk, groupon.de, …) — unlike the single-domain siblings below.
  { host: /(^|\.)groupon\./, reason: 'ticketing-reseller' },
  { host: /(^|\.)officialtheatre\.com$/, reason: 'ticketing-listing' },
  { host: /(^|\.)kxtickets\.com$/, reason: 'ticketing-listing' },
  { host: /(^|\.)westend\.com$/, reason: 'ticketing-listing' },
  // BRO-5065: production databases and encyclopedias. A Theatricalia
  // /play/<id>/<slug>/production/<id> page (the play's description) was
  // ingested as a submit-review-form "review" for
  // night-of-january-16th-off-broadway-2026, its byline later read as the
  // playwright. None of these hosts publishes criticism; measured 0 hits
  // across the 23,068 scored review URLs in reviews.json (2026-10-11).
  // Playbill is path-scoped: its /article/ pages are real content.
  { host: /(^|\.)theatricalia\.com$/, reason: 'production-database-listing' },
  { host: /(^|\.)ibdb\.com$/, reason: 'production-database-listing' },
  { host: /(^|\.)lortel\.org$/, path: /^\/archives\//i, reason: 'production-database-listing' },
  { host: /(^|\.)playbill\.com$/, path: /^\/(productions?|person|people|venues?|shows?)(\/|$)/i, reason: 'production-database-listing' },
  { host: /(^|\.)(wikipedia|wikidata)\.org$/, reason: 'encyclopedia-page' },
  // Producer's own what's-on page (mischiefcomedy.com listed as a Comedy About
  // Spies census "missing review"). Host-wide: a producer site never reviews
  // its own show.
  { host: /(^|\.)mischiefcomedy\.com$/, reason: 'venue-production-page' },
  // WET's own /NNNNNN/shows/… show/ticket pages (e.g. /317407/shows/cats-tickets/)
  // are listings; its real roundups live at /reviews/. Host+path scoped — a
  // host-agnostic "-tickets" rule would eat Express UK / Digital Spy review
  // slugs (see NON_REVIEW_PATH_PATTERNS note above).
  { host: /(^|\.)westendtheatre\.com$/, path: /^\/\d+\/shows\//, reason: 'ticketing-listing' },
  // LBO root ticket slugs (/now-you-see-me-tickets); its reviews live under
  // /news/ (e.g. /news/post/cats-review — a real captured review).
  { host: /(^|\.)londonboxoffice\.co\.uk$/, path: /^\/[^/]*-tickets\/?$/, reason: 'ticketing-listing' },
  // task #1756 (main-red incident): audit-aggregator-gap auto-ingested all
  // three of these as "reviews" for jeeves-takes-charge-west-end-2026 —
  // box-office pricing text, a broken map widget, and a hotel-break booking
  // affiliate page, 0 usable words, never scored. Same producer's-own-site
  // shape as mischiefcomedy.com above: a venue/hotel-package reseller never
  // reviews the show it's hosting/selling. Deleting the ingested files alone
  // didn't stick — the next Gather Review Data run re-ingested hoteldirect
  // within the hour — so these are excluded at discovery time, host-wide.
  // londontopia.net is scoped to its /london-events/ listing path, not
  // host-wide — unconfirmed whether it publishes real coverage elsewhere.
  { host: /(^|\.)charingcrosstheatre\.co\.uk$/, reason: 'venue-production-page' },
  // BRO-10439: the Old Vic's own site. Its /news/<show>-in-reviews/ pages are other papers' star quotes, filed as a
  // review by "Old Vic Theatre". All 16 stored rows are show pages, news or these; none was ever a review.
  { host: /(^|\.)oldvictheatre\.com$/, reason: 'venue-production-page' },
  { host: /(^|\.)londontopia\.net$/, path: /^\/london-events\//, reason: 'event-listing' },
  { host: /(^|\.)hoteldirect\.co\.uk$/, reason: 'ticketing-reseller' },
  // BRO-2712 (main-red audit-outlet-registry incident): both ingested via the
  // public /submit-review form after validate-review-submission.js's LLM gate
  // wrongly approved them. domain-filters.js's isBlockedReviewUrl (the
  // write-path/scoring gate) already blocks these two hosts; mirrored here so
  // this module's discovery-time gate agrees — without this, a future SERP
  // census could still report either host as a "missing review" gap for the
  // shows they were mistakenly ingested for.
  { host: /(^|\.)southbank\.london$/, reason: 'venue-production-page' },
  // Hampstead Theatre's own /whats-on/ box-office pages (domain-filters.js
  // VENUE_DOMAINS, 2026-09-26).
  { host: /(^|\.)hampsteadtheatre\.com$/, reason: 'venue-production-page' },
  { host: /(^|\.)spincyclenyc\.com$/, reason: 'pr-firm-press-release' },
  // Mirrors PR_FIRM_DOMAINS' nyu.edu. Required by the write-path/discovery-path
  // parity test in non-review-url-patterns.test.mjs: without it a SERP census
  // reports tisch.nyu.edu as an UNCOVERED review gap for
  // masticate-off-broadway-2026, which is a phantom gap of exactly the kind
  // that got real openings dropped from the 2026-08-03 newsletter.
  { host: /(^|\.)nyu\.edu$/, reason: 'institutional-press-release' },
  // Mirrors AGGREGATOR_DOMAINS' vocaleyes.co.uk, for the same phantom-gap
  // reason. This one was missed on the first pass because the parity test only
  // enumerated VENUE/PR_FIRM/UGC — see the test, which now covers all seven
  // sets so an AGGREGATOR/REFERENCE/SOCIAL entry can never slip through again.
  { host: /(^|\.)vocaleyes\.co\.uk$/, reason: 'access-listings-page' },
  // Same venue family as southbank.london, different domain — see the
  // matching comment in domain-filters.js's VENUE_DOMAINS.
  { host: /(^|\.)southbankcentre\.co\.uk$/, reason: 'venue-production-page' },
  // UGC publishing platform — mirrored from domain-filters.js UGC_PLATFORM_DOMAINS
  // for the SAME reason the two venue/PR hosts above are mirrored: the write-path
  // gate alone is not enough. classifyReviewUrl() is what the discovery side reads
  // (audit-show-review-gap.js, show-score-discover.js), so without this entry a SERP
  // census reports vocal.media as an UNCOVERED review gap while the write path
  // silently discards it — a phantom gap, and the harvester keeps re-fetching it.
  // Caught by /code-review on 2026-09-01: ticketline.co.uk was safe only because
  // classifyReviewUrl borrows TICKET_DOMAINS, and nothing borrows UGC_PLATFORM_DOMAINS.
  { host: /(^|\.)vocal\.media$/, reason: 'ugc-platform' },
  // Customer-review platforms, mirrored from UGC_PLATFORM_DOMAINS (BRO-4838:
  // a Trustpilot review of a ticket seller was submitted as an Affluenza review).
  { host: /(^|\.)trustpilot\.com$/, reason: 'ugc-platform' },
  { host: /(^|\.)reviews\.io$/, reason: 'ugc-platform' },
  { host: /(^|\.)feefo\.com$/, reason: 'ugc-platform' },
  { host: /(^|\.)sitejabber\.com$/, reason: 'ugc-platform' },
  { host: /(^|\.)festies\.co\.uk$/, reason: 'ugc-platform' }, // BRO-5132: Fringe fan-review app
  // BRO-2774. Mirrors the two entries added to domain-filters.js that
  // classifyReviewUrl does NOT get for free: it borrows TICKET_DOMAINS only
  // (see the matchesDomainSet call below), so BRO-2774's ents24.com and
  // tickpick.com are already covered, while a VENUE_DOMAINS or
  // PR_FIRM_DOMAINS entry needs a hand-written mirror here. Without these two
  // a SERP census reports each host as an UNCOVERED review gap for the show it
  // was wrongly ingested for, while the write path silently discards it —
  // the phantom-gap shape the parity test in non-review-url-patterns.test.mjs
  // exists to catch, and which it did catch on this change.
  { host: /(^|\.)studioseaview\.com$/, reason: 'venue-production-page' },
  { host: /(^|\.)anthearepresents\.com$/, reason: 'talent-agency-credit-page' },
  // BRO-3092 — same phantom-gap reasoning as the two entries above: both hosts
  // are blocked by domain-filters (VENUE_DOMAINS / AGGREGATOR_DOMAINS) and
  // neither is a TICKET_DOMAIN, so without these mirrors a SERP census would
  // keep reporting each as an uncovered review gap for the show it was
  // wrongly ingested for.
  { host: /(^|\.)schwarzmancentre\.ox\.ac\.uk$/, reason: 'venue-production-page' },
  { host: /(^|\.)culturecity\.london$/, reason: 'event-listings-page' },
  // BRO-5633: newsletter gaps included an event listing and the producing
  // company's own production page as if they were independent reviews.
  { host: /(^|\.)shouldgoto\.com$/, reason: 'event-listings-page' },
  { host: /(^|\.)berliner-ensemble\.de$/, reason: 'venue-production-page' },
  // BRO-3374 sweep added these three to domain-filters.js's VENUE_DOMAINS
  // without mirroring them here — the parity test in
  // non-review-url-patterns.test.mjs caught the drift (found live during a
  // ship-check review of an unrelated fix, BRO-3373). Whole-host, matching
  // domain-filters.js's own scope; see that file's VENUE_DOMAINS comments for
  // why each is a venue listing/marketing page, never a review.
  { host: /(^|\.)stratfordeast\.com$/, reason: 'venue-production-page' },
  { host: /(^|\.)ntlive\.com$/, reason: 'venue-production-page' },
  { host: /(^|\.)royalcourttheatre\.com$/, reason: 'venue-production-page' },
  // BRO-3719: mirror of domain-filters.js VENUE_DOMAINS' stannswarehouse.org.
  { host: /(^|\.)stannswarehouse\.org$/, reason: 'venue-production-page' },
  // BRO-5823: mirror of domain-filters.js VENUE_DOMAINS' foxcitiespac.com.
  { host: /(^|\.)foxcitiespac\.com$/, reason: 'venue-production-page' },
  // BRO-3515: mirror of domain-filters.js's REFERENCE_DOMAINS entry — see
  // that file for why rexfeatures.com (UK stock-photo agency) is not a
  // review source. Required by the parity test in
  // non-review-url-patterns.test.mjs so a SERP census doesn't count it as
  // an uncovered review gap.
  { host: /(^|\.)rexfeatures\.com$/, reason: 'photo-agency-page' },
  // BRO-3230: mirror of domain-filters.js's REFERENCE_DOMAINS entry — the
  // Royal Literary Fund site (author/fellow pages), never a review source.
  { host: /(^|\.)rlf\.org\.uk$/, reason: 'reference-page' },
  // BRO-3794 (main-red incident). Mirrors domain-filters.js's AGGREGATOR_DOMAINS
  // entry — see that file for why southasianheritage.org.uk (South Asian
  // Heritage Month events-calendar site) is not a review source.
  { host: /(^|\.)southasianheritage\.org\.uk$/, reason: 'event-listing' },
  // BRO-4190: Bachtrack performance listings (date, cast, ticket link). Its
  // reviews live under /review-..., which this path never matches.
  { host: /(^|\.)bachtrack\.com$/, path: /^\/(?:opera|concert|dance)-event\//i, reason: 'event-listing' },
  // SoHo Playhouse is a registered outlet, so only its show pages are listed:
  // seven /see-a-show/ pages were ingested as "reviews" and later rejected.
  { host: /(^|\.)sohoplayhouse\.com$/, path: /^\/see-a-show\//i, reason: 'venue-production-page' },
  // BRO-5377: TheaterMap.nyc /shows/<slug> is a what's-on listing (TheaterEvent
  // schema, dates, ticket link) the SERP census surfaced as a cited review.
  { host: /(^|\.)theatermap\.nyc$/, path: /^\/shows\//i, reason: 'event-listing' },
  // BRO-4540 re-audit: listing pages on hosts that also publish reviews. Their
  // reviews live elsewhere (stagebuddy /theater/, /reviews/; chiswickcalendar
  // /<slug>-review/; britishtheatre /review-...; didtheylikeit /shows/<show>/<review>/).
  { host: /(^|\.)stagebuddy\.com$/, path: /^\/event\//i, reason: 'event-listing' },
  { host: /(^|\.)chiswickcalendar\.co\.uk$/, path: /^\/event\//i, reason: 'event-listing' },
  // BRO-7080 replay of BRO-4527 (The Secret Circus): what's-on / family
  // listing hosts whose /event(s)/ pages passed both URL gates and were held
  // out only by a paid LLM not_a_review verdict the refetch kept clearing.
  // Host-scoped: newyorker /arts/events/theatre/ and dailymail /home/event/
  // are real reviews (28 published rows have an /event(s)/ path).
  { host: /(^|\.)donyc\.com$/, path: /^\/events\//i, reason: 'event-listing' },
  { host: /(^|\.)flopbox\.(?:net|org|com)$/, path: /\/event\//i, reason: 'event-listing' },
  { host: /(^|\.)mommypoppins\.com$/, path: /\/event\/events\//i, reason: 'event-listing' },
  { host: /^events\.newyorkfamily\.com$/, path: /^\/event\//i, reason: 'event-listing' },
  // Afridiziak /offers/ is a ticket-discount post (Julius Caesar, Globe 2026).
  { host: /(^|\.)afridiziak\.com$/, path: /^\/offers\//i, reason: 'event-listing' },
  // BRO-5489: the same hub is served under a locale prefix (/pl/shows/, /de/shows/);
  // the census cited four of them as Buffy Revamped's missing reviews. Locale
  // reviews live at /<lang>/posts/ (22 in reviews.json), which this never matches.
  { host: /(^|\.)britishtheatre\.com$/, path: /^\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?shows\//i, reason: 'show-hub' },
  // BRO-5489: Sounds & Stage /show/<slug> is a "tickets, cast and reviews" hub;
  // its one review in reviews.json sits at a root /<slug>-review/ path.
  { host: /(^|\.)soundsandstage\.com$/, path: /^\/shows?\//i, reason: 'show-hub' },
  { host: /(^|\.)didtheylikeit\.com$/, path: /^\/shows\/[^/]+\/?$/i, reason: 'show-hub' },
  { host: /(^|\.)theatre\.reviews$/, path: /^\/london-productions\//i, reason: 'show-hub' },
  // BRO-5169: theatre.reviews' own per-show roundups (/reviews-roundup/<slug>/)
  // relay other outlets' stars; the site publishes no first-party criticism.
  // The SERP census listed one as The Standard Of Living's "missing review".
  // None scored in reviews.json (2026-10-13).
  { host: /(^|\.)theatre\.reviews$/, path: /^\/reviews-roundup\//i, reason: 'aggregator-roundup', allSources: true },
  // BRO-5169: London Theatre Direct's product pages (/play/<slug>-tickets,
  // /musical/, /booking/, ... optionally under a /de/ /es/ locale). Its reviews
  // and roundups live under /news/ only. Every corpus file at these shapes was
  // promo copy and none scored (2026-10-13); the census cited
  // /play/the-standard-of-living-tickets.
  // BRO-6580: cast-album reviews scored as reviews of the stage production
  // (6 live: Hamilton on NPR and Billboard, Groundhog Day on NPR, Moulin
  // Rouge on Vulture, The Light in the Piazza in Playbill's "On the Record",
  // The Little Big Things on Musical Theatre Review). An album review judges
  // the recording, not the night in the theatre. Host-scoped: each pattern
  // was checked against every corpus URL on its host.
  { host: /(^|\.)npr\.org$/, path: /cast-(?:recording|album)/i, reason: 'cast-album-review', allSources: true },
  { host: /(^|\.)billboard\.com$/, path: /cast-(?:recording|album)/i, reason: 'cast-album-review', allSources: true },
  { host: /(^|\.)(?:vulture|nymag)\.com$/, path: /cast-(?:recording|album)/i, reason: 'cast-album-review', allSources: true },
  { host: /(^|\.)musicaltheatrereview\.com$/, path: /cast-(?:recording|album)|^\/(?:cd|music)-review-/i, reason: 'cast-album-review', allSources: true },
  { host: /(^|\.)playbill\.com$/, path: /^\/(?:news\/)?article\/on-the-record-/i, reason: 'cast-album-review', allSources: true },
  // Opening-night audit 2026-12-31: the SERP census listed gramophone.co.uk/reviews/puccini-la-fanciulla-del-west-*
  // (recording reviews) as missing reviews of the Met's Fanciulla staging. Gramophone's /reviews/ section is its
  // record-review catalogue. 0 gramophone URLs in reviews.json (2026-12-31).
  { host: /(^|\.)gramophone\.co\.uk$/, path: /^\/reviews\//i, reason: 'cast-album-review', allSources: true },
  // Same class (second-opinion cousin, 2026-12-31): Classical Source files record reviews under /cd/
  // (classicalsource.com/cd/jenufa-haitink/ was a Jenufa census candidate); its stage reviews sit under /concert/.
  // 0 classicalsource.com/cd/ URLs in reviews.json (2026-12-31).
  { host: /(^|\.)classicalsource\.com$/, path: /^\/cd\//i, reason: 'cast-album-review', allSources: true },
  // theclassicreview.com/album-reviews/review-puccini-tosca-... was a tosca-off-broadway-2026 census candidate.
  // 0 theclassicreview.com URLs in reviews.json (2026-12-31).
  { host: /(^|\.)theclassicreview\.com$/, path: /^\/album-reviews\//i, reason: 'cast-album-review', allSources: true },
  // BRO-6804: sites the SERP census returned for a show that publish no review
  // of the production. Each host/path was checked against every reviews.json URL
  // (zero hits, except goldderby: its one stored review is a "-revival-reviews"
  // slug, so only the non-review shapes are named).
  { host: /(^|\.)arielpa\.nyc$/, reason: 'real-estate-blog', allSources: true },
  { host: /(^|\.)frombroadway\.com$/, reason: 'news-roundup-site', allSources: true },
  { host: /(^|\.)rockstarmedia\.com\.my$/, reason: 'news-aggregator', allSources: true },
  { host: /(^|\.)cnn\.com$/, path: /\/video\//i, reason: 'tv-video-segment', allSources: true },
  { host: /(^|\.)goldderby\.com$/, path: /^\/theater\/\d{4}\/(?!.*review)/i, reason: 'awards-news-not-review', allSources: true },
  // News about a show's reception, any host: Showbiz411's ".../gets-disappointing-opening-night-reviews" was scored
  // as a Roger Friedman review in the BRO-6872 lane replay. Matched 0 of the ~38k reviews.json URLs when added (a real
  // review's slug says "review", not that the show "gets ... reviews"; nj.com's "...-broadway-reviews" does not match).
  // A path carrying a standalone "review" token is left alone (a review, or a BWW "Review-Roundup-Critics-React" page
  // the roundup guard owns); each phrase is anchored on slug boundaries ("critics-reaction" is not "critics-react").
  { host: /./, path: /^(?!.*(?:^|[-/_])review(?:[-/_.]|$))(?:.*(?:^|[-/])(?:gets|draws|earns|receives|getting|drawing|earning|receiving|lands|garners|met-with)-(?:[a-z0-9]+-){0,3}?(?:rave|raves|mixed|disappointing|glowing|positive|negative|poor|bad|good|great|strong|tepid|lukewarm|scathing|harsh|brutal|opening-night)-(?:[a-z]+-)?reviews(?:[-/.]|$)|.*(?:^|[-/])(?:opening-night-reviews|critics-react|what-(?:the-)?critics-(?:are-)?saying)(?:[-/.]|$))/i, reason: 'reception-news-not-review', allSources: true },
  { host: /(^|\.)a2view\.com$/, path: /^\/tags?\//i, reason: 'tag-index-page', allSources: true },
  // BRO-8618: Theatre Weekly's news, photo and interview posts. The gap audit filed them as reviews before press night
  // ("First look production images released for ... Club NVRLND"); once rejected, each held the outlet's file slot and the
  // real review was refused. Its reviews are /review-<show>-at-<house>/. Named news shapes only, not "no review word": 40
  // of the 2,600 posts in its review categories (2016-2020) lack the word. Only a standalone "review" exempts (not "previews", "rave-reviews"). None of the 2,600, and 0 reviews.json rows, match.
  { host: /(^|\.)theatreweekly\.com$/, path: /^\/(?!(?:.*[-/])?review(?:[-/]|$))(?:interview-|(?:.*[-/])?(?:first-look|(?:images?|photos?|photographs?)-(?:released|revealed|unveiled)|images-reveal|(?:full|further|complete)-cast|cast-(?:announced|revealed|for)|announce[sd]?|reveal(?:s|ed)|unveil(?:s|ed)|extend(?:s|ed)|to-(?:star|premiere|transfer|open|conclude|make-(?:its|london|west-end)|play-further)|set-for-london)(?:[-/]|$))/i, reason: 'outlet-news-not-review', allSources: true },
  { host: /(^|\.)londontheatredirect\.com$/, path: /^\/(?:[a-z]{2}\/)?(?:play|musical|dance|opera|concert|comedy|experience|booking|show|event)s?\//i, reason: 'ticket-seller-product-page', allSources: true },
];

// BRO-4419: mirror the two domain-filters.js sets classifyReviewUrl() does not
// borrow (same phantom-census-gap reason as vocal.media / vocaleyes above).
// Generated from the sets so the mirror cannot drift; the parity test walks them.
const _hostRegex = (d) => new RegExp('(^|\\.)' + d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$');
for (const d of LOOKALIKE_CONTENT_FARM_DOMAINS) NAMED_NON_REVIEW_URL_PATTERNS.push({ host: _hostRegex(d), reason: 'content-farm-lookalike' });
for (const d of CENSUS_JUNK_DOMAINS) NAMED_NON_REVIEW_URL_PATTERNS.push({ host: _hostRegex(d), reason: 'census-junk-host' });

/**
 * Does this URL match one of the NAMED_NON_REVIEW_URL_PATTERNS above?
 * @param {string} url
 * @param {{allSourcesOnly?: boolean}} [opts] allSourcesOnly: only entries flagged
 *   allSources (unambiguous shapes that are non-reviews whatever wrote them)
 * @returns {string|null} the pattern's reason label, or null
 */
function namedNonReviewReason(url, opts) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (isNycTheatreReviewUrl(url)) return null;
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  for (const p of NAMED_NON_REVIEW_URL_PATTERNS) {
    if (!p.host.test(host)) continue;
    if (p.path && !p.path.test(u.pathname)) continue;
    if (opts && opts.allSourcesOnly && !p.allSources) continue;
    return p.reason;
  }
  return null;
}

/**
 * Listing pages scored as reviews (2026 data audit, S1-T0).
 *
 * URL SHAPES that are never an article, whoever discovered them: a review
 * INDEX, an aggregator/listing site's own SHOW page, a bare homepage. Found
 * live on the site: talkinbroadway.com/page/world/index.html (Talkin'
 * Broadway's review index, scored on 3 shows), londontheatrehub.co.uk/shows/
 * equus/ and /shows/heathers-the-musical/ (show pages with an "Editorial
 * Team" byline), whatsonstage.com/shows/london-theatre/west-end-theatre/
 * war-horse_1712421/ (WOS reviews live under /reviews/), broadwayworld.com/
 * shows/Grangeville-334944.html (BWW reviews live under /article/).
 *
 * HOST-SPECIFIC on purpose — a host-agnostic /shows/ rule would eat real
 * reviews: didtheylikeit.com/shows/<show>/<review-slug>/ and
 * broadwaybaby.com/shows/<slug>/<id> are genuine review URLs. Same trap as
 * the removed bare /article/ rule in NON_REVIEW_PATH_PATTERNS above.
 *
 * Kept separate from NAMED_NON_REVIEW_URL_PATTERNS: that list is a
 * discovery-time reject that review-guards.js only applies at scoring time
 * for unvetted-SERP sources (several of its entries are host-wide). Every
 * entry here is a path-scoped listing shape that is safe to exclude at
 * scoring time regardless of source, so review-guards.js's explainExclusion
 * reads it unconditionally ('listingPageUrl', escape hatch
 * listingPageUrlManualClear).
 */
const LISTING_PAGE_URL_PATTERNS = [
  // A date folder of a news site or blog (splashmags.com/2026/12, chicagotribune.com/2026/11/18): every post of that
  // day or month, never one review. Search handed these to the finders, the collector could never read a review off
  // them, and each sat in the coverage-holes row (13 files by 2026-12-31, BRO-10359). Blogger keeps a small blog's only
  // post there (a live Sweetee review), so its hosts are left out.
  { host: /./, path: /^(?:\/(?:reviews?|blog|news|archives?))?\/20\d{2}(?:\/(?:0?[1-9]|1[0-2])(?:\/(?:0?[1-9]|[12]\d|3[01]))?)?\/?$/, query: /^$/, exceptHosts: /(^|\.)blogspot\./, reason: 'date-archive-page' },
  // BRO-5925: theatre.reviews linked the Almeida's what's-on index in its
  // Triumph roundup. The shared writer treated that venue listing as a
  // critic review, leaving an unfetched stub in the live-review strand audit.
  { host: /(^|\.)almeida\.co\.uk$/, path: /^\/whats-on\/?$/i, reason: 'venue-listing-page' },
  // Discussion forums / message boards (BRO-3401). A user thread post is not a
  // critic review: theatreboard.com (ProBoards) scored a preview punter 90/Rave.
  // Host-scoped on purpose: a bare /topic/ path is also a real news topic page
  // (britannica.com/topic/...), so it is only a forum on a forum-shaped host.
  // theatreboard.co.uk is the same ProBoards forum (BRO-6909: a Dogstar
  // thread scored 77, a Stoker & Wilde thread 75).
  { host: /(^|\.)theatreboard\.(?:com|co\.uk)$/, path: /^\/(thread|board|user|forum)\b/i, reason: 'forum-thread' },
  // Ground News /article/ pages summarise other outlets' reviews; the review
  // is the original outlet's URL. 7 counted rows on 2026-11-03, none original.
  { host: /(^|\.)ground\.news$/, path: /^\/article\//i, reason: 'news-aggregator-repost' },
  // standardtopic.com /story/ pages are AI-generated summaries "from the
  // reporting listed under Coverage", not reviews (BRO-8642: one filed as an
  // Evening Standard review of The Music Man tour, byline "Standard Topic").
  { host: /(^|\.)standardtopic\.com$/, path: /^\/story\//i, reason: 'news-aggregator-repost' },
  // An outlet's rolling reviews section (/current-reviews/, /reviews/) shows
  // whatever it reviewed lately, so the stored text is someone else's show by
  // the next fetch (BRO-8642: ticketholdersla.com/current-reviews/ filed under
  // Destiny of Desire held Nacho Ate Spiderman and Unassisted Residency,
  // scored 92). Section root only: /reviews/<slug> stays a review (the any-host
  // BRO-4956 hub rule below needs a segment before the hub word). A
  // whole-corpus scan (2026-12-02) found 3 such rows, none a real review.
  // No query, or a site-search one: /reviews?id=123 could be one review.
  { host: /./, path: /^\/(?:(?:current|latest|recent|new)-)?reviews\/?$/i, query: /^$|[?&](?:q|s|search)=/i, reason: 'review-index-page' },
  { host: /(^|\.)proboards\.com$/, path: /./, reason: 'forum-thread' },
  { host: /^forum\.broadwayworld\.com$/, path: /^\/(thread|forum|newcsd)/i, reason: 'forum-thread' },
  { host: /(^|\.)balletcoforum\.com$/, path: /^\/(topic|forum)\b/i, reason: 'forum-thread' },
  { host: /(^|\.)yuku\.com$/, path: /^\/(topic|forum)\b/i, reason: 'forum-thread' },
  { host: /^forums?\./i, path: /^\/(thread|topic|t)\/\d/i, reason: 'forum-thread' },
  // Talkin' Broadway's review index pages (/page/world/index.html and any
  // other .../index.html). Its reviews are /page/<section>/<slug>.html.
  { host: /(^|\.)talkinbroadway\.com$/, path: /\/index\.html$/i, reason: 'review-index-page' },
  // BRO-9639: DC Theatre Scene /show/<slug>/ is a production listing page (no byline, "Unknown" critic).
  // audit-show-review-gap ingested one as Madama Butterfly's DC Theatre Scene review and the ensemble
  // rejected it as wrong_production. Its reviews live at /<year>/<month>/<day>/<slug>/ and /reviews/.
  { host: /(^|\.)dctheatrescene\.com$/, path: /^\/show\/[^/]+\/?$/i, reason: 'show-listing-page' },
  // London Theatre Hub /shows/<slug>/ show pages ("Editorial Team" byline).
  { host: /(^|\.)londontheatrehub\.co\.uk$/, path: /^\/shows\//i, reason: 'show-listing-page' },
  // WhatsOnStage /shows/<region>/<area>/<slug>_<id>/ show pages; reviews /reviews/.
  { host: /(^|\.)whatsonstage\.com$/, path: /^\/shows\//i, reason: 'show-listing-page' },
  // BWW /shows/<Title>-<id>.html show pages; reviews live under /article/.
  // Broader than the NAMED_NON_REVIEW_URL_PATTERNS entry above (which needs a
  // /shows/<id>/<sub-page> segment): the bare show page is a listing too.
  { host: /(^|\.)broadwayworld\.com$/, path: /^\/shows\//i, reason: 'show-listing-page' },
  // BWW regional show pages, /<market>/regional/<Title>[/...] (BRO-5166: The
  // Humanities, Chicago, ingested as an empty T2 "review"). Regional reviews
  // live under /<market>/article/ (0 of 56k scored rows on 2026-10-13 use a
  // /regional/ path).
  { host: /(^|\.)broadwayworld\.com$/, path: /^\/[^/]+\/regional\//i, reason: 'show-listing-page' },
  // BWW feature articles whose headline prefix says what they are (BRO-5958,
  // BRO-7079): a "Previews:" piece on Arias with a Twist, dated five days
  // before opening, counted as Peter Danish's review until a hand fix. BWW
  // article slugs are the headline, so the prefix survives in the path.
  // Reviews are /article/Review-... (1,027 live rows on 2026-11-07, 0 with
  // any prefix below).
  { host: /(^|\.)broadwayworld\.com$/, path: /\/article\/(?:Previews?|Interview|Photos?|Photo-Flash|Video|Exclusive-Photos|Breaking)-/i, reason: 'feature-not-review' },
  // Talkin' Broadway regional section indexes, /regional/<city>/ (BRO-5436:
  // /regional/alb/ filed as a Macbeth review). Reviews are /page/<section>/<slug>.html.
  { host: /(^|\.)talkinbroadway\.com$/, path: /^\/regional(\/[^/.]*)?\/?$/i, reason: 'review-index-page' },
  // The Times / Sunday Times recipe pages (BRO-5436: a date-stuffing recipe matched
  // a "Stuffed" SERP query and sat as a T1 empty-body gap). Never a theatre review.
  { host: /(^|\.)thetimes\.(com|co\.uk)$/, path: /^\/recipes\//i, reason: 'recipe-page' },
  // TheaterMania /shows/ show pages; reviews live under /news/review-…/.
  { host: /(^|\.)theatermania\.com$/, path: /^\/shows\//i, reason: 'show-listing-page' },
  // Vulture / New York magazine "best of" listicles (opening-night watch
  // 2026-11-30): the biweekly "best new TV, movies, books, music" To Do list
  // (/article/best-new-tv-movies-books-music-december-2-16.html) carried a
  // two-line preview blurb on A Kidman Carol and scored 74 as a T1 review.
  // Vulture theater reviews are /article/theater-review-*.html or
  // /article/<show>-review-*.html. Corpus check 2026-12-01: of 992 distinct
  // nymag/vulture URLs in review-texts, the only /article/best- ones are this
  // list and two TV/film rankings, none a review. A slug containing "review"
  // never matches.
  { host: /(^|\.)(?:vulture|nymag)\.com$/, path: /^\/article\/best-(?![^/]*review)/i, reason: 'listicle-page' },
  // Show Score catalog/show pages (its per-critic review records are captured
  // from the aggregator page itself, never cited at these paths).
  { host: /(^|\.)show-score\.com$/, path: /^\/(broadway-shows|off-broadway-shows|shows)\//i, reason: 'show-listing-page' },  // Express UK section index (BRO-4596): four Neil Norman rows carried this URL
  // and a score read off a text-pattern star. Real Express reviews sit under
  // /entertainment/theatre/<id>/<slug>, so anchor the path to the bare section.
  // /latest/theatre is the alternate section index restored after BRO-5373-s.
  { host: /(^|\.)express\.co\.uk$/, path: /^\/(?:entertainment|latest)\/theatre\/?$/i, reason: 'section-index-page' },
  // Any host (BRO-4956): a path that ENDS in a reviews/press hub segment is a
  // page collecting many critics, never one critic's review. Found scored live:
  // timcrouchtheatre.co.uk/shows-2/an-oak-tree/reviews (the playwright's quote
  // page, scored 93 as "Lyn Gardner"), letterboxd.com/film/<film>/reviews/,
  // designmynight.com/<city>/whats-on/<show>/review. Corpus check 2026-10-10: every
  // review-text file (52,663) matching this is a hub, listing or film page. Real reviews carry a slug
  // or id after the segment (/reviews/<slug>), which this never matches.
  // At least one segment before the hub word: a bare host/review is too
  // ambiguous to call (and is every test fixture's placeholder review url).
  // A paginated hub (/reviews/page/5/) is the same hub (BRO-6588: letterboxd
  // /film/a-few-good-men/reviews/page/5/ filed as a review). Corpus check
  // 2026-10-30: 0 of 35k reviews.json urls end in /<hub>/page/N.
  { host: /./, path: /\/[^/]+\/(?:reviews?|press|press-quotes|critics-say|what-the-critics-say)(?:\/page\/\d+)?\/?$/i, reason: 'review-hub-page' },
  // Cititour event listings (BRO-5166): /NYC_Events/<Title>/<id> is the
  // calendar entry (press blurb, dates, prices). Its reviews live under
  // /NYC_Broadway/ and /NYC_News/ (all 292 scored Cititour rows on 2026-10-12;
  // none on /NYC_Events/). Truly, Howard Hughes sat a month as a T2 gap on one.
  { host: /(^|\.)cititour\.com$/, path: /^\/NYC_Events\//i, reason: 'event-listing-page' },
  // Hollywood Reporter /lists/ pages are ranked listicles and explainers
  // ("everything we know" guides), never a critic review (0 scored rows on
  // 2026-10-12). An "American Horror Story" guide was ingested for The Story.
  { host: /(^|\.)hollywoodreporter\.com$/, path: /^\/lists\//i, reason: 'listicle-page' },
  // Any host (BRO-5166): "watch <title> free/online/streaming" and "where to
  // watch" guides are TV/film consumer pages, never a theater review. RSS
  // discovery attached THR's /tv/tv-news/watch-american-horror-story-...-free-
  // streaming-.../ to The Story (London). Not a THR /tv/ path rule: a real 2012
  // Scandalous review lives under /tv/tv-news/. Corpus 2026-10-12: 0 of 56k
  // scored rows match (the WSJ "...-review-a-streaming-series-..." slug does not:
  // its last segment does not start with watch-).
  // A last segment containing "review" never matches: reviews of streamed
  // theater ("watch-the-play-online-review") are real.
  { host: /./, path: /\/(?![^/]*review)(?:how-to-)?watch-[^/]*-(?:stream|streaming|online)(?:[-.][^/]*)?\/?$/i, reason: 'watch-guide-page' },
  { host: /./, path: /\/(?![^/]*review)(?:[^/]*-)?where-to-(?:watch|stream)(?:[-.][^/]*)?\/?$/i, reason: 'watch-guide-page' },
  // Blogger label search (theaterinthenow.com/search/label/Review).
  { host: /./, path: /\/search\/label\//i, reason: 'blog-label-index' },
  // Tag/category/author archives on outlets whose reviews never live there
  // (BRO-5166). They list posts: a Dublin Theatre Festival /tag/ page was
  // ingested as an empty T2 "review" of Nina (West End), and the gap audits
  // carried Deadline /tag/<show>/, Vulture and TheaterMania /tags/<show>/,
  // WhatsOnStage /tags/ and Theatre Weekly /tag/ pages as candidate reviews.
  // reviews.json 2026-10-14: 0 of 2,078 scored rows from these hosts use such
  // a path. Host-scoped: other sites do publish reviews at /tag/ urls
  // (twi-ny.com, offoffonline, whatsonoffbroadway).
  // BRO-6909: three London blogs whose reviews are dated posts. reviews.json
  // 2026-11-03: their one /tag/ row each was counted (ENO Tosca took
  // cherylmarkosky.com/tag/english-national-opera/, scored 87); 0 of their
  // other 108 rows use the path.
  { host: /(^|\.)(?:thereviewshub\.com|deadline\.com|vulture\.com|theatermania\.com|whatsonstage\.com|theatreweekly\.com|cherylmarkosky\.com|monstagigz\.com|firstnightmagazine\.com)$/, path: /^\/(?:tags?|category|author)\//i, reason: 'tag-index-page' },
  // BRO-6921: that host list grew one incident at a time (StageBuddy's
  // /tag/the-kings-critique was filed for a show still in previews, 2026-11-04),
  // so a one-segment /tag/<x>/ or /author/<x>/ archive is now a listing on ANY
  // host except exceptHosts, whose reviews do sit at /tag/<show>/ urls.
  // /category/ stays host-scoped above: some sites nest article permalinks under it.
  // Corpus 2026-11-04: /tag|author/ files on 20 hosts; every one is flagged or an
  // uncounted stub except twi-ny (2) and whatsonoffbroadway (1), the only such rows
  // of 49,326 in reviews.json. exceptHosts is a plain field so scoring-delta's
  // listingPatternsKey fingerprints it.
  { host: /./, path: /^\/tags?\/[^/]+(?:\/page\/\d+)?\/?$/i, reason: 'tag-index-page',
    exceptHosts: /(^|\.)(?:twi-ny\.com|whatsonoffbroadway\.com)$/ },
  { host: /./, path: /^\/author\/[^/]+(?:\/page\/\d+)?\/?$/i, reason: 'tag-index-page' },
  // BRO-7081: the hourly gap audit kept alerting on listing pages the SERP census
  // cited. A per-performance event page ends in its date (limelight-arts.com.au
  // /event/garry-starr-classic-penguins-2/2026-06-25/, nine of them for one show,
  // BRO-6950), and a bare /shows/<slug>/ page is a show hub (broadwayblack.com
  // /shows/midnight/, BRO-5134/BRO-6731; mirvish.com /shows/juliet). Corpus
  // 2026-11-07: 0 of reviews.json's URLs match either shape; reviews on hub hosts
  // sit one level deeper (didtheylikeit /shows/<show>/<review>/).
  { host: /./, path: /^(?![^?#]*review)[^?#]*\/events?\/[^/]+\/\d{4}-\d\d-\d\d\/?$/i, reason: 'event-listing' },
  // Registered aggregators (stagedoor.com, show-score.com, ...) are exempt: their
  // /shows/<slug> page is the citation URL an aggregator star-stub is filed under
  // (aggregator-outlet-refinement.test.mjs), so refusing it would drop exactly the
  // aggregator-cited reviews this rule exists to protect.
  { host: new RegExp(`^(?!(?:.*\\.)?(?:${[...require('./aggregator-domains').AGGREGATOR_DOMAINS].map((d) => d.replace(/\./g, '\\.')).join('|')})$)`), path: /^\/shows\/[^/]+\/?$/i, reason: 'show-hub' },
  // BRO-5629: an aggregator cited bestoftheatre's "everything you need to know"
  // explainer as Affluenza's missing review (also /everything-you-need-to-know-dogstar,
  // oldvictheatre /things-you-need-to-know-about-martin-guerre/). A slug that also
  // says "review" stays a review (kiddoadventures "review-beetlejuice-...-everything-
  // you-need-to-know-before-you-go"). Corpus 2026-11-07: 0 live reviews match.
  { host: /./, path: /^(?![^?#]*review)[^?#]*(?:^|[-/])(?:everything|things)-(?:you-)?need-to-know(?:[-/._]|$)/i, reason: 'guide-article' },
];

/**
 * Is this URL a listing page (see LISTING_PAGE_URL_PATTERNS) or a bare host?
 *
 * Bare host = empty or "/" path AND no query string. The query-string
 * condition matters: WordPress "?p=<id>" permalinks on critics' own sites
 * (susangranger.com/?p=10339, starwatchbyline.com/?p=15756 — real scored
 * reviews) have a "/" path but are articles, not homepages.
 *
 * @param {string} url
 * @returns {string|null} short reason label, or null (including unparsable input)
 */
function listingPageUrlReason(url) {
  if (typeof url !== 'string') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname.replace(/^www\./, '').toLowerCase();
  const pathname = u.pathname || '';
  for (const p of LISTING_PAGE_URL_PATTERNS) {
    if (!p.host.test(host)) continue;
    if (!p.path.test(pathname)) continue;
    if (p.query && !p.query.test(u.search)) continue;
    if (p.exceptHosts && p.exceptHosts.test(host)) continue;
    return p.reason;
  }
  if ((pathname === '' || pathname === '/') && !u.search) return 'bare-host';
  return null;
}

// Host normalization, moved VERBATIM from audit-show-review-gap.js (task
// #1073) so classifyReviewUrl and every caller share ONE implementation.
// The audit now imports these instead of carrying its own copy.

// Mirror/format subdomains that are never a distinct outlet — a publisher's AMP
// or mobile host is the same outlet as its bare domain.
// (mirror/format subdomain stripping now lives in host-suffix-lists.js's
// stripCosmeticPrefixes, so all three host-identity functions strip the same
// prefixes under the same "don't eat the publication label" guard.)
// Which suffix a host sits on comes from host-suffix-lists.js — the SHARED
// source of truth, also used by outlet-canonicalize.js (provisionalOutletIdFromHost)
// and silent-exclusion-detectors.js (normalizeHostSlug). This file used to carry
// a third literal copy whose comments read "Mirrors PROVISIONAL_BLOG_PLATFORMS
// in outlet-canonicalize.js" — and it had already fallen out of sync: it lacked
// any Blogger country mirror, so registrableHost('showshowdown.blogspot.co.id')
// returned the bare public suffix 'co.id' as if that were a registrable domain.
// Three functions that must agree cannot each keep a private list.

// Collapse a hostname to its registrable domain so section subdomains
// (theater.nytimes.com) and mirror hosts (amp.theguardian.com) look up the same
// registry entry as the bare domain. Leaves blog-platform publication subdomains
// intact so they keep their per-publication provisional identity.
function registrableHost(host) {
  if (!host || typeof host !== 'string') return host;
  const h = stripCosmeticPrefixes(host);
  if (!h) return host;
  if (platformSuffixOf(h)) return h;
  const parts = h.split('.').filter(Boolean);
  const keep = multipartSuffixOf(h) ? 3 : 2;
  return parts.length > keep ? parts.slice(-keep).join('.') : h;
}

function hostOf(u) {
  try { return registrableHost(new URL(u).hostname); }
  catch { return null; }
}

// BRO-7773: NON_REVIEW_HOST_PATTERNS holds subdomain-anchored entries
// (/^stagemag\.broadwayworld\.com$/, /^tickets\./, /^boxoffice\./,
// /^podcasts\.apple\.com$/ ...) but classifyReviewUrl only tested them against
// hostOf(), which collapses to the registrable domain, so they never matched:
// a BWW digital-program page (stagemag) was ingested as a review and sat in the
// silent-gap row with no scorable text. Test the full host (cosmetic www./amp.
// prefixes stripped) as well as the registrable one. The .org allow-list stays
// keyed on the registrable host, as before.
function nonReviewHostMatch(url) {
  let full;
  try { full = stripCosmeticPrefixes(new URL(url).hostname); } catch { return false; }
  const reg = registrableHost(full);
  if (!reg || ALLOWED_ORG_HOSTS.has(reg)) return false;
  return NON_REVIEW_HOST_PATTERNS.some(rx => rx.test(reg) || (!!full && rx.test(full)));
}

/**
 * The host a publication is registered under, for outlet-registry lookups
 * (BRO-6716). Two shared-host shapes name one publication under a host the
 * registry never lists:
 *   - Blogger country mirrors: slleiter.blogspot.co.uk is the same blog as
 *     slleiter.blogspot.com (the registry's `domain`).
 *   - Substack's shared link host: open.substack.com/pub/<name>/p/<slug> is
 *     <name>.substack.com/p/<slug>.
 * Every other URL returns hostOf(u) unchanged. Without this the gap audit
 * tagged registered outlets (Theatre's Leiter Side, New York Notebook) as
 * 'unregistered-host' and never ingested their cited reviews.
 */
function publicationHostOf(u) {
  const host = hostOf(u);
  if (!host) return host;
  const mapped = canonicalPublicationHost(u);
  return mapped ? registrableHost(mapped) : host;
}

const STATIC_ASSET_EXT_RE = /\.(css|js|json|xml|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|mp4|pdf)$/i;

/**
 * classifyReviewUrl — THE canonical "may this URL be a review candidate"
 * decision (task #1073). Composes every URL-shape policy in one place:
 * host denylist, named host+path pairs, roundup-hub shapes (write-path policy
 * via review-guards.isRoundupUrl), aggregator internal nav, static assets.
 *
 * Rejects by URL/host SHAPE only — never by "outlet not registered", so
 * unknown-but-real outlets still flow to the unknown-outlets onboarding
 * report (Codex review finding, plan W3.B).
 *
 * @param {string} url
 * @returns {{ok: boolean, reason: string|null}}
 */
function classifyReviewUrl(url) {
  if (!url || typeof url !== 'string' || !url.startsWith('http')) {
    return { ok: false, reason: 'not-http-url' };
  }
  const h = hostOf(url);
  if (!h) return { ok: false, reason: 'unparseable-url' };
  // BRO-6696: share discovery's film, book-shop and announcement policy with
  // ingest. A distinct reason lets the narrow write gate refuse these too.
  if (isNonReviewUrl(url)) return { ok: false, reason: 'non-stage-review' };
  if (nonReviewHostMatch(url)) {
    return { ok: false, reason: 'non-review-host' };
  }
  // Ticket sellers: read the WRITE PATH's list rather than keeping a parallel
  // one here. domain-filters.js TICKET_DOMAINS is what isBlockedReviewUrl uses
  // to refuse an ingest; before this, the census kept its own copy, so a host
  // added to one list still counted as a "missing review" in the other. That
  // divergence is how ticketluck.com and etickets.com became two of the
  // phantom gaps that got Disruption deleted from the 2026-08-03 newsletter.
  // One list now covers discovery AND ingest.
  //
  // Only TICKET_DOMAINS is borrowed, deliberately — domain-filters' aggregator
  // and reference sets are broader than this classifier wants (show-score.com
  // in particular must stay classifiable here, see the note above on
  // NON_REVIEW_HOST_PATTERNS).
  if (matchesDomainSet(h, TICKET_DOMAINS)) {
    return { ok: false, reason: 'ticketing-reseller' };
  }
  const named = namedNonReviewReason(url);
  if (named) return { ok: false, reason: named };
  // A site search result list (WordPress /?s=...), never one review (BRO-5374).
  try {
    const su = new URL(url);
    if ((su.pathname === '' || su.pathname === '/') && su.searchParams.has('s')) return { ok: false, reason: 'site-search-page' };
  } catch { /* unparseable handled above */ }
  // Roundup hubs/articles: same policy the write path enforces
  // (review-guards.isRoundupUrl). Lazy require: keeps this module's
  // zero-heavy-deps load contract for the S5 probe and avoids any
  // load-order cycle with review-guards.
  const { isRoundupUrl } = require('./review-guards');
  const roundup = isRoundupUrl(url);
  if (roundup && roundup.isRoundup) return { ok: false, reason: 'roundup-page' };
  // Lighting & Sound America: bare /news/story.asp with no ?ID= is the news
  // index, not a review (moved from audit-show-review-gap.js isReviewUrl).
  if (h === 'lightingandsoundamerica.com') {
    try {
      const u = new URL(url);
      if (/\/news\/story\.asp$/i.test(u.pathname) && !u.searchParams.get('ID')) {
        return { ok: false, reason: 'lsa-news-index' };
      }
    } catch { return { ok: false, reason: 'unparseable-url' }; }
  }
  // BRO-6742: Broadway Podcast Network /podcasts/<show>/<episode> pages are audio
  // episodes (interviews, post-show chats) with an auto transcript, not written
  // reviews. Show Score lists them as critic tiles; none has ever scored live
  // (0 of 8 stored files), so the gap audit kept citing them as "missing".
  if (h === 'broadwaypodcastnetwork.com') {
    try {
      if (/^\/podcasts\//i.test(new URL(url).pathname)) return { ok: false, reason: 'podcast-episode' };
    } catch { return { ok: false, reason: 'unparseable-url' }; }
  }
  // Playbill/BWW internal navigation (we want outlet URLs, not aggregator nav).
  // Also require at least 2 path segments so bare section roots like
  // playbill.com/news or broadwayworld.com/theater are rejected too (they're
  // category pages, not reviews, but the keyword regex alone matches them —
  // task #361 gap-audit finding).
  if (h === 'playbill.com' || h === 'broadwayworld.com') {
    // BRO-10262: BroadwayWorld's own Broadway reviews sit at /article/BWW-Review-<title>-<date>
    // (root path only: /<city>/article/ is another city's). Read as navigation,
    // 204 live ones looked like bad links, and link searches swapped some for other cities' articles.
    if (!/\/(review|reviews|theater|theatre|news|stage|culture|arts)/i.test(url)
        && !/broadwayworld\.com\/article\/bww-reviews?-(?!round-?up)/i.test(url)) {
      return { ok: false, reason: 'aggregator-internal-nav' };
    }
    try {
      const segments = new URL(url).pathname.split('/').filter(Boolean);
      if (segments.length < 2) return { ok: false, reason: 'aggregator-section-root' };
    } catch { return { ok: false, reason: 'unparseable-url' }; }
  }
  try {
    const p = new URL(url).pathname;
    if (NON_REVIEW_PATH_PATTERNS.some(rx => rx.test(p))) {
      return { ok: false, reason: 'non-review-path' };
    }
    if (STATIC_ASSET_EXT_RE.test(p)) return { ok: false, reason: 'static-asset' };
  } catch { return { ok: false, reason: 'unparseable-url' }; }
  return { ok: true, reason: null };
}

/**
 * BRO-10446: a booking or listing page on an outlet's own site (telegraph.co.uk/theatre/tickets/london/<show>), which the outlet
 * poller filed as a review. "review" in the address keeps it: radiotimes.com/going-out/tickets/<show>-review/ are real ones.
 */
function isBookingPageUrl(url) {
  return /^https?:\/\/[^/]+\/(?:[^?#]*\/)?tickets\//i.test(String(url)) && !/(?<!p)review/i.test(String(url));
}


/**
 * Why a URL submitted through the review form (source submit-review-form) is
 * not a review, or null. Shared by the write-path guard in
 * review-file-writer.js and validate-review-submission.js's deterministic
 * pre-filter (BRO-5065), so every page the writer refuses is also rejected,
 * with a reply, at validation.
 *
 * Deliberately narrow: the CURATED named patterns, the path-scoped
 * listing-page shapes (excluded at scoring time whatever the source, so
 * refusing them at write loses nothing) and ticket resellers. The validator
 * also runs domain-filters.js's isBlockedReviewUrl first, which is broader. classifyReviewUrl's broader
 * non-review-host / non-review-path rules would refuse real scored reviews
 * (wbur.org /news/ reviews, blogcritics.org, theaterscene.org).
 *
 * Exemptions: ugc-platform (a vocal.media "critique" by a named critic was a
 * real review, scored 64), and newyorkcitytheatre.com /reviews/NNNN, which
 * are single reviews on a ticket-selling host (burn-this-2019 Nicola Quinn);
 * its /news/reviews/ roundups and every other path stay refused.
 *
 * @param {string} url
 * @returns {string|null}
 */
/**
 * A BroadwayWorld show hub: /shows/<Title>-<numericId>.html, one path segment
 * (BRO-4270). It is the production's landing page (description, cast, ticket
 * links), never an article. LISTING_PAGE_URL_PATTERNS deliberately skips this
 * single-segment form because widening that READ-time list would re-score
 * existing files; this is used only to refuse NEW files at write time.
 * @param {string} url
 * @returns {boolean}
 */
function isBwwShowHubUrl(url) {
  try {
    const u = new URL(url);
    return /(^|\.)broadwayworld\.com$/i.test(u.hostname) && /^\/shows?\/[^/]+-\d+\.html$/i.test(u.pathname);
  } catch { return false; }
}

/**
 * BRO-7472: a BroadwayWorld or Playbill section landing page: one path
 * segment, no query (broadwayworld.com/rhode-island, /new-hampshire,
 * playbill.com/news). Opening-night discovery filed four BWW state pages as
 * reviews; the ensemble rejected each as garbage_text and the silent-gap audit
 * then reported it as a missing major-outlet review, so the daily health row
 * warned and a cloud worker was dispatched with nothing to fix. Every BWW and
 * Playbill article sits at two or more segments (/<region>/article/<slug>,
 * /article/<slug>); old single-segment BWW pages carry a query
 * (viewcolumn.cfm?colid=N) and are left alone. Not in LISTING_PAGE_URL_PATTERNS
 * (read-time, would touch scoring); used by the writer (refuse new files) and
 * the gap audit (never a gap).
 * @param {string} url
 * @returns {boolean}
 */
function isAggregatorSectionRootUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  try {
    const u = new URL(url);
    if (!/^(www\.)?(broadwayworld|playbill)\.com$/i.test(u.hostname)) return false;
    // Share-link tracking params (utm_*, fbclid, gclid) do not make a section
    // page an article; any other query (colid=, id=) does.
    for (const k of u.searchParams.keys()) {
      if (!/^(utm_[a-z_]+|fbclid|gclid|mc_cid|mc_eid)$/i.test(k)) return false;
    }
    return u.pathname.split('/').filter(Boolean).length === 1;
  } catch { return false; }
}

function submissionNonReviewReason(url) {
  if (typeof url !== 'string' || !url) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (isNycTheatreReviewUrl(url)) return null;
  const named = namedNonReviewReason(url);
  // BRO-5132: the critique exemption is vocal.media's alone; a Trustpilot or
  // festies.co.uk fan page has no named-critic form and is refused here too.
  if (named && (named !== 'ugc-platform' || !/(^|\.)vocal\.media$/i.test(u.hostname))) return named;
  // BRO-5275: the validator ran isBlockedReviewUrl first but this shared
  // decision (the writer's only submission guard) did not, so 13 files for
  // show-score, showify, broadwaylog, recast and inyougo pages, each under its
  // host slug as a new unregistered outletId, reached disk. A named ugc-platform
  // (vocal.media critique) stays exempt, as above.
  if (!named && isBlockedReviewUrl(url)) return 'blocked-domain';
  // Listing shapes only. A bare host ('/' path) is left to the read side, as
  // the writer's BRO-4596 guard does: a hash-routed SPA review or a blog
  // whose only post sits at the root would otherwise be refused outright.
  const listing = listingPageUrlReason(url);
  if (listing && listing !== 'bare-host') return listing;
  // Keep the classifier's broad host/path rules out of the submission gate.
  const reason = classifyReviewUrl(url).reason;
  return reason === 'ticketing-reseller' || reason === 'non-stage-review' ? reason : null;
}

// Outlets whose reviews carry "review" (or "critic") in the url: on these
// hosts a slug without the word, dated well before opening night, is a news
// item, first look, feature or interview (BRO-6588: twelve such pages were
// filed as A Few Good Men reviews before it opened). Measured on reviews.json
// 2026-10-30: 3 of 35,058 rows match (2010-2019 pages; the writer applies
// this to new files only, so none change).
// Deliberately host-scoped: unscoped, the same test matched 221 real reviews,
// mostly blogger preview reviews whose slugs never say "review".
const REVIEW_SLUG_OUTLET_HOSTS = new Set([
  'nytimes.com', 'vulture.com', 'variety.com', 'ew.com', 'avclub.com', 'cnn.com',
  'goldderby.com', 'hollywoodreporter.com', 'thewrap.com', 'deadline.com', 'theguardian.com',
]);
const REVIEW_SLUG_WORD = /review|critic|critique/i;

/**
 * Why a NEW review file for this url should be refused as a pre-opening news
 * page, or null (BRO-6588). All three must hold:
 *   - the host is a REVIEW_SLUG_OUTLET_HOSTS outlet and the url (path+query)
 *     never says review/critic/critique;
 *   - the page's own date fails the shared anticipatory gate
 *     (content-filters.isAnticipatoryPreviewPost: 2-day grace, 14 off-Broadway,
 *     humanReviewedEarlyPublish), and is not inside a prior run or tour leg;
 *   - that date came from the page or the caller, not the body-text regex
 *     (dateSource 'text-regex' can be a run or closing date, BRO-5090).
 * The writer calls this for every non-aggregator create, so discovery stubs
 * are refused before the collector spends a fetch on them.
 * @param {string} url
 * @param {{publishDate?: string|null, dateSource?: string|null, outletId?: string|null,
 *   show?: object|null, humanReviewedEarlyPublish?: boolean, allowEarlyDate?: boolean}} [ctx]
 * @returns {'pre-opening-non-review'|null}
 */
function preOpeningNonReviewReason(url, ctx = {}) {
  const { publishDate, dateSource, outletId, show, humanReviewedEarlyPublish, allowEarlyDate } = ctx;
  if (!publishDate || !show || !show.openingDate || allowEarlyDate === true) return null;
  if (dateSource === 'text-regex') return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  if (!REVIEW_SLUG_OUTLET_HOSTS.has(registrableHost(u.hostname.toLowerCase()))) return null;
  let slug = u.pathname + u.search;
  try { slug = decodeURIComponent(slug); } catch { /* malformed escape: test it raw */ }
  if (REVIEW_SLUG_WORD.test(slug)) return null;
  const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  if (isWithinPriorRun(publishDate, show.priorRuns) || isWithinTourLeg(publishDate, show.tourLegs)) return null;
  const verdict = require('./content-filters').isAnticipatoryPreviewPost(publishDate, show.openingDate, outletId || null, {
    humanReviewedEarlyPublish: humanReviewedEarlyPublish === true,
    category: show.category,
    // BRO-8324-STRICT: this is a page classifier (a URL with no review word on a review outlet),
    // not the review-eligibility date gate, so it keeps the 2-day rule: a preview-window interview
    // page must still be refused. previewsStartDate is deliberately not passed.
  });
  return verdict.rejected ? 'pre-opening-non-review' : null;
}

/**
 * Should the review-gap census count this URL as a candidate review at all?
 * (BRO-4190 / BRO-4540 / BRO-4583: show hubs, venue /whats-on/ pages, ticket
 * listings, interviews and features were alerting as "missing reviews".)
 *
 * classifyReviewUrl, then the listing-page shapes scoring already excludes,
 * then the write path's own refusal (domain-filters isBlockedReviewUrl): a URL
 * the ingest path will never accept can never close a gap, so counting it only
 * makes noise. Measured 2026-10-11: of 26,399 reviews.json rows, the last two
 * steps reject one (a WhatsOnStage /shows/ listing page). Kept apart from
 * classifyReviewUrl because show-score.com must stay classifiable there (see
 * the note on NON_REVIEW_HOST_PATTERNS).
 *
 * @param {string} url
 * @returns {{ok: boolean, reason: string|null}}
 */
function classifyGapCandidateUrl(url) {
  const base = classifyReviewUrl(url);
  if (!base.ok) return base;
  const listing = listingPageUrlReason(url);
  if (listing) return { ok: false, reason: listing };
  if (isBlockedReviewUrl(url)) return { ok: false, reason: 'write-path-blocked' };
  return { ok: true, reason: null };
}

/**
 * The article a WordPress image-attachment page belongs to, or null (BRO-6486).
 *
 * WordPress gives every inline photo its own page at
 * <post-url>/attachment/<image-slug>/: the photo and its caption, no review
 * text. Exeunt NYC's photo links reached gather-reviews as review urls on five
 * 2026 shows (fish, king-of-the-yees, two-girls, benjamin-button, basquiat);
 * each became an "Unknown" critic file that fetched as 0 chars
 * (garbage_content / all_tiers_timeout) beside the real, scored review. The
 * parent path IS the review, so the writers rewrite to it rather than refuse:
 * the write then merges into the real file instead of minting a dead stub.
 * 0 of 35,058 reviews.json urls contain "/attachment/" (checked 2026-10-29).
 * @param {string} url
 * @returns {string|null}
 */
function wordpressAttachmentParentUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const m = /^(\/.+?)\/attachment\/([^/]+)\/?$/i.exec(u.pathname);
  // A WordPress image slug is a word slug: no file extension, at least one
  // letter (a forum's /threads/123/attachment/456 is not one), one level only.
  if (!m || /\/attachment\//i.test(m[1] + '/') || m[2].includes('.') || !/[a-z]/i.test(m[2])) return null;
  return `${u.protocol}//${u.host}${m[1]}/`;
}

// Substack's app/profile share links (substack.com/home/post/p-<id>,
// substack.com/@<user>/p-<id>) name no publication: the host is the bare
// platform, so outlet resolution fell back to a generic "substack" outlet and
// the misattribution guard held the review out of the site (BRO-8204, issue
// #1198: a BroadGAYS review submitted as substack.com/home/post/p-218072386).
// The fetched page carries the publication's own canonical URL
// (<name>.substack.com/p/<slug> or a custom domain); ingest adopts it.
// Returns that canonical URL, or null when url is not a share link or the html
// has no usable canonical.
const SUBSTACK_SHARE_PATH_RE = /^\/(?:home\/post|@[^/]+)\/p-\d+\/?$/i;
function isSubstackShareUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  return host === 'substack.com' && SUBSTACK_SHARE_PATH_RE.test(u.pathname);
}
function substackShareCanonicalUrl(url, html) {
  if (!isSubstackShareUrl(url) || typeof html !== 'string') return null;
  const tag = html.match(/<link\s[^>]*?(?<![\w-])rel\s*=\s*["']canonical["'][^>]*>/i);
  const href = tag && tag[0].match(/(?<![\w-])href\s*=\s*["']([^"']+)["']/i);
  let c;
  try { c = new URL(href ? href[1].replace(/&amp;/g, '&') : ''); } catch { return null; }
  if (!/^https?:$/.test(c.protocol)) return null;
  const host = c.hostname.toLowerCase().replace(/^www\./, '');
  if (host === 'substack.com' || host === 'open.substack.com') return null;
  // A Substack post's own URL is always /p/<slug>, on <name>.substack.com or the
  // publication's custom domain. Anything else (a canonical pointed at some
  // other site's article) is not this post and must not re-home the review.
  if (!/^\/p\/[a-z0-9][a-z0-9-]*\/?$/i.test(c.pathname)) return null;
  return c.toString();
}

// classifyReviewUrl reasons that never occur on a scored review in the corpus
// (checked 2026-09-28). Single source for ingest-review-from-url.js's refusal AND
// the gap audit's pre-check (BRO-5500), so a refused URL is classified as an
// expected skip instead of a failed ingest.
const INGEST_REFUSED_URL_REASONS = new Set([
  'ticketing-reseller', 'ticketing-listing', 'venue-production-page',
  'production-database-listing', 'access-listings-page', 'talent-agency-credit-page',
  'institutional-press-release', 'pr-firm-press-release', 'ugc-platform',
  'non-stage-review', 'podcast-episode', 'video-feature',
]);

/** The refusal reason ingest-review-from-url.js would give this URL, or null. */
function ingestRefusalReason(url) {
  const v = classifyReviewUrl(url);
  return !v.ok && INGEST_REFUSED_URL_REASONS.has(v.reason) ? v.reason : null;
}

module.exports = {
  unwrapChallengeUrl,
  isChallengeUrl,
  publicationHostOf,
  wordpressAttachmentParentUrl,
  isSubstackShareUrl,
  substackShareCanonicalUrl,
  INGEST_REFUSED_URL_REASONS,
  ingestRefusalReason,
  isBwwShowHubUrl,
  isAggregatorSectionRootUrl,
  siteUtilityPathReason,
  offTopicSectionReason,
  classifyGapCandidateUrl,
  submissionNonReviewReason,
  REVIEW_SLUG_OUTLET_HOSTS,
  preOpeningNonReviewReason,
  NON_REVIEW_HOST_PATTERNS,
  ALLOWED_ORG_HOSTS,
  NON_REVIEW_PATH_PATTERNS,
  NAMED_NON_REVIEW_URL_PATTERNS,
  namedNonReviewReason,
  LISTING_PAGE_URL_PATTERNS,
  listingPageUrlReason,
  registrableHost,
  hostOf,
  nonReviewHostMatch,
  classifyReviewUrl,
  isBookingPageUrl,
};
