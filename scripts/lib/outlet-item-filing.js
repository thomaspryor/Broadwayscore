/**
 * Which shows is one outlet item filed to? The decision the outlet poller's match loop makes for every item
 * (scripts/outlet-listing-poller.js), in one function so tests run the real rule (BRO-8125; CLAUDE.md rule 15).
 * No network and no files: the page check and the "already filed / rejected" lookups come in through ctx.
 */
const ow = require('./outlet-opening-window');
const censusListing = require('./outlet-listing-census');
const { jsonLdReviewAuthor } = require('./outlet-census');
const { laneFeedAccepts } = require('./daily-lane-feeds');
const { settleContestedTitles } = require('./contested-title'); // BRO-9420
const { matchesElsewhere } = require('./title-match-elsewhere'); // BRO-10446
const { isBookingPageUrl } = require('./non-review-url-patterns');
const { toDateMs } = require('./date-utils');
const {
  findMatchingShows, venueHeadlineMatches, slugReviewNominee, preferNamedMarket, preferNamedVenue, preferOutletHomeMarket, slugNamesOtherHouse,
  findPageConfirmCandidates, feedMatchCandidates, dropShowsOutrankedByConfirmed, itemReadsAsReview, headlineLooksLikeNews,
  titleOnlyHookFor, titleOnlyAtOpening, titleMentions, commonTitlePrinted, creditNames, pastLookbackDateOk, headlineReadsAsFeature, playTagTitles, unlabeledItemMayBeReview, unlabeledReviewDateOk, unlabeledPageReadsAsReview, infoBoxNamesShow,
  REVIEW_WORD_RE, headlineIsTitleAtVenue, publishedInRun, pageIsStarRated, starLineNamesRun, pageConfirmsShow,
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

// BRO-8945: days around opening in which a bylined review with no show in its headline can be that show's: the
// run window's tail (RUN_TAIL_DAYS) plus the ~3 weeks an item stays on the list, with room to spare.
const BYLINED_DAYS_PAST = 60;
const BYLINED_DAYS_AHEAD = 4;
const DAY = 86400000;
const isBylinedReview = ({ preview }, cfg) => !!cfg.bylinedReviews && String(preview || '').trimStart().search(cfg.bylinedReviews) === 0;
// A review names its own show in its opening lines or again and again; one it only mentions in passing, once, further down.
const BYLINED_LEAD_CHARS = 700; // 95% of its 467 stored reviews name the show within 526
function isReviewsSubject(text, show, byline) {
  const body = String(text || '').slice(Math.max(0, String(text || '').search(byline)));
  // A common-word title counts only where it is printed as a title, never as the ordinary word.
  const count = (t) => commonTitlePrinted(t, show) ?? titleMentions(t, show);
  return count(body) >= 2 || count(body.slice(0, BYLINED_LEAD_CHARS)) >= 1;
}
/**
 * Shows a bylined review may be about when its headline matched none (the critic's own nickname, typo or common word
 * for the title): every show that opened around now, closed since or not. The article page then has to confirm exactly
 * one of them, so none may be left out beforehand (a page naming two would come down to one). An item whose headline
 * names a show that ran lately, or that is already filed to any show, is that show's and is never tried against another.
 */
function bylinedReviewCandidates({ headline }, outletCfg, shows, { now, isFiled }) {
  const byId = new Map();
  for (const s of shows) if (!byId.has(s.id)) byId.set(s.id, s);
  const pool = ow.poolForMarkets([...byId.values()], outletCfg.markets);
  const near = pool.filter((s) => {
    const days = (now - Date.parse(s.openingDate || s.previewsStartDate || '')) / DAY;
    return days <= BYLINED_DAYS_PAST && days >= -BYLINED_DAYS_AHEAD;
  });
  if (!near.length) return [];
  const ranLately = pool.filter((s) => Date.parse(s.previewsStartDate || s.openingDate || '') <= now + BYLINED_DAYS_AHEAD * DAY
    && (s.closingDate ? Date.parse(s.closingDate) >= now - BYLINED_DAYS_PAST * DAY : s.status !== 'closed'));
  if (findMatchingShows(headline, '', ranLately, '').length || pool.some((s) => isFiled(s.id))) return [];
  return near.map((show) => ({ show, needsPageDate: true }));
}

// BRO-10468: "Three Shows at the SoHo Playhouse Bring Anarchic Creativity to the Stage" names no show at all.
const COUNT_ROUNDUP_RE = /\b(?:two|three|four|five|six|[2-6])\s+(?:[\w’'-]+\s+){0,3}?(?:shows|plays|musicals|productions|revivals|solo shows|operas|one-acts)\b/i;
const ROUNDUP_MAX_SHOWS = 6;
const ROUNDUP_DAYS_PAST = 60;
const ROUNDUP_DAYS_AHEAD = 14;
/**
 * PURE. Shows a counted round-up reviews: each opened in the last weeks, and the page prints its title at least twice and
 * names its people or house. More than six is a guide to what is on, and one alone is not a round-up: neither is filed.
 */
function countRoundupShows({ headline, publishDate }, text, shows, { now, rivalShows = shows }) {
  if (!COUNT_ROUNDUP_RE.test(headline || '') || !text) return [];
  const at = toDateMs(publishDate) || now;
  const near = shows.filter((s) => {
    const first = Date.parse(s.previewsStartDate || s.openingDate || '');
    const opened = Date.parse(s.openingDate || s.previewsStartDate || '');
    return Number.isFinite(first) && first <= at + ROUNDUP_DAYS_AHEAD * DAY && (opened >= at - ROUNDUP_DAYS_PAST * DAY)
      && (!s.closingDate || Date.parse(s.closingDate) >= at - ROUNDUP_DAYS_PAST * DAY);
  });
  // An everyday word ("Disruption", "KEVIN!!!!!") must be printed once as a title, and the word itself come up again.
  const hit = near.filter((s) => commonTitlePrinted(text, s) !== 0 && titleMentions(text, s) >= 2 && pageConfirmsShow(text, s, { nowMs: at, otherShows: rivalShows }));
  return hit.length >= 2 && hit.length <= ROUNDUP_MAX_SHOWS ? hit : [];
}

/** A headline (or slug) as it is matched: the outlet's headlineAliases rewrites applied in order. Never what is stored. */
function applyHeadlineAliases(text, outletCfg) {
  return ((outletCfg && outletCfg.headlineAliases) || []).reduce((x, [re, to]) => x.replace(re, to), String(text || ''));
}

/** Is the page's review signed? Time Out's unreviewed show pages have the Review block with no author. */
function htmlHasBylinedReview(html) {
  return !!jsonLdReviewAuthor(html);
}

/**
 * @param {object} item  one feed/listing/census item
 * @param {object} ctx   outletId, outletCfg, the show pools (activeShows, lateShows, feedPool, censusShows, liveShows,
 *   announcedShows, allShows), win (opening-window mode), viaSerp, critics, outletMarkets, now, log,
 *   isFiled(showId) (this url is filed there), isHeld() / holdItem() (this item's page was read for its byline and is not to be read again for a week), skipCandidate(showId) (already filed / rejected / recently unconfirmed), and
 *   confirm(url, candidates, opts) -> the shows the article page confirms (confirmOnPage); opts.lateOnly says every
 *   candidate is past the outlet's normal window, so the caller can hold those checks to their own small budget.
 *   readPage(url) / holdShow(showId): free page read and refusal memory for title-only matches (contested-title.js); optional.
 *   isElsewhere(showId) / holdElsewhere(showId): the same memory for title-match-elsewhere.js; optional.
 * @returns {Promise<{matchedShows: Array, stubDate: string|null, roundup?: boolean}>} roundup: the page was read and reviews every show returned
 */
async function decideFiling(item, ctx) {
  const { url, headline, publishDate, description, author, viaSerp: itemViaSerp, viaCensus, unlabeled, categories, notReviewsOnly, dateUntrusted, pastLookback, starsOnly } = item;
  // BRO-10444: an item from a side feed that is mostly about something else (NYT's music feed) can only be about a
  // production of these types. Every pool a match can come from is narrowed, so no page is read for any other show.
  const ofType = (shows) => (item.showTypes ? shows.filter((s) => item.showTypes.includes(s.type)) : shows);
  const { outletId, outletCfg = {}, win = false, activeShows: allActive = [], lateShows: allLate = [], feedPool: allFeed = [], censusShows: allCensus = [], liveShows: allLive = [], announcedShows: allAnnounced = [], allShows = [],
    outletMarkets = null, outletHomeMarkets, critics = new Set(), viaSerp = false, now = Date.now(), log = console.log, skipCandidate = () => false, isFiled = () => false, isHeld = () => false, holdItem = () => {}, confirm } = ctx;
  const [activeShows, lateShows, feedPool, censusShows, liveShows, announcedShows] = [allActive, allLate, allFeed, allCensus, allLive, allAnnounced].map(ofType);
  if (isBookingPageUrl(url)) { // BRO-10446
    log(`  [booking-page] not filed: ${url}`);
    return { matchedShows: [], stubDate: publishDate };
  }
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
  const aliasFix = (t) => applyHeadlineAliases(t, outletCfg);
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
  let slugNominee = null;
  // BRO-8743: nothing matched by title. A "<Show> – <Venue>" headline still names one production: try it
  // loosely against the pool plus still-"announced" shows (Speculations was announced, undated, on its press night).
  if (feedMatched.length === 0 && !viaCensus) {
    // BRO-9179: a title match dropped for its house stops the loose headline rule, not the slug one: that needs this show's own house.
    // "cinderella-sadlers-wells-review" title-matched two other Cinderellas, both dropped, and Matthew Bourne's was never tried.
    if (venueDropped.size === 0) feedMatched = venueHeadlineMatches(headline, [...showPool, ...ow.poolForMarkets(announcedShows, outletCfg.markets)], publishDate, { allShows, nowMs: now }).filter(censusOk)
      .filter((s) => !barePage || nearOpening(s, now));
    if (feedMatched.length) log(`  Venue-headline match (BRO-8743): "${(headline || '').slice(0, 80)}" → ${feedMatched[0].id}`);
    // BRO-8952: a sitemap item has no headline. Its slug may only nominate a show; the page must confirm it, with its own date.
    else if (!unlabeled && !(headline && (headlineLooksLikeNews(headline) || headlineReadsAsFeature(headline)))) {
      slugNominee = slugReviewNominee(url, [...new Map([...showPool, ...ow.poolForMarkets(announcedShows, outletCfg.markets)].map((s) => [s.id, s])).values()], { allShows, nowMs: now });
      if (slugNominee && barePage && !nearOpening(slugNominee.show, now)) slugNominee = null;
    }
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
  // A RegExp there is the outlet's own review wording ("<Show> at <Venue>", BRO-9541), read on the headline only.
  const ownLabel = outletCfg.pageConfirmUnlabelled instanceof RegExp ? outletCfg.pageConfirmUnlabelled : null;
  const wordless = !!outletCfg.pageConfirmUnlabelled && fromFeed && !REVIEW_WORD_RE.test(`${headline || ''} ${urlSlug || ''}`)
    && !(ownLabel && ownLabel.test(headline || ''));
  const confirmAll = outletCfg.pageConfirmAll || viaCensus || !!dateUntrusted || !!unlabeled || wordless || barePage;
  const matchedShows = confirmAll ? [] : feedMatched.filter(show => show.status !== 'closed' && !lateOnly.has(show.id));
  // BRO-9420: a title match says nothing about which of several same-titled running shows it is; the page's house does.
  const settled = new Set();
  if (fromFeed && !viaCensus && matchedShows.length) {
    const { drop, add } = await settleContestedTitles({ url, headline, urlSlug, publishDate }, matchedShows, {
      allShows, rivalPool, readPage: ctx.readPage, holdShow: ctx.holdShow, isFiled, skipCandidate, nowMs: toDateMs(publishDate) || now, log,
      mayAdd: (s) => closedOk(s) && !venueDropped.has(s.id) && !skipCandidate(s.id) && ow.poolForMarkets([s], outletCfg.markets).length > 0,
    });
    if (drop.length) {
      for (const s of [...drop, ...add]) settled.add(s.id); // decided here: the page check below leaves them alone
      feedMatched = feedMatched.filter((s) => !drop.includes(s));
      matchedShows.splice(0, matchedShows.length, ...matchedShows.filter((s) => !drop.includes(s)), ...add);
    }
  }
  // BRO-10446: nor does it say the staging is one of ours at all; the page does, for a search result as much as a feed item.
  const unsettled = matchedShows.filter((s) => !settled.has(s.id));
  const elsewhere = await matchesElsewhere({ url, headline, urlSlug }, unsettled, {
    readPage: ctx.readPage, otherShows: rivalPool, allShows, isFiled, isElsewhere: ctx.isElsewhere, holdElsewhere: ctx.holdElsewhere, nowMs: toDateMs(publishDate) || now, log,
  });
  if (elsewhere.length) {
    for (const s of elsewhere) settled.add(s.id);
    feedMatched = feedMatched.filter((s) => !elsewhere.includes(s));
    matchedShows.splice(0, matchedShows.length, ...matchedShows.filter((s) => !elsewhere.includes(s)));
  }

  // BRO-6921: subtitled or short titles the headline alone cannot prove.
  // notReviewsOnly: the item came from an extraUrls feed that mixes news in (theaterscene.org, BRO-7435).
  const reviewOnlyFeed = fromFeed && !viaCensus && !notReviewsOnly && !!outletCfg.reviewsOnly;
  // BRO-8749: titleLedCandidates adds title-led headlines as page-check candidates and, unlike titleLedReviews, takes no
  // title match away.
  // An interview names the director too, so the page check would pass it: those headlines are refused here.
  const titleLedExtra = fromFeed && !viaCensus && !!outletCfg.titleLedCandidates && !headlineReadsAsFeature(headline) && !INTERVIEW_WORD_RE.test(headline || '');
  const named = [
    ...feedMatchCandidates(starCheck, { confirmAll: true, publishDate }),
    ...feedMatchCandidates(feedMatched, { confirmAll, publishDate, needsPage: (show) => lateOnly.has(show.id) }), // undated → page date must be in the run (BRO-7470)
    ...(unlabeled || (starCheck.length && !starsOnly) ? [] : findPageConfirmCandidates({ url, headline, publishDate, description }, showPool, { alreadyMatched: [...feedMatched, ...starCheck], reviewOnlyFeed, titleLedReviews: titleLed || titleLedExtra, capsTitles: !!outletCfg.capsTitles && fromFeed, nowMs: now })),
  ];
  // BRO-8945: titleMatched, not feedMatched: a headline that names a show the rules above refused stays refused.
  const bylined = fromFeed && !viaCensus && isBylinedReview(item, outletCfg);
  // BRO-10468: nothing matched and the headline only counts the shows ("Three Shows at ..."): the page says which.
  if ((fromFeed || item.inFeed) && !viaCensus && (outletCfg.reviewsOnly || outletCfg.countRoundups) && titleMatched.length === 0 && ctx.readPage && COUNT_ROUNDUP_RE.test(headline || '')
    && !headlineLooksLikeNews(headline) && !headlineReadsAsFeature(headline)) {
    const byId = new Map([...showPool, ...ow.poolForMarkets(announcedShows, outletCfg.markets)].map((s) => [s.id, s]));
    const shows = countRoundupShows({ headline, publishDate }, await ctx.readPage(url), [...byId.values()], { now, rivalShows: rivalPool })
      .filter((s) => !settled.has(s.id) && !skipCandidate(s.id));
    if (shows.length) {
      log(`  Counted round-up: "${headline.slice(0, 80)}" → ${shows.map((s) => s.id).join(', ')}`);
      return { matchedShows: shows, stubDate: publishDate, roundup: true };
    }
  }
  const byline = bylined && named.length === 0 && !slugNominee && titleMatched.length === 0 && !isHeld()
    ? bylinedReviewCandidates(item, outletCfg, [...showPool, ...liveShows, ...allShows], { now, isFiled }) : [];
  const fileable = (c) => censusOk(c.show) && lateOk(c.show) && !venueDropped.has(c.show.id) && !settled.has(c.show.id) && !slugOtherHouse(c.show);
  const fits = byline.length ? [] : named.filter(fileable);
  if (slugNominee && fits.length === 0 && fileable(slugNominee)) fits.push(slugNominee);
  else slugNominee = null;
  const candidates = byline.length ? byline : fits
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
    let confirmed = await confirm(url, candidates, {
      activeShows: showPool, rivalShows: rivalPool,
      publishDate: slugNominee ? null : publishDate, // null: the page's own date is read, and must pass (BRO-8952)
      // BRO-8820: the publisher's headline can name the house (pageConfirmsShow). Census headlines can be built from
      // the URL slug, which is not house evidence.
      headline: viaCensus ? '' : (headline || ''),
      titleOnly: viaCensus ? (show) => censusListing.censusTitleOnly({ url, headline, publishDate }, show, showPool, { siblingOk: (o) => censusListing.censusMarketOk(outletId, o, outletMarkets) })
        : byStars ? (show, { pageText }) => starLineNamesRun(pageText, show)
        : unlabeled ? (show, { pageText }) => infoBoxNamesShow(pageText, show)
        : provenShow ? (show) => show.id === provenShow.id
        // BRO-8945: a bylined review whose headline names a show with no credits on file (Tartuffe) has no credit to find
        // on the page. Never for a byline candidate: there the credit is the only proof.
        : byline.length ? null
        : bylined ? (show, { pageDate }) => creditNames(show, now).length === 0 && titleOnlyAtOpening(show, pageDate, rivalPool, headline)
        : titleOnlyHookFor(outletCfg, rivalPool), // BRO-8189: metered pages (null unless the outlet opts in)
      readsAsReview: byStars ? pageIsStarRated : unlabeled ? unlabeledPageReadsAsReview : null,
      // The headline names the show already; its page may never print the title as one phrase.
      // headingProof (BRO-9179): the page's heading may leave the creator off the title we store.
      titleKnown: byStars || (!viaCensus && !!outletCfg.headingProof),
      htmlReadsAsReview: barePage ? htmlHasBylinedReview : null,
      byline: byline.length ? outletCfg.bylinedReviews : null,
      lateOnly: candidates.every(c => lateOnly.has(c.show.id)),
    });
    if (byline.length) {
      // pageDate is set only when the page was really read (not when the fetch budget had run out).
      if ('pageDate' in confirmed) holdItem();
      const { pageDate, text } = confirmed;
      confirmed = Object.assign(confirmed.filter((s) => isReviewsSubject(text, s, outletCfg.bylinedReviews)), { pageDate });
      if (confirmed.length > 1) log(`  Bylined review names ${confirmed.length} new shows, not filed: "${(headline || url).slice(0, 80)}" (${confirmed.map((s) => s.id).join(', ')})`);
      // A listing item has no date of its own; the page's settles whether a show closed since was still running.
      const dated = (show) => ow.closedShowMatchOk(show, { liveShows, publishDate: publishDate || confirmed.pageDate });
      if (confirmed.length !== 1 || !dated(confirmed[0]) || !lateOk(confirmed[0])) return { matchedShows, stubDate };
    }
    if ((!publishDate || slugNominee) && confirmed.pageDate) stubDate = confirmed.pageDate;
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

module.exports = { countRoundupShows, applyHeadlineAliases, decideFiling, pageBudgetFor, htmlHasBylinedReview };
