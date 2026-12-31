/**
 * Which shows is one outlet item filed to? The decision the outlet poller's match loop makes for every item
 * (scripts/outlet-listing-poller.js), in one function so tests run the real rule (BRO-8125; CLAUDE.md rule 15).
 * No network and no files: the page check and the "already filed / rejected" lookups come in through ctx.
 */
const ow = require('./outlet-opening-window');
const censusListing = require('./outlet-listing-census');
const { jsonLdReviewAuthor } = require('./outlet-census');
const { laneFeedAccepts } = require('./daily-lane-feeds');
const {
  findMatchingShows, venueHeadlineMatches, preferNamedMarket, preferNamedVenue, preferOutletHomeMarket, slugNamesOtherHouse,
  findPageConfirmCandidates, feedMatchCandidates, dropShowsOutrankedByConfirmed, itemReadsAsReview, headlineLooksLikeNews,
  titleOnlyHookFor, pastLookbackDateOk, headlineReadsAsFeature, playTagTitles, unlabeledItemMayBeReview, unlabeledReviewDateOk, unlabeledPageReadsAsReview, infoBoxNamesShow,
  REVIEW_WORD_RE, headlineIsTitleAtVenue, publishedInRun, pageIsStarRated, starLineNamesRun,
} = require('./outlet-listing-helpers');

// BRO-9748: days around opening in which a bare show page can be a new review. Blue Man Group's was found 16 days after.
const BARE_PAGE_DAYS_PAST = 21;
const BARE_PAGE_DAYS_AHEAD = 14;
const BARE_PAGE_CATEGORIES = new Set(['broadway', 'off-broadway']);
const INTERVIEW_WORD_RE = /\b(?:interview(?:s|ed)?|(?:in )?conversation with|q ?(?:&|&amp;|&#0?38;|and) ?a|meet (?:the|director|playwright|composer|star)|talks? (?:to|with|about)|behind the scenes|rehearsals?|previews?)\b/i;
// BRO-8034: "Cloud 9 — the inside story of its troubled rehearsals" leads with the title like a review does.
const FEATURE_TAIL_RE = new RegExp(`${INTERVIEW_WORD_RE.source}|\\b(?:inside story|(?:the )?story behind|the making of|how it was made)\\b`, 'i');
const isBarePageItem = (url, cfg) => !!cfg.barePageUrl && cfg.barePageUrl.test(url) && !(cfg.barePageExclude && cfg.barePageExclude.test(url));
function nearOpening(show, now) {
  const opened = Date.parse(show.openingDate || '');
  if (!BARE_PAGE_CATEGORIES.has(show.category) || show.status === 'closed' || !Number.isFinite(opened)) return false;
  const days = (now - opened) / 86400000;
  return days <= BARE_PAGE_DAYS_PAST && days >= -BARE_PAGE_DAYS_AHEAD;
}

/** Is the page's review signed? Time Out's unreviewed show pages have the Review block with no author. */
function htmlHasBylinedReview(html) {
  return !!jsonLdReviewAuthor(html);
}

/**
 * @param {object} item  one feed/listing/census item
 * @param {object} ctx   outletId, outletCfg, the show pools (activeShows, lateShows, feedPool, censusShows, liveShows,
 *   announcedShows, allShows), win (opening-window mode), viaSerp, critics, outletMarkets, now, log,
 *   skipCandidate(showId) (already filed / rejected / recently unconfirmed), and
 *   confirm(url, candidates, opts) -> the shows the article page confirms (confirmOnPage); opts.lateOnly says every
 *   candidate is past the outlet's normal window, so the caller can hold those checks to their own small budget.
 * @returns {Promise<{matchedShows: Array, stubDate: string|null}>}
 */
async function decideFiling(item, ctx) {
  const { url, headline, publishDate, description, author, viaSerp: itemViaSerp, viaCensus, unlabeled, categories, notReviewsOnly, dateUntrusted, pastLookback, starsOnly } = item;
  const { outletId, outletCfg = {}, win = false, activeShows = [], lateShows = [], feedPool = [], censusShows = [], liveShows = [], announcedShows = [], allShows = [],
    outletMarkets = null, outletHomeMarkets, critics = new Set(), viaSerp = false, now = Date.now(), log = console.log, skipCandidate = () => false, confirm } = ctx;
  if (unlabeled && !unlabeledItemMayBeReview({ headline, author, categories }, critics)) return { matchedShows: [], stubDate: publishDate };
  // BRO-8126: a config's `markets` says which shows its items can be about (BroadwayWorld's London feed is never a Broadway review).
  const basePool = ow.poolForMarkets(viaCensus ? censusShows : (win ? ow.poolForOutlet(outletId, activeShows, lateShows, now) : feedPool), viaCensus ? null : outletCfg.markets);
  // BRO-9748: a bare show page is only worth reading for a show near its opening; any other show's is an old listing.
  // Listing items only: census and SERP items with these URLs keep their own, older rules (a late gap stays fillable).
  const barePage = !viaCensus && !viaSerp && !itemViaSerp && isBarePageItem(url, outletCfg);
  const showPool = barePage ? basePool.filter((s) => nearOpening(s, now)) : basePool;
  const lateOnly = win ? ow.lateOnlyShowIds(outletId, activeShows, showPool, now) : new Set();
  // BRO-7402: a closed show in the pool (daily: recently closed; window: by days past opening) needs a dated
  // item and yields to a running same-market show of the same title. Closed pool shows are page-confirm rivals too.
  const closedOk = (show) => ow.closedShowMatchOk(show, { liveShows, publishDate });
  const rivalPool = [...liveShows, ...showPool.filter(s => s.status === 'closed')];
  const censusOk = (show) => closedOk(show) && (!pastLookback || pastLookbackDateOk(show, publishDate)) && (!unlabeled || unlabeledReviewDateOk(publishDate, show)) && (!viaCensus || (censusListing.censusMarketOk(outletId, show, outletMarkets) && censusListing.censusItemAccepted({ url, headline, description, publishDate }, show)));
  // BRO-8125: a label-less item is matched on its headline and feed tags, never on URL words.
  const urlSlug = unlabeled ? playTagTitles(categories).join(' | ') : (() => { try { return new URL(url).pathname; } catch { return url; } })();
  const fromFeed = !viaSerp && !itemViaSerp;
  // BRO-8640: an item naming one production's house belongs to that production only.
  // The shows it drops stay out of the page-confirm and venue-headline paths below too.
  // BRO-9541: an outlet's recurring misspelling of a title ("Miss Bennett") is rewritten for matching only (headlineAliases).
  const aliasFix = (t) => (outletCfg.headlineAliases || []).reduce((x, [re, to]) => x.replace(re, to), String(t || ''));
  const titleMatched = preferNamedMarket(findMatchingShows(aliasFix(headline), aliasFix(urlSlug), showPool, description, { publishDate }), aliasFix(headline), aliasFix(urlSlug));
  // BRO-9179: an outlet whose slugs end in the house (slugNamesVenue) names the production in the slug alone.
  const slugOtherHouse = (show) => {
    if (!outletCfg.slugNamesVenue || !slugNamesOtherHouse(show, urlSlug, allShows)) return false;
    log(`  [venue-veto] ${show.id}: slug names another house, item dropped: ${urlSlug.slice(0, 100)}`);
    return true;
  };
  // BRO-9286: after the named-house rule (an item naming the closed show's house keeps it), a closed show yields
  // to a running same-country production when the item names only the running title ("Lear", never "King Lear").
  // BRO-8742: then, of same-titled productions in different markets that no house or city told apart, the ones in
  // markets this outlet reviews. Runs after the house rules (a named house wins) so its drops join venueDropped and
  // cannot come back through page-confirm or the venue-headline fallback.
  const houseKept = ow.yieldClosedToRunningRelated(
    preferNamedVenue(titleMatched, headline, urlSlug, { allShows, publishDate, outletId }).filter((s) => !slugOtherHouse(s)),
    { text: `${headline || ''} ${urlSlug || ''}`, log });
  const venueKept = preferOutletHomeMarket(houseKept, outletId, outletHomeMarkets, { text: `${headline || ''} ${urlSlug || ''}` });
  if (venueKept.length < houseKept.length) log(`  [home-market] ${outletId}: kept ${venueKept.map((s) => s.id).join(', ')}; dropped ${houseKept.filter((s) => !venueKept.includes(s)).map((s) => s.id).join(', ')} (${url})`);
  const venueDropped = new Set(titleMatched.filter((s) => !venueKept.includes(s)).map((s) => s.id));
  let feedMatched = venueKept.filter(censusOk);
  // BRO-8743: nothing matched by title. A "<Show> – <Venue>" headline still names one production: try it
  // loosely against the pool plus still-"announced" shows (Speculations was announced, undated, on its press night).
  if (feedMatched.length === 0 && !viaCensus && venueDropped.size === 0) {
    feedMatched = venueHeadlineMatches(headline, [...showPool, ...ow.poolForMarkets(announcedShows, outletCfg.markets)], publishDate, { allShows }).filter(censusOk)
      .filter((s) => !barePage || nearOpening(s, now));
    if (feedMatched.length) log(`  Venue-headline match (BRO-8743): "${(headline || '').slice(0, 80)}" → ${feedMatched[0].id}`);
  }
  // BRO-8034: on an outlet that prints a star rating on every review (starsProof), a title match whose headline does not
  // read as a review is not dropped: the article page decides, and only a star-rated page is filed. SERP hits too ("Tidings
  // from 'A Christmas Carol' for the IPO market" was filed to three shows). starsOnly: every item of a feed that is mostly
  // about something else (FT's music stream, read for its opera reviews) is decided that way.
  let starCheck = [];
  if (outletCfg.starsProof && !viaCensus) {
    const reads = starsOnly || FEATURE_TAIL_RE.test(headline || '') ? [] : feedMatched.filter(show => itemReadsAsReview({ url, headline, description }, show));
    if (reads.length === 0) starCheck = feedMatched.filter(show => !fromFeed || !publishDate || publishedInRun(show, publishDate));
    feedMatched = reads;
  }
  const byStars = !!starsOnly || starCheck.length > 0;
  // A mixed review/news feed: a match must also read as a review (BRO-6921 follow-up).
  // notReviewsOnly: an item from an extraUrls feed that mixes news in (theaterscene.org, BRO-7435), read the same way.
  const titleLed = fromFeed && (!!outletCfg.titleLedReviews || !!notReviewsOnly);
  if (titleLed) {
    feedMatched = feedMatched.filter(show => itemReadsAsReview({ url, headline, description }, show, { titleAtHouse: !!outletCfg.titleAtHouseReviews }));
  } else if (outletCfg.titleLedReviews && headlineLooksLikeNews(headline)) {
    // The SERP sweep on these outlets returns their news too ("Memoirs of
    // Amorous Gentlemen Offers a First Look ..."): keep its old recall, minus news.
    feedMatched = [];
  }
  // Feeds taken from LANE_FEEDS (BRO-6965) file only what the lane would file.
  if (fromFeed && outletCfg.laneRules) {
    feedMatched = feedMatched.filter(show => laneFeedAccepts(outletCfg, outletId, { url, headline, description }, show));
  }
  // BRO-8125: a show past the outlet's normal window always needs a page check, whatever the outlet, and an item that is
  // news or a feature by its headline is not for it at all.
  const lateOk = (show) => !lateOnly.has(show.id) || !headlineReadsAsFeature(headline);
  feedMatched = feedMatched.filter(lateOk);
  // pageConfirmAll outlets: feed matches go through the page check too.
  // Census items are matched on a slug or headline only, so every one is page-confirmed.
  // BRO-7402: so is a title match on a closed show. A title alone filed other productions to closed shows
  // (a Dublin "Good Girls" onto Girls, a Bay Street To Kill a Mockingbird onto the Boston run).
  // BRO-7470: a sitemap item whose lastmod was dropped (bulk-touched / ignoreLastmod) may be an old review: page-check it.
  // BRO-8125: so is a label-less item: a critic's feature or profile names the show in its headline too.
  // BRO-9215: pageConfirmUnlabelled outlets (no review-word feed filter) page-check only an item whose headline and slug
  // carry no review word ("Sherlock's Last Tape"); a "Review of ..." item files as before.
  const wordless = !!outletCfg.pageConfirmUnlabelled && fromFeed && !REVIEW_WORD_RE.test(`${headline || ''} ${urlSlug || ''}`);
  const confirmAll = outletCfg.pageConfirmAll || viaCensus || !!dateUntrusted || !!unlabeled || wordless || barePage;
  const matchedShows = confirmAll ? [] : feedMatched.filter(show => show.status !== 'closed' && !lateOnly.has(show.id));

  // BRO-6921: subtitled or short titles the headline alone cannot prove.
  // notReviewsOnly: the item came from an extraUrls feed that mixes news in (theaterscene.org, BRO-7435).
  const reviewOnlyFeed = fromFeed && !viaCensus && !notReviewsOnly && !!outletCfg.reviewsOnly;
  // BRO-8749: titleLedCandidates adds title-led headlines as page-check candidates and, unlike titleLedReviews, takes no
  // title match away.
  // An interview names the director too, so the page check would pass it: those headlines are refused here.
  const titleLedExtra = fromFeed && !viaCensus && !!outletCfg.titleLedCandidates && !headlineReadsAsFeature(headline) && !INTERVIEW_WORD_RE.test(headline || '');
  const candidates = [
    ...feedMatchCandidates(starCheck, { confirmAll: true, publishDate }),
    ...feedMatchCandidates(feedMatched, { confirmAll, publishDate, needsPage: (show) => lateOnly.has(show.id) }), // undated → page date must be in the run (BRO-7470)
    ...(unlabeled || (starCheck.length && !starsOnly) ? [] : findPageConfirmCandidates({ url, headline, publishDate, description }, showPool, { alreadyMatched: [...feedMatched, ...starCheck], reviewOnlyFeed, titleLedReviews: titleLed || titleLedExtra })),
  ].filter(c => censusOk(c.show) && lateOk(c.show) && !venueDropped.has(c.show.id) && !slugOtherHouse(c.show))
    .filter(c => !(fromFeed && outletCfg.laneRules) || laneFeedAccepts(outletCfg, outletId, { url, headline, description }, c.show))
    // BRO-9215: this outlet's headline rule also decides the shows only the page check would add.
    .filter(c => !(titleLed && outletCfg.titleAtHouseReviews) || itemReadsAsReview({ url, headline, description }, c.show, { titleAtHouse: true }))
    .filter(c => !skipCandidate(c.show.id));
  let stubDate = publishDate;
  // BRO-7401 / BRO-8126: an outlet that headlines every review "Review: <Title>, <House>" (headlineProof) names one
  // production in the headline. 'page': the article only has to name the title too (Everything Theatre; its page often names
  // none of the credits on file). 'file': the article cannot be read for free (BroadwayWorld, Cloudflare), so the headline
  // files it. That holds for a show past the normal window too: BRO-8125's page check there guards a match on the title alone,
  // and this one also has the house and the date (One Day, 2026-12-10, found two days later). Two shows proven = no proof.
  const proven = outletCfg.headlineProof && fromFeed && !viaCensus && !unlabeled && publishDate
    ? candidates.filter(({ show }) => show.status !== 'closed' && publishedInRun(show, publishDate) && headlineIsTitleAtVenue(headline, show, { labelled: true }))
    : [];
  const provenShow = proven.length === 1 ? proven[0].show : null;
  if (provenShow) {
    if (outletCfg.headlineProof === 'file') {
      log(`  Headline names show and house: "${headline.slice(0, 80)}" → ${provenShow.id}`);
      return { matchedShows: [provenShow], stubDate };
    }
    candidates.splice(0, candidates.length, proven[0]);
  } else if (outletCfg.headlineProof === 'file' && candidates.length > 0) {
    // Its page answers us only through a paid fetch, so an unproven headline is left to the gap sweep, never paid for here.
    log(`  Headline does not prove the house: "${(headline || '').slice(0, 80)}" (${candidates.map((c) => c.show.id).join(', ')})`);
    return { matchedShows, stubDate };
  }
  if (candidates.length > 0) {
    const confirmed = await confirm(url, candidates, {
      activeShows: showPool, rivalShows: rivalPool, publishDate,
      // BRO-8820: the publisher's headline can name the house (pageConfirmsShow). Census headlines can be built from
      // the URL slug, which is not house evidence.
      headline: viaCensus ? '' : (headline || ''),
      titleOnly: viaCensus ? (show) => censusListing.censusTitleOnly({ url, headline, publishDate }, show, showPool, { siblingOk: (o) => censusListing.censusMarketOk(outletId, o, outletMarkets) })
        : byStars ? (show, { pageText }) => starLineNamesRun(pageText, show)
        : unlabeled ? (show, { pageText }) => infoBoxNamesShow(pageText, show)
        : provenShow ? (show) => show.id === provenShow.id
        : titleOnlyHookFor(outletCfg, rivalPool), // BRO-8189: metered pages (null unless the outlet opts in)
      readsAsReview: byStars ? pageIsStarRated : unlabeled ? unlabeledPageReadsAsReview : null,
      // The headline names the show already; its page may never print the title as one phrase.
      titleKnown: byStars,
      htmlReadsAsReview: barePage ? htmlHasBylinedReview : null,
      lateOnly: candidates.every(c => lateOnly.has(c.show.id)),
    });
    if (!publishDate && confirmed.pageDate) stubDate = confirmed.pageDate;
    for (const show of confirmed) {
      log(`  Page-confirmed: "${(headline || url).slice(0, 80)}" → ${show.id}`);
      matchedShows.push(show);
    }
    // BRO-9420: a title-only match in another market yields to the page-confirmed show.
    if (confirmed.length) matchedShows.splice(0, matchedShows.length, ...dropShowsOutrankedByConfirmed(matchedShows, confirmed));
  }
  return { matchedShows, stubDate };
}

/** The page-check budget an item draws on: census items and shows past the normal window each have their own. */
function pageBudgetFor({ viaCensus, lateOnly }, { main, late, census }) {
  return viaCensus ? census : lateOnly ? late : main;
}

module.exports = { decideFiling, pageBudgetFor, htmlHasBylinedReview };
