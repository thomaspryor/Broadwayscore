const { nonReviewTerm } = require('./serp-non-review-terms');
const { publishedStampToLocalDate } = require('./local-date');
const { decodeHtmlEntities } = require('./text-cleaning');
/**
 * RSS Feed Discovery for Opening Night Poller
 *
 * Checks theater-specific and entertainment RSS feeds for new reviews.
 * Theater feeds (Variety Legit, NYT Theater, Guardian Stage) are
 * topic-specific and don't need keyword filtering. Entertainment feeds
 * (THR, Deadline) need title matching.
 *
 * Supports both RSS 2.0 (<item>) and Atom (<entry>) feed formats.
 */

const https = require('https');
require('./ipv4-connections'); // BRO-6872: see that file
const http = require('http');
const { foldDiacritics } = require('./title-match');
const { isListicleHeadline } = require('./listicle-headline');
const { passesGenericTitleIdentity } = require('./generic-title-guard');
const { withinOneEdit, QUERY_NOISE_WORDS } = require('./show-search-match');

// Theater-specific feeds (narrow enough that date-window filtering is safe)
// NOTE: Guardian Stage is NOT here — it covers all performing arts globally (WE, opera, dance, regional).
// Guardian is handled by the Guardian Open Platform API in site-search-discovery.js (tag=stage/stage).
// openingWindow: true — marks feeds narrow enough to use a date window around openingDate (see
// openingWindowFeedAccepts) when openingDate is known; an identity match is always required too.
// Only Broadway-specific feeds qualify; WE feeds (even without needsFilter) must still title-match.
// trackRecoupment: true marks feeds the hourly recoupment poller
// (scripts/poll-trade-press-rss.js) reads. Only set on feeds whose host is also
// in TRUSTED_RECOUPMENT_HOSTS — see scripts/lib/trusted-recoupment-domains.js —
// since the apply-commercial-pending auto-apply gate cross-checks sourceHost.
// Exception (BRO-6167): untrustedClaimsToReview: true feeds (Broadway Journal) sit in
// BROADWAY_BUSINESS_FEEDS, never ALL_FEEDS; the poller routes their claims to a human
// instead of pending (hostGate in commercial-feed-health.js).
// Playbill's news feed (/rss/news) and Broadway News's main feed live in
// BROADWAY_BUSINESS_FEEDS below (BRO-6211); the old playbill.com/feed URL is the dead one.
// BroadwayWorld, TheaterMania and Forbes have no working feed (see
// scripts/lib/commercial-source-coverage.js EXEMPT_HOSTS); Broadway News Reviews is a
// reviews-tag feed (no recoupment news).
// reviewsOnly: true marks a feed that carries nothing but reviews (a review-tag or reviews-category feed, or an outlet
// that publishes only reviews). The opening-night lane takes a show-matched item from it as a review even when the
// headline has no review word (BRO-6872: NY Stage Review's "860: Billy Crystal brings down the house" was dropped).
const THEATER_FEEDS = [
  { url: 'https://variety.com/v/legit/feed/', outletId: 'variety', name: 'Variety Legit', openingWindow: true, market: 'broadway', trackRecoupment: true },
  // playbill.com/feed is defunct (404 as of March 2026). The live news feed is in
  // BROADWAY_BUSINESS_FEEDS (BRO-6211), recoupment poller only.
  // No `market`: NYT reviews West End and regional openings too (BRO-8125: The Lives of Others, 2026-10-29, was never read
  // because checkRSSFeeds skips a feed whose market differs from the show's). openingWindowFeedAccepts keeps identity + date window.
  { url: 'https://rss.nytimes.com/services/xml/rss/nyt/Theater.xml', outletId: 'nytimes', name: 'NYT Theater', openingWindow: true },
  // Guardian Stage removed: covers all performing arts globally, too broad for date-window filtering.
  // Use Guardian Open Platform API in site-search-discovery.js instead.
  { url: 'https://www.broadwaynews.com/tag/review/rss/', outletId: 'broadwaynews', name: 'Broadway News Reviews', needsFilter: true, market: 'broadway', reviewsOnly: true },
  { url: 'https://nystagereview.com/feed/', outletId: 'nysr', name: 'NY Stage Review', needsFilter: true, market: 'broadway', reviewsOnly: true },
  // newyorktheater.me is Jonathan Mandell's single-author blog — stamp the byline so
  // RSS hits don't land in _pending/ with criticName='Unknown'. See feedback_rss_discovery_pending_strand.md.
  { url: 'https://www.newyorktheater.me/feed/', outletId: 'nyt-theater', name: 'NY Theater', needsFilter: true, market: 'broadway', defaultCritic: 'Jonathan Mandell' },
  // Exeunt NYC (T2). The site-wide /feed/ is empty; the reviews category feed lists each review the night it posts.
  // No aggregator cited its 2026-10-22 Imaginary Invalid review and the Google News link never decoded (BRO-6872).
  { url: 'https://exeuntnyc.com/reviews/feed/', outletId: 'exeunt-magazine', name: 'Exeunt Magazine', needsFilter: true, market: 'broadway', reviewsOnly: true },
];

// West End theater feeds (verified March 2026)
const WE_THEATER_FEEDS = [
  { url: 'https://www.whatsonstage.com/feed/', outletId: 'whatsonstage', name: 'WhatsOnStage', market: 'west-end' },
  { url: 'https://www.standard.co.uk/culture/theatre/rss', outletId: 'standard', name: 'Evening Standard Theatre', needsFilter: true, market: 'west-end' },
  { url: 'https://theatreweekly.com/feed/', outletId: 'theatre-weekly', name: 'Theatre Weekly', needsFilter: true, market: 'west-end' },
  // The Stage has no RSS feed (404 as of March 2026)
  // Telegraph theatre RSS is defunct (404 as of March 2026)
  // Time Out London theatre RSS is defunct (404 as of March 2026)
  // London Theatre (londontheatre.co.uk) returns HTML, not RSS (March 2026)
  // BWW West End RSS is defunct (404 as of March 2026)
];

// Individual-critic Substack feeds (tier-3 critics publishing outside aggregator coverage).
// Substack feeds are standard RSS 2.0 — reuse parseRSSItems. These feeds always need
// title-matching: the publication covers reviews mixed with research notes, picks
// roundups, and off-topic culture posts ("Artgoing: Caravaggio..."). The existing
// non-review pattern filter + title-match guard handles both.
//
// defaultCritic: single-author publication — stamp the critic on every emitted hit
// so the review bypasses the "Unknown + rss-discovery → _pending/" routing in
// gather-reviews.js (see tests/unit/pending-strand-routing.test.mjs). Without this,
// Cote's discoveries strand in _pending/ since rebuild-all-reviews.js never reads it.
//
// To add a new Substack critic: one entry here + matching outlet-registry.json entry.
const SUBSTACK_CRITIC_FEEDS = [
  { url: 'https://davidcote1.substack.com/feed', outletId: 'cote-notices', name: 'Cote Notices', needsFilter: true, market: 'broadway', defaultCritic: 'David Cote' },
];

// General entertainment feeds (need title keyword filtering)
const ENTERTAINMENT_FEEDS = [
  // Vulture RSS is defunct (404 as of March 2026) — kept for future reference
  // { url: 'https://www.vulture.com/feed/rss/index.xml', outletId: 'vulture', name: 'Vulture', needsFilter: true },
  { url: 'https://www.hollywoodreporter.com/feed/', outletId: 'hollywood-reporter', name: 'THR', needsFilter: true, trackRecoupment: true },
  { url: 'https://deadline.com/feed/', outletId: 'deadline', name: 'Deadline', needsFilter: true, trackRecoupment: true },
  // WSJ files theater reviews under Arts & Culture; its Lifestyle feed carries cars and gadgets, and wsj.com/arts-culture
  // answers runners with 401. The Arts & Culture feed listed the A Few Good Men and Imaginary Invalid reviews (BRO-6872).
  { url: 'https://feeds.content.dowjones.io/public/rss/RSSArtsCulture', outletId: 'wsj', name: 'WSJ Arts & Culture', needsFilter: true },
  { url: 'https://www.latimes.com/entertainment-arts/rss2.0.xml', outletId: 'latimes', name: 'LA Times Entertainment', needsFilter: true },
  { url: 'https://feeds.washingtonpost.com/rss/entertainment', outletId: 'washpost', name: 'WashPost Entertainment', needsFilter: true },
  { url: 'https://www.newyorker.com/feed/culture', outletId: 'newyorker', name: 'New Yorker Culture', needsFilter: true },
  { url: 'https://www.nbcnewyork.com/entertainment/?rss=y', outletId: 'nbcny', name: 'NBC New York', needsFilter: true },
  { url: 'https://chaski.huffpost.com/us/auto/vertical/entertainment', outletId: 'huffpost', name: 'HuffPost Entertainment', needsFilter: true },
  { url: 'https://www.slantmagazine.com/feed/', outletId: 'slantmagazine', name: 'Slant Magazine', needsFilter: true },
  // Added April 2026 — verified working, expand non-SERP coverage for opening nights
  { url: 'https://nypost.com/entertainment/feed/', outletId: 'nypost', name: 'NY Post Entertainment', needsFilter: true },
  { url: 'https://www.indiewire.com/feed/', outletId: 'indiewire', name: 'IndieWire', needsFilter: true },
  { url: 'https://www.rollingstone.com/tv-movies/feed/', outletId: 'rollingstone', name: 'Rolling Stone', needsFilter: true },
];

// Broadway-business outlets that are NOT review outlets (BRO-6167). Only the
// recoupment poller reads these; review discovery (checkRSSFeeds) iterates ALL_FEEDS.
// Broadway Journal moved to Substack (posts at /p/<slug>); it quotes NY AG filings.
// BRO-6211: Playbill (trusted host) and Broadway News (not trusted, claims go to a human).
// Keep Broadway Journal first (tests read index 0). broadwaynews.com/feed/ 301s to /rss/.
const BROADWAY_BUSINESS_FEEDS = [
  { url: 'https://www.broadwayjournal.com/feed', outletId: 'broadway-journal', name: 'Broadway Journal', market: 'broadway', trackRecoupment: true, untrustedClaimsToReview: true },
  { url: 'https://playbill.com/rss/news', outletId: 'playbill', name: 'Playbill News', market: 'broadway', trackRecoupment: true },
  { url: 'https://www.broadwaynews.com/rss/', outletId: 'broadway-news', name: 'Broadway News', market: 'broadway', trackRecoupment: true, untrustedClaimsToReview: true },
];

const ALL_FEEDS = [...THEATER_FEEDS, ...WE_THEATER_FEEDS, ...SUBSTACK_CRITIC_FEEDS, ...ENTERTAINMENT_FEEDS];

// Subset consumed by scripts/poll-trade-press-rss.js (hourly recoupment poll).
const TRACK_RECOUPMENT_FEEDS = [...ALL_FEEDS, ...BROADWAY_BUSINESS_FEEDS].filter(f => f.trackRecoupment === true);

/**
 * Fetch a URL and return the body text
 */
function fetchUrl(url, timeoutMs = 10000, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const proto = url.startsWith('https') ? https : http;
    const req = proto.get(url, { headers: { 'User-Agent': 'BroadwayScorecard/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        // Location may be relative (broadwaynews.com/feed/ -> /rss/).
        if (redirectsLeft <= 0) return reject(new Error(`Too many redirects for ${url}`));
        return fetchUrl(new URL(res.headers.location, url).href, timeoutMs, redirectsLeft - 1).then(resolve).catch(reject);
      }
      if (res.statusCode !== 200) {
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

/**
 * Parse RSS 2.0 XML and extract items with title, link, pubDate.
 * Uses regex — no XML library dependency needed for simple RSS structure.
 */
function parseRSSItems(xml) {
  const items = [];
  const itemRegex = /<item[\s>]([\s\S]*?)<\/item>/gi;
  let match;
  while ((match = itemRegex.exec(xml)) !== null) {
    const itemXml = match[1];
    const title = (itemXml.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '';
    const link = (itemXml.match(/<link[^>]*>([\s\S]*?)<\/link>/) || [])[1] || '';
    // Playbill's feed has no <pubDate>, only <dc:date> (BRO-6211).
    const pubDate = (itemXml.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/) || itemXml.match(/<dc:date[^>]*>([\s\S]*?)<\/dc:date>/) || [])[1] || '';
    // <guid> may be a permalink or an opaque id; either works as a dedup key.
    // Falls back to link below.
    const guid = (itemXml.match(/<guid[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/guid>/) || [])[1] || '';
    // <description> often carries the article dek/lede — used by the recoupment
    // poller's pre-filter regex so a title like "Hamilton hits milestone" still
    // qualifies if the dek says "recouped".
    const description = (itemXml.match(/<description[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/) || [])[1] || '';
    // <dc:creator> is the byline on NYT/Variety items (BRO-4435: the NYT
    // Degenerates review came in as nytimes--unknown.json while the feed said Helen Shaw).
    // One element per author on multi-author WordPress feeds: keep only a sole creator.
    const creators = [...itemXml.matchAll(/<dc:creator[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/dc:creator>/g)].map(m => m[1]);
    const creator = creators.length === 1 ? creators[0] : '';
    if (title && link) {
      const linkTrim = link.trim();
      items.push({
        title: decodeHtmlEntities(title.trim()),
        link: linkTrim,
        pubDate: pubDate.trim() ? new Date(pubDate.trim()) : null,
        guid: (guid.trim() || linkTrim),
        description: decodeHtmlEntities(description.trim()),
        creator: decodeHtmlEntities(creator.trim()),
      });
    }
  }
  return items;
}

/**
 * Parse Atom XML and extract entries with title, link, updated/published.
 * Handles <link href="..."/> (self-closing) and <link>text</link> formats.
 */
function parseAtomItems(xml) {
  const items = [];
  const entryRegex = /<entry[\s>]([\s\S]*?)<\/entry>/gi;
  let match;
  while ((match = entryRegex.exec(xml)) !== null) {
    const entryXml = match[1];
    const title = (entryXml.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || '';
    // Atom links: <link href="URL"/> or <link rel="alternate" href="URL"/>
    const linkHref = (entryXml.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/) || [])[1]
      || (entryXml.match(/<link[^>]*href=["']([^"']+)["']/) || [])[1] || '';
    const dateStr = (entryXml.match(/<updated[^>]*>([\s\S]*?)<\/updated>/) || [])[1]
      || (entryXml.match(/<published[^>]*>([\s\S]*?)<\/published>/) || [])[1] || '';
    // Atom: <id> is the canonical permalink/identifier.
    const id = (entryXml.match(/<id[^>]*>([\s\S]*?)<\/id>/) || [])[1] || '';
    // Atom: <summary> or <content> carries the body excerpt.
    const summary = (entryXml.match(/<summary[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/summary>/) || [])[1]
      || (entryXml.match(/<content[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/content>/) || [])[1] || '';
    if (title && linkHref) {
      const linkTrim = linkHref.trim();
      items.push({
        title: decodeHtmlEntities(title.trim()),
        link: linkTrim,
        pubDate: dateStr.trim() ? new Date(dateStr.trim()) : null,
        guid: (id.trim() || linkTrim),
        description: decodeHtmlEntities(summary.trim()),
      });
    }
  }
  return items;
}

/**
 * Auto-detect feed format and parse accordingly.
 * Handles RSS 2.0 (<rss>/<item>) and Atom (<feed>/<entry>).
 */
function parseFeedItems(xml) {
  if (xml.includes('<feed') && xml.includes('<entry')) {
    return parseAtomItems(xml);
  }
  return parseRSSItems(xml);
}

// One-typo tolerance (opts.fuzzy, BRO-4001): BroadwayWorld headlined and
// slugged its Catarina review "CATERINA", and every word-match channel dropped
// it. Deliberately narrow, since loose fuzzy title matching once filed 27
// wrong-show archives (roadmap): opt-in per caller, titles of 3+ significant
// words, at most ONE word matched at edit distance 1, that word 7+ letters and
// never a generic title word ("musical" vs a "/musicals/" path segment).
const FUZZY_MIN_WORD_LEN = 7;
const FUZZY_MIN_TITLE_WORDS = 3;
const CONTRACTED_N_RE = /(?:^|\s)['\u2018\u2019]?n['\u2018\u2019](?:\s|$)|(?:^|\s)['\u2018\u2019]n(?:\s|$)/i;

/**
 * BRO-5627: identity for an article + one-word title ("The Ask", "The
 * Outsiders"). Pure; titleMatchesShow is the only caller.
 * @param {string} itemTitle raw headline
 * @param {string[]} itemForms titleMatchesShow's normalized headline forms
 * @param {string} phrase normalized full show title ("the ask")
 * @param {string} word the single significant word ("ask")
 */
function singleWordTitleIdentity(itemTitle, itemForms, phrase, word) {
  const escRe = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Same boundary set as titleMatchesShow's wordMatch ("'The Visit.'" ends in a quote).
  const phraseRe = new RegExp('(?:^|[\\s\\-/.\'"_])' + escRe(phrase) + '(?:$|[\\s\\-/.\'"_])');
  if (itemForms.some(h => phraseRe.test(h))) return true;
  const esc = escRe(word);
  const raw = foldDiacritics(String(itemTitle || '')).toLowerCase()
    .replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[\u201C\u201D]/g, '"');
  if (new RegExp(`(?:^|[^a-z0-9])['"]${esc}[.,!?:;]?['"](?:[^a-z0-9]|$)`).test(raw)) return true;
  // Headline led by the title word ("Story: what a newsroom does...").
  if (new RegExp(`^\\s*${esc}\\s*[:|]`).test(raw)) return true;
  const besideReview = new RegExp(`(?:^| )reviews? (?:of )?${esc}(?: |$)|(?:^| )${esc} (?:theater |theatre )?reviews?(?: |$)`);
  if (itemForms.some(h => besideReview.test(h))) return true;
  // Theatre context beside the word ("Outsiders musical wins Tony", "Notebook
  // musical opens on Broadway"): a careers or advice column has none.
  // BRO-7077: the cue must sit beside the word, or the word must lead the
  // headline as its subject. A cue elsewhere let a verb through: "Broadway
  // producers ask Congress for tax relief" matched The Ask.
  const CUE = '(?:broadway|off broadway|musical|tony|tonys|revival|playwright|theater|theatre)';
  // A cue compound ("Tony-winning Outsiders", "Broadway-bound Notebook") and "cast of
  // <word>" also sit beside it (ship-check P2: those headlines matched on main).
  const LEAD_CUE = `(?:${CUE}(?:[ -](?:winning|nominated|bound|award[ -]winning))?|cast of)`;
  const beside = new RegExp(`(?:^| )${LEAD_CUE} ${esc}(?: |$)|(?:^| )${esc} ${CUE}(?: |$)`);
  const theatreCue = new RegExp(`(?:^| )${CUE}(?: |$)`);
  const leads = new RegExp(`^\\s*${esc}(?: |$)`);
  return itemForms.some(h => beside.test(h) || (leads.test(h) && theatreCue.test(h)));
}

// BRO-7739 / BRO-7778: main-title rules live in show-names.js (one show identity for every matcher). mainTitleOf
// now splits colon and dash subtitles too; a colon/dash main title needs a review cue in the headline (below).
const { mainTitleSplit, mainTitleIsUnique, pressAkaForTitle, showNames, sigWords: nameSigWords, normTitle, otherProductionCue, billedTitleOtherProductionCue, slugOtherStagingCue, urlNamesOtherArticle } = require('./show-names');
function mainTitleOf(showTitle) {
  const s = mainTitleSplit(showTitle);
  return s ? s.main : null;
}


/**
 * BRO-7778: does a headline (or slug text) name a show by one of its press titles (shows.json akaTitles)? Matched
 * like the billed title. A one-significant-word aka ("Sacrifices") also needs single-word identity: quoted, beside
 * "review", or leading the headline.
 */
function akaTitleMatches(itemTitle, aka, opts, showTitle) {
  const sw = nameSigWords(aka);
  if (!sw.length) return false;
  const inner = { ...opts, mainTitle: false, akaTitles: [] };
  if (!titleMatchesFullShowTitle(itemTitle, aka, inner)) return false;
  // A press title is shared with other productions and the film: reject a headline that points at one (the near-miss
  // alert still fires on it). Calgary Herald "Review: Rosebud's It's A Wonderful Life" (2026-11-18 dry run).
  if (otherProductionCue(itemTitle, aka, { title: showTitle })) return false;
  if (sw.length > 1) return true;
  const norm = (t, keep) => {
    const v = foldDiacritics(String(t || '')).toLowerCase().replace(/[\u2018\u2019\u02BC]/g, "'")
      .replace(/[-\u2010-\u2015]/g, ' ').replace(/[^a-z0-9' ]/g, '').replace(/\s+/g, ' ').trim();
    return keep ? v : v.replace(/'/g, '');
  };
  const forms = [...new Set([norm(itemTitle, true), norm(itemTitle, false)])];
  return singleWordTitleIdentity(itemTitle, forms, norm(aka, false), sw[0]);
}

/**
 * Check if a title likely contains a review for the given show.
 * Matches show title words (ignoring articles) against RSS item title, then the show's press titles (BRO-7778).
 * @param {{fuzzy?: boolean, mainTitle?: boolean, allShowTitles?: string[], akaTitles?: string[], pressNames?: boolean}} [opts]
 *   fuzzy: allow one typo'd word (see above).
 *   akaTitles: the show's press titles. Omitted: read from the loaded shows.json (show-names pressAkaForTitle), so an
 *   aka added in data reaches every caller that only passes show.title. pressNames:false turns that lookup off.
 *   mainTitle (BRO-7739, opt-in, needs allShowTitles): a subtitled show also matches on its unique main title (a
 *   colon/dash one only beside a review cue). Off by default: first-match callers (poll-trade-press-rss) must not let
 *   a near match on one show beat an exact match on another.
 */
function titleMatchesShow(itemTitle, showTitle, opts = {}) {
  // BRO-7785: a licensed title is staged everywhere, so a headline naming another staging ("... at Stages Houston",
  // "Ross Valley Players' ...") is refused whichever name matched; the lane's near-miss alert still reports it.
  if (titleMatchesFullShowTitle(itemTitle, showTitle, opts)) return !headlineNamesOtherStaging(itemTitle, showTitle, opts);
  // BRO-7778: the other names come from show-names.js showNames, the one show identity every matcher shares: press
  // titles (akaTitles: opts.akaTitles, else the loaded show list) and, with opts.mainTitle, the unique main title.
  const akas = Array.isArray(opts.akaTitles) ? opts.akaTitles : (opts.pressNames === false ? [] : pressAkaForTitle(showTitle));
  const names = showNames({ title: showTitle, akaTitles: akas }, opts.mainTitle ? opts.allShowTitles : null);
  if (names.some((n) => n.kind === 'aka' && akaTitleMatches(itemTitle, n.name, opts, showTitle))) return true;
  const split = names.find((n) => n.kind === 'main');
  if (!split) return false;
  const main = split.name;
  // The main title must appear as one contiguous phrase, not just as scattered words
  // ("Man Group earnings beat as Blue chips rally" holds all three words of Blue Man Group).
  const fold = t => foldDiacritics(String(t || '')).toLowerCase().replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[-\u2010-\u2015]/g, ' ').replace(/[^a-z0-9' ]/g, ' ').replace(/\s+/g, ' ').trim();
  const phrase = fold(main).replace(/'/g, '');
  if (!phrase) return false;
  // Two readings of the headline: possessive dropped ("Blue Man Group's" -> "blue man group") and apostrophe dropped
  // ("It's a Wonderful Life" -> "its a wonderful life": the main title itself can hold an apostrophe).
  const f = fold(itemTitle);
  const hays = [' ' + f.replace(/'s\b/g, '').replace(/'/g, '') + ' ', ' ' + f.replace(/'/g, '') + ' '];
  // "Blue Man Group's" headline, or the slug "blue-man-groups" (the slug strips the apostrophe): optional s on the last word.
  // A 2+ word contiguous phrase is stronger identity than the word-bag matcher, so no second pass.
  if (!hays.some((hay) => hay.includes(' ' + phrase + ' ') || hay.includes(' ' + phrase + 's '))) return false;
  return !billedTitleOtherProductionCue(itemTitle, main, showTitle, { main: true });
}

/**
 * BRO-7785: does a feed or index item (headline + link) name this show? The headline or the slug must; a headline that
 * names another staging of the title refuses the item even when its slug matches (a lower-case slug hides the cue).
 */
function lastSlugSegment(url) {
  try { return new URL(url).pathname.split('/').filter(Boolean).pop() || ''; } catch { return ''; }
}
function itemNamesShow(title, url, showTitle, opts = {}) {
  // A review URL that names this show and no other staging outweighs a company named in the headline, which is as often
  // the show's own ("Tectonic Theater Project's 'Here There Are Blueberries'" at .../here-there-are-blueberries-review).
  if (url && /review/i.test(url) && urlSlugMatchesShow(url, showTitle, opts) && !slugOtherStagingCue(url, showTitle)
    && !require('./show-names').urlNamesOtherArticle(url, showTitle) && /review/i.test(lastSlugSegment(url))) return true;
  if (title && headlineNamesOtherStaging(title, showTitle, opts)) return false;
  // The URL can name what the headline does not: another staging ("...-at-stages-houston") or a news story whose slug
  // holds only part of the title and cast names (vulture.com/article/its-a-wonderful-life-broadway-lisa-rinna.html).
  // A headline that calls itself a review of a name of this show outweighs a news-shaped slug (second-opinion review:
  // "Review: It's A Wonderful Life: A Live Radio Play, with Megan Hilty" at .../its-a-wonderful-life-hilty-rannells.html).
  // So does a headline naming this show and its own house ("It's a Wonderful Life: A Live Radio Play (Broadhurst Theatre)").
  const reviewHeadline = titleMatchesShow(title || '', showTitle, opts)
    && (/\breview/i.test(title) || require('./show-names').textNamesOwnVenue(title, showTitle));
  if (url && (reviewHeadline ? slugOtherStagingCue(url, showTitle) : urlNamesOtherArticle(url, showTitle))) return false;
  if (reviewHeadline) return true;
  return titleMatchesShow(title || '', showTitle, opts) || urlSlugMatchesShow(url, showTitle, opts);
}
/**
 * The headline names the show by one of its names (billed, main before a subtitle, press titles) and points at another
 * staging next to that name. The word-bag billed match can hold the title only as a shorter name ("Irish Rep's radio
 * play adaptation of 'It's a Wonderful Life'"), so every name is tried.
 */
function headlineNamesOtherStaging(title, showTitle, opts = {}) {
  if (require('./show-names').wrongStagingGuardOff()) return false;
  if (!title || !showTitle) return false;
  const names = [showTitle, ...[mainTitleOf(showTitle)].filter(Boolean),
    ...(Array.isArray(opts.akaTitles) ? opts.akaTitles : (opts.pressNames === false ? [] : pressAkaForTitle(showTitle)))];
  return names.some((n) => titleMatchesFullShowTitle(title, n, { ...opts, mainTitle: false, akaTitles: [] })
    && !!billedTitleOtherProductionCue(title, n, showTitle, { main: n !== showTitle }));
}

function titleMatchesFullShowTitle(itemTitle, showTitle, opts = {}) {
  // Strip articles and punctuation, get significant words.
  // foldDiacritics runs BEFORE the [^a-z0-9' ] filter: without it "Misérables"
  // loses the é entirely and tokenizes to "misrables", which matches nothing.
  // See title-match.js foldDiacritics (task #648).
  // Hyphens/dashes become spaces BEFORE the strip (BRO-4185): deleting them
  // turned "Deep-Heat Rivalry" into "deepheat rivalry", so "deep" and "heat"
  // never matched and Theatre Weekly's review was dropped. Curly quotes fold
  // to ASCII here too — the old class ['\u0027\u0027'] held two plain
  // apostrophes (cloud-memory/feedback_rss_discovery_curly_apostrophe_bug.md).
  // Apostrophes: show words drop them ("Night's" -> nights) and the item is
  // read both ways, apostrophe kept (a word boundary, so "Hadestown's" still
  // holds "hadestown") and dropped (so "Nights Dream" / "disneys" hold the
  // show word). Dropping them on the item side alone lost every possessive
  // headline (BRO-5261 retro-review, ship-check).
  const normalizeKeep = t => foldDiacritics(String(t || '')).toLowerCase()
    .replace(/[\u2018\u2019\u02BC]/g, "'")
    .replace(/[-\u2010-\u2015]/g, ' ')
    .replace(/[^a-z0-9' ]/g, '').replace(/\s+/g, ' ').trim();
  const normalize = t => normalizeKeep(t).replace(/'/g, '');
  const showWords = normalize(showTitle)
    .split(/\s+/)
    .filter(w => !['the', 'a', 'an', 'of', 'and', 'in', 'at', 'on', 'to', 'for'].includes(w))
    // "Rock 'n' Roll": the 'n' is a word of the title (it kept "rock and roll"
    // headlines from matching before apostrophes were folded), so keep it.
    .filter(w => w.length > 1 || (w === 'n' && CONTRACTED_N_RE.test(String(showTitle || ''))));

  if (showWords.length === 0) return false;
  // BRO-2760: "The Story"-style titles need the article+word phrase, not a lone word.
  if (!passesGenericTitleIdentity(itemTitle, showTitle)) return false;

  const itemForms = [...new Set([normalizeKeep(itemTitle), normalize(itemTitle)])];
  // BRO-5627: article + one word ("The Ask"): the lone word is not identity —
  // a WSJ careers column "How to Ask Colleagues..." was filed as a review of
  // The Ask. Require the whole title as a phrase, the word in quotes, or the
  // word beside "review". Bare one-word titles ("Wicked") and titles whose
  // other words are merely short ("The King and I", "Avenue Q") are unaffected.
  const titleTokens = normalize(showTitle).split(' ');
  if (titleTokens.length === 2 && ['the', 'a', 'an'].includes(titleTokens[0]) && showWords.length === 1
      && !singleWordTitleIdentity(itemTitle, itemForms, titleTokens.join(' '), showWords[0])) return false;
  // Word-boundary match: prevents "tru" matching "trump" or "bug" matching "debug".
  // Boundaries: start/end of string, space, hyphen, slash, period, quote, underscore.
  const wordMatch = (haystack, word) => {
    const escaped = word.replace(/[.*+?${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[\\s\\-/.\'"_])' + escaped + '(?:$|[\\s\\-/.\'"_])', 'i').test(haystack);
  };
  // A title whose significant words are one repeated word ("Man to Man") has
  // no distinctive token: splitting compounds made "Spider-Man" headlines
  // match it (BRO-4185 live probe). Require the whole title as a phrase.
  if (new Set(showWords).size === 1 && showWords.length > 1) {
    return itemForms.some(h => wordMatch(h, normalize(showTitle)));
  }

  // All significant show words must appear in the item title
  const missed = showWords.filter(w => !itemForms.some(h => wordMatch(h, w)));
  const needed = Math.ceil(showWords.length * 0.8);
  // Require at least 80% of words to match (handles subtitles, alternate names)
  if (showWords.length - missed.length >= needed) return true;
  if (!opts.fuzzy || showWords.length < FUZZY_MIN_TITLE_WORDS || showWords.length - missed.length + 1 < needed) return false;
  const itemTokens = itemForms.join(' ').split(/[\s\-/._"']+/).filter(Boolean);
  return missed.some(w => w.length >= FUZZY_MIN_WORD_LEN && !QUERY_NOISE_WORDS.has(w)
    && itemTokens.some(t => !QUERY_NOISE_WORDS.has(t) && withinOneEdit(w, t)));
}

/**
 * Check if a URL's path slug mentions the show (task #1073). Used as the
 * identity fallback for openingWindow feeds whose RSS titles are stylized
 * ("Review: A Heated Rivalry, but Short-Lived") while the URL slug carries
 * the title (/theater/the-pass-review.html). Converts slug separators to
 * spaces and reuses titleMatchesShow's word-boundary matching.
 */
function urlSlugMatchesShow(url, showTitle, opts = {}) {
  if (!url) return false;
  let pathname;
  try { pathname = new URL(url).pathname; } catch { return false; }
  const slugText = pathname.replace(/\.[a-z0-9]+$/i, '').replace(/[-_/]+/g, ' ');
  const normalize = t => String(t || '').toLowerCase().replace(/[\u2018\u2019']/g, '').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const significantWords = normalize(showTitle).split(' ')
    .filter(w => !['the', 'a', 'an', 'of', 'and', 'in', 'at', 'on', 'to', 'for'].includes(w))
    .filter(w => w.length > 1);
  // Single-significant-word titles ("The Pass", "The Vessel"): a lone common
  // token anywhere in a slug is not identity — "celebrity-sex-pass-review"
  // would match The Pass (Codex ship-check finding). Require the FULL title
  // (articles included) as a contiguous phrase in the slug instead:
  // "the-pass-review-..." → "the pass review" contains "the pass" ✓;
  // "...celebrity-sex-pass-review..." has "sex pass", not "the pass" ✗.
  if (significantWords.length <= 1) {
    const phrase = normalize(showTitle);
    if (!phrase) return false;
    // BRO-6321: bare generic titles ("Baby") need more than the word in the slug.
    if (passesGenericTitleIdentity(url, showTitle) && (' ' + normalize(slugText) + ' ').includes(' ' + phrase + ' ')) return true;
    // BRO-7778: the show's press titles (akaTitles) still count for a one-word billed title.
    const akas = Array.isArray(opts.akaTitles) ? opts.akaTitles : (opts.pressNames === false ? [] : pressAkaForTitle(showTitle));
    return akas.some((a) => typeof a === 'string' && normTitle(a) !== normTitle(showTitle) && akaTitleMatches(slugText, a, opts, showTitle));
  }
  return titleMatchesShow(slugText, showTitle, opts);
}

/**
 * Check if an item was published within the lookback window
 */
function isRecent(pubDate, maxHoursAgo = 48) {
  if (!pubDate || isNaN(pubDate.getTime())) return true; // No date = include it
  const hoursAgo = (Date.now() - pubDate.getTime()) / (1000 * 60 * 60);
  return hoursAgo <= maxHoursAgo;
}

/**
 * Check if an item was published within [-windowDays, +postWindowDays] calendar days
 * of the show's opening date (postWindowDays defaults to windowDays).
 * Compares UTC calendar days, so time of day never pushes an item out: a review
 * posted 09:00 UTC two days after opening counts as day +2 (BRO-4435).
 * Returns true if no openingDate or invalid pubDate (fail-open).
 */
function isWithinOpeningWindow(pubDate, openingDate, windowDays = 2, postWindowDays = windowDays) {
  if (!openingDate || !pubDate || isNaN(pubDate.getTime())) return true;
  const opening = new Date(openingDate);
  if (isNaN(opening.getTime())) return true;
  const DAY_MS = 1000 * 60 * 60 * 24;
  const pubDay = Math.floor(pubDate.getTime() / DAY_MS);
  const openDay = Math.floor(opening.getTime() / DAY_MS);
  const diffDays = pubDay - openDay;
  return diffDays >= -windowDays && diffDays <= postWindowDays;
}

// Days before/after opening an openingWindow-feed item may be published.
// Post-opening is wider because the NYT often posts Off-Broadway reviews 2-3
// days after opening (Degenerates, BRO-4435). Beyond REVIEW_FREE_POST_DAYS the
// item must also look like a review, with a headline-based NYT exception that
// screens out common news headlines.
const OPENING_WINDOW_PRE_DAYS = 2;
const OPENING_WINDOW_POST_DAYS = 7;
const REVIEW_FREE_POST_DAYS = 2;

/**
 * Decide whether an openingWindow-feed item (NYT Theater, Variety Legit) belongs to a show.
 * The window used to REPLACE title matching entirely, which attributed every
 * theater-section article published near an opening to that show: 8 NYT
 * obituaries/news items landed in _pending/the-vessel-off-broadway-2026 and an
 * Oh Mary piece in _pending/the-pass-off-broadway-2026 (2026-08-05, task #1073).
 * The date window is an ADDITIONAL signal, never a substitute for identity: the
 * item's title OR URL slug must mention the show. titleMatchesShow is word-boundary +
 * diacritic-folded, so short titles ("The Pass") match safely.
 */
// BRO-7778: the old poller (opening-night-poller Layer 2, post-lane sweeps) matches like the lane: press titles
// (akaTitles, by default) and the unique main title before a subtitle. Each checkRSSFeeds call is for one show, so the
// first-match concern behind mainTitle's opt-in (poll-trade-press-rss) does not apply here.
function pollerMatchOpts() {
  return { mainTitle: true, allShowTitles: require('./show-names').registryShowTitles() };
}

function openingWindowFeedAccepts(item, showTitle, openingDate, outletId = null) {
  if (!isWithinOpeningWindow(item.pubDate, openingDate, OPENING_WINDOW_PRE_DAYS, OPENING_WINDOW_POST_DAYS)) return false;
  const mo = pollerMatchOpts();
  if (!itemNamesShow(item.title, item.link, showTitle, mo)) return false;
  // BRO-8597: a culture guide naming the show is not a review, inside the window or out.
  if (isListicleHeadline(item.title, showTitle)) return false;
  if (!isWithinOpeningWindow(item.pubDate, openingDate, OPENING_WINDOW_PRE_DAYS, REVIEW_FREE_POST_DAYS)) {
    if (outletId === 'nytimes' && require('./outlet-listing-helpers').headlineLooksLikeNews(item.title)) return false;
    // The NYT Theater feed also publishes reviews without a review label. Limit
    // this fallback to a headline naming the show, and screen out news.
    if (outletId === 'nytimes' && titleMatchesShow(item.title, showTitle, mo)) return true;
    return /review/i.test(`${item.title || ''} ${item.link || ''}`);
  }
  return true;
}

/**
 * Return a feed item's byline when it names exactly one person, else null.
 * Multi-author ("A and B", "A, B") or non-name creators are left for the
 * text collector, which reads the byline from the page.
 */
function singleBylineName(creator) {
  const name = String(creator || '').replace(/^by\s+/i, '').trim();
  if (!name || /,|&|\band\b/i.test(name)) return null;
  if (/\b(staff|press|reporter|contributor|editors?|wire|associated|desk|team)\b/i.test(name)) return null;
  const words = name.split(/\s+/);
  if (words.length < 2 || words.length > 4) return null;
  if (!words.every(w => /^[\p{Lu}][\p{L}'.-]*$/u.test(w))) return null;
  return name;
}

/** A feed restricted to one market (feed.market) is skipped for shows of another; an unrestricted feed is read for all. */
function feedAppliesToMarket(feed, market) {
  return !(market && feed && feed.market && feed.market !== market);
}

/**
 * Check all RSS feeds for reviews of a show.
 *
 * @param {string} showTitle - The show title to search for
 * @param {Object} options
 * @param {number} options.maxHoursAgo - How far back to look (default 48h)
 * @param {Set} options.knownUrls - URLs already discovered (skip these)
 * @param {boolean} options.verbose - Log progress
 * @param {string} options.openingDate - Show's opening date (YYYY-MM-DD). When provided,
 *   openingWindow feeds use openingWindowFeedAccepts (date window + identity match).
 *   Entertainment feeds always use title matching regardless of this option.
 * @returns {Promise<Array<{url: string, outletId: string, source: string}>>}
 */
async function checkRSSFeeds(showTitle, options = {}) {
  const { maxHoursAgo = 48, knownUrls = new Set(), verbose = false, openingDate = null, market = null, outletFilter = null } = options;
  const results = [];

  for (const feed of ALL_FEEDS) {
    // Skip feeds restricted to a different market
    if (!feedAppliesToMarket(feed, market)) continue;
    // Skip feeds not in the outlet filter (when provided)
    if (outletFilter && !outletFilter.includes(feed.outletId)) continue;
    try {
      const xml = await fetchUrl(feed.url);
      const items = parseFeedItems(xml);

      let feedResults = 0;
      for (const item of items) {
        // Skip old items
        if (!isRecent(item.pubDate, maxHoursAgo)) continue;

        // Skip already-known URLs
        if (knownUrls.has(item.link)) continue;

        if (feed.needsFilter) {
          // Entertainment feeds (THR, Deadline): always title-match — they cover everything
          if (!titleMatchesShow(item.title, showTitle, pollerMatchOpts())) continue;
        } else if (feed.openingWindow && openingDate) {
          // Narrow Broadway-specific feeds (NYT Theater, Variety Legit): date window AND
          // identity match (task #1073), see openingWindowFeedAccepts.
          if (!openingWindowFeedAccepts(item, showTitle, openingDate, feed.outletId)) continue;
        } else {
          // All other feeds (WE feeds, Broadway feeds without openingDate): title-match
          if (!titleMatchesShow(item.title, showTitle, pollerMatchOpts())) continue;
        }

        // Reject non-review content: interviews, box office, cast news, photos, prep essays, roundups.
        // Normalize curly apostrophes (U+2019) → straight so "Critic's Picks" (curly) matches
        // the straight-apostrophe pattern below. Substack + NYT titles routinely use U+2019.
        const titleLower = item.title.toLowerCase().replace(/['\u2018\u2019]/g, "'");
        // Shared words first (it knows London Box Office is a name, BRO-9879), then headline-only ones.
        if (nonReviewTerm({ title: titleLower, showTitle })) continue;
        const nonReviewPatterns = ['begins previews', 'full cast', 'meet the cast',
          'tickets on sale', 'rush policy',
          'research notes', "critic's picks", 'critics picks'];
        if (nonReviewPatterns.some(t => titleLower.includes(t))) continue;
        // BRO-8597: culture guides and counted lists, on every feed (the opening-window
        // path checks it too).
        if (isListicleHeadline(item.title, showTitle)) continue;

        // Check for review-like keywords in title (applied to all feeds)
        const isReviewLike = titleLower.includes('review') ||
          titleLower.includes('critic') ||
          titleMatchesShow(item.title, showTitle);

        if (isReviewLike || !feed.needsFilter) {
          const hit = {
            url: item.link,
            outletId: feed.outletId,
            outlet: feed.name,
            title: item.title,
            publishDate: item.pubDate ? publishedStampToLocalDate(item.pubDate, item.link) : null,
            source: 'rss-discovery',
          };
          // Stamp critic on single-author feeds (Substack critics). Prevents the
          // Unknown+rss-discovery → _pending/ strand that rebuild-all-reviews
          // never re-reads. See tests/unit/pending-strand-routing.test.mjs.
          if (feed.defaultCritic) hit.criticName = feed.defaultCritic;
          // RSS bylines are untrusted (review-guards VERIFIED_DISCOVERY_SOURCES), so only
          // stamp items that say they are reviews; the rest keep the _pending replay path.
          else if (/review/i.test(`${item.title} ${item.link}`) && singleBylineName(item.creator)) {
            hit.criticName = singleBylineName(item.creator);
          }
          results.push(hit);
          feedResults++;
          if (verbose) {
            console.log(`    RSS [${feed.name}]: ${item.title}`);
          }
        }
      }

      // Sanity check: if a single feed returns many items, it may indicate date window is too broad
      if (feedResults > 20 && verbose) {
        console.warn(`    RSS [${feed.name}]: WARNING — ${feedResults} items returned (possible over-broad match)`);
      }
    } catch (err) {
      if (verbose) {
        console.log(`    RSS [${feed.name}]: ${err.message}`);
      }
      // Feed errors are non-fatal — other layers will catch missed reviews
    }
  }

  return results;
}

/**
 * True when a stored rss-discovery stub still passes the CURRENT identity rule:
 * its headline (title / articleTitle) or its url slug names the show. Every rss
 * admission path needs one of these (checkRSSFeeds), so a stub that fails was
 * filed under an older, looser rule. Shared by sweep-rss-pending-junk.js and
 * replay-pending-bylines.js (BRO-7078) so the rule lives in one place.
 */
function rssStubIdentityOk(stub, showTitle) {
  if (!stub || !showTitle) return true;
  return Boolean((stub.title && titleMatchesShow(stub.title, showTitle))
    || (stub.articleTitle && titleMatchesShow(stub.articleTitle, showTitle))
    || urlSlugMatchesShow(stub.url, showTitle));
}

module.exports = { feedAppliesToMarket, rssStubIdentityOk, checkRSSFeeds, ALL_FEEDS, BROADWAY_BUSINESS_FEEDS, SUBSTACK_CRITIC_FEEDS, TRACK_RECOUPMENT_FEEDS, titleMatchesShow, urlSlugMatchesShow, itemNamesShow, headlineNamesOtherStaging, mainTitleOf, mainTitleIsUnique, isWithinOpeningWindow, openingWindowFeedAccepts, singleBylineName, parseRSSItems, parseAtomItems, parseFeedItems, fetchUrl };
