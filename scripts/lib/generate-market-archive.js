/**
 * Shared generator for a market's "closed shows" archive JSON — lazy-loaded
 * by browse pages whose server component only ever passes active
 * (open/previews) shows as props, so closed shows are otherwise invisible to
 * that page's own search/filter box even with Status: All/Closed selected
 * (#1425, #1448).
 *
 * Used by:
 *   - scripts/generate-off-broadway-archive.js
 *   - scripts/generate-off-west-end-archive.js
 *   - scripts/generate-west-end-archive.js (homepage search, BRO-4872)
 */

const fs = require('fs');
const path = require('path');
const { computeCriticScore: _computeRaw } = require('./compute-critic-score');
const { loadReviewsWithBlog } = require('./load-reviews-with-blog');
const { offOffBroadwayFor } = require('./off-off-broadway');
const { computeSlimCriticScore } = require('./slim-critic-score');
const { publicScoreBelowMinimum } = require('./score-public');
const { loadCoverageFloorInputs } = require('./coverage-floor-inputs');

const dataDir = path.join(__dirname, '../../data');
const outputDir = path.join(__dirname, '../../public/data');

const SCORE_DISPLAY_YEAR_CUTOFF = 2005;
const MIN_AUDIENCE_REVIEWS = require('../../src/config/audience-grade.json').minReviews; // shared with src/lib/audience-grade-utils.ts

function getAudienceGrade(score) {
  if (score == null) return null;
  if (score >= 90) return { grade: 'A+', label: 'Loving It', color: '#22c55e', textColor: '#fff', tooltip: 'Audiences love it' };
  if (score >= 88) return { grade: 'A', label: 'Loving It', color: '#22c55e', textColor: '#fff', tooltip: 'Audiences love it' };
  if (score >= 83) return { grade: 'A-', label: 'Liking It', color: '#14b8a6', textColor: '#fff', tooltip: 'Strong audience reception' };
  if (score >= 78) return { grade: 'B+', label: 'Liking It', color: '#14b8a6', textColor: '#fff', tooltip: 'Strong audience reception' };
  if (score >= 73) return { grade: 'B', label: 'Shrugging', color: '#d97706', textColor: '#000', tooltip: 'Mixed audience reception' };
  if (score >= 68) return { grade: 'B-', label: 'Shrugging', color: '#d97706', textColor: '#000', tooltip: 'Mixed audience reception' };
  if (score >= 63) return { grade: 'C+', label: 'Disliking It', color: '#ef4444', textColor: '#fff', tooltip: 'Below-average reception' };
  if (score >= 58) return { grade: 'C', label: 'Disliking It', color: '#ef4444', textColor: '#fff', tooltip: 'Below-average reception' };
  if (score >= 53) return { grade: 'C-', label: 'Disliking It', color: '#ef4444', textColor: '#fff', tooltip: 'Below-average reception' };
  if (score >= 48) return { grade: 'D', label: 'Loathing It', color: '#ef4444', textColor: '#fff', tooltip: 'Very poor reception' };
  return { grade: 'F', label: 'Loathing It', color: '#ef4444', textColor: '#fff', tooltip: 'Very poor reception' };
}

// "Reviews from YYYY" on closed-show archive cards. Same rule as
// scripts/generate-homepage-archive.js; separate from engine.ts's open-show
// caveat (getReviewAgeYear), which never applies to closed shows.
function getReviewYearNote(show, showReviews) {
  if (!show.openingDate || !showReviews || showReviews.length < 3) return undefined;
  const openYear = new Date(show.openingDate).getFullYear();
  const now = new Date().getFullYear();
  if (now - openYear < 10) return undefined;
  return `Reviews from ${openYear}`;
}

/**
 * @param {object} opts
 * @param {string} opts.outputFilename - e.g. 'off-broadway-archive.json'
 * @param {string | ((show: object) => string)} opts.entryCategory - category
 *   stamped on every entry + passed to computeCriticScore for tier/region
 *   lookup (e.g. 'off-broadway', 'off-west-end'). Off-West End theatrical shows
 *   routed here by genre still score correctly since compute-critic-score.js
 *   treats west-end/off-west-end as the same 'london' scoring region. A
 *   function resolves it per show, for an archive spanning two categories (the
 *   homepage West End search archive holds west-end + theatrical off-west-end).
 * @param {(show: object) => boolean} opts.belongsToMarket - market membership
 *   predicate (mirrors the getXShows() filter in data-core.ts).
 * @param {string} opts.label - human label for log output, e.g. 'Off-Broadway'
 * @param {Set<string>} [opts.excludeIds] - show ids to always exclude, mirroring
 *   HIDDEN_LONDON_IDS-style hub exclusions in data-core.ts.
 * @param {number | ((show: object) => number)} [opts.minReviews=5] - minimum
 *   reviews for a closed show to be archived; a function resolves it per show.
 * @param {(show: object, facts: {reviewCount: number, hasCriticScore: boolean, hasAudienceScore: boolean, offOffBroadway: boolean}) => boolean} [opts.alsoInclude]
 *   - keeps a closed show that is short of minReviews (BRO-9209: Off-Off-Broadway toggle tier).
 */
function generateMarketArchive({ outputFilename, entryCategory, belongsToMarket, label, excludeIds, minReviews = 5, alsoInclude }) {
  const categoryOf = typeof entryCategory === 'function' ? entryCategory : () => entryCategory;
  const minReviewsOf = typeof minReviews === 'function' ? minReviews : () => minReviews;
  if (!fs.existsSync(outputDir)) {
    fs.mkdirSync(outputDir, { recursive: true });
  }

  let shows = [];
  let reviews = [];
  let outletRegistry = {};
  let audienceBuzz = {};
  let venueInfo = {};
  let venueRooms = {};

  try {
    const showsData = JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf-8'));
    shows = require('./show-row-guard').partitionShowRows(showsData.shows || []).valid;
  } catch (err) {
    console.warn(`⚠ shows.json not found — generating empty ${outputFilename}`);
  }

  try {
    venueInfo = JSON.parse(fs.readFileSync(path.join(dataDir, 'venue-info.json'), 'utf-8')).venues || {};
  } catch (err) {
    console.warn('⚠ venue-info.json not found — no Off-Off-Broadway labels in the archive');
  }
  try {
    venueRooms = JSON.parse(fs.readFileSync(path.join(dataDir, 'venue-rooms.json'), 'utf-8')).rooms || {};
  } catch (err) {
    console.warn('⚠ venue-rooms.json not found — no per-room Off-Off-Broadway overrides in the archive');
  }

  reviews = loadReviewsWithBlog();
  if (reviews.length === 0) {
    console.warn('⚠ reviews.json not found — scores will be null');
  }

  try {
    const registryData = JSON.parse(fs.readFileSync(path.join(dataDir, 'outlet-registry.json'), 'utf-8'));
    outletRegistry = registryData.outlets || {};
  } catch (err) {
    console.warn('⚠ outlet-registry.json not found — using default tiers');
  }

  try {
    const buzzData = JSON.parse(fs.readFileSync(path.join(dataDir, 'audience-buzz.json'), 'utf-8'));
    audienceBuzz = buzzData.shows || {};
  } catch (err) {
    console.warn('⚠ audience-buzz.json not found — audience grades will be null');
  }

  const floorInputs = loadCoverageFloorInputs(dataDir);
  const reviewsByShow = {};
  for (const review of reviews) {
    if (!reviewsByShow[review.showId]) reviewsByShow[review.showId] = [];
    reviewsByShow[review.showId].push(review);
  }

  function computeCriticScore(showReviews, category) {
    const result = _computeRaw(showReviews, outletRegistry, category);
    if (!result) return null;
    return { score: result.s, reviewCount: result.rc, tier1Count: result.t1, tier2Count: result.t2 };
  }

  function audienceFor(show) {
    const buzz = audienceBuzz[show.id];
    let audienceCombinedScore = null;
    let audienceGrade = null;
    // Active audience reviews, for the list pages' "Most audience reviews" sort (BRO-8901).
    const audienceReviewCount = buzz ? require('./audience-review-count').countVisibleAudienceReviews(buzz.sources, show) : 0;
    if (buzz && buzz.combinedScore != null && audienceReviewCount >= MIN_AUDIENCE_REVIEWS) {
      audienceCombinedScore = buzz.combinedScore;
      audienceGrade = getAudienceGrade(buzz.combinedScore);
    }
    return { audienceCombinedScore, audienceGrade, audienceReviewCount };
  }

  // Closed shows in this market with enough scored reviews (5 by default)
  const archiveShows = shows.filter(show => {
    if (show.status !== 'closed') return false;
    // getAllShows() drops _devOnly rows, so the site never lists them; an
    // archive that kept them made them findable in search (BRO-4872).
    if (show._devOnly) return false;
    if (excludeIds && excludeIds.has(show.id)) return false;
    if (!belongsToMarket(show)) return false;
    const showReviews = reviewsByShow[show.id] || [];
    if (showReviews.length >= minReviewsOf(show)) return true;
    // BRO-9209: a closed show short of the minimum can still ship via alsoInclude (a show the page
    // would give a critic score, or an Off-Off-Broadway show behind the pill per oobListingTier).
    if (!alsoInclude) return false;
    // Count what the page will count (the scorer's reviewCount, none before the display cutoff),
    // so a kept show is never one the page then hides as having no review.
    const openingYear = show.openingDate ? new Date(show.openingDate).getFullYear() : 9999;
    const scored = openingYear < SCORE_DISPLAY_YEAR_CUTOFF ? null : computeCriticScore(showReviews, categoryOf(show));
    return !!(alsoInclude(show, {
      reviewCount: scored ? scored.reviewCount : 0,
      // The site's one display decision (per-show score gate, dedup, pre-2005 hiding), the same the
      // page's score badges and getCriticScore() use, so the archive keeps exactly the shows they score.
      hasCriticScore: computeSlimCriticScore({ ...show, category: categoryOf(show) }, showReviews, outletRegistry).cs !== null,
      hasAudienceScore: audienceFor(show).audienceCombinedScore !== null,
      offOffBroadway: !!offOffBroadwayFor(show, venueInfo, venueRooms),
    }));
  });

  const archiveData = archiveShows.map(show => {
    const showReviews = reviewsByShow[show.id] || [];

    const openingYear = show.openingDate ? new Date(show.openingDate).getFullYear() : 9999;
    const hideReviews = openingYear < SCORE_DISPLAY_YEAR_CUTOFF;
    const category = categoryOf(show);
    const criticScore = hideReviews ? null : computeCriticScore(showReviews, category);

    const { audienceCombinedScore, audienceGrade, audienceReviewCount } = audienceFor(show);

    const entry = {
      id: show.id,
      slug: show.slug,
      title: show.title,
      venue: show.venue || '',
      openingDate: show.openingDate,
      status: show.status,
      type: show.type,
      // ShowListCard defaults an unset category to 'broadway' — always set it
      // explicitly here, mirroring serializeShow's category override for the
      // page's active shows.
      category,
      audienceCombinedScore,
      audienceGrade,
    };
    if (audienceReviewCount > 0) entry.audienceReviewCount = audienceReviewCount;

    if (show.closingDate) entry.closingDate = show.closingDate;
    if (show.isRevival) entry.isRevival = true;
    // Non-theatrical genre (dance/magic/comedy/cabaret/concert/circus) — the
    // client's GenrePill/type-pill branch (ShowListCard) reads this; omitting
    // it makes a genre-routed closed show render the wrong "musical"/"play"
    // badge in search results instead of its actual genre.
    if (show.genre) entry.genre = show.genre;
    // Off-Off-Broadway label + panel filter (BRO-9115): same rule data-core applies to active shows.
    if (offOffBroadwayFor(show, venueInfo, venueRooms)) entry.offOffBroadway = true;
    if (show.tags?.length > 0) entry.tags = show.tags;
    if (show.creativeTeam?.length > 0) entry.creativeTeam = show.creativeTeam;
    if (show.images) entry.images = show.images;
    if (criticScore) entry.criticScore = criticScore;
    if (criticScore && publicScoreBelowMinimum({ ...show, category }, showReviews, outletRegistry, floorInputs) != null) entry.scorePublic = true;

    const reviewYearNote = getReviewYearNote(show, showReviews);
    if (reviewYearNote) entry.reviewYearNote = reviewYearNote;

    return entry;
  });

  const outputPath = path.join(outputDir, outputFilename);
  fs.writeFileSync(outputPath, JSON.stringify(archiveData));

  const sizeKB = (fs.statSync(outputPath).size / 1024).toFixed(0);
  const withScores = archiveData.filter(s => s.criticScore).length;

  console.log(`✓ Generated ${outputFilename}: ${archiveData.length} closed shows (${sizeKB}KB)`);
  console.log(`  ${withScores} with critic scores`);

  return archiveData;
}

module.exports = { generateMarketArchive };
