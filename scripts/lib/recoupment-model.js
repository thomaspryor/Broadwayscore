/**
 * Broadway Recoupment Financial Model
 *
 * Calculates estimated recoupment percentage for Broadway shows using
 * a two-phase royalty model, variable cost decomposition, and weekly
 * grosses data where available.
 *
 * Key improvements over simple (gross × 0.87 - costs) / cap:
 * - Two-phase royalty model (pre/post recoupment)
 * - Theater rent as max(fixed_floor, pct_of_gross)
 * - Reserve fund requirement before declared recoupment
 * - Lagged tax credit (not applied at opening)
 * - Preview period with ramp curve and elevated costs
 * - Above-nut marketing surcharges (Tony season, holidays)
 * - Cost escalation from month 13 onward
 * - Group sales commission deduction
 * - Three-scenario output (optimistic/central/pessimistic)
 */

const { isCitedReportedWeeklyCost, isReportedWeeklyCost, REPORTED_COST_METHODOLOGIES, costSourceBasis } = require('./waltz-cost-gap-fill');
const { previewWeeksFromWeekly, completeGrossCalendar } = require('./preview-weeks');
const { runWindow, weeksInOwnRun, COVID_DARK_START, COVID_DARK_END } = require('./run-window');
const { taxCreditCited } = require('./tax-credit-cited');
const { nyTaxCredit, QUALIFYING_WEEKS, TAX_CREDIT_MAX, TAX_CREDIT_RATE, TAX_CREDIT_PROGRAM_START, TAX_CREDIT_PROGRAM_END } = require('./ny-tax-credit');
const { splitCosts, fixedNutFromBasis, breakEvenRatio } = require('./cost-split');
const { sourcedGrossParticipation, weeklyParticipationCost, starDealUnknown } = require('./gross-participation');
const { isConvertedToCommercial } = require('./commercial-conversion');
const { haircutCapitalization } = require('./cap-max-haircut');
const { modelInputBasis } = require('./model-input-basis');
const costPrior = require('./cost-prior');
const { OWN_INFERENCE, truthClassOf } = require('./recoupment-ground-truth');
const { isRealUrl } = require('./commercial-citation-guards');

/** An outside loss claim, rather than an inference from silence or model output. */
function hasSourcedNonRecoupment(commercial) {
  if (commercial.recouped !== false) return false;
  const source = commercial.recoupedSource;
  if (typeof source === 'string' && source.trim() && !OWN_INFERENCE.test(source)) return true;
  // Older records put the reported outcome in notes and its citation in sources.
  return !!(!source && commercial.sources?.some((s) => isRealUrl(s?.url)) &&
    truthClassOf(commercial, 'failed', '').truthClass === 'reported');
}

/**
 * BRO-6355: a reported failure bounds every scenario below recoupment. Keep
 * raw profits for diagnosing missing costs; do not invent a running-cost
 * figure or capitalization to make the simulation fit the known outcome.
 * Historical replays must not see a loss reported after their asOf date.
 * opts.ignoreReportedOutcome keeps backtests independent of the scored truth.
 */
function constrainNonRecoupment(scenarios, commercial, warnings, opts) {
  if (opts.ignoreReportedOutcome || opts.asOf || !hasSourcedNonRecoupment(commercial)) return;
  let changed = false;
  for (const scenario of Object.values(scenarios)) {
    if (scenario.recoupmentPct >= 100 || scenario.recouped || scenario.recoupWeek != null) changed = true;
    scenario.recoupmentPct = Math.min(scenario.recoupmentPct, 99.9);
    scenario.recouped = false;
    scenario.recoupWeek = null;
  }
  if (changed) warnings.push('Recoupment estimate capped at 99.9% by sourced non-recoupment; raw simulated profits retained');
}

// A nonprofit run that switched to a commercial run (BRO-5508) holds two
// productions' weeks under one grosses key, often in two theaters, and the
// shows.json dates and venue are the nonprofit's: no model rather than one
// that charges the nonprofit weeks to the commercial capitalization.
const SPLIT_RUN_ERROR = 'Split nonprofit/commercial run: not modelled';

// ---------------------------------------------------------------------------
// Constants & Defaults
// ---------------------------------------------------------------------------

/** Variable cost components (as fraction of gross) */
const COST_COMPONENTS = {
  ccFees: 0.025,           // Credit card processing
  groupSalesCommission: 0.015, // ~5-8% commission on ~20-30% of tickets
  directorRoyalty: 0.015,  // Director/choreographer
  otherVariable: 0.01,     // Insurance variable, misc
};

/**
 * Pre-recoupment author royalty rates (reduced during recoupment period).
 * Post-recoupment, authors shift to royalty pool (% of operating profit).
 */
const AUTHOR_ROYALTY_PRE = {
  musical: 0.045,   // 4.5% of gross (book + music + lyrics combined)
  play: 0.055,      // 5.5% of gross (playwright)
  special: 0.03,    // Solo/special shows
};

/** Post-recoupment royalty pool: % of weekly operating profit */
const ROYALTY_POOL_POST_RECOUP = 0.35;

/**
 * Theater owner share: The weekly nut already includes a fixed theater rent.
 * The theater owner also gets a percentage of gross ABOVE a breakpoint,
 * but only the overage above what's already in the nut.
 *
 * Modeled as: theater_variable = max(0, pct × gross - rentInNut)
 * This avoids double-counting the rent that's already in fixed costs.
 */
const THEATER_DEAL = {
  rentPctOfNut: 0.12,   // ~12% of weekly nut is theater rent (already in fixed costs)
  pctOfGross: 0.07,     // Theater gets 7% of gross OR the fixed rent, whichever is greater
};

/**
 * Variable cost rate defaults by show category.
 * These are the TOTAL pre-recoupment variable deduction from gross,
 * EXCLUDING the theater deal (modeled separately).
 */
const BASE_VARIABLE_RATES = {
  // CC + group sales + author royalty + director + other
  musical:          0.025 + 0.015 + 0.045 + 0.015 + 0.01,  // ~11%
  musicalSpectacle: 0.025 + 0.015 + 0.045 + 0.02  + 0.015, // ~12%
  play:             0.025 + 0.015 + 0.055 + 0.015 + 0.01,  // ~12%
  playStar:         0.025 + 0.02  + 0.055 + 0.015 + 0.015, // ~13% (stars add variable cost)
  special:          0.025 + 0.01  + 0.03  + 0.01  + 0.01,  // ~8.5%
};

/** Range multipliers for three-scenario output */
const SCENARIO_MULTIPLIERS = {
  optimistic:  { variableCost: 0.80, fixedCost: 0.92, grossAdj: 1.02 },
  central:     { variableCost: 1.00, fixedCost: 1.00, grossAdj: 1.00 },
  pessimistic: { variableCost: 1.20, fixedCost: 1.08, grossAdj: 0.97 },
};

/** Preview period defaults */
const PREVIEW_DEFAULTS = {
  grossPctWeek1: 0.45,    // First preview week: 45% of stabilized gross
  grossPctWeek2: 0.60,    // Second week: 60%
  grossPctWeek3: 0.75,    // Third week: 75%
  grossPctWeek4: 0.85,    // Fourth+ week: 85%
  costMultiplier: 1.25,   // 125% of weekly nut during previews (overtime, tech)
};

/** Reserve fund: weeks of operating costs held before declaring recoupment.
 *  Industry standard: 3-4 weeks for open-ended, 1.5 for limited runs. */
const RESERVE_FUND_WEEKS = 3;
const RESERVE_LAG_WEEKS = 8; // shadow, BRO-5073 opts.reserveLag
// opts.reserveIfStated: "capitalization excludes the reserve", "plus a $1M reserve".
const CAP_EXCLUDES_RESERVE = /\b(?:exclud\w*|not\s+includ\w*|plus|in\s+addition\s+to)\b[^.;]{0,40}\breserves?\b/i;

/** Tax credit lag in weeks from opening date */
const TAX_CREDIT_LAG_WEEKS = 78; // ~18 months

/**
 * NYC Musical and Theatrical Production Tax Credit: the amount, the program
 * window and the award lists live in ny-tax-credit.js (BRO-5517). Shows
 * running at any point from Aug 2021 qualify, including COVID reopenings —
 * NOT just shows that opened after 2021.
 */
// SVOG awards were first paid in late May 2021. A run replayed as of an
// earlier date (backtest asOf) had not received one (BRO-5073: Dear Evan
// Hansen replayed at its July 2017 recoupment read 937% with a 2021 grant
// netted off its cap). Live runs are always past this date.
const SVOG_FIRST_AWARDS = new Date('2021-05-25');

/**
 * Estimated-nut era adjustment: cost defaults are calibrated to 2025-26
 * price levels, but grosses are nominal to the show's era. Broadway weekly
 * operating costs inflate ~2.5%/yr, so a 2002 musical's nut was roughly
 * 55-60% of today's equivalent.
 */
const ERA_ANCHOR_YEAR = 2025;
const ERA_DEFLATION_RATE = 0.015;
const ERA_DEFLATOR_FLOOR = 0.5;

/**
 * Broadway theater seat counts, keyed by a distinctive lowercase substring of
 * the venue name. Used to scale ESTIMATED nuts: a play at the 597-seat Hayes
 * costs far less to run weekly than one at an 1,100-seat house.
 */
const THEATER_SEATS = {
  'gershwin': 1933, 'broadway theatre': 1761, 'new amsterdam': 1747, 'palace': 1743,
  'minskoff': 1710, 'st. james': 1709, 'majestic': 1645, 'lyric': 1622,
  'marquis': 1611, 'winter garden': 1526, 'lunt-fontanne': 1519, 'shubert': 1460,
  'neil simon': 1445, 'imperial': 1443, 'hirschfeld': 1424, 'richard rodgers': 1319,
  'august wilson': 1275, 'nederlander': 1235, 'broadhurst': 1156, 'ambassador': 1125,
  "eugene o'neill": 1108, 'barrymore': 1096, 'james earl jones': 1092, 'cort': 1092,
  'vivian beaumont': 1080, 'schoenfeld': 1079, 'jacobs': 1078, 'longacre': 1077,
  'lena horne': 1069, 'brooks atkinson': 1069, 'sondheim': 1055, 'belasco': 1016,
  'music box': 1009, 'studio 54': 1006, 'hudson': 970, 'walter kerr': 945,
  'lyceum': 922, 'golden': 805, 'circle in the square': 776, 'booth': 766,
  'todd haimes': 740, 'american airlines': 740, 'friedman': 650, 'hayes': 597,
};

/** Seat counts each category's default nut is calibrated to */
const NUT_SEAT_ANCHORS = {
  musicalSpectacle: 1700,
  musical: 1400,
  play: 1050,
  playStar: 1050,
  special: 900,
};

/** Above-nut marketing surcharges by show type (incremental above base marketing in the nut) */
const MARKETING_SURCHARGES = {
  openingPush: {
    weeks: [1, 2, 3, 4, 5, 6, 7, 8],
    musicalSpectacle: 200000, musical: 150000, play: 75000, playStar: 75000, special: 50000,
  },
  tonySeasonApprox: {
    weekOfYear: [18, 19, 20, 21, 22, 23],
    musicalSpectacle: 175000, musical: 125000, play: 60000, playStar: 60000, special: 40000,
  },
  holidayApprox: {
    weekOfYear: [47, 48, 49, 50, 51, 52, 1],
    musicalSpectacle: 100000, musical: 75000, play: 40000, playStar: 40000, special: 25000,
  },
};

/** Cost escalation: annual rate applied from week 53 onward */
const ANNUAL_COST_ESCALATION = 0.03;

/** COVID shutdown dates live in run-window.js; re-exported below. */
const COVID_DARK_WEEKS = 78;

/**
 * Known SVOG grants (max $10M per show).
 *
 * BRO-4623: wicked, the-lion-king and aladdin were removed. Disney is a
 * publicly traded company and was ineligible (commercial.json notes, per
 * Variety Mar 2021), and Wicked's research notes record no SVOG. Only add a
 * show here with a cited grant (news report or SBA award list). Keys are
 * commercial.json slugs (tests/unit/cost-split.test.mjs checks). Since BRO-5073
 * the grant is not netted off the cap unless opts.svogCredit is set.
 */
const KNOWN_SVOG = {
  'hamilton': 10000000,
  'book-of-mormon': 10000000,
  'hadestown': 10000000,
  'mj': 10000000,
  'six': 10000000,
  'moulin-rouge': 9900000,
  'aint-too-proud-2019': 10000000,
  'chicago': 10000000,
  'dear-evan-hansen-2016': 10000000,
  'come-from-away-2017': 10000000,
  'mean-girls-2018': 10000000,
  'harry-potter': 10000000,
  'frozen-2018': 10000000,
  'jagged-little-pill-2019': 10000000,
  'tina-2019': 10000000,
};

/** Known star deals — weekly premium + % of gross above threshold.
 *  Unsourced. opts.sourcedStarDeals (shadow, BRO-5029) ignores this list and
 *  reads commercial.json grossParticipation instead. */
const KNOWN_STAR_DEALS = {
  'the-music-man-2022': { weeklyPremium: 350000, grossPct: 0.08, grossThreshold: 1200000 }, // Jackman ($150K+/wk + 10% of gross) + Foster + elaborate production
  'hells-kitchen': { weeklyPremium: 75000, grossPct: 0.03, grossThreshold: 1000000 }, // Alicia Keys creator deal
  'gypsy-2024': { weeklyPremium: 100000, grossPct: 0.02, grossThreshold: 1200000 }, // Audra McDonald
};

/** Shows led by a marquee star, for the star-deal hold only (BRO-9056).
 *  The playStar cost class is a guess from run length and house size, so it
 *  also catches plays with no star (Life of Pi, Peter Pan Goes Wrong). The
 *  "star pay terms not public" hold needs a named star: this list or a
 *  KNOWN_STAR_DEALS entry. A show left off keeps its estimate, as it did
 *  before the hold existed. Add a show only with its star named. */
const STAR_LED_SHOWS = Object.freeze({
  'our-town': 'Jim Parsons', 'oedipus': 'Mark Strong, Lesley Manville', 'all-out': 'Jim Parsons, Ray Romano',
  'othello-2025': 'Denzel Washington, Jake Gyllenhaal', 'glengarry-glen-ross-2025': 'Kieran Culkin, Bob Odenkirk',
  'waiting-for-godot-2025': 'Keanu Reeves', 'good-night-and-good-luck-2025': 'George Clooney',
  'all-in-comedy-about-love-2024': 'John Mulaney', 'the-picture-of-dorian-gray-2025': 'Sarah Snook',
  'purlie-victorious': 'Leslie Odom Jr.', 'call-me-izzy': 'Jean Smart', 'dog-day-afternoon': 'Jon Bernthal',
  'giant': 'John Lithgow', 'death-of-a-salesman': 'Nathan Lane, Laurie Metcalf', 'every-brilliant-thing': 'Daniel Radcliffe',
  'betrayal-2013': 'Daniel Craig, Rachel Weisz', 'lucky-guy-2013': 'Tom Hanks', 'breakfast-at-tiffanys-2013': 'Emilia Clarke',
  'jerusalem-2011': 'Mark Rylance', 'the-great-society-2019': 'Brian Cox', 'the-fear-of-13': 'Adrien Brody',
  'grey-house': 'Laurie Metcalf', 'left-on-tenth-2024': 'Laurie Metcalf', 'billy-crystal-860': 'Billy Crystal',
  'the-piano-lesson-2022': 'Samuel L. Jackson', 'a-dolls-house-2023': 'Jessica Chastain', 'good-night-oscar-2023': 'Sean Hayes',
  'macbeth-2022': 'Daniel Craig', 'pictures-from-home-2023': 'Nathan Lane',
  'the-sign-in-sidney-brusteins-window-2023': 'Oscar Isaac, Rachel Brosnahan', 'plaza-suite-2022': 'Sarah Jessica Parker, Matthew Broderick',
  'sea-wall-a-life-2019': 'Jake Gyllenhaal', 'latin-history-for-morons-2017': 'John Leguizamo', 'all-the-way-2014': 'Bryan Cranston',
  'ohio-state-murders-2022': 'Audra McDonald', 'walking-with-ghosts-2022': 'Gabriel Byrne',
  'the-lifespan-of-a-fact-2018': 'Daniel Radcliffe', 'burn-this-2019': 'Adam Driver, Keri Russell', 'king-lear-2019': 'Glenda Jackson',
  'frankie-and-johnny-in-the-clair-de-lune-2019': 'Audra McDonald, Michael Shannon', 'the-new-one-2018': 'Mike Birbiglia',
  'the-front-page-2016': 'Nathan Lane', 'oh-hello-on-broadway-2016': 'Nick Kroll, John Mulaney', 'fully-committed-2016': 'Jesse Tyler Ferguson',
  'the-crucible-2016': 'Saoirse Ronan', 'blackbird-2016': 'Jeff Daniels, Michelle Williams', 'china-doll-2015': 'Al Pacino',
  'misery-2015': 'Bruce Willis', 'sylvia-2015': 'Matthew Broderick', 'farinelli-and-the-king-2017': 'Mark Rylance',
  'the-iceman-cometh-2018': 'Denzel Washington', 'angels-in-america': 'Andrew Garfield, Nathan Lane',
  'the-parisian-woman-2017': 'Uma Thurman', 'm-butterfly-2017': 'Clive Owen', 'the-terms-of-my-surrender-2017': 'Michael Moore',
  '1984-2017': 'Olivia Wilde', 'six-degrees-of-separation-2017': 'Allison Janney', 'present-laughter-2017': 'Kevin Kline',
  'the-glass-menagerie-2017': 'Sally Field', 'the-present-2017': 'Cate Blanchett', 'fish-in-the-dark-2015': 'Larry David',
  'the-audience-2015': 'Helen Mirren', 'the-heidi-chronicles-2015': 'Elisabeth Moss', 'living-on-love-2015': 'Renee Fleming',
  // Short big-house plays with a star that the first list missed (BRO-9056 follow-up).
  'other-desert-cities': 'Ed Harris, Allison Janney, Julia Louis-Dreyfus', 'much-ado-about-nothing': 'Tom Hiddleston, Hayley Atwell',
  'art-2025': 'Neil Patrick Harris, James Corden, Bobby Cannavale', 'uncle-vanya': 'Steve Carell', 'mcneal-2024': 'Robert Downey Jr.',
  'inter-alia': 'Rosamund Pike', 'small-mouth-sounds': 'Sarah Paulson, Martin Freeman', 'the-testament-of-mary-2013': 'Fiona Shaw',
  'joe-turners-come-and-gone': 'Taraji P. Henson, Cedric the Entertainer', 'therese-raquin-2015': 'Keira Knightley',
  'a-view-from-the-bridge-2015': 'Mark Strong', 'children-of-a-lesser-god-2018': 'Joshua Jackson',
  'its-a-wonderful-life-a-live-radio-play': 'Tituss Burgess, Megan Hilty, Andrew Rannells',
});

/** playStar shows whose full cast was read and has no marquee star (BRO-9056).
 *  The model run warns about any playStar show in neither this set nor
 *  STAR_LED_SHOWS, and holds it (starHoldApplies) until someone reviews it. */
const REVIEWED_NO_STAR = new Set([
  'liberation', 'patriots', 'dana-h-2021', 'a-christmas-carol-2019', 'the-lyons-2012', 'the-skin-of-our-teeth-2022',
  'junk-2017', 'oslo-2017', 'celebrity-autobiography', 'here-there-are-blueberries', 'the-hills-of-california-2024',
  'a-few-good-men', 'the-lehman-trilogy-2021', 'death-of-a-salesman-2022', 'life-of-pi-2023', 'peter-pan-goes-wrong-2023',
  'potus-or-behind-every-great-dumbass-are-seven-women-trying-to-keep-him-alive-2022', 'the-minutes-2022', 'aint-no-mo-2022',
  'the-inheritance-2019', 'king-charles-iii-2015', 'the-little-prince-2022', 'a-christmas-carol-2022', 'slave-play-2021',
  'is-this-a-room-2021', 'pass-over-2021', 'indecent-2017', 'sweat-2017', 'wolf-hall-parts-one-and-two-2015',
]);

/** True when the star-deal hold may fire: a named star or a known deal (BRO-9056). */
function isStarLed(slug) {
  return !!KNOWN_STAR_DEALS[slug] || Object.prototype.hasOwnProperty.call(STAR_LED_SHOWS, slug);
}

/** A playStar show nobody has read the cast of for a star (BRO-9056). */
function isUnreviewedStarPlay(slug, category) {
  return category === 'playStar' && !isStarLed(slug) && !REVIEWED_NO_STAR.has(slug);
}

/** Whether the star-deal hold applies: a named star or a known deal, or a
 *  playStar show not yet reviewed (held until someone checks its cast, as
 *  before BRO-9056). A reviewed play with no star keeps its estimate. */
function starHoldApplies(slug, category) {
  return isStarLed(slug) || isUnreviewedStarPlay(slug, category);
}

/** Closing costs: strike, crew buyout, contract termination.
 *  Proportional to show size. Quick flops pay these on a near-empty treasury. */
const CLOSING_COSTS = {
  musicalSpectacle: 500000,  // Large scenic teardown
  musical: 300000,           // Standard scenic + crew
  play: 150000,              // Minimal scenic
  playStar: 200000,          // Moderate
  special: 75000,            // Minimal
};

/** Max simulation weeks (10 years) */
const MAX_SIMULATION_WEEKS = 520;

// ---------------------------------------------------------------------------
// Model Functions
// ---------------------------------------------------------------------------

/**
 * Classify a show for variable cost rate selection.
 */
function classifyShow(show) {
  const type = show.type || 'musical';
  const venue = show.venue || '';
  const title = (show.title || '').toLowerCase();

  // Spectacle musicals: large theaters + known spectacle indicators
  // (Great Comet: immersive Imperial rebuild, 30+ cast — spectacle-scale nut)
  const spectacleKeywords = /cirque|spider|lion king|phantom|wicked|frozen|aladdin|mary poppins|little mermaid|great comet/i;
  const isSpectacle = type === 'musical' && spectacleKeywords.test(title);

  // Star-driven plays: short limited runs at larger houses. Star-vehicle
  // economics (above-scale salaries, premium pricing) need a >=850-seat house;
  // a short run at the 597-seat Hayes is just a small play, not a star play.
  const seats = getTheaterSeats(venue);
  const isStarPlay = type === 'play' && show.closingDate && show.openingDate &&
    (new Date(show.closingDate) - new Date(show.openingDate)) < 180 * 86400000 && // < 6 months
    (seats === null || seats >= 850);

  if (type === 'special' || isSoloShow(show)) return 'special';
  if (isSpectacle) return 'musicalSpectacle';
  if (isStarPlay) return 'playStar';
  if (type === 'play') return 'play';
  return 'musical';
}

/**
 * Solo / one-person shows: 'special' economics (tiny cast, minimal crew,
 * low variable rate, minimal closing costs) regardless of the play/special
 * type label in shows.json.
 */
function isSoloShow(show) {
  const title = (show.title || '').toLowerCase();
  return /\bsolo\b|one.?(?:man|woman|person)\s+show/i.test(title) ||
    /prima facie|just for us|fleabag|mike birbiglia|alex edelman|colin quinn|john mulaney|derren brown/i.test(title);
}

/**
 * Deflate a 2025-anchored estimated cost to the show's opening-year price level.
 */
function eraDeflator(openingDate, opts = {}) {
  const year = openingDate ? parseInt(String(openingDate).split('-')[0], 10) : ERA_ANCHOR_YEAR;
  if (!year || year >= ERA_ANCHOR_YEAR) return 1;
  // opts.eraIndex (BRO-5651): the sourced cost index (Equity minimum, about
  // 3%/yr) in place of the flat 1.5%/yr, which left a 2014 star play at 85%
  // of a 2025 nut where the index says 69%. Lazy: cost-for-week requires this module.
  // A malformed date keeps the flat path (costIndexAt throws on one).
  if (opts.eraIndex && Number.isFinite(Date.parse(openingDate))) {
    const { costIndexAt, FALLBACK_AS_OF } = require('./cost-for-week');
    return Math.max(Math.min(costIndexAt(openingDate) / costIndexAt(FALLBACK_AS_OF), 1), ERA_DEFLATOR_FLOOR);
  }
  return Math.max(Math.pow(1 - ERA_DEFLATION_RATE, ERA_ANCHOR_YEAR - year), ERA_DEFLATOR_FLOOR);
}

/** Look up seat count from a venue name; null when unknown. */
function getTheaterSeats(venueName) {
  const venue = (venueName || '').toLowerCase();
  if (!venue) return null;
  for (const [key, count] of Object.entries(THEATER_SEATS)) {
    if (venue.includes(key)) return count;
  }
  return null;
}

/**
 * Scale an estimated nut by venue size relative to the category's anchor house.
 * Returns 1 when the venue is unknown.
 */
// BRO-6720: a musical that ran this many weeks or more is a hit, and a hit in
// a small house still pays a full cast, band and crew. The venue shrink on an
// estimated nut understated the cost of long runs and overstated their return.
const LONG_RUN_WEEKS = 78;
// Older long runs (the 2008-2011 reported-recouped musicals) fit the shrink;
// the backtest turns two of them into losses with the floor. Modern runs only.
const LONG_RUN_FROM = '2015-01-01';

function runWeeksOf(show, now = Date.now()) {
  const open = Date.parse(show.openingDate);
  if (!Number.isFinite(open)) return 0;
  const close = Date.parse(show.closingDate);
  const end = Number.isFinite(close) && close < now ? close : now;
  return Math.max(0, (end - open) / 6048e5);
}

function venueSizeFactor(show, category, opts = {}) {
  const seats = getTheaterSeats(show.venue);
  if (!seats) return 1;
  const anchor = NUT_SEAT_ANCHORS[category] || NUT_SEAT_ANCHORS.musical;
  const longMusical = opts.longRunVenueFloor !== false && /^musical/.test(category) &&
    runWeeksOf(show, opts.asOf ? new Date(opts.asOf).getTime() : opts.now) >= LONG_RUN_WEEKS && show.openingDate >= LONG_RUN_FROM;
  return Math.min(Math.max(seats / anchor, longMusical ? 1 : 0.65), 1.2);
}

/**
 * Get the base variable cost rate for a show category.
 */
function getBaseVariableRate(category) {
  return BASE_VARIABLE_RATES[category] || BASE_VARIABLE_RATES.musical;
}

/**
 * Calculate the pre-recoupment author royalty rate for a show type.
 */
function getAuthorRoyaltyPre(showType) {
  return AUTHOR_ROYALTY_PRE[showType] || AUTHOR_ROYALTY_PRE.musical;
}

/**
 * Calculate theater OVERAGE cost for a given week.
 * The fixed rent is already included in the weekly nut.
 * This calculates the additional variable share the theater gets
 * when gross × pct exceeds the fixed rent.
 */
function calcTheaterOverage(weeklyGross, weeklyNut) {
  const rentInNut = weeklyNut * THEATER_DEAL.rentPctOfNut;
  const pctShare = weeklyGross * THEATER_DEAL.pctOfGross;
  // Theater gets the GREATER of fixed rent or pct of gross.
  // Since fixed rent is already in the nut, we only add the overage.
  return Math.max(0, pctShare - rentInNut);
}

/**
 * Shadow running-cost path (BRO-5073, --opt=stepSmall|stepLate|costGrowth).
 * The live path is full cost to week 52, x0.93 to week 104, x0.88 after.
 *   stepSmall   x0.96 / x0.93 instead of x0.93 / x0.88
 *   stepLate    the same cuts a half-year later (after weeks 78 and 156)
 *   costGrowth  costs rise COST_GROWTH_RATE a year from opening (union
 *               escalators), on top of whichever step-downs apply
 * @param {number} weekNumber
 * @param {{ stepSmall?: boolean, stepLate?: boolean, costGrowth?: boolean }} path
 */
const COST_GROWTH_RATE = 0.035;
function costPathFactor(weekNumber, path) {
  const [y2, y3] = path.stepSmall ? [0.96, 0.93] : [0.93, 0.88];
  const [w2, w3] = path.stepLate ? [78, 156] : [52, 104];
  const step = weekNumber > w3 ? y3 : weekNumber > w2 ? y2 : 1;
  const growth = path.costGrowth ? Math.pow(1 + COST_GROWTH_RATE, (weekNumber - 1) / 52) : 1;
  return step * growth;
}

/**
 * Shadow variable-cost shape (BRO-5073, --opt=varBand|varOverage). Live
 * deducts a flat ~11% of gross plus any theater overage. u/Boring_Waltz_9545's
 * weekly posts deduct more as gross rises against cost: about 12% of gross
 * below 0.9x cost, about 23.5% at 1.5x and up (inference, so shadow only).
 *   varBand     total deductions ramp linearly from VAR_BAND.low at 0.9x
 *               cost to VAR_BAND.high at 1.5x; the extra over live is added
 *   varOverage  the same deduction at 1.5x, but charged only on gross above
 *               the weekly cost (theater and royalty steps on overages):
 *               OVERAGE_RATE = (0.235 - 0.11) x 1.5 / 0.5
 *   varBandMusicals  varBand for musicals only (his posts are mostly musicals)
 *   varOverageMusicals  varOverage for musicals only (BRO-5091)
 *   varBandMusicalsRamp varBand for musicals only, phased in from week 26
 *               to week 78 (VAR_RAMP, BRO-5091): the timing test's fast
 *               recoupers (under ~45 weeks) carry no such gap, the long-run
 *               hits a steady $110-160K a week the live model leaves out.
 *               Windows 0-52 and 30-60 pushed Hairspray, Jersey Boys,
 *               Kinky Boots and Merrily out of band; 39-91 and 52-104 did less.
 *               Weeks are the schedule index (estimated previews plus
 *               gap-filled weeks), so a little ahead of weeks played. The
 *               window was tuned on the rows it is scored on: promote only
 *               after a holdout check. Plays are never ramped.
 *   varBandMusicalsCited varBandMusicals only on a cited running cost (not
 *               all-in or breakeven); live for musicals (BRO-5598)
 * Returns the extra variable cost in dollars (0 when neither is set).
 */
const VAR_BAND = { fromRatio: 0.9, toRatio: 1.5, low: 0.12, high: 0.235 };
const OVERAGE_RATE = 0.375;
const VAR_RAMP = { from: 26, to: 78 };
function extraVariableCost(adjGross, nut, liveDeductions, path) {
  if (!path || !(nut > 0) || !(adjGross > 0)) return 0;
  if (path.varBand) {
    const t = Math.min(1, Math.max(0, (adjGross / nut - VAR_BAND.fromRatio) / (VAR_BAND.toRatio - VAR_BAND.fromRatio)));
    return Math.max(0, (VAR_BAND.low + (VAR_BAND.high - VAR_BAND.low) * t) * adjGross - liveDeductions);
  }
  if (path.varOverage) return OVERAGE_RATE * Math.max(0, adjGross - nut);
  return 0;
}

/**
 * Calculate weekly operating profit for ONE week.
 *
 * Pre-recoupment: variable costs = base rate × gross + theater deal
 * Post-recoupment: add royalty pool (35% of operating profit)
 *
 * @param {number} weeklyGross - Broadway League reported gross
 * @param {number} weeklyNut - Fixed weekly operating costs
 * @param {number} baseVarRate - Base variable cost rate (excl theater)
 * @param {boolean} isPostRecoup - Whether recoupment has been reached
 * @param {number} weekNumber - Week number from opening (for cost escalation)
 * @param {boolean} isPreview - Whether this is a preview week
 * @param {number} scenarioMult - Scenario multiplier object
 * @param {object} [costPath] - shadow cost path (costPathFactor); live passes none
 * @returns {{ profit: number, variableCosts: number, theaterCost: number, fixedCosts: number }}
 */
function calcWeeklyProfit(weeklyGross, weeklyNut, baseVarRate, isPostRecoup, weekNumber, isPreview, scenarioMult, totalWeeks, showType, showCategory, costPath) {
  const mult = scenarioMult || SCENARIO_MULTIPLIERS.central;
  const adjGross = weeklyGross * mult.grossAdj;

  // Variable costs (percentage of gross, excluding theater)
  // Post-recoupment: REMOVE author royalty from base rate (replaced by royalty pool)
  let effectiveVarRate = baseVarRate;
  if (isPostRecoup) {
    const authorRate = AUTHOR_ROYALTY_PRE[showType] || AUTHOR_ROYALTY_PRE.musical;
    effectiveVarRate = baseVarRate - authorRate; // Authors shift to profit pool
  }
  const adjVarRate = effectiveVarRate * mult.variableCost;
  const variableCosts = adjGross * adjVarRate;

  // Theater cost: max(floor, pct of gross)
  const theaterCost = calcTheaterOverage(adjGross, weeklyNut);

  // Fixed costs: phased model reflecting how costs change over a run.
  // The weeklyNut we have is typically the steady-state cost.
  // Phase 1 (weeks 1-26): Full nut (launch period, original cast/stars)
  // Phase 2 (weeks 27-52): Full nut (steady state, year 1)
  // Phase 3 (weeks 53-104): Nut × 0.93 (year 2+: cast replacements save ~7%, reduced marketing)
  // Phase 4 (weeks 105+): Nut × 0.88 (mature run: further optimization, but offset by union escalators)
  let fixedCosts = weeklyNut * mult.fixedCost;
  if (costPath) {
    fixedCosts *= costPathFactor(weekNumber, costPath); // shadow, BRO-5073
  } else if (weekNumber > 104) {
    fixedCosts *= 0.88; // Mature run cap — no further reduction
  } else if (weekNumber > 52) {
    fixedCosts *= 0.93;
  }
  // No additional deflation for long runs — Broadway costs inflate over time.
  // The 0.88 floor already captures cast replacement savings and optimization.

  // Shadow variable-cost shape against this week's running cost (BRO-5073).
  const musical = !/^play/.test(showCategory || '');
  const bandPath = costPath && musical && (costPath.varBandMusicals || costPath.varBandMusicalsRamp) ? { ...costPath, varBand: true }
    : costPath && musical && costPath.varOverageMusicals ? { ...costPath, varOverage: true } : costPath;
  const ramp = costPath && musical && costPath.varBandMusicalsRamp ? Math.min(1, Math.max(0, weekNumber - VAR_RAMP.from) / (VAR_RAMP.to - VAR_RAMP.from)) : 1;
  const extraVar = costPath ? extraVariableCost(adjGross, fixedCosts, variableCosts + theaterCost, bandPath) * mult.variableCost * ramp : 0;

  // Preview cost premium
  if (isPreview) {
    fixedCosts *= PREVIEW_DEFAULTS.costMultiplier;
  }

  // Marketing surcharges (scaled by show type)
  const cat = showCategory || 'musical';
  if (weekNumber <= 8) {
    fixedCosts += MARKETING_SURCHARGES.openingPush[cat] || MARKETING_SURCHARGES.openingPush.musical;
  }

  // Pre-recoupment operating profit
  let operatingProfit = adjGross - variableCosts - extraVar - theaterCost - fixedCosts;

  // Post-recoupment: royalty pool takes 35% of operating profit
  if (isPostRecoup && operatingProfit > 0) {
    const royaltyPool = operatingProfit * ROYALTY_POOL_POST_RECOUP;
    operatingProfit -= royaltyPool;
  }

  return {
    profit: operatingProfit,
    variableCosts: variableCosts + extraVar,
    theaterCost,
    fixedCosts,
    adjGross,
  };
}

/**
 * Estimate preview period weekly grosses as a ramp.
 */
function getPreviewGrossMultiplier(previewWeek) {
  if (previewWeek <= 1) return PREVIEW_DEFAULTS.grossPctWeek1;
  if (previewWeek <= 2) return PREVIEW_DEFAULTS.grossPctWeek2;
  if (previewWeek <= 3) return PREVIEW_DEFAULTS.grossPctWeek3;
  return PREVIEW_DEFAULTS.grossPctWeek4;
}

/**
 * Gross-multiple anchor (BRO-9398). How many times its capitalization a show
 * has grossed, against how many weeks it took, is a better guide to how much
 * it has paid back than the weekly running cost the simulation charges: that
 * cost is a guess or a secondhand figure, and the recoupment % moves about 3
 * points per 1% of cost on a show grossing close to it (Buena Vista Social
 * Club: $700K analyst cost read 42% the month it recouped; $560K reads 100%).
 *
 * Fitted on the 72 reported recoupments in the timing backtest: at the week a
 * show recouped, its cumulative gross / capitalization was about
 * exp(a) * weeks^b (musicals a -0.514 b 0.526: 4.8x at 52 weeks; plays a
 * -0.189 b 0.496: 2.8x at 12 weeks), with half the spread of the simulation's
 * error (sd of log 0.23 / 0.19 against 0.68 / 0.66).
 *
 * Each scenario becomes (1 - w) x simulation + w x multiple, w = 0.6 from week
 * 12 (ramped from 0 at week 4: a run's first weeks carry preview and opening
 * costs the multiple does not see). The multiple keeps 40% of the simulation
 * so a show with a heavy weekly cost (Death Becomes Her, Cabaret 2024) still
 * reads low. Running shows only: on the 8 closed shows with a reported partial
 * loss the blend read the expensive flops far too high (Death Becomes Her 17 ->
 * 38 of a reported 0, The Great Comet 30 -> 60 of 10-20; displayed error 5.8 ->
 * 12.4), so a closed show's loss size stays on the simulation.
 * Low and high take the multiple at exp(-/+0.35), sized so about 80%
 * of the recoupment weeks fall inside the range (the old range held 38 of 72).
 * Weight and band were chosen by five-fold cross-validation by show (out of
 * sample: mean distance from 100% at the recoupment week 36.4 -> 22.8). With
 * these constants, over the 72 recoupment weeks: mean distance 36.4 -> 24.5
 * points (median 24.1 -> 15.7), within 15 points 21 -> 35, range holds 100%
 * 38 -> 55; central >= 100 on a failed or not-yet-recouped checkpoint 8 -> 5
 * of 112; closed shows unchanged. Official runs:
 * backtest-recoupment-ground-truth.js --timing (MAE 13.1 -> 6.6, no group
 * worse) and the default reported-truth run (unchanged, 0 new false recouped).
 */
// The curve's a and b are refit weekly from new reported recoupments
// (scripts/refit-recoupment-calibration.js, data/recoupment-calibration.json);
// the figures here are the fallback when that file is missing.
const GROSS_MULTIPLE_CALIBRATED = (costPrior.loadCalibration() || {}).grossMultiple || {};
const curveOf = (fit, fallback) => (fit && Number.isFinite(fit.a) && Number.isFinite(fit.b) ? { a: fit.a, b: fit.b } : fallback);
const GROSS_MULTIPLE_FALLBACK = Object.freeze({ musical: { a: -0.514, b: 0.526 }, play: { a: -0.189, b: 0.496 } });
const GROSS_MULTIPLE = {
  musical: curveOf(GROSS_MULTIPLE_CALIBRATED.musical, GROSS_MULTIPLE_FALLBACK.musical),
  play: curveOf(GROSS_MULTIPLE_CALIBRATED.play, GROSS_MULTIPLE_FALLBACK.play),
  weight: 0.6,
  rampFrom: 4,
  rampTo: 12,
  band: 0.35,
};
function grossMultipleWeight(weeks) {
  const { weight, rampFrom, rampTo } = GROSS_MULTIPLE;
  return weight * Math.min(1, Math.max(0, (weeks - rampFrom) / (rampTo - rampFrom)));
}
/**
 * @param {object} results - the three scenarios, changed in place
 * @param {Array<{gross:number}>} schedule - played weeks of this production
 * @param {number} cap - capitalization (net of any SVOG netted off it)
 * @param {string} category - classifyShow category
 * @param {{ excludedCreditPct?: number, capForPct?: number }} [o]
 *   excludedCreditPct: a NY tax credit the run leaves out (the "returned so far"
 *   basis), taken off the multiple too; capForPct: the simulation's
 *   denominator, so cumulativeProfit stays pct x capForPct (model-return-v2
 *   rebuilds the % from it). The simulation's own figures stay as
 *   simulatedPct / simulatedProfit.
 */
function anchorToGrossMultiple(results, schedule, cap, category, o = {}) {
  const weeks = Math.min(schedule.length, 520); // the simulation's own cap
  const weight = grossMultipleWeight(weeks);
  if (!(weight > 0) || !(cap > 0)) return null;
  const fit = /^musical/.test(category) ? GROSS_MULTIPLE.musical : GROSS_MULTIPLE.play;
  const multiple = schedule.slice(0, weeks).reduce((sum, w) => sum + (w.gross || 0), 0) / cap;
  const raw = 100 * multiple / Math.exp(fit.a + fit.b * Math.log(weeks));
  const band = Math.exp(GROSS_MULTIPLE.band);
  // The credit comes off after the band, so the range keeps its order.
  const excluded = o.excludedCreditPct || 0;
  const pct = raw - excluded;
  const at = { optimistic: raw * band - excluded, central: pct, pessimistic: raw / band - excluded };
  for (const [name, scenario] of Object.entries(results)) {
    if (!at[name] && at[name] !== 0) continue;
    const v = (1 - weight) * scenario.recoupmentPct + weight * at[name];
    scenario.simulatedPct = scenario.recoupmentPct;
    scenario.recoupmentPct = Math.round(v * 10) / 10;
    scenario.recouped = v >= 100;
    if (!scenario.recouped) scenario.recoupWeek = null;
    if (o.capForPct > 0) {
      scenario.simulatedProfit = scenario.cumulativeProfit;
      scenario.cumulativeProfit = Math.round(v / 100 * o.capForPct);
    }
  }
  return { weight, multiple, pct, weeks };
}

/** Schedule rows of this production: dated rows from before its previews (an earlier production sharing the grosses key) are left out. */
function ownProductionWeeks(schedule, show) {
  // Two weeks' slack before previews; ten before opening when the previews date is unknown.
  const start = show.previewsStartDate ? Date.parse(show.previewsStartDate) - 14 * 86400000 : Date.parse(show.openingDate || '') - 70 * 86400000;
  if (!Number.isFinite(start)) return schedule;
  const from = new Date(start).toISOString().slice(0, 10);
  return schedule.filter((w) => !w.date || w.date >= from);
}

/**
 * Calculate recoupment for a single show.
 *
 * @param {object} show - Show data from shows.json
 * @param {object} commercial - Commercial data from commercial.json
 * @param {object} grossesAllTime - From grosses.json { gross, performances, attendance }
 * @param {object} grossesWeekly - From grosses-history.json { [weekDate]: { gross, capacity, atp, attendance, performances } }
 * @param {object} [opts]
 * @param {boolean} [opts.previewsFromWeekly] - (BRO-5002) estimate only the
 *   preview weeks the weekly history does not already cover. Live for every
 *   category (ALL_LIVE_OPTS, BRO-6217); false restores the old double count.
 * @param {boolean} [opts.reconcilePreviews] - backtest only (BRO-9964). Skip a
 *   synthetic preview when every Broadway week and the lifetime sum agree.
 * @param {boolean} [opts.playedWeeksOnly] - shadow only (BRO-5003): count a
 *   running show's weeks to today, not to an announced closing date. Off
 *   (live behavior) by default.
 * @param {boolean} [opts.ownRunOnly] - shadow only (BRO-4989): drop weekly
 *   rows from outside this production's previews..closing window, which an
 *   earlier production sharing the grosses key leaves behind (Cabaret 2024
 *   ran on 239 weeks back to 2001). Off (live behavior) by default.
 * @param {boolean} [opts.sourcedStarDeals] - shadow only (BRO-5029): star
 *   deals come only from sourced commercial.grossParticipation entries; a
 *   star-driven show with none returns starDealUnknown (held), never a guessed
 *   premium. Off (live behavior) by default. Before a live switch the
 *   checker must rule whether a reported weeklyRunningCost already holds the
 *   star's guarantee (and the playStar rate its share): the charge here is
 *   on top of both.
 * @returns {object} RecoupmentModelResult
 */
/**
 * Musical calibration (BRO-5598): three former shadow options are live for
 * musicals only, so the live play bar is unchanged.
 *   previewsFromWeekly  estimate only the preview weeks the weekly grosses
 *                       do not already cover (BRO-5002: they were counted
 *                       twice). Moved to ALL_LIVE_OPTS by BRO-6217.
 *   datedCosts          each week's cost from its own date (cost index, BRO-4989)
 *   varBandMusicalsCited the varBand deduction shape (BRO-5073), only on a cited
 *                       running cost: an estimated cost was fitted to the old
 *                       flat deduction, and an all-in or breakeven figure
 *                       already holds the gross-linked costs
 *   varBandMusicalsWaltz, varBandMusicalsReported (BRO-5872) the same band on
 *                       an analyst's (Boring Waltz) cost and on every
 *                       reported musical cost (trade-reported, SEC filing,
 *                       producer-confirmed), cited or not: those leave
 *                       royalties out too, so the flat ~11% read musicals
 *                       about 2x high. While Reported is on, Cited adds
 *                       nothing; each stays a separate switch for shadow
 *                       runs. A flagged estimate (isEstimate) keeps the flat
 *                       path, and the lifetime tier keeps its blended rate.
 *   capScaledMusicals (BRO-6188) constrain an unanchored pre-2020 estimated
 *                       weekly nut by a known capitalization (16 weeks).
 *                       Reported truth MAE 7.3 -> 3.7; timing 14.6 -> 12.7,
 *                       no timing row worse and no new false recouped.
 *                       Trade-off: Evita 2012's existing false positive
 *                       rises from 124% to 161%; an estimated cost stays
 *                       estimated. Offering ceilings and comparables stay out.
 * Timing backtest, musicals: MAE 18.4 -> 14.1 -> 11.5 (BRO-5872), inside 34 ->
 * 37 -> 39; reported truth musicals 4.6 -> 3.7 -> 3.2; displayed closed-musical
 * finals with a reported outcome 14.3 -> 5.8; 0 new false recouped. An
 * explicit false in opts turns one off (shadow comparisons).
 */
const MUSICAL_LIVE_OPTS = Object.freeze({ datedCosts: true, varBandMusicalsCited: true, varBandMusicalsWaltz: true, varBandMusicalsReported: true, capScaledMusicals: true });
// Keyed on classifyShow (the category the variable-cost rates use), so opera
// counts as a musical and a solo show ('special') keeps the old path.
// An explicit undefined in opts leaves the default on.
// Plays (BRO-5607): impliedCost, the weekly cost a reported recoupment date
// pins (lib/implied-recoup-cost.js). Reported-truth plays: Romeo + Juliet 99 -> 141 (error 1 -> 0),
// no group worse; timing unchanged (never under asOf).
// Plays (BRO-5651): eraIndex, an estimated nut deflated by the sourced cost
// index (pre-2020 star plays read far under at their reported recoupment:
// All the Way, Sea Wall / A Life); costSplit, a cost tagged all-in loses its
// royalties and percentage rent, which the model charges again (The Play That
// Goes Wrong's SEC average; play EXTRA_VARIABLE is 0, so that is all it does).
// Truth rows: timing plays MAE 17.8 -> 10.1, inside 12 -> 14 of 23, no play
// row worse; reported-truth plays 9.7 -> 5.3, no row worse, 0 new false
// recouped. Live outputs move for about half the plays with a cap, mostly up
// 5-20 points (every pre-2025 estimated nut is lower).
// eraIndex stays off for musicals: alone it moved their timing MAE 13.7 -> 15.8.
const PLAY_LIVE_OPTS = Object.freeze({ impliedCost: true, eraIndex: true, costSplit: true, costPrior: true });
// Every category (BRO-6217, launch audit M02/M03/M05):
//   previewsFromWeekly  real pre-opening weekly rows are the previews (live
//                       for musicals since BRO-5598); plays and specials
//                       estimated them on top too (Our Town: 18 real rows +
//                       3 estimated = 21 weeks).
//   costBasis           a cost typed breakeven or all-in becomes the fixed
//                       nut the simulation charges (cost-split.js), instead of
//                       charging the break-even gross as a running cost.
// reserveIfStated stays shadow (launch audit M05): dropping the added reserve
// moved the timing backtest's musical MAE 13.4 -> 18.4 and put one more show
// at 100% 26 weeks before its announcement. Producers hold an operating
// reserve out of profits before they distribute, on top of what the raise
// budgeted, and a closed show's % already leaves the reserve out (capForPct).
// grossMultiple (BRO-9398): each scenario blended with the gross multiple
// (anchorToGrossMultiple). Timing MAE at recoupment 20 -> 9.5, inside 31 -> 42
// of 72, no group worse; reported truth unchanged, 0 new false recouped.
const ALL_LIVE_OPTS = Object.freeze({ previewsFromWeekly: true, costBasis: true, grossMultiple: true });
function withMusicalDefaults(show, opts) {
  const category = classifyShow(show);
  const live = { ...ALL_LIVE_OPTS, ...(/^musical/.test(category) ? MUSICAL_LIVE_OPTS : /^play/.test(category) ? PLAY_LIVE_OPTS : {}) };
  const set = Object.fromEntries(Object.entries(opts).filter(([, v]) => v !== undefined));
  return { ...live, ...set };
}

/**
 * opts.capEstimate (BRO-5849, shadow behind --opt=capComparables): a record with
 * no capitalization runs on a comparables figure ({value, low, high, n},
 * lib/cap-comparables.js). The guess fills a COPY of the record, never the
 * stored `capitalization`; the result carries it as capitalizationEstimate and
 * its quality is capped at 'medium' (never raised). A run that also rests on another guess (an estimated or type-default cost) is forced to 'low', which the display floor hides. Leave-one-out backtest: scripts/backtest-cap-comparables.js. A record with its own figure ignores it.
 */
function withCapEstimate(run, commercial, opts) {
  const est = opts.capEstimate;
  if (!(est && est.value > 0) || commercial.capitalization) return null;
  const { capEstimate, ...rest } = opts;
  const res = run({ ...commercial, capitalization: est.value, capitalizationBasis: 'comparables' }, rest);
  if (res.error) return res;
  res.capitalizationEstimate = { value: est.value, low: est.low, high: est.high, n: est.n };
  res.warnings.unshift(`Capitalization $${Math.round(est.value / 1000)}K is a comparables estimate (${est.n} shows, range $${Math.round(est.low / 1000)}K to $${Math.round(est.high / 1000)}K)`);
  if (res.dataQuality === 'high') res.dataQuality = 'medium';
  // Two guesses stacked: hidden by the display floor (meetsModelQualityFloor rejects 'low').
  if (modelInputBasis(commercial, res).some((b) => b.input !== 'capitalization')) res.dataQuality = 'low';
  return res;
}

/** A weekly cost that came from the Reddit analyst (u/Boring_Waltz_9545's posts). */
function isWaltzWeeklyCost(commercial) {
  if (!(commercial && commercial.weeklyRunningCost > 0)) return false;
  return commercial.costMethodology === 'reddit-standard' || costSourceBasis(commercial.weeklyRunningCostSource) === 'reddit';
}

/**
 * opts.costBasis: the fixed nut behind a cost typed breakeven or all-in
 * (cost-split.js fixedNutFromBasis); null for a running cost, so a running
 * figure keeps every other path (costSplit included) exactly as before.
 */
function typedBasisNut(opts, commercial, category, weekly) {
  if (!opts.costBasis || !commercial.weeklyRunningCost) return null;
  const r = fixedNutFromBasis(commercial, commercial.weeklyRunningCost, getBaseVariableRate(category), THEATER_DEAL, weekly);
  return r.basis === 'running' && !r.rejected ? null : r;
}

function calculateRecoupment(show, commercial, grossesAllTime, grossesWeekly, opts = {}) {
  opts = withMusicalDefaults(show, opts);
  const filled = withCapEstimate((c, o) => calculateRecoupment(show, c, grossesAllTime, grossesWeekly, o), commercial, opts);
  if (filled) return filled;
  const warnings = [];
  if (isConvertedToCommercial(commercial)) return { error: SPLIT_RUN_ERROR, warnings: [SPLIT_RUN_ERROR] };
  // opts.impliedCost (BRO-5607): a reported recoupment date pins the weekly
  // cost (lib/implied-recoup-cost.js). Never under asOf: a replay must not
  // see a recoupment announced after its date.
  if (opts.impliedCost && !opts.asOf) {
    const implied = impliedCostFor(show, commercial, grossesAllTime, grossesWeekly, opts);
    if (implied.nut) {
      const res = calculateRecoupment(show, withNut(commercial, implied.nut), grossesAllTime, grossesWeekly, { ...opts, impliedCost: false });
      if (!res.error) {
        res.warnings.unshift(`Weekly cost $${Math.round(implied.nut / 1000)}K implied by the reported recoupment (${implied.date}), in place of $${Math.round((commercial.weeklyRunningCost || estimateWeeklyNut(show, commercial, { eraIndex: !!opts.eraIndex, capScaledMusicals: !!opts.capScaledMusicals, costPrior: !!opts.costPrior })) / 1000)}K`);
        res.impliedNut = implied.nut;
        // A fitted cost is not a reported one: keep the record's quality.
        res.weeklyFixedCostSource = 'implied';
        res.dataQuality = dataQualityOf(commercial, grossesAllTime, opts);
        return res;
      }
    }
  }
  if (opts.ownRunOnly) {
    const own = weeksInOwnRun(grossesWeekly, show);
    if (own.dropped.length && opts.reconcilePreviews) opts = { ...opts, reconcilePreviews: false };
    if (own.dropped.length) warnings.push(`Dropped ${own.dropped.length} weekly rows from outside this production's run (${own.dropped[0]}..${own.dropped[own.dropped.length - 1]})`);
    grossesWeekly = own.weekly;
  }

  // Backtest only (BRO-4989): run the model as it stood on a past date
  // (a reported figure's as-of date): weekly rows after it are dropped, the
  // run ends there, and a show still running then is treated as running.
  const asOf = opts.asOf ? new Date(opts.asOf) : null;
  const weeklyUncut = grossesWeekly; // a cost quote's period may lie past asOf
  if (asOf) {
    if (Number.isNaN(asOf.getTime())) return { error: 'Bad asOf date', warnings: ['Bad asOf date'] };
    const iso = asOf.toISOString().slice(0, 10);
    grossesWeekly = Object.fromEntries(Object.entries(grossesWeekly || {}).filter(([d]) => d <= iso));
    if (!Object.keys(grossesWeekly).length) return { error: 'No weekly grosses before asOf', warnings: ['No weekly grosses before asOf'] };
    grossesAllTime = null; // a cumulative total cannot be cut at a date
  }
  const now = asOf || new Date();

  // --- Inputs ---
  // Shadow (BRO-5677, opts.capMaxHaircut): a Form D ceiling ('maximum'
  // basis) is scaled to a typical actual raise (lib/cap-max-haircut.js).
  const haircut = haircutCapitalization(commercial, opts.capMaxHaircut);
  const capitalization = haircut.capitalization;
  if (!capitalization) {
    return { error: 'No capitalization data', warnings: ['Missing capitalization'] };
  }
  if (haircut.factor) warnings.push(`Capitalization is an offering ceiling: scaled by ${haircut.factor} to $${Math.round(capitalization / 1000)}K`);

  const category = classifyShow(show);
  // opts.costBasis (BRO-5093, live since BRO-6217 M03): a breakeven or all-in figure is
  // turned back into the fixed nut the rest of the model expects. The
  // reserve and tax-credit estimate follow it (they are weeks of the real
  // nut), and costSplit is skipped so the share is not taken off twice.
  const basisNut = typedBasisNut(opts, commercial, category, weeklyUncut);
  const nutScale = opts.nutScale > 0 ? opts.nutScale : 1; // analysis hook (BRO-9398): scales every week's cost
  const weeklyNut = nutScale * (basisNut ? basisNut.nut : commercial.weeklyRunningCost || estimateWeeklyNut(show, commercial, { eraIndex: !!opts.eraIndex, capScaledMusicals: !!opts.capScaledMusicals, costPrior: !!opts.costPrior }));
  // opts.costSourcedOnly (shadow, BRO-5073): a weekly cost with no cited
  // source counts as 'unsourced', and only a cited cost lifts quality (a
  // methodology label with no cost behind it does not).
  const costUnsourced = !!(opts.costSourcedOnly && commercial.weeklyRunningCost && !isCitedReportedWeeklyCost(commercial));
  const nutSource = costUnsourced ? 'unsourced' : commercial.weeklyRunningCost ? 'reported' : 'estimated';
  if (nutSource === 'estimated') {
    warnings.push('Weekly running cost estimated from show type');
  }
  if (basisNut && basisNut.basis !== 'running') warnings.push(`Weekly cost is ${basisNut.basis}: fixed nut ${Math.round(basisNut.nut)}${basisNut.gross ? ` at ${basisNut.fromPeriod ? 'the quoted period\'s average gross' : 'a gross equal to the figure (no period in the quote)'} ${Math.round(basisNut.gross)}` : ''}`);
  if (basisNut && basisNut.rejected) warnings.push(`Weekly cost tagged ${basisNut.rejected} but its gross-linked share exceeds it: used as a fixed nut`);

  // Shadow only (BRO-5073, opts.costSplit): fixed part of the cost and a
  // larger gross-linked rate. The reserve and cap stay on the reported cost.
  // A rejected all-in tag converts nothing, so the play split still applies.
  const split = opts.costSplit && !(basisNut && !basisNut.rejected) ? splitCosts(commercial, category, weeklyNut, getBaseVariableRate(category), THEATER_DEAL.pctOfGross) : null;
  const baseVarRate = split ? split.varRate : getBaseVariableRate(category);
  const runNut = split ? split.fixedNut : weeklyNut;
  // opts.varBandMusicalsWaltz (live for musicals, BRO-5872): the band on a Reddit
  // analyst's cost too. His weekly cost leaves out the gross-linked items his
  // posts deduct on this band, so the flat ~11% undercharged every such run.
  // Musicals only (classifyShow): calcWeeklyProfit's band counts a solo show as one.
  const waltzCost = !!opts.varBandMusicalsWaltz && /^musical/.test(category) && isWaltzWeeklyCost(commercial);
  // opts.varBandMusicalsReported (live for musicals, BRO-5872): the band on any
  // reported musical cost (isReportedWeeklyCost, cited or not), never on one
  // flagged as an estimate.
  const otherReported = !!opts.varBandMusicalsReported && /^musical/.test(category) && isReportedWeeklyCost(commercial)
    && commercial.isEstimate?.weeklyRunningCost !== true;
  const citedBand = (!!opts.varBandMusicalsCited && isCitedReportedWeeklyCost(commercial) || waltzCost || otherReported) && !['all-in', 'breakeven'].includes(commercial.weeklyRunningCostBasis);
  const costPath = opts.stepSmall || opts.stepLate || opts.costGrowth || opts.varBand || opts.varOverage || opts.varBandMusicals || opts.varOverageMusicals || opts.varBandMusicalsRamp || citedBand
    ? { stepSmall: !!opts.stepSmall, stepLate: !!opts.stepLate, costGrowth: !!opts.costGrowth, varBand: !!opts.varBand, varOverage: !!opts.varOverage, varBandMusicals: !!opts.varBandMusicals || citedBand, varOverageMusicals: !!opts.varOverageMusicals, varBandMusicalsRamp: !!opts.varBandMusicalsRamp } : null; // shadow, BRO-5073/5091

  // --- Star deal ---
  const slug = show.slug || show.id;
  // Star deals: only apply for KNOWN deals, not as a default.
  // Most plays don't have above-scale star compensation — applying a default
  // causes false negatives for shows that actually recouped.
  const sourcedDeals = opts.sourcedStarDeals ? sourcedGrossParticipation(commercial) : null;
  const starDeal = sourcedDeals ? null : KNOWN_STAR_DEALS[slug] || null;
  const dealUnknown = !!sourcedDeals && starDealUnknown({ starDriven: starHoldApplies(slug, category), entries: sourcedDeals.entries });
  if (sourcedDeals) {
    for (const { reason } of sourcedDeals.ignored) warnings.push(`grossParticipation entry ignored: ${reason}`);
    if (sourcedDeals.entries.length) warnings.push(`Star deal: ${sourcedDeals.entries.length} sourced grossParticipation entr${sourcedDeals.entries.length === 1 ? 'y' : 'ies'}`);
    if (dealUnknown) warnings.push('Star deal unknown: star-driven with no sourced grossParticipation (held)');
  }
  if (starDeal) {
    warnings.push(`Star deal: +$${(starDeal.weeklyPremium/1000).toFixed(0)}K/wk + ${(starDeal.grossPct*100).toFixed(0)}% above $${(starDeal.grossThreshold/1e6).toFixed(1)}M`);
  }

  // --- Effective capitalization ---
  // SVOG is not netted off the cap (BRO-5073). The model counts played weeks
  // only, and the grant mostly reimbursed shutdown costs it never charges, so
  // subtracting it double-counted (Six: $10M grant on a $5M cap read 1879%).
  // No record says a grant went to investors. opts.svogCredit replays the old rule.
  const svogGrant = now < SVOG_FIRST_AWARDS || !opts.svogCredit ? 0 : (KNOWN_SVOG[slug] || parseSvogFromNotes(commercial.notes) || 0);

  // NY theater tax credit: eligible if the show's run overlaps the program
  // window (Aug 2021 – 2027), which includes COVID reopenings of older shows.
  // Credit = 25% of qualified production + operating costs (first year),
  // capped at $3M — Broadway-scale shows nearly always hit the cap.
  const notesCredit = parseTaxCreditFromNotes(commercial.notes);
  const runEndForCredit = show.closingDate && new Date(show.closingDate) < now ? new Date(show.closingDate) : now;
  const runStartForCredit = show.openingDate ? new Date(show.openingDate) : null;
  // Undated shows can't prove eligibility — no credit rather than a $3M gift
  const eligibleForTaxCredit = !!runStartForCredit &&
    runEndForCredit >= TAX_CREDIT_PROGRAM_START &&
    runStartForCredit <= TAX_CREDIT_PROGRAM_END;

  // Reserve fund: scaled by run length. Long-running shows need full reserve;
  // limited runs (< 6 months) need less because producers budget to the close date.
  const isLimitedRun = show.closingDate && show.openingDate &&
    (new Date(show.closingDate) - new Date(show.openingDate)) < 200 * 86400000;
  // Shadow (BRO-5073, opts.reserveLag): producers hold more than 3 weeks
  // (bonds, working capital) and announce a few weeks after the books close.
  // Shadow (BRO-5073): a Broadway capitalization usually already budgets the
  // reserve and bonds, so adding one on top may double count. opts.noReserve
  // drops it; opts.reserveIfStated keeps it only when the record says the
  // capitalization excludes the reserve. Both stay shadow: see ALL_LIVE_OPTS.
  const reserveExcluded = !opts.reserveIfStated || CAP_EXCLUDES_RESERVE.test(`${commercial.capitalizationSource || ''} ${commercial.notes || ''}`);
  const reserveWeeks = opts.noReserve || !reserveExcluded ? 0 : isLimitedRun ? 1.5 : (opts.reserveLag ? RESERVE_LAG_WEEKS : RESERVE_FUND_WEEKS);
  const reserveFund = weeklyNut * reserveWeeks;
  // Effective cap can't go below zero (SVOG can't make cap negative); with no
  // reserve the floor is one week of nut, as for a closed run.
  const effectiveCap = Math.max(capitalization - svogGrant + reserveFund, reserveFund || weeklyNut);
  // Tax credit timing: for closed shows, apply at closing (credit is eventual certainty).
  // For running shows, lag 18 months from opening.
  const isClosed = show.closingDate && new Date(show.closingDate) < now;
  const taxCreditWeek = isClosed ? Infinity : TAX_CREDIT_LAG_WEEKS; // Infinity = applied at end

  // The reserve delays WHEN recoupment is declared (recoup-week threshold) but
  // is returned to the treasury, not spent. For CLOSED shows the ledger is
  // final: recoupment means the cap itself was repaid, so the percentage is
  // measured against cap net of SVOG without the reserve. Running shows keep
  // the reserve in the denominator (conservative until the run is final).
  const capForPct = isClosed
    ? Math.max(capitalization - svogGrant, weeklyNut)
    : effectiveCap;

  // --- Run window: preview weeks and weeks played (scripts/lib/run-window.js) ---
  const { previewWeeks, totalRunWeeks, darkWeeks } = runWindow(show, { now, playedOnly: !!(opts.playedWeeksOnly || asOf) });
  if (darkWeeks > 0) warnings.push(`Excluded ${darkWeeks} COVID dark weeks`);

  // Tax credit amount (needs run length): a published ESD award, else the
  // formula on the cap + the first QUALIFYING_WEEKS of running costs (BRO-5517).
  // notesCredit is null when the notes say nothing usable, 0 when they say the
  // credit was NOT received (BRO-4623: All Out), or a parsed dollar amount.
  const credit = nyTaxCredit({
    slug, notesCredit, eligible: eligibleForTaxCredit, capitalization, now,
    qualifyingRunningCosts: weeklyNut * Math.min(Math.max(totalRunWeeks, 0), QUALIFYING_WEEKS),
  });
  const expectedTaxCredit = credit.amount;
  // Shadow (BRO-4989): a running show's credit counts only once a source says
  // it was received (an ESD payment counts). A closed show keeps it: the
  // credit does get paid.
  // opts.taxCreditPre (BRO-5073): pre-credit basis, no credit at all, so the
  // backtest can score a pre-credit truth figure like with like.
  const taxCreditExcluded = opts.taxCreditPre || (opts.taxCreditCitedOnly && !isClosed && !credit.received && !taxCreditCited(commercial).cited) ? expectedTaxCredit : 0;
  const taxCreditAmount = expectedTaxCredit - taxCreditExcluded;
  if (notesCredit === 0) {
    warnings.push(NO_TAX_CREDIT_FROM_NOTES_WARNING);
  } else if (!expectedTaxCredit) {
    warnings.push('No NY tax credit (run outside 2021-2027 program window)');
  } else if (taxCreditExcluded) {
    warnings.push(`Not counting an expected NY tax credit of up to $${(taxCreditExcluded / 1e6).toFixed(1)}M (not cited as received)`);
  }

  // --- Build weekly gross schedule ---
  const weeklySchedule = buildWeeklySchedule(
    show, grossesAllTime, grossesWeekly, previewWeeks, totalRunWeeks, warnings, opts
  );

  if (weeklySchedule.length === 0) {
    return { error: 'No gross data available', warnings: ['No grosses data'] };
  }

  // BRO-4989 checker #3: each week's cost from its own date (dated anchors
  // carried by the Broadway cost index, costForWeek) instead of one current
  // figure for the whole run. Live for musicals (MUSICAL_LIVE_OPTS), shadow
  // for plays.
  // A record with no cost figure at all keeps the live nut (flat era
  // deflator): a category estimate is never carried back by the index.
  const datedCosts = opts.datedCosts && datedCostsApply(show, commercial, warnings);
  const nutByWeek = datedCosts ? datedWeeklyNuts(show, commercial, category, weeklySchedule, weeklyUncut, { costPrior: !!opts.costPrior })?.map((n) => n * nutScale) ?? null : null;
  if (datedCosts && !nutByWeek) {
    return { error: 'No dated cost for the run', warnings: ['No dated cost for the run'] };
  }

  // --- Run the model (three scenarios) ---
  const results = {};
  for (const [scenario, mult] of Object.entries(SCENARIO_MULTIPLIERS)) {
    let cumProfit = 0;
    let recoupWeek = null;
    let isPostRecoup = false;
    let totalGross = 0;
    let totalProfit = 0;

    // Cap simulation at 520 weeks (10 years) to prevent accumulation errors
    const maxWeeks = Math.min(weeklySchedule.length, 520);

    for (let i = 0; i < maxWeeks; i++) {
      const week = weeklySchedule[i];
      const weekNum = i + 1;

      // Apply tax credit as lump sum
      if (weekNum === taxCreditWeek) {
        cumProfit += taxCreditAmount;
      }

      const weekResult = calcWeeklyProfit(
        week.gross, nutByWeek ? nutByWeek[i] : runNut, baseVarRate, isPostRecoup, weekNum, week.isPreview, mult, weeklySchedule.length, show.type || 'musical', category, costPath
      );

      let weekProfit = weekResult.profit;

      // Star deal: additional cost above standard nut
      if (starDeal) {
        weekProfit -= starDeal.weeklyPremium;
        const grossAboveThreshold = Math.max(0, weekResult.adjGross - starDeal.grossThreshold);
        weekProfit -= grossAboveThreshold * starDeal.grossPct;
      }
      if (sourcedDeals && sourcedDeals.entries.length) weekProfit -= weeklyParticipationCost(sourcedDeals.entries, weekResult.adjGross);

      cumProfit += weekProfit;
      totalGross += weekResult.adjGross;
      totalProfit += weekProfit;

      // Check recoupment threshold
      if (!isPostRecoup && cumProfit >= effectiveCap) {
        isPostRecoup = true;
        recoupWeek = weekNum;
        // Recalculate this week with post-recoup royalties
        // (small correction — the week of recoupment splits pre/post)
      }
    }

    // Apply tax credit at end for closed shows (it's an eventual certainty)
    if (taxCreditWeek === Infinity) {
      cumProfit += taxCreditAmount;
    }

    // Closing costs for shows that closed within 2 years (strike, crew buyouts).
    // Long-running shows budget closing into their final weeks' nut.
    if (isClosed && weeklySchedule.length < 104) {
      const closingCost = CLOSING_COSTS[category] || CLOSING_COSTS.musical;
      cumProfit -= closingCost;
    }

    const recoupmentPct = (cumProfit / capForPct) * 100;

    results[scenario] = {
      cumulativeProfit: Math.round(cumProfit),
      recoupmentPct: Math.round(recoupmentPct * 10) / 10,
      recouped: recoupmentPct >= 100,
      recoupWeek,
      totalGross: Math.round(totalGross),
      totalProfit: Math.round(totalProfit),
      avgWeeklyProfit: weeklySchedule.length > 0 ? Math.round(totalProfit / weeklySchedule.length) : 0,
    };
  }

  // BRO-9398: running shows only, on PLAYED weeks of this production (the fit's
  // basis: timing replays run as of a date). A live run's schedule also holds
  // weeks to the announced closing date, filled at the average gross.
  let anchored = null;
  if (opts.grossMultiple && !isClosed && !(show.status === 'closed' && !asOf)) {
    const played = runWindow(show, { now, playedOnly: true });
    const playedSchedule = played.totalRunWeeks < totalRunWeeks
      ? buildWeeklySchedule(show, grossesAllTime, grossesWeekly, played.previewWeeks, played.totalRunWeeks, [], opts)
      : weeklySchedule;
    anchored = anchorToGrossMultiple(results, ownProductionWeeks(playedSchedule, show), capitalization - svogGrant, category,
      { excludedCreditPct: taxCreditExcluded ? 100 * taxCreditExcluded / (capitalization - svogGrant) : 0, capForPct });
  }
  if (anchored) warnings.push(`Blended ${Math.round(anchored.weight * 100)}% with the gross multiple: grossed ${anchored.multiple.toFixed(1)}x capitalization in ${anchored.weeks} played weeks (${Math.round(anchored.pct)}% on that measure alone)`);

  constrainNonRecoupment(results, commercial, warnings, opts);

  // --- Weekly breakeven ---
  // The gross at which the steady-state week (27: full nut, no opening push)
  // makes zero profit, solved by bisection on calcWeeklyProfit itself, so it
  // is the simulation's own break-even on every path (BRO-6217 M04: the old
  // closed form always took the percentage-rent branch and read ~4.5% low).
  // Without the band it equals cost-split.js breakEvenRatio; with the
  // cited-cost band (BRO-5598) there is no closed form. Profit rises with
  // gross (the band's slope stays well under 1).
  let breakeven = runNut * breakEvenRatio(baseVarRate, THEATER_DEAL);
  if (runNut > 0) {
    const profitAt = (g) => calcWeeklyProfit(g, runNut, baseVarRate, false, 27, false, null, weeklySchedule.length, show.type || 'musical', category, costPath).profit;
    let lo = 0, hi = runNut * 10;
    // Keep the closed form unless the bounds bracket the zero.
    if (profitAt(lo) < 0 && profitAt(hi) >= 0) {
      for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (profitAt(mid) < 0) lo = mid; else hi = mid; }
      breakeven = hi;
    }
  }

  // --- Data quality ---
  const grossDataSource = weeklySchedule[0]?._source || 'unknown';
  // 'high' needs a reported weekly cost that names its source: /biz shows an
  // uncited one as an estimate, so its model is not "High confidence" (BRO-4666).
  const dataQuality = dataQualityOf(commercial, grossesAllTime, opts);

  return {
    slug: show.slug || show.id,
    title: show.title,
    category,

    // Inputs
    capitalization,
    svogGrant,
    taxCreditAmount,
    // The credit actually inside the % (a running show's lands at week TAX_CREDIT_LAG_WEEKS).
    taxCreditApplied: taxCreditWeek === Infinity || Math.min(weeklySchedule.length, 520) >= taxCreditWeek ? taxCreditAmount : 0,
    ...(opts.taxCreditCitedOnly || opts.taxCreditPre ? { taxCreditExcluded } : {}),
    reserveFund: Math.round(reserveFund),
    effectiveCapitalization: Math.round(effectiveCap),
    weeklyFixedCosts: weeklyNut,
    weeklyFixedCostSource: nutSource,
    baseVariableRate: Math.round(baseVarRate * 1000) / 1000,
    previewWeeks,
    totalRunWeeks: weeklySchedule.length,
    scheduleGross: Math.round(weeklySchedule.reduce((sum, w) => sum + (w.gross || 0), 0)),

    // Three scenarios
    optimistic: results.optimistic,
    central: results.central,
    pessimistic: results.pessimistic,

    // Convenience
    recoupmentPctLow: results.pessimistic.recoupmentPct,
    recoupmentPctCentral: results.central.recoupmentPct,
    // The gross multiple behind the blend (BRO-9398): the scheduled refit reads it at each reported recoupment.
    grossMultipleAnchor: anchored ? { multiple: anchored.multiple, weeks: anchored.weeks, weight: anchored.weight } : null,
    recoupmentPctHigh: results.optimistic.recoupmentPct,
    modelRecouped: results.central.recouped,

    // Derived
    weeklyBreakeven: Math.round(breakeven),
    weeksToRecoupEstimate: results.central.recoupWeek,

    // Confidence
    dataQuality,
    grossDataSource,
    ...(sourcedDeals ? { starDealUnknown: dealUnknown } : {}),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Helper: Build Weekly Gross Schedule
// ---------------------------------------------------------------------------

function dataQualityOf(commercial, grossesAllTime, opts) {
  if (isCitedReportedWeeklyCost(commercial)) return 'high';
  if (!opts.costSourcedOnly && (REPORTED_COST_METHODOLOGIES.has(commercial.costMethodology) || (commercial.weeklyRunningCost && grossesAllTime))) return 'medium';
  return 'low';
}

/** The record with its weekly cost replaced by a model-derived fixed nut (no basis tag). */
function withNut(commercial, nut) {
  const out = { ...commercial, weeklyRunningCost: nut };
  delete out.weeklyRunningCostBasis;
  return out;
}

function impliedCostFor(show, commercial, grossesAllTime, grossesWeekly, opts) {
  const { impliedRecoupNut, hideRecoupment } = require('./implied-recoup-cost');
  const hidden = hideRecoupment(commercial);
  return impliedRecoupNut(show, commercial, {
    currentNut: commercial.weeklyRunningCost || estimateWeeklyNut(show, commercial, { eraIndex: !!opts.eraIndex, capScaledMusicals: !!opts.capScaledMusicals, costPrior: !!opts.costPrior }),
    category: classifyShow(show),
    citedCost: isCitedReportedWeeklyCost(commercial),
    weeklyDates: Object.keys(grossesWeekly || {}),
    // The simulation's own cost is what is solved for: no gross-multiple blend (BRO-9398).
    pctAt: (nut, asOf) => {
      const r = calculateRecoupment(show, withNut(hidden, nut), grossesAllTime, grossesWeekly, { ...opts, impliedCost: false, grossMultiple: false, asOf, taxCreditPre: true, noReserve: true });
      return r && !r.error ? r.recoupmentPctCentral : null;
    },
  });
}

/**
 * Per-week running cost for the schedule, from each week's date. Weekly-
 * history rows carry their own date; estimated rows before them are dated
 * back from the first one, and an all-estimated schedule runs forward from
 * the first preview (or opening). Null when there is no date to anchor to or
 * no cost figure at all.
 */
function datedWeeklyNuts(show, commercial, category, schedule, weekly, nutOpts = {}) {
  // Lazy: cost-for-week requires this module.
  const { costForWeek } = require('./cost-for-week');
  const WEEK_MS = 7 * 86400000;
  const first = schedule.findIndex((w) => w.date);
  let t0;
  if (first >= 0) t0 = Date.parse(schedule[first].date) - first * WEEK_MS;
  else t0 = Date.parse(show.previewsStartDate || show.openingDate || '');
  if (!Number.isFinite(t0)) return null;
  const fallbackCost = estimateWeeklyNut(show, commercial, { eraAdjust: false, costPrior: !!nutOpts.costPrior });
  const nuts = [];
  for (let i = 0; i < schedule.length; i++) {
    const date = schedule[i].date || new Date(t0 + i * WEEK_MS).toISOString().slice(0, 10);
    const c = costForWeek(commercial, date, { show, category, fallbackCost, weekly });
    if (!c) return null;
    nuts.push(c.cost);
  }
  return nuts;
}

/** opts.datedCosts applies only to a record with a real cost figure. */
function datedCostsApply(show, commercial, warnings) {
  const { hasCostAnchor } = require('./cost-for-week');
  if (hasCostAnchor(commercial, show)) return true;
  warnings.push('No reported cost anchor (producer, SEC or trade): dated costs off, flat era deflator kept');
  return false;
}

/** Mean dated weekly cost over the played weeks of [open, close), COVID dark excluded. */
function averageDatedNut(show, commercial, category, openDate, closeDate, nutOpts = {}) {
  const { costForWeek } = require('./cost-for-week');
  if (!openDate || !(closeDate > openDate)) return null;
  const WEEK_MS = 7 * 86400000;
  const fallbackCost = estimateWeeklyNut(show, commercial, { eraAdjust: false, costPrior: !!nutOpts.costPrior });
  let sum = 0;
  let n = 0;
  for (let t = openDate.getTime(); t < closeDate.getTime(); t += WEEK_MS) {
    if (t >= COVID_DARK_START.getTime() && t < COVID_DARK_END.getTime()) continue;
    const c = costForWeek(commercial, new Date(t).toISOString().slice(0, 10), { show, category, fallbackCost });
    if (!c) return null;
    sum += c.cost;
    n++;
  }
  return n ? sum / n : null;
}

function buildWeeklySchedule(show, grossesAllTime, grossesWeekly, previewWeeks, totalRunWeeks, warnings, opts = {}) {
  const schedule = [];

  // Check for weekly history data
  const weeklyData = grossesWeekly || {};
  const weekDates = Object.keys(weeklyData).sort();
  const hasWeekly = weekDates.length > 0;

  // Decide: use weekly history if available AND either:
  // (a) covers most of the run (>50%), OR
  // (b) allTime data is contaminated (too many performances from prior productions)
  const weeklyCoverage = hasWeekly ? weekDates.length / Math.max(totalRunWeeks, 1) : 0;
  const expectedPerfs = totalRunWeeks * 8;
  const actualPerfs = grossesAllTime?.performances || 0;
  const isContaminated = actualPerfs > expectedPerfs * 1.3;
  // (c) the all-time total is only the sum of these same weeks (grosses-lookup
  // sumOfWeeks): spreading a partial sum over the run would undercount, while
  // the weekly path gap-fills missing weeks at the average week.
  const useWeekly = hasWeekly && (weeklyCoverage > 0.5 || isContaminated || !!grossesAllTime?.fromWeekly);

  if (useWeekly) {
    // Tier 1: Weekly data covers most of the run
    const avgGross = weekDates.reduce((sum, d) => sum + (weeklyData[d]?.gross || 0), 0) / weekDates.length;

    // Live estimates only the uncovered previews (BRO-5002).
    const covers = opts.previewsFromWeekly
      ? previewWeeksFromWeekly(weekDates, show.openingDate, previewWeeks, show.previewsStartDate)
      : { toEstimate: previewWeeks, previewRowDates: new Set() };

    // Near a weekend opening, rounding the preview duration can leave one
    // extra week. The opening Sunday's receipts already include those days.
    // Do not replace the row with a gap filler or reclassify any actual sale.
    if (opts.reconcilePreviews === true && opts.previewsFromWeekly && !opts.asOf
        && covers.toEstimate === 1 && totalRunWeeks <= weekDates.length
        && completeGrossCalendar(show, grossesAllTime, weeklyData)) {
      covers.toEstimate = 0;
      warnings.push('Skipped one estimated preview week in the backtest. The complete calendar matches lifetime sales.');
    }

    // Add preview weeks (estimated) before the weekly data
    for (let pw = 1; pw <= covers.toEstimate; pw++) {
      const mult = getPreviewGrossMultiplier(pw);
      schedule.push({
        gross: avgGross * mult,
        isPreview: true,
        _source: 'preview-estimate',
      });
    }

    // Estimate weeks before weekly data starts (Tier 2 gap-fill)
    const gapWeeks = Math.max(totalRunWeeks - covers.toEstimate - weekDates.length, 0);
    for (let w = 0; w < gapWeeks; w++) {
      schedule.push({
        gross: avgGross, // Best estimate for pre-history weeks
        isPreview: false,
        _source: 'gap-estimated',
      });
    }

    // Add actual weekly data
    for (const date of weekDates) {
      schedule.push({
        gross: weeklyData[date].gross,
        isPreview: covers.previewRowDates.has(date),
        date,
        _source: 'weekly-history',
      });
    }

    return schedule;
  }

  // Tier 3: allTime data (covers full run, or weekly data is too sparse)
  if (grossesAllTime && grossesAllTime.gross > 0 && grossesAllTime.performances > 0) {
    // Decontaminate: check if performances count matches expected run
    const expectedPerfs = totalRunWeeks * 8;
    const actualPerfs = grossesAllTime.performances;
    const contamRatio = actualPerfs / Math.max(expectedPerfs, 1);

    let cleanGross = grossesAllTime.gross;
    if (contamRatio > 1.3) {
      warnings.push(`Gross decontaminated: ${actualPerfs} perfs vs ${expectedPerfs} expected (${contamRatio.toFixed(1)}x)`);
      cleanGross = grossesAllTime.gross / contamRatio;
    }

    // Spread the known total over the run (BRO-6217 M01): previews take their
    // ramp share of a regular week, and the weeks sum to cleanGross. Dividing
    // by regular weeks only and adding previews on top made extra revenue
    // (Back to the Future: $89.5M in, $93.8M modeled).
    const regularWeeks = Math.max(totalRunWeeks - previewWeeks, 0);
    let previewShare = 0;
    for (let pw = 1; pw <= previewWeeks; pw++) previewShare += getPreviewGrossMultiplier(pw);
    const avgWeeklyGross = cleanGross / Math.max(regularWeeks + previewShare, 1);

    // Add preview weeks
    for (let pw = 1; pw <= previewWeeks; pw++) {
      const mult = getPreviewGrossMultiplier(pw);
      schedule.push({
        gross: avgWeeklyGross * mult,
        isPreview: true,
        _source: 'alltime-estimated',
      });
    }

    // Add regular weeks
    for (let w = 0; w < regularWeeks; w++) {
      schedule.push({
        gross: avgWeeklyGross,
        isPreview: false,
        _source: contamRatio > 1.3 ? 'alltime-decontaminated' : 'alltime-clean',
      });
    }

    return schedule;
  }

  // No gross data at all
  return [];
}

// ---------------------------------------------------------------------------
// Helper: Estimate Weekly Nut
// ---------------------------------------------------------------------------

// The cost-prior backtest must apply the multiplier before rounding to dollars,
// just as estimateWeeklyNut does. Keep the defaults and arithmetic in one place.
function unroundedDefaultNut(show, category, opts = {}) {
  const defaults = {
    musicalSpectacle: 1100000,
    musical: 750000,
    // Reduced from 700K, then 600K (BRO-6178): stars add variable cost, not
    // fixed. Only star plays with no cost on file and no reported recoupment
    // (those use the implied cost) move. Backtest at 550K vs 600K: reported-
    // truth plays MAE 4.2 -> 3.4 (Sea Wall / A Life, The Piano Lesson; no row
    // worse); timing plays MAE 13.6 -> 11.4, inside 18 -> 20 of 34; no group
    // worse, 0 new false recouped. Lower fits those rows better (450K: timing
    // 9.1) but the backtest has no loss-side signal, and at 525K and below
    // unsourced star plays (A Doll's House 2023, Good Night, Oscar) cross 100%
    // and read "Likely: Recouped".
    playStar: 550000,
    play: 425000,      // Reduced from 475K — typical straight play
    special: 300000,
  };

  // Solo/one-person shows have much lower costs than even 'special' defaults
  // (type-special shows kept at 175K to match prior calibration)
  const base = (isSoloShow(show) || show.type === 'special')
    ? 175000
    : (defaults[category] || defaults.musical);

  // Defaults are 2025-anchored and calibrated to each category's typical house;
  // adjust to the show's era and venue size. The lifetime model passes
  // eraAdjust:false — it deflates the current nut to a run-average itself.
  const era = opts.eraAdjust === false ? 1 : eraDeflator(show.openingDate, opts);
  return base * era * venueSizeFactor(show, category, opts);
}

function estimateWeeklyNut(show, commercial, opts = {}) {
  const category = classifyShow(show);
  const nut = unroundedDefaultNut(show, category, opts);
  // BRO-6188: the type/house default overstates the fixed cost of inexpensive
  // older musicals. In the absence of any cost figure, use capitalization as
  // a scale constraint: at most one sixteenth of the production budget per
  // week. This is a calibrated estimate, never a replacement for an anchor.
  // Leave modern productions, lifetime costs, offering ceilings and inferred
  // capitalization alone. Keep eraIndex separate: it worsens musical timing.
  const capScaled = opts.capScaledMusicals && opts.eraAdjust !== false &&
    /^musical/.test(category) && Number.isFinite(Date.parse(show.openingDate)) &&
    show.openingDate < '2020-01-01' && commercial.capitalization > 0 &&
    !commercial.weeklyRunningCost && !commercial.costHistory?.length &&
    !['comparables', 'maximum'].includes(commercial.capitalizationBasis);
  // Cost prior (BRO-9398): a sourced capitalization scales the default
  // (lib/cost-prior.js, fitted on shows with reported costs). It carries the
  // scale the type default misses: spectacles and star plays (Stranger
  // Things, Harry Potter) cost two or three times a plain play's default.
  // Plain plays only, and only upward (MIN_RATIO 1): on the recoupment
  // backtest a lower guess for a small play made American Buffalo 2022 read
  // recouped, a higher one for star plays (playStar) made The Piano Lesson
  // read 82% the month it recouped (stars are paid from the gross, not the
  // budget), and musicals (already split by musicalSpectacle) got worse.
  // Scale-free, so the lifetime path (eraAdjust:false) takes the same ratio.
  if (opts.costPrior && category === 'play' && !isSoloShow(show) && show.type !== 'special' &&
      !commercial.weeklyRunningCost && !commercial.costHistory?.length && costPrior.hasSourcedCap(commercial)) {
    const prior = costPrior.costPriorNut({ category, defaultNut: nut, capitalization: commercial.capitalization, eraFactor: eraDeflator(show.openingDate, { eraIndex: true }), calibration: costPrior.loadCalibration() });
    if (prior) return Math.round(prior);
  }
  return Math.round(capScaled ? Math.min(nut, commercial.capitalization / 16) : nut);
}

// ---------------------------------------------------------------------------
// Helper: Parse SVOG and Tax Credits from Notes
// ---------------------------------------------------------------------------

function parseSvogFromNotes(notes, deepResearch) {
  const text = (notes || '') + ' ' + (deepResearch || '');
  // Look for SVOG/PPP/grant amounts
  const match = text.match(/SVOG[:\s]*\$?([\d.]+)\s*(?:million|M)/i);
  if (match) return parseFloat(match[1]) * 1e6;

  const match2 = text.match(/(?:shuttered|venue|grant)[:\s]*\$?([\d,.]+)/i);
  if (match2) {
    const val = parseFloat(match2[1].replace(/,/g, ''));
    return val > 1000 ? val : val * 1e6;
  }

  return 0;
}

/**
 * Notes that say the show did NOT get the NY theater tax credit. Checked
 * before any amount is parsed, so "did NOT receive NY tax credit" (All Out)
 * yields 0 instead of falling through to the default $3M credit.
 */
const NO_TAX_CREDIT_RE = new RegExp([
  // "did NOT receive NY tax credit", "never qualified for the tax credit", "not eligible for the state tax credit"
  // The gap may not cross a sentence end or a "but" ("did not get SVOG but got a tax credit").
  String.raw`\b(?:did\s+not|didn['’]t|never|not|no\s+longer)\s+(?:receive|receiv\w*|get|got|qualif\w*\s+for|eligible\s+for|apply\s+for|applied\s+for)\b(?:(?!\bbut\b)[^.;]){0,40}?\btax\s*credit`,
  // "No NY tax credit", "no New York State theatre tax credit"
  String.raw`\bno\s+(?:NY\s+|NYS\s+|New\s+York\s+)?(?:state\s+)?(?:theat(?:er|re)\s+)?(?:production\s+)?tax\s*credit`,
  // "ineligible for the NY tax credit"
  String.raw`\bineligible\s+for\b(?:(?!\bbut\b)[^.;]){0,40}?\btax\s*credit`,
  // "tax credit was not received", "tax credit was never granted"
  String.raw`\btax\s*credit\b[^.]{0,30}?\b(?:was|were|is)\s+(?:not|never)\s+(?:received|granted|awarded|approved)`,
].join('|'), 'i');

const NO_TAX_CREDIT_FROM_NOTES_WARNING = 'No NY tax credit (notes say it was not received)';

/**
 * Tax credit stated in the show's notes.
 * Returns 0 when the notes say the credit was not received, a positive
 * dollar amount when one is stated, and null otherwise (the caller then uses
 * the default program-window calculation). Never returns NaN.
 */
function parseTaxCreditFromNotes(notes) {
  const text = notes || '';
  if (NO_TAX_CREDIT_RE.test(text)) return 0;

  const usable = (n) => (Number.isFinite(n) && n > 0 ? n : null);

  const match = text.match(/tax\s*credit[:\s]*\$?([\d.]+)\s*(?:million|M)/i);
  if (match) {
    const parsed = usable(parseFloat(match[1]) * 1e6);
    if (parsed !== null) return parsed;
  }

  const match2 = text.match(/(?:tax credit|credit)[:\s]*\$?([\d,.]+)/i);
  if (match2) {
    const val = parseFloat(match2[1].replace(/,/g, ''));
    if (!Number.isFinite(val) || val <= 0) return null; // e.g. "tax credit." captured just "."
    if (val > 100000) return val; // Already in dollars
    if (val > 100) return val * 1000; // In thousands
    return val * 1e6; // In millions
  }

  return null; // Will use default calculation
}

// ---------------------------------------------------------------------------
// Simplified Lifetime Model (Tier 2: shows running 10+ years)
// ---------------------------------------------------------------------------

/**
 * For ultra-long-running shows, the weekly simulation breaks down because:
 * - Weekly nut reflects current costs, not historical
 * - Cost phases and marketing surcharges accumulate errors over decades
 * - The 10-year cap truncates most of the run
 *
 * Instead: use total lifetime gross with a blended cost ratio.
 * Formula: operatingProfit = totalGross × (1 - totalCostRate) - (weeklyNut × totalWeeks)
 * Where totalCostRate includes variable costs + theater overage as a % of gross.
 *
 * The blended weekly nut is deflated to a run-average (current nut reflects end-of-run costs).
 */
function calculateLifetimeRecoupment(show, commercial, grossesAllTime, opts = {}) {
  opts = withMusicalDefaults(show, opts);
  const filled = withCapEstimate((c, o) => calculateLifetimeRecoupment(show, c, grossesAllTime, o), commercial, opts);
  if (filled) return filled;
  const warnings = ['Simplified lifetime model (10+ year run)'];
  if (isConvertedToCommercial(commercial)) return { error: SPLIT_RUN_ERROR, warnings: [SPLIT_RUN_ERROR] };

  const capitalization = commercial.capitalization;
  if (!capitalization || !grossesAllTime?.gross) {
    return { error: 'Missing cap or gross data', warnings };
  }

  const slug = show.slug || show.id;
  const category = classifyShow(show);
  // opts.sourcedStarDeals (shadow, BRO-5029): the lifetime tier never charged
  // star deals; it only carries the held flag, and says when a sourced deal
  // goes uncharged.
  const lifetimeDeals = opts.sourcedStarDeals ? sourcedGrossParticipation(commercial) : null;
  if (lifetimeDeals && lifetimeDeals.entries.length) warnings.push('Star deal: sourced grossParticipation not charged on the lifetime tier');
  const basisNut = typedBasisNut(opts, commercial, category); // BRO-5093, live since BRO-6217
  const weeklyNut = basisNut ? basisNut.nut : commercial.weeklyRunningCost || estimateWeeklyNut(show, commercial, { eraAdjust: false, costPrior: !!opts.costPrior });
  const split = opts.costSplit && !(basisNut && !basisNut.rejected) ? splitCosts(commercial, category, weeklyNut, getBaseVariableRate(category), THEATER_DEAL.pctOfGross) : null; // shadow, BRO-5073
  const baseVarRate = split ? split.varRate : getBaseVariableRate(category);
  const runNut = split ? split.fixedNut : weeklyNut;

  // Effective capitalization
  const svogGrant = opts.svogCredit ? (KNOWN_SVOG[slug] || parseSvogFromNotes(commercial.notes) || 0) : 0; // see calculateRecoupment (BRO-5073)
  const reserveFund = weeklyNut * 1.5; // Minimal for established long-runners
  const effectiveCap = Math.max(capitalization - svogGrant + reserveFund, reserveFund);
  // Same semantics as the weekly model: closed shows measure against cap net
  // of SVOG (no reserve); still-running long-runners keep the reserve.
  const isClosedRun = show.closingDate && new Date(show.closingDate) < new Date();
  const capForPct = isClosedRun
    ? Math.max(capitalization - svogGrant, weeklyNut)
    : effectiveCap;

  // NY tax credit only for shows whose run overlaps the 2021-2027 program
  // (long-runners still open in Aug 2021 qualified via the reopening provision).
  // Same helper as the weekly model (BRO-5517); a long-runner is past the
  // qualifying weeks, so they all count.
  const closedBeforeCreditProgram = show.closingDate &&
    new Date(show.closingDate) < TAX_CREDIT_PROGRAM_START;
  // BRO-4623: an explicit "did not receive the tax credit" in the notes wins.
  const notesCredit = parseTaxCreditFromNotes(commercial.notes);
  if (notesCredit === 0) warnings.push(NO_TAX_CREDIT_FROM_NOTES_WARNING);
  const credit = nyTaxCredit({
    slug, notesCredit, eligible: !closedBeforeCreditProgram, capitalization,
    qualifyingRunningCosts: weeklyNut * QUALIFYING_WEEKS,
  });
  const expectedTaxCredit = credit.amount;
  // Shadow (BRO-4989): same running-only, cited-only rule as the weekly model.
  const taxCreditExcluded = opts.taxCreditPre || (opts.taxCreditCitedOnly && !isClosedRun && !credit.received && !taxCreditCited(commercial).cited) ? expectedTaxCredit : 0;
  const taxCredit = expectedTaxCredit - taxCreditExcluded;

  // Run duration
  const openDate = show.openingDate ? new Date(show.openingDate) : null;
  let closeDate = show.closingDate ? new Date(show.closingDate) : new Date();
  // Shadow only (BRO-5003): the all-time gross is to date, so an announced
  // future closing must not add unplayed weeks of cost. Live keeps it.
  if (opts.playedWeeksOnly && closeDate > new Date()) closeDate = new Date();
  let totalWeeks = openDate ? Math.round((closeDate - openDate) / (7 * 86400000)) : 0;

  // Subtract COVID dark weeks
  if (openDate && openDate < COVID_DARK_END && closeDate > COVID_DARK_START) {
    const darkStart = openDate < COVID_DARK_START ? COVID_DARK_START : openDate;
    const darkEnd = closeDate > COVID_DARK_END ? COVID_DARK_END : closeDate;
    totalWeeks -= Math.max(0, Math.round((darkEnd - darkStart) / (7 * 86400000)));
  }

  const totalGross = grossesAllTime.gross;

  // Theater overage as % of gross (simplified: flat rate since we don't have weekly data)
  const theaterOverageRate = Math.max(0, THEATER_DEAL.pctOfGross - THEATER_DEAL.rentPctOfNut * runNut / (totalGross / totalWeeks));

  // Total variable cost rate (pre-recoup rate for most of the run is wrong —
  // long-runners recoup early, so most weeks are post-recoup with lower author royalties)
  const authorRate = AUTHOR_ROYALTY_PRE[show.type] || AUTHOR_ROYALTY_PRE.musical;
  const postRecoupVarRate = baseVarRate - authorRate; // Authors in royalty pool
  // Assume recoup at ~week 50, so ~95% of weeks are post-recoup
  const blendedVarRate = postRecoupVarRate * 0.95 + baseVarRate * 0.05;

  // Blended cost ratio: variable + theater overage
  const totalCostRate = blendedVarRate + theaterOverageRate;

  // Average weekly nut over the run — deflate current nut by 2%/year for historical average
  const runYears = totalWeeks / 52;
  const avgNutDeflator = runYears > 3 ? (1 - Math.pow(0.98, runYears)) / (runYears * 0.02) : 1;
  let avgWeeklyNut = runNut * avgNutDeflator * 0.88; // 0.88 = phase 4 mature run
  // Shadow only (BRO-4989 checker #3): the run's average of each week's
  // dated cost (costForWeek) replaces the flat 2%/year deflator.
  if (opts.datedCosts && datedCostsApply(show, commercial, warnings)) {
    const avg = averageDatedNut(show, commercial, category, openDate, closeDate, { costPrior: !!opts.costPrior });
    if (avg == null) return { error: 'No dated cost for the run', warnings: ['No dated cost for the run'] };
    avgWeeklyNut = avg * 0.88;
  }

  // Post-recoup royalty pool: 35% of operating profit after recoupment
  // Since most of the run is post-recoup, apply pool to ~90% of profit
  const grossAfterVariable = totalGross * (1 - totalCostRate);
  const totalFixedCosts = avgWeeklyNut * totalWeeks;
  const rawOperatingProfit = grossAfterVariable - totalFixedCosts;
  const royaltyPoolDrag = Math.max(0, rawOperatingProfit * 0.90) * ROYALTY_POOL_POST_RECOUP;
  const operatingProfit = rawOperatingProfit - royaltyPoolDrag + taxCredit;

  // Three scenarios
  const scenarios = {};
  for (const [name, mult] of Object.entries(SCENARIO_MULTIPLIERS)) {
    const adjGross = totalGross * mult.grossAdj;
    const adjVarCosts = adjGross * totalCostRate * mult.variableCost;
    const adjFixedCosts = avgWeeklyNut * totalWeeks * mult.fixedCost;
    const adjRawProfit = adjGross - adjVarCosts - adjFixedCosts;
    const adjRoyalty = Math.max(0, adjRawProfit * 0.90) * ROYALTY_POOL_POST_RECOUP;
    const adjProfit = adjRawProfit - adjRoyalty + taxCredit;
    const pct = (adjProfit / capForPct) * 100;

    scenarios[name] = {
      cumulativeProfit: Math.round(adjProfit),
      recoupmentPct: Math.round(pct * 10) / 10,
      recouped: pct >= 100,
      recoupWeek: pct >= 100 ? Math.round(effectiveCap / (adjProfit / totalWeeks)) : null,
      totalGross: Math.round(adjGross),
      totalProfit: Math.round(adjProfit),
      avgWeeklyProfit: totalWeeks > 0 ? Math.round(adjProfit / totalWeeks) : 0,
    };
  }

  constrainNonRecoupment(scenarios, commercial, warnings, opts);

  return {
    slug,
    title: show.title,
    category,
    capitalization,
    svogGrant,
    taxCreditAmount: taxCredit,
    taxCreditApplied: taxCredit,
    ...(opts.taxCreditCitedOnly || opts.taxCreditPre ? { taxCreditExcluded } : {}),
    reserveFund: Math.round(reserveFund),
    effectiveCapitalization: Math.round(effectiveCap),
    weeklyFixedCosts: weeklyNut,
    weeklyFixedCostSource: commercial.weeklyRunningCost ? 'reported' : 'estimated',
    baseVariableRate: Math.round(blendedVarRate * 1000) / 1000,
    previewWeeks: 0,
    totalRunWeeks: totalWeeks,
    optimistic: scenarios.optimistic,
    central: scenarios.central,
    pessimistic: scenarios.pessimistic,
    recoupmentPctLow: scenarios.pessimistic.recoupmentPct,
    recoupmentPctCentral: scenarios.central.recoupmentPct,
    recoupmentPctHigh: scenarios.optimistic.recoupmentPct,
    modelRecouped: scenarios.central.recouped,
    weeklyBreakeven: Math.round(weeklyNut / (1 - totalCostRate)),
    weeksToRecoupEstimate: scenarios.central.recoupWeek,
    dataQuality: commercial.weeklyRunningCost ? 'medium' : 'low',
    grossDataSource: 'alltime-lifetime',
    // The lifetime tier never charges a sourced deal, so a deal it holds is as unknown to it as none (BRO-5123).
    ...(lifetimeDeals ? { starDealUnknown: lifetimeDeals.entries.length > 0 || starDealUnknown({ starDriven: starHoldApplies(slug, category), entries: lifetimeDeals.entries }) } : {}),
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

module.exports = {
  venueSizeFactor,
  isStarLed,
  isUnreviewedStarPlay,
  starHoldApplies,
  REVIEWED_NO_STAR,
  STAR_LED_SHOWS,
  LONG_RUN_WEEKS,
  MUSICAL_LIVE_OPTS,
  PLAY_LIVE_OPTS,
  GROSS_MULTIPLE,
  GROSS_MULTIPLE_FALLBACK,
  curveOf,
  grossMultipleWeight,
  anchorToGrossMultiple,
  ALL_LIVE_OPTS,
  calculateRecoupment,
  calculateLifetimeRecoupment,
  hasSourcedNonRecoupment,
  SPLIT_RUN_ERROR,
  buildWeeklySchedule,
  classifyShow,
  getBaseVariableRate,
  calcWeeklyProfit,
  calcTheaterOverage,
  estimateWeeklyNut,
  unroundedDefaultNut,
  isSoloShow,
  eraDeflator,
  SCENARIO_MULTIPLIERS,
  PREVIEW_DEFAULTS,
  COST_COMPONENTS,
  RESERVE_FUND_WEEKS,
  costPathFactor, extraVariableCost,
  TAX_CREDIT_PROGRAM_START,
  TAX_CREDIT_PROGRAM_END,
  TAX_CREDIT_MAX,
  // Exported for the shadow investor-return model (BRO-4989); values unchanged.
  THEATER_DEAL,
  AUTHOR_ROYALTY_PRE,
  ROYALTY_POOL_POST_RECOUP,
  MARKETING_SURCHARGES,
  KNOWN_STAR_DEALS,
  CLOSING_COSTS,
  TAX_CREDIT_LAG_WEEKS,
  TAX_CREDIT_RATE,
  COVID_DARK_START,
  COVID_DARK_END,
  getPreviewGrossMultiplier,
  getTheaterSeats,
  // Exported for tests (BRO-4623)
  KNOWN_SVOG,
  parseSvogFromNotes,
  parseTaxCreditFromNotes,
  NO_TAX_CREDIT_FROM_NOTES_WARNING,
};
