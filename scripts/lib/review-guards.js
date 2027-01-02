/**
 * Pure decision functions extracted from the opening night pipeline.
 *
 * These are exported so the test suite can require() and test the REAL logic.
 * The rule: never copy logic into a test file — always require() the real function.
 * If production code changes, the test must be updated. That's the point.
 *
 * See: scripts/test-opening-night-fixes.js
 */

const crypto = require('crypto');
const { productionTitleKey } = require('./production-title-key');
const { WRONG_CITY_HUB_REASON } = require('./bww-hub-city'); // BRO-8473
const { isLegacyWebSearchOnly, isWebSearchRow, inventedTextFields, withoutInventedText, isInventedTextScore } = require('./legacy-web-search');
const { isNonEvidenceFailure, isStrictFailureReason, effectiveFailureReason, SOFT_404_REASON } = require('./failed-fetch-policy');

// BRO-3116: a soft-404 means "not published yet": short cooldown, never abandoned.
// Backs off by repeat count (3h, 12h, 2d, then weekly) so a page that never
// publishes stops costing a full fetch chain every run.
const SOFT_404_COOLDOWNS_MS = [3, 12, 48, 168].map((h) => h * 3600 * 1000);
const { passesGenericTitleIdentity } = require('./generic-title-guard');
const { evaluateSoloVerdictHold } = require('./single-verdict-guard');

/**
 * Fix #12 — assignedScore skip guard (collect-review-texts.js)
 *
 * Returns true if a review should be skipped during collection because it already has
 * a valid score and sufficient text. This prevents re-collection from destroying live
 * scored reviews by fetching garbage that triggers LLM rejection flags.
 *
 * @param {Object} data - Review data object (from review-texts JSON file)
 * @param {number} reviewFilterSize - Size of the explicit review filter (CONFIG.reviewFilter.size).
 *   When >0, the caller is targeting specific reviews — guard is bypassed.
 */
function shouldSkipScoredReview(data, reviewFilterSize = 0) {
  const textLen = data.fullText ? data.fullText.length : 0;
  return (
    data.assignedScore >= 1 &&
    data.assignedScore <= 100 &&
    textLen >= 100 &&
    reviewFilterSize === 0
  );
}

/**
 * Fix #13 — Revival slug preference (discover-dtli-slugs.js)
 *
 * Given a showId and array of candidate DTLI slug strings, picks the best one.
 * For revival shows (ID has year suffix like -2026), prefers the slug with the
 * highest numeric suffix (e.g. "giant-2" over "giant") — the suffix indicates
 * production order. This prevents old bare slugs from blocking the correct revival slug.
 *
 * Year rule (BRO-4204 S7-T9, 2026 data audit): a candidate whose review items
 * ALL predate the show's year is a different production's page and is
 * rejected outright, whatever its suffix. The audit found
 * every-brilliant-thing-2026 mapped to the 2014 page (3 reviews, 2014) while
 * `every-brilliant-thing-2`, 17 reviews from 2026, sat unmapped;
 * hamlet-2026 → `hamlet-broadway` (5 reviews, all 2008); death-of-a-salesman-2026
 * → the 2012 page. The suffix preference alone cannot see that: DTLI's
 * suffixes are creation order, not year, and a bare slug is often the CURRENT
 * production. The caller probes each candidate page and passes the years it
 * found (extractDtliReviewYears); a candidate with no probe result, or an
 * empty page (no reviews yet — a pre-opening page), is NOT rejected: absence
 * of evidence is not a wrong year.
 *
 * @param {string} showId - Our show ID (e.g. "giant-2026", "hamilton")
 * @param {string[]} slugs - Candidate DTLI slug strings (e.g. ["giant", "giant-2"])
 * @param {object} [opts]
 * @param {Record<string, number[]>|Map<string, number[]>} [opts.reviewYearsBySlug] -
 *   review-item years per probed candidate slug
 * @param {number|string|null} [opts.showYear] - the production's year (opening
 *   year preferred; defaults to the id's trailing year)
 * @returns {string|null} The best slug, or null when every candidate is rejected
 */
function pickBestDtliSlug(showId, slugs, opts = {}) {
  if (!slugs || slugs.length === 0) return null;
  const showYearMatch = String(showId || '').match(/-(\d{4})$/);
  const idYear = showYearMatch ? parseInt(showYearMatch[1], 10) : null;
  const showYear = opts.showYear != null && String(opts.showYear).match(/^\d{4}$/)
    ? parseInt(String(opts.showYear), 10)
    : idYear;

  // Year rule: drop every candidate whose probed review years all predate the show.
  const yearsFor = (slug) => {
    const src = opts.reviewYearsBySlug;
    if (!src) return null;
    const v = src instanceof Map ? src.get(slug) : src[slug];
    return Array.isArray(v) ? v : null;
  };
  const candidates = showYear
    ? slugs.filter((s) => !dtliSlugPredatesShow(yearsFor(s), showYear))
    : slugs.slice();
  if (candidates.length === 0) return null;

  let best = candidates[0];
  if (candidates.length > 1 && idYear) {
    const withSuffix = candidates.filter(s => /-\d+$/.test(s));
    if (withSuffix.length > 0) {
      best = withSuffix.sort((a, b) => {
        const nA = parseInt((a.match(/-(\d+)$/) || [0, 0])[1]);
        const nB = parseInt((b.match(/-(\d+)$/) || [0, 0])[1]);
        return nB - nA;
      })[0];
    }
  }
  return best;
}

/**
 * The year rule itself: true when the page carries at least one dated review
 * item and EVERY one of them is from before `showYear`. An undated or empty
 * page never predates anything (see pickBestDtliSlug).
 *
 * @param {number[]|null|undefined} reviewYears
 * @param {number|string} showYear
 */
function dtliSlugPredatesShow(reviewYears, showYear) {
  const y = parseInt(String(showYear), 10);
  if (!Number.isFinite(y)) return false;
  if (!Array.isArray(reviewYears)) return false;
  const years = reviewYears.map((v) => parseInt(String(v), 10)).filter((v) => Number.isFinite(v) && v >= 1990 && v <= 2100);
  if (years.length === 0) return false;
  return years.every((v) => v < y);
}

/**
 * Years of the review items on a DTLI show page. DTLI renders each notice in
 * a `review-item` / `poster-review-item` block with the date in
 * `<div class="review-item-date">December 14, 2014</div>` (same block
 * gather-reviews.js's extractDTLIReviews reads). Only the date element is
 * read — the page's own header, sidebar and "more shows" tiles carry other
 * years and must not count.
 *
 * @param {string} html
 * @returns {number[]} one entry per dated review item, in page order
 */
function extractDtliReviewYears(html) {
  if (!html || typeof html !== 'string') return [];
  const years = [];
  const re = /class="review-item-date"[^>]*>([^<]*)/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const y = (m[1].match(/\b(19|20)\d{2}\b/) || [])[0];
    if (y) years.push(parseInt(y, 10));
  }
  return years;
}

/**
 * The year a DTLI candidate has to reach for a show: opening year, else
 * previews year, else the id's trailing year, else null (no rule applies —
 * an un-yeared id like `hamilton` is the current production by convention).
 */
function dtliShowYear(show) {
  if (!show) return null;
  for (const d of [show.openingDate, show.previewsStartDate]) {
    const m = typeof d === 'string' ? d.match(/^(\d{4})-\d{2}-\d{2}/) : null;
    if (m) return parseInt(m[1], 10);
  }
  const idMatch = String(show.id || '').match(/-(\d{4})$/);
  return idMatch ? parseInt(idMatch[1], 10) : null;
}

/**
 * Fix #14 — Temporal override for wrongProduction/isFilmTv (content-verifier.js)
 *
 * Reviews published within 30 days of opening night are almost certainly reviewing
 * the current production. If an LLM flags wrongProduction or isFilmTv for a review
 * this close to opening, we downgrade wrongProduction confidence to 'low' and clear
 * isFilmTv entirely. Low confidence prevents fullText nulling.
 *
 * BYPASS (Schmigadoon 2026-04-21 EBT incident): when CV issues/reasoning contain
 * explicit "completely different show" markers, the override does NOT fire. This
 * is not an LLM false positive near opening — it's definitive evidence of wrong
 * content (e.g., a scraper fetched Every Brilliant Thing URL instead of Schmigadoon).
 * Those signals should override the opening-week safety net, not be overridden by it.
 *
 * @param {boolean} wpFlag - LLM's wrongProduction flag
 * @param {boolean} filmTvFlag - LLM's isFilmTv flag
 * @param {string} wpConfidence - LLM's confidence level ('high'|'medium'|'low')
 * @param {string|null} openingDate - Show's opening date (YYYY-MM-DD)
 * @param {string|null} publishDate - Review's publish date (YYYY-MM-DD)
 * @param {object} [cvContext] - Optional CV signals. {issues: string[], reasoning: string}
 * @returns {{ wpConfidence: string, filmTvFlag: boolean, bypassedForStrongSignal: boolean }}
 */
const STRONG_DIFFERENT_SHOW_MARKERS = [
  /does not appear in/i,
  /doesn'?t appear in/i,
  /not appear(?: in| at all)/i,
  /completely different show/i,
  /different production entirely/i,
  /wrong production entirely/i,
  /reviews the wrong production/i,
  /reviews? a different show/i,
  /unrelated to the expected/i,
  /not mentioned in/i,
  /expected show[^.]*(?:does not|doesn'?t|not)[^.]*appear/i,
  // Film-review leak class (Hamlet 2026-05-08 vulture--bilge-eberi):
  // when CV explicitly says "this is a film review of …" or "scraped content is a film review of …"
  // the override should NOT downgrade — these are unambiguous wrong-medium reviews, not LLM jitter
  // about a legit theater review near opening. Patterns require the explicit "is a film/movie review of"
  // construction, NOT just "film adaptation" mentions (which legit theater reviews compare to).
  /\b(?:this|the scraped content) is a (?:film|movie) review of\b/i,
  /\b(?:scraped content|this) is a review of (?:a|an|the) (?:film|movie) (?:adaptation|version)\b/i,
];

// Different-city production (King Lear Off-Broadway 2026-11-07, BRO-7058). Two
// Babes with Blades reviews (Theater Wit, Chicago) sat on The Secret Theatre's
// page because they landed 6-8 days before opening, so the 30-day safety net
// downgraded CV's wrongProduction to low even though CV named the Chicago venue.
// A same-title play (Shakespeare, Chekhov, A Christmas Carol) staged in another
// city in the same weeks is the normal case for the classics, so the proximity
// net must not rescue a review whose CV text names a different city's production.
// Needs BOTH a named non-NYC city/region AND an explicit "not this market"
// statement, and stays off for tryouts/tours/transfers where CV is describing
// the same production's earlier or travelling life.
// US regional cities only. UK/overseas names are left out on purpose: CV's "this is the
// London production" verdicts mostly come from a critic mentioning the show's history
// (Heathers, Kenrex, Hamlet, Waiting for Godot were all real NYC reviews), while a US
// regional venue address in the text (Theater Wit, 1229 W. Belmont) is concrete.
const DIFFERENT_CITY_ALT =
  'Chicago|Illinois|Los Angeles|California|San Francisco|San Diego|Boston|Massachusetts|' +
  'Philadelphia|Pennsylvania|Washington,? D\\.?C\\.?|Seattle|Houston|Dallas|Austin|Atlanta|Minneapolis|' +
  'Cleveland|Pittsburgh|Denver|Detroit|Norfolk';
// BRO-7077: CV's own wording for the King Lear case was "The review is of a Chicago production
// by Babes with Blades at Theater Wit" (no "not Off-Broadway"), so the market-statement test
// missed it. The locator is anchored to the review's OWN subject ("the review is of a <city>
// production", "reviews a <city>-based company"), so a comparison or history mention ("compares
// it to the Chicago production", "the director helmed the Chicago staging") never fires. The
// signal beats the slug-match run-window veto, so a loose match would drop real reviews.
const CITY_PRODUCTION_LOCATOR_RE = new RegExp(
  '(?:\\b(?:review|article|piece|critique)\\s+(?:is|was)\\s+(?:of|about)|^\\s*(?:reviews?|covers?)|[.;]\\s*(?:reviews?|covers?))' +
  '\\s+(?:an?|the)\\s+(?:' + DIFFERENT_CITY_ALT + ')(?:-based)?\\s+(?:production|staging|mounting|revival|company|troupe)\\b', 'i'
);
// A located production that is PLAYING HERE (a visiting company at the Public or BAM) is
// this market's review: the locator never fires when the same text places it in New York
// or describes a visit (BRO-7077 ship-check P1).
const LOCATOR_HERE_VETO_RE =
  /\b(?:New York|NYC|Manhattan|Brooklyn|Broadway|BAM|visit(?:s|ing)?|engagement|bring(?:s|ing)?|brought|now (?:at|playing|running|in)|in residence)\b/i;
const DIFFERENT_CITY_NAMES_RE = new RegExp(
  '\\b(?:' + DIFFERENT_CITY_ALT + ')\\b' +
  // "Austin Pendleton", "Denver Post": a city glued to another capitalised word is a name, not a place,
  // unless that word is a venue word ("Chicago Shakespeare Theater").
  '(?!\\s+(?!Theat|Playhouse|Rep\\b|Stage|Shakes|Opera)[A-Z][a-z]+)'
);
// "not <market>" must follow within a few words (not 80 characters), and "does/do/did not mention
// Broadway" is a statement about the critic, not about where the show was staged.
const NOT_THIS_MARKET_RE =
  /(?<!\b(?:does|do|did)\s)\bnot\s+(?:\S+\s+){0,3}?(?:an?\s+|the\s+)?(?:expected\s+|intended\s+)?(?:Off[- ]?Broadway|Broadway|New York(?: City)?|NYC)\b(?!\s+(?:City\s+)?(?:Center|Centre|Theat|Ballet|Opera|Live|Public|Fringe))|\bregional (?:theat(?:er|re)|production)\b|\bgeographic(?:al)? (?:location|mismatch)\b/i;
function escapeRegExp(v) { return String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
// Outlet names carry a city ("Chicago Tribune" critic bylines, "Boston Globe") and quoted
// passages carry the play's own setting; neither says where the production was staged.
const OUTLET_CITY_RE = /\b(?:Chicago (?:Tribune|Reader|Sun-Times|Magazine)|Boston (?:Globe|Herald)|Washington Post|Los Angeles Times|LA Times|Philadelphia Inquirer|Houston Chronicle|San Francisco Chronicle|Seattle Times|Dallas Morning News|Denver Post|Atlanta Journal-Constitution|Pittsburgh Post-Gazette|Star Tribune|Plain Dealer|Virginian-Pilot|Third Coast Review|New City Stage)\b/gi;
const QUOTED_PASSAGE_RE = /["\u201C][^"\u201D]{0,300}["\u201D]|(?<![A-Za-z])'[^']{10,300}'(?![A-Za-z])/g;
const SAME_PRODUCTION_TRAVEL_RE =
  /\b(?:pre-?broadway|try-?out|out-of-town|premiered|premieres|world premiere|(?:Broadway|Off-Broadway|New York|U\.?S\.?) premiere|touring|tour\b|national tour|transfer(?:red|s)?|moved to|presentation of|presented by|co-?production|originated|imported|originally (?:staged|produced)|workshop|previous(?:ly)? (?:run|production)|earlier (?:run|production)|years? (?:ago|earlier|before))\b/i;

function hasDifferentCityProductionSignal(cvIssues, cvReasoning, show) {
  // Needs the show: a Chicago venue is the WRONG production for an Off-Broadway page but
  // the right one for a Chicago regional page. No show, or any non-NYC market, never fires.
  if (!show || show.market !== 'broadway') return false;
  // Kill switch: DIFFERENT_CITY_SIGNAL_DISABLED=1 restores the old opening-week behaviour.
  if (process.env.DIFFERENT_CITY_SIGNAL_DISABLED === '1') return false;
  const texts = [];
  if (Array.isArray(cvIssues)) texts.push(...cvIssues.map(String));
  if (cvReasoning) texts.push(String(cvReasoning));
  if (texts.length === 0) return false;
  if (SAME_PRODUCTION_TRAVEL_RE.test(texts.join(' | '))) return false;
  // The show's own title can be a city (the musical Chicago); its venue turns "not The Secret
  // Theatre" into a market statement even when CV never writes "Off-Broadway".
  const titleRe = show.title ? new RegExp(escapeRegExp(show.title), 'gi') : null;
  const venueBare = show.venue ? String(show.venue).replace(/^the\s+/i, '').trim() : '';
  const venueNotRe = venueBare ? new RegExp('\\bnot\\s+(?:the\\s+)?' + escapeRegExp(venueBare) + '\\b', 'i') : null;
  // City and "not this market" must come from the SAME issue string, never stitched across issues.
  return texts.some((seg) => {
    let cityText = seg.replace(QUOTED_PASSAGE_RE, ' ').replace(OUTLET_CITY_RE, ' ');
    if (titleRe) cityText = cityText.replace(titleRe, ' ');
    if (!DIFFERENT_CITY_NAMES_RE.test(cityText)) return false;
    if (NOT_THIS_MARKET_RE.test(seg) || (venueNotRe && venueNotRe.test(seg))) return true;
    if (!CITY_PRODUCTION_LOCATOR_RE.test(cityText)) return false;
    return !LOCATOR_HERE_VETO_RE.test(cityText)
      && !(venueBare && new RegExp('\\b' + escapeRegExp(venueBare) + '\\b', 'i').test(cityText));
  });
}

/**
 * BRO-8643: the US-regional sibling of hasDifferentCityProductionSignal (which is NYC-market only).
 * A Seacoast Rep (Portsmouth, NH) BWW review of Mean Girls sat on the Moonlight Stage Productions
 * (Vista, CA) page: CV said "Seacoast Rep (... Portsmouth, NH), NOT Moonlight Stage Productions in
 * Vista, CA" and the 30-day opening-week net downgraded it, so it scored. The article itself never
 * prints "Portsmouth, NH", so regionalVenueMismatch (full-text, BRO-7291) could not see it either.
 *
 * Fires only when ONE CV issue string both says "not <our venue>" and places the production in a
 * different US state in "Town, ST" form. Same-city company-vs-building mismatches (a Chicago company
 * at Theater Wit) never name another state. Tour / transfer / co-production wording vetoes. State
 * table and venue keys are regional-venue-mismatch.js's, so the two checks agree on what a state and
 * "our venue" are. Kill switch: REGIONAL_STATE_SIGNAL_DISABLED=1.
 */
function hasDifferentStateProductionSignal(cvIssues, cvReasoning, show) {
  if (process.env.REGIONAL_STATE_SIGNAL_DISABLED === '1') return false;
  if (!show || show.category !== 'regional' || !show.venue) return false;
  const { ownVenueKeys, stateCode, TOWN_STATE_RE, fold } = require('./regional-venue-mismatch');
  const own = stateCode(String(show.venue).split(',').pop().trim());
  if (!own) return false;
  const notOurs = ownVenueKeys(show.venue).map((k) =>
    // "not <our venue>": up to 3 words between, none ending a clause ("NOT a Broadway theater; Arena
    // Stage is ..." is not "not Arena Stage"); "does not mention Moonlight" is absence, not a verdict
    // (same exclusion as NOT_THIS_MARKET_RE); key words may have up to two generic words between them
    // ("Bramble Arts Loft" for key "bramble loft"), as namesKey allows.
    new RegExp('(?<!\\b(?:does|do|did)\\s)\\bnot\\s+(?!(?:mention|name|reference|cite|identify|specify)\\w*\\b)(?:[^\\s.;:,()]+\\s+){0,3}?'
      + k.split(' ').map(escapeRegExp).join('(?:\\s+[^\\s.;:,()]+){0,2}?\\s+') + '\\b'));
  if (!notOurs.length) return false;
  const texts = [];
  if (Array.isArray(cvIssues)) texts.push(...cvIssues.map(String));
  if (cvReasoning) texts.push(String(cvReasoning));
  // Tour / transfer / co-production wording anywhere in the verdict vetoes, as in the NYC branch.
  if (texts.length === 0 || SAME_PRODUCTION_TRAVEL_RE.test(texts.join(' | '))) return false;
  return texts.some((seg) => {
    if (!notOurs.some((re) => re.test(fold(seg.replace(/["\u201C\u201D]/g, ''))))) return false;
    const clean = seg.replace(QUOTED_PASSAGE_RE, ' ').replace(OUTLET_CITY_RE, ' ');
    return [...clean.matchAll(TOWN_STATE_RE)].some((m) => {
      // "Arena Stage, Washington, DC": a state NAME followed by ", XX" is a city, not a state.
      if (m[1].length > 2 && /^,\s*[A-Z]{2}\b/.test(clean.slice(m.index + m[0].length))) return false;
      const st = stateCode(m[1]);
      if (!st || st === own) return false;
      // The place must locate a theatre ("Seacoast Repertory Theatre is in Portsmouth, NH", "Playhouse
      // (Tacoma, WA)"), not a byline ("critic Jane Smith, NY"): a venue word in the 50 characters before
      // it, with our own "not <venue>" clause blanked out so our venue's words cannot supply it.
      const before = clean.slice(Math.max(0, m.index - 50), m.index)
        .replace(/\bnot\s+(?:\S+\s+){0,4}/gi, ' ');
      return REGIONAL_VENUE_WORD_RE.test(before);
    });
  });
}

const REGIONAL_VENUE_WORD_RE = /\b(?:Theat(?:re|er)s?|Playhouse|Rep(?:ertory)?|Stage|Center|Centre|Hall|Opera House|Arts|Players|Company|Productions|Amphitheat(?:re|er)|Auditorium)\b/i;

// BRO-9534: "Critical excerpt '...' does not appear in scraped text" / "Critic name not found" are nits about
// a stored quote or byline, not evidence the page is a different show (Variety Mrs Warren's 2010 Stasio:
// Haiku said "clearly a review of Mrs. Warren's Profession" yet the excerpt nit read as a strong signal and
// the review went contentTier invalid). A sentence whose SUBJECT is an excerpt/quote/byline/critic is skipped.
const CV_NIT_SUBJECT_RE = /^[\s"'\u2018\u2019\u201C\u201D(\[]*(?:the\s+|a\s+)?(?:(?:critical|known|expected|provided|stored|supplied|pull)\s+)*(?:excerpts?|quotes?|pull-?quotes?|bylines?|critic(?:'s|\u2019s)?\s+name|reviewer(?:'s|\u2019s)?\s+name|author(?:'s|\u2019s)?\s+name|publish(?:ed)?\s+date)\b/i;
// Clauses, not sentences: "Critic name not found; this is a completely different show" keeps its second clause.
function cvSentences(text) {
  return String(text).replace(/(\.['\u2019\u201D"]?)\s+(?=[A-Z\u201C"])/g, '$1\n').split(/\n|;/);
}
function hasStrongDifferentShowSignal(cvIssues, cvReasoning) {
  const texts = [];
  if (Array.isArray(cvIssues)) texts.push(...cvIssues.map(String));
  if (cvReasoning) texts.push(String(cvReasoning));
  if (texts.length === 0) return false;
  return texts.flatMap(cvSentences).some(t => !CV_NIT_SUBJECT_RE.test(t) && STRONG_DIFFERENT_SHOW_MARKERS.some(re => re.test(t)));
}

/**
 * Named-different-director bypass (Hamlet 2026-05-08 FRC class).
 *
 * Hamlet OB 2026 FRC review (Vahni Kurra) was actually for Teatro La Plaza's
 * Hamlet directed by Chela De Ferrari — a completely different production at a
 * different venue. CV flagged wrongProduction:true with reasoning explicitly
 * naming "Chela De Ferrari", but the temporal override fired (within 30d of
 * opening) and downgraded confidence to 'low', allowing the review through with
 * score 91.
 *
 * Bypass logic: if the CV reasoning/issues name a director via "directed by X"
 * AND that director's last name is NOT in the show's creativeTeam directors,
 * AND the show's actual director's last name is NOT mentioned ≥2 times in the
 * scraped fullText (which would indicate the review IS legit and just compares
 * to a film/historical production), keep the wrongProduction flag at full
 * confidence rather than downgrading.
 *
 * The fullText guardrail is critical: corpus probe (2026-05-08) showed that
 * 9 of 10 candidates flagged by name-mismatch alone were CV false positives
 * where the review was legit but mentioned a film director or historical
 * director in passing (e.g. dog-day-afternoon-2026 mentions Sidney Lumet 2x
 * but is actually a real Rupert Goold stage review). Requiring the show's
 * actual director NOT be mentioned ≥2x correctly keeps the override on those.
 *
 * Prerequisite: shows.json creativeTeam must have accurate Director entries.
 * Phase 0 audit shipped 14 director corrections on 2026-05-08 (commits
 * 93eaabcf, 30d81ad2, abfa15fd in broadway-scorecard-data) using critic-
 * mention consensus to identify and fix misattributions.
 */
const DIRECTED_BY_RE = /\bdirected by ([A-Z][a-zA-ZÀ-ÿ'-]+(?: [A-Z][a-zA-ZÀ-ÿ'-]+){1,3})/g;

function _normLastName(s) {
  const cleaned = String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
  if (!cleaned) return '';
  return cleaned.split(/\s+/).pop();
}

// Match stage director credits only — excludes Music Director, Casting Director,
// Associate Director, Movement Director, Musical Director, Sound Director, etc.
// shows.json (2026-05-09 audit): 2099 "Director" + 61 "Director & Choreographer"
// + 1 "Co-Director" + 1 "Book, Director" qualify; the rest do not. Without this
// filter, a CV-named stage director sharing a last name with the show's Music
// Director or Casting Director would silently match expected and kill the bypass.
const STAGE_DIRECTOR_ROLE_RE = /^(?:director(?:\s*&\s*choreographer)?|co-director|book,\s*director)$/i;

function _isStageDirectorRole(role) {
  return STAGE_DIRECTOR_ROLE_RE.test(String(role || '').trim());
}

function hasNamedDifferentDirectorSignal(cvIssues, cvReasoning, show, fullText) {
  if (!show || !fullText) return false;
  const directors = (show.creativeTeam || []).filter(c => _isStageDirectorRole(c.role));
  const expectedLastNames = new Set(directors.map(c => _normLastName(c.name)).filter(Boolean));
  if (expectedLastNames.size === 0) return false;

  const cvText = [
    ...(Array.isArray(cvIssues) ? cvIssues.map(String) : []),
    String(cvReasoning || ''),
  ].join(' | ');
  if (!cvText) return false;

  const cvNamedLastNames = new Set();
  for (const m of cvText.matchAll(DIRECTED_BY_RE)) {
    const ln = _normLastName(m[1]);
    if (ln) cvNamedLastNames.add(ln);
  }
  if (cvNamedLastNames.size === 0) return false;

  // Require: at least one CV-named director NOT in expected, AND no CV-named director matches expected
  const anyMatched = [...cvNamedLastNames].some(n => expectedLastNames.has(n));
  if (anyMatched) return false;

  // Guardrail: if the SHOW's actual director's last name appears ≥2 times in the
  // scraped fullText, the review is almost certainly legitimate and the CV-named
  // director is a passing reference (e.g. comparing to a film or historical revival).
  for (const expected of expectedLastNames) {
    if (expected.length < 4) continue; // skip 3-letter names (too noisy: "gold", "ash")
    const re = new RegExp('\\b' + expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'gi');
    const mentions = (fullText.match(re) || []).length;
    if (mentions >= 2) return false;
  }

  if (_namesOnlyPriorProductionDirectors(cvNamedLastNames, show, fullText)) return false;

  return true;
}

/**
 * BRO-5637: every CV-named director directed an EARLIER, already-closed
 * production of this title (prior-run-sibling buildPriorProductionDirectors),
 * and the text names this production's own director in full at least once.
 * That is a revival review recalling the earlier staging ("Joe Mantello's 2011
 * production"), not a review of a different staging, so the bypass must not
 * keep the flag. The full-name mention keeps a misdated old review (a 2011
 * Mantello review stamped with a 2026 scrape date) excluded; a bare surname is
 * not enough because some are common words ("Gold", "Price"). The lineage is
 * looked up by show.id: callers pass trimmed show objects.
 */
function _namesOnlyPriorProductionDirectors(cvNamedLastNames, show, fullText) {
  const prior = show && show.id ? getMultiProdGuards().priorDirectors[show.id] : null;
  if (!prior || prior.size === 0) return false;
  const priorLastNames = new Set([...prior.keys()].map(_normLastName).filter(Boolean));
  if (![...cvNamedLastNames].every(n => priorLastNames.has(n))) return false;
  const esc = t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return (show.creativeTeam || []).filter(c => _isStageDirectorRole(c.role)).some(c => {
    const parts = String(c.name || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length < 2) return false;
    return new RegExp('\\b' + parts.map(esc).join('\\s+') + '\\b', 'i').test(fullText);
  });
}

// BRO-2836: an unreadable date must never look identical to "the guard
// considered this and the flag stands". Capped + deduped so a 35k-review
// rebuild cannot flood logs; sentinel strings with no digits
// ("For a previous production") are legitimate nulls and stay quiet.
const _unparseableDates = new Set();
const UNPARSEABLE_WARN_CAP = 20;
function warnUnparseableDate(field, value) {
  if (typeof value !== 'string' || !/\d/.test(value)) return;
  const key = field + '|' + value;
  if (_unparseableDates.has(key)) return;
  _unparseableDates.add(key);
  if (_unparseableDates.size <= UNPARSEABLE_WARN_CAP) {
    console.warn(`[review-guards] applyTemporalOverrides: unparseable ${field} ${JSON.stringify(value)} — temporal override skipped`);
  }
}
function getUnparseableDateCount() { return _unparseableDates.size; }

/**
 * Foreign-roundup-URL bypass (BRO-989, Schmigadoon 2026-04-20 EBT incident).
 * A file's bwwRoundupUrl slug names the roundup's SHOW. Wrong-content evidence
 * only when the slug does NOT match the expected show AND positively names a
 * DIFFERENT known show (otherShowTitles, caller-supplied from shows.json).
 * A bare slug mismatch is not enough: BWW slugs drop accents, merge slashed
 * titles and omit subtitles ("Les Misérables" vs LES-MISERABLES), so ~77% of
 * mismatches in the corpus were legit (ship-check probe 2026-10-04).
 */
function hasForeignRoundupUrlSignal(roundupUrl, show, otherShowTitles) {
  if (!roundupUrl || !show || !show.title || !Array.isArray(otherShowTitles)) return false;
  const u = String(roundupUrl);
  if (!/review-roundup/i.test(u)) return false;
  if (urlSlugMatchesShowTitle(u, show.title)) return false;
  const fold = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const own = fold(show.title);
  const slugWords = fold(u.split('/').pop());
  const squashed = slugWords.replace(/ /g, '');
  // ZERO overlap with the expected title: no distinctive title word (2+ letters,
  // stopwords dropped) may appear anywhere in the slug (substring of the squashed
  // slug covers slashed/merged titles like BERNHARDTHAMLET).
  const stop = new Set(['the', 'and', 'new', 'musical', 'play', 'broadway', 'part', 'for']);
  const ownWords = own.split(' ').filter(w => w.length >= 2 && !stop.has(w));
  if (ownWords.some(w => squashed.includes(w))) return false;
  return otherShowTitles.some(t => fold(t) && fold(t) !== own && urlSlugMatchesShowTitle(u, t));
}

function applyTemporalOverrides(wpFlag, filmTvFlag, wpConfidence, openingDate, publishDate, cvContext) {
  let resultWpConfidence = wpConfidence;
  let resultFilmTvFlag = filmTvFlag;
  // wrongShow (CV wrongArticle + wrongProduction → the rebuild's wrongShow
  // family, or a classifier verdict) shares the single CV confidence field.
  // Audit S6-T4 (BRO-4204): the in-window veto below covers it too.
  const wsFlag = !!(cvContext && cvContext.wrongShow);
  let resultWsConfidence = wpConfidence;

  const strongDifferent =
    !!(cvContext && hasStrongDifferentShowSignal(cvContext.issues, cvContext.reasoning)) ||
    !!(cvContext && hasNamedDifferentDirectorSignal(cvContext.issues, cvContext.reasoning, cvContext.show, cvContext.fullText)) ||
    !!(cvContext && hasDifferentCityProductionSignal(cvContext.issues, cvContext.reasoning, cvContext.show)) ||
    !!(cvContext && hasDifferentStateProductionSignal(cvContext.issues, cvContext.reasoning, cvContext.show)) ||
    !!(cvContext && hasForeignRoundupUrlSignal(cvContext.bwwRoundupUrl, cvContext.show, cvContext.otherShowTitles));

  // In-window + slug-match veto (audit S6-T4, BRO-4204). The 30-day rule
  // below is the opening-week safety net; this is the run-long one: a review
  // whose URL slug names the show, published inside the production's own run
  // window (previews − 14d … closing + 14d, or opening ± 30d when the show
  // has no closingDate), is about THIS production whatever the outlet's tier
  // — tier gating stays out of the guard layer. The 2026-09 audit sample:
  // 8 of 12 hidden T1/T2 reviews were exactly this shape. The strong-signal
  // bypass (Schmigadoon EBT markers, Hamlet FRC named director) still wins:
  // a slug match says which title, not which staging of it.
  let inWindowSlugMatch = false;
  if (!strongDifferent && cvContext && cvContext.show && cvContext.url && publishDate) {
    inWindowSlugMatch = isInWindowSlugMatchedReview({ url: cvContext.url, publishDate }, cvContext.show);
    if (inWindowSlugMatch) {
      if (wpFlag) resultWpConfidence = 'low';
      if (wsFlag) resultWsConfidence = 'low';
    }
  }

  if (!strongDifferent && openingDate && publishDate) {
    // BRO-2835: these were `new Date(...)`, which returns Invalid Date for an
    // ordinal-suffixed publishDate ("April 18th, 2019"). The !isNaN guard then
    // short-circuited and this safety net never fired — silently, for 4718 of
    // 35167 dated reviews (13.4%), 529 of them carrying wrongProduction:true.
    // BRO-1930 converted 15 publishDate call sites to parseDate on 2026-08-26
    // and missed this one, the only one inside the guard library itself, which
    // is why test-temporal-override-regression.js went red the same day.
    //
    // parseDate alone is NOT sufficient: it enforces a 1970-2030 window and
    // returns null for the-mousetrap-west-end-2021's openingDate of 1952-11-25,
    // which would newly EXCLUDE reviews that currently get the override. Fall
    // back to parseHistoricalDate, which is exported for exactly this case.
    const { parseDate: pd, parseHistoricalDate: phd } = require('./date-utils');
    const opening = pd(openingDate) || phd(openingDate);
    const publish = pd(publishDate) || phd(publishDate);
    if (!publish || !opening) {
      warnUnparseableDate(!publish ? 'publishDate' : 'openingDate', !publish ? publishDate : openingDate);
    }
    if (opening && publish && !isNaN(opening.getTime()) && !isNaN(publish.getTime())) {
      const daysDiff = Math.abs((publish.getTime() - opening.getTime()) / 86400000);
      if (daysDiff <= 30) {
        if (wpFlag) resultWpConfidence = 'low';
        if (wsFlag) resultWsConfidence = 'low';
        if (filmTvFlag) resultFilmTvFlag = false;
      }
    }
  }

  return {
    wpConfidence: resultWpConfidence,
    wsConfidence: resultWsConfidence,
    filmTvFlag: resultFilmTvFlag,
    bypassedForStrongSignal: strongDifferent,
    inWindowSlugMatch,
  };
}

/**
 * Same-title / different-year false-positive guard (R&J Delacorte 2026 incident).
 *
 * Returns true when a review's publishDate falls inside THIS production's own
 * run window — from previewsStartDate (or openingDate) minus a lead grace,
 * through the later of openingDate/closingDate plus a lag grace.
 *
 * A review published inside its own production's window is overwhelmingly about
 * THAT production, even when a same-title production exists in another year.
 * On 2026-06-15 the LLM flagged in-window Shakespeare-in-the-Park reviews of
 * romeo-and-juliet-off-broadway-2026 (opening 2026-06-11) as the 2024
 * Connor/Zegler Broadway "Romeo + Juliet" because the titles collide — the
 * show went scoreless on the live site and the newsletter.
 *
 * Used as a hard exemption against same-title/different-year wrongProduction
 * flags in classify-wrong-production.js. NOT wired into applyTemporalOverrides
 * or the rebuild CV pre-pass, which protect genuine concurrent-different-
 * production flags (e.g. Hamlet 2026 FRC named-director bypass) via other paths.
 *
 * Pure — no I/O. leadDays defaults to 21 (critics attend previews ahead of
 * opening); lagDays defaults to 30 (a review can post weeks after opening),
 * matching the existing applyTemporalOverrides 30-day trailing window.
 *
 * @param {{ previewsStartDate?: string, openingDate?: string, closingDate?: string }} show
 * @param {string|null} publishDate
 * @param {{ leadDays?: number, lagDays?: number }} [opts]
 * @returns {boolean}
 */
function isReviewWithinOwnProductionWindow(show, publishDate, opts = {}) {
  if (!show || !publishDate) return false;
  const leadDays = Number.isFinite(opts.leadDays) ? opts.leadDays : 21;
  const lagDays = Number.isFinite(opts.lagDays) ? opts.lagDays : 30;
  // BRO-3513: same anchor as the URL-date guard (earliest of previewDate,
  // previewsStartDate, openingDate) so the two never disagree.
  const start = require('./date-guard').earliestShowDate(show);
  const openOrStart = show.openingDate || show.previewsStartDate || start;
  if (!start || !openOrStart) return false;
  const { toDateMs } = require('./date-utils');
  const startMs = toDateMs(start);
  let upperMs = toDateMs(openOrStart);
  const publishMs = toDateMs(publishDate);
  if (isNaN(startMs) || isNaN(upperMs) || isNaN(publishMs)) return false;
  // Upper bound = the later of opening / closing, plus the lag grace.
  if (show.closingDate) {
    const closeMs = toDateMs(show.closingDate);
    if (!isNaN(closeMs) && closeMs > upperMs) upperMs = closeMs;
  }
  const lowerBound = startMs - leadDays * 86400000;
  const upperBound = upperMs + lagDays * 86400000;
  return publishMs >= lowerBound && publishMs <= upperBound;
}

// ---------------------------------------------------------------------------
// In-window + slug-match veto for CV/classifier wrongProduction / wrongShow
// flags (2026 data audit S6-T4, BRO-4204)
// ---------------------------------------------------------------------------
//
// The audit sampled 12 hidden tier-1/2 reviews: 8 were in-window reviews
// whose URL slug named the show, flagged wrongProduction or wrongShow by the
// contentVerification pass (rebuild 'CV-promoted: …' promotions) or the
// classify-wrong-production / classify-wrong-show LLM scripts, which read
// truncated or context-heavy text and mistook a real review for a preview,
// a feature, or another staging. Neither the classifier nor the rebuild's
// promotion chain had a "published inside its own run, slug names the
// show" veto — applyTemporalOverrides only knew opening ± 30 days.
//
// Wiring (all four sit on the same helper so they cannot drift):
//   • applyTemporalOverrides (CV time, content-verifier.js): confidence → low
//   • explainExclusion's wrongProduction / wrongShow branches (guard layer)
//   • rebuild-all-reviews.js's inline wrongProduction / wrongShow gates
//   • scoring-delta.js decideInclusion (the §12.7 replay)
//
// Scope — deliberately narrow. Only flags whose provenance IS a CV /
// classifier verdict are vetoed (isCvSourcedWrongProduction /
// isCvSourcedWrongShow). Date-gate flags (ingest-anticipatory-gate, the
// pre-window date guard, cross-show URL dedup), cross-market region flags
// (wrongProductionNote), ensemble rejections (rejectionReason), human
// confirmations (humanReviewedWrongProduction: true) and manual reasons
// (hamlet-off-broadway-2026's 54 backfilled reasons) are untouched. The
// strong-signal bypass — Schmigadoon EBT markers, Hamlet FRC named-director
// — also wins here: a slug match says which title, not which staging. And a
// file whose CURRENT CV verdict still affirms the flag at high confidence
// keeps it (currentCvVerdictStands — see its docstring for the corpus
// evidence: the guard layer's vetoable population is the STALE flags, whose
// CV was later re-verified false but never cleared on disk).
// Measured 2026-09-28 with the real predicate over all 18,227 flagged files:
// 510 CV/classifier flags are in-window + slug-matched; after the
// current-verdict carve-out and the wrong-content / invalid-tier parity
// refusal below, every remaining candidate is either already cleared (the
// venue-rename stale class — Roundabout's American Airlines → Todd Haimes,
// Cort → James Earl Jones, Brooks Atkinson → Lena Horne — carries
// wrongProductionOverride from reverify-era-venue-wrongprod, 2026-07-20) or
// still held by another rule, so the live corpus does not move. The rule's
// value is the CV-time downgrade for new verdicts and prevention for the
// next un-stamped promotion (scoring-delta: 0 flips; §12.7 corpus scan in
// the BRO-4204 S6 report).

/** Lead before previews (or opening when there are no previews). */
const IN_WINDOW_VETO_LEAD_DAYS = 14;
/** Lag after closing (or after opening when closing is the later date). */
const IN_WINDOW_VETO_LAG_DAYS = 14;
/** Symmetric window around opening for a show with no closingDate. */
const IN_WINDOW_VETO_NO_CLOSING_DAYS = 30;

const CV_PROMOTED_WRONG_PRODUCTION_REASON_RE = /^CV-promoted\b/;
const CV_OR_CLASSIFIER_WRONG_SHOW_REASON_RE = /^(?:CV-promoted\b|LLM\b)/;

function _stripApostrophes(s) {
  return String(s || '').replace(/[‘’']/g, '');
}

/**
 * Does the URL's path slug name the show? Two or more distinctive title
 * tokens (same tokenizer as isLikelyStaleWrongShow) must appear in the slug;
 * a title with at most one distinctive token ("Data", "Job", "The Pass",
 * "Oh, Mary!") must appear whole — articles included — as a contiguous run
 * of slug words, so "celebrity-sex-pass-review" does not match The Pass.
 * Apostrophes are dropped on both sides ("Abigail's Party" ⇔ abigails-party).
 */
function urlSlugMatchesShowTitle(url, title) {
  if (!url || !title) return false;
  let pathname;
  try { pathname = new URL(String(url)).pathname; } catch { return false; }
  const slugText = _stripApostrophes(pathname.replace(/\.[a-z0-9]+$/i, '')).toLowerCase();
  const cleanTitle = _stripApostrophes(title);
  const titleTokens = _wrongShowTitleTokens(cleanTitle);
  if (titleTokens.length >= 2) {
    const urlTokens = new Set(_wrongShowTitleTokens(slugText));
    let overlap = 0;
    for (const t of titleTokens) if (urlTokens.has(t)) overlap++;
    return overlap >= 2;
  }
  const phrase = cleanTitle.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!phrase) return false;
  const slugWords = ' ' + slugText.replace(/[^a-z0-9]+/g, ' ').trim() + ' ';
  return slugWords.includes(' ' + phrase + ' ');
}

/**
 * The veto's production window: previews − 14d … closing + 14d (via
 * isReviewWithinOwnProductionWindow, which takes the later of opening /
 * closing as the upper anchor), or opening ± 30d for a show with no
 * closingDate. Same date parsers as applyTemporalOverrides (ordinal
 * publishDates, pre-1970 openings).
 */
function isWithinInWindowVetoWindow(show, publishDate) {
  if (!show || !publishDate) return false;
  const { parseDate: pd, parseHistoricalDate: phd } = require('./date-utils');
  const publish = publishDate instanceof Date ? publishDate : (pd(publishDate) || phd(publishDate));
  if (!publish || isNaN(publish.getTime())) return false;
  if (show.closingDate) {
    return isReviewWithinOwnProductionWindow(show, publish, {
      leadDays: IN_WINDOW_VETO_LEAD_DAYS, lagDays: IN_WINDOW_VETO_LAG_DAYS,
    });
  }
  if (!show.openingDate) return false;
  return isReviewWithinOwnProductionWindow({ openingDate: show.openingDate }, publish, {
    leadDays: IN_WINDOW_VETO_NO_CLOSING_DAYS, lagDays: IN_WINDOW_VETO_NO_CLOSING_DAYS,
  });
}

/**
 * The pure date + slug test: URL slug names the show AND publishDate is
 * inside the veto window. No provenance or strong-signal logic — callers
 * that hold a CV verdict layer that on (cvFlagVetoedInWindow below;
 * applyTemporalOverrides has already computed strongDifferent).
 */
function isInWindowSlugMatchedReview(data, show) {
  if (!data || !show || !data.url || !data.publishDate || !show.title) return false;
  if (!urlSlugMatchesShowTitle(data.url, show.title)) return false;
  return isWithinInWindowVetoWindow(show, data.publishDate);
}

/**
 * BRO-7050: single-verdict hold (scripts/lib/single-verdict-guard.js) with the
 * current-CV second-family signal supplied from this module's own predicates.
 * kind: 'nonReview' | 'wrongProduction' | 'wrongShow' | 'rejection'.
 * Returns the full evaluation ({held, reason, families, listedBy, scored}).
 */
function soloVerdictHeld(data, kind, ctx = {}) {
  if (!data) return { held: false, reason: 'no-data', families: [], listedBy: [], scored: false };
  const cv = data.contentVerification;
  const rejKind = kind === 'rejection'
    ? (data.rejectionReason === 'wrong_show' ? 'wrongShow'
      : data.rejectionReason === 'wrong_production' ? 'wrongProduction' : 'nonReview')
    : kind;
  const cvStands = rejKind === 'nonReview'
    ? !!cv && cv.confidence === 'high' && (cvArticleTypeNonReview(cv) || cvWrongArticleFamily(cv) === 'nonReview')
    : currentCvVerdictStands(data, rejKind);
  return evaluateSoloVerdictHold(data, kind, { ...ctx, cvStands });
}

/**
 * wrongProduction whose provenance is a CV promotion ('CV-promoted: …' —
 * NOT 'CV-low-but-strong-signal', that path is the strong-signal bypass) or
 * classify-wrong-production.js (llmClassified). A wrongProductionNote or
 * wrongProductionDetectedBy means a date / cross-market / cross-show-URL /
 * ingest gate set the flag; rejectionReason means the scoring ensemble did.
 */
function isCvSourcedWrongProduction(data) {
  if (!data || data.wrongProduction !== true) return false;
  if (data.wrongProductionNote || data.wrongProductionDetectedBy) return false;
  if (data.humanReviewedWrongProduction === true) return false;
  if (data.rejectionReason) return false;
  return CV_PROMOTED_WRONG_PRODUCTION_REASON_RE.test(String(data.wrongProductionReason || ''))
    || data.llmClassified === 'wrongProduction';
}

/**
 * wrongShow whose provenance is a CV promotion ('CV-promoted: …',
 * 'CV-promoted (film/TV): …') or classify-wrong-show.js ('LLM: …',
 * 'LLM (medium): …'). Same exclusions as the wrongProduction sibling.
 */
function isCvSourcedWrongShow(data) {
  if (!data || data.wrongShow !== true) return false;
  if (data.wrongShowNote) return false;
  if (data.humanReviewedWrongShow === true) return false;
  if (data.rejectionReason) return false;
  return CV_OR_CLASSIFIER_WRONG_SHOW_REASON_RE.test(String(data.wrongShowReason || ''));
}

/** The strong-signal bypass, read off the file's own CV verdict. */
function hasStrongDifferentProductionSignal(data, show) {
  const cv = data && data.contentVerification;
  if (!cv) return false;
  return hasStrongDifferentShowSignal(cv.issues, cv.reasoning)
    || hasNamedDifferentDirectorSignal(cv.issues, cv.reasoning, show, data.fullText)
    || hasDifferentCityProductionSignal(cv.issues, cv.reasoning, show)
    || hasDifferentStateProductionSignal(cv.issues, cv.reasoning, show);
}

/**
 * Should a CV/classifier-sourced wrongProduction / wrongShow flag be treated
 * as low-confidence (i.e. NOT exclude the review)?
 *
 * @param {object} data - review-texts file contents
 * @param {object} show - shows.json entry (title + dates; creativeTeam for the named-director bypass)
 * @param {'wrongProduction'|'wrongShow'} kind
 * @param {{ urlFiledUnderOtherShow?: boolean }} [ctx] - callers with the
 *   rebuild's urlShowIdsAll index pass true when the same URL is also filed
 *   under another production: releasing this copy would double-count it
 *   with the copy the cross-show URL dedup already kept. explainExclusion has
 *   no index and passes nothing (a documented over-count, same class as its
 *   other context-free limitations).
 * @returns {boolean}
 */
function cvFlagVetoedInWindow(data, show, kind, ctx = {}) {
  if (!data || !show) return false;
  // BRO-7155: a person's wrongShow/wrongProduction verdict is never vetoed.
  if (kind === 'wrongShow' && require('./wrong-production-autoclear').isWrongShowHeld(data)) return false;
  if (kind === 'wrongProduction' && require('./wrong-production-autoclear').isWrongProductionHeld(data)) return false;
  if (ctx && ctx.urlFiledUnderOtherShow === true) return false;
  // BRO-7050: one automated classifier verdict never hides an aggregator-listed
  // or full-text-scored review (same safety carve-outs as below, no window test).
  if (soloVerdictHeld(data, kind, ctx).held && !hasStrongDifferentProductionSignal(data, show)) return true;
  const sourced = kind === 'wrongShow' ? isCvSourcedWrongShow(data) : isCvSourcedWrongProduction(data);
  if (!sourced) return false;
  // The collector's / promotion's wrong-content stamps are lifted only by a
  // real clear (explainExclusion's wrongContentFlagsUncleared and
  // contentTierInvalid rules read the clear breadcrumbs, never this veto),
  // and rebuild-all-reviews.js's inline loop has no gate of its own for
  // either field — so a veto that released such a file would put it into
  // reviews.json while every guard-layer caller still reports it excluded.
  // Treating the flag as low-confidence is not a clear; parity wins.
  if (data.incompleteReason === 'wrong_content' || data.contentTier === 'invalid') return false;
  if (hasStrongDifferentProductionSignal(data, show)) return false;
  if (currentCvVerdictStands(data, kind)) return false;
  return isInWindowSlugMatchedReview(data, show);
}

/**
 * The file's CURRENT contentVerification verdict affirms this same flag at
 * high confidence — the flag is fresh, not stale, and the guard layer does
 * not second-guess it.
 *
 * Why this carve-out exists (corpus scan 2026-09-28, the real predicate over
 * all 18,227 flagged files): 510 CV/classifier flags are in-window +
 * slug-matched; the 37 with no other exclusion split into two classes.
 * 23 are STALE — a later CV pass flipped wrongProduction back to false
 * ("legitimate Broadway review at the American Airlines Theatre, the
 * correct pre-2023 name": the Roundabout / Cort / Brooks Atkinson venue
 * renames); those already carry wrongProductionOverride from
 * reverify-era-venue-wrongprod (2026-07-20) and are included today. 14
 * still carry a high-confidence cv.wrongProduction naming another staging (Steppenwolf,
 * Atlanta's Alliance, Pasadena Playhouse, Arena Stage, the National
 * Theatre…) — and their publishDates sit on opening night / opening + 1,
 * i.e. the aggregator's stamped date, so "inside the run window" says
 * nothing about them; about half are real wrong-production reviews
 * (tuck-everlasting-2016/variety is the 2015 Atlanta review, this-is-our-
 * youth-2014/timeout is the Chicago page). A veto that released them would
 * put pans of other productions into live scores. Those verdicts were
 * written by bulk re-verification, outside applyTemporalOverrides — the
 * CV-time path keeps downgrading (it runs before the verdict is stored,
 * exactly like the 30-day opening-week rule it extends).
 *
 * For wrongShow the CV shape behind the flag is wrongArticle (and/or
 * wrongProduction); a high-confidence wrongArticle that no human has
 * cleared is explainExclusion's own cvWrongArticleHighConfidence rule, so
 * releasing the wrongShow flag under it would only move the exclusion, and
 * the rebuild's inline loop (which has no such rule) would diverge.
 */
function currentCvVerdictStands(data, kind) {
  const cv = data && data.contentVerification;
  if (!cv || cv.confidence !== 'high') return false;
  if (cv.wrongProduction === true) return true;
  if (kind === 'wrongShow' && cv.wrongArticle === true && !cvWrongArticleManuallyCleared(data)) return true;
  return false;
}

/**
 * Decide whether a wrongProduction verdict is a same-title/different-year false
 * positive: the review is in-window of THIS production AND the alleged target
 * production (if known) is NOT itself active at publish time. A concurrent
 * same-title production (two stagings in the same weeks) is NOT exempted — that
 * could genuinely be the review's subject, so real cross-attribution detection
 * is preserved.
 *
 * @param {object} show - the production the review is filed under
 * @param {string|null} publishDate
 * @param {object|null} [targetShow] - the production the classifier thinks the review belongs to
 * @returns {boolean}
 */
function isSameTitleDifferentYearFalsePositive(show, publishDate, targetShow = null) {
  if (!isReviewWithinOwnProductionWindow(show, publishDate)) return false;
  // If the alleged target production is itself running near publish time, the
  // flag could be a real concurrent cross-attribution — don't exempt.
  if (targetShow && isReviewWithinOwnProductionWindow(targetShow, publishDate, { leadDays: 21, lagDays: 60 })) {
    return false;
  }
  return true;
}

// Pre-opening temporal gate (Benjamin Button OB, 2026-07-21). A show that has
// never opened (status announced/upcoming/previews) can only carry reviews
// published near its own previews/opening window — anything published long
// before that window is a different production (title-matched aggregator
// contamination: WET attached 2023 Southwark Playhouse reviews to the unopened
// 2026 Public Theater entry, the async wrongProduction classifier caught only
// 3 of 5, and the 2 leaked reviews moved the show 67→78 in the daily digest).
// Lead is deliberately much wider than isReviewWithinOwnProductionWindow's 21
// days: this is a hard exclusion, so it must never clip legitimate early
// coverage (Talkin' Broadway publishes 24h early; previews reviews trail
// previewsStart; 33 unopened shows carry only an openingDate, and a preview
// period can run 8-9 weeks before it). Contamination in this class is YEARS
// early, so a 120-day lead loses nothing against it.
const PRE_OPENING_LEAD_DAYS = 120;
// A never-opened show with NO dates at all cannot have been reviewed — but a
// stale 'announced' entry whose reviews just landed must keep them so the
// review-driven status-flip backstop still sees review activity. One year of
// recent-past grace keeps that path alive while excluding prior-production
// history.
const UNSCHEDULED_MAX_AGE_DAYS = 365;

/**
 * True when `data` is a review that cannot belong to this never-opened
 * production: published more than PRE_OPENING_LEAD_DAYS before the show's own
 * previews/opening date, or (for shows with no dates at all) more than
 * UNSCHEDULED_MAX_AGE_DAYS in the past.
 *
 * Inactive for open/closed shows (historical publishDates are often
 * LLM-stamped and unreliable — see feedback_llm_wrongprod_false_positives),
 * for shows with declared priorRuns (returning productions legitimately carry
 * prior-run reviews), and for reviews carrying any of the manual-clear /
 * early-date override flags the wrongProduction gates honor.
 *
 * Pure — no I/O. `nowMs` injectable for tests.
 *
 * @param {object} data - review file contents
 * @param {object|null|undefined} show - shows.json entry the review is filed under
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function isPrematureReviewForUnopenedShow(data, show, nowMs = Date.now()) {
  if (!data || !show) return false;
  const status = String(show.status || '').toLowerCase();
  if (status !== 'announced' && status !== 'upcoming' && status !== 'previews') return false;
  // Only a priorRuns entry that actually carries a date is a usable prior-run
  // declaration — a junk `[{}]` must not disable the gate (matches the shape
  // isWithinPriorRun in wrong-production-autoclear.js treats as meaningful).
  if (
    Array.isArray(show.priorRuns) &&
    show.priorRuns.some(r => r && (r.openingDate || r.closingDate || r.previewsStartDate))
  ) return false;
  // Same carve-out for a declared tourLegs entry — a review of the CURRENT
  // touring production's earlier venue stop is not premature, it's coverage
  // of this same production continuity (see wrong-production-autoclear.js).
  if (
    Array.isArray(show.tourLegs) &&
    show.tourLegs.some(l => l && (l.startDate || l.endDate))
  ) return false;
  if (
    data.wrongProductionManualClear === true ||
    data.wrongProductionOverride === true ||
    humanClearsWrongProduction(data) ||
    data.allowEarlyDate === true ||
    data.allowCrossMarket === true
  ) return false;
  const publishMs = require('./date-utils').toDateMs(data.publishDate);
  if (isNaN(publishMs)) return false;
  // MIN of previewDate/previewsStartDate/openingDate — same anchor as the
  // date-guard window logic, so an inverted/stale date pair can never push the
  // window start later than the true first performance.
  const start = require('./date-guard').earliestShowDate(show);
  if (start) {
    const startMs = require('./date-utils').toDateMs(start);
    if (isNaN(startMs)) return false;
    return publishMs < startMs - PRE_OPENING_LEAD_DAYS * 86400000;
  }
  return publishMs < nowMs - UNSCHEDULED_MAX_AGE_DAYS * 86400000;
}

// BRO-7210: ingest-side counterpart of isPrematureReviewForUnopenedShow. That read-side
// guard covers only never-opened rows with a 120d window; an announced/new row also gets
// an OLD production's review attached at ingest (the-apology-west-end-2027 took a 2022
// London Box Office review of a different production; private-lives-2025 took five
// 2011/2012 reviews). A review published more than a year BEFORE the row's first date is
// never this production's, whatever the row's status. Dry run over 79,432 files: 2,285
// match, 2,238 already excluded elsewhere, 47 would have been newly refused.
const OLD_PRODUCTION_LEAD_DAYS = 365;
/**
 * Pure. Returns 'oldProductionReview' when `publishDate` is more than
 * OLD_PRODUCTION_LEAD_DAYS before the row's earliest show date, else null.
 * Silent (null) for rows with declared priorRuns/tourLegs, no usable show date or
 * review date, and writes carrying a human override.
 * @param {{publishDate?: string, wrongProductionManualClear?: boolean, wrongProductionOverride?: boolean, humanReviewedWrongProduction?: boolean, allowEarlyDate?: boolean, humanReviewedEarlyPublish?: boolean, allowCrossMarket?: boolean}} review
 * @param {object|null|undefined} show
 * @returns {string|null}
 */
function oldProductionReviewReason(review, show) {
  if (!review || !show) return null;
  if (Array.isArray(show.priorRuns) && show.priorRuns.some(r => r && (r.openingDate || r.closingDate || r.previewsStartDate))) return null;
  if (Array.isArray(show.tourLegs) && show.tourLegs.some(l => l && (l.startDate || l.endDate))) return null;
  if (
    review.wrongProductionManualClear === true || review.wrongProductionOverride === true ||
    humanClearsWrongProduction(review) || review.allowEarlyDate === true ||
    review.humanReviewedEarlyPublish === true || review.allowCrossMarket === true
  ) return null;
  const du = require('./date-utils');
  const publishMs = du.toDateMs(review.publishDate);
  if (isNaN(publishMs)) return null;
  const start = require('./date-guard').earliestShowDate(show);
  if (!start) return null;
  const startMs = du.toDateMs(start);
  if (isNaN(startMs)) return null;
  return publishMs < startMs - OLD_PRODUCTION_LEAD_DAYS * 86400000 ? 'oldProductionReview' : null;
}

/**
 * Festival / public-theater venue carve-out (R&J Delacorte 2026 incident).
 *
 * The Public Theater's Delacorte Theater (Free Shakespeare in the Park) is a
 * legitimate NYC not-for-profit venue that this dataset files under the
 * `off-broadway` category. The contentVerification LLM repeatedly objects that
 * "Delacorte / Shakespeare in the Park is NOT an Off-Broadway venue" and turns
 * that venue-taxonomy quibble into BOTH a wrongProduction flag and isValid=false
 * — dropping legitimate, correctly-attributed reviews. On 2026-06-15 this made
 * romeo-and-juliet-off-broadway-2026 render scoreless.
 *
 * Venue classification is never grounds for wrongProduction (the review is about
 * the right show at the right venue) and is not, by itself, grounds for
 * isValid=false. Scoped to shows whose OWN venue is one of the exempt festival
 * venues, so a genuine wrong-venue / tour review on an ordinary show is
 * unaffected.
 */
// Scoped to the OUTDOOR festival stage only (Delacorte / Free Shakespeare in the
// Park). Deliberately does NOT match the broader "Public Theater" family — the
// Public's indoor Newman / Anspacher / LuEsther / Joe's Pub stages are
// unambiguously off-broadway and carry no "is this Off-Broadway?" taxonomy
// quibble, so the carve-out must not widen to them (ship-check P0, 2026-06-16).
const FESTIVAL_VENUE_SHOW_RE = /delacorte|shakespeare in the park/i;

// An issue / reasoning fragment is a "venue-classification objection" when it
// argues the venue isn't Off-Broadway / is an outdoor festival stage, rather
// than identifying wrong content. Anchored to festival-venue vocabulary so
// truncation / byline / excerpt-mismatch issues are NOT swept up.
const VENUE_CLASSIFICATION_OBJECTION_RE = /(?:not\b[^.]*\boff-?broadway|off-?broadway[^.]*\bnot\b|shakespeare in the park|delacorte|outdoor (?:summer )?festival|central park)/i;

// A fragment that asserts a genuinely DIFFERENT production (not a venue-taxonomy
// quibble): a comparative production reference, an explicit wrong-show/wrong-
// production phrase, or the SHOW (not an excerpt) being absent from the text.
// A year-mismatch check is layered on in reasoningAssertsDifferentProduction().
// Used to veto the venue carve-out so a real different-year/different-cast review
// at the SAME festival stage (e.g. "the 2023 Delacorte staging, not the 2026
// one") is NOT cleared.
//
// Deliberately precise — does NOT reuse hasStrongDifferentShowSignal here because
// its broad `/does not appear in/i` marker collides with the legitimate
// excerpt-mismatch phrasing ("the known excerpt does not appear in the scraped
// text") that the real R&J/NYSR venue-objection CV carries. The show-absence
// alternative below is subject-anchored to show/production/play/musical/title so
// "the excerpt does not appear" does NOT trip it.
const DIFFERENT_PRODUCTION_ASSERTION_RE = new RegExp([
  '\\b(?:different|another|separate|earlier|prior|previous|original|other)\\s+(?:cast|director|production|staging|show|mounting|revival|version|season|run|engagement|company)\\b',
  '\\breviews?\\s+(?:a|an|the)?\\s*different\\s+show\\b',
  '\\bwrong\\s+production\\b',
  '\\b(?:completely|entirely)\\s+different\\s+(?:show|production)\\b',
  '\\bdifferent\\s+(?:show|production)\\s+entirely\\b',
  '\\b(?:expected\\s+show|the\\s+show|the\\s+production|the\\s+play|the\\s+musical|the\\s+title)\\b[^.]*\\bdoes(?:n.?t| not)\\s+appear\\b',
].join('|'), 'i');

function isVenueClassificationObjection(text) {
  if (!text) return false;
  return VENUE_CLASSIFICATION_OBJECTION_RE.test(String(text));
}

function showHasFestivalVenue(show) {
  return !!(show && show.venue && FESTIVAL_VENUE_SHOW_RE.test(show.venue));
}

// BRO-6716: the same taxonomy quibble on an ordinary Off-Broadway show. Older
// verifier prompts assumed Broadway, so a correct Off-Broadway review came back
// wrongProduction=true with "the production is Off-Broadway, not Broadway" or
// "<venue>, which is an Off-Broadway venue". On an off-broadway-category show
// that is agreement, not a mismatch. Deliberately one-directional: "not
// Off-Broadway" (a Broadway transfer) does NOT match.
const OFF_BROADWAY_CATEGORY_OBJECTION_RE = /off[- ]?broadway\b(?:[^.]|(?<=\b(?:[A-Z]|St|Mt|Dr|Jr|Sr|Ave))\.){0,160}?\bnot\s+(?:a\s+|an\s+|on\s+|the\s+)?(?:current\s+)?broadway\b|\bis\s+an?\s+(?:known\s+)?off[- ]?broadway\s+(?:venue|theat(?:er|re)|house|production|space)|off[- ]?broadway\b(?:[^.]|(?<=\b(?:[A-Z]|St|Mt|Dr|Jr|Sr|Ave))\.){0,160}?\bcontext\s+(?:specifies|says|lists|describes)\s+(?:a|the)\s+broadway\b/i;
// Vetoes for the Off-Broadway branch: the verifier named a Broadway house
// (Pen Pals: "Daryl Roth Theatre, which is a Broadway theater"), a different
// production of the same play ("a different Off-Broadway production"), or a
// wrong date. A year mismatch is caught by reasoningAssertsDifferentProduction.
const OFF_BROADWAY_CATEGORY_VETO_RE = /\b(?:is|as)\s+a\s+broadway\s+(?:theat(?:er|re)|venue|house)\b|\bdifferent\b[^.]{0,30}\bproduction\b|\bdate is wrong\b|\bnot the expected production\b/i;
// An issue that is only the flag's label ("Wrong Production", "wrongProduction")
// or a label prefix ("Wrong production: <the actual objection>").
const WRONG_PRODUCTION_LABEL_RE = /^\s*wrong\s*production\s*(?::\s*|$)/i;

// The verifier placed the article at ANOTHER staging: a tour, London, a regional
// or out-of-town house. "Not a Broadway or West End show" names the expected
// category, not the article's staging, so that pairing is stripped first.
const OFF_BROADWAY_OTHER_STAGING_RE = /\b(?:national\s+)?tour(?:ing)?\b|\blondon\b|\bwest\s+end\b|\bregional\b|\bout[- ]of[- ]town\b|\bu\.k\.|\b(?:chicago|boston|los\s+angeles|washington,?\s+d\.?c|philadelphia|san\s+francisco|toronto|edinburgh|seattle|minneapolis|atlanta|houston|baltimore|pittsburgh|cleveland|la\s+jolla|new\s+haven|princeton|hartford|berkeley)\b/i;
const NEGATED_BROADWAY_CLAUSE_RE = /\bnot\s+(?:the\s+|a\s+|an\s+|on\s+)?(?:current\s+)?broadway\b(?:[^.;|]|(?<=\b(?:[A-Z]|St|Mt|Dr|Jr|Sr|Ave))\.)*/gi;
const CATEGORY_PAIR_RE = /\b(?:broadway|west\s+end|london)(?:\s+(?:or|and|nor|\/)\s+(?:broadway|west\s+end|london))+\b/gi;
/** BRO-6716: veto for every Off-Broadway category heal (CV carve-out, ensemble). */
function offBroadwayCategoryVeto(text, show) {
  const t = String(text || '');
  return OFF_BROADWAY_CATEGORY_VETO_RE.test(t) || placesArticleAtOtherStaging(t);
}
/**
 * BRO-6716: the verdict places the article at a tour, London, or a regional /
 * out-of-town staging. A house-name comparison was tried and dropped: shows.json
 * venues are often a sub-stage ("Susan & Ronald Frankel Theater" inside MCC
 * Theater Space), so it vetoed correct reviews. A different NYC production is
 * caught by reasoningAssertsDifferentProduction / the "different production" veto.
 */
function placesArticleAtOtherStaging(text) {
  // "not the Broadway production at the St. James Theatre" names what the
  // article is NOT; drop those clauses before looking for another staging.
  const placed = String(text || '').replace(NEGATED_BROADWAY_CLAUSE_RE, ' ').replace(CATEGORY_PAIR_RE, ' ');
  return OFF_BROADWAY_OTHER_STAGING_RE.test(placed);
}

function isOffBroadwayCategoryShow(show) {
  return !!(show && show.category === 'off-broadway');
}

function reasoningAssertsDifferentProduction(text, show) {
  const t = String(text || '');
  if (DIFFERENT_PRODUCTION_ASSERTION_RE.test(t)) return true;
  // Any 20xx year that differs from this show's own year → different-year staging.
  const showYear = String((show && (show.openingDate || show.previewsStartDate)) || '').slice(0, 4);
  if (/^\d{4}$/.test(showYear)) {
    const years = t.match(/\b20\d{2}\b/g) || [];
    if (years.some(y => y !== showYear)) return true;
  }
  return false;
}

/**
 * Apply the festival-venue carve-out to a parsed contentVerification result.
 * Pure — returns a NEW object plus flags; never mutates input.
 *
 *   - wrongProduction is cleared when the LLM's primary reasoning is a venue
 *     objection AND there is no strong "different show" signal.
 *   - isValid=false is restored to true ONLY when the venue objection is the
 *     SOLE issue (no truncation / byline / garbage issue remaining) — so a
 *     genuinely truncated Delacorte review stays isValid=false.
 *
 * @param {{ wrongProduction?: boolean, isValid?: boolean, issues?: string[], reasoning?: string }} cv
 * @param {{ venue?: string }} show
 * @returns {{ wrongProduction: boolean, isValid: boolean, issues: string[], reasoning: string,
 *   venueCarveoutApplied: boolean, clearedWrongProduction: boolean, restoredValidity: boolean }}
 */
function applyVenueClassificationCarveout(cv, show) {
  const issues = Array.isArray(cv && cv.issues) ? cv.issues.slice() : [];
  const reasoning = (cv && cv.reasoning) || '';
  const out = {
    wrongProduction: !!(cv && cv.wrongProduction),
    isValid: cv && cv.isValid !== undefined ? cv.isValid : true,
    issues,
    reasoning,
    venueCarveoutApplied: false,
    clearedWrongProduction: false,
    restoredValidity: false,
  };
  const festival = showHasFestivalVenue(show);
  if (!festival && !isOffBroadwayCategoryShow(show)) return out;

  if (!festival) {
    // BRO-6716 Off-Broadway category branch. Only wrongProduction is cleared;
    // isValid is left alone (these rows usually also carry a truncation issue).
    const stripped = issues.map(i => String(i).replace(WRONG_PRODUCTION_LABEL_RE, '')).filter(i => i.trim());
    const text = [reasoning, ...stripped].join(' | ');
    if (out.wrongProduction
        && OFF_BROADWAY_CATEGORY_OBJECTION_RE.test(text)
        && !offBroadwayCategoryVeto(text, show)
        && !reasoningAssertsDifferentProduction(text, show)
        && !hasStrongDifferentShowSignal(cv.issues, reasoning)) {
      out.wrongProduction = false;
      out.clearedWrongProduction = true;
      out.venueCarveoutApplied = true;
    }
    return out;
  }

  const venueIssues = issues.filter(isVenueClassificationObjection);
  const otherIssues = issues.filter(i => !isVenueClassificationObjection(i));
  const reasoningIsVenue = isVenueClassificationObjection(reasoning);

  // wrongProduction driven by the venue objection → clear, UNLESS a
  // different-production assertion (comparative cast/director/staging, an
  // explicit wrong-show/wrong-production phrase, the SHOW being absent, or a
  // year ≠ this show's) appears anywhere in the reasoning OR issues. This
  // catches "the 2023 Delacorte staging, not the 2026 one" and "Reviews a
  // different show" without colliding with the excerpt-mismatch phrasing the
  // legit R&J/NYSR venue objection carries. (ship-check P0, 2026-06-16.)
  const venueClearText = [reasoning, ...issues].join(' | ');
  if (out.wrongProduction
      && reasoningIsVenue
      && !reasoningAssertsDifferentProduction(venueClearText, show)
      && !placesArticleAtOtherStaging(venueClearText)) {
    out.wrongProduction = false;
    out.clearedWrongProduction = true;
    out.venueCarveoutApplied = true;
  }

  // isValid=false driven ONLY by the venue objection → restore validity.
  if (out.isValid === false && venueIssues.length > 0 && otherIssues.length === 0) {
    out.isValid = true;
    out.restoredValidity = true;
    out.venueCarveoutApplied = true;
  }

  return out;
}

/**
 * BRO-6716: one decision for "is this CV wrongProduction verdict a venue/category
 * quibble the carve-out neutralises?", shared by every rebuild site that would
 * otherwise promote it (pre-pass, main loop, upcoming loop) and by the heal of
 * flags an older pass already persisted. Requires the review to sit in this
 * show's own run window, and never fires on the low-confidence strong-signal path.
 */
function cvWrongProductionIsVenueCarveout(cv, show, publishDate, cvLowButStrong = false) {
  if (!cv || cv.wrongProduction !== true || cvLowButStrong) return false;
  return applyVenueClassificationCarveout(cv, show).clearedWrongProduction
    && isReviewWithinOwnProductionWindow(show, publishDate);
}

/**
 * BRO-6716: a persisted wrongProduction=true that came from a CV verdict the
 * carve-out now neutralises (old verifier prompts assumed Broadway and flagged
 * correct Off-Broadway reviews). Provenance: reason empty (the old writer left
 * none) or CV-promoted; never a manual/override/adjudicated/wrongShow/other-
 * rejection row, and never one carrying a date/URL note.
 */
function isVenueCarveoutPersistedWrongProduction(data, show) {
  if (!data || data.wrongProduction !== true) return false;
  if (require('./wrong-production-autoclear').isWrongProductionHeld(data)) return false; // BRO-7155: a held wrongProduction is a person's verdict
  const reason = String(data.wrongProductionReason || '');
  if (reason && !/^CV-promoted:/.test(reason)) return false;
  if (data.wrongProductionNote) return false;
  if (data.wrongProductionManualClear === true || data.wrongProductionOverride === true) return false;
  if (typeof data.humanReviewedWrongProduction === 'boolean') return false;
  if (data.wrongShow === true) return false;
  if (data.rejectionReason && data.rejectionReason !== 'wrong_production') return false;
  const cv = data.contentVerification;
  const lowStrong = !!(cv && cv.confidence === 'low' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning));
  return cvWrongProductionIsVenueCarveout(cv, show, data.publishDate, lowStrong);
}

/**
 * BRO-6716: a persisted CV-promoted wrongProduction that today's promotion rule
 * would refuse. BRO-5805 made a CV verdict advisory when the body names most of
 * this show's listed cast (ownShowTextEvidence.strong), but only at the pre-pass
 * and only for files not yet flagged, so flags set before that rule stayed (Tru
 * NYSR: "Jesse Tyler Ferguson" at House of the Redeemer, 2 of 2 cast named,
 * flagged as "a different production"). Same provenance gates as the venue heal
 * above; never the cvLowButStrong path; and the review must be dated near this
 * production's opening (a pre-transfer run with the same cast, e.g. Oliver! at
 * Chichester, sits inside the preview-anchored window but months before opening).
 */
const OWN_CAST_OPENING_LEAD_DAYS = 45;
// Reviews dated well after opening are replacement-cast or long-run revisits
// (race-2009 Izzard recast, 207 days); the opening cast still appears in them.
const OWN_CAST_OPENING_LAG_DAYS = 90;
// A two-show column leads with the other show (the-emporium: Animal Wisdom first,
// own title at char 3,123). When the own title first appears this deep, the
// body is not a review of this show alone, so cast hits prove nothing.
const OWN_CAST_TITLE_LEAD_CHARS = 2000;
function ownTitleFirstIndex(text, title) {
  const norm = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ');
  const t = norm(title).trim().replace(/^the /, '');
  if (!t) return -1;
  return norm(text).indexOf(t);
}
function isOwnCastEvidencePersistedWrongProduction(data, show) {
  if (!data || data.wrongProduction !== true || !show) return false;
  const reason = String(data.wrongProductionReason || '');
  if (reason && !/^CV-promoted:/.test(reason)) return false;
  if (!reason && !data.contentVerificationPromoted) return false;
  if (data.wrongProductionNote) return false;
  if (data.wrongProductionManualClear === true || data.wrongProductionOverride === true) return false;
  if (typeof data.humanReviewedWrongProduction === 'boolean') return false;
  if (data.wrongShow === true) return false;
  if (data.rejectionReason && data.rejectionReason !== 'wrong_production') return false;
  const cv = data.contentVerification;
  // wrongArticle (preview / not-a-review) is a different question than which production; leave it.
  if (!cv || cv.wrongProduction !== true || cv.wrongArticle === true) return false;
  if (cv.confidence === 'low' && hasStrongDifferentShowSignal(cv.issues, cv.reasoning)) return false;
  if (!isReviewWithinOwnProductionWindow(show, data.publishDate)) return false;
  const { toDateMs } = require('./date-utils');
  const openMs = toDateMs(show.openingDate);
  const pubMs = toDateMs(data.publishDate);
  if (isNaN(openMs) || isNaN(pubMs) || pubMs < openMs - OWN_CAST_OPENING_LEAD_DAYS * 86400000) return false;
  if (pubMs > openMs + OWN_CAST_OPENING_LAG_DAYS * 86400000) return false;
  if (ownTitleFirstIndex(data.fullText, show.title) > OWN_CAST_TITLE_LEAD_CHARS) return false;
  const { ownShowTextEvidence } = require('./own-show-text-evidence');
  return ownShowTextEvidence(data.fullText, show).strong;
}

/**
 * BRO-6716: the ensemble scoreability check ran with a prompt that assumed a
 * Broadway/West End production, so it rejected correct Off-Broadway reviews as
 * wrong_production ("an off-Broadway production at MCC Theater Space, not a
 * Broadway or West End show"). Same quibble as the CV carve-out above. Narrow on
 * purpose (a loose clear once let a Vulture FILM review of Hamlet back in, see
 * clear-failure-flags.js): off-broadway show, ensemble rejection, EVERY model's
 * reason is the category objection with no veto, and the review is in this
 * show's own run window. Never touches a human decision.
 */
function isEnsembleCategoryQuibbleRejection(data, show) {
  if (!data || !isOffBroadwayCategoryShow(show)) return false;
  // rejectedAt-only rows (rejectionReason null) carry the same ensemble reasoning (The Adding Machine).
  if (!(data.rejectionReason === 'wrong_production' || (data.rejectionReason == null && data.rejectedAt))) return false;
  if (data.rejectedBy !== 'ensemble-scoreability-check') return false;
  if (data.manualReviewedBy || typeof data.humanReviewedWrongProduction === 'boolean') return false;
  if (data.wrongShow === true || data.isNonReview === true) return false;
  const segs = String(data.rejectionReasoning || '').split(/;\s*(?=[a-z0-9-]+:\s)/i)
    .map(x => x.replace(/^[a-z0-9-]+:\s*/i, '').trim()).filter(Boolean);
  if (segs.length === 0) return false;
  const allQuibble = segs.every(t => OFF_BROADWAY_CATEGORY_OBJECTION_RE.test(t)
    && !offBroadwayCategoryVeto(t, show)
    && !reasoningAssertsDifferentProduction(t, show)
    && !hasStrongDifferentShowSignal([], t)
    && !/\b(?:film|movie|tv|television|screen)\b/i.test(t));
  return allQuibble && isReviewWithinOwnProductionWindow(show, data.publishDate);
}

/**
 * URL-path date fallback for wrongProduction detection.
 *
 * When a review lacks publishDate (common on SERP ingests with Unknown bylines),
 * extract the publish date from the URL path. Supports two patterns:
 *   - NYT / Variety / Playbill / Vulture / WaPo: /YYYY/MM/DD/ or /YYYY/MM/
 *   - Guardian: /YYYY/monthname/DD/  (e.g. /2025/jun/30/)
 *
 * Applies a 30-day-before-earliest lead window for Broadway and a wider 180-day
 * window for off-broadway (which legitimately carries same-season pre-transfer /
 * out-of-town coverage). Also checks the post-closing window so revival/tour
 * articles about closed productions are flagged. Reviews dated within a declared
 * show.priorRuns window are exempt in ALL markets (legit earlier-staging coverage).
 *
 * Off-broadway was BLANKET-exempt here until 2026-06-05 — meaning no URL-date
 * guard ran for OB shows at all, which let a 2025 "Our New Girl" Guardian article
 * cross-attribute to the 2026 "Girl, Interrupted" OB show via the "girl" title
 * token. The narrower fix (wide OB window + priorRuns exemption) catches that
 * 13-month gap without flagging real same-season pre-transfer reviews.
 *
 * Returns a reason string (to be used as wrongProductionNote) or null if:
 *   - url / show missing
 *   - url path has no /YYYY/MM[/DD]/ or /YYYY/monthname[/DD]/ segment
 *   - show has no earliest date to compare against
 *   - extracted URL date is within a declared prior-run window
 *   - extracted URL date is within both the lead window and the trailing window
 *
 * @param {string|null} url
 * @param {{ previewsStartDate?: string, openingDate?: string, closingDate?: string, category?: string }} show
 * @returns {string|null}
 */
const URL_MONTH_NAMES = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', sept: '09', oct: '10', nov: '11', dec: '12',
};

/**
 * Extract a 4-digit year from a URL path segment matching the standard
 * `/YYYY/MM/` or `/YYYY/monthname/` review-URL conventions used by NYT,
 * Variety, Playbill, Vulture, WaPo, and the Guardian. Returns the year as a
 * number, or null when no such segment is present.
 *
 * Pure helper — shares the same regex as getWrongProductionReasonFromUrl
 * below so behavior stays in lock-step. Intended for reuse by sibling-show
 * disambiguation classifiers that only need the year, not the full window
 * comparison.
 *
 * @param {string|null|undefined} url
 * @returns {number|null}
 */
function urlYearFromPath(url) {
  if (!url || typeof url !== 'string') return null;
  // Numeric month: /YYYY/MM/ or /YYYY/MM/DD/
  // Word month: /YYYY/monthname/ or /YYYY/monthname/DD/ (Guardian pattern)
  const m = url.match(/\/(20\d{2})\/([a-z]{3,4}|\d{2})(?:\/(\d{1,2}))?\//i);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  return Number.isFinite(year) ? year : null;
}

/**
 * Shared window decision, given an already-parsed review date (from wherever
 * the caller extracted it). Split out of getWrongProductionReasonFromUrl so
 * getWrongProductionReasonForBww's BWW-trailing-date fallback (below)
 * can reuse the exact same priorRuns/tourLegs exemption + post-close +
 * lead-window logic instead of re-deriving it — a second copy of this window
 * math would be the same drift risk flagged in urlYearFromPath's own comment.
 */
function reasonFromParsedUrlDate(urlDate, urlDateStr, show) {
  // Prior-run exemption (ALL markets): a review dated within a declared prior
  // run is legitimate coverage of an earlier staging, not a wrong-production
  // cross-attribution. Off-broadway shows in particular carry same-season
  // out-of-town / earlier-venue coverage — without this exemption the wider OB
  // window below would false-flag it (e.g. Sexual Misconduct of the Middle
  // Classes 2026, whose Audible Minetta Lane 2025 reviews predate previews by
  // ~290 days). Lazy require to avoid a load-order cycle.
  const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  if (isWithinPriorRun(urlDate, show.priorRuns)) return null;
  // Tour-leg exemption (current-production continuity): a review dated within
  // a declared venue stop of the current tour is legitimate coverage of THIS
  // production, not a different one.
  if (isWithinTourLeg(urlDate, show.tourLegs)) return null;

  // BRO-3513: earliest of previewDate / previewsStartDate / openingDate, the
  // canonical anchor (date-guard.js). Lazy require like the other date-guard use.
  const earliest = require('./date-guard').earliestShowDate(show);
  if (!earliest) return null;
  const earliestDate = new Date(earliest);
  if (isNaN(earliestDate.getTime())) return null;

  const daysBefore = Math.round((earliestDate - urlDate) / 86400000);

  // Post-closing check first: an article dated after close is a later production/tour,
  // independent of whether it's also before the previews of this production's ID.
  if (show.closingDate) {
    const closing = new Date(show.closingDate);
    if (!isNaN(closing.getTime())) {
      const daysAfter = Math.round((urlDate - closing) / 86400000);
      if (daysAfter > 30) {
        return `Auto-flagged: URL date ${urlDateStr} is ${daysAfter} days after show closed (${show.closingDate}). Likely later production/revival/tour.`;
      }
    }
  }

  // Lead window: off-broadway legitimately carries same-season pre-transfer
  // coverage, so use a wider window (180d) than Broadway (30d). Anything beyond
  // that — and not within a declared prior run (exempted above) — is a
  // cross-attribution, not pre-transfer coverage. This is the guard that catches
  // a 2025 "Our New Girl" Guardian article landing on the 2026 "Girl, Interrupted"
  // OB show via the shared "girl" title token (girl-interrupted incident,
  // 2026-06-05). Pre-2026-06-05, off-broadway was blanket-exempt here, so no
  // date guard ran for OB at all.
  const leadWindowDays = show.category === 'off-broadway' ? 180 : 30;
  if (daysBefore > leadWindowDays) {
    return `Auto-flagged: URL date ${urlDateStr} is ${daysBefore} days before show earliest date ${earliest}. Likely prior/different production.`;
  }

  return null;
}

function getWrongProductionReasonFromUrl(url, show) {
  if (!url || typeof url !== 'string') return null;
  if (!show) return null;

  // Numeric month: /YYYY/MM/ or /YYYY/MM/DD/
  // Word month: /YYYY/monthname/ or /YYYY/monthname/DD/ (Guardian pattern)
  const m = url.match(/\/(20\d{2})\/([a-z]{3,4}|\d{2})(?:\/(\d{1,2}))?\//i);
  if (!m) return null;

  const year = m[1];
  const rawMonth = m[2].toLowerCase();
  const month = /^\d{2}$/.test(rawMonth) ? rawMonth : URL_MONTH_NAMES[rawMonth];
  if (!month) return null;

  const dayPart = m[3] ? String(m[3]).padStart(2, '0') : '15';
  const urlDate = new Date(`${year}-${month}-${dayPart}`);
  if (isNaN(urlDate.getTime())) return null;

  return reasonFromParsedUrlDate(urlDate, urlDate.toISOString().slice(0, 10), show);
}

/**
 * BroadwayWorld's own article URLs encode the publish date as a trailing
 * `-YYYYMMDD` slug suffix with no path-segment slashes around the date, e.g.
 * `.../article/BWW-Review-Some-Show-20190915` — a shape
 * getWrongProductionReasonFromUrl's slash-delimited regex never matches.
 * Reuses the same YYYYMMDD pattern already proven against real BWW URLs by
 * scripts/lib/page-validator.js's extractYearFromUrl. Deliberately NOT folded
 * into getWrongProductionReasonFromUrl itself (used by many other unrelated
 * callers, e.g. getWrongProductionReasonForUnknownCritic on arbitrary SERP
 * URLs) — a bare trailing 8-digit number is common on non-BWW URLs for
 * reasons that aren't a date (WordPress post IDs, etc.), so this fallback
 * only fires for getWrongProductionReasonForBww, scoped to
 * broadwayworld.com URLs specifically.
 */
function bwwTrailingDateFromUrl(url) {
  const m = url.match(/-(\d{4})(\d{2})(\d{2})\d{0,2}(?:[/?#]|$)/);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const d = new Date(`${m[1]}-${m[2]}-${m[3]}`);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Wrapper around getWrongProductionReasonFromUrl that only fires when the review
 * has NO named critic (Unknown / Staff / empty). Used at ingest time in
 * gather-reviews.js to catch Unknown-byline SERP pollution without false-positive
 * risk on named-critic pre-transfer coverage (e.g. Jesse Green reviewing a
 * Public Theater OB run before Broadway transfer).
 *
 * The base URL-date rule alone can't distinguish "different production" from
 * "same production, pre-transfer venue" — named critics deserve the benefit of
 * the doubt there. Unknown-byline SERP hits do not (that's the exact class of
 * hit that caused the Fallen Angels 2026 opening-night cleanup).
 *
 * The raw helper (getWrongProductionReasonFromUrl) is still available for
 * opt-in post-hoc audits where a human reviews each flag.
 *
 * @param {{ url?: string|null, criticName?: string|null }} review
 * @param {{ previewsStartDate?: string, openingDate?: string, closingDate?: string, category?: string }} show
 * @returns {string|null}
 */
/**
 * True when a critic name is empty/Unknown/Staff — the "no benefit of the
 * doubt" bucket getWrongProductionReasonForUnknownCritic below gates on.
 * Extracted so a post-hoc audit calling the raw getWrongProductionReasonFromUrl
 * directly (no critic-name gating applied) can flag which of its own results
 * carry a NAMED critic — the higher false-positive-risk class this same
 * criticIsUnknown check exists to protect against here.
 *
 * @param {string|null|undefined} criticName
 * @returns {boolean}
 */
function isCriticUnknown(criticName) {
  const norm = String(criticName || '').trim().toLowerCase();
  return !norm || norm === 'unknown' || norm === 'staff';
}

function getWrongProductionReasonForUnknownCritic(review, show) {
  if (!review) return null;
  if (!isCriticUnknown(review.criticName)) return null;
  return getWrongProductionReasonFromUrl(review.url, show);
}

/**
 * Wrapper around getWrongProductionReasonFromUrl that fires for BWW-sourced
 * entries regardless of critic name (BRO-916, extended to a second source by
 * BRO-3502).
 *
 * getWrongProductionReasonForUnknownCritic above deliberately only fires on
 * Unknown/Staff bylines because its false-positive risk is organic pre-transfer
 * journalism by a named critic (benefit of the doubt applies). BWW-sourced
 * ingestion is a different risk shape: both extractBWWRoundupReviews
 * (gather-reviews.js, source 'bww-roundup') and scrape-bww-reviews.js's own
 * roundup + dedicated /reviews/ page extraction (also 'bww-roundup', and
 * 'bww-reviews' respectively) pull reviews from a BWW-assembled PAGE by
 * anchor position/JSON-LD/DOM block, so contamination happens in how BWW
 * assembled the page, not in how the critic bylined their own writing — a
 * real, named critic's real West End review can still land on the wrong
 * show's Broadway page. Incident: Alexander Cohen's London "The Fear of 13"
 * review (byline "BroadwayWorld", i.e. BWW's own UK edition — not a distinct
 * outlet the geography filter in validateBWWRoundupGeography would catch)
 * was pulled into the Broadway show's roundup page and shipped with no
 * wrongProduction flag until manual cleanup. BRO-3502: scripts/scrape-bww-
 * reviews.js's dedicated /reviews/{slug} page extraction (source
 * 'bww-reviews') has the identical page-assembly risk shape and reaches the
 * same write chokepoint (review-file-writer.js's createOrMergeReviewFile)
 * that never got the BRO-916 fix — see the corpus-scan note at that call
 * site.
 *
 * Tries the general slash-dated URL check first (external outlet URLs, e.g.
 * a linked NYT/Guardian/Variety article), then falls back to BWW's own
 * trailing-YYYYMMDD URL convention (bwwTrailingDateFromUrl) when the review's
 * URL is itself a broadwayworld.com link — the exact shape of a BWW-own-byline
 * entry like the Alexander Cohen incident.
 *
 * @param {{ url?: string|null, source?: string|null }} review
 * @param {{ previewsStartDate?: string, openingDate?: string, closingDate?: string, category?: string, priorRuns?: any, tourLegs?: any }} show
 * @returns {string|null}
 */
function getWrongProductionReasonForBww(review, show) {
  if (!review || !show) return null;
  if (review.source !== 'bww-roundup' && review.source !== 'bww-reviews') return null;
  const url = review.url;
  const primary = getWrongProductionReasonFromUrl(url, show);
  if (primary) return primary;
  if (!url || !/broadwayworld\.com/i.test(url)) return null;
  const urlDate = bwwTrailingDateFromUrl(url);
  if (!urlDate) return null;
  return reasonFromParsedUrlDate(urlDate, urlDate.toISOString().slice(0, 10), show);
}

/**
 * The URL-date decision the post-hoc wrongProduction audits use
 * (flag-wrong-production-by-url-date.js, flag-wrong-production-pending.js).
 * BWW-sourced files get the same BWW-aware check ingest gives them
 * (trailing -YYYYMMDD fallback); everything else gets the raw helper.
 * One routing so the two audit scripts can't drift (BRO-3509, BRO-3513).
 * No critic-name gating here: the audits annotate named critics for a human.
 */
function getWrongProductionReasonForAudit(review, show) {
  if (!review || !show) return null;
  return getWrongProductionReasonForBww(review, show) || getWrongProductionReasonFromUrl(review.url, show);
}

/**
 * Check if a URL looks like a review for the given show title.
 * Filters out tag pages, author pages, ticket links, etc.
 * Used in site-search-discovery.js to filter URLs returned by section-page scrapers.
 *
 * Title matching: strips non-alphanumeric chars, removes articles + short words (≤2 chars),
 * requires ≥50% of remaining title words to appear in the URL. Fails open (returns true)
 * when no significant title words remain — better to include than miss.
 *
 * @param {string} url - The URL to check
 * @param {string} showTitle - The show title to match against
 * @returns {boolean}
 */
function urlTitleWordsPass(lowerUrl, showTitle) {
  // BRO-4715: a slash-joined title ("Kramer/Fauci") is slugged by outlets as
  // "kramer-fauci" but the char filter below collapses it to "kramerfauci",
  // which never matches. Accept either the split or the joined form. The split
  // form only counts when it still has >=2 meaningful words (so "AC/DC" can't
  // fail-open to "accept any URL").
  if (typeof showTitle === 'string' && showTitle.includes('/')) {
    const meaningful = (t) => t.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9\s-]/g, '').split(/\s+/).filter(w => w.length > 2 && !['the', 'and', 'for'].includes(w));
    const split = showTitle.replace(/\//g, ' ');
    const joined = showTitle.replace(/\//g, '');
    if (meaningful(split).length >= 2 && urlTitleWordsPass(lowerUrl, split)) return true;
    return urlTitleWordsPass(lowerUrl, joined);
  }
  // NFD-normalize + strip diacritics BEFORE the [^a-z0-9\s] filter.
  // Otherwise "Último" tokenizes to ["ltimo"] (the char filter removed the
  // accented Ú leaving a meaningless fragment) and downstream slug matching
  // fails silently. Same bug class as operaTitleWords in site-search-discovery.js
  // (fixed 2026-05-17); applies to every non-opera SERP/site-search caller.
  //
  // Hyphens are KEPT inside a word (not stripped, not turned into a space) —
  // deliberately, so word count/match-ratio math below is unaffected. This
  // function doubles as an article-title prose matcher (urlOrTitleLooksLikeReview
  // calls urlLooksLikeReview(articleTitle, showTitle), treating prose as if it
  // were a "URL"), where splitting "Night-Time" into two separate words would
  // inflate titleWords.length and silently raise the match-ratio threshold —
  // confirmed: doing that broke the existing "Curious Incident ... Night-Time"
  // long-title test. Keeping the hyphen IN the word instead needs no such
  // split: wordMatch() below already treats '-' as a boundary character, so
  // "pre-existing" matches literally inside a hyphen-delimited URL slug like
  // ".../pre-existing-condition-review..." as one bounded token. Before this
  // fix, the hyphen was stripped entirely ("pre-existing" -> "preexisting"),
  // which could never match either a split URL segment or the raw slug text —
  // confirmed live 2026-09-15: the New York Theatre Guide review of
  // "Pre-Existing Condition" was rejected here ("URL slug doesn't match") even
  // though the SERP result was the correct, real review URL.
  const titleWords = showTitle
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .split(/\s+/)
    .filter(w => w.length > 2 && !['the', 'and', 'for'].includes(w));

  // Zero meaningful words: fail-open (original behavior — better to include than miss).
  if (titleWords.length === 0) return true;

  // BRO-2760: "The Story"-style titles: a lone generic word is not identity.
  if (!passesGenericTitleIdentity(lowerUrl, showTitle)) return false;

  // BRO-7077 (BRO-5866 cousin): every per-word check below counts a repeated
  // word once, so "Fire Fire" passed on a single "fire" (Wirecutter
  // best-smokeless-fire-pits). A one-repeated-word title needs the word twice,
  // or once beside a stage/arts cue (see repeatedTitleWordsPresent).
  if (!repeatedTitleWordsPresent(lowerUrl, titleWords)) return false;

  const isTBWorldPath = /talkinbroadway\.com\/(?:page\/)?world\//i.test(lowerUrl);
  if (isTBWorldPath) {
    const matchCountTB = titleWords.filter(w => lowerUrl.includes(w)).length;
    const minMatchTB = titleWords.length <= 3 ? titleWords.length : Math.ceil(titleWords.length * 0.5);
    return matchCountTB >= minMatchTB;
  }

  // Boundary chars: whitespace/slug punctuation plus prose punctuation
  // (comma/colon/etc.) — this function doubles as a prose title matcher
  // (see the block comment above), and a headline like "'Dad, Don't Read
  // This' Review:" puts a comma directly after "Dad" with no space before
  // the quote. Without comma/colon in the boundary set, that word-boundary
  // regex never matches "dad" and a correct SERP candidate gets silently
  // dropped. [BRO-1351]
  const wordMatch = (haystack, word) => {
    const escaped = word.replace(/[.*+?${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[\\s\\-/.,:;!?\'"_])' + escaped + '(?:$|[\\s\\-/.,:;!?\'"_\\d])', 'i').test(haystack);
  };
  const matchCount = titleWords.filter(w => wordMatch(lowerUrl, w)).length;
  const minMatch = titleWords.length <= 3 ? titleWords.length : Math.ceil(titleWords.length * 0.5);
  return matchCount >= minMatch;
}

/**
 * Titles whose significant words are ONE repeated word ("Fire Fire", "Love,
 * Love, Love", "Bella Bella") have no distinctive token, the same class
 * rss-discovery.js titleMatchesShow handles (BRO-4185). The word twice is
 * identity; once is identity only beside a stage/arts cue in the URL, because
 * outlets often slug these with one word ("/theater/.../promises_are_fulfilled",
 * "lemons-harold-pinter-theatre-review"). Any other title passes (long titles
 * repeat filler words: "Are You Now or Have You Ever Been"). Pure; exported.
 */
const REPEATED_TITLE_STAGE_CUE_RE = /theat(?:er|re)|broadway|west-?end|stage|musical|playhouse|entertainment|arts?[-_/]|culture/i;
function repeatedTitleWordsPresent(haystack, titleWords) {
  const words = titleWords || [];
  if (words.length < 2 || new Set(words).size !== 1) return true;
  const escaped = words[0].replace(/[.*+?${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|[^a-z0-9])' + escaped + '(?=$|[^a-z])', 'gi');
  const hits = (String(haystack || '').match(re) || []).length;
  return hits >= 2 || (hits === 1 && REPEATED_TITLE_STAGE_CUE_RE.test(String(haystack || '')));
}

function urlLooksLikeReview(url, showTitle) {
  const lower = url.toLowerCase();
  // BRO-6606: film-fan, book shop and announcement URLs are never a review of a stage production.
  if (require('./serp-non-review-url').isNonReviewUrl(url)) return false;
  // Reject non-article URLs
  if (lower.includes('/tag/') || lower.includes('/author/') || lower.includes('/category/')) return false;
  if (lower.includes('/search') || lower.includes('/obituar')) return false;
  // Reject /page/ pagination URLs but exempt Talkin' Broadway whose review URLs use /page/world/
  if (lower.includes('/page/') && !lower.includes('talkinbroadway.com/page/')) return false;
  if (lower.includes('ticket') && !lower.includes('review')) return false;

  if (urlTitleWordsPass(lower, showTitle)) return !urlNamesOtherArticle(url, showTitle);

  // Short-title fallback for comma-subtitled shows ("Beaches, A New Musical" → "Beaches").
  // Outlet URL slugs typically carry only the short title ("/beaches-review-broadway.html").
  // Beaches 2026-04-22: rejected all outlet URLs (NYT/Guardian/People/EW/TimeOut/TheWrap/NYDN/NYT/…)
  // via outlet-domain-supplement urlTitleCheck before this fallback.
  //
  // Guard (BRO-3711): the comma tail must be an article-led subtitle. "America, Who
  // Hurt You?" is not "America" + subtitle; "Captain America: Brave New World" matched it.
  //
  // Guard: short title must contain ≥1 meaningful word (length > 2, non-stopword).
  // Without this, "Oh, Mary!" → short "Oh" → zero meaningful words → urlTitleWordsPass
  // fail-opens (titleWords.length === 0 branch) and accepts ANY URL as valid. Affected
  // oh-mary-2024 + oh-mary-west-end-2025 (both open when ship-check caught the bug).
  const { shortTitleCandidate, hasSubtitleTail } = require('./title-normalization');
  const shortTitle = hasSubtitleTail(showTitle) ? shortTitleCandidate(showTitle) : null;
  if (shortTitle) {
    const shortMeaningfulWords = shortTitle
      .toLowerCase()
      .normalize('NFD')
      .replace(/\p{Diacritic}/gu, '')
      .replace(/[^a-z0-9\s-]/g, '')
      .split(/\s+/)
      .filter(w => w.length > 2 && !['the', 'and', 'for'].includes(w));
    if (shortMeaningfulWords.length > 0 && urlTitleWordsPass(lower, shortTitle)) return !urlNamesOtherArticle(url, showTitle);
  }

  return false;
}

// BRO-7785: urlNamesOtherArticle lives in show-names.js beside slugOtherStagingCue (one URL identity check).
const { urlNamesOtherArticle } = require('./show-names');

/**
 * Outlets whose article URLs carry NO human-readable slug — the path is an opaque
 * UUID/id, so urlLooksLikeReview() can never match show-title words and will reject
 * every legitimate review. The Financial Times is the canonical case: review URLs
 * are https://www.ft.com/content/{uuid} with no title in the path. Other paywalled
 * nationals (Times/Telegraph/Guardian/Independent) use slugged URLs and must NOT be
 * listed here — they pass the slug guard normally.
 *
 * Matched precisely by domain + path prefix so only article URLs (/content/...) get
 * the exemption; FT section/tag pages (/life-arts, /companies) are NOT matched.
 *
 * Callers that exempt these from the URL-slug guard MUST substitute a compensating
 * control — at minimum a SERP-result TITLE match (the show title appearing in the
 * Google result title). The domain-restricted + date-bounded SERP query (site:ft.com
 * "title" review {year}), a content-type title filter (reject interviews/obituaries),
 * and validateSerpCandidate's snippet check provide defense in depth.
 */
const SLUGLESS_REVIEW_URL_PATTERNS = [
  { domain: 'ft.com', pathPrefix: '/content/' },
];

/**
 * @param {string} url
 * @returns {boolean} true if the URL is a slugless article URL (e.g. FT /content/{uuid})
 *   that urlLooksLikeReview() cannot validate by slug.
 */
function isSluglessReviewUrl(url) {
  if (!url || typeof url !== 'string') return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.replace(/^www\./, '').toLowerCase();
  const path = parsed.pathname.toLowerCase();
  return SLUGLESS_REVIEW_URL_PATTERNS.some(
    p => (host === p.domain || host.endsWith('.' + p.domain)) && path.startsWith(p.pathPrefix)
  );
}

/**
 * Date-mismatch guard: detects reviews likely from a prior production.
 *
 * If a review was published more than `thresholdDays` before the show's
 * earliest known date (opening night or first preview), it's almost
 * certainly reviewing a different production.
 *
 * Handles ordinal suffixes in date strings (e.g., "May 10th, 2019").
 *
 * @param {string|null} reviewDateStr - Review publish date string
 * @param {string|null} showEarliestDateStr - Show's earliest date (YYYY-MM-DD)
 * @param {number} thresholdDays - Days before show date to flag (default 90)
 * @returns {boolean} true if review is likely from a wrong production
 */
function isLikelyWrongProduction(reviewDateStr, showEarliestDateStr, thresholdDays = 90) {
  if (!reviewDateStr || !showEarliestDateStr) return false;
  const { parseDate } = require('./date-utils');
  const reviewDate = parseDate(reviewDateStr);
  const showDate = new Date(showEarliestDateStr);
  if (!reviewDate || isNaN(showDate.getTime())) return false;
  return (showDate - reviewDate) > thresholdDays * 86400000;
}

/**
 * Detect regional BWW URLs and local paper tour reviews that should not be
 * attributed to the production.
 *
 * For Broadway shows: blocks US regional BWW and local paper tour reviews.
 * For WE/OB shows: blocks US regional BWW (cross-market contamination) but
 * allows BWW westend/london (legitimate WE coverage).
 *
 * @param {string} url - Review URL
 * @param {string} showId - Show ID
 * @returns {boolean} true if the URL indicates a tour/regional review
 */
function isLikelyTourReview(url, showId) {
  if (!url || !showId) return false;

  const lower = url.toLowerCase();
  const isWestEnd = /-west-end/.test(showId) || /-off-west-end/.test(showId);
  const isOffBroadway = /-off-broadway/.test(showId);
  // Regional-category shows (showId convention: `-regional-YYYY`, e.g.
  // 42-balloons-regional-2025). A regional production reviewed by ITS OWN
  // local/city outlet is definitionally legitimate coverage, not "tour of a
  // Broadway show" — neither branch below applies. Found via corpus scan
  // (task #1150, 2026-08-09): without this, 42-balloons-regional/black-swan-
  // regional/etc.'s own Chicago/Boston/Atlanta/San-Diego BWW reviews were
  // misclassified as regional-tour contamination. Deliberately does not check
  // WHICH city — a regional show's city can be anywhere, and a false-negative
  // here (missing a genuine multi-city tour contamination on a regional show)
  // is a much rarer, lower-stakes failure than the false positive this fixes.
  const isRegional = /-regional-/.test(showId);
  // National tours (category 'tour', id `{title}-tour-{year}`, BRO-4211/4262):
  // tour-stop coverage from US city BWW pages and local papers IS the tour's
  // own review corpus. A UK/West End page is still a different production.
  const isTour = /-tour-\d{4}$/.test(showId);

  // Regional BWW (city-specific subdirectories)
  const bwwMatch = lower.match(/broadwayworld\.com\/([a-z-]+)\/article\//);
  if (bwwMatch) {
    const city = bwwMatch[1];
    // These are NOT regional — they're main BWW sections or topic verticals
    // (bwwopera/bwwdance/bwwtv are BWW's subject verticals, not city
    // editions; a Met Opera review under /bwwopera/ isn't "tour of a
    // Broadway show" any more than one under /off-broadway/ is). Corpus scan
    // (task #1150) found 11 off-broadway opera/dance reviews under
    // bwwopera/bwwdance misclassified as regional-tour before this fix.
    const nonRegional = ['article', 'off-broadway', 'off-off-broadway', 'reviews', 'board', 'columns', 'people', 'video', 'shows', 'bwwopera', 'bwwdance', 'bwwtv'];
    if (nonRegional.includes(city)) { /* not regional, fall through */ }
    else if (isRegional) { /* regional show's own city page — legitimate, fall through */ }
    else if (isTour) {
      if (['westend', 'london', 'uk-regional'].includes(city)) return true;
    }
    else if (isWestEnd || isOffBroadway) {
      // For WE/OB shows: BWW westend and london are legitimate, US cities are not
      const ukCities = ['westend', 'london', 'uk-regional'];
      if (!ukCities.includes(city)) return true;
    } else {
      // For Broadway shows: all regional BWW is suspect
      return true;
    }
  }

  // Local paper tour indicators (Broadway shows only)
  if (!isWestEnd && !isOffBroadway && !isRegional && !isTour) {
    const tourPatterns = [
      /star-telegram\.com.*fort-worth/i,
      /houstonchronicle\.com/i,
      /seattletimes\.com.*theater.*review/i,
      /dallasvoice\.com/i,
      /wehotimes\.com/i,
      /bocamag\.com/i,
      /cleveland\.com.*entertainment/i,
      /dailycardinal\.com/i,
      /latinlifedenver\.com/i,
      /charlotteledger\.substack\.com/i,
      /orlandoweekly\.com.*broadway-in-orlando/i,
      /mdtheatreguide\.com.*(national-tour|kennedy-center|hippodrome)/i,
      /dailygazette\.com.*nippertown.*proctors/i,
      /berkshireedge\.com.*proctors/i,
      /lansingcitypulse\.com/i,
    ];
    return tourPatterns.some(pattern => pattern.test(url));
  }

  return false;
}

/**
 * Detect roundup/aggregator URLs that shouldn't be treated as individual reviews.
 * Returns { isRoundup: true, reason: string } or { isRoundup: false }.
 */
function isRoundupUrl(url) {
  if (!url) return { isRoundup: false };

  // TheatreInChicago / TheatreInDC / TheatreInLA (BRO-7291 class 3): /<slug>/reviews/<id>/ lists excerpts
  // from OTHER outlets, /<slug>/<id>/ is the production listing. Neither is a review; 11 were ingested as
  // "theatrein*--unknown" reviews, several filed under a different show of the same title.
  if (/theatrein(?:chicago|dc|la)\.com\/[^/?#]+\/(?:reviews\/)?\d+\/?(?:[?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'TheatreIn<City> listing/aggregator page' };
  }

  // New York Theater (newyorktheater.me) weekly digests (BRO-9364): "Stageworthy
  // News of the Week" and the older "Week in New York Theater" posts hold short
  // capsules of the critic's reviews of several shows, each linking to its own
  // full review. A digest swapped onto the A View from the Bridge and In the
  // Heights slots (Dec 2026) and wiped the real review text. Anchored to the
  // host and to the slug token, so a review slug naming a show is never hit.
  // Not matched on purpose: Observer/Guardian "the-week-in-theatre" columns,
  // which ARE first-party multi-show reviews.
  if (/newyorktheater\.me\/\d{4}\/\d{2}\/\d{2}\/(?:[^/?#]*-)?(?:stageworthy-news(?:-of-the-week)?(?:-\d+){0,2}|stageworthy-week-in-reviews(?:-\d+){0,2}|(?:\d{4}-)?week-in-new-york-theater)\/?(?:[?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'New York Theater weekly news digest' };
  }

  // The Stage review-round-ups section
  if (/thestage\.co\.uk\/review-round-ups\//i.test(url)) {
    return { isRoundup: true, reason: 'The Stage review-round-ups page' };
  }

  // WestEndTheatre.com reviews pages (aggregator roundups, not individual reviews).
  // WET publishes NO first-party criticism — every rating on the site is a relay
  // of some other outlet's star (audit 2026-08-02: all 37 articles in its
  // /category/news/reviews/ index are multi-outlet roundups; the bylines
  // — Ghenet Pinderhughes Randall, Paul Raven, Julianna Barnaby — are the
  // compilers, and each row inside carries the QUOTED critic's name + outlet).
  //
  // Two URL shapes, both roundups:
  //   /{id}/news/reviews/{slug}-reviews/  — the /reviews/ section path
  //   /{id}/news/{slug}-reviews/          — posted straight under /news/
  // Only the first was matched, so the-oresteia (4/5) and jesus-christ-superstar
  // roundups were ingested as first-party WET reviews carrying the roundup's
  // headline star. They are live-suppressed today only by an unrelated
  // wrongProduction flag; clearing that flag would ship the aggregate as a
  // critic review.
  if (/westendtheatre\.com\/.*\/reviews\//i.test(url)
      || /westendtheatre\.com\/(?:\d+\/)?news\/(?:[^/?#]+\/)*[^/?#]*-reviews?(?:-round-?up)?\/?(?:[?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'WestEndTheatre.com aggregator roundup page' };
  }

  // LBO review roundups (aggregate other critics, not original reviews)
  // Match both `review-roundup` (1 hyphen) and `Review-Round-Up` (2 hyphens, the actual
  // pattern LBO uses, e.g. /news/post/Review-Round-Up%3A-PARANORMAL-ACTIVITY-...).
  // Stuart King email 2026-04-27 surfaced 17 LBO roundups that were being scored
  // because the 2-hyphen variant slipped through.
  if (/londonboxoffice\.co\.uk\/.*review-round[-_ ]?up/i.test(url)) {
    return { isRoundup: true, reason: 'LBO review roundup page' };
  }

  // Playbill "what do the critics think of" articles — multi-outlet roundups
  if (/playbill\.com\/article\/reviews?-what-do-the-critics-think-of/i.test(url)) {
    return { isRoundup: true, reason: 'Playbill critics-think-of roundup' };
  }

  // Playbill "what are the reviews for ..." articles — the newer slug shape
  // for the same multi-outlet roundup format. A shifters-off-broadway-2026
  // playbill--unknown husk at this URL shape emailed a CRITICAL silent-gap
  // alert as a missing first-party review (2026-07-19).
  if (/playbill\.com\/article\/what-are-the-reviews-for-/i.test(url)) {
    return { isRoundup: true, reason: 'Playbill what-are-the-reviews roundup' };
  }

  // Playbill's THIRD roundup slug shape: "Read the Reviews of ..." /
  // "Updated: Read More Reviews of ...", on both /article/ and the older
  // /news/article/ path. Same multi-outlet quote compilation as the two
  // patterns above — found by sweeping every corpus URL on the roundup hosts
  // for roundup-shaped URLs isRoundupUrl did NOT match (audit 2026-08-02,
  // the WET /news/{slug}-reviews/ bug class). Two corpus files sit here
  // (an-american-in-paris-2015, glengarry-glen-ross-2025), both outletId
  // 'playbill' so they are page-as-review; neither is live today, so this is
  // preventive.
  if (/playbill\.com\/(?:news\/)?article\/(?:updated-)?read-(?:the-|more-)?reviews?-of-/i.test(url)) {
    return { isRoundup: true, reason: 'Playbill read-the-reviews-of roundup' };
  }

  // Every other Playbill roundup slug (BRO-4272). Playbill words its "The Verdict"
  // compilations a new way almost every time: reviews-are-out-for-, reviews-are-in-for-,
  // read-the-reviews-for-, read-reviews-for-, what-did-critics-think-of-,
  // did-reviewers-..., how-did-critics-review-..., the-verdict-..., ...-read-the-reviews,
  // ...-verdict. The three fixed patterns above missed ~300 corpus files, among them
  // School Girls 2026's "reviews-are-out-for-..." article, stored as a Playbill review
  // with no isRoundupArticle flag. Rule: one of reviews/reviewers/critics within the
  // slug's first six words. Playbill's own criticism ("on-the-record-...") and its
  // "playbill-theatre-week-in-review-..." column don't match (singular "review", and
  // week-in-review is excluded explicitly). Checked against every playbill.com URL in
  // reviews.json and review-texts: no live review matches.
  const playbillSlug = url.match(/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*playbill\.com\/(?:news\/)?article\/([a-z0-9-]+)/i);
  if (playbillSlug) {
    const slug = playbillSlug[1].toLowerCase();
    const lead = slug.replace(/^the-verdict-/, '').split('-').slice(0, 6);
    if (!slug.includes('week-in-review')
        && (lead.some((t) => t === 'reviews' || t === 'reviewers' || t === 'critics')
          || /-read-the-reviews$/.test(slug)
          || /-verdict$/.test(slug))) {
      return { isRoundup: true, reason: 'Playbill Verdict roundup article (multi-outlet quote compilation)' };
    }
  }

  // WhatsOnStage review round-ups — /news/{slug}-review-round-up_{id}/. One
  // 902-word roundup quoting 7 critics exploded into 7 per-critic files scored
  // 100 via unicode-stars on jesus-christ-superstar-west-end-2026 (2026-07-08).
  if (/whatsonstage\.com\/news\/[^/?#]*review-round-up/i.test(url)) {
    return { isRoundup: true, reason: 'WhatsOnStage review round-up page' };
  }

  // BroadwayWorld's /reviews/{show-slug} critics-aggregation page — a quote
  // mosaic of OTHER outlets' reviews plus a critics-average score widget, not
  // an individual review. Distinct from /article/... which is BWW's own
  // reviews. Ingested as a 13th T1 review on the-whoopi-monologues-off-
  // broadway-2026 (2026-07-14): took its score from the average widget and
  // its criticName from a quoted outlet's JSON-LD Person markup.
  if (/broadwayworld\.com\/reviews\/[^/?#]+\/?(?:[?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'BroadwayWorld /reviews/ critics-aggregation page' };
  }

  // BroadwayWorld "Review Roundup: ..." articles — /article/Review-Roundup-{slug}
  // (optionally under a regional prefix like /westend/). These are BWW-staff-
  // bylined quote compilations of OTHER outlets' reviews, not BWW's own review
  // (those are /article/Review-{SHOW}- or /article/BWW-Review-, which this
  // pattern must NOT match). One was scored 75 and shipped as a second
  // first-party BWW review on the-oresteia-west-end-2026 (2026-07-19); a
  // corpus scan found 71 files with this primary-URL shape, every one already
  // flagged excluded — zero legitimate reviews live at these URLs.
  // BWW also serves the same roundups translated, at /translate/{lang}/Review-
  // Roundup-... with no /article/ segment (BRO-6580: game-of-thrones-the-mad-
  // king-regional-2026 scored its roundup as a BWW review).
  if (/broadwayworld\.com\/(?:(?:[a-z0-9-]+\/)?article|translate\/[a-z-]+)\/review-roundup-/i.test(url)) {
    return { isRoundup: true, reason: 'BroadwayWorld Review-Roundup article (multi-outlet quote compilation)' };
  }

  // bestoftheatre.co.uk /blog/post/review-roundup-{slug} — a named-byline post
  // that summarises the other critics and prints THEIR average as its own
  // rating. the-story-west-end-2026's was ingested with originalRating "3.1/5"
  // (the mean of eight other outlets, stated in its own body) and scored 62
  // onto a show whose critic score was 59.85 over 18 reviews (2026-09-05).
  // A named byline is exactly the case the 2026-07-11 owner policy below
  // excludes: a critic reviewing the show counts, a site's AGGREGATED score
  // does not.
  if (/bestoftheatre\.co\.uk\/blog\/post\/review-round[-_ ]?up-/i.test(url)) {
    return { isRoundup: true, reason: 'BestOfTheatre review round-up post (aggregate of other critics)' };
  }

  // britishtheatre.com /posts/{slug}-review-round-up — same class, different
  // host, found live in the same sweep. jesus-christ-superstar-west-end-2026's
  // was bylined "Editorial Staff", opened "opened at the London Palladium to
  // sharply divided reviews. Here is the critics' verdict", and was scored 78
  // in reviews.json (2026-09-05). The site also serves every post under a
  // locale prefix (/es/posts/, /de/posts/, /pt-br/posts/) and spells the slug
  // "review-roundup" or "reviews-roundup" (BRO-5128: waiting-for-godot-west-end-2024
  // /es/posts/waiting-for-godot-review-roundup was scored 90).
  if (/britishtheatre\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?posts\/[^/?#]*reviews?-round[-_ ]?up/i.test(url)) {
    return { isRoundup: true, reason: 'BritishTheatre review round-up post (aggregate of other critics)' };
  }

  // BRO-8875: ladramacriticscircle.com publishes award-season roundups that quote
  // other outlets' critics (radio-galaxy: TheaterMania + LA Theatrix on one page),
  // and soundcloud.com is audio, not a text review. 14 such rows were scored.
  if (/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*ladramacriticscircle\.com(?:[/?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'LA Drama Critics Circle roundup page (quotes other outlets\' critics)' };
  }
  if (/^(?:https?:\/\/)?(?:[a-z0-9-]+\.)*soundcloud\.com(?:[/?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'SoundCloud audio page (podcast/stream, not a text review)' };
  }

  // BRO-6685: Gold Derby's /theater/{year}/{show}-reviews/ pages are roundups of
  // OTHER critics' reviews (a-few-good-men-aaron-sorkin-bradley-whitford-broadway-
  // revival-reviews was scored 60 as goldderby--ethan-alter on 2026-10-31 after
  // its url replaced a pre-opening news page). Gold Derby publishes no first-party
  // criticism, so a /theater/ slug carrying -review(s) (ending in it, or followed by more words) is the aggregate.
  if (/goldderby\.com\/theater\/[^?#]*-reviews(?:-|\/|[?#]|$)/i.test(url)) {
    return { isRoundup: true, reason: 'Gold Derby critics-reviews roundup page' };
  }

  // BRO-4875: three more hosts whose own critics-roundup articles were ingested
  // and scored as that outlet's review. Host-scoped like every pattern above.
  //   londontheatredirect.com /news/{slug}-review-roundup and
  //     /news/review-roundup-what-are-the-critics-saying-about-{show}: Into the
  //     Woods (Bridge) at 92, inherited onto the Noel Coward transfer page the
  //     week of its opening broadcast, and Hay Fever 2026 at 90. LTD's own
  //     reviews (/news/evita-review, /news/oh-mary-review) are untouched.
  //   independent.co.uk .../{show}-reviews-roundup-...: Cursed Child West End
  //     2021 at 93 under the compiler's byline.
  //   latimes.com Culture Monster ...-what-did-the-critics-think: A Little Night
  //     Music 2009 at 60. A staff byline summarising other critics is still an
  //     aggregate (2026-07-11 policy, see ROUNDUP_HOST_OUTLETS).
  // Optional locale segment: Hay Fever's roundup is also in the corpus at /fr/news/.../amp.
  if (/londontheatredirect\.com\/(?:[a-z]{2}\/)?news\/[^?#]*(?:review-round-?up|what-are-the-critics-saying)/i.test(url)) {
    return { isRoundup: true, reason: 'London Theatre Direct review roundup article' };
  }
  if (/(?:independent\.co\.uk|the-independent\.com)\/[^?#]*-reviews?-round-?up-/i.test(url)) {
    return { isRoundup: true, reason: 'Independent critics review roundup article' };
  }
  if (/latimes\.com\/[^?#]*what-did-(?:the-)?critics-think/i.test(url)) {
    return { isRoundup: true, reason: 'LA Times what-did-the-critics-think roundup' };
  }

  // BRO-6580: five more roundup slug shapes found live in reviews.json after
  // the owner spotted an aggregator-looking outlet page. Host-scoped like the
  // rest; each was checked against every corpus URL on its host.
  //   WhatsOnStage /news/ "did the critics enjoy X", "critics split over X",
  //     "X splits critics", "X reviews_<id>": quote compilations under a WOS
  //     staff byline (9 live: birdland, high-society, wise-children, ...). WOS
  //     reviews also live under /news/ but always carry the singular token
  //     "review" (we-will-rock-you "...review-its-already-defied-critics_..."),
  //     so a slug with "review" is never matched here.
  //   Evening Standard .../{show}-reviews-round-up-... (all-about-eve 2019,
  //     bitter-wheat 2019).
  //   Playbill "playbill-theatre-week-in-review-...": Robert Simonson's weekly
  //     summary of what the critics said (clybourne-park 2012 quotes 10
  //     outlets). The Verdict slug rule below excluded it as Playbill's own
  //     criticism; it is not.
  //   Daily Mail / Mail on Sunday tvshowbiz "X branded unengaging by critics",
  //     "Critics head over heels for X", "X panned by critics": showbiz-desk
  //     reaction pieces quoting the reviews (pillowman 2023, abba-voyage,
  //     an-enemy-of-the-people 2024). Its critics' own reviews live under
  //     /tvshowbiz/article-N/QUENTIN-LETTS-... and /news/, without "critics".
  const wosSlug = url.match(/whatsonstage\.com\/(?:[a-z-]+-theatre\/)?news\/([^/?#]+)/i);
  if (wosSlug) {
    const tokens = wosSlug[1].toLowerCase().replace(/(?:_\d+)?(?:\.html)?$/, '').split(/[-_]/);
    if (!tokens.includes('review')
        && (tokens.includes('critics') || tokens.includes('critic') || tokens[tokens.length - 1] === 'reviews')) {
      return { isRoundup: true, reason: 'WhatsOnStage critics-reaction roundup article' };
    }
  }
  if (/standard\.co\.uk\/[^?#]*-reviews?-round-?up/i.test(url)) {
    return { isRoundup: true, reason: 'Evening Standard reviews round-up article' };
  }
  if (/playbill\.com\/(?:news\/)?article\/playbill(?:coms)?-theatre-week-in-review-/i.test(url)) {
    return { isRoundup: true, reason: 'Playbill Theatre Week in Review column (summary of other critics)' };
  }
  // Any section (the Devil Wears Prada roundup sits under /lifestyle/) and the
  // /amp/ copy. A bylined Mail critic's own slug (QUENTIN-LETTS-..., PATRICK-
  // MARMION-...) is never a roundup, whatever its headline says about critics.
  if (/dailymail\.(?:co\.uk|com)\/[a-z]+\/article-\d+\/(?:amp\/)?[^/?#]*critics/i.test(url)
      && !/\/article-\d+\/(?:amp\/)?[^/?#]*(?:LETTS|MARMION)/i.test(url)) {
    return { isRoundup: true, reason: 'Daily Mail showbiz critics-reaction article' };
  }

  // NOTE: Do NOT add generic cross-domain roundup URL patterns (e.g. bare
  // /review-roundup/ on any host). Many legitimate individual critic reviews
  // are SOURCED from roundup pages — the URL points to the roundup where the
  // review was discovered, but the review itself has specific critic/outlet
  // attribution and should count as an original review.
  // Only flag site-specific patterns where the roundup PAGE is being treated as a review.

  return { isRoundup: false };
}

/**
 * Detect a stale isRoundupArticle flag on a file that actually contains an
 * individual critic's full review.
 *
 * Background (Notion 34e637c5-416f-817b): The isRoundupArticle flag has had
 * multiple over-eager setters over time:
 *   - Removed: `isRoundupUrl` once matched generic /review-roundup/ patterns,
 *     auto-flagging any review SOURCED from a roundup page (cleared 2026-04-01
 *     in d7bf1603b8 but the flag persisted on disk).
 *   - Still active: gather-reviews tags every file from KNOWN_ROUNDUP_OUTLETS
 *     (interested-bystander, the-clyde-fitch-report) even when the URL is an
 *     individual review post on the outlet's own domain.
 *   - Cross-show contamination poisoned excerpt fields, which (in older
 *     heuristics) read as roundup summaries.
 *
 * The flag blocks LLM scoring (is-scoreable / isIncludableForRebuild / rebuild),
 * silently dropping legitimate reviews. This predicate is whitelist-based: it
 * returns true only when the URL matches a per-outlet "individual review" URL
 * pattern that we know is one show per page. A blacklist (anything not on
 * isRoundupUrl) is too loose — Playbill, NYT, and others have multi-show
 * roundup URLs that don't match isRoundupUrl, and clearing those would let
 * roundup-as-review files leak into scoring.
 */
const INDIVIDUAL_REVIEW_URL_PATTERNS = [
  // The Clyde Fitch Report — `/YYYY/MM/{slug}/` per individual review
  /^https?:\/\/(?:www\.)?clydefitchreport\.com\/\d{4}\/\d{2}\/[^/]+\/?(?:[?#]|$)/i,
  // The Interested Bystander — Blogger `/YYYY/MM/{slug}.html` per individual review
  /^https?:\/\/(?:www\.)?interestedbystander\.com\/\d{4}\/\d{2}\/[^/]+\.html(?:[?#]|$)/i,
  // London Box Office — `/news/post/{slug}` is per-show; multi-show roundups use either
  // `review-roundup` (1 hyphen) or `Review-Round-Up` (2 hyphens) — exclude both.
  // (Caught by isRoundupUrl above; this lookahead is the secondary gate.)
  /^https?:\/\/(?:www\.)?londonboxoffice\.co\.uk\/news\/post\/(?!.*review-round[-_ ]?up)[^/]+\/?(?:[?#]|$)/i,
];

function isLikelyStaleRoundupFlag(data) {
  if (!data || data.isRoundupArticle !== true) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'isRoundupArticle')) return false; // BRO-7155
  const fullText = (data.fullText || '').trim();
  if (fullText.length < 800) return false;
  const url = data.url || '';

  // Signal A (original): the URL matches a known per-outlet individual-review
  // pattern and the file is stamped isFullReview. Requires both a whitelisted
  // host AND isFullReview===true, which complete-tier scraped reviews often
  // lack (isFullReview is set by a narrower code path than contentTier).
  if (url && data.isFullReview === true
      && !isRoundupUrl(url).isRoundup
      && !/\/article\/Review-Roundup-/i.test(url)
      && INDIVIDUAL_REVIEW_URL_PATTERNS.some(re => re.test(url))) {
    return true;
  }

  // Signal B (Notion 3ad637c5, #651): the manual flag's own note cites a
  // specific old URL (format: `manual YYYY-MM-DD: ... (<url-fragment>)`), and
  // the file's URL has since been corrected in place to a DIFFERENT article
  // (urlUpdatedAt/urlDiscoveredAt after the flag's stamped date, with a
  // different trailing numeric article ID). This is the JCS Palladium case:
  // whatsonstage--sarah-crompton.json was manually flagged against the WOS
  // roundup URL (…review-round-up_1726870) on 2026-07-08, then its url field
  // was corrected the next day to the individual Sarah Crompton review
  // (…review_1726828) — but the stale isRoundupArticle flag survived because
  // that correction path didn't run through applyUrlChangeInvariant (#483 is
  // the broader gap; this is the roundup-flag-specific chokepoint the card
  // asked for). Doesn't require the URL whitelist or isFullReview — the
  // date+ID mismatch is itself positive evidence of staleness. contentTier
  // gate keeps this from firing on files that are still genuinely stubs.
  if (data.contentTier === 'complete' && url) {
    const noteMatch = /^manual\s+(\d{4}-\d{2}-\d{2}):.*?\(([^)]+)\)/.exec(data.roundupFlagNote || '');
    if (noteMatch) {
      const [, flagDateStr, notedUrlFragment] = noteMatch;
      const flagDateMs = Date.parse(flagDateStr);
      const urlUpdateTs = data.urlUpdatedAt || data.urlDiscoveredAt;
      const updatedAfterFlag = urlUpdateTs && !Number.isNaN(flagDateMs) && Date.parse(urlUpdateTs) > flagDateMs;
      if (updatedAfterFlag) {
        const notedId = (notedUrlFragment.match(/_(\d+)\D*$/) || [])[1];
        const currentId = (url.match(/_(\d+)\D*\/?$/) || [])[1];
        if (notedId && currentId && notedId !== currentId) return true;
      }
    }
  }

  // Signal C (BRO-2356): the flag's own reason says it was stamped from a
  // roundup URL pattern (review-file-writer Guards E / E1 / E2), but the
  // file's url is not a roundup page. The verdict describes a page this file
  // does not point at: a roundup write merged onto an existing single review
  // kept the file's url but filled the flag (BRO-5169, fixed forward via
  // URL_BODY_FIELDS; the-standard-of-living BWW Aliya Al-Hassan, Pride LBO
  // Stuart King, Romeo & Juliet 2026 Times Clive Davis). Content-based reasons
  // (digest / pull-quote compilation) never match, and a text that reads as a
  // pull-quote compilation keeps its flag. contentTier gate as Signal B.
  if (url && data.contentTier === 'complete'
      && isUrlPatternRoundupReason(data.roundupArticleReason)
      && !isRoundupUrl(url).isRoundup
      && !/\/article\/Review-Roundup-/i.test(url)
      && !LBO_ROUNDUP_POST_RE.test(url)) {
    const { detectPullQuoteCompilation } = require('./roundup-digest'); // lazy: keep load order flat
    if (!detectPullQuoteCompilation(data)) return true;
  }

  return false;
}

// roundupArticleReason values review-file-writer stamps from the write's URL
// alone (Guard E, E1, E2 and their audit back-fills).
const URL_PATTERN_ROUNDUP_REASON_RE = /^auto: (?:URL matches (?:BWW Review-Roundup|LBO Review-Round-Up) page pattern|roundup page ingested as review \()/;
// review-file-writer Guard E2's LBO roundup post pattern.
const LBO_ROUNDUP_POST_RE = /\/news\/post\/(?:review-round[-_ ]?up|Review-Round-?Up)/i;
function isUrlPatternRoundupReason(reason) {
  return typeof reason === 'string' && URL_PATTERN_ROUNDUP_REASON_RE.test(reason);
}

/**
 * Returns true when wrongShow=true should be treated as already cleared by
 * a human override or wrongProduction-equivalent decision. Single source of
 * truth for the 5 manual-clear flags so all 4 gate sites
 * (isIncludableForRebuild, isScoreable, passesFlagFilters, llm-scoring/is-scoreable.ts)
 * stay in sync.
 *
 * Background: pre-2026-04-26, only isIncludableForRebuild honored these flags;
 * isScoreable and passesFlagFilters did not. A human-cleared wrongShow file
 * could pass rebuild but still be skipped by the LLM rescore — leaving the
 * file with no current score and no path back into reviews.json. Discovered
 * during the wrongShow stale-flag audit (Notion 34e637c5-416f-8121).
 */
/**
 * A human has read the article and overruled a contentVerification
 * wrongArticle verdict. Mirrors review-write-guard.js's _wrongArticleCleared
 * (wrongArticleManualClear: true, or the explicit humanReviewedWrongArticle:
 * false assertion); both fields are PROTECTED there, so CI restores cannot
 * drop the clear. Audit S3-T3 (BRO-4204).
 */
function cvWrongArticleManuallyCleared(data) {
  if (!data) return false;
  return data.wrongArticleManualClear === true || data.humanReviewedWrongArticle === false;
}

/**
 * explainExclusion's cvWrongArticleHighConfidence rule, minus the lane check
 * (BRO-6233). The rebuild deliberately has no such gate: it routes the verdict
 * through cvWrongArticlePromotion instead, which leaves it advisory once the
 * ensemble scored the text (Balusters CLASS 1). The mirror stays strict so the
 * scorer does not spend on CV-flagged non-reviews. That gap is classified in
 * tests/unit/explain-exclusion-mirror-inventory.test.mjs.
 */
function isCvWrongArticleHighConfidence(data, opts) {
  const cv = data && data.contentVerification;
  return !!cv && cv.wrongArticle === true && cv.confidence === 'high'
    && !isCvPartialWindowAdvisory(data, opts) && !cvWrongArticleManuallyCleared(data);
}

/**
 * A human already said this file IS a review (BRO-4429), so a content-verifier
 * "not a review" verdict must not be promoted over it. The rebuild's CV
 * promotion sites checked only `isNonReview !== true`, so a human clear
 * (isNonReview=false + nonReviewManualClear) was re-stamped on the next run.
 */
function cvNonReviewHumanCleared(data) {
  if (!data) return false;
  return data.nonReviewManualClear === true || cvWrongArticleManuallyCleared(data);
}

/**
 * Which exclusion family a content-verifier wrongArticle verdict belongs to
 * (#651, BRO-4429): 'wrongShow' when CV ALSO flagged wrongProduction (a review,
 * but of a different production), 'nonReview' when it did not (not a review at
 * all: preview/interview/feature), null when CV raised no wrongArticle.
 */
// BRO-6973: articleType values a clean-boolean verdict (isValid, no wrongArticle)
// can carry that still prove the page is not a critic's review. 'preview' and
// 'feature' are deliberately absent: the verifier labels real previews-period
// reviews 'preview' (allegiance-2015 huffpost 'preview night') and long-form
// reviews 'feature', so those need a per-row read, not a blanket exclusion.
const CV_ARTICLE_TYPE_NON_REVIEW = new Set(['interview', 'news', 'box-office', 'obituary']);

/**
 * True when the verdict's OWN articleType (high articleType confidence, high or
 * medium overall — the pre-pass confidence gate) says the page is an
 * interview/news/box-office/obituary piece even though wrongArticle is false.
 * Callers apply the high/medium overall-confidence gate (this helper does not).
 * The rebuild only promoted isNonReview from wrongArticle, so these stayed live
 * (chess-2025 AP interview scored 88). Routed through cvWrongArticlePromotion,
 * so ensemble-says-review, partial-window, human-clear and lane holds still apply.
 */
function cvArticleTypeNonReview(cv) {
  return !!cv && cv.isValid === true && cv.wrongArticle !== true && cv.wrongProduction !== true
    && cv.articleTypeConfidence === 'high' && CV_ARTICLE_TYPE_NON_REVIEW.has(cv.articleType);
}

/**
 * BRO-6973: the head-of-article / truncated-fetch advisory for the articleType-only
 * path. Kept OUT of isCvVerdictFromPartialWindow itself because that predicate also
 * feeds isCvPartialWindowAdvisory, whose demotion use would then lift an existing
 * CV-promoted isNonReview off a clean-verdict roundup (the-reservoir playbill row).
 * Only 'news' is head-ambiguous (HEAD_AMBIGUOUS_ARTICLE_TYPES), so a news verdict on a
 * long or cut-off fetch stays advisory while interview/box-office/obituary promote.
 */
function cvArticleTypeVerdictIsPartialWindow(cv, data) {
  if (!cvArticleTypeNonReview(cv)) return false;
  const cvLib = require('./content-verifier'); // lazy: content-verifier requires this module
  const asWrongArticle = { ...cv, wrongArticle: true };
  return cvLib.isCvVerdictFromPartialWindow(asWrongArticle, data && data.fullText, data);
}

function cvWrongArticleFamily(cv) {
  if (!cv || cv.wrongArticle !== true) return null;
  return cv.wrongProduction === true ? 'wrongShow' : 'nonReview';
}

/**
 * BRO-8581: was this CV verdict formed on cut-off text? Then "not a review" is
 * non-conclusive (22 live files; Come From Away / Oh Mary / Topdog were real
 * reviews judged on a lede). True when the verifier says the text is cut off,
 * the collector stamped truncatedFetch, the file's tier is truncated/excerpt/stub,
 * or the stored body stops mid-word.
 */
const CV_INPUT_TRUNCATION_TEXT = /\btruncat|\bcut off\b|\bcuts off\b|\bmid-sentence\b|\babrupt|\bpaywall|\bfragment\b/i;
function cvVerdictInputTruncated(cv, data, opts) {
  if (!cv) return false;
  if (cv.truncatedFetch === true) return true;
  // BRO-8954: demotion trusts only recorded signals (stamps, partial-fetch tier), not the verifier's
  // free-text wording ("abrupt closing", "paywalled interview") or the mid-word heuristic, and a
  // stub is a genuinely thin non-review.
  if (opts && opts.stampsOnly) {
    return cv.truncated === true || !!(data && ['truncated', 'excerpt'].includes(data.contentTier));
  }
  if (data && ['truncated', 'excerpt', 'stub'].includes(data.contentTier)) return true;
  const said = [...(Array.isArray(cv.issues) ? cv.issues : []), cv.reasoning || ''].join(' ');
  if (cv.truncated === true || CV_INPUT_TRUNCATION_TEXT.test(said) || /\bonly the (?:lede|lead|opening|first paragraph)/i.test(said)) return true;
  const text = String((data && data.fullText) || '').trim();
  return text.length > 0 && /[A-Za-z0-9,]$/.test(text);
}

/**
 * BRO-6233: where the rebuild's CV pre-passes (the main one and the upcoming-
 * show one) route a contentVerification wrongArticle verdict. One predicate
 * for both pre-passes and for scoring-delta.js's replay, so an edit to the
 * routing replays instead of reporting 0 flips.
 *   'nonReview' — promote to isNonReview (a not-a-review verdict)
 *   'wrongShow' — promote to wrongShow (a review of a different production)
 *   'advisory'  — the ensemble scored the text as a review; nothing promoted
 *   null        — nothing to do
 * The caller still applies the long-biographical deferral
 * (content-verifier.js shouldDeferCvWrongShow) and does the write.
 *
 * @param {object} data review file
 * @param {object} cv the verdict (data.contentVerification)
 * @param {object} [ctx]
 * @param {boolean} [ctx.cvPartialWindow] verdict formed on the head of a longer article (BRO-4429)
 * @param {boolean} [ctx.skipLondon] UK outlet on a London show, below high confidence
 * @param {(guard: string) => boolean} [ctx.laneHolds] opening-night lane hold (BRO-4806)
 */
function cvWrongArticlePromotion(data, cv, ctx = {}) {
  const family = cvWrongArticleFamily(cv) || (cvArticleTypeNonReview(cv) ? 'nonReview' : null);
  if (!data || !family) return null;
  if (cv.wrongArticle !== true && cvArticleTypeVerdictIsPartialWindow(cv, data)) return null;
  const { cvPartialWindow = false, skipLondon = false, laneHolds = () => false } = ctx;
  // A score of a different text cannot contradict a verdict on the fetched body.
  // Older scores lack a source stamp: a quoted scoring phrase found in an
  // excerpt but absent from the body supplies positive evidence of provenance.
  const source = data.llmMetadata && data.llmMetadata.textSource && data.llmMetadata.textSource.type;
  const normalize = text => String(text || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const body = normalize(data.fullText);
  const excerptScore = source === 'excerpt' || (!source && body &&
    (Array.isArray(data.llmScore?.keyPhrases) ? data.llmScore.keyPhrases : []).some(item => {
      const phrase = normalize(item?.quote);
      return phrase.length >= 30 && !body.includes(phrase) &&
        require('./excerpt-fields').EXCERPT_FIELDS.some(field => normalize(data[field]).includes(phrase));
    }));
  // BRO-8581: an excerpt-sourced score no longer vetoes a high-confidence not-a-review
  // verdict on the fetched body, but only when the verdict was NOT formed on cut-off text.
  const excerptLift = family === 'nonReview' && cv.confidence === 'high' && !!body && excerptScore &&
    !cvVerdictInputTruncated(cv, data) &&
    // 'review' (verdict is about critic/outlet/scope, not the article type) and 'preview' stay advisory (the verifier labels real previews-period reviews so); 'news' needs the closing cue.
    cv.articleTypeConfidence === 'high' && !!cv.articleType && cv.articleType !== 'review' && cv.articleType !== 'preview' && (cv.articleType !== 'news' || /\bclosing\b/i.test(String(cv.reasoning || '')));
  const ensembleSaysReview = hasHighConfidenceLlmScore(data) && !excerptLift;
  const blocked = ensembleSaysReview || skipLondon || data.allowEarlyDate || data.allowCrossMarket;
  if (family === 'nonReview' && !blocked && !cvPartialWindow && data.isNonReview !== true
      && !cvNonReviewHumanCleared(data) && !laneHolds('nonReview')) return 'nonReview';
  if (family === 'wrongShow' && !blocked && data.wrongShow !== true
      && !wrongShowCleared(data) && !laneHolds('wrongProduction')) return 'wrongShow';
  return ensembleSaysReview ? 'advisory' : null;
}

/**
 * Which verdict stamped a file's contentTier 'invalid' (BRO-5130), read from the
 * breadcrumbs each stamping site leaves:
 *   'wrongProduction' — classifyContentTier's "Wrong production" tier reason
 *   'wrongShow'       — classifyContentTier's "Wrong show" reason (CV-promoted or
 *                       scorer wrong_show flags), or a wrong_show rejection
 *   'nonReview'       — the scorer's not_a_review rejection (ensemble or
 *                       preopening-interview-signal) or the collector's
 *                       non_review invalidation
 * null for garbage / unknown reasons: no human clear speaks to those.
 */
function invalidTierVerdict(data) {
  if (!data) return null;
  const reason = data.contentTierReason;
  // Garbage text is about the body, not a verdict a person can clear — even
  // when the file also carries a rejection (FT paywall stubs with wrong_show).
  if (isGarbageTierReason(data)) return null;
  if (reason === 'Wrong production') return 'wrongProduction';
  if (reason === 'Wrong show' || data.rejectionReason === 'wrong_show') return 'wrongShow';
  if (data.rejectionReason === 'not_a_review' || data.incompleteReason === 'non_review'
      || data.rejectedBy === 'preopening-interview-signal') return 'nonReview';
  return null;
}

/**
 * True when a person cleared the very verdict that stamped contentTier 'invalid',
 * so the tier is stale and must not keep the file excluded (BRO-5130). Before
 * this only a wrongProduction clear lifted it (explainExclusion), so a
 * wrongShowManualClear or a "this is a review" clear (nonReviewManualClear,
 * isNotReviewManualClear, wrongArticleManualClear) left the review hidden.
 * The wrongProduction clears are checked by callers directly (they lift any
 * invalid tier, the pre-BRO-5130 rule). One helper so explainExclusion,
 * isRejectedNonReview and scoring-delta.js's replay cannot drift apart.
 */
/**
 * True when the file's invalid tier (or its rejection) was stamped for GARBAGE
 * text: a 404 page, cookie wall, paywall prompt and the like. Includes a garbage
 * rejection under a verdict reason (30 files carry 'Wrong show' + rejectionReason
 * garbage_text; one scraper_garbage).
 */
function isGarbageTierReason(data) {
  if (!data) return false;
  const reason = data.contentTierReason;
  if (typeof reason === 'string' && /^(Garbage content|Marked as garbage)/.test(reason)) return true;
  if (typeof data.rejectionReason === 'string' && /garbage/.test(data.rejectionReason)) return true;
  if (typeof data.incompleteReason === 'string' && /garbage/.test(data.incompleteReason)) return true;
  return false;
}

/**
 * A person looked at this file's text and vouched for it: a human content
 * verification, or a written manual-clear reason. Same verifiedBy spelling
 * isProductionAwareCvVerdict accepts as human.
 */
function invalidTierHumanVerified(data) {
  if (!data) return false;
  const v = data.contentVerification && data.contentVerification.verifiedBy;
  if (typeof v === 'string' && (v.startsWith('human') || v === 'manual')) return true;
  return typeof data.manualClearReason === 'string' && data.manualClearReason.trim().length > 0;
}

/**
 * BRO-3584: may a wrongProduction clear lift a contentTier 'invalid'? Yes when the
 * tier came from anything but garbage text (the clear answers the verdict that
 * stamped it, or the tier is "no text" and the text/signal check decides). For a
 * GARBAGE tier a wrongProduction clear says nothing about the text, so it lifts
 * the tier only when a person also vouched for the text. The one live file this
 * keeps is proof-2026/new-york-sun: a paywall-prompt false positive on a
 * human-verified review. Note the rebuild itself does not exclude on the
 * invalid tier at all (reviews.json carries ~170 invalid-tier rows); this rule
 * lives in explainExclusion and scoring-delta's replay only.
 */
function wrongProductionClearLiftsInvalidTier(data) {
  return !isGarbageTierReason(data) || invalidTierHumanVerified(data);
}

function invalidTierClearedByHuman(data) {
  const verdict = invalidTierVerdict(data);
  if (verdict === 'wrongShow') return wrongShowCleared(data);
  if (verdict === 'nonReview') return cvNonReviewHumanCleared(data) || data.isNotReviewManualClear === true;
  return false;
}

function wrongShowCleared(data) {
  if (!data) return false;
  // Note: isCombinedReview alone is NOT sufficient. It's set whenever a URL
  // appears in 2+ show dirs, which can happen for roundups / year-end pieces
  // where a wrong_show flag is legitimate (article only nominally covers
  // this show). The script flag-combined-reviews.js's recovery branch sets
  // BOTH isCombinedReview:true AND wrongShowOverride:true after verifying
  // the URL co-occurrence pattern matches a true joint review (≥2 different
  // base shows + rejectionReason='wrong_show'). Requiring wrongShowOverride
  // ensures inclusion is gated on that explicit verification, not on
  // URL-shape alone. Issue #316 ship-check (P0/C+F): without this gate, a
  // future contentTier='invalid' upgrade on one of the 12 historical
  // isCombinedReview+wrongShow files could silently drop a feature/preview
  // into reviews.json.
  return (
    data.wrongShowManualClear === true ||
    data.wrongShowOverride === true ||
    data.wrongProductionManualClear === true ||
    data.wrongProductionOverride === true ||
    humanClearsWrongProduction(data)
  );
}

/**
 * True when a human has cleared the verdict an orphaned/stale `rejectedAt`
 * most likely recorded, so the rejectedAt backstop must defer. rejectedAt
 * survives after its rejectionReason is cleared, and it does not say WHICH
 * verdict it stamped, so:
 *   - a human wrongProduction clear defers it (2026-04-22, the four audit
 *     B-class clears: giant-2026, heart-wall-we, shedevil-we, authenticator-we);
 *   - a human wrongShow clear defers it only with evidence the rejection WAS
 *     wrong_show (_rejectionWasWrongShow) — clearing a wrong-show verdict says
 *     nothing about a (possibly nulled) not_a_review / wrong_production one.
 *     stranger-things-the-first-shadow-west-end-2023/timeout-london--andrzej-
 *     lukowski.json carried wrongShowOverride (Sonnet-confirmed real review)
 *     and stayed excluded as 'rejectedAt' (2026-09-29).
 * Shared by explainExclusion and rebuild-all-reviews.js's rejectedAt guard.
 */
/**
 * `later` is strictly after `earlier` — both parsed with Date.parse, so mixed
 * ISO / date-only / offset stamps compare as instants, not as strings.
 * Unparseable or missing on either side → false. Shared by the rejectedAt
 * re-fetch exception (here + rebuild-all-reviews.js) and
 * stale-automated-text-verdict.js so all three agree on "fetched after".
 */
function isTimestampAfter(later, earlier) {
  const a = Date.parse(later == null ? '' : String(later));
  const b = Date.parse(earlier == null ? '' : String(earlier));
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

// Evidence that an orphaned rejectedAt stamped a WRONG-SHOW verdict. The
// clear-failure-flags "Hamlet" shape (rejectionReason nulled, rejectedBy +
// rejectionReasoning left behind) records some other verdict and must NOT be
// deferred by a wrongShow clear. A fully stripped block (no reason, no
// rejectedBy, no reasoning — only the stamp) is what the wrong-show clear
// scripts leave (stranger-things WE timeout-london); a reasoning text that
// names a wrong-show call counts too.
function _rejectionWasWrongShow(data) {
  if (data.rejectionReason === 'wrong_show') return true;
  if (typeof data.rejectionReasoning === 'string' && /wrong[_ -]?show/i.test(data.rejectionReasoning)) return true;
  return data.rejectionReason == null && data.rejectedBy == null && data.rejectionReasoning == null;
}

/**
 * A clear aimed at the wrongShow flag itself: wrongShowManualClear (a person,
 * via an approved-fix plan) or wrongShowOverride (a person, or a script that
 * verified a joint review, e.g. flag-combined-reviews.js). Narrower than
 * wrongShowCleared, which also accepts production-level clears that never said
 * "right show". The rebuild, explainExclusion, incomplete-reason and
 * scoring-delta all gate wrongShow on this one predicate (BRO-4317: the
 * rebuild ignored it, so 23 hand-cleared reviews stayed off the site).
 */
function wrongShowExplicitlyCleared(data) {
  return !!data && (data.wrongShowManualClear === true || data.wrongShowOverride === true);
}

/**
 * A not_a_review rejection a person has since overruled (nonReviewManualClear), by the scorer's own rule
 * (human-cleared-rejection.js), so the rebuild and the scorer agree. Only an explicit not_a_review reason: a bare
 * rejectedAt does not say which verdict it stamped, and a non-review clear says nothing about garbage text or the
 * wrong production.
 */
function nonReviewRejectionHumanCleared(data) {
  if (!data || data.rejectionReason !== 'not_a_review') return false;
  return require('./human-cleared-rejection').humanClearOverridingRejection(data, 'not_a_review') === 'non-review';
}

function rejectedAtHumanCleared(data) {
  if (!data) return false;
  if (
    data.wrongProductionManualClear === true ||
    data.wrongProductionOverride === true ||
    humanClearsWrongProduction(data)
  ) return true;
  return wrongShowExplicitlyCleared(data) && _rejectionWasWrongShow(data);
}

const WRONG_SHOW_TITLE_STOPWORDS = new Set([
  'the','a','an','of','and','or','for','to','in','on','at','with','as','by',
  'is','are','was','were','be','been','it','this','that','these','those',
  'review','musical','play','show','broadway','revival','off',
]);

function _wrongShowTitleTokens(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(/\s+/)
    .filter(t => t.length >= 4 && !WRONG_SHOW_TITLE_STOPWORDS.has(t));
}

/**
 * Detect a stale wrongShow=true flag on a file that actually contains a
 * substantial individual critic review of THIS show.
 *
 * Background (Notion 34e637c5-416f-8121): wrongShow is set by 3 paths —
 *   (1) LLM ensemble rejection (rejectionReason='wrong_show'),
 *   (2) content-fingerprint cross-attribution audit (audit-cross-attribution.js),
 *   (3) manual flagging in ingest-manual-review.js.
 * Some are correct; others are stale post-fix. The Giant 2026-04-22 incident
 * (LLM mis-rejected real Broadway reviews because it knew "Giant the musical"
 * from training and called the play wrong-show) is the canonical false positive.
 *
 * Unlike isLikelyStaleRoundupFlag this predicate REQUIRES show context (title +
 * openingDate/id) — wrongShow is inherently about whether a file matches a
 * specific show. Without `show`, the predicate returns false (safe default).
 *
 * Tuned to be conservative — measured precision ~75% on a 20-file sample;
 * remaining ~25% FPs are caught by other gates (rejectedAt, contentVerification).
 * The companion sweep script (scripts/clear-stale-wrong-show-flags.js) layers
 * an LLM second-opinion before physically clearing the flag on disk.
 *
 * @param {object} data - Review-text JSON
 * @param {object} [show] - Show entry from shows.json (needs title; uses
 *   openingDate + id for year alignment when present)
 */
// Words too generic to tell two venues apart (show-names.js VENUE_GENERIC plus
// city/parent words a CV verdict often appends: "National Theatre, London").
const VENUE_GENERIC_WORDS = new Set(['theatre', 'theater', 'theatres', 'theaters', 'the', 'and', 'of', 'at', 'london',
  'york', 'new', 'nyc', 'city', 'centre', 'center', 'hall', 'house', 'playhouse', 'stage', 'studio', 'arts',
  'performing', 'royal', 'company', 'club']);
// CV placeholders that name a market, not a house.
const REVIEWED_VENUE_PLACEHOLDER_RE = /^(?:broadway|off[\s-]*broadway|off[\s-]*off[\s-]*broadway|west\s*end|off[\s-]*west\s*end|unknown|unspecified|n\/?a|none|not\s+(?:stated|specified|mentioned)|various|multiple|tour|touring|national\s+tour|uk\s+tour)\.?$/i;
function venueWordSet(v) {
  return new Set(String(v || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['\u2019]/g, '').replace(/[^a-z0-9]+/g, ' ').split(' ').filter(w => w.length >= 3 && !VENUE_GENERIC_WORDS.has(w)));
}
/**
 * True only when contentVerification.reviewedVenue names a house that shares
 * no distinctive word with the show's venue or any of its known aliases
 * (show-names.js venueAliases: renames, NT auditoria, content-quality groups).
 * Never true for a touring show (every review is from another house), a
 * placeholder reviewedVenue ("Off-Broadway", "unknown"), or missing data.
 * Fails safe: it only stops a wrongShow flag from being treated as stale.
 */
function reviewedVenueContradicts(data, show) {
  const reviewed = data && data.contentVerification && data.contentVerification.reviewedVenue;
  if (!reviewed || typeof reviewed !== 'string' || !show || !show.venue) return false;
  if (REVIEWED_VENUE_PLACEHOLDER_RE.test(reviewed.trim())) return false;
  if (/tour/i.test(String(show.category || '')) || /\btour\b/i.test(String(show.venue)) || /-tour-/.test(String(show.id || ''))) return false;
  const { venueAliases } = require('./show-names');
  const showVenues = [show.venue, show.venueSpellingNormalizedFrom].filter(Boolean).flatMap(venueAliases);
  const r = venueWordSet(reviewed);
  if (!r.size) return false;
  for (const v of showVenues) {
    const w = venueWordSet(v);
    if (!w.size) return false; // an all-generic venue name: cannot judge
    for (const x of r) if (w.has(x)) return false;
  }
  return true;
}

function isLikelyStaleWrongShow(data, show) {
  if (!data || data.wrongShow !== true) return false;
  if (require('./wrong-production-autoclear').isWrongShowHeld(data)) return false; // BRO-7155: an approved wrongShow is a person's verdict
  if (!show || !show.title || String(show.title).length < 5) return false;

  const fullText = String(data.fullText || '').trim();
  if (fullText.length < 1500) return false;

  // Honor specific rejection reasons set by other guards. Only override
  // wrong_show ensemble rejections (Giant case); leave wrong_production,
  // garbage_text, not_a_review, etc. alone — those are different signals.
  if (data.rejectionReason && data.rejectionReason !== 'wrong_show') return false;

  // Don't override high-confidence content-verification mismatches — they're
  // a separate, stronger signal from the cross-attribution audit.
  if (
    data.contentVerification &&
    data.contentVerification.wrongArticle === true &&
    data.contentVerification.confidence === 'high'
  ) return false;

  if (data.fullTextWrongAuthor === true) return false;

  // Sunday newsletter review 2026-12-20: content verification named the venue
  // the review actually covers, and it is a different house. A same-title
  // review of another production ("Cinderella" at Sadler's Wells / Leeds Grand
  // filed under the London Palladium panto) is not a stale flag, whatever the
  // title match says. Without this, the Dec 18 sweep cleared a Bourne ballet
  // review onto the Palladium and it led the West End newsletter's score.
  if (reviewedVenueContradicts(data, show)) return false;

  const url = data.url || data.sourceUrl || '';
  if (!url) return false;
  const u = url.toLowerCase();

  // Roundup / multi-show / feature article URLs — never individual reviews.
  if (isRoundupUrl(url).isRoundup) return false;
  if (/\/article\/review-roundup-/i.test(u)) return false;
  if (/\/article\/reviews-sound-off-/i.test(u)) return false;
  if (/\/article\/reviews-/i.test(u)) return false;
  if (/playbill\.com\/article\/reviews-/i.test(u)) return false;
  if (/westendtheatre\.com\/.*\/reviews-of-/i.test(u)) return false;
  if (/londonboxoffice\.co\.uk\/.*\/.*review-roundup/i.test(u)) return false;
  if (/thestage\.co\.uk\/review-round-ups/i.test(u)) return false;
  if (/\/review-roundup\//i.test(u)) return false;
  if (/\/reviews?-roundup\b/i.test(u)) return false;
  if (/broadway-shockers-\d{4}/i.test(u)) return false;
  if (/\/year-in-(?:theater|review)/i.test(u)) return false;
  if (/best-(?:plays?|musicals?|shows?)-of-\d{4}/i.test(u)) return false;

  // Wrong medium — film/TV/movie reviews under same title.
  if (/\/film[\/s-]/i.test(u)) return false;
  if (/\/films[\/s-]/i.test(u)) return false;
  if (/\/movies?[\/s-]/i.test(u)) return false;
  if (/variety\.com\/\d+\/film\//i.test(u)) return false;
  if (/\/tv-?(?:plus|review|shows)\b/i.test(u)) return false;
  if (/apple-?tv-?(?:plus|review)?/i.test(u)) return false;

  // Wrong production / wrong subject markers.
  if (/regional-legit-review|stratford-festival|actors-?gang|national-theatre-tour|tour-review|restaurant\b/i.test(u)) return false;

  // Must look like an individual review URL (path token "review").
  if (!/[\/-]review[s\/-]?/.test(u) && !/[\/-]reviewed?[\/-]/.test(u)) return false;

  // Title tokens must overlap URL slug.
  const titleTokens = _wrongShowTitleTokens(show.title);
  if (titleTokens.length === 0) return false;
  const urlTokens = new Set(_wrongShowTitleTokens(url));
  let overlap = 0;
  for (const t of titleTokens) if (urlTokens.has(t)) overlap++;
  if (titleTokens.length === 1 && overlap < 1) return false;
  if (titleTokens.length > 1 && overlap < 2) return false;

  // Show title must appear as a phrase in fullText.
  if (!fullText.toLowerCase().includes(String(show.title).toLowerCase())) return false;

  // Year alignment — when both URL and show have a year, must be within 3.
  // For shows older than 2005, require URL year to be present (older revivals
  // commonly cross-attribute critics from later productions).
  const urlYearMatch = url.match(/[\/_-](20\d{2}|19\d{2})\b/);
  const urlYear = urlYearMatch ? parseInt(urlYearMatch[1], 10) : null;
  let showYear = null;
  if (show.openingDate) {
    const m = String(show.openingDate).match(/^(\d{4})/);
    if (m) showYear = parseInt(m[1], 10);
  }
  if (!showYear && show.id) {
    const m = String(show.id).match(/(\d{4})\b/);
    if (m) showYear = parseInt(m[1], 10);
  }
  if (urlYear && showYear && Math.abs(urlYear - showYear) > 3) return false;
  if (showYear && showYear < 2005 && !urlYear) return false;

  return true;
}

/**
 * Detect a stale wrongProduction=true flag on a file that actually contains
 * a substantial individual critic review of THIS production. Mirrors
 * isLikelyStaleWrongShow's structure — conservative whitelist; the companion
 * sweep script (scripts/clear-stale-wrong-production-flags.js) layers an LLM
 * second-opinion before clearing the flag on disk.
 *
 * Background (Notion 34e637c5-416f-811d, Session 5 of multi-flag audit):
 * wrongProduction is set by 4 paths —
 *   (1) date-vs-opening guard (>30d before show, >Nyrs after closing),
 *   (2) URL/venue mismatch (cross-market, regional outlet),
 *   (3) LLM ensemble rejection (rejectedAt + reason='wrong_production'),
 *   (4) cross-attribution audit + retroactive Haiku reverify.
 * Most ~15k flagged files are CORRECTLY flagged (tour reviews, regional
 * tryouts, cross-Atlantic transfers, prior revivals). Stale subset is a
 * minority where the producing logic was tightened or the override marker
 * was set but the flag persisted.
 *
 * Existing manual-clear paths (4 gate sites already honor these):
 *   - wrongProductionManualClear === true
 *   - wrongProductionOverride === true
 *   - humanReviewedWrongProduction === false
 * The sweep sets `wrongProduction = false` directly so the bare gate checks
 * (is-scoreable.js:12, review-guards.js isIncludableForRebuild, llm-scoring/is-scoreable.ts:15)
 * also pass without further refactor — and writes wrongProductionManualClear=true
 * as a durable breadcrumb so future audit/restore-protected-fields don't
 * re-flag the file.
 *
 * Manual-sample precision (10 files, 2026-04-26): 7/10 = 70% with
 * URL+date+title-overlap; 8/9 = 87.5% after requiring URL year alignment.
 * LLM second-opinion in the sweep should lift to ~95%+ before any disk write.
 *
 * Predicate is STRICTER than isLikelyStaleWrongShow — wrongProduction is
 * fundamentally about "wrong production of same play," so URL year alignment
 * + publishDate within show's run window are MANDATORY (not OR). URL-only
 * matches without date support are dominated by tour/revival reviews of
 * other productions and need the LLM to disambiguate.
 *
 * @param {object} data - Review-text JSON
 * @param {object} [show] - Show entry from shows.json (needs title +
 *   openingDate + status; uses closingDate when present)
 */
function isLikelyStaleWrongProduction(data, show) {
  if (!data || data.wrongProduction !== true) return false;
  if (require('./wrong-production-autoclear').isWrongProductionHeld(data)) return false; // BRO-7155: a held wrongProduction is a person's verdict
  if (!show || !show.title || String(show.title).length < 5) return false;

  // Already manually cleared — don't double-process; the sweep would be a no-op.
  if (data.wrongProductionManualClear === true) return false;
  if (data.wrongProductionOverride === true) return false;
  if (humanClearsWrongProduction(data)) return false;
  // Url-proven other production (rebuild BRO-5015 guard): body text cannot
  // refute it, and an LLM clear would exempt the file from the guard for good.
  if (data.wrongProductionReason === 'other-production-url') return false;
  if (data.wrongProductionReason === WRONG_CITY_HUB_REASON) return false; // BRO-8473: hub-proven, same reasoning

  const fullText = String(data.fullText || '').trim();
  if (fullText.length < 1500) return false;

  // Don't override stronger signals from sibling guards.
  if (data.wrongShow === true) return false;
  if (data.fullTextWrongAuthor === true) return false;
  if (
    data.contentVerification &&
    data.contentVerification.wrongArticle === true &&
    data.contentVerification.confidence === 'high'
  ) return false;
  // Honor non-wrong_production rejection reasons (wrong_show, garbage_text,
  // not_a_review are different signals — leave them alone).
  if (data.rejectionReason && data.rejectionReason !== 'wrong_production') return false;

  const url = data.url || data.sourceUrl || '';
  if (!url) return false;
  const u = url.toLowerCase();

  // Roundup / multi-show / feature article URLs — never individual reviews.
  if (isRoundupUrl(url).isRoundup) return false;
  if (/\/article\/review-roundup-/i.test(u)) return false;
  if (/\/article\/reviews-sound-off-/i.test(u)) return false;
  if (/\/article\/reviews-/i.test(u)) return false;
  if (/playbill\.com\/article\/reviews-/i.test(u)) return false;
  if (/westendtheatre\.com\/.*\/reviews-of-/i.test(u)) return false;
  if (/\/review-roundup\//i.test(u)) return false;
  if (/\/reviews?-roundup\b/i.test(u)) return false;
  if (/broadway-shockers-\d{4}/i.test(u)) return false;
  if (/\/year-in-(?:theater|review)/i.test(u)) return false;
  if (/best-(?:plays?|musicals?|shows?)-of-\d{4}/i.test(u)) return false;

  // Tour / regional / wrong-venue indicators — these are LEGITIMATE wrong-production.
  if (/national-tour|tour-review|tour-and-regional|regional-(?:legit-)?review/i.test(u)) return false;
  if (/stratford-festival|actors-?gang|kennedy-center|world-premiere|world\.premiere/i.test(u)) return false;
  if (/[-/]tour[-/]|broadway-in-/i.test(u)) return false;
  if (/(?:[\/-])(?:knoxville|nashville|st-louis|orlando|tampa|cleveland|cincinnati|portland-or|minneapolis|milwaukee|baltimore|pittsburgh|las-vegas|orange-county|sarasota|charlotte|raleigh|hartford|providence|albany|buffalo|rochester|syracuse)(?:[\/-])/i.test(u)) return false;
  if (/arts-?(?:knoxville|nashville|memphis|atlanta)/i.test(u)) return false;

  // Wrong medium — film/TV reviews under same title.
  if (/\/film[\/s-]/i.test(u)) return false;
  if (/\/films[\/s-]/i.test(u)) return false;
  if (/\/movies?[\/s-]/i.test(u)) return false;
  if (/variety\.com\/\d+\/film\//i.test(u)) return false;
  if (/\/tv-?(?:plus|review|shows)\b/i.test(u)) return false;
  if (/apple-?tv-?(?:plus|review)?/i.test(u)) return false;

  // Must look like an individual review URL (path token "review").
  if (!/[\/-]review[s\/-]?/.test(u) && !/[\/-]reviewed?[\/-]/.test(u)) return false;

  // Title tokens must overlap URL slug (re-use wrongShow's tokenizer).
  const titleTokens = _wrongShowTitleTokens(show.title);
  if (titleTokens.length === 0) return false;
  const urlTokens = new Set(_wrongShowTitleTokens(url));
  let overlap = 0;
  for (const t of titleTokens) if (urlTokens.has(t)) overlap++;
  if (titleTokens.length === 1 && overlap < 1) return false;
  if (titleTokens.length > 1 && overlap < 2) return false;

  // Show title must appear as a phrase in fullText.
  if (!fullText.toLowerCase().includes(String(show.title).toLowerCase())) return false;

  // Year alignment — STRICT for wrongProduction. If URL has year, it must be
  // within 1 year of show opening year. URL year mismatch is the strongest
  // single signal that this is a different production of the same play
  // (e.g. arts-knoxville/2024/wicked review under wicked-2003).
  const urlYearMatch = url.match(/[\/_-](20\d{2}|19\d{2})\b/);
  const urlYear = urlYearMatch ? parseInt(urlYearMatch[1], 10) : null;
  let showYear = null;
  if (show.openingDate) {
    const m = String(show.openingDate).match(/^(\d{4})/);
    if (m) showYear = parseInt(m[1], 10);
  }
  if (!showYear && show.id) {
    const m = String(show.id).match(/(\d{4})\b/);
    if (m) showYear = parseInt(m[1], 10);
  }
  if (urlYear && showYear && Math.abs(urlYear - showYear) > 1) return false;
  // Pre-2005 shows: require URL year (older catalog has high cross-attribution risk).
  if (showYear && showYear < 2005 && !urlYear) return false;

  // publishDate must be within show's run window (allow -30d before opening
  // for previews, +14d after closing for late reviews). MANDATORY for
  // wrongProduction — distinguishes "this run" from "different run of same play".
  if (!show.openingDate || !data.publishDate) return false;
  const { toDateMs: _ms } = require('./date-utils');
  const openDate = new Date(_ms(show.openingDate));
  const pd = new Date(_ms(data.publishDate));
  if (isNaN(openDate) || isNaN(pd)) return false;
  let endDate;
  if (show.closingDate) {
    endDate = new Date(_ms(show.closingDate));
  } else if (show.status === 'open') {
    endDate = new Date();
  } else {
    endDate = new Date(openDate.getTime() + 365 * 86400000);
  }
  const earliest = new Date(openDate.getTime() - 30 * 86400000);
  const latest = new Date(endDate.getTime() + 14 * 86400000);
  if (pd < earliest || pd > latest) return false;

  return true;
}

/**
 * Self-heal a stale CV-promoted wrongProduction flag.
 *
 * CV promotion (rebuild-all-reviews.js) is one-directional: a pass sets
 * data.wrongProduction=true from contentVerification, but a LATER re-verification
 * that flips contentVerification.wrongProduction back to false never clears the
 * top-level flag. The review then stays excluded even though the current
 * authoritative CV says it is NOT a wrong production.
 *
 * Root cause of the Romeo & Juliet (Shakespeare in the Park) NY Stage Review
 * drop (2026-06-15): nysr--roma-torre had wrongProduction=true /
 * "CV-promoted: This is a legitimate review…" while contentVerification.
 * wrongProduction=false (confidence high, claude-haiku). The periodic
 * isLikelyStaleWrongProduction sweep missed it (truncated text < 1500 chars,
 * and it only runs as a separate LLM script — not in the rebuild).
 *
 * This predicate is PROVENANCE-GATED: it only clears flags whose reason shows
 * they were set by CV itself ("CV-promoted:" / "CV-low-but-strong-signal:"),
 * so it never touches wrongProduction set by the date-vs-opening guard, the
 * ensemble-rejection path, or tour/cross-market guards — those have their own
 * (non-CV) reasons and a CV record saying false does not invalidate them.
 *
 * It additionally requires INDEPENDENT corroboration — a high/medium-confidence
 * ensemble score on this review — because CV records can disagree with each
 * other. The Titus Andronicus OB 2026 case (2026-06-15 probe) is a NYT dual
 * review of Teatro La Plaza's *Hamlet* misfiled under Titus: an early CV pass
 * correctly flagged it ("a review of … Hamlet … not Titus"), but a later pass
 * wrongly set contentVerification.wrongProduction=false. It had NO ensemble
 * score, so the corroboration gate keeps it excluded. The genuine false
 * positive (R&J NYSR) carried a confident score of 79.
 *
 * The caller passes cvIsStale (text changed after verification) so the single
 * staleness computation in the rebuild loop is reused rather than duplicated.
 *
 * @param {object} data - Review-text JSON
 * @param {boolean} cvIsStale - true when fullText was fetched/changed after the
 *   contentVerification ran (caller-computed via timestamp + contentHash)
 * @returns {boolean} true when the stale CV-promoted flag should be cleared
 */
function isStaleCvPromotedWrongProduction(data, cvIsStale) {
  if (!data || data.wrongProduction !== true) return false;
  if (require('./wrong-production-autoclear').isWrongProductionHeld(data)) return false; // BRO-7155: a held wrongProduction is a person's verdict
  if (cvIsStale) return false;

  // Provenance gate: only self-heal flags CV itself set (or the contamination
  // adjudicator's "Auto-adjudicated:" verdict, #651 — Heathers off-west-end-2026
  // london-box-office--shehrazade-zafar-arif.json: adjudicate-review-queue.js
  // set wrongProduction=true off a Sonnet classifier reading a 1500-char
  // excerpt and misreading a forward-looking "before it embarks on tour"
  // mention as tour evidence, while the file's own full-text contentVerification
  // pass — high confidence — already confirmed this IS the Off-West End run).
  // wrongProductionReason is unset on that path; the note carries the tag.
  const reason = String(data.wrongProductionReason || '');
  // hasAdjudicatedNote, not a hand-typed /^Auto-adjudicated:/ regex here: BRO-2841
  // made the note prefix a shared, exported constant (ADJUDICATED_NOTE_PREFIX)
  // specifically because a duplicate literal can drift silently between call
  // sites — this used to be exactly that duplicate.
  const { hasAdjudicatedNote } = require('./wrong-production-autoclear');
  if (!/^CV-promoted:|^CV-low-but-strong-signal:/.test(reason) && !hasAdjudicatedNote(data)) return false;

  // Never re-touch a human/manual decision (and avoid no-op churn).
  if (data.wrongProductionManualClear === true) return false;
  if (data.wrongProductionOverride === true) return false;
  if (humanClearsWrongProduction(data)) return false;

  // Don't override stronger sibling guards.
  if (data.wrongShow === true) return false;
  if (data.rejectionReason && data.rejectionReason !== 'wrong_production') return false;

  // The current authoritative CV must affirm NOT wrong-production AND NOT
  // wrong-article (wrong show) at HIGH confidence. High-only is deliberate:
  // the promotion path treats ensemble-confident + medium-CV wrongProduction as
  // merely "advisory" and requires high confidence to act (rebuild-all-reviews
  // CV block) — the clear path must be at least as strict, so we never undo a
  // flag on weaker evidence than it took to set one.
  const cv = data.contentVerification;
  if (!cv) return false;
  if (cv.wrongProduction !== false) return false;
  if (cv.wrongArticle === true) return false;
  if (cv.confidence !== 'high') return false;

  // Independent corroboration: the ensemble scored this as a real review at
  // high/medium confidence. Note this confirms "is a scoreable review", not
  // "is the right production" — it is a secondary guard, not the primary one;
  // the primary signal is the high-confidence CV record. Together they guard
  // against CV-vs-CV disagreement restoring a misfiled wrong-show review that
  // happens to carry a stale "wrongProduction=false" record (e.g. the Titus
  // Andronicus / misfiled-Hamlet case, which has no ensemble score).
  if (!hasHighConfidenceLlmScore(data)) return false;

  return true;
}

/**
 * Shared staleness check: has fullText changed since contentVerification ran?
 * Extracted from rebuild-all-reviews.js's inline main-loop computation so
 * callers outside the rebuild loop (flag-contradiction.js's --fix dispatch)
 * can gate on the same two staleness signals instead of re-deriving a looser
 * one (BRO-168 second-opinion review, 2026-08-14). NOT a full port: the
 * rebuild loop also has a `trustWrongArticleDespiteStale` exception (a
 * hash-mismatch is still trusted when cv.wrongArticle===true at high
 * confidence — rebuild-all-reviews.js ~2470-2476) that this helper omits.
 * Harmless for isStaleCvPromotedWrongShow's own caller (its separate
 * `cv.wrongArticle === true` gate makes the omission unobservable), but a
 * future caller relying on this function alone should not assume parity with
 * the rebuild loop's exact behavior.
 *
 * @param {object} data - Review-text JSON
 * @returns {boolean} true when the fullText postdates the CV verdict, or the
 *   CV's contentHash no longer matches the current fullText
 */
function computeCvIsStale(data) {
  if (!data) return false;
  const cv = data.contentVerification;
  if (!cv) return false;
  if (data.textFetchedAt && cv.verifiedAt) {
    const fetchedAt = new Date(data.textFetchedAt).getTime();
    const verifiedAt = new Date(cv.verifiedAt).getTime();
    if (fetchedAt > verifiedAt) return true;
  }
  if (cv.contentHash && data.fullText) {
    const currentHash = require('./content-verifier').contentHash(data.fullText); // lazy: content-verifier requires this module
    if (cv.contentHash !== currentHash) return true;
  }
  return false;
}

/**
 * BRO-8135: true when the CV verdict covers the current text's SAME VERDICT WINDOW: the stored
 * contentHash equals the hash of the current fullText. contentHash covers only the first
 * CV_WINDOW_CHARS (2500) chars, so a changed tail still matches. It proves "the verifier read
 * this same window", not "the same body", so it is used ONLY by the stale-CV wrongShowReason
 * fallback below. It is deliberately NOT folded into computeCvIsStale, whose other callers
 * (promotion, demotion, self-heal) need timestamp staleness kept.
 * Returns false when contentHash is missing or fullText is empty (cannot prove sameness).
 *
 * @param {object} data - Review-text JSON
 * @returns {boolean}
 */
function cvSameVerdictWindow(data) {
  const cv = data && data.contentVerification;
  if (!cv || !cv.contentHash || !data.fullText) return false;
  return cv.contentHash === require('./content-verifier').contentHash(data.fullText); // lazy: content-verifier requires this module
}

/**
 * BRO-8135: pure predicate for rebuild's stale-CV wrongShowReason fallback (called only when
 * the CV is already stale by timestamp or hash). True when the file is not already wrongShow and
 * the stored reason describes a wrong article, EXCEPT when a fresh CLEAN verdict (valid, not
 * wrongArticle/wrongProduction/film-TV) covers the same verdict window: that verdict read this
 * text and cleared it, so an older collector reason must not re-exclude it.
 */
function shouldPromoteViaStaleCvReasonFallback(data) {
  if (!data || data.wrongShow === true || !data.wrongShowReason) return false;
  if (!/wrong|different|not a review|not the|Minerva|Chichester/i.test(data.wrongShowReason)) return false;
  const cv = data.contentVerification;
  const clean = !!cv && cv.isValid !== false && !cv.wrongArticle && !cv.wrongProduction && !cv.isFilmTv;
  if (clean && cvSameVerdictWindow(data)) return false;
  return true;
}

/**
 * Self-heal a stale CV-promoted wrongShow flag (BRO-168).
 *
 * Same one-directional bug as isStaleCvPromotedWrongProduction above, but for
 * wrongShow: rebuild-all-reviews.js's CV-promotion pass sets data.wrongShow=true
 * and stamps data.contentVerificationPromoted from a contentVerification
 * snapshot, but a LATER re-verification that overwrites contentVerification in
 * place to affirm isValid:true/wrongArticle:false/wrongProduction:false never
 * clears the top-level flag. Found via task #1021 (girl-interrupted-off-
 * broadway-2026 talkinbroadway--unknown.json: wrongShow=true +
 * contentVerificationPromoted while its own contentVerification block already
 * said isValid:true). A corpus scan (scripts/audit-self-contradictory-clears.js
 * — SELF_CLEAR_PAIRS #1022 in flag-contradiction.js already DETECTS this pair)
 * found ~23 files stuck this way, including NYT, Variety and WSJ reviews.
 *
 * PROVENANCE GATE differs from the wrongProduction sibling: that predicate
 * gates on wrongProductionReason's "CV-promoted:" prefix, but wrongShow
 * promotion does not reliably stamp wrongShowReason (the girl-interrupted file
 * above had none) — every wrongShow-promotion code path DOES stamp
 * contentVerificationPromoted, so that is the reliable provenance marker here.
 * CAVEAT: contentVerificationPromoted is shared across flag families (the same
 * stamp covers a wrongProduction promotion in the same rebuild code block), so
 * in principle a file could carry wrongShow=true from an unrelated writer
 * (cross-attribution/URL-collision audits, manual classification) alongside a
 * stale contentVerificationPromoted left over from an unrelated wrongProduction
 * promotion earlier in its history. Not observed in the current corpus, but the
 * CV re-affirmation check below (isValid/wrongArticle/wrongProduction/isFilmTv
 * all clean at HIGH confidence) is what keeps a false match from doing harm:
 * it only fires when the review's OWN current text is affirmatively fine.
 *
 * NO ensemble-score corroboration requirement, unlike the wrongProduction
 * sibling. wrongShow=true excludes a review from scoring entirely, so
 * wrongShow-flagged files never accumulate an llmScore — requiring
 * hasHighConfidenceLlmScore here would be a vacuous gate that can never pass
 * (verified empirically: 0 of the 23-file corpus carry an llmScore).
 *
 * This is the single strict gate for BOTH the rebuild-loop self-heal AND the
 * flag-contradiction.js --fix dispatch (demoteStaleWrongShowPromotion) — the
 * latter must call this directly rather than keeping its own looser predicate,
 * so the two paths can never drift to different evidentiary bars for the same
 * mutation (BRO-168 second-opinion review finding).
 *
 * @param {object} data - Review-text JSON
 * @param {boolean} cvIsStale - true when fullText was fetched/changed after the
 *   contentVerification ran. Callers inside the rebuild loop pass their
 *   already-computed value; other callers can use computeCvIsStale(data).
 * @returns {boolean} true when the stale CV-promoted wrongShow flag should be cleared
 */
function isStaleCvPromotedWrongShow(data, cvIsStale) {
  if (!data || data.wrongShow !== true) return false;
  if (cvIsStale) return false;
  // BRO-6474: an older clean CV verdict must not undo an approved wrong-show
  // correction. Bound approvals expire when the article content changes.
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'wrongShow')) return false;

  // Provenance gate, part 1: contentVerificationPromoted must be present.
  if (!data.contentVerificationPromoted) return false;

  // Provenance gate, part 2 (Codex adversarial review, 2026-08-14 — the
  // original part-1-only gate was a real bug, not just a documented risk).
  // contentVerificationPromoted is a SHARED, flag-unscoped stamp: the exact
  // same template string is written by wrongProduction, wrongShow,
  // isNonReview, AND film/TV promotions alike (rebuild-all-reviews.js
  // ~2506/2552/1780/1851), so its mere presence does NOT prove it explains why
  // wrongShow is CURRENTLY true. A live corpus scan found 500 files where
  // wrongShow=true was set by an entirely unrelated writer — audit-cross-
  // show-url-collisions.js, classify-wrong-show.js's LLM classifier, or the
  // collect-review-texts.js collector — while a stale contentVerification
  // Promoted stamp from an EARLIER, unrelated promotion event on the same
  // file sat untouched (those writers overwrite/preserve wrongShowReason but
  // never clear the old breadcrumb). Left as part 1 alone, the self-heal would
  // clear a correctly-set, CV-unrelated wrongShow flag purely because of that
  // leftover stamp.
  //
  // Fix: require wrongShowReason, when present, to itself be CV-promotion
  // language. Absent is fine — the girl-interrupted-off-broadway-2026 real
  // case (task #1021) that motivated this predicate has no wrongShowReason at
  // all. This deliberately also declines the wrongShowReason-FALLBACK
  // promotion path (rebuild-all-reviews.js:2563-2578, whose
  // contentVerificationPromoted reads "...fallback (stale cv)") — that path's
  // wrongShowReason is whatever pre-existing text (often the collector's own
  // words) triggered it, which is exactly as ambiguous as the bug just found,
  // so it stays on the slower audit/manual path rather than risk the same
  // false-clear.
  const reason = data.wrongShowReason;
  if (reason != null && !/^CV-promoted:|^CV-promoted \(film\/TV\):/.test(String(reason))) return false;

  // Never re-touch a human/manual decision (and avoid no-op churn).
  if (wrongShowCleared(data)) return false;

  // The current authoritative CV must affirm this IS a valid review of the
  // right show, at HIGH confidence — mirrors isStaleCvPromotedWrongProduction's
  // "the clear path must be at least as strict as the promote path" rule (the
  // promotion itself fires at medium confidence; demotion requires high).
  const cv = data.contentVerification;
  if (!cv) return false;
  if (cv.isValid !== true) return false;
  if (cv.wrongArticle === true) return false;
  if (cv.wrongProduction === true) return false;
  if (cv.isFilmTv === true) return false;
  if (cv.confidence !== 'high') return false;

  return true;
}

/**
 * BRO-10208: the non-review sibling of isStaleCvPromotedWrongShow. A CV
 * promotion set isNonReview / rejectionReason='not_a_review', then a later
 * verification overwrote contentVerification to say "this is a review", and
 * nothing cleared the flag. No ensemble score is required: the scorer skips a
 * flagged file, so it could never accumulate one.
 *
 * Only for flags a CV promotion wrote. A person's mark, the ensemble's own
 * rejection (rejectedAt / consensus), a publisher tag, a refused re-check
 * (cv.clearRefusal) and any other exclusion flag all keep it. The clean verdict
 * must have read the exact window now on file (contentHash match).
 *
 * @param {object} data - Review-text JSON
 * @returns {boolean} true when the stale CV-promoted non-review flag should be cleared
 */
function isStaleCvPromotedNonReview(data) {
  if (!data || (data.isNonReview !== true && data.rejectionReason !== 'not_a_review')) return false;
  if (!/^CV-promoted \(not a review\):/.test(String(data.isNonReviewReason || ''))) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'isNonReview')) return false; // BRO-7155
  if (data.manualReviewedBy || data.manualNonReviewSet === true || data.manualNonReviewBy
    || data.nonReviewOverride || data._locked === true || data.manualContentTier) return false;
  if (require('./guardian-publication').isPublisherTaggedNonReview(data)) return false;
  // classify-non-reviews.js flags without a reason and a later CV pre-pass fills the empty field with its own
  // prefix, so the prefix alone would let this clear the classifier's independent verdict.
  if (data.nonReviewClassifiedBy) return false;
  // Human assertions that this is NOT a review. Not flagged-miss-basis's broad helper: it also counts a person's
  // wrong-production fields, which say nothing against the piece being a review.
  if (require('./stale-automated-text-verdict').isHumanRejecter(data.rejectedBy) || data.isNotReview === true
    || data.isNonReviewManual === true || /^(manual|human)/i.test(String(data.nonReviewMethod || ''))) return false;
  // A corrected url awaiting its refetch: the body and its verdict still describe the old page.
  if (data.needsRefetch === true || require('./wrong-production-autoclear').isTextStaleRelativeToUrlRewrite(data)) return false;
  if (data.rejectedAt || (data.rejectionReason && data.rejectionReason !== 'not_a_review')) return false;
  if (require('./wrong-production-autoclear').hasEnsembleConsensus(data, 'not_a_review')) return false;
  if (data.wrongShow === true || data.wrongProduction === true || data.isRoundupArticle === true) return false;
  const cv = data.contentVerification;
  if (!cv || cv.clearRefusal) return false;
  if (cv.isValid !== true || cv.wrongArticle !== false || cv.wrongProduction !== false || cv.isFilmTv === true) return false;
  if (cv.confidence !== 'high' || cv.articleType !== 'review' || (cv.articleTypeConfidence || 'high') !== 'high') return false;
  return !computeCvIsStale(data) && cvSameVerdictWindow(data);
}

/**
 * BRO-6716 (class B): a CV "not a review" verdict (preview, interview,
 * feature) that an older rebuild filed under wrongShow. The current
 * promotion code routes a pure wrongArticle verdict to the isNonReview family
 * (cvWrongArticleFamily === 'nonReview', #651/BRO-4429) and never to wrongShow.
 * The leftover wrongShow flag is wrong-family: it blocks the BRO-6225
 * partial-window rescore (needsRescoreForCvPartialWindow ends in isScoreable)
 * and keeps the review off the site even after the ensemble reads the whole
 * text and calls it a review. Clearing it lets the normal isNonReview
 * promotion and its advisory exceptions (isCvPartialWindowAdvisory) decide.
 *
 * Only clears what a CV promotion wrote: the reason must be the plain
 * `CV-promoted: ` form, with no wrongShowNote and no humanReviewedWrongShow, and the URL
 * must not also be filed under another show (that is a real wrong-show signal
 * from the URL-collision audit).
 *
 * Rebuild-only on purpose: flag-contradiction.js's demoteStaleWrongShowPromotion
 * writes wrongShowOverride, a permanent human-equivalent bypass. This heal sets
 * only the wrongShowSelfHealed marker, so a later CV wrongShow-family verdict
 * can still re-flag the file.
 *
 * @param {object} data - Review-text JSON
 * @param {{cvIsStale?: boolean, urlFiledUnderOtherShow?: boolean}} [ctx]
 * @returns {boolean} true when the mis-family wrongShow flag should be cleared
 */
function isMisFamilyCvPromotedWrongShow(data, { cvIsStale = false, urlFiledUnderOtherShow = false } = {}) {
  if (!data || data.wrongShow !== true) return false;
  if (require('./wrong-production-autoclear').isWrongShowHeld(data)) return false; // BRO-7155: an approved wrongShow is a person's verdict
  if (cvIsStale || urlFiledUnderOtherShow) return false;
  if (!/^CV-promoted: /.test(String(data.wrongShowReason || ''))) return false;
  // A person's clear (wrongShowCleared) is NOT a bar here, unlike BRO-168: it
  // agrees with this heal, and the corpus has files a person cleared that a
  // later CV promotion re-flagged (titanique-2026 theatermania).
  if (data.wrongShowNote || data.humanReviewedWrongShow === true) return false;
  const cv = data.contentVerification;
  if (cvWrongArticleFamily(cv) !== 'nonReview') return false;
  if (cv.isFilmTv === true) return false;
  return true;
}

// URL shapes that are never one review: site search, draft previews, archive
// listings. A "Generic homepage URL" flag on these stays.
const NON_ARTICLE_URL_RE = /[?&](?:s|preview|preview_id)=|\/(?:search|tag|tags|category|author|page)\//i;

/**
 * BRO-6716 (class C): a wrongShow flag whose reason says "Generic homepage URL"
 * on a URL that points at one article (a path, or an article id such as
 * Lighting & Sound America's story.asp?ID=). No current code writes this
 * reason; it is a legacy collector verdict that excluded real reviews.
 *
 * The flag clears only with positive evidence the file is this show's review:
 * its own text (500+ chars) names the show, or an aggregator listed it with an
 * excerpt on this show's page (Show Score, DTLI, any round-up). A root
 * homepage, a search page or a draft preview keeps the flag.
 *
 * @param {object} data - Review-text JSON
 * @param {object} show - shows.json entry for the folder the file sits in
 * @param {{urlFiledUnderOtherShow?: boolean}} [ctx]
 * @returns {boolean}
 */
function isStaleGenericHomepageWrongShow(data, show, { urlFiledUnderOtherShow = false } = {}) {
  if (!data || data.wrongShow !== true || urlFiledUnderOtherShow) return false;
  if (require('./wrong-production-autoclear').isWrongShowHeld(data)) return false; // BRO-7155: an approved wrongShow is a person's verdict
  if (!/^Generic homepage URL/i.test(String(data.wrongShowReason || ''))) return false;
  if (data.wrongShowNote || data.humanReviewedWrongShow === true) return false;
  let u;
  try { u = new URL(String(data.url || '')); } catch (_) { return false; }
  if (NON_ARTICLE_URL_RE.test(u.pathname + u.search)) return false;
  const deepPath = u.pathname.replace(/\/+$/, '').length > 1;
  const articleId = /[?&](?:id|p|article|story)=\w/i.test(u.search);
  if (!deepPath && !articleId) return false;
  const text = typeof data.fullText === 'string' ? data.fullText : '';
  if (text.length >= 500) return findShowKeywordInText(text, buildShowKeywordSet(show)) != null;
  const excerpt = require('./aggregator-excerpt-labels').getAggregatorExcerpts(data)
    .find((x) => typeof x === 'string' && x.trim().length >= 80);
  return Boolean(excerpt);
}

/**
 * BRO-6716 (class C2): a wrongShow flag from the one-off 2026 bulk remediation,
 * whose reason reads `CV-promoted (bulk-remediation): Show title "X" not found
 * in content`. No current code writes it. Of the 17 such files (2026-11-01),
 * the two 2026 Romeo and Juliet reviews from London Theatre name the show in
 * full and sit inside its run; the flag on them is simply false.
 *
 * Clears only when the stated reason is falsified and the review is this run's:
 * the body (500+ chars) contains the full show title as a phrase in its first
 * 1,500 chars (the keyword
 * matcher accepts one common word such as "music", which would clear a Daily
 * Mail news story) and publishDate falls inside the show's own production
 * window. A rejection or person's note keeps the flag; a wrongProduction flag
 * on the same file is untouched and still excludes it.
 *
 * @param {object} data - Review-text JSON
 * @param {object} show - shows.json entry for the folder the file sits in
 * @param {{urlFiledUnderOtherShow?: boolean}} [ctx]
 * @returns {boolean}
 */
function isStaleBulkTitleWrongShow(data, show, { urlFiledUnderOtherShow = false } = {}) {
  if (!data || data.wrongShow !== true || urlFiledUnderOtherShow || !show || !show.title) return false;
  if (!/^CV-promoted \(bulk-remediation\): Show title ".*" not found in content/.test(String(data.wrongShowReason || ''))) return false;
  if (data.wrongShowNote || data.humanReviewedWrongShow === true) return false;
  if (data.rejectedAt || data.rejectionReason) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'wrongShow')) return false;
  const text = typeof data.fullText === 'string' ? data.fullText : '';
  if (text.length < 500) return false;
  // In the opening, where a review names its subject: a "Related:" link further down does not count.
  if (!require('./title-phrase').containsTitlePhrase(text, show.title, { within: 1500 })) return false;
  return isReviewWithinOwnProductionWindow(show, data.publishDate || null);
}

/**
 * BRO-6225: a "not a review" verdict the content verifier formed on the head
 * of a longer article (isCvVerdictFromPartialWindow). Rebuild treats it as
 * advisory (BRO-4429) and does not promote it, but explainExclusion still
 * excluded it outright (cvWrongArticleHighConfidence), with the isNonReview
 * flag and rejectionReason earlier promotions wrote. Promotions made while
 * the collector had parked the body in wrongFullText measured an empty
 * fullText, so they were never treated as advisory at all.
 *
 * The ensemble reads the whole text, so such a file is scoreable
 * (opts.forScoring), and it counts once the ensemble has scored it. The
 * ensemble's own not_a_review call sets rejectedAt, which still excludes.
 * An isNonReview flag only gives way when the CV promotion set it; a person's
 * or a classifier's flag is independent evidence.
 */
function isCvPartialWindowAdvisory(data, opts) {
  if (!data || data.rejectedAt) return false;
  if (data.manualReviewedBy || data.manualNonReviewSet === true || data.manualNonReviewBy) return false;
  if (data.isNonReview === true && !/^CV-promoted \(not a review\):/.test(String(data.isNonReviewReason || ''))) return false;
  if (data.rejectionReason && data.rejectionReason !== 'not_a_review') return false;
  // Live text only: a body parked in wrongFullText is not what the scorer
  // would read, so a parked file stays excluded until its body is restored.
  // lazy: content-verifier requires this module
  if (!require('./content-verifier').isCvVerdictFromPartialWindow(data.contentVerification, data.fullText)) return false;
  return !!(opts && opts.forScoring) || ensembleScoredSinceCv(data);
}

/**
 * The ensemble scored this file, with confidence, at or after the stored CV
 * verdict, so it read the text the verdict was about. An older score can be
 * of a page the file no longer holds (BRO-6225: a Daily Mail review whose
 * fullText was later replaced by a news story kept its 19).
 */
function ensembleScoredSinceCv(data) {
  if (!hasHighConfidenceLlmScore(data)) return false;
  const scored = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
  const verified = Date.parse((data.contentVerification && data.contentVerification.verifiedAt) || '');
  return Number.isFinite(scored) && Number.isFinite(verified) && scored >= verified;
}

/**
 * BRO-7331: an ensemble score written at or after the fresh CV, at ANY confidence.
 * A truncated-but-clearly-praising review gets confidence 'low' from the ensemble
 * though all models agree it is a review; a not_a_review verdict is handled by the
 * rejection guards, so for a url-corrected re-verified file the fresh score itself
 * is the signal that the scorer has read the corrected page.
 */
function freshEnsembleScoreSinceCv(data) {
  if (!data || !data.llmScore || !data.ensembleData) return false;
  const scored = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
  const verified = Date.parse((data.contentVerification && data.contentVerification.verifiedAt) || '');
  return Number.isFinite(scored) && Number.isFinite(verified) && scored >= verified;
}

/**
 * BRO-7331: a url-corrected, re-verified review whose only score is OLDER than
 * the fresh CV (a low-confidence or stale-page score). The scorer's unscored
 * pass skips any file holding an llmScore, so without this the release in
 * isNonReviewDemotedByFreshCV never gets the fresh ensemble score it waits for.
 * Selected once per CV: after a rescore the score is not older than the CV, so
 * a low-confidence result cannot re-queue the file every run.
 */
function isUrlCorrectedAwaitingFreshScore(data) {
  if (!data || !data.llmScore || !isUrlCorrectedReverifiedReview(data)) return false;
  // Narrow to the stuck class: a CV-promoted isNonReview that still holds a stale score.
  // Ordinary corrected-url reviews are not re-queued (would be a mass unguarded rescore).
  if (data.isNonReview !== true || !data.contentVerificationPromoted) return false;
  if (data._locked || data.humanReviewScore != null) return false;
  if (ensembleScoredSinceCv(data)) return false;
  const scored = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
  const verified = Date.parse((data.contentVerification && data.contentVerification.verifiedAt) || '');
  return Number.isFinite(scored) && Number.isFinite(verified) && scored < verified;
}

/**
 * BRO-6745: a CV "not a review" verdict that describes a body the file no
 * longer holds (refetch after the verdict, or contentHash != current fullText)
 * is not evidence about the stored text, and a confident ensemble score of the
 * stored text outranks it. Rebuild already refuses to promote on such a verdict;
 * this keeps an already-set label / the cvWrongArticleHighConfidence rule from
 * outliving it. Never for a person's or classifier's flag (callers gate that).
 * Without an ensemble score the verdict keeps excluding until a re-check
 * (reverify-stale-cv-promoted.js --cv-promoted-nonreview) re-reads the body.
 */
function isStaleCvNonReviewVerdictOverruled(data) {
  if (!data || data.rejectedAt) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'isNonReview')) return false; // BRO-7155
  if (data.manualReviewedBy || data.manualNonReviewSet === true || data.manualNonReviewBy
    || data.nonReviewOverride || data._locked === true || data.manualContentTier
    || /^manual \(not a review\)/i.test(String(data.isNonReviewReason || ''))) return false;
  const cv = data.contentVerification;
  if (!cv || cv.wrongArticle !== true) return false;
  // Only the "not a review" family: a "review of a different show" verdict is stable across a refetch
  // (same URL, same wrong page), which is why rebuild keeps trustWrongArticleDespiteStale for it.
  if (cvWrongArticleFamily(cv) !== 'nonReview' || hasStrongDifferentShowSignal(cv.issues, cv.reasoning)) return false;
  if (!computeCvIsStale(data) || !hasHighConfidenceLlmScore(data)) return false;
  // The score must be of the body the file holds: one made before the last refetch or before the verdict
  // read a different page (ensembleScoredSinceCv's reasoning, BRO-6225). An undated score proves nothing.
  const scored = Date.parse((data.llmMetadata && data.llmMetadata.scoredAt) || '');
  if (!Number.isFinite(scored)) return false;
  const fetched = Date.parse(data.textFetchedAt || '');
  if (Number.isFinite(fetched) && scored < fetched) return false;
  const verified = Date.parse(cv.verifiedAt || '');
  if (Number.isFinite(verified) && scored < verified) return false;
  return true;
}

/**
 * BRO-7331: the stale CV-promoted isNonReview that outlived a url correction.
 * The promotion read the OLD url's page; the url was then corrected, the
 * corrected page refetched and a fresh CV read exactly that body as a review.
 * isNonReviewDemotedByFreshCV wants an ensemble score for this provenance, but
 * the scorer skips flagged files, so the score can never come (BRO-7326
 * Daily Beast frankie had to be cleared by hand). Narrow on purpose: needs a
 * recorded url correction, a CV whose contentHash matches the stored body,
 * a real body (>= 300 words, live in fullText, not parked in wrongFullText),
 * no other exclusion flag, and no unanimous ensemble not-a-review rejection.
 * Self-contained: checks the CV is a high-confidence valid review itself (callers differ).
 * Release is scoring-only until an ensemble score newer than the CV exists (see the caller).
 * @param {object} data
 * @returns {boolean}
 */
function isUrlCorrectedReverifiedReview(data) {
  // Some writers stamp urlCorrectedFrom with the NEW url (Totoro visit-london); previousUrl then holds the old one.
  if (!data || ![data.urlCorrectedFrom, data.previousUrl].some(u => typeof u === 'string' && u && u !== data.url)) return false;
  const cv = data.contentVerification;
  if (!cv || cv.wrongProduction === true || cv.isFilmTv === true) return false;
  if (cv.articleType !== 'review' || cv.isValid === false || cv.wrongArticle === true || cv.clearRefusal) return false;
  if ((cv.articleTypeConfidence || cv.confidence) !== 'high') return false;
  if (data.wrongShow === true || data.wrongProduction === true || data.isRoundupArticle === true) return false;
  if (data.rejectionReason && data.rejectionReason !== 'not_a_review') return false;
  // The body must come from the corrected url: a pending refetch, or text fetched before the rewrite, is still the OLD page
  // and a CV on it would be CV against CV (second-opinion finding).
  if (data.needsRefetch === true || data.rejectedAt) return false;
  const wpa = require('./wrong-production-autoclear');
  if (wpa.isTextStaleRelativeToUrlRewrite(data) || wpa.hasEnsembleConsensus(data, 'not_a_review')) return false;
  const body = typeof data.fullText === 'string' ? data.fullText : '';
  if (body.split(/\s+/).filter(Boolean).length < 300) return false;
  // lazy: content-verifier requires this module
  if (!cv.contentHash || cv.contentHash !== require('./content-verifier').contentHash(body)) return false;
  return true;
}

/**
 * Demote a stale isNonReview flag when a NEWER, high-confidence
 * contentVerification pass affirms the article IS a review — the Telegraph
 * class (task #1255, Notion 3b9637c5). isNonReview is set almost entirely by
 * classify-non-reviews.js's gemini classifier (memory/feedback_llm_verifier_
 * hallucinates.md documents gemini as the unreliable one of the ensemble) or,
 * on a corpus subset, by rebuild-all-reviews.js's own CV-promotion pre-pass
 * reading an OLDER contentVerification snapshot. Either way, a LATER full-text
 * CV pass (usually claude-haiku/openai from collect-review-texts.js) can rule
 * articleType='review' at high confidence on a re-fetch, but the one-
 * directional flag never gets re-examined and the review stays silently
 * excluded forever.
 *
 * Unlike isStaleCvPromotedWrongProduction above, this is NOT a self-heal
 * mutation gated by caller-computed cvIsStale — it's a pure read-time
 * reclassification: it changes only the includability verdict, never writes
 * isNonReview back to disk, so no PROTECTED_FIELDS / CLEAR_BREADCRUMBS entry
 * is needed — nothing new is written that a push-time restore could
 * resurrect.
 *
 * PROVENANCE SPLITS INTO TWO FAMILIES, handled differently (ship-check
 * finding, 2026-08-11):
 *   - Classifier-set (gemini, most of the corpus hits): classify-non-
 *     reviews.js stamps classifiedAt, so freshness is provable — a CV newer
 *     than classifiedAt (or a flag with literally no classifiedAt at all,
 *     i.e. zero provenance either way) demotes on recency+confidence alone.
 *   - CV-promoted (isNonReviewReason starts "CV-promoted (not a review):",
 *     rebuild-all-reviews.js ~line 1769/1870): the promotion code never
 *     stamps a timestamp, so there is no classifiedAt to compare — but
 *     unlike the classifier case this ISN'T "no provenance," it's "provenance
 *     is CV itself," and contentVerification is a single overwritable field:
 *     the CURRENT block may be a later, unrelated re-verify with no relation
 *     to the one that justified the promotion. Treating "no classifiedAt" as
 *     a default win here would let one CV pass silently overrule a different
 *     CV pass with zero corroboration — the exact CV-vs-CV disagreement
 *     isStaleCvPromotedWrongProduction requires hasHighConfidenceLlmScore to
 *     guard against (its docstring's Titus/misfiled-Hamlet case, ~line 1420).
 *     This family therefore requires that same independent corroboration.
 *
 * Additional freshness check: the CV must not be stale against the file's
 * own current text (cv.verifiedAt >= data.textFetchedAt, when textFetchedAt
 * is known) — otherwise the CV verdict describes text that has since been
 * replaced.
 *
 * @param {object} data - Review-text JSON
 * @returns {boolean} true when the isNonReview flag should be ignored
 */
function isNonReviewDemotedByFreshCV(data, opts) {
  if (!data || data.isNonReview !== true) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'isNonReview')) return false; // BRO-7155
  // A human/monitor-set flag is never demoted: the freshness checks below only
  // make sense for LLM/CV-set flags (BRO-3415, a forum thread stayed scored).
  if (data.manualReviewedBy || data.manualNonReviewSet === true || data.manualNonReviewBy
    || (typeof data.isNonReviewReason === 'string'
      && /^manual \(not a review\)/i.test(data.isNonReviewReason))) return false;
  // BRO-7593: the publisher's own tag (Guardian tone/features etc.) is not an LLM verdict;
  // a CV pass that read a feature's adjectives as a review must not overrule it.
  if (require('./guardian-publication').isPublisherTaggedNonReview(data)) return false;
  const cv = data.contentVerification;
  if (!cv) return soloVerdictHeld(data, 'nonReview').held; // BRO-7050: no CV record, a lone classifier verdict can still be held
  const isCvPromotedProvenance = typeof data.isNonReviewReason === 'string'
    && /^CV-promoted \(not a review\):/.test(data.isNonReviewReason);
  if (isCvPartialWindowAdvisory(data)) return true;
  // BRO-6745: a CV "not a review" label that describes a body since replaced (refetch after the verdict,
  // or contentHash no longer matches fullText) is not evidence about the stored text. Rebuild already
  // refuses to PROMOTE on such a verdict; this stops an already-set label outliving it. Same
  // independent-corroboration bar as the other CV-promoted branch below (a confident ensemble score).
  // Without one the label stays and reverify-stale-cv-promoted.js --cv-promoted-nonreview re-checks the body.
  if (isCvPromotedProvenance && isStaleCvNonReviewVerdictOverruled(data)) return true;
  // BRO-6745: reverify-stale-cv-promoted.js stores a clean verdict even when a clear guard
  // refused it (a roundup or interview whose booleans said clean). That verdict must not
  // overrule the label here either, or the refusal only stops the script, not the rebuild.
  if (cv.clearRefusal) return false;
  // BRO-8954: promotion refuses a not-a-review verdict formed on cut-off text (BRO-8581), but
  // labels written before that guard outlived it. A CV-promoted label whose verdict was formed on
  // truncated input is non-conclusive: a confident ensemble score (any text source) outranks it.
  if (isCvPromotedProvenance && cv.wrongArticle === true && cv.wrongProduction !== true
      && cvVerdictInputTruncated(cv, data, { stampsOnly: true })
      // Scoring-only release when no score exists yet: the scorer skips a flagged file, so without
      // this a never-scored label could not be corroborated; rebuild still needs the real score.
      // Only partially fetched bodies (truncated/excerpt): a stub/invalid tier is a genuinely thin non-review.
      && ((hasHighConfidenceLlmScore(data) && freshEnsembleScoreSinceCv(data))
        || (!!(opts && opts.forScoring) && !['stub', 'invalid'].includes(data.contentTier)))) return true;
  // BRO-7050: a lone automated classifier verdict on an aggregator-listed / full-text-scored review is advisory.
  if (soloVerdictHeld(data, 'nonReview').held) return true;
  if (cv.articleType !== 'review') return false;
  if (cv.isValid === false) return false;
  if (cv.wrongArticle === true) return false;
  const cvConfidence = cv.articleTypeConfidence || cv.confidence;
  if (cvConfidence !== 'high') return false;
  if (!cv.verifiedAt) return false;
  const cvTime = Date.parse(cv.verifiedAt);
  if (Number.isNaN(cvTime)) return false;

  if (data.textFetchedAt) {
    const fetchedAt = Date.parse(data.textFetchedAt);
    if (!Number.isNaN(fetchedAt) && fetchedAt > cvTime) return false;
  }

  if (isCvPromotedProvenance) {
    // No classifiedAt exists for this family — require independent
    // corroboration instead of trusting recency we can't prove.
    // BRO-7331: a score can never arrive for a flagged file (the scorer skips
    // it), so a corrected-url refetch re-verified as a review is corroboration
    // enough to let the scorer read it; its score then stands on its own.
    // Scoring-only until the ensemble has scored the corrected page: an older (or low-confidence) score belongs to the
    // old url's page and must not reach rebuild (ship-check finding, rolling-thunder theater-life).
    return hasHighConfidenceLlmScore(data)
      || (isUrlCorrectedReverifiedReview(data) && (!!(opts && opts.forScoring) || freshEnsembleScoreSinceCv(data)));
  }

  if (data.classifiedAt) {
    const flagTime = Date.parse(data.classifiedAt);
    if (!Number.isNaN(flagTime) && flagTime >= cvTime) return false;
  }

  return true;
}

/**
 * Detect a stale suspectedMisattribution flag — a flag that the current
 * critic-registry would no longer set on this file.
 *
 * Background (Notion 34e637c5-416f-81b8): suspectedMisattribution is set by
 * Guard G in scripts/lib/review-file-writer.js when a non-freelancer critic
 * publishes at an outletId outside their knownOutlets. The check is gated by
 * `entry && !entry.isFreelancer && knownOutlets.length > 0` — if any of those
 * is false today, Guard G would no longer fire on the same file.
 *
 * The registry is regenerated nightly by scripts/audit-critic-outlets.js from
 * the current corpus, so knownOutlets expands over time as critics accumulate
 * reviews at additional outlets. Files flagged in earlier passes carry the
 * exclusion forever, even after the registry has caught up.
 *
 * Whitelist by registry-state-today, mirroring the exact preconditions of
 * Guard G:
 *   - critic is no longer in registry (entry undefined → guard short-circuits)
 *   - critic is now classified as freelancer (guard skips)
 *   - outletId is now in knownOutlets (guard passes)
 *
 * Slug + outlet contract: predicate uses the SAME normalization functions as
 * Guard G (normalizeCritic — strips honorifics + applies CRITIC_ALIASES) and
 * the same outlet canonicalization that audit-critic-outlets.js writes into
 * knownOutlets (normalizeOutlet). Without this, an aliased critic name or a
 * pre-canonical outletId would mis-look-up the registry and silently un-flag
 * real misattributions (caught in /ship-check 2026-04-26).
 *
 * Empty-registry fail-safe: if the registry is empty (broken symlink, missing
 * file), the predicate returns false on every flagged file — preserves the
 * existing flag rather than blanket-clearing the entire corpus when it cannot
 * prove anything. getCriticRegistry() also logs a warning on load failure.
 *
 * @param {Object} data - Review-text record
 * @param {Object|undefined} registry - critic-registry critics map (slug → entry).
 *   Pass `getCriticRegistry()` from this file. Empty/null/undefined registry
 *   makes the predicate return false everywhere.
 */
function isLikelyStaleSuspectedMisattribution(data, registry) {
  if (!data || data.suspectedMisattribution !== true) return false;
  if (require('./approved-fix-flag').hasApprovedFlag(data, 'suspectedMisattribution')) return false; // BRO-7155
  if (!registry || typeof registry !== 'object') return false;
  if (require('./critic-registry-reads').isEmpty(registry)) return false; // Empty-registry fail-safe (tracked 'nonempty' on a view, BRO-8543).
  const criticName = (data.criticName || '').trim();
  const outletId = (data.outletId || '').trim();
  if (!criticName || !outletId || criticName === 'Unknown' || outletId === 'unknown') return false;
  // Lazy require to avoid load-time cycles; matches the file's pattern (lines 294, 323).
  const { normalizeCritic, normalizeOutlet } = require('./review-normalization');
  // Use Guard G's exact normalization (review-file-writer.js:261) — handles
  // honorific prefix stripping (CSA./MR./MS./DR.) and CRITIC_ALIASES canonicalization.
  const slug = normalizeCritic(criticName);
  if (!slug || slug === 'unknown') return false;
  const entry = registry[slug];
  if (!entry) return true; // Critic dropped from registry — Guard G would short-circuit.
  if (entry.isFreelancer === true) return true; // Freelancer — Guard G skips.
  const knownOutlets = entry.knownOutlets || [];
  if (knownOutlets.length === 0) return true; // No knownOutlets — Guard G's `length > 0` check fails.
  // Compare canonical outletId — audit-critic-outlets.js writes normalizeOutlet
  // values into knownOutlets, so a pre-canonical outletId on the file must be
  // canonicalized for the includes() check to be meaningful. Also check raw
  // outletId for backwards compatibility with any legacy registry rows.
  const canonicalOutlet = normalizeOutlet(outletId);
  if (knownOutlets.includes(canonicalOutlet) || knownOutlets.includes(outletId)) return true;
  return false;
}

/**
 * Lazy-load critic-registry from disk for use in pure-flag exclusion gates.
 * Cached at module scope; call _resetCriticRegistryCache() in tests if needed.
 *
 * On read failure (missing file, broken symlink, parse error), logs a warning
 * once and returns an empty object. The predicate treats empty registry as
 * "cannot prove staleness" — a missing/corrupt registry must NOT silently
 * un-flag the corpus (would be the inverse of the bug we're fixing).
 */
let _criticRegistryCache = null;
let _criticRegistryWarned = false;
function getCriticRegistry() {
  if (_criticRegistryCache !== null) return _criticRegistryCache;
  // Tracked affiliation view (BRO-8543): isLikelyStaleSuspectedMisattribution reads only
  // knownOutlets/isFreelancer, so review-count churn in the registry never rebuilds its shows.
  const reads = require('./critic-registry-reads');
  const raw = reads.rawRegistry();
  if (!_criticRegistryWarned && (!raw || Object.keys(reads.rawCritics()).length === 0)) {
    console.warn(raw ? '  ⚠️  critic-registry loaded but empty — stale-misattribution gate disabled'
      : '  ⚠️  critic-registry load failed — stale-misattribution gate disabled');
    _criticRegistryWarned = true;
  }
  _criticRegistryCache = reads.affiliationView();
  return _criticRegistryCache;
}

function _resetCriticRegistryCache() {
  _criticRegistryCache = null;
  require('./critic-registry-reads').clearRegistryCache();
  _criticRegistryWarned = false;
}

/**
 * Detect URL/venue mismatches that suggest wrong production.
 * Checks if the review URL mentions a different venue than expected.
 *
 * @param {string} url - Review URL
 * @param {string} showVenue - Expected venue from shows.json
 * @param {string} showCategory - Show category (west-end, broadway, etc.)
 * @returns {{ isMismatch: boolean, reason?: string }}
 */
function isVenueMismatch(url, showVenue, showCategory) {
  if (!url || !showVenue) return { isMismatch: false };

  // Only check WE shows — Broadway venue matching is different
  if (showCategory !== 'west-end' && showCategory !== 'off-west-end') return { isMismatch: false };

  // Strip hostname so we only match URL path (avoids false positives from domain names)
  const urlPath = url.replace(/https?:\/\/[^/]+/, '').toLowerCase();

  // Each entry: [urlPattern, venueName, venueMatchPattern]
  // urlPattern matches the URL path; venueMatchPattern matches the show's actual venue.
  // If the URL matches but the venue does NOT match, it's a mismatch.
  const VENUE_CHECKS = [
    [/national-theatre|(?:^|[-/])dorfman(?:[-/]|$)|(?:^|[-/])lyttelton(?:[-/]|$)|(?:^|[-/])olivier-theatre/, 'National Theatre', /national theatre|dorfman|lyttelton|olivier theatre/i],
    [/chichester-festival|chichester-theatre/, 'Chichester Festival Theatre', /chichester/i],
    [/menier-chocolate/, 'Menier Chocolate Factory', /menier/i],
    [/donmar-warehouse/, 'Donmar Warehouse', /donmar/i],
    [/(?:^|[-/])almeida-theatre|[-/]almeida(?:[-/]|$)/, 'Almeida Theatre', /almeida/i],
    [/young-vic(?:[-/]|$)/, 'Young Vic', /young vic/i],
    [/(?:^|[-/])bridge-theatre/, 'Bridge Theatre', /bridge theatre/i],
    [/royal-court(?:-theatre)?/, 'Royal Court', /royal court/i],
    [/rose-theatre-kingston/, 'Rose Theatre Kingston', /rose theatre/i],
    [/waterloo-east/, 'Waterloo East Theatre', /waterloo east/i],
    [/hampstead-theatre/, 'Hampstead Theatre', /hampstead/i],
    [/bush-theatre/, 'Bush Theatre', /bush theatre/i],
  ];

  for (const [urlPattern, venueName, venueMatch] of VENUE_CHECKS) {
    if (urlPattern.test(urlPath)) {
      // Skip "bridge-theatre" matching "cambridge-theatre" (substring false positive)
      if (venueName === 'Bridge Theatre' && /cambridge/i.test(url)) continue;
      if (!venueMatch.test(showVenue)) {
        return { isMismatch: true, reason: 'URL mentions ' + venueName + ' but show venue is ' + showVenue };
      }
    }
  }

  return { isMismatch: false };
}

/**
 * Detect when a review URL's slug clearly names a different show than expected.
 * Catches cases where SERP discovery filed a review under the wrong show directory.
 *
 * @param {string} url - Review URL
 * @param {string} showTitle - Expected show title from shows.json
 * @returns {{ isMismatch: boolean, reason?: string, urlTitle?: string }}
 */
function isUrlTitleMismatch(url, showTitle) {
  if (!url || !showTitle) return { isMismatch: false };

  // Extract the likely show-title slug from the URL path
  // Common patterns: /review-TITLE-venue/, /TITLE-review/, /review/TITLE/
  const urlPath = url.replace(/https?:\/\/[^/]+/, '').toLowerCase();

  // Normalize show title to URL-slug form for comparison
  const titleSlug = showTitle.toLowerCase()
    .replace(/['\u2018\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

  // Extract key words from show title (3+ char, non-common)
  const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'review', 'theatre', 'theater', 'musical', 'play', 'london', 'broadway', 'west', 'end', 'new', 'york']);
  const titleWords = titleSlug.split('-').filter(w => w.length >= 3 && !STOP_WORDS.has(w));

  if (titleWords.length === 0) return { isMismatch: false };

  // Check if ANY significant title word appears in the URL path
  const matchCount = titleWords.filter(w => urlPath.includes(w)).length;
  const matchRate = matchCount / titleWords.length;

  // If zero title words match AND the URL path is long enough to contain a show name,
  // this is likely a wrong-show URL
  if (matchRate === 0 && urlPath.length > 30) {
    return { isMismatch: true, reason: 'URL contains none of the show title words (' + titleWords.join(', ') + ')' };
  }

  return { isMismatch: false };
}

/**
 * Like urlLooksLikeReview but ALSO accepts a match against the article title/H1.
 *
 * Critics often use creative review titles that don't repeat the show name in the URL —
 * Theater Pizzazz Ron Fassler's DoaS review URL is "hes-back-but-has-willy-loman-ever-left-us"
 * with no "death-of-a-salesman" in the URL slug. The strict urlLooksLikeReview rejected
 * the legit review on opening night.
 *
 * Resolution order:
 *   1. If options.trustedSource === true, accept (used by BWW Review Roundup extractor
 *      where the manual curation is the trusted signal).
 *   2. URL still has rejected patterns (/tag/, /author/, /ticket without /review): reject.
 *   3. URL slug matches the show title via urlLooksLikeReview: accept.
 *   4. articleTitle exists and contains enough title words: accept.
 *   5. Otherwise reject.
 *
 * @param {string} url - Review URL
 * @param {string} showTitle - Show title to match against
 * @param {string|null} articleTitle - Optional article H1 / og:title
 * @param {Object} [options]
 * @param {boolean} [options.trustedSource=false] - Bypass for trusted aggregators
 * @returns {boolean}
 *
 * Refs: memory/project_doas_opening_night_issues.md issue #6
 */
function urlOrTitleLooksLikeReview(url, showTitle, articleTitle, options = {}) {
  if (!url) return false;
  // 1. trustedSource bypass (BWW Roundup curation) — but still check URL is article-shaped
  const lower = url.toLowerCase();
  // Reject obviously non-article URLs even with trustedSource (defense in depth)
  if (lower.includes('/tag/') || lower.includes('/author/') || lower.includes('/category/')) return false;
  if (lower.includes('/search') || lower.includes('/obituar')) return false;
  if (lower.includes('/page/') && !lower.includes('talkinbroadway.com/page/')) return false;
  if (lower.includes('ticket') && !lower.includes('review')) return false;

  if (options.trustedSource === true) return true;

  // 2. Try the strict slug check first (cheaper)
  if (urlLooksLikeReview(url, showTitle)) return true;

  // 3. Fall back to article title match if provided
  if (articleTitle && typeof articleTitle === 'string' && articleTitle.trim().length > 0) {
    // Reuse urlLooksLikeReview's word-matching by treating articleTitle as if it were a URL
    // This gives us free word-boundary checking and the same significant-word filter.
    if (urlLooksLikeReview(articleTitle, showTitle)) return true;
  }

  return false;
}

/**
 * Returns true if a wrongShow file should be locked against URL re-assignment
 * because both the existing file's critic and the incoming review's critic
 * normalize to "unknown."
 *
 * The DoaS Apr 9-10 postmortem (#13) showed an RSS feed loop where
 * variety--unknown.json kept getting new wrong URLs assigned to it because:
 *   1. RSS discovery couldn't extract a critic name (criticName = "Unknown")
 *   2. The existing file was already wrongShow=true (from a prior bad URL)
 *   3. The incoming review key (outletId + "unknown") matched the existing key
 *   4. The "wrongShow + URL change" replace branch fired, wiping the wrongShow
 *      flag and stamping a new (also wrong) URL
 *   5. Next cycle: repeat with another wrong URL
 *
 * Outlet+"unknown" is too weak an identity match to claim "same review, just a
 * new URL." When BOTH sides are unknown-critic, refuse the URL re-assignment
 * and preserve the existing file as-is. Site search and SERP layers can still
 * discover the correct URL with a NAMED critic, which falls into the existing
 * unknown→named upgrade path (gather-reviews.js:2511) — that's not blocked.
 *
 * @param {Object|null} existing - Existing review data on disk
 * @param {Object|null} incoming - New review data being merged
 * @returns {boolean} true if the URL re-assignment should be blocked
 *
 * Refs: memory/project_doas_opening_night_issues.md issue #13
 */
function isWrongShowUnknownLocked(existing, incoming) {
  if (!existing || typeof existing !== 'object') return false;
  if (!incoming || typeof incoming !== 'object') return false;
  if (existing.wrongShow !== true) return false;
  const existingCritic = (existing.criticName || '').trim().toLowerCase();
  const incomingCritic = (incoming.criticName || '').trim().toLowerCase();
  const isUnknown = (c) => c === '' || c === 'unknown' || c === 'unnamed';
  return isUnknown(existingCritic) && isUnknown(incomingCritic);
}

/**
 * BRO-8673: is `humanReviewedWrongProduction: false` a REAL human clear?
 * A later audit remediation (wrongProductionReason `audit-YYYY-MM-DD-prior-production-contamination`) re-sets
 * wrongProduction:true on files whose ingest had stamped operator-override fields (the stamp IS the contamination).
 * That stale `false` must not win; only wrongProductionManualClear / wrongProductionOverride (checked separately by
 * every caller) can clear such a file. One predicate for every site that reads the field, rebuild included.
 */
const AUDIT_REMEDIATION_WP_REASON = /^audit-\d{4}-\d{2}-\d{2}-prior-production-contamination$/;
function humanClearsWrongProduction(data) {
  if (!data || data.humanReviewedWrongProduction !== false) return false;
  return !(data.wrongProduction === true && AUDIT_REMEDIATION_WP_REASON.test(String(data.wrongProductionReason || '')));
}

/**
 * Centralized check for whether the wrong-production audit should skip a review file.
 *
 * Returns true if any of the three "human-verified positive" overrides is set:
 *   - humanReviewedWrongProduction === false (explicit human verification)
 *   - wrongProductionManualClear === true
 *   - wrongProductionOverride === true
 *
 * Use this at every site in rebuild-all-reviews.js that writes wrongProduction = true.
 * Without it, CV-pre-pass and other guards re-flag human-verified files (the DoaS Apr 9-10
 * bug class — see memory/project_doas_opening_night_issues.md issue #10).
 *
 * Strict equality is intentional: the override is the literal value `false`, not just
 * any falsy value. A missing/null/undefined humanReviewedWrongProduction means "not yet
 * human-verified" and the audit should run normally.
 *
 * @param {Object|null} data - Review data object (from review-texts JSON file)
 * @returns {boolean} true if the audit should skip this file
 */
function shouldSkipWrongProductionAudit(data) {
  if (!data || typeof data !== 'object') return false;
  return (
    humanClearsWrongProduction(data) ||
    data.wrongProductionManualClear === true ||
    data.wrongProductionOverride === true ||
    data.allowCrossMarket === true ||
    // BRO-9080: an approved plan's clear, with or without the marker beside it.
    require('./approved-fix-writer-guards').approvedClearHolds(data, 'wrongProduction')
  );
}

/**
 * Should a CROSS-SHOW-URL-COLLISION flagger skip flagging this review wrongProduction?
 *
 * Cross-show URL collision flaggers (gather-reviews.js ingest + rebuild-all-reviews.js
 * rebuild) decide which of N sibling productions owns a SHARED review URL using a weak
 * year-distance heuristic (review-year closer to production-year wins). That heuristic
 * must not override the STRONG signal: content verification. When CV read the review
 * text and affirmed it belongs to THIS production
 * (contentVerification.wrongProduction === false), the heuristic is wrong to flag it —
 * and the B_false_positive_wp audit will (correctly) fail on it every rebuild. Honoring
 * CV at the flagging site kills that whac-a-mole class at the source. Also honors the
 * usual manual-clear / override breadcrumbs via shouldSkipWrongProductionAudit.
 *
 * Scoped to the cross-show-URL heuristic only — other wrongProduction setters
 * (date-guard, pre-opening) have different semantics and intentionally do NOT defer
 * to CV here.
 */
// `contentVerification.wrongProduction === false` is only an affirmative verdict when a
// PRODUCTION-AWARE verifier wrote it. content-verifier.js's heuristic/skip-short paths
// default it to false ("Heuristics can't reliably detect this") — those must NOT count.
function isProductionAwareCvVerdict(cv) {
  if (!cv || cv.wrongProduction !== false) return false;
  const v = cv.verifiedBy;
  return typeof v === 'string' && (v.startsWith('llm:') || v.startsWith('human') || v === 'manual');
}

// Split-sibling identity (BRO-4431) lives in a dependency-free module so
// url-ownership.js can share it; re-exported below.
const { multiShowSplitGroup, isMultiShowSplitSibling } = require('./multi-show-split-group');

const { isTiedToRun } = require('./run-tied-clear');

function shouldSkipCrossShowUrlFlag(data) {
  if (!data || typeof data !== 'object') return false;
  if (shouldSkipWrongProductionAudit(data)) return true;
  // BRO-5245: a person said this file is for THIS show; year distance must not override that.
  if (data.wrongShow && wrongShowExplicitlyCleared(data)) return true;
  if (isProductionAwareCvVerdict(data.contentVerification)) return true;
  if (isTiedToRun(data)) return true; // BRO-10036: text or address evidence beats a year guess
  return false;
}

/**
 * Returns true if an isRoundupArticle setter should skip this file because
 * a human has manually cleared the flag (clear-stale-roundup-flags.js sets
 * isRoundupArticle=false and roundupArticleClearedNote). Without this guard,
 * CI setter scripts re-flag within one cycle.
 *
 * @param {Object|null} data - Review data object
 * @returns {boolean} true if the setter should skip this file
 */
function shouldSkipRoundupAudit(data) {
  if (!data || typeof data !== 'object') return false;
  return (
    data.isRoundupArticle === false ||
    data.roundupArticleClearedNote !== undefined
  );
}

// Hosts whose isRoundupUrl patterns identify roundup PAGES, mapped to the
// outletIds that publish on that host. A review file whose own outletId
// belongs to the host of its roundup URL IS the roundup page ingested as a
// review (page-as-review). A file with a different outletId (e.g. times-uk
// with a westendtheatre.com URL) is a review SOURCED from the roundup and
// stays includable — see the NOTE in isRoundupUrl.
const ROUNDUP_HOST_OUTLETS = {
  'whatsonstage.com': ['whatsonstage', 'whats-on-stage'],
  'playbill.com': ['playbill'],
  // Both added 2026-09-05 alongside their isRoundupUrl patterns. The map entry
  // alone does nothing: isRoundupPageAsReview returns early on
  // !isRoundupUrl(url).isRoundup, before it ever reads this table, so a host
  // registered here without a URL pattern is inert. Alias spellings are
  // defensive — the corpus uses the bare id, confirmed against
  // data/outlet-registry.json.
  'bestoftheatre.co.uk': ['bestoftheatre', 'best-of-theatre'],
  // britishtheatrecom is the outlet's own id since BRO-5128; british-theatre
  // stays for files the rebuild has not relabelled yet.
  'britishtheatre.com': ['britishtheatrecom', 'british-theatre', 'britishtheatre'],
  // BRO-4875, with their isRoundupUrl patterns. Ids per data/outlet-registry.json.
  'londontheatredirect.com': ['londontheatredirect', 'london-theatre-direct'],
  'independent.co.uk': ['independent', 'the-independent'],
  // The lane canonicalizes independent.co.uk to its current host (URL_HOST_ALIASES), so the guard must know both (BRO-6872).
  'the-independent.com': ['independent', 'the-independent'],
  'latimes.com': ['latimes', 'la-times', 'los-angeles-times'],
  // BRO-6685, with its isRoundupUrl pattern.
  'goldderby.com': ['goldderby', 'gold-derby'],
  // BRO-8875, with their isRoundupUrl patterns.
  'ladramacriticscircle.com': ['la-drama-critics-circle', 'ladramacriticscircle', 'ladramacriticscircle.com', 'ladcc'],
  'soundcloud.com': ['soundcloud', 'soundcloud.com'],
  // BRO-6580, with their isRoundupUrl patterns.
  'standard.co.uk': ['standard', 'evening-standard'],
  'dailymail.co.uk': ['daily-mail', 'mail-on-sunday', 'dailymail'],
  'dailymail.com': ['daily-mail', 'mail-on-sunday', 'dailymail'],
  // Policy decided 2026-07-11 (user): a NAMED CRITIC reviewing the show
  // counts; a site's AGGREGATED score does not. isRoundupUrl matches only
  // these hosts' aggregate/roundup pages — never their individual critic
  // review posts (Stage /reviews/, LBO /news/post/<show>-review, WET
  // per-outlet rows carry the OUTLET's id, not the host's) — so
  // page-as-review on these hosts is by definition an aggregated score
  // dressed as a review. Named-byline reviews at individual URLs are
  // unaffected. Cleanup: dropped WET editorial 77-97 entries (cyrano,
  // abba-voyage, much-ado, the-truth) + thestage--unknown 64 stub.
  'thestage.co.uk': ['thestage', 'the-stage'],
  'londonboxoffice.co.uk': ['london-box-office', 'londonboxoffice'],
  'westendtheatre.com': ['westendtheatre', 'west-end-theatre', 'west-end-theatre-editorial'],
  // BroadwayWorld's /reviews/{slug} page (see isRoundupUrl) — a critics-average
  // widget quoting other outlets, not an individual BWW review. BWW's OWN
  // reviews live at /article/BWW-Review-... and are unaffected.
  'broadwayworld.com': ['broadwayworld', 'broadway-world', 'bww', 'broadwayworldcom'],
  // BRO-9364: New York Theater weekly digests (isRoundupUrl) filed as the
  // outlet's own review are excluded at inclusion even on fast rebuilds.
  'newyorktheater.me': ['nyt-theater'],
};

/**
 * Inclusion-time roundup gate. The isRoundupArticle flag setter only runs in
 * full-enrichment rebuilds; fast_path/skip_enrichment rebuilds (the common
 * case — every poller cycle) shipped unflagged roundup pages as reviews:
 * 4 live entries found 2026-07-09 (hamilton-west-end-2021, les-miserables-
 * west-end-2021, one-flew-over-the-cuckoos-nest-west-end-2026, the-truth
 * WOS). This predicate needs no prior enrichment pass — it derives the
 * verdict from the URL + outletId alone. Honors manual clears.
 *
 * @param {Object|null} data - Review data object
 * @returns {boolean} true when the file is a roundup page ingested as a review
 */
function roundupGatedHostFor(url) {
  if (!url) return null;
  let host;
  try {
    host = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase();
  } catch { return null; }
  for (const gated of Object.keys(ROUNDUP_HOST_OUTLETS)) {
    if (host === gated || host.endsWith(`.${gated}`)) return gated; // covers www./m./amp. subdomains
  }
  return null;
}

/**
 * True when the URL's host is one of the "quoting" roundup hosts (WOS,
 * Playbill) — hosts whose roundups quote OTHER outlets' critics, so a
 * roundup URL there is only page-as-review when the file's own outletId
 * belongs to the host. Used by rebuild's auto-setter to avoid flagging
 * reviews merely SOURCED from those roundups (e.g. times-uk rows).
 */
function isQuotingRoundupHostUrl(url) {
  return roundupGatedHostFor(url) !== null;
}

function isRoundupPageAsReview(data) {
  if (!data || typeof data !== 'object' || !data.url) return false;
  if (shouldSkipRoundupAudit(data)) return false;
  if (!isRoundupUrl(data.url).isRoundup) return false;
  const gated = roundupGatedHostFor(data.url);
  if (!gated) return false;
  return ROUNDUP_HOST_OUTLETS[gated].includes((data.outletId || '').toLowerCase());
}

// Non-review articleType values from content-verifier.js's enum
// ("review"/"preview"/"interview"/"news"/"feature"/"box-office"/"obituary"/"listicle"/"other").
// "other" is deliberately absent — too ambiguous to block a clear on.
const NON_REVIEW_ARTICLE_TYPES = ['preview', 'interview', 'news', 'feature', 'box-office', 'obituary', 'listicle'];

/**
 * True when contentVerification is strong enough evidence against the review
 * to block the rebuild's "UK URL on London show" wrongProduction auto-clear.
 * articleType carries its own confidence, separate from the overall CV
 * confidence: the Times Sam Ryder interview (JCS Palladium, 2026-07-08) had
 * wrongArticle=true at overall confidence=low (ignored) while
 * articleType=interview was high-confidence (unused) — the cleared file
 * scored 70 as a T1 review on opening morning.
 *
 * @param {Object|null} cv - data.contentVerification
 * @returns {boolean} true when the auto-clear must NOT strip wrongProduction
 */
function cvBlocksUkWrongProductionAutoClear(cv) {
  if (!cv || typeof cv !== 'object') return false;
  if (cv.wrongProduction === true && cv.confidence === 'high') return true;
  if (cv.wrongArticle === true && cv.confidence === 'high') return true;
  if (cv.articleTypeConfidence === 'high' && NON_REVIEW_ARTICLE_TYPES.includes(cv.articleType)) return true;
  return false;
}

/**
 * Returns true if the show is a revival of an earlier-titled production.
 *
 * Revival = another show in shows.json shares the same `title` (or `canonicalTitle`)
 * but a different show ID. This is more reliable than year-suffix regex because TodayTix
 * IDs use varied suffixes: `-2026`, `-2`, no suffix at all (e.g. `giant-2`, `death-of-a-salesman`).
 *
 * Used by the revival heuristic gate in content-quality.js — when a review's text mentions
 * actors/details from a prior production of the same title, the LLM should NOT trip
 * "different show mentioned" because the prior production IS the same play, just a
 * different cast/year.
 *
 * @param {string} showId - The show ID being checked (e.g. "death-of-a-salesman-2026")
 * @param {Array} shows - Array of show records (typically from shows.json)
 * @returns {boolean} true if at least one OTHER show shares the same canonical title
 */
function isRevivalByCanonicalTitle(showId, shows) {
  if (!showId || !Array.isArray(shows) || shows.length === 0) return false;
  const target = shows.find(s => s && s.id === showId);
  if (!target) return false;
  const targetTitle = (target.canonicalTitle || target.title || '').toLowerCase().trim();
  if (!targetTitle) return false;
  for (const s of shows) {
    if (!s || s.id === showId) continue;
    const t = (s.canonicalTitle || s.title || '').toLowerCase().trim();
    if (t === targetTitle) return true;
  }
  return false;
}

// Title words that turn up in any English text, so they cannot show which play a page is about.
const EVERYDAY_TITLE_WORDS = new Set(('all any are but can could did does down each else even ever every first get good had has have her here '
  + 'him his how its just last let like little made make man many may men might much must new next not now off old once one other our out over '
  + 'own right round same say see she should some still such take tell ten there they thing think three through time today too two under until '
  + 'upon very want was way well went were while who why woman women would year years yes yet you your again after always another around away '
  + 'back because before being best better big between come day days end enough few friends friend girl girls boy boys give going great home '
  + 'house know life live long look love me mine my name never nothing night nobody people place put really read run something somebody '
  + 'full half part parts real open high low company stage street court royal national city music song songs dance night light dark '
  + 'soon start story stay stop sure talk things together tonight try turn use wait week when where work world young').split(' '));

/**
 * BRO-10023: does a stored model verdict confirm that THIS text is a review of THIS show?
 * Every part is needed, because a model alone says "valid" on junk pages (see
 * checkLlmVerificationAgainstKeywords) and a revival shares its title with older productions:
 * a high-confidence review verdict with no wrong-article / wrong-production / film finding,
 * given on the same opening the verifier read, a title, cast or creative name in that opening, and a date in this show's own run.
 * @returns {boolean}
 */
function readerVerdictConfirmsShow(review, text, show) {
  const cv = review && review.contentVerification;
  if (!cv || !show || !text) return false;
  if (review.wrongShow === true || review.wrongProduction === true) return false;
  if (cv.isValid === false || cv.wrongArticle !== false || cv.wrongProduction !== false || cv.isFilmTv === true) return false;
  if (cv.confidence !== 'high' || cv.articleType !== 'review') return false;
  if (!cvSameVerdictWindow({ contentVerification: cv, fullText: text })) return false;
  if (!isReviewWithinOwnProductionWindow(show, review.publishDate)) return false;
  if (typeof cv.verifiedBy !== 'string' || !cv.verifiedBy.startsWith('llm:') || text.length < 300) return false;
  // Any page contains "just" or "royal", so everyday title words and venue words are no evidence here (a venue
  // also vouches for the next show in the same house). Only the opening the verifier's hash covers is read.
  const keywords = new Set([...buildShowKeywordSet({ ...show, venue: null })].filter((k) => !EVERYDAY_TITLE_WORDS.has(k)));
  return findShowKeywordInText(text.slice(0, 2500), keywords) !== null;
}

/**
 * Show-mention heuristic guard.
 *
 * The heuristic show-mention check (validateShowMentioned) is a fast, fragile
 * fallback for when LLM verification was skipped or unavailable. It checks
 * whether the show title appears in the article body. The check has two
 * well-known failure modes:
 *
 *   (1) Paywalled outlets (Times UK, FT, Telegraph, NYT) often return only
 *       the lede + first paragraphs, which may use a metaphorical opening
 *       and never name the show. The collector then nulls fullText and the
 *       review is silently dropped from scoring.
 *
 *   (2) The collector previously derived the title from the showId
 *       (e.g. "dracula-west-end-2025" → "dracula west end") rather than the
 *       canonical title in shows.json ("Dracula"). For multi-word slugs,
 *       this caused validateShowMentioned to look for the wrong string.
 *
 * This guard codifies the rules that should govern WHEN the heuristic is
 * allowed to fire and what to do about prior runs that already left damage:
 *
 *   - The text must be substantive enough for the heuristic to be reliable
 *     (≥250 words AND ≥1500 chars). Below that, the lede may legitimately
 *     omit the title and we should defer to LLM verification or aggregator
 *     scores instead of nulling fullText.
 *
 *   - If the review is alreadyScored (has a valid 1-100 assignedScore from
 *     a trusted aggregator), the heuristic must NOT null fullText. The score
 *     is the source of truth; the heuristic only flags for human review.
 *     Additionally, this branch must CLEAR any stale showNotMentioned /
 *     wrongFullText damage from prior runs (before the alreadyScored guard
 *     existed) so the file recovers automatically.
 *
 *   - The canonical title from shows.json should be preferred over the
 *     showId-derived title.
 *
 * @param {Object} review - Review file data
 * @param {string} cleanedText - Text after cleanText() has run
 * @param {number} cleanedWordCount - Word count of cleanedText
 * @param {{ valid: boolean, confidence: string, reason?: string }} showCheck
 *   - Result of validateShowMentioned() (or equivalent)
 * @returns {{ action: 'skip' | 'flag-needs-review' | 'null-text', reason?: string, repairStaleFlags: boolean }}
 *   - 'skip': context is too thin OR title was found — do nothing
 *   - 'flag-needs-review': set needsReview=true, leave fullText alone, and clear
 *     any stale showNotMentioned / wrongFullText / restore fullText if it was nulled
 *   - 'null-text': move fullText → wrongFullText and null fullText (legacy behavior,
 *     only applies to unscored reviews with substantive text)
 */
function evaluateShowMentionGuard(review, cleanedText, cleanedWordCount, showCheck, show) {
  // BRO-5395: a person checked this review against the production (url,
  // venue, dates) and recorded why in showNotMentionedManualClear. The body
  // describing the show without printing its title is then not evidence of a
  // wrong page, so neither setter re-flags or quarantines it.
  if (typeof review?.showNotMentionedManualClear === 'string' && review.showNotMentionedManualClear.trim()) {
    return { action: 'skip', reason: 'human show-mention clear', repairStaleFlags: false };
  }
  // BRO-10383: the models voted that exactly this text (bound to its hash) reviews this show. No reason is returned,
  // so a stale mark is cleared, as for the reader verdict below. A refetched body is judged afresh.
  if (review && review.showMentionSettlement && require('./unnamed-show-settlement').votedThisShow(review)) {
    return { action: 'skip', repairStaleFlags: false };
  }
  // BRO-7171 Stage 2b: gap-acceptance accepted this text because the fetched
  // page's OWN headline (og:title/h1, never the url) names the show (The Stage
  // only, whole-phrase + generic-title gate; see gap-acceptance headlineIdentity).
  // A body that omits the title is then expected, not evidence of a wrong page.
  if (typeof review?.showIdentityHeadline === 'string' && review.showIdentityHeadline.trim()) {
    return { action: 'skip', reason: 'page headline names the show', repairStaleFlags: false };
  }
  // Context-too-thin gate: heuristic is unreliable on short paywalled excerpts
  // where the lede may legitimately omit the show title (metaphorical opening,
  // anecdotal lede, performance-focused lede, etc.).
  const charCount = (cleanedText || '').length;
  const HEURISTIC_MIN_CHARS = 1500;
  const HEURISTIC_MIN_WORDS = 250;
  if (charCount < HEURISTIC_MIN_CHARS || cleanedWordCount < HEURISTIC_MIN_WORDS) {
    return {
      action: 'skip',
      reason: `context too thin (${cleanedWordCount} words / ${charCount} chars < ${HEURISTIC_MIN_WORDS}w/${HEURISTIC_MIN_CHARS}c)`,
      repairStaleFlags: false,
    };
  }

  // showCheck either passed or wasn't decisive — nothing to do
  if (!showCheck || showCheck.valid || showCheck.confidence !== 'high') {
    return { action: 'skip', repairStaleFlags: false };
  }

  // BRO-9534: a body that names most of THIS show's listed cast is about this show even when only a pun
  // headline carries the title (Theatrecat High Society, Chicago Reader Wolves/Once Upon a Mattress).
  // Only inside this show's own run window: a revival / regional / tour of the same title shares cast with
  // an earlier production, so cast alone must not vouch for a review published outside the window. No reason
  // is returned, so the collector's pass branch also clears a stale showNotMentioned flag.
  if (show && isReviewWithinOwnProductionWindow(show, review && review.publishDate)
    && require('./own-show-text-evidence').ownShowTextEvidence(cleanedText, show).strong) {
    return { action: 'skip', repairStaleFlags: false };
  }
  // BRO-10023: the reader model read this exact text and confirmed the right show. The collector trusts that
  // verdict (plus the keyword gate) and keeps the review; the weekly backfill then re-flagged it for the missing
  // title, so a finished review never reached the scorer. Both now follow the same verdict. No reason is returned,
  // so a stale showNotMentioned flag is cleared.
  if (readerVerdictConfirmsShow(review, cleanedText, show)) {
    return { action: 'skip', repairStaleFlags: false };
  }
  // alreadyScored guard: never destroy a review that has a trusted aggregator score.
  // Also clear any stale damage from prior runs (before this guard existed).
  const alreadyScored = !!(review.assignedScore && review.assignedScore >= 1 && review.assignedScore <= 100);
  if (alreadyScored) {
    return {
      action: 'flag-needs-review',
      reason: showCheck.reason || 'show title not found in text',
      repairStaleFlags: true,
    };
  }

  return {
    action: 'null-text',
    reason: showCheck.reason || 'show title not found in text',
    repairStaleFlags: false,
  };
}

/**
 * Pick the canonical show title for heuristic checks.
 *
 * Prefers the title from shows.json (e.g. "Dracula") over the showId-derived
 * fallback ("dracula west end") because the latter contains market suffixes
 * that the article body never uses.
 *
 * @param {string} showId - Show ID (e.g. "dracula-west-end-2025")
 * @param {Object|null} showMeta - Show entry from shows.json (or null if unavailable)
 * @returns {string} Title to pass to validateShowMentioned
 */
function pickShowTitleForHeuristic(showId, showMeta) {
  if (showMeta && typeof showMeta.title === 'string' && showMeta.title.trim().length > 0) {
    return showMeta.title;
  }
  return (showId || '').replace(/-\d{4}$/, '').replace(/-/g, ' ');
}

/**
 * Build a keyword set for "does this text look like it's about this show" checks.
 *
 * Used as a final-mile guard before auto-restoring a wrongFullText → fullText.
 * The rebuild auto-clear trusts a prior LLM verification (verifiedBy=llm:gemini,
 * isValid:true), but LLMs hallucinate isValid:true on garbage pages — browser-update
 * prompts, paywall walls, sidebar story lists, even wrong-show content. Without
 * this final check, the auto-clear restores junk as the canonical fullText.
 *
 * Keywords include: full lowercased title, individual title words ≥3 chars (minus
 * stopwords), top 5 cast surnames (≥4 chars), top 3 director surnames, venue words.
 *
 * @param {Object} show - shows.json entry
 * @returns {Set<string>} Lowercased keywords
 */
function buildShowKeywordSet(show) {
  const keywords = new Set();
  if (!show) return keywords;
  // Stopwords excluded from EVERY source (title words, cast surnames, creative team
  // surnames, venue words). Some shows have corrupted creative team data with sentence
  // fragments like "Gordon Greenberg is working with" → last word "with" would pollute
  // the keyword set otherwise.
  const STOP = new Set([
    'the','and','for','with','play','show','musical','broadway','london','westend','west','end','theatre','theater','from','that','this',
    // Common verb/preposition fragments that creep in from corrupted creative team data
    'working','person','people','from','have','will','been','were','their','about','into','onto','some','also','only','more','most','than','then','when','what','which','where','they','them','some','some',
  ]);
  const passes = (w) => w.length >= 3 && !STOP.has(w);
  const passesLong = (w) => w.length >= 4 && !STOP.has(w);

  const realTitle = (show.title || '').toLowerCase();
  if (realTitle.length >= 4) keywords.add(realTitle);
  for (const w of realTitle.replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)) {
    if (passes(w)) keywords.add(w);
  }
  for (const c of (show.cast || []).slice(0, 5)) {
    if (!c.name) continue;
    const last = c.name.split(/\s+/).pop().toLowerCase();
    if (passesLong(last)) keywords.add(last);
  }
  for (const c of (show.creativeTeam || []).slice(0, 3)) {
    if (!c.name) continue;
    const last = c.name.split(/\s+/).pop().toLowerCase();
    if (passesLong(last)) keywords.add(last);
  }
  if (show.venue) {
    for (const w of show.venue.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/)) {
      if (w.length >= 5 && !STOP.has(w) && w !== 'theatre' && w !== 'theater') keywords.add(w);
    }
  }
  return keywords;
}

/**
 * Check if `text` mentions any keyword from `keywordSet`.
 * Long keywords (≥5 chars) use substring match; short keywords (<5) use word-boundary
 * regex to avoid "rent" matching "current" or "win" matching "winning".
 *
 * @param {string} text - Text to scan
 * @param {Set<string>} keywordSet - Keywords from buildShowKeywordSet()
 * @returns {string|null} The first matched keyword, or null if none matched
 */
function findShowKeywordInText(text, keywordSet) {
  if (!text || !keywordSet || keywordSet.size === 0) return null;
  const lower = text.toLowerCase();
  for (const k of keywordSet) {
    if (k.length >= 5) {
      if (lower.includes(k)) return k;
    } else {
      const re = new RegExp('\\b' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i');
      if (re.test(text)) return k;
    }
  }
  return null;
}

/**
 * Check whether LLM-verified content also passes the keyword-mention gate.
 *
 * Why: LLM contentVerification hallucinates `isValid:true` ~48% of the time on
 * garbage pages (browser-update prompts, paywall walls, sidebar story lists,
 * wrong-show content). Trusting the LLM verdict alone has corrupted scoring
 * multiple times. See feedback_llm_verifier_hallucinates.md + the 15 ship-check
 * cases in Notion card 33f637c5-416f-814c-9102-f10a0849d986.
 *
 * Contract:
 *   - Returns `null` when the check is not applicable (no LLM verification,
 *     too-short text, no keywords available, LLM already flagged wrongArticle).
 *     Callers should fall through.
 *   - Returns `{ passed, matchedKeyword, keywordsChecked }` otherwise.
 *     `passed:false` means the LLM said valid but no show-identifying keyword
 *     appears in the text — high-confidence hallucination signal.
 *
 * Used by:
 *   - scripts/rebuild-all-reviews.js (auto-clear of stale showNotMentioned)
 *   - scripts/collect-review-texts.js (write-path quarantine)
 *   - scripts/audit-llm-hallucinations.js (corpus sweep)
 *
 * @param {Object} show - shows.json entry for the show this review belongs to
 * @param {string} text - Text to validate (fullText or wrongFullText)
 * @param {Object} cv - contentVerification object from the review file
 * @returns {null | { passed: boolean, matchedKeyword: string|null, keywordsChecked: string[] }}
 */
function checkLlmVerificationAgainstKeywords(show, text, cv) {
  if (!cv || typeof cv.verifiedBy !== 'string' || !cv.verifiedBy.startsWith('llm:')) return null;
  if (cv.isValid !== true) return null;
  if (cv.wrongArticle === true) return null;
  if (!text || typeof text !== 'string' || text.length < 100) return null;
  const keywords = buildShowKeywordSet(show);
  if (keywords.size === 0) return null;
  const matched = findShowKeywordInText(text, keywords);
  return {
    passed: matched !== null,
    matchedKeyword: matched,
    keywordsChecked: Array.from(keywords),
  };
}

// ---------------------------------------------------------------------------
// SERP retry guard — splits by incompleteReason
// ---------------------------------------------------------------------------
//
// Empirical context (2026-04-11): 13,905 review files are stuck with
// incompleteReason in {no_url, wrong_content, fabricatedEntry}. 13,483 are
// `wrong_content` — a URL was found but content verification rejected it.
// Re-SERPing these with the same deterministic query (site:outlet + title +
// year window) returns the same wrong URL (url-discovery.js:533 skips the
// current URL and picks sibling pages). 83% are on shows closed >180 days
// ago where the SERP date window is frozen.
//
// Strategy:
//   - `no_url` (422 files): timestamp-based cooldown via serpRetryAfter
//   - `wrong_content` (13,483 files): hard retry cap via serpRetryCount +
//     serpDiscoveryAbandoned. Closed-old (>180d) gets 0 retries — once a file
//     with a frozen SERP window is known bad, it's always bad.
//
// The guard is PURE: query functions (shouldRetryUrlDiscovery) decide whether
// to SERP, compute functions (recordSerpAttempt) return the new state the
// caller must write to the review file. All I/O happens in the caller.
//
// New protected fields on review files (synced in review-write-guard.js +
// push-review-texts action.yml PROTECTED list):
//   - serpRetryAfter (ISO timestamp — don't SERP before this)
//   - serpRetryCount (int — cumulative SERP attempts for this file)
//   - serpDiscoveryAbandoned (bool — permanent gate, only cleared manually)
//   - serpPrePubCount / staleWpPrePubCount (int — attempts in the
//     pre-publication window, BRO-4281; subtracted before the max check)
//
// See: sprint-plan-serp-cost-reduction.md, /second-opinion review

const DAY_MS = 86400000;

// urlDiscoveryMethod values that represent a REAL SERP call. Other methods
// like 'protocol-upgrade' (HTTP→HTTPS), 'http-redirect', and 'domain-redirect'
// are routine URL normalizations that don't prove SERP cycle pathology and
// shouldn't count as evidence of a SERP attempt. Keep in sync with
// scripts/lib/url-discovery.js writers and SERP-writing paths in
// collect-review-texts.js. Consumed by backfill-serp-abandonment.js and
// unabandon-non-serp-cycles.js.
const SERP_DISCOVERY_METHODS = Object.freeze(new Set([
  'google-serp',
  'google-serp-reason-recovery',
  'show-not-mentioned-recovery',
  'wrongUrl-serp-retry',
]));

// Max SERP retries for `wrong_content` reviews keyed by show lifecycle.
// closedOld = 0 because the SERP window is frozen and retries are futile.
// openWindow = 3 because outlet content is still churning during the
// 14-day (BW) / 21-day (WE/OB) opening window and new URLs may be indexed.
const MAX_RETRIES_WRONG_CONTENT = Object.freeze({
  previews: 2,
  openWindow: 3,
  openRecent: 1,
  openMature: 1,
  closedRecent: 1,
  closedOld: 0,
  unknown: 1,
});

// Cooldown between SERP attempts (for `no_url` and for `wrong_content` while
// still under MAX_RETRIES). Short during opening windows (hourly poller needs
// fresh signal), long for closed shows (SERP results frozen).
const COOLDOWN_MS = Object.freeze({
  previews: 24 * 3600 * 1000,     // 24h
  openWindow: 12 * 3600 * 1000,   // 12h
  openRecent: 3 * DAY_MS,          // 3 days
  openMature: 14 * DAY_MS,         // 14 days
  closedRecent: 30 * DAY_MS,       // 30 days
  closedOld: 90 * DAY_MS,          // 90 days
  unknown: 7 * DAY_MS,             // 7 days (safe default)
});

/**
 * Classify a show into a lifecycle bucket for SERP retry decisions.
 *
 * Buckets:
 *   - 'previews'     — status=='previews' OR openingDate is in the future
 *   - 'openWindow'   — open, within 14d (BW) / 21d (WE/OB/OWE) of opening
 *   - 'openRecent'   — open, within 90d of opening
 *   - 'openMature'   — open, >90d since opening
 *   - 'closedRecent' — closed ≤180 days ago
 *   - 'closedOld'    — closed >180 days ago
 *   - 'unknown'      — missing status/openingDate/closingDate (safe default)
 *
 * @param {Object|null} show - shows.json entry
 * @returns {'previews'|'openWindow'|'openRecent'|'openMature'|'closedRecent'|'closedOld'|'unknown'}
 */
function classifyLifecycle(show) {
  if (!show || typeof show !== 'object') return 'unknown';
  const status = show.status || 'unknown';
  const now = Date.now();

  if (status === 'closed') {
    if (!show.closingDate) return 'unknown';
    const closedMs = new Date(show.closingDate).getTime();
    if (isNaN(closedMs)) return 'unknown';
    const daysClosed = (now - closedMs) / DAY_MS;
    return daysClosed > 180 ? 'closedOld' : 'closedRecent';
  }

  if (status === 'previews') return 'previews';

  // open / unknown-but-has-opening
  if (!show.openingDate) return 'unknown';
  const openedMs = new Date(show.openingDate).getTime();
  if (isNaN(openedMs)) return 'unknown';
  const daysOpen = (now - openedMs) / DAY_MS;

  if (daysOpen < 0) return 'previews'; // opening date in future ⇒ still previews
  const category = show.category || '';
  const isWEorOB = category === 'west-end' || category === 'off-west-end' || category === 'off-broadway';
  const openWindowDays = isWEorOB ? 21 : 14;
  if (daysOpen <= openWindowDays) return 'openWindow';
  if (daysOpen <= 90) return 'openRecent';
  return 'openMature';
}

// ---------------------------------------------------------------------------
// Pre-publication window (BRO-4281)
// ---------------------------------------------------------------------------
//
// Opening-night reviews publish the evening of openingDate (ET for Broadway,
// UK time for the West End), so a fetch or SERP that fails in the day BEFORE
// that is expected: the page is not up yet. Treating such a failure like any
// other stamped a 6h fetch / 24h SERP cooldown that outlasted the moment the
// reviews dropped (School Girls 2026-09-28: a pinned Talkin' Broadway URL
// failed at 23:15 UTC and was cooled down until 05:15 UTC; reviews published
// ~01:00 UTC) and spent retry budget toward abandonment.
//
// For a failure in [publication - 1 day, publication) on a non-closed show:
//   - the recorded cooldown is capped at the publication moment (never later)
//   - the attempt never abandons
//   - it is tallied in a separate counter (fetchPrePubFailures /
//     serpPrePubCount / staleWpPrePubCount) that the max-retries checks
//     subtract, so pre-publication attempts don't use the post-publication
//     budget.
// The normal lifecycle cooldown still applies inside the window (only its
// END is capped), so spend stays bounded: at most a handful of attempts in
// the day before opening, then normal behavior. A shorter fixed cooldown
// (15/30 min over openingDate -1d..+3d) was tried and backed out for making
// Browserbase/SERP spend unbounded on persistently failing URLs.

// Publication moment = 9pm New York time (Broadway/Off-Broadway and any
// other non-UK category) or 10pm London time (West End/Off-West End) on
// openingDate. In summer that is openingDate UTC midnight + 25h / + 21h; in
// winter (EST/GMT) it is one hour later, so a first post-publication retry
// isn't fired at 8pm EST, before the curtain is down.
const PUBLICATION_LOCAL = Object.freeze({
  westEnd: { timeZone: 'Europe/London', hour: 22 },
  default: { timeZone: 'America/New_York', hour: 21 },
});
const PRE_PUBLICATION_WINDOW_MS = DAY_MS;

/** UTC offset (ms, east positive) of `timeZone` at instant `ms`. */
function _tzOffsetMs(timeZone, ms) {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
    .formatToParts(new Date(ms)).find(p => p.type === 'timeZoneName').value; // "GMT-04:00" | "GMT"
  const m = name.match(/GMT([+-])(\d{2}):(\d{2})/);
  if (!m) return 0;
  return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60) * 1000;
}

/**
 * Expected moment opening-night reviews publish, as epoch ms, or null when
 * the show has no parseable YYYY-MM-DD openingDate.
 *
 * @param {Object|null} show - shows.json entry
 * @returns {number|null}
 */
function getPublicationMoment(show) {
  if (!show || typeof show !== 'object' || typeof show.openingDate !== 'string') return null;
  const m = show.openingDate.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!m) return null;
  const midnight = Date.parse(`${m[1]}T00:00:00Z`);
  if (isNaN(midnight)) return null;
  const category = show.category || '';
  const isWestEnd = category === 'west-end' || category === 'off-west-end';
  const { timeZone, hour } = isWestEnd ? PUBLICATION_LOCAL.westEnd : PUBLICATION_LOCAL.default;
  const wallClockAsUtc = midnight + hour * 3600 * 1000;
  // DST switches happen at ~2am local, never near the evening, so the offset
  // at the wall-clock instant read as UTC is the offset at publication.
  return wallClockAsUtc - _tzOffsetMs(timeZone, wallClockAsUtc);
}

/**
 * True when `now` falls in the day before opening-night reviews publish on a
 * show that is not closed. See the block comment above.
 *
 * @param {Object|null} show - shows.json entry
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
function isPrePublication(show, now = Date.now()) {
  if (!show || typeof show !== 'object' || show.status === 'closed') return false;
  const pub = getPublicationMoment(show);
  if (pub === null) return false;
  return now < pub && now >= pub - PRE_PUBLICATION_WINDOW_MS;
}

/** Non-negative integer counter read, tolerant of missing/garbage values. */
function _counter(v) {
  return typeof v === 'number' && v > 0 ? Math.floor(v) : 0;
}

/**
 * Decide whether a review should be re-SERPed for URL discovery.
 *
 * Returns { shouldRetry, reason, nextAttemptAt?, updates? }. The `updates`
 * field is a state patch the caller MUST write to the review file even when
 * shouldRetry is false — specifically when we just crossed the max-retries
 * threshold and need to record serpDiscoveryAbandoned so the next run
 * short-circuits without re-evaluating.
 *
 * Reasons the gate can return:
 *   - 'not_gated'           — incompleteReason is not no_url/wrong_content/fabricated, allow retry
 *   - 'abandoned'           — serpDiscoveryAbandoned is already true, never retry
 *   - 'max_retries_reached' — just hit max; caller should apply updates and skip
 *   - 'cooldown'            — serpRetryAfter is in the future, skip until then
 *   - 'no_url_retry'        — proceed with SERP
 *   - 'wrong_content_retry' — proceed with SERP (still under max, cooldown elapsed)
 *
 * @param {Object|null} show - shows.json entry
 * @param {Object} review - Review data object
 * @returns {{ shouldRetry: boolean, reason: string, nextAttemptAt?: string, updates?: Object }}
 */
function shouldRetryUrlDiscovery(show, review) {
  if (!review || typeof review !== 'object') return { shouldRetry: true, reason: 'not_gated' };

  const ir = review.incompleteReason;
  const isNoUrl = ir === 'no_url';
  const isWrongContent = ir === 'wrong_content';
  const isFabricated = !!review.fabricatedEntry;
  // Tier 2 stale wrongProduction recovery (BRO-53): callers pass this
  // incompleteReason (transiently, not persisted as the file's real
  // incompleteReason) to reuse this same lifecycle-aware retry-count/cooldown
  // SHAPE for a THIRD failure class — a stored URL that's from the wrong
  // calendar window, not missing/wrong-kind content. Uses its OWN state
  // fields (staleWpRetryCount/staleWpRetryAfter/
  // staleWrongProductionRecoveryAbandoned), NOT the shared serpRetryCount/
  // serpRetryAfter/serpDiscoveryAbandoned — those mean "all URL discovery is
  // exhausted" for no_url/wrong_content callers (collect-review-texts.js,
  // gather-reviews.js, etc.), and a Tier 2 exhaustion must not silently
  // block a LATER, unrelated no_url/wrong_content retry on the same file
  // (or vice versa) just because they'd otherwise share one counter.
  const isStaleWrongProduction = ir === 'stale_wrong_production';
  const countField = isStaleWrongProduction ? 'staleWpRetryCount' : 'serpRetryCount';
  const afterField = isStaleWrongProduction ? 'staleWpRetryAfter' : 'serpRetryAfter';
  const abandonedField = isStaleWrongProduction ? 'staleWrongProductionRecoveryAbandoned' : 'serpDiscoveryAbandoned';
  const prePubField = isStaleWrongProduction ? 'staleWpPrePubCount' : 'serpPrePubCount';

  // Not in a gated state → let callers proceed (e.g. collector-flagged
  // wrongShow retries via existing wrongShowRetryAt path are not this gate's
  // responsibility).
  if (!isNoUrl && !isWrongContent && !isFabricated && !isStaleWrongProduction) {
    return { shouldRetry: true, reason: 'not_gated' };
  }

  // Permanent gate — once set, only a human unsets.
  if (review[abandonedField] === true) {
    return { shouldRetry: false, reason: 'abandoned' };
  }

  const lifecycle = classifyLifecycle(show);
  // Pre-publication attempts (BRO-4281) don't use the post-publication budget.
  const count = Math.max(0, _counter(review[countField]) - _counter(review[prePubField]));

  // wrong_content / stale_wrong_production: hard retry cap
  if (isWrongContent || isStaleWrongProduction) {
    const max = MAX_RETRIES_WRONG_CONTENT[lifecycle] ?? 1;
    if (count >= max) {
      return {
        shouldRetry: false,
        reason: 'max_retries_reached',
        updates: { [abandonedField]: true },
      };
    }
  }

  // Cooldown gate (applies to no_url, wrong_content, and stale_wrong_production under max)
  if (review[afterField]) {
    const after = new Date(review[afterField]).getTime();
    if (!isNaN(after) && Date.now() < after) {
      return {
        shouldRetry: false,
        reason: 'cooldown',
        nextAttemptAt: review[afterField],
      };
    }
  }

  // Allow retry — tag reason for logging
  if (isWrongContent) return { shouldRetry: true, reason: 'wrong_content_retry' };
  if (isStaleWrongProduction) return { shouldRetry: true, reason: 'stale_wrong_production_retry' };
  return { shouldRetry: true, reason: isFabricated ? 'fabricated_retry' : 'no_url_retry' };
}

/**
 * Compute the state updates to apply to a review file AFTER a SERP attempt.
 *
 * Call this whether the SERP call succeeded or failed — the retry count and
 * cooldown must advance either way, or a perpetually-null SERP response
 * would never trigger abandonment.
 *
 * Returns { serpRetryCount, serpRetryAfter?, serpDiscoveryAbandoned? } — a
 * patch the caller merges into the review file before writing.
 *
 * @param {Object|null} show - shows.json entry
 * @param {Object} review - Review data object (pre-update)
 * @returns {Object} Patch to apply
 */
function recordSerpAttempt(show, review) {
  if (!review || typeof review !== 'object') return {};

  const ir = review.incompleteReason;
  const isNoUrl = ir === 'no_url' || !!review.fabricatedEntry;
  const isWrongContent = ir === 'wrong_content';
  // See shouldRetryUrlDiscovery's comment: stale_wrong_production uses its
  // OWN namespaced state fields, not the shared serpRetryCount/serpRetryAfter/
  // serpDiscoveryAbandoned, so its exhaustion can't cross-contaminate the
  // no_url/wrong_content gate (or vice versa) on the same file.
  const isStaleWrongProduction = ir === 'stale_wrong_production';
  if (!isNoUrl && !isWrongContent && !isStaleWrongProduction) return {};

  const countField = isStaleWrongProduction ? 'staleWpRetryCount' : 'serpRetryCount';
  const afterField = isStaleWrongProduction ? 'staleWpRetryAfter' : 'serpRetryAfter';
  const abandonedField = isStaleWrongProduction ? 'staleWrongProductionRecoveryAbandoned' : 'serpDiscoveryAbandoned';
  const prePubField = isStaleWrongProduction ? 'staleWpPrePubCount' : 'serpPrePubCount';

  const prevCount = typeof review[countField] === 'number' ? review[countField] : 0;
  const newCount = prevCount + 1;
  const updates = { [countField]: newCount };

  const lifecycle = classifyLifecycle(show);
  const now = Date.now();
  const cooldown = COOLDOWN_MS[lifecycle] ?? (7 * DAY_MS);

  // Pre-publication (BRO-4281): never abandon, don't spend post-publication
  // budget, and never cool down past the publication moment.
  if (isPrePublication(show, now)) {
    updates[prePubField] = _counter(review[prePubField]) + 1;
    updates[afterField] = new Date(Math.min(now + cooldown, getPublicationMoment(show))).toISOString();
    return updates;
  }

  // wrong_content / stale_wrong_production: check if this attempt just hit the cap → abandon
  if (isWrongContent || isStaleWrongProduction) {
    const max = MAX_RETRIES_WRONG_CONTENT[lifecycle] ?? 1;
    if (Math.max(0, newCount - _counter(review[prePubField])) >= max) {
      updates[abandonedField] = true;
      return updates;
    }
  }

  // Still have retries → set next cooldown
  updates[afterField] = new Date(now + cooldown).toISOString();

  return updates;
}

// ---------------------------------------------------------------------------
// Fetch retry guard (BRO-787) — lifecycle cooldown for failed-fetches.json
// ---------------------------------------------------------------------------
//
// Same pathology as the SERP guard above, applied to fetch attempts instead
// of SERP calls: scripts/lib/failed-fetch-policy.js's isPermanentlyFailed()
// caps retries at a flat 3 (dead/garbage) or 5 (everything else) regardless
// of show lifecycle. A closed show whose review URL 404s gets the same
// retry budget as an opening-night show, burning Browserbase (capped/
// session) + Bright Data + ScrapingBee spend on URLs that will never
// succeed.
//
// Shape mirrors shouldRetryUrlDiscovery/recordSerpAttempt exactly:
// shouldRetryFetch is the PURE query, recordFetchAttempt is the PURE
// compute-the-state-patch — both leave all I/O to the caller
// (collect-review-texts.js). Reuses classifyLifecycle (same lifecycle
// buckets as the SERP guard) and failed-fetch-policy.js's
// isStrictFailureReason (same dead/garbage-vs-everything-else split
// isPermanentlyFailed uses) as the SINGLE source of truth for failure
// classification — a second, independently-tuned classification here would
// silently drift from the ledger's own threshold (exactly the two-source
// bug failed-fetch-policy.js was extracted to prevent).
//
// New protected fields on review files (synced in review-write-guard.js +
// push-review-texts action.yml ACTION_EXTRA + restore-protected-fields.js
// MANUAL_FIELDS):
//   - fetchRetryAfter (ISO timestamp — don't re-fetch before this)
//   - fetchDiscoveryAbandoned (bool — permanent gate, only cleared manually)
//   - fetchPrePubFailures (int — failures in the pre-publication window,
//     BRO-4281; subtracted from the ledger failureCount before the max check)

// Max additional fetch attempts once a failure is on record, keyed by show
// lifecycle. "Strict" reasons (confirmed-dead 404/410, garbage_content) use
// the tighter table; everything else uses the looser one. Open-lifecycle
// buckets keep TODAY's flat isPermanentlyFailed thresholds (3 / 5)
// unchanged — only closed shows get tightened, since a closed show's dead
// URL stays dead forever while an opening-night show's URL may still
// resolve once the outlet finishes publishing.
const MAX_RETRIES_FETCH_STRICT = Object.freeze({
  previews: 3,
  openWindow: 3,
  openRecent: 3,
  openMature: 3,
  closedRecent: 2,
  closedOld: 0,
  unknown: 3,
});
const MAX_RETRIES_FETCH_LENIENT = Object.freeze({
  previews: 5,
  openWindow: 5,
  openRecent: 5,
  openMature: 5,
  closedRecent: 3,
  closedOld: 2,
  unknown: 5,
});

// Cooldown between fetch attempts while still under the tiered max. Shorter
// than the SERP guard's COOLDOWN_MS — collect-review-texts.js runs multiple
// times a day, and a fetch attempt is far cheaper to retry sooner than a
// SERP call.
const FETCH_COOLDOWN_MS = Object.freeze({
  previews: 6 * 3600 * 1000,       // 6h
  openWindow: 6 * 3600 * 1000,     // 6h
  openRecent: 24 * 3600 * 1000,    // 24h
  openMature: 3 * DAY_MS,          // 3 days
  closedRecent: 7 * DAY_MS,        // 7 days
  closedOld: 30 * DAY_MS,          // 30 days (moot for strict reasons — max is 0)
  unknown: 24 * 3600 * 1000,       // 24h safe default
});

/**
 * Decide whether a failed fetch should be retried, given show lifecycle.
 *
 * @param {Object|null} show - shows.json entry
 * @param {Object} review - Review-text file data (reads fetchRetryAfter/fetchDiscoveryAbandoned)
 * @param {{failureReason?: string, failureCount?: number}|null} failureEntry - the
 *   failed-fetches.json ledger entry for this review, or null/undefined if this
 *   is a first attempt (nothing to gate).
 * @returns {{ shouldRetry: boolean, reason: string, nextAttemptAt?: string, updates?: Object }}
 */
function shouldRetryFetch(show, review, failureEntry) {
  if (!review || typeof review !== 'object') return { shouldRetry: true, reason: 'not_gated' };
  if (!failureEntry) return { shouldRetry: true, reason: 'not_gated' };

  // Permanent gate for the COLLECTOR — once set, only a human unsets it. The
  // gap-recovery driver (BRO-7171 Stage 4) deliberately reads 'abandoned' and
  // 'max_retries_reached' as "the collector's own route is spent", not as
  // evidence about the URL, and re-tries from the Mac's residential IP under
  // its own ledger cap (gap-recovery-ledger REFETCH_FREE: 3 tries, backoff).
  if (review.fetchDiscoveryAbandoned === true) {
    return { shouldRetry: false, reason: 'abandoned' };
  }

  const failureReason = effectiveFailureReason(failureEntry);

  if (failureReason === SOFT_404_REASON) {
    const after = new Date(review.fetchRetryAfter).getTime();
    if (!isNaN(after) && Date.now() < after) {
      return { shouldRetry: false, reason: 'cooldown', nextAttemptAt: review.fetchRetryAfter };
    }
    return { shouldRetry: true, reason: 'soft_404_retry' };
  }

  // budget_capped etc. — we chose not to pay for that attempt; it is not
  // evidence the URL is dead, so it must not consume retry budget or gate
  // the next attempt (same reasoning as isPermanentlyFailed's carve-out).
  if (isNonEvidenceFailure(failureReason)) {
    return { shouldRetry: true, reason: 'not_gated' };
  }

  const isStrict = isStrictFailureReason(failureReason);
  const lifecycle = classifyLifecycle(show);
  const maxTable = isStrict ? MAX_RETRIES_FETCH_STRICT : MAX_RETRIES_FETCH_LENIENT;
  const max = maxTable[lifecycle] ?? (isStrict ? 3 : 5);
  // Pre-publication failures (BRO-4281) don't use the post-publication budget.
  const count = Math.max(0, _counter(failureEntry.failureCount) - _counter(review.fetchPrePubFailures));

  if (count >= max) {
    return {
      shouldRetry: false,
      reason: 'max_retries_reached',
      updates: { fetchDiscoveryAbandoned: true },
    };
  }

  if (review.fetchRetryAfter) {
    const after = new Date(review.fetchRetryAfter).getTime();
    if (!isNaN(after) && Date.now() < after) {
      return {
        shouldRetry: false,
        reason: 'cooldown',
        nextAttemptAt: review.fetchRetryAfter,
      };
    }
  }

  return { shouldRetry: true, reason: isStrict ? 'strict_retry' : 'lenient_retry' };
}

// BRO-6867: a show filter used to skip the whole fetch gate for every
// previews/openWindow show. The poller's "auto" runs filter on every show in
// its 14/21-day window, so a paywalled URL (NYT 403) was re-fetched on every
// 15-minute run for days, past "Permanently failed (7 attempts)": 140 of 170
// Browserbase sessions in three days went to three URLs. Now a show filter
// only waives ABANDONMENT, and only in the hot window (pre-publication and
// the first 48h after publication). The cooldown always applies.
const PRESS_NIGHT_WINDOW_MS = 2 * DAY_MS;
const PRESS_NIGHT_FETCH_COOLDOWN_MS = 3600 * 1000;

/** First 48h after the publication moment of an openWindow show (BRO-6585). */
function isPressNight(show, now = Date.now()) {
  if (!show || typeof show !== 'object') return false;
  if (classifyLifecycle(show) !== 'openWindow') return false;
  const startMs = getPublicationMoment(show) ?? new Date(show.openingDate).getTime();
  return Number.isFinite(startMs) && now >= startMs && now - startMs <= PRESS_NIGHT_WINDOW_MS;
}

/** Hot window: reviews are still arriving, so abandoning a URL is premature. */
function isFetchHotWindow(show, now = Date.now()) {
  return isPrePublication(show, now) || isPressNight(show, now);
}

// BRO-6867: the fresh-session retry on "Insufficient text" exists for the WSJ
// 200-with-empty-body flake. A 401/403/404/410 is a block or a missing page;
// a second session gets the same answer (0 of 45 retries succeeded).
const BB_NO_RETRY_HTTP_STATUSES = new Set([401, 403, 404, 410]);
function shouldRetryBbInsufficientText(error) {
  if (!error || !/Insufficient text/.test(String(error.message))) return false;
  return !BB_NO_RETRY_HTTP_STATUSES.has(Number(error.httpStatus));
}

const HOT_WINDOW_BYPASS_REASONS = new Set(['abandoned', 'max_retries_reached', 'cooldown']);

/**
 * Should collect-review-texts.js let a gated (cooldown/abandoned) review
 * through anyway? Explicit per-file targeting always does. A show filter
 * lets an ABANDONED review through only inside the hot window; a cooldown is
 * never bypassed by a show filter. RETRY_FAILED is deliberately not a bypass:
 * dispatchers pass retry_failed=true routinely.
 */
function shouldBypassFetchGate({ reviewTargeted, showFilterActive, show, gateReason, fetchRetryAfter, now = Date.now() }) {
  if (reviewTargeted) return true;
  if (!showFilterActive || !isFetchHotWindow(show, now)) return false;
  // shouldRetryFetch checks the retry budget before the cooldown, so an
  // abandoned review in cooldown reports 'max_retries_reached'; honour it here.
  // Only a short wait (a press-night / pre-publication stamp, at most an hour
  // ahead) holds the retry back. A longer one was stamped before the window
  // opened (soft-404 waits run 3h to 7d): letting it stand would hold a
  // review published tonight back for hours, so the hot window overrides it.
  const after = fetchRetryAfter ? new Date(fetchRetryAfter).getTime() : NaN;
  if (Number.isFinite(after) && now < after && after - now <= PRESS_NIGHT_FETCH_COOLDOWN_MS) return false;
  return HOT_WINDOW_BYPASS_REASONS.has(gateReason);
}

/**
 * True when the failed-fetches.json entry was recorded against a different
 * URL than the review file now carries AND the file's URL was set after that
 * failure. The old URL's failures say nothing about the new one, so the gate
 * must not apply (BRO-3319 review: a URL change on a review that still has
 * text does not set needsRefetch, so urlCorrectedRefetch misses it).
 *
 * The ledger records the URL actually fetched, which can be a SERP-discovered
 * URL never saved to the file. A mismatch alone would then lift the gate on
 * every run forever, so the file must carry a URL-change stamp
 * (urlDiscoveredAt / urlUpdatedAt) newer than the entry's lastFailedAt.
 * Entries without url or lastFailedAt are treated as current.
 */
function isFetchLedgerEntryForOtherUrl(entry, review) {
  if (!entry || !entry.url || !entry.lastFailedAt || !review || !review.url) return false;
  const { normalizeUrl } = require('./review-normalization');
  if (normalizeUrl(entry.url) === normalizeUrl(review.url)) return false;
  const failedAt = Date.parse(entry.lastFailedAt);
  if (isNaN(failedAt)) return false;
  return [review.urlDiscoveredAt, review.urlUpdatedAt].some(t => {
    const changedAt = Date.parse(t || '');
    return !isNaN(changedAt) && changedAt > failedAt;
  });
}

/**
 * Compute the state updates to apply to a review file AFTER a fetch attempt
 * has failed and the failed-fetches.json ledger has already been updated
 * (failureEntry.failureCount reflects THIS attempt, i.e. post-increment).
 *
 * Call this only on failure — a successful fetch has no retry state to
 * advance (and clear-on-success is handled separately by clearFailureFlags).
 *
 * Returns { fetchRetryAfter, fetchPrePubFailures? } or
 * { fetchDiscoveryAbandoned: true } — a patch
 * the caller merges into the review file before writing.
 *
 * @param {Object|null} show - shows.json entry
 * @param {Object} review - Review-text file data (pre-update; reads
 *   fetchPrePubFailures)
 * @param {{failureReason?: string, failureCount?: number}} failureEntry - the
 *   ledger entry AFTER this attempt's failure was recorded
 * @returns {Object} Patch to apply
 */
function recordFetchAttempt(show, review, failureEntry) {
  if (!failureEntry) return {};

  const failureReason = effectiveFailureReason(failureEntry);
  if (failureReason === SOFT_404_REASON) {
    const n = _counter(review && review.fetchSoft404Count);
    let waitMs = SOFT_404_COOLDOWNS_MS[Math.min(n, SOFT_404_COOLDOWNS_MS.length - 1)];
    // BRO-6867: in the hot window a "page not up yet" 404 retries hourly, not on a 3h to 7d ladder
    // (the show-filter bypass no longer overrides a cooldown, so the stamp itself must be short).
    if (isFetchHotWindow(show)) waitMs = Math.min(waitMs, PRESS_NIGHT_FETCH_COOLDOWN_MS);
    return {
      fetchRetryAfter: new Date(Date.now() + waitMs).toISOString(),
      fetchSoft404Count: n + 1,
    };
  }
  if (isNonEvidenceFailure(failureReason)) return {};

  const isStrict = isStrictFailureReason(failureReason);
  const lifecycle = classifyLifecycle(show);
  const maxTable = isStrict ? MAX_RETRIES_FETCH_STRICT : MAX_RETRIES_FETCH_LENIENT;
  const max = maxTable[lifecycle] ?? (isStrict ? 3 : 5);
  const prePub = _counter(review && review.fetchPrePubFailures);
  const now = Date.now();
  const cooldown = FETCH_COOLDOWN_MS[lifecycle] ?? (24 * 3600 * 1000);

  // Pre-publication (BRO-4281): never abandon, don't spend post-publication
  // budget, and never cool down past the publication moment.
  if (isPrePublication(show, now)) {
    return {
      fetchRetryAfter: new Date(Math.min(now + cooldown, getPublicationMoment(show))).toISOString(),
      fetchPrePubFailures: prePub + 1,
    };
  }

  // Press night (first 48h after opening, BRO-6585): one failed fetch put
  // TheWrap's A Few Good Men review on a 6h wait, past the whole night. Retry
  // hourly and never abandon inside the window; normal tiers resume after it.
  // Measured from the publication moment, not openingDate midnight UTC: the
  // date-only openingDate would otherwise eat ~25h of the 48h window (BRO-6679).
  if (isPressNight(show, now)) {
    // Counted like a pre-publication failure (BRO-6867): the 48h of hourly
    // retries must not use up the budget that applies once the window closes.
    return { fetchRetryAfter: new Date(now + PRESS_NIGHT_FETCH_COOLDOWN_MS).toISOString(), fetchPrePubFailures: prePub + 1 };
  }

  const count = Math.max(0, _counter(failureEntry.failureCount) - prePub);
  if (count >= max) {
    return { fetchDiscoveryAbandoned: true };
  }

  return { fetchRetryAfter: new Date(now + cooldown).toISOString() };
}

/* ──────────────────────────────────────────────────────────────────────────
 * Tier 2 stale wrongProduction recovery (BRO-53)
 *
 * getWrongProductionReasonFromUrl correctly excludes files where the stored
 * URL belongs to an old archive (a prior production, a tour leg, a
 * pre-transfer run) — but the pipeline never goes back and asks "so where's
 * the CURRENT review by this critic+outlet?". The critic and outlet are
 * real; a current review likely exists on the open web; nothing ever
 * targeted a search for it, because a file with real fullText already
 * "counts" as retrieved everywhere else in the pipeline.
 *
 * Eligibility is derived STRUCTURALLY — by re-running the canonical date
 * guard against the file's own stored url right now — rather than by
 * matching wrongProductionReason/wrongProductionNote text. There are 15+
 * call sites across scripts/ that set wrongProduction with their own reason
 * phrasing into one of two different fields (grep `wrongProductionReason =`
 * / `wrongProductionNote =`), so text-matching would either miss most of
 * them or require chasing every producer's wording. Re-deriving from the URL
 * is exactly the question BRO-53 asks ("is the URL we hold from the wrong
 * calendar window?") and stays correct regardless of which script or field
 * originally set the flag.
 * ────────────────────────────────────────────────────────────────────────── */

/**
 * Tier 2 recovery eligibility gate.
 *
 * True only when: wrongProduction is set, the file's OWN stored url still
 * fails the URL-date guard today (re-derived via getWrongProductionReasonFromUrl,
 * not read from a reason string), no human has already adjudicated the file,
 * no prior recovery attempt already ran (recovered or abandoned), and
 * there's a named critic + outlet to search for.
 *
 * @param {object} data - Review-text JSON
 * @param {object} [show] - shows.json entry
 * @returns {boolean}
 */
function isEligibleForStaleWrongProductionRecovery(data, show) {
  if (!data || data.wrongProduction !== true) return false;
  if (!show) return false;

  // A human already adjudicated this file — don't second-guess.
  if (data.wrongProductionManualClear === true) return false;
  if (data.wrongProductionOverride === true) return false;
  if (humanClearsWrongProduction(data)) return false;

  // Recovery already ran (found the current review, or exhausted retries).
  if (data.staleWrongProductionRecovered === true) return false;
  if (data.staleWrongProductionRecoveryAbandoned === true) return false;

  // Needs a real critic byline to search "critic + outlet + show" for.
  const critic = String(data.criticName || '').trim().toLowerCase();
  if (!critic || critic === 'unknown' || critic === 'staff') return false;

  if (!data.outletId && !data.outlet) return false;

  // Structural check: does the stored url STILL fail the date guard today?
  const url = data.url || data.sourceUrl || '';
  if (!getWrongProductionReasonFromUrl(url, show)) return false;

  return true;
}

/**
 * Given a URL discovered via a targeted "critic + outlet + show title" SERP
 * search, decide whether it represents genuine recovery of the CURRENT
 * review — as opposed to re-finding the same stale archive URL, or a second
 * out-of-window hit for a different prior production.
 *
 * Pure — no I/O. The caller (a sibling script, modeled on
 * scripts/retry-wrong-urls.js) is responsible for actually running the SERP
 * search — scripts/lib/url-discovery.js's discoverCorrectUrl already builds
 * a critic+outlet+title query — and for gating retry frequency via
 * shouldRetryUrlDiscovery/recordSerpAttempt with
 * incompleteReason: 'stale_wrong_production' (reuses the existing
 * lifecycle-aware retry-count/cooldown SHAPE, under its own namespaced state
 * fields — see that function's comment).
 *
 * Deliberately does NOT itself clear wrongProduction or return a
 * ready-to-write patch: clearing the flag safely requires also correcting
 * the embedded contentVerification sub-object (or rebuild-all-reviews.js's
 * CV pre-pass silently re-flags it on the next rebuild) and dropping the
 * stale content/score fields fetched from the OLD url (or a rebuild that
 * runs before the refetch can admit old-production text as current). Both
 * are the caller's job via the existing scripts/lib/wrong-production-clear.js
 * clearWrongProductionFlags() helper — this function only decides WHETHER a
 * discovered URL qualifies as genuine recovery and WHICH url to use.
 *
 * @param {object} data - Review-text JSON
 * @param {string|null} discoveredUrl - URL returned by the targeted SERP search
 * @param {object} [show] - shows.json entry
 * @returns {{url: string, oldUrl: string}|null} the recovery decision, or null if not qualifying
 */
function resolveStaleWrongProductionRecovery(data, discoveredUrl, show) {
  if (!data || !discoveredUrl || typeof discoveredUrl !== 'string') return null;
  if (!isEligibleForStaleWrongProductionRecovery(data, show)) return null;

  const oldUrl = String(data.url || '').trim();
  if (discoveredUrl === oldUrl) return null; // same stale URL — not recovery

  // The candidate must itself pass the date guard, i.e. land INSIDE the
  // show's window. If it's still flagged, it's just another out-of-window
  // hit (e.g. a different prior production), not the current review.
  const stillFlagged = getWrongProductionReasonFromUrl(discoveredUrl, show);
  if (stillFlagged) return null;

  // Defense in depth: discoverCorrectUrl already host-checks its candidates
  // internally, but clearing wrongProduction is a stronger, harder-to-undo
  // action than a plain URL swap (retry-wrong-urls.js's case) — re-validate
  // the outlet's own domain before trusting the candidate. Lazy require:
  // url-discovery.js already requires this file at load time, so a top-level
  // require here would be circular.
  const { validateUrlDomain } = require('./url-discovery');
  const outletId = data.outletId || '';
  const domainCheck = validateUrlDomain(discoveredUrl, outletId);
  if (domainCheck.valid === false) return null;

  return { url: discoveredUrl, oldUrl };
}

// A review published more than this many years after a sibling's run closed is not
// a review of that sibling (BRO-4404). Retrospectives within the window still route.
const MAX_YEARS_AFTER_CLOSE = 2;

/**
 * Cross-production reroute decision (URL-year guard).
 *
 * Given the show year of the current directory and a list of sibling productions
 * (same title, same market, different show ID), and a year detected from the
 * review's publishDate or URL, decide whether to keep the review in the current
 * directory or reroute it to a sibling whose year is closer.
 *
 * Replaces the previous "drop on mismatch" behavior at scripts/rebuild-all-reviews.js
 * (URL-year cross-production guard) — instead of losing legitimate reviews filed
 * under the wrong sibling, we hand them to the correct one.
 *
 * Decision rules:
 *   - If detectedYear falls inside currentShowRunWindow [startYear, endYear] → keep.
 *     Prevents mid-run reviews of long-running shows from being misrouted to a
 *     revival just because the revival's year is numerically closer. E.g., a 2014
 *     NYT review of mamma-mia-2001 (which ran 2001–2015) must NOT route to
 *     mamma-mia-2025 because 2014 is dist-11 from 2025 vs dist-13 from 2001.
 *   - If detectedYear is within 1 year of currentShowYear → keep (not a mismatch).
 *   - Otherwise pick the sibling with the SMALLEST distance to detectedYear.
 *   - That distance must be strictly less than the distance to the current show.
 *   - Tiebreak between equidistant siblings: prefer the more RECENT year (newer
 *     productions are more likely to be the live target of aggregator scrapers).
 *   - If no sibling beats the current distance, keep.
 *
 * @param {number} currentShowYear - Opening year of the show whose directory holds the file
 * @param {Array<{id: string, year: number}>} siblings - Other productions in the same market
 * @param {number|null} detectedYear - Year extracted from publishDate or URL (null = no signal)
 * @param {[number, number]|null|undefined} [currentShowRunWindow] - Inclusive [startYear, endYear]
 *   of the current show's active run. If omitted, behaves exactly as before (backward compat).
 * @returns {{action: 'keep'} | {action: 'reroute', targetShowId: string, targetYear: number, distance: number}}
 */
function pickRerouteTarget(currentShowYear, siblings, detectedYear, currentShowRunWindow) {
  if (!detectedYear || !currentShowYear || !siblings || siblings.length === 0) {
    return { action: 'keep' };
  }
  // Run-window guard: if detectedYear is inside the current show's active run,
  // the review belongs here regardless of sibling distance.
  if (Array.isArray(currentShowRunWindow) && currentShowRunWindow.length === 2) {
    const [startYear, endYear] = currentShowRunWindow;
    if (Number.isFinite(startYear) && Number.isFinite(endYear)
        && detectedYear >= startYear && detectedYear <= endYear) {
      return { action: 'keep' };
    }
  }
  const distToCurrent = Math.abs(detectedYear - currentShowYear);
  if (distToCurrent <= 1) return { action: 'keep' };

  let best = null;
  for (const sib of siblings) {
    if (!sib || !sib.year || !sib.id) continue;
    const dist = Math.abs(detectedYear - sib.year);
    if (dist >= distToCurrent) continue; // not closer than current
    if (Number.isFinite(sib.endYear) && detectedYear > sib.endYear + MAX_YEARS_AFTER_CLOSE) continue;
    if (
      best === null ||
      dist < best.distance ||
      (dist === best.distance && sib.year > best.targetYear)
    ) {
      best = { targetShowId: sib.id, targetYear: sib.year, distance: dist };
    }
  }
  if (!best) return { action: 'keep' };
  // BRO-4404: a sibling whose run CLOSED more than MAX_YEARS_AFTER_CLOSE before the
  // review's year cannot be what the review is about (romeo-and-juliet-2013/
  // observer--unknown.json: a 2017 Met OPERA review was routed into the 2013
  // Broadway play, which closed in 2013, because 2013 was merely nearer than
  // 2026). Skipped in the loop above; kept here as a pointer for readers.
  return { action: 'reroute', ...best };
}

/**
 * Build the multi-production year guard map from shows data.
 * Groups shows by normalized title, then for each show with siblings in the
 * same market, records { showYear, siblings: [{ id, year }] }.
 *
 * Broadway and off-broadway are treated as one NYC market.
 * West End is a separate market — never cross-compared with Broadway/OB.
 *
 * @param {Array<Object>} shows - Array of show objects from shows.json
 * @returns {Object} Map of showId → { showYear, siblings }
 */
function buildMultiProdYearGuard(shows) {
  const titleGroups = {};
  for (const s of shows) {
    // Accent-folding key (BRO-10505): "Les Miserables" 1987 and "Les Misérables" 2014 are siblings.
    const normTitle = productionTitleKey(s.title);
    if (!titleGroups[normTitle]) titleGroups[normTitle] = [];
    titleGroups[normTitle].push(s);
  }
  const guard = {};
  for (const [, prods] of Object.entries(titleGroups)) {
    if (prods.length < 2) continue;
    for (const show of prods) {
      const showYear = show.openingDate ? parseInt(show.openingDate.slice(0, 4))
        : show.previewsStartDate ? parseInt(show.previewsStartDate.slice(0, 4)) : null;
      if (!showYear) continue;
      const showCat = show.category || 'broadway';
      const nycMarket = showCat === 'broadway' || showCat === 'off-broadway';
      const siblings = prods.filter(p => {
        if (p.id === show.id) return false;
        const pCat = p.category || 'broadway';
        if (nycMarket) return pCat === 'broadway' || pCat === 'off-broadway';
        return pCat === showCat;
      }).map(p => ({
        id: p.id,
        year: p.openingDate ? parseInt(p.openingDate.slice(0, 4))
          : p.previewsStartDate ? parseInt(p.previewsStartDate.slice(0, 4)) : null,
        endYear: p.closingDate ? parseInt(p.closingDate.slice(0, 4)) : null,
      })).filter(p => p.year);
      if (siblings.length > 0) guard[show.id] = { showYear, siblings };
    }
  }
  return guard;
}

/**
 * Returns the NAME of the first exclusion rule that keeps this review out of
 * reviews.json, or null when rebuild-all-reviews.js would include it.
 *
 * This is the single implementation of the includability decision.
 * `isIncludableForRebuild(...)` below is a two-line wrapper over it
 * (`explainExclusion(...) === null`) — deliberately NOT a second copy of the
 * rule chain. A forked "explain" variant is exactly the bug class in
 * memory/feedback_includability_predicates_must_be_canonical.md: the two
 * copies drift and the boolean silently stops matching the reason. Add new
 * rules HERE, returning a stable kebab/camel rule name, never `false`.
 *
 * SCOPE — read this before treating a rule name as ground truth. This function
 * explains THIS PREDICATE's decision. The predicate is a mirror of
 * rebuild-all-reviews.js with the documented gaps listed under "Known
 * limitations" below; where the mirror and the rebuild disagree, the rebuild
 * wins and no rule name here describes that. So a returned name is "the first
 * rule this predicate tripped on", which is a strong diagnostic and a bad
 * audit-of-record. Anything that needs the rebuild's actual reason must read it
 * from the rebuild's own exclusion log, not from here.
 *
 * Rule names are stable identifiers for the Coverage Verdict pipeline
 * (data/audit/*, private) — they are NOT user-facing copy and must never be
 * published per-outlet on the public site (plan rule 2, ~25% FP rate on
 * exclusion flags). Consumers map them to plain English themselves.
 *
 * Mirrors the pure-flag exclusion conditions from rebuild-all-reviews.js.
 *
 * Known limitations (context-dependent guards not expressible as pure predicates):
 *   - showNotMentioned: rebuild has complex auto-clear logic (text scan + LLM CV)
 *   - cross-market guard: needs show category + outlet registry
 *   - pre-window DATE GUARD (rebuild "[DATE GUARD]", inline pre-opening check):
 *     not mirrored here
 *   Mirrored since BRO-3179 via shared helpers: post-closing late date
 *   (evaluateLateDateGuard), URL-year reroute (evaluateUrlYearGuard) and the
 *   director cross-check (evaluateDirectorGuard). explainExclusion builds
 *   their multi-production lookups from data/shows.json (getMultiProdGuards).
 *   - LLM reasoning keywords: needs llmScore.reasoning string evaluation
 *   - aggregatorStars-only inclusion: this predicate treats any truthy
 *     data.aggregatorStars as a valid signal (coarse heuristic). Real rebuild
 *     (getBestScore() in rebuild-helpers.js, P5.7) only trusts aggregatorStars
 *     when the outlet is a KNOWN_STAR_OUTLET or LBO-first-party — an aggregator
 *     relaying a rating for a non-authoritative outlet gets no score and
 *     rebuild silently drops it via skippedNoScore (no logExclusion call,
 *     task #838 — e.g. to-kill-a-mockingbird-west-end-2026 theupcoming--
 *     unknown.json, StageDoor-relayed "5/5 stars" for an outlet with no own
 *     star-rating extractor). Replicating getBestScore's full ~300-line
 *     resolution chain here would violate this function's own scope; the
 *     scoreStatus==='TO_BE_CALCULATED' check below closes the cheap, common
 *     case (an explicit not-yet-scored placeholder) without attempting that.
 * These cause countLocalIncluded to over-count by ~3-5 per show on average.
 *
 * Intentionally NOT excluded: duplicateTextOf — rebuild keeps those when the
 * referenced entry is also excluded; mirroring that precisely requires context
 * this predicate doesn't have.
 */
// BRO-3135 rollout date for unstamped files (see isBodylessAggregatorScoreUncorroborated).
const BODYLESS_GATE_EFFECTIVE_FROM = '2026-09-01';

/**
 * BRO-3135: where did a body-less file's score come from?
 *
 * A body-less review-texts file (no fullText) can only be scored from a star
 * field, and with no body there is nothing to cross-check that the number
 * belongs to THIS production. Provenance decides whether it can be trusted:
 *   - 'page-parsed'          the star was read off the review's own page by an
 *                            outlet extractor (The Stage stage-star-svg, json-ld,
 *                            ...: any source in OUTLET_VERIFIED_SOURCES, which
 *                            excludes the aggregator sources).
 *   - 'aggregator-inherited' relayed by a roundup/listing (LBO, StageDoor, WET,
 *                            Show Score, ...) or of unknown origin.
 * An explicit data.scoreProvenance stamp wins over inference.
 * Returns null when the file has a body or carries no star/score at all.
 * @param {object} data review-text record
 * @returns {'page-parsed'|'aggregator-inherited'|null}
 */
function bodylessScoreProvenance(data) {
  if (!data) return null;
  if (typeof data.fullText === 'string' && data.fullText.trim().length >= 200) return null;
  const hasScore = !!(data.aggregatorStars || data.originalScore != null
    || typeof data.originalScoreNormalized === 'number');
  if (!hasScore) return null;
  if (data.scoreProvenance === 'page-parsed' || data.scoreProvenance === 'aggregator-inherited') {
    return data.scoreProvenance;
  }
  const { OUTLET_VERIFIED_SOURCES } = require('./score-extractors'); // lazy: avoid load-order coupling
  const sources = [data.originalScoreSource, data.aggregatorStarsSource, data.scoreSource];
  return sources.some((s) => s && OUTLET_VERIFIED_SOURCES.has(s)) ? 'page-parsed' : 'aggregator-inherited';
}

/**
 * BRO-3135: does the body-less file's own excerpt text name this show's venue
 * or a cast member? The only production evidence available without a body.
 * Strict (needs a real venue/cast hit): a missing signal means "not corroborated".
 */
function bodylessCorroboratedByProduction(data, show) {
  if (data && data.productionCorroborated === true) return true;
  if (!data || !show) return false;
  // Excerpts plus page-fetched outlet text (walled-page headline/standfirst).
  const raw = [...require('./excerpt-fields').getExcerpts(data), data.outletHeadline, data.outletStandfirst]
    .filter((v) => typeof v === 'string').join(' ');
  // Normalise BOTH sides identically so "Hampstead Theatre Downstairs" matches
  // prose that says "Hampstead Theatre Downstairs".
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(theat(re|er)|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
  const text = ` ${norm(raw)} `;
  if (text.trim() === '') return false;
  const { isUkTourVenue, stripUkTourSuffix } = require('./market-label');
  const venue = norm(stripUkTourSuffix(show.venue));
  if (venue.length >= 6 && text.includes(` ${venue} `)) return true;
  // A UK tour's later stops never name the theatre it is filed at (BRO-10023).
  if (isUkTourVenue(show.venue) && / (uk|ireland|current|new) tour | touring /.test(text)) return true;
  const cast = Array.isArray(show.cast) ? show.cast : [];
  return cast.some((c) => {
    const name = norm((c && (c.name || c.actor)) || c);
    return name.length >= 6 && text.includes(` ${name} `);
  });
}

/**
 * BRO-3135: the single exclusion predicate shared by explainExclusion() and
 * rebuild-all-reviews.js's inline loop. humanReviewScore is a human's verdict,
 * so it is exempt.
 */
function isBodylessAggregatorScoreUncorroborated(data, show) {
  if (!data || data.humanReviewScore >= 1) return false;
  if (bodylessScoreProvenance(data) !== 'aggregator-inherited') return false;
  // Rollout scope: an inferred (unstamped) verdict only applies to files first
  // seen on/after BODYLESS_GATE_EFFECTIVE_FROM. Legacy stubs (scan 2026-10-05:
  // ~200 files, 142 with no firstSeenAt, e.g. StageDoor-relayed Guardian stars
  // on 2021 West End shows) were never audited for this, so excluding them
  // retroactively would silently drop ~100 live reviews. An explicit
  // scoreProvenance stamp always applies.
  if (!data.scoreProvenance) {
    const seen = typeof data.firstSeenAt === 'string' ? data.firstSeenAt.slice(0, 10) : '';
    if (seen < BODYLESS_GATE_EFFECTIVE_FROM) return false; // '' (no firstSeenAt) sorts first
  }
  return !bodylessCorroboratedByProduction(data, show);
}

// BRO-4890 (revival promo): two inclusion rules that were missing.
//
// 1. A production that was cancelled before it ever opened has no reviews.
//    whos-afraid-of-virginia-woolf-2020 (9 previews, COVID) carried a counted
//    2005 review from a different production. shows.json marks these with
//    cancelledBeforeOpening: true; nothing read it until now.
function isCancelledBeforeOpeningShow(show) {
  return !!show && show.cancelledBeforeOpening === true;
}

// 2. A row known only from a raw search hit, with no url and no stored text,
//    has nothing a reader or the scorer can check. Nor does a legacy
//    'web-search' row with a url but no stored text (BRO-5081). The canonical unvetted-SERP
//    source list (unvetted-serp-sources.js, BRO-4101) plus 'web-search', the
//    tag the older discovery path wrote. EVERY source on the record must be a
//    search source, so an aggregator-backed stub (show-score, bww-*, dtli,
//    theatre-record) is never touched. Human overrides keep a row.
const UNVERIFIABLE_SEARCH_SOURCES = new Set([...require('./unvetted-serp-sources').SUSPECT_SOURCES, 'web-search']);
function isUnverifiableWebSearchRow(data, opts) {
  if (!data) return false;
  const sources = [].concat(data.sources || [], data.source || []).filter((x) => typeof x === 'string' && x);
  // BRO-10533: another list naming the review does not vouch for the sentence the old step made up. Nothing stands
  // behind a score read from it when nothing real is left to read, or when no rescore can come: the page fetched later
  // is an interview or a preview, or the scorer refuses the file as scraper garbage and it has no page.
  if (isWebSearchRow(data) && (data.inventedTextRemoved || inventedTextFields(data).length)
      && !data.humanReviewScore && !data.adjudicatedScore && !(data.originalScore && data.originalScoreSource)) {
    const invented = isInventedTextScore(data);
    const real = withoutInventedText(data);
    const noPage = String(real.fullText || '').trim().length < 300;
    if (invented && (isCvWrongArticleHighConfidence(data, opts) || (noPage && data.incompleteReason === 'scraper_garbage'))) return true;
    if (!isLegacyWebSearchOnly(data) && (invented || noPage)) {
      const pick = require('./scorable-text').selectScorableText(real, {});
      if (!pick || (!pick.isExcerpt && pick.text.length < 300)) return true;
    }
  }
  if (!sources.length || !(isLegacyWebSearchOnly(data) || sources.every((x) => UNVERIFIABLE_SEARCH_SOURCES.has(x)))) return false;
  // BRO-5081: a url does not rescue a row the legacy LLM web-search step wrote
  // on its own. With no stored text, its score came from excerpt fields that
  // step wrote itself: 0 of 34 reachable review pages contained the excerpt
  // ("Despite handsome design elements...", a TheaterMania review credited to
  // David Rooney). SERP-sourced url rows keep the old rule.
  if (data.url && !isLegacyWebSearchOnly(data)) return false;
  // That step also copied its one-sentence summary into fullText (175 live rows
  // of 50-299 chars, all "X is a show that knows exactly what it wants..."), so
  // a url row needs a real page's worth of text to count as checkable.
  if (data.humanReviewScore || data.adjudicatedScore) return false;
  const textLength = String(data.fullText || '').trim().length;
  if (textLength < (data.url ? 300 : 50)) return true;
  // BRO-5183: 300 chars is not proof of a real page. 103 live legacy rows held
  // a 365-char TheaterMania shell or a ~400-char Talkin' Broadway stub the
  // classifier itself tiers 'invalid', and kept their invented-excerpt score.
  // A legacy url row's text counts as the page only when the LLM content
  // verifier passed it, or when it is a full page (1000+ chars) the tier
  // classifier did not call invalid or stub (a longer page the verifier
  // doubted is left to the wrong-article/production guards).
  let onlyShortPage = false;
  if (data.url) {
    const cv = data.contentVerification;
    const verified = !!cv && cv.isValid === true && String(cv.verifiedBy || '').startsWith('llm')
      && !cv.wrongProduction && !cv.wrongArticle;
    const fullPage = textLength >= 1000 && !['invalid', 'stub'].includes(data.contentTier);
    // BRO-10439: a short page the tier classifier calls whole, or a cut-off copy of the article, is the page too (The
    // New Yorker's 942-char Act One notice, Time Out's opening of The Minutes). The shells above are tiered 'invalid'.
    // The tier is asked again now, because a stored one can be stale.
    onlyShortPage = !verified && !fullPage;
    if (onlyShortPage) {
      const tierNow = require('./content-quality').classifyContentTier(data).contentTier;
      if (!['complete', 'truncated'].includes(tierNow) || !require('./scorable-text').isExemptFromBodyLengthGate(data)) return true;
    }
  }
  // BRO-5183: real text arriving does not make the score real. Until the row
  // is rescored on that text its score is still the one read from the
  // invented excerpt, so a legacy web-search url row stays out while its LLM
  // score says it was read from an excerpt, or, with no such record, while a
  // rescore is pending. A score read from the page itself (an originalScore
  // with its extractor source recorded) is not from the excerpt; a bare
  // originalScore may be that step's own guess too.
  if (data.url && !(data.originalScore && data.originalScoreSource)) {
    const textSource = data.llmMetadata && data.llmMetadata.textSource && data.llmMetadata.textSource.type;
    const scoreFromExcerpt = textSource === 'excerpt' || (data.llmMetadata && data.llmMetadata.textSource && data.llmMetadata.textSource.excerptsAppended === true) || (!textSource && data.needsRescore === true)
      // A short page's old score with no record of what it was read from was the invented excerpt's.
      || (onlyShortPage && !textSource && (data.llmScore != null || data.assignedScore != null || data.originalScore));
    // BRO-5222: the scorer is how such a row gets a score read from the page,
    // so this clause cannot hold the scorer out (it deadlocked the recovered
    // Farnsworth Variety row, and audit-stuck-rescore-flags --fix then cleared
    // the flag of rows like it). The scorer is still held out when it would
    // fall back to excerpts, which for these rows are the invented ones. Ask
    // the scorer's own text picker (input-builder.ts uses it): it can prefer
    // an excerpt over a truncated page, and appends excerpts to a short page.
    if (scoreFromExcerpt) {
      if (!(opts && opts.forScoring)) return true;
      const tq = require('./text-quality');
      const best = tq.getBestTextForScoring(data);
      if (!best || best.type !== 'fullText' || !best.text ||
          best.text.includes(tq.EXCERPT_APPENDIX_MARKER)) return true;
      // BRO-5318: the picker no longer reads a legacy row's invented excerpts, so a page the
      // quality check rejects would reach the scorer as its own input. The queue's selector
      // still falls back to excerpts for such a page: that fallback means the page is unusable.
      const selection = require('./scorable-text').selectScorableText(data, {});
      if (!selection || selection.isExcerpt) return true; // null: nothing on the page is usable
    }
  }
  return false;
}


/**
 * BRO-2746: a combined-review file (isCombinedReview + combinedWith) whose url
 * names one of its co-member shows and not the show it is filed under, and
 * whose text (body or excerpts) never names that show either. That is another
 * show's review attached here, not joint coverage: a-month-in-the-country-
 * west-end-2026/thestage--sam-marlowe.json carried The Stage's CARE review url
 * and CARE excerpts, empty body, combinedWith ['care-west-end-2026'], and shipped
 * as a 72 for A Month in the Country (2026-09-02).
 * Member names come from the combinedWith ids (year/market suffix stripped), so
 * a one-word title like Care counts: the candidate set is only the file's own
 * declared co-members, not every show. A human score or wrongShow clear wins.
 * Everything lives inside the function so scoring-delta's toString() compare
 * sees an edit.
 * @param {object} data review-text record
 * @param {object} show shows.json entry the file is filed under
 * @param {{titleOf?: Map<string,string>}} [opts] co-member titles by id (default: data/shows.json)
 * @returns {boolean}
 */
function isCombinedReviewOfOtherMemberOnly(data, show, opts = {}) {
  if (!data || data.isCombinedReview !== true || !Array.isArray(data.combinedWith) || data.combinedWith.length === 0) return false;
  if (!data.url || !show || !show.title) return false;
  if (data.humanReviewScore >= 1 || data.wrongShowManualClear === true) return false;
  // wrongShowOverride is also stamped by flag-combined-reviews.js's own joint
  // recovery (wrong-production-clear.js), which is exactly the path that let the
  // incident file ship: only an override from anything else counts as a clear.
  if (data.wrongShowOverride === true && !/^flag-combined-reviews\.js/.test(String(data.wrongShowOverrideReason || ''))) return false;
  const slugify = (v) => String(v || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const baseId = require('./combined-review-utils').baseSlug;
  let hay;
  try { hay = `-${slugify(decodeURIComponent(new URL(data.url).pathname))}-`; } catch { return false; }
  const own = slugify(show.title);
  // A double bill ("The Human Voice / The Seven Deadly Sins") is often written
  // in either order: each half names this show too.
  const parts = String(show.title).split(/\s+\/\s+/).filter(Boolean);
  const ownSlugs = [own, ...(parts.length > 1 ? parts.map(slugify) : [])];
  const ownBase = baseId(show.id || '');
  if ([...ownSlugs, ...ownSlugs.map((t) => t.replace(/^(?:the|a|an)-/, '')), ownBase]
    .some((t) => t && t.length >= 3 && hay.includes(`-${t}-`))) return false;
  // A distinctive word of this show's title in the url is joint coverage too:
  // Bloomberg's ".../skinny-baldwin-pales-in-orphans-booming-hyde-stage" reviews
  // Orphans AND Jekyll & Hyde. Generic words never count.
  const GENERIC = new Set(['the', 'and', 'musical', 'play', 'show', 'review', 'reviews', 'theatre', 'theater',
    'broadway', 'london', 'west', 'new', 'york', 'story', 'life', 'love', 'night', 'house', 'live', 'part', 'with', 'from', 'this', 'that']);
  if (own.split('-').some((w) => w.length >= 4 && !GENERIC.has(w) && hay.includes(`-${w}-`))) return false;
  const namesMember = data.combinedWith.some((id) => {
    const b = baseId(id);
    if (b.length < 3 || (own && (own.includes(b) || b.includes(own)))) return false;
    return hay.includes(`-${b}-`);
  });
  const text = [data.fullText, ...require('./excerpt-fields').getExcerpts(data)]
    .filter((v) => typeof v === 'string' && v.trim()).join(' ');
  const titles = require('./show-title-variants');
  const names = parts.length > 1 ? [show.title, ...parts] : [show.title];
  const namesOwn = (t) => names.some((n) => titles.textMentionsShowTitle(t, n, { shortMinHits: 1 }));
  if (namesMember) return !text || !namesOwn(text);
  // BRO-6569: an opaque url (ft.com/content/<uuid>) names no show, so the text
  // decides alone: a body that names a co-member by its full title and never
  // this show is the co-member's review. magic-mike-live-west-end-2021 held
  // the FT Tempest review (excerpt and url) and mass-west-end-2026 the FT John
  // Proctor Is the Villain stub, both live under the wrong show. Titles come
  // from shows.json (the 4-char variant minimum keeps one-word ids out).
  // Only a paired review (up to 3 co-members: a shared index url spans
  // hundreds), and only when this show's own title is detectable at all:
  // "End" and "Red" are below the variant minimum, so their own reviews
  // would read as never naming them.
  // Opaque means the path carries no word at all (an id): a worded roundup
  // url naming no member is left to the url rule.
  const PATH_WORDS = new Set(['content', 'article', 'articles', 'news', 'review', 'reviews', 'stage', 'theatre', 'theater', 'culture', 'arts', 'html', 'edition', 'showbiz']);
  // Letters-only hex groups (deadbeef, cafe) are uuid parts, not words.
  const opaque = hay.split('-').every((w) => !/^[a-z]{4,}$/.test(w) || PATH_WORDS.has(w) || /^[a-f]+$/.test(w));
  if (!opaque || data.combinedWith.length > 3 || text.length < 150 || namesOwn(text)) return false;
  if (!titles.buildShowTitleVariants(show.title).some((v) => v.length >= 4)
    && !names.some((n) => titles.textMentionsShortTitle(n, n, 1))) return false;
  const { showsJsonPath, readShowsList } = require('./shows-json-path');
  const showsPath = showsJsonPath();
  let titleOf = opts.titleOf || (isCombinedReviewOfOtherMemberOnly._titleOfPath === showsPath ? isCombinedReviewOfOtherMemberOnly._titleOf : null);
  if (!titleOf) {
    try {
      titleOf = new Map(readShowsList(showsPath).map((s) => [s.id, s.title]));
      isCombinedReviewOfOtherMemberOnly._titleOf = titleOf;
      isCombinedReviewOfOtherMemberOnly._titleOfPath = showsPath;
    } catch { return false; /* no shows.json: only the url rule applies (not cached, so a later call retries) */ }
  }
  // A one-word co-member title is often an ordinary word ("the company of
  // dancers" is not Company): it counts only written as a name, with its
  // article ("The Tempest") or twice. Longer titles use the variant matcher.
  const esc = (v) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const asName = (v) => new RegExp(`(?<![A-Za-z0-9])${esc(v)}(?![A-Za-z0-9])`, 'g');
  const memberNamed = (t) => {
    if (titles.isNumericTitle(t)) return !!titles.textMentionsShowTitle(text, t);
    const core = t.replace(/^(?:the|a|an)\s+/i, '');
    if (core.trim().split(/\s+/).length >= 2) return !!titles.textMentionsTitle(text, t);
    return (core !== t && asName(t).test(text)) || (text.match(asName(core)) || []).length >= 2;
  };
  return data.combinedWith.some((id) => {
    const t = titleOf.get(id);
    return !!t && slugify(t) !== own && memberNamed(t);
  });
}

/**
 * BRO-3126: a "first look" piece published while the show was still in previews, scored and
 * shipped as a critic review (jane-eyre-off-west-end-2026, LBO, scored 79). Its own LLM
 * content verification had already said preview / invalid at high confidence and nothing
 * consulted it.
 *
 * DELIBERATELY NARROW. The verifier's articleType=preview verdict alone is NOT usable: on
 * 2026-10-10, 34 counted files carried preview/high/isValid:false and almost all were genuine
 * reviews the model mislabelled (NYT Waiting for Godot, Variety Scottsboro Boys, EW Fat Ham,
 * TheaterMania Primary Trust...). The body text alone is not usable either: genuine reviews
 * mention "still in previews" in passing. So this needs BOTH: the structured verdict AND the
 * article's own statement that it is a preview-period first look rather than a review.
 * A human clear on the content verification (cvNonReviewHumanCleared) always wins.
 * @param {object} data review-text record
 * @returns {boolean}
 */
function isPreviewFirstLookPiece(data) {
  // Patterns live INSIDE the function on purpose: scoring-delta.js's "guards unchanged" check
  // compares the function's toString(), which would not see module-level regex constants.
  // Recall is narrow by design (London Box Office's boilerplate and its close paraphrases); the
  // self-describing forms only, so a critic saying "I got a first look at the production" in a
  // real review is not caught.
  const FIRST_LOOK_SELF_DESCRIPTION = /(\bthis (piece|article) is a first look\b|\brather than a review of the finished production\b)/i;
  const STILL_IN_PREVIEWS = /(\bstill in previews?\b|\bduring (its|the) preview period\b|\bdoes not (officially )?open until\b|\bhas not (yet )?(officially )?opened\b)/i;
  const cv = data && data.contentVerification;
  if (!cv || cv.isValid !== false || cv.articleType !== 'preview') return false;
  if ((cv.articleTypeConfidence || cv.confidence) !== 'high') return false;
  if (cvNonReviewHumanCleared(data)) return false;
  const head = String(data.fullText || '').slice(0, 4000);
  return FIRST_LOOK_SELF_DESCRIPTION.test(head) && STILL_IN_PREVIEWS.test(head);
}

/**
 * BRO-7210: a submit-review-form record whose URL the form's own gate refuses
 * (submissionNonReviewReason, shared with review-file-writer + the validator).
 * Escape hatches: allowNonReviewUrl (human override stamped by ingest) and
 * namedNonReviewUrlManualClear.
 */
function isRefusedSubmissionUrlRecord(data) {
  return Boolean(
    data && data.source === 'submit-review-form' && data.url &&
    data.allowNonReviewUrl !== true && data.namedNonReviewUrlManualClear !== true &&
    require('./non-review-url-patterns').submissionNonReviewReason(data.url)
  );
}

/**
 * Named non-review URL rule (BRO-4101), as a pure predicate shared by
 * explainExclusion() AND rebuild-all-reviews.js's inline loop. Until
 * 2026-09-25 only explainExclusion had it, so the rule never reached
 * reviews.json (nytg /show/ listings and Stage /news/ items stayed live).
 * Scope and escape hatch are documented at its call site in explainExclusion.
 * @param {object} data review-text record
 * @returns {boolean}
 */
function isNamedNonReviewUrlRecord(data) {
  return Boolean(
    data && data.url && data.namedNonReviewUrlManualClear !== true &&
    // review-file-writer's human override (ingest --allow-non-review-url) is spread onto the record
    data.allowNonReviewUrl !== true && (
      require('./non-review-url-patterns').namedNonReviewReason(data.url, {
        // allSources entries (BRO-4386 ticket-seller product pages) are non-reviews
        // whichever path wrote them: the leak came via submit-review-form.
        allSourcesOnly: !require('./unvetted-serp-sources').isUnvettedSerpSource(data.source),
      }) ||
      // BRO-10200: film-fan, book-shop and record sites. Writers refuse these, but rows found
      // before that rule stayed includable: a Letterboxd comment on an NT Live film was live on
      // Skylight 2014, and the recheck un-hid another on No Man's Land 2016. Form rows on these
      // hosts already go out through isRefusedSubmissionUrlRecord, which keeps its own reason.
      (data.source !== 'submit-review-form' && require('./serp-non-review-url').isNonReviewHost(data.url))
    )
  );
}

// Freshness-bounded auto-clear check, shared by every wpCleared site in explainExclusion and isRejectedAtExclusion (module-level so both can call it).
// review-write-guard.js's own use of this stamp (isFreshWrongProductionAutoClear)
// is deliberately freshness-gated: a years-old stamp on a file that was
// legitimately re-flagged later must not keep suppressing exclusion forever.
// Lazy require avoids a load-order cycle — review-write-guard.js lazy-requires
// this file for wrongShowCleared.
function isFreshWpAutoCleared(d) {
  try {
    return !!require('./review-write-guard').isFreshWrongProductionAutoClear(d);
  } catch {
    return false;
  }
}

/**
 * BRO-3179: the three rebuild-loop exclusion guards that need show context,
 * shared by rebuild-all-reviews.js (which logs, counts and moves files) and
 * explainExclusion (which only names the rule). Each takes the shows.json entry
 * the file is filed under and computes everything else itself, so the two
 * callers cannot drift on bypass flags, the lane bypass, or the run window.
 */
function wrongProductionLaneBypass(data, show) {
  const { laneBypasses } = require('./opening-night-lane/trust-model');
  return laneBypasses(data, 'wrongProduction', show || {});
}

/**
 * Post-closing date guard: a review dated more than 6 months after a CLOSED
 * show's closing date is a revival / tour / later production. Uses the URL date
 * (reliable) and falls back to publishDate only when it carries a timestamp
 * (plain bulk-import dates don't correlate with real review dates).
 * Bypass: allowLateDate.
 * @returns {{exclude:boolean, effectiveDate?:Date, dateSource?:string, closingDate?:Date, monthsAfter?:number}}
 */
function evaluateLateDateGuard(data, show) {
  if (!data || !show || !show.closingDate || show.status !== 'closed' || data.allowLateDate) return { exclude: false };
  let effectiveDate = null;
  let dateSource = null;
  if (data.url) {
    const m = data.url.match(/\/(\d{4})[/-](\d{2})[/-](\d{2})/);
    if (m) {
      const ud = new Date(`${m[1]}-${m[2]}-${m[3]}`);
      if (!isNaN(ud.getTime())) { effectiveDate = ud; dateSource = 'url'; }
    }
  }
  if (!effectiveDate && data.publishDate) {
    const { parseDate } = require('./date-utils');
    const pd = parseDate(data.publishDate);
    if (pd && !isNaN(pd.getTime()) && /T\d|:\d/.test(data.publishDate)) { effectiveDate = pd; dateSource = 'publishDate'; }
  }
  if (!effectiveDate) return { exclude: false };
  const closingDate = new Date(show.closingDate);
  const monthsAfter = (effectiveDate - closingDate) / (1000 * 60 * 60 * 24 * 30);
  return { exclude: monthsAfter > 6, effectiveDate, dateSource, closingDate, monthsAfter };
}

/**
 * URL-year cross-production guard for multi-production shows: a publishDate (or
 * URL) year clearly closer to a sibling production means the file belongs in
 * that sibling's directory. The rebuild moves it there; either way it is not
 * this show's review. guardEntry is buildMultiProdYearGuard(shows)[show.id].
 * Bypass: wrongProductionManualClear, wrongProductionOverride, allowEarlyDate,
 * allowLateDate, routedFromShowId (already rerouted), opening-night lane.
 * @returns {null | {decision:object, detectedYear:number|null, yearSource:string|null}}
 */
function evaluateUrlYearGuard(data, show, guardEntry) {
  if (!data || !show || !guardEntry) return null;
  if (wrongProductionLaneBypass(data, show)
      || data.wrongProductionManualClear || data.wrongProductionOverride
      || data.allowEarlyDate || data.allowLateDate || data.routedFromShowId) return null;
  let detectedYear = null;
  let yearSource = null;
  if (data.publishDate) {
    const m = data.publishDate.match(/(20\d\d|19\d\d)/);
    if (m) { detectedYear = parseInt(m[0]); yearSource = 'publishDate'; }
  }
  if (!detectedYear && data.url) {
    // BRO-8591: skip a bare path segment that is the show's own title year
    // ("/1984/" on the show "1984"); take the first real date segment.
    const y = require('./show-title-years').firstPathYearExcludingTitle(data.url, show);
    if (y) { detectedYear = y; yearSource = 'urlYear'; }
  }
  // Run window protects mid-run reviews of long-running shows (mamma-mia-2001
  // ran 2001-2015; a 2014 NYT review must not route to mamma-mia-2025).
  const startYear = show.openingDate ? new Date(show.openingDate).getFullYear() : guardEntry.showYear;
  const endYear = show.closingDate && show.status === 'closed'
    ? new Date(show.closingDate).getFullYear()
    : new Date().getFullYear();
  const decision = pickRerouteTarget(guardEntry.showYear, guardEntry.siblings, detectedYear, [startYear, endYear]);
  return { decision, detectedYear, yearSource };
}

/**
 * Director cross-check for multi-production shows: a review in an OLDER
 * production's directory naming a NEWER production's director is filed under
 * the wrong show. directorMap is buildMultiProdDirectorGuard(shows)[show.id].
 * Bypass: routedFromShowId, humanReviewedWrongProduction === false, lane.
 * Deliberately NOT wrongProductionOverride (see wrong-production-clear.js).
 *
 * When this production lists no director, a director is skipped for a review
 * published inside this production's own run window and before the newer
 * production began: it cannot be a review of a production that had not
 * started (BRO-5373: same-director returns with no director on file, e.g. the
 * Old Vic's yearly Christmas Carol, War Horse 2018). Not applied when this
 * production names its own director: the corpus audit found reviews of later
 * productions misfiled under old shows with publishDate defaulted to the old
 * opening date (Hello, Dolly! 1978/1995, Into the Woods 1987), and the newer
 * director's name is the only signal against them. A missing or unparseable
 * date keeps the exclusion.
 * @returns {null | {dirName:string, newerId:string}}
 */
function evaluateDirectorGuard(data, show, directorMap) {
  if (!data || !directorMap || data.routedFromShowId || humanClearsWrongProduction(data)) return null;
  if (wrongProductionLaneBypass(data, show)) return null;
  // BRO-10085: the model vote read this text and said it reviews this production; a name match cannot outrank it.
  if (data.heldOutSettlement && require('./held-out-settlement').saysReview(data)) return null;
  const text = (data.fullText || require('./excerpt-fields').getExcerpts(data)[0] || '').toLowerCase();
  if (text.length < 30) return null;
  const { toDateMs } = require('./date-utils');
  const publishMs = data.publishDate ? toDateMs(data.publishDate) : NaN;
  const listsOwnDirector = ((show && show.creativeTeam) || []).some(ct => ct && /director/i.test(ct.role || ''));
  const inOwnWindow = !listsOwnDirector && !isNaN(publishMs) && isReviewWithinOwnProductionWindow(show, data.publishDate);
  for (const [dirName, entry] of directorMap) {
    if (!text.includes(dirName)) continue;
    const newerStartMs = entry.newerStart ? toDateMs(entry.newerStart) : NaN;
    if (inOwnWindow && !isNaN(newerStartMs) && publishMs < newerStartMs) continue;
    return { dirName, newerId: entry.newerId };
  }
  return null;
}

// explainExclusion has no shows list, so it builds the two multi-production
// lookups once from data/shows.json (same lazy pattern as getCriticRegistry).
// Missing/unreadable shows.json -> empty lookups (the guards simply don't fire).
// Keyed by the shows.json path (BRO-8107): SHOWS_JSON_PATH points a test at a
// fixture instead of the live corpus, and a change of path rebuilds the lookups.
let _multiProdGuardsCache = null;
let _multiProdGuardsPath = null;
function getMultiProdGuards() {
  const { showsJsonPath, readShowsList } = require('./shows-json-path');
  const p = showsJsonPath();
  if (_multiProdGuardsCache && _multiProdGuardsPath === p) return _multiProdGuardsCache;
  let shows = [];
  try { shows = readShowsList(p); } catch { /* fall through with no shows */ }
  return setMultiProdGuardShows(shows);
}
/** Test seam (and cache reset): build the lookups from an explicit shows list. */
function setMultiProdGuardShows(shows) {
  const { buildMultiProdDirectorGuard, buildPriorProductionDirectors } = require('./prior-run-sibling');
  _multiProdGuardsPath = require('./shows-json-path').showsJsonPath();
  _multiProdGuardsCache = {
    year: buildMultiProdYearGuard(shows || []),
    director: buildMultiProdDirectorGuard(shows || []),
    priorDirectors: buildPriorProductionDirectors(shows || [], _isStageDirectorRole),
  };
  return _multiProdGuardsCache;
}

/**
 * fullTextWrongAuthor is a soft flag stamped when the fetched text's byline did not
 * match criticName. It goes stale when criticName is later repaired (a first name
 * expanded to the full name, say) and the text's own byline now attests it: the text
 * is by that critic, so the flag no longer means anything (BRO-5795: theater-pizzazz
 * Alix Cohen, Safe House, 84, dropped for weeks after criticNameRepair "Alix" ->
 * "Alix Cohen" because nothing cleared the flag and no _authorMismatch breadcrumb
 * existed for collect-review-texts's own stale-flag clear to key on).
 * Rebuild and explainExclusion both call this, so they cannot disagree.
 */
function isFullTextWrongAuthorActive(data) {
  if (!data || data.fullTextWrongAuthor !== true) return false;
  // apply-audit-flags.js stamps this flag for AP wire text in a non-AP file; that text often prints a
  // byline too, so byline attestation says nothing about it and the flag stands.
  if (/^AP wire/i.test(String(data._authorMismatch || ''))) return true;
  return !require('./byline-attestation').isBylineAttestedInText(data.criticName, data.fullText);
}

/**
 * Canonical rejectionReason exclusion (BRO-4404). explainExclusion AND
 * rebuild-all-reviews.js both call this — rebuild used to carry a narrower inline
 * copy (structural-star exception only), so JSON-LD-star and excerpt-scored
 * not_a_review files were includable per the guards but dropped by rebuild.
 * Returns true when the file must be excluded.
 */
function isRejectedByReasonExclusion(data, opts) {
  if (!data) return false;
  if (data.rejectionReason) {
    // BRO-6225: the not_a_review a head-of-article CV promotion wrote is as advisory as the flag.
    if (isCvPartialWindowAdvisory(data, opts)) return false;
    // BRO-6745: same for the not_a_review a CV promotion wrote from a body the file has since replaced.
    if (data.rejectionReason === 'not_a_review'
      && /^CV-promoted \(not a review\):/.test(String(data.isNonReviewReason || ''))
      && isStaleCvNonReviewVerdictOverruled(data)) return false;
    // BRO-7331: same for a not_a_review stamped before a url correction whose refetch was re-verified as a review.
    if (data.rejectionReason === 'not_a_review' && isNonReviewDemotedByFreshCV(data, opts)
      && isUrlCorrectedReverifiedReview(data)) return false;
    // BRO-5238: a human wrong-production clear (wrongProductionManualClear /
    // wrongProductionOverride / humanReviewedWrongProduction:false) overrides a
    // 'wrong_production' rejection, exactly as isRejectedAtExclusion already
    // honours it for the rejectedAt stamp. Without this the clear only worked
    // if a second plan also nulled rejectionReason (BRO-4891 theupcoming).
    if (data.rejectionReason === 'wrong_production' && rejectedAtHumanCleared(data)) return false;
    // A person said the file IS a review (nonReviewManualClear): an ensemble not_a_review stamp on it predates that
    // clear, since the scorer no longer re-stamps cleared files (human-cleared-rejection.js, BRO-4838). Without this the
    // clear only worked if a second plan also nulled rejectionReason (BRO-6910: Theatrely on Waiting for Lefty).
    if (nonReviewRejectionHumanCleared(data)) return false;
    // BRO-7050: an ensemble-only rejection of an aggregator-listed / full-text-scored review is advisory.
    if (soloVerdictHeld(data, 'rejection').held) return false;
    const isJsonLdStarNotAReview = data.rejectionReason === 'not_a_review' &&
      (data.originalScoreSource === 'json-ld' || data.aggregatorStarsSource === 'json-ld') &&
      require('./score-extractors').KNOWN_STAR_OUTLETS.has(data.outletId);
    // Excerpt-sourced fallback: 'not_a_review' fires when the FULLTEXT fetch itself was
    // garbage (paywall bounce page, archive snapshot of a "your subscription has lapsed"
    // notice) — a fetch-quality failure, not evidence the review doesn't exist. When the
    // file also carries an aggregator excerpt (BWW/DTLI/Show-Score/...) with a real star
    // rating, that content is independent of the bad fullText and is scoreable via the
    // excerpt path (mirrors the #501/#502 fullText:null+bwwExcerpt fix for the case where
    // fullText is present but junk instead of absent). Confirmed live 2026-08-01:
    // times-uk--clive-davis.json on the-comedy-about-spies-west-end-2026 — fullText was a
    // Wayback snapshot of a Times subscription-lapsed page (correctly not_a_review), but
    // bwwExcerpt held a real review quote and aggregatorStars held Show-Score's 4/5.
    // Scoped to 'not_a_review' only — 'garbage_text' is a stronger, collector-time signal.
    // hasStructuralStarScore (below) is the one exception that DOES cover 'garbage_text' —
    // it isn't reading the rejected prose, it's reading page markup, so the reason the
    // prose was rejected doesn't matter.
    return !isJsonLdStarNotAReview && !hasIndependentExcerptScore(data) && !hasStructuralStarScore(data);
  }
  return false;
}

/**
 * BRO-6190: the body is a registration-wall stub (Telegraph sign-up form behind
 * a byline) or a short paywall/error page under a rejected manual tier (NYDN, FT),
 * so the LLM rated boilerplate. Excluded unless a score exists that never read
 * that body: page-markup stars (telegraph-svg-stars etc.) or aggregator stars.
 * Own carve-out, not hasStructuralStarScore: that one only applies to files
 * already carrying a not_a_review/garbage_text rejection, which these lack.
 * The invalid tier alone does not exclude in the rebuild, so this is the
 * exclusion. Pure.
 */
function getBodyStubExclusionReason(data) {
  if (!data) return null;
  const wallStub = require('./paywall-detector').isRegistrationWallStub(data.fullText);
  const tier = !wallStub && data.manualContentTier
    ? require('./content-quality').classifyContentTier(data) : null;
  if (!wallStub && tier?.manualOverrideRejected !== true) return null;
  const source = data.scoreSource || data.originalScoreSource;
  const markupStar = STRUCTURAL_STAR_SOURCES.has(source) && data.originalScoreCleared !== true
    && typeof data.originalScoreNormalized === 'number'
    && data.originalScoreNormalized >= 1 && data.originalScoreNormalized <= 100;
  const aggregatorStar = data.aggregatorStars != null && data.aggregatorStars !== '';
  if (markupStar || aggregatorStar || hasIndependentExcerptScore(data)) return null;
  return /^Garbage content: Error\/404 page/.test(tier?.tierReason || '')
    ? 'errorPage' : 'registrationWallStub';
}

// Compatibility predicate for the rebuild's aggregate body-stub counter.
function isRegistrationWallStubExclusion(data) {
  return getBodyStubExclusionReason(data) !== null;
}

/**
 * Canonical rejectedAt exclusion (BRO-4404); see isRejectedByReasonExclusion.
 * Returns true when the file must be excluded.
 */
function isRejectedAtExclusion(data) {
  if (!data) return false;
  if (data.rejectedAt && typeof data.rejectedAt === 'string') {
    // BRO-7050: the rejectedAt stamp is the same ensemble verdict as rejectionReason; one hold covers both.
    if (data.rejectionReason && soloVerdictHeld(data, 'rejection').held) return false;
    const reFetched = isTimestampAfter(data.textFetchedAt, data.rejectedAt);
    const wpCleared = rejectedAtHumanCleared(data) || isFreshWpAutoCleared(data) || nonReviewRejectionHumanCleared(data);
    // Exception 3: matches the rejectionReason exception — not_a_review + json-ld star
    // from a known star outlet clears the rejectedAt gate as well.
    const isJsonLdStarNotAReview = data.rejectionReason === 'not_a_review' &&
      (data.originalScoreSource === 'json-ld' || data.aggregatorStarsSource === 'json-ld') &&
      require('./score-extractors').KNOWN_STAR_OUTLETS.has(data.outletId);
    // Exception 4: matches the rejectionReason exception above — an
    // independent aggregator excerpt + star rating clears the rejectedAt gate too, for
    // the same reason: the rejection was about the fullText fetch, not this content.
    // Exception 5: matches hasStructuralStarScore above — a markup-based star score
    // never read the rejected prose, so it clears the rejectedAt gate too.
    return !reFetched && !wpCleared && !isJsonLdStarNotAReview && !hasIndependentExcerptScore(data) && !hasStructuralStarScore(data);
  }
  return false;
}

/**
 * BRO-5129: rebuild-all-reviews.js exclusions a per-file mirror cannot derive, so
 * explainExclusion() defers to the rebuild's own per-show list for them (opt-in,
 * opts.rebuildExclusions). Two kinds:
 *   - cross-file passes: which of two files survives depends on the other file, the
 *     processing order, or the whole corpus (dedup by text fingerprint, byline twins,
 *     N-hop duplicate cycles, post-processing outlet dedup, prior-run supersession);
 *   - score state: skippedNoScore is "includable, not scored yet". The scorer's
 *     eligibility delegates to explainExclusion, so the mirror must keep these
 *     includable or they would never get scored.
 * Every per-file rule (cross-market, invalid URL, pre-opening date, ...) stays OUT of
 * this list: those disagreements are real mirror gaps and the census must keep
 * counting them. tests/unit/explain-exclusion-mirror-inventory.test.mjs pins each
 * name to a real logExclusion key in the rebuild.
 */
const REBUILD_ONLY_PASS_REASONS = new Set([
  'skippedDuplicateText',
  'skippedDuplicateTextInheritedFlag',
  'skippedUnknownCriticDedup',
  'skippedCrossShowDupe',
  'skippedWithinShowDupe',
  'skippedSameArticleNamedTwin',
  'skippedPlaceholderBylineTwin',
  'skippedGluedBylineTwin',
  'skippedCircularDuplicateTiebreak',
  'skippedCrossOutletFingerprintDedup',
  'skippedMultiCriticOutletDedup',
  'skippedOutletNameDedup',
  'skippedFinalSameUrlDedup',
  'priorRunSuperseded',
  'skippedNoScore',
]);

// BRO-5129: mirror rules meaning "this file is a copy of another review". A
// duplicateOf copy whose reference is excluded for one of these is not
// recovered (it would double-count the original), unless the copy's text is
// confirmed different (duplicateOfCopyRefVerdict, BRO-5909). Known risk,
// unmeasured without review texts: isSyndicatedDuplicate and personalRepost do
// not confirm the original is on file, so a mis-pointed copy could ship zero.
const DUPLICATE_OF_COPY_REF_REASONS = new Set([
  'personalRepost',
  'crossOutletDuplicate',
  'isSyndicatedDuplicate',
  'knownSyndicationSecondary',
  'duplicateOfCircularTiebreak',
  // BRO-8917: a copy of a copy. explainExclusion returns 'duplicateOf' for a reference whose original exists and is not
  // itself a copy, so a copy pointing at an excluded copy of the same article is the same review twice. Without this, a stale
  // totaltheater1--unknown.json pointing at the excluded totaltheater1--totaltheater.json shipped the same Sheward review twice.
  'duplicateOf',
]);

/**
 * BRO-5909: true when a duplicateOf reference is excluded because it is itself
 * a copy of another review. The rebuild, scoring-delta and the census mirror
 * all ask this one predicate, so a duplicateOf copy of such a reference stays
 * out everywhere instead of shipping the original review twice.
 * @param {object} refData - the parsed reference file
 * @param {object} show - the show record the file belongs to
 * @param {string} refPath - reference file path
 * @param {object} data - the duplicateOf copy being judged
 * @returns {boolean}
 */
function duplicateOfRefIsCopy(refData, show, refPath, data) {
  return duplicateOfCopyRefVerdict(explainExclusion(refData, show, refPath), data, refData);
}

/**
 * The decision half of duplicateOfRefIsCopy, for callers that already hold the
 * reference's exclusion reason (the census mirror). A pointer whose text is
 * confirmed to be a DIFFERENT article is stale (BRO-5501): the copy is its own
 * review and ships, so a wrong duplicateOf cannot drop the only copy.
 */
function duplicateOfCopyRefVerdict(refReason, data, refData) {
  if (!DUPLICATE_OF_COPY_REF_REASONS.has(refReason)) return false;
  return !(data && refData && textsConfirmedDifferent(data.fullText, refData.fullText));
}

/**
 * The rebuild's reason for a file it dropped in one of REBUILD_ONLY_PASS_REASONS, or null.
 * @param {string} filePath - review file path (only the basename is used)
 * @param {Object<string,string>} rebuildExclusions - { file: statKey } for the file's show
 * @returns {string|null}
 */
function rebuildOnlyPassExclusion(filePath, rebuildExclusions) {
  if (!filePath || !rebuildExclusions) return null;
  const file = require('path').basename(filePath);
  if (!Object.prototype.hasOwnProperty.call(rebuildExclusions, file)) return null;
  const reason = rebuildExclusions[file];
  return REBUILD_ONLY_PASS_REASONS.has(reason) ? reason : null;
}

/**
 * BRO-2453: the four consecutive early per-file gates (BRO-4890, BRO-3126, BRO-2746), in the order
 * the rebuild loop applies them. One shared decision for rebuild-all-reviews.js, explainExclusion
 * and scoring-delta.js decideInclusion, replacing three hand-kept copies.
 * @param {object} data - review-text file
 * @param {object} show - shows.json entry
 * @param {{opts?: object, tolerateMissing?: boolean, guards?: object}} [cfg] - opts goes ONLY to
 *   isUnverifiableWebSearchRow (it alone reads opts.forScoring). guards lets scoring-delta replay
 *   a baseline module; tolerateMissing skips a predicate the module lacks (older BASE_REF), never
 *   set it from rebuild or explainExclusion.
 * @returns {{statKey: string, reason: string}|null}
 */
function decideEarlyFileExclusion(data, show, cfg = {}) {
  const g = cfg.guards || {
    isCancelledBeforeOpeningShow, isUnverifiableWebSearchRow, isPreviewFirstLookPiece, isCombinedReviewOfOtherMemberOnly,
  };
  const call = (name, ...args) => {
    if (typeof g[name] !== 'function') {
      if (cfg.tolerateMissing) return false;
      throw new Error('decideEarlyFileExclusion: missing predicate ' + name);
    }
    return g[name](...args);
  };
  for (const [name, statKey, reason, args] of [
    ['isCancelledBeforeOpeningShow', 'skippedCancelledBeforeOpening', 'cancelledBeforeOpening', [show]],
    ['isUnverifiableWebSearchRow', 'skippedUnverifiableWebSearchRow', 'unverifiableWebSearchRow', [data, cfg.opts]],
    ['isPreviewFirstLookPiece', 'skippedPreviewFirstLookPiece', 'previewFirstLookPiece', [data]],
    ['isCombinedReviewOfOtherMemberOnly', 'skippedCombinedReviewOfOtherMemberOnly', 'combinedReviewOfOtherMemberOnly', [data, show]],
  ]) {
    if (call(name, ...args)) return { statKey, reason };
  }
  return null;
}

/**
 * Show-level skips the rebuild applies before it reads any review file: an 'upcoming' show, or a
 * Broadway-category show still in 'previews'. explainExclusion is per-review and returns null for
 * these, so a file could read "includable" yet be absent from reviews.json (BRO-5795: zeal-nyc on
 * Tosca, a prior-season review filed under the not-yet-open November run). Mirrors the two
 * logExclusion("skippedUpcomingShows" / "skippedPreviewsShows") gates in rebuild-all-reviews.js.
 * @param {object} show - shows.json entry
 * @returns {'upcomingShow'|'previewsShow'|null}
 */
function explainShowLevelExclusion(show) {
  if (!show) return null;
  if (show.status === 'upcoming') return 'upcomingShow';
  if (show.status === 'previews' && (show.category || 'broadway') === 'broadway') return 'previewsShow';
  return null;
}

/**
 * @param {Object} [opts]
 * @param {boolean} [opts.forScoring] - the LLM scorer's eligibility (isScoreable) only: a legacy
 *   web-search row whose score came from an excerpt stays scoreable when its page text is
 *   scoreable, so it can be rescored (BRO-5222). Never pass it from a rebuild/inclusion path.
 * @param {boolean} [opts.ignoreCrossOutletDuplicate] - internal (BRO-5265): skip the
 *   crossOutletDuplicate gate. Only cross-outlet-cycle.js's "excluded otherwise" probe passes it.
 * @param {Object<string,string>} [opts.rebuildExclusions] - BRO-5129: the rebuild's own per-show
 *   list ({ file: statKey }, data/audit/rebuild-exclusions-<show>.json). When the per-file chain
 *   says "included", a file the rebuild dropped in a pass this function cannot see (see
 *   rebuildOnlyPassExclusion) returns that statKey. Read-only consumers (exclusion-rule-census.js)
 *   only; never pass it from the rebuild or the scorer, it would feed a run's output back into it.
 */
function explainExclusion(data, show, filePath, opts) {
  if (opts && opts.rebuildExclusions) {
    const { rebuildExclusions, ...rest } = opts;
    const own = explainExclusion(data, show, filePath, { ...rest, alignDuplicateOfWithRebuild: true });
    return own !== null ? own : rebuildOnlyPassExclusion(filePath, rebuildExclusions);
  }
  if (!data) return 'no-data';
  // BRO-9534: a per-show sidecar (_blocklist.json, _ingest-rejections.json) is not a review; without this the
  // census read 42 _blocklist.json files as noTextOrScoreSignal reviews.
  if (typeof filePath === 'string' && require('./review-text-sidecars').isReviewTextSidecar(require('path').basename(filePath))) return 'sidecar-not-review';
  // BRO-4890: show-level and unverifiable-row exclusions run first; the rebuild loop and
  // scoring-delta.js decideInclusion mirror them in the same order.
  const early = decideEarlyFileExclusion(data, show, { opts });
  if (early) return early.reason;
  // BRO-4806: opening-night lane reviews (provenance + productionVerified:"aggregator") are exempt from the guards in
  // trust-model LANE_BYPASSED_GUARDS and from nothing else. One predicate, called per guard; rebuild-all-reviews.js's
  // inline gates call the same one.
  const { laneBypasses } = require('./opening-night-lane/trust-model');
  const laneOk = (guard) => laneBypasses(data, guard, show || {});

  // BRO-931 #3 — preview-period scraping poisons opening night dedup.
  // isPreviewPlaceholder is stamped by gather-reviews.js (while show.status is
  // 'previews' or openingDate is future) and by opening-night-poller.js's
  // pre-wipe pass, but until this check existed nothing in the rebuild
  // INCLUSION gate ever read it — mergeReviews()/the URL-rediscovery bypass
  // consumed it, but a placeholder that happens to carry an aggregator signal
  // (ShowScore/DTLI/BWW rating picked up during previews) passed the generic
  // hasText/hasAggregatorSignal check below and could ship into reviews.json
  // permanently unless a post-opening write happened to land on the exact
  // same outlet+critic dedupKey. As of this fix, is-scoreable.ts (which
  // delegates to isIncludableForRebuild) also stops scoring these files going
  // forward — a deliberate, desirable side effect, not an accident.
  // Escape hatch mirrors the wpCleared pattern used by every other
  // categorical "content is wrong" check in this function (see wrongProduction
  // below) rather than inventing a new field: a human who has verified a
  // preview-period file is genuinely correct content, or an ensemble score
  // that already landed on it (legacy files scored before this fix shipped —
  // see clear-failure-flags.js's isPreviewPlaceholder rule for the auto-clear
  // going forward), both override the placeholder flag.
  if (data.isPreviewPlaceholder === true) {
    const placeholderCleared =
      data.wrongProductionManualClear === true ||
      data.wrongProductionOverride === true ||
      humanClearsWrongProduction(data) ||
      data.humanReviewScore != null ||
      !!(data.llmScore && data.llmScore.score != null);
    if (!placeholderCleared) return 'previewPlaceholder';
  }

  // S3-T6: CV-promotion-deferred reviews are explicitly includable.
  //
  // The defer mechanism (S3-T5, scripts/rebuild-all-reviews.js) sets
  // `flaggedForReview=true` + `flagReason='cv-promotion-deferred'` when the
  // LLM-CV pass would otherwise promote a long-biographical-lead review to
  // `wrongShow=true`. The defer prevents that silent rejection at outlets
  // whose house style legitimately opens with biographical framing
  // (`cvStyle: 'long-biographical'` in outlet-registry.json).
  //
  // BRO-2776: this comment previously said `'biographical-lead'`, which is NOT
  // a value outlet-canonicalize.js accepts. getCvStyle() fell back to
  // 'standard' silently, so anyone following this comment armed nothing and
  // was told nothing. The canonical vocabulary is VALID_CV_STYLES in
  // scripts/lib/outlet-canonicalize.js; audit-outlet-registry.js now rejects
  // anything else at write time.
  //
  // These reviews must continue to appear in reviews.json AND be scored
  // normally — the defer is about NOT being silently wrongShow'd, not about
  // exclusion. We intentionally do not gate this on outletId or anything
  // else; the specific `flagReason` value is sufficient (it is set only by
  // the S3-T5 deferral logic in rebuild-all-reviews.js, search
  // "cv-promotion-deferred").
  //
  // No `return true` here — that would override other legitimate exclusion
  // rules (e.g. a separately-set wrongProduction). Instead, this comment
  // documents the contract so a future contributor doesn't accidentally
  // reject these reviews via a generic `flaggedForReview === true` check.
  // The existing rules below already do the right thing because none of
  // them gate on `flaggedForReview` or this specific `flagReason`.
  //
  // Cross-ref: memory/feedback_includability_predicates_must_be_canonical.md
  // (every flag lives in the central guard).

  // wrongProduction — excluded unless cleared by one of three override flags
  // or a freshness-bounded self-heal auto-clear (BRO-167/task #1017 follow-up:
  // this is the 4th copy-pasted wpCleared check, checked FIRST of the 4, and
  // was missed by both task #1017 fix commits (e8f88878b24, aa65ba15880),
  // which only touched the 3 downstream gates below. A file with a fresh
  // auto-clear stamp never reached those — it was excluded right here.)
  //
  // In-window + slug-match veto (audit S6-T4, BRO-4204): a CV/classifier-
  // sourced flag on a review whose URL slug names the show, published inside
  // the production's own run window, is a low-confidence flag — it does not
  // exclude. Mirrored by rebuild-all-reviews.js's inline gate and
  // scoring-delta.js; see cvFlagVetoedInWindow for the provenance scope.
  if (data.wrongProduction === true && !laneOk('wrongProduction')) {
    const cleared =
      data.wrongProductionManualClear === true ||
      data.wrongProductionOverride === true ||
      humanClearsWrongProduction(data) ||
      isFreshWpAutoCleared(data);
    if (!cleared && !cvFlagVetoedInWindow(data, show, 'wrongProduction')) return 'wrongProduction';
  }

  // wrongShow — manual clears via wrongShowCleared() (5-flag check, single
  // source of truth shared with the other gates). If a human has verified the
  // correct production, that also means the correct show — the LLM ensemble's
  // wrong_show rejection for Giant (Mark Rosenblatt play vs musical) on
  // 2026-04-22 is exactly this case: LLM knew "Giant the musical" from
  // training and mis-identified the Broadway play as the wrong show.
  // BRO-4317: kept broader than the rebuild's own wrongShow gate on purpose.
  // Narrowing it to wrongShowExplicitlyCleared changed duplicateOfInheritedFlag
  // for titanique-2026 theatermania (a production-level clear whose duplicate
  // ships), dropping a live review; the wrong_content branch below still needs
  // the explicit clear, so those files stay excluded here as before.
  //
  // Stale-flag override (Notion 34e637c5-416f-8121): when no manual clear is
  // set but the data + URL signals strongly indicate a real review of THIS
  // show, isLikelyStaleWrongShow defers to the rebuild. Conservative — see
  // helper docstring for the full filter chain.
  //
  // In-window + slug-match veto (audit S6-T4): same rule as the
  // wrongProduction branch above, for CV-promoted / classifier wrongShow.
  if (data.wrongShow === true && !laneOk('wrongProduction')) {
    if (!wrongShowCleared(data) && !isLikelyStaleWrongShow(data, show)
        && !cvFlagVetoedInWindow(data, show, 'wrongShow')) return 'wrongShow';
  }
  if (data.wrongAttribution === true) return 'wrongAttribution';
  // outletDomainUnvalidated (task #1926, paranormal-activity-2026 incident):
  // outletId is a REGISTERED outlet whose domain/domainAliases don't match
  // data.url's host — an operator-supplied outletId (submit-review-form /
  // audit-aggregator-gap auto-ingest) borrowing a registered outlet's tier
  // weight. Recomputed FRESH every call rather than trusting the stored
  // domainUnvalidated/domainUnvalidatedReason flags — the real specimen's
  // stored reason still names an outletId a later merge overwrote without
  // re-validating, so gating on the stale flag would have missed it. Escape
  // hatch: explainOutletDomainMismatch honors allowUnvalidatedDomain + reason
  // + the same 8-field manual-protection set ingest-manual-review.js stamps
  // (memory/feedback_manual_review_protection_fields.md) — an operator who
  // wants to legitimize a borrowed-tier domain mismatch must carry the same
  // verification signals as any other manually-cleared review, not a
  // narrower one-off pair.
  //
  // This is a MIRROR, not the sole gate: rebuild-all-reviews.js's actual
  // scoring-corpus loop calls explainOutletDomainMismatch directly (its own
  // inline check, same pattern as its isNonReview/wrongShow checks a few
  // lines up in that file) — see that file's comment for why this function
  // alone doesn't stop the real rebuild.
  {
    const { explainOutletDomainMismatch } = require('./outlet-domain-validation');
    const { loadOutletRegistry } = require('./review-normalization');
    if (explainOutletDomainMismatch(data, loadOutletRegistry())) return 'outletDomainUnvalidated';
  }
  // Pre-opening temporal gate: a never-opened show cannot carry reviews
  // published long before its own previews window (helper honors priorRuns +
  // every manual-clear/early-date override — see its docstring).
  if (isPrematureReviewForUnopenedShow(data, show)) return 'prematureForUnopenedShow';
  // BRO-3179: the rebuild's three context guards, same helpers it calls.
  if (show && show.id) {
    if (evaluateLateDateGuard(data, show).exclude) return 'lateDateMismatch';
    const mp = getMultiProdGuards();
    const urlYear = evaluateUrlYearGuard(data, show, mp.year[show.id]);
    if (urlYear && urlYear.decision.action === 'reroute') return 'urlYearReroute';
    if (evaluateDirectorGuard(data, show, mp.director[show.id])) return 'directorMismatch';
  }
  // duplicateOf: when filePath is provided, mirror rebuild-all-reviews.js's
  // circular-duplicate-recovery logic (BUG F / Heated Rivalry nyt-theater--*
  // pair, 2026-05-27). The rebuild keeps the lexically-LOWER filename when
  // two files mutually point at each other with the same fullText fingerprint;
  // pre-fix the LLM scorer skipped both, leaving the kept file unscored and
  // absent from reviews.json. When filePath is undefined we fall back to the
  // historical "skip on any duplicateOf" behavior — recovery is opt-in.
  // Matching rebuild logic: scripts/rebuild-all-reviews.js ~lines 2269-2431.
  if (data.duplicateOf) {
    if (!filePath) return 'duplicateOf';
    const pathMod = require('path');
    const fsMod = require('fs');
    const showDir = pathMod.dirname(filePath);
    const thisFile = pathMod.basename(filePath);
    const refPath = pathMod.join(showDir, data.duplicateOf);
    let refData = null;
    try {
      refData = JSON.parse(fsMod.readFileSync(refPath, 'utf8'));
    } catch {
      // Stale pointer — rebuild keeps this file in that case (refAlsoDupe=true
      // branch on read failure means we drop out of the skip path).
      // Don't return — fall through to the remaining guards below.
      refData = undefined;
    }
    if (refData !== undefined) {
      // isCircular checks BOTH fields independently (not an OR'd single value)
      // — matches rebuild-all-reviews.js's `refData.duplicateOf === file ||
      // refData.duplicateTextOf === file`. Codex ship-check finding (BRO-2317):
      // the previous `refData.duplicateOf || refData.duplicateTextOf` form
      // short-circuits on the first truthy field, so a refData carrying an
      // unrelated duplicateOf would never even look at duplicateTextOf, missing
      // a real circular back-pointer through that field.
      const isCircular = !!(refData.duplicateOf === thisFile || refData.duplicateTextOf === thisFile);
      // sameUrl is a strictly stronger same-article signal than the fingerprint
      // and must count as circularSameText too — mirrors rebuild-all-reviews.js
      // (see its comment for why the fingerprint alone is fragile to a scrape
      // artifact prepended to just one copy, e.g. task #1627's Times
      // quiz-widget prefix on this SAME show family).
      const sameUrl = !!(data.url && refData.url && data.url === refData.url);
      if (isCircular && data.fullText && refData.fullText) {
        const { computeContentFingerprint } = require('./content-quality');
        const a = computeContentFingerprint(data.fullText);
        const b = computeContentFingerprint(refData.fullText);
        const circularSameText = !!(a && b && a === b) || sameUrl;
        if (circularSameText) {
          // Tiebreak: keep lexicographically-LOWER filename. Matches rebuild's
          // `file > data.duplicateOf` skip condition (we skip when greater).
          if (thisFile > data.duplicateOf) return 'duplicateOfCircularTiebreak';
          // else: lexically lower → ALLOW (fall through to remaining guards).
        } else {
          // Circular with DIFFERENT text — rebuild treats these as legitimate
          // separate reviews (duplicateOf wrongly set). Both sides kept.
          // Fall through.
        }
      } else if (isCircular && sameUrl) {
        // Circular + confirmed same URL but missing fullText on one/both
        // sides — same-URL alone is enough to tiebreak (matches rebuild).
        if (thisFile > data.duplicateOf) return 'duplicateOfCircularTiebreak';
      } else if (isCircular) {
        // Circular but no fingerprint or URL confirmation available — can't
        // confirm true duplication, so fall through rather than guess.
      } else {
        // Non-circular: does refData carry its OWN unresolved duplicateOf
        // verdict? BRO-2317: the reference's duplicateTextOf field is
        // deliberately EXCLUDED from this check. duplicateTextOf is a
        // TEXT-STORAGE annotation set by collect-review-texts.js's own
        // content-fingerprint dedup pass — it means "my content also matches
        // some sibling", not "I am excluded/at risk", and never by itself
        // triggers refData's OWN exclusion (this function does not check
        // `data.duplicateTextOf` anywhere as a self-exclusion trigger — see
        // this function's docstring, "Intentionally NOT excluded"). Folding
        // it into "reference is also a dupe, recover me" was the root cause
        // of BRO-2317: a cluster winner that legitimately holds its own
        // fullText AND carries a duplicateTextOf pointing at one of its own
        // losers (from that same dedup pass) made every OTHER, non-circular
        // loser in the cluster look like it pointed at "a dupe pointing
        // elsewhere" and silently fall through unexcluded — reviews.json got
        // duplicate URLs and validate-data.js's NEW-duplicate-URL gate failed
        // on main + all 17 open PRs (loves-labours-lost-globe-west-end-2026,
        // 2026-08-26). refData.duplicateOf, by contrast, IS a real unresolved
        // verdict regardless of content, so it always still counts.
        if (refData.duplicateOf) {
          // Reference also a dupe but pointing elsewhere (not back at us) —
          // rebuild's `refAlsoDupe` branch lets this through. Fall through.
          // BRO-8917 (census mirror of duplicate-of-exclusion.js): except a same-URL copy of a copy, which the rebuild
          // now excludes when the reference is excluded as a copy.
          if (opts && opts.alignDuplicateOfWithRebuild && data.url && refData.url && data.url === refData.url
              && refData.duplicateOf !== require('path').basename(filePath)
              && duplicateOfCopyRefVerdict(explainExclusion(refData, show, refPath), data, refData)) {
            // ... and only when the chain ends at a live original (the rebuild keeps the copy otherwise).
            try {
              const endPath = require('path').join(require('path').dirname(refPath), refData.duplicateOf);
              const end = JSON.parse(require('fs').readFileSync(endPath, 'utf8'));
              if (explainExclusion(end, show, endPath) === null) return 'duplicateOf';
            } catch { /* unreadable end: stay recovered */ }
          }
        } else if (opts && opts.alignDuplicateOfWithRebuild) {
          // BRO-5129, census path only (set by the opts.rebuildExclusions
          // wrapper): model the rebuild's refExcluded recovery. Every other
          // caller (scorer, rebuild's own reference checks, audits) takes the
          // unchanged branch below.
          const refReason = explainExclusion(refData, show, refPath);
          if (refReason === null) return 'duplicateOf';
          // Reference excluded for wrong content this copy shares — the
          // rebuild's skippedDuplicateOfInheritedFlag (BRO-5501 different
          // text still opts out inside duplicateOfInheritedFlag).
          if (duplicateOfInheritedFlag(data, refData, show, refPath)) return 'duplicateOf';
          // Reference excluded because it is itself a copy of another
          // review: recovering this copy would ship that review twice, so
          // the mirror keeps it out even where the rebuild recovers it, and
          // the census reports the disagreement.
          if (duplicateOfCopyRefVerdict(refReason, data, refData)) return 'duplicateOf';
          // Any other reference exclusion (wrongAttribution, bodyless score,
          // ...): the rebuild recovers this copy. Fall through to its own
          // guards. Known gap: the rebuild also counts a pre-window
          // publishDate on the reference as refExcluded; this does not.
        } else if (
          // BRO-5501 parity with rebuild-all-reviews.js: a pointer at a
          // content-flagged twin whose text is a DIFFERENT article no longer
          // inherits the flag there, so this predicate must not exclude it
          // either (it would never get scored otherwise).
          textsConfirmedDifferent(data.fullText, refData.fullText) &&
          ['wrongShow', 'wrongProduction', 'nonReview'].includes(explainExclusion(refData, show, refPath))
        ) {
          // Fall through to the remaining guards on this file's own fields.
        } else {
          // Reference exists and carries no unresolved duplicateOf of its
          // own → legitimate dup, skip.
          return 'duplicateOf';
        }
      }
    }
  }
  if (data.isRoundupArticle === true && !isLikelyStaleRoundupFlag(data) && !laneOk('roundupUrlSwap')) return 'isRoundupArticle';
  // BRO-2403: critic's personal site reposting their staff review double-counts them.
  if (require('./personal-repost-sites').personalRepostParent(data)) return 'personalRepost';
  // Unflagged roundup pages (flag setter is enrichment-gated; parity with rebuild's
  // inclusion gate so scoring never scores what rebuild excludes — ship-check 2026-07-10)
  if (isRoundupPageAsReview(data) && !laneOk('roundupUrlSwap')) return 'roundupPageAsReview';
  // Blocked review URLs (google redirect wrappers, ticket pages, aggregator/roundup
  // domains, social media). Rebuild has auto-rejected these since the gather-time
  // guard was added (rebuild-all-reviews.js "skippedBlockedUrl" — rebuild does NOT
  // delegate its main flow to this predicate, so its inline check stays as the
  // enforcement). This mirror keeps external callers in parity: without it,
  // check-review-count-drift counted blocklist-dropped files as "suppressed"
  // forever, and those false suppressions padded the JCS broadcast-block warnings
  // (2026-07-09, Notion 39a637c5-416f-813a). Canonical-guard rule:
  // memory/feedback_includability_predicates_must_be_canonical.md.
  if (require('./domain-filters').isBlockedReviewRecord(data)) return 'blockedReviewUrl';
  // Listing pages scored as reviews (2026 data audit, S1-T0). Host-scoped URL
  // shapes that are never an article, found live: a review INDEX
  // (talkinbroadway.com/page/world/index.html, scored on 3 shows), an
  // aggregator's SHOW page (londontheatrehub.co.uk/shows/equus/,
  // whatsonstage.com/shows/.../war-horse_1712421/, broadwayworld.com/shows/
  // Grangeville-334944.html — their reviews live under /reviews/ and
  // /article/), and a bare homepage. Host-specific by design (didtheylikeit.com
  // /shows/<show>/<review>/ and broadwaybaby.com/shows/<slug>/<id> are real
  // reviews) — see LISTING_PAGE_URL_PATTERNS. Unlike namedNonReviewUrl below
  // this is NOT source-scoped: a listing page is a listing page whoever found
  // it. Escape hatch (mirrors namedNonReviewUrlManualClear; PROTECTED in
  // review-write-guard.js): a human who verifies the file's text IS a real
  // review despite the listing-shaped URL sets listingPageUrlManualClear: true
  // — though re-pointing url at the actual article is the better fix.
  if (
    typeof data.url === 'string' && data.listingPageUrlManualClear !== true &&
    require('./non-review-url-patterns').listingPageUrlReason(data.url)
  ) return 'listingPageUrl';
  // Named non-review URL patterns (BRO-4101), scoped to unvetted-SERP-sourced
  // records only (isUnvettedSerpSource — the canonical SUSPECT_SOURCES set
  // also used by audit-corpus-contamination.js's wrong-production audit).
  // non-review-url-patterns.js's NAMED_NON_REVIEW_URL_PATTERNS was curated
  // purely as a DISCOVERY-time reject (skipping a candidate that was never
  // fetched costs nothing) — several entries are host-wide (e.g.
  // newyorkcitytheatre.com) rather than path-scoped, which is NOT safe as an
  // unconditional SCORING-time exclusion: burn-this-2019's new-york-city-
  // theatre--nicola-quinn.json (source: show-score-playwright, a real named
  // critic, contentTier: complete, scored 93) legitimately carries a citation
  // URL on that host and would be silently dropped by an unscoped check
  // (verified against the full corpus before landing this). Scoping to
  // isUnvettedSerpSource targets exactly the bug's shape — a raw SERP hit on
  // a named ticketing/listing host with no aggregator/human vetting, the same
  // class as the-last-ship-west-end-2026's londontheatre.co.uk/show/47207
  // ticket page (source: serp-discovery, Unknown critic, LLM-scored 82,
  // shipped live) — while leaving aggregator/submission-sourced content
  // alone. review-file-writer.js's own named-non-review-url guard (added
  // alongside this one, identically scoped for the identical reason: an
  // unscoped ingest-time version would permanently refuse any future
  // re-merge/refresh write to a file like the burn-this-2019 one above)
  // only ever blocks a WRITE going forward — it never re-evaluates
  // already-scored content on disk, so this rule is the one that needs the
  // narrow scope to avoid a retroactive regression.
  //
  // namedNonReviewUrlManualClear escape hatch (ship-check adversarial
  // review): unlike isNonReview/wrongProduction, this rule has no boolean
  // flag a human can just flip to false — it's a live URL-pattern + source
  // check recomputed every rebuild. Without an override field, a human who
  // verifies a specific unvetted-SERP file IS a genuine review despite
  // matching a named pattern has no way to keep it scored short of lying
  // about the URL or source. Same direct-check pattern as
  // wrongProductionManualClear elsewhere in this file.
  if (isNamedNonReviewUrlRecord(data)) return 'namedNonReviewUrl';
  // BRO-7210: the writer refuses these URLs only for NEW submit-review-form files, so
  // a file written before the rule (or by a path without it) stayed includable: 6
  // letterboxd / cbsnews-video files sat unscored on live shows. Honour the form's
  // refusal on the read side with the same shared decision.
  if (isRefusedSubmissionUrlRecord(data)) return 'submissionRefusedUrl';
  // BRO-3135: body-less + aggregator-inherited score + no production evidence.
  // humanReviewScore is a human's verdict, so it is exempt.
  if (isBodylessAggregatorScoreUncorroborated(data, show)) return 'bodylessAggregatorScoreUncorroborated';
  if (
    ((data.isNonReview === true && !isNonReviewDemotedByFreshCV(data, opts) && !isCvPartialWindowAdvisory(data, opts)) ||
    data.isNotReview === true ||
    data.nonReviewFlag === true ||
    data.nonReviewContent === true) && !laneOk('nonReview')
  ) return 'nonReview';
  if (data.fabricatedEntry === true) return 'fabricatedEntry';
  // BRO-7327: canonical predicate; a self-pointing syndicatedPrimaryFile (BRO-4891) is not a copy.
  if (require('./syndication-pairs').isSyndicatedDuplicateActive(data, filePath)) return 'isSyndicatedDuplicate';
  // BRO-5265: a mutual 2-cycle (A names B as primary and B names A) used to drop
  // BOTH copies. With filePath, keep exactly one (cross-outlet-cycle.js tiebreak;
  // rebuild-all-reviews.js calls the same helper). ignoreCrossOutletDuplicate is
  // that helper's probe for "excluded for some OTHER reason" and stops recursion.
  if (data.crossOutletDuplicate === true && !(opts && opts.ignoreCrossOutletDuplicate)) {
    const probeOpts = { ...(opts || {}), ignoreCrossOutletDuplicate: true };
    const excludedOtherwise = (d, p) => explainExclusion(d, show, p, probeOpts) !== null;
    if (require('./cross-outlet-cycle').excludeAsCrossOutletCopy(data, filePath, excludedOtherwise)) {
      return 'crossOutletDuplicate';
    }
  }
  // Runtime known-syndication dedup: same critic publishes simultaneously at a
  // primary outlet and one or more secondary outlets (wire service / content-
  // sharing agreement). rebuild-all-reviews.js skips the secondary copy even
  // without an isSyndicatedDuplicate flag on file, when an unflagged primary
  // file exists in the same show directory (KNOWN_SYNDICATION_PAIRS, mirrors
  // rebuild-all-reviews.js ~lines 2870-2896). Task #838: les-miserables-arena-
  // concert-spectacular-off-broadway-2026 nydailynews--chris-jones.json —
  // Chris Jones's chicagotribune review is primary, nydailynews is secondary.
  // Needs filePath (like duplicateOf above) to scan sibling files — opt-in,
  // skipped when filePath is undefined.
  if (filePath && !(opts && opts.ignoreKnownSyndication)) {
    const outletSynd = require('./review-normalization').normalizeOutlet(data.outletId || data.outlet || '');
    // BRO-10476: from here to the end of the block `data` carries the name the rebuild will publish.
    const stored = data;
    {
      const data = { ...stored, criticName: publishedCriticName(stored, outletSynd) };
      if (data.criticName) {
      const synd = require('./syndication-pairs');
      const listDir = () => { try { return require('fs').readdirSync(require('path').dirname(filePath)); } catch { return []; } }; // unreadable dir: no portal rule
      // BRO-7327: a stub primary is the copy when a complete secondary exists (mirrors rebuild).
      if (synd.hasFullerSecondary(require('path').dirname(filePath), require('path').basename(filePath), stored, { show })) return 'knownSyndicationSecondary';
      const syndPrimaries = synd.getSyndicationPrimariesInDir(data.criticName, outletSynd, listDir, require('./review-normalization').normalizeOutlet, { show });
      if (syndPrimaries.length) {
        let hasPrimary = false;
        try {
          hasPrimary = hasIncludableSyndicationPrimary(stored, show, filePath, { primaries: syndPrimaries, opts });
        } catch { /* show dir unreadable — fall through, don't exclude */ }
        if (hasPrimary) return 'knownSyndicationSecondary';
      }
      }
    }
  }
  // BRO-7416: headtopics/newsbreak copies whose byline names an outlet ("DEADLINE") defer to that outlet's live
  // review. (A real byline is handled by the per-critic portal rule above; no named-outlet file = keep the copy.)
  if (filePath && !(opts && opts.ignoreKnownSyndication)) {
    const synd = require('./syndication-pairs');
    const norm = require('./review-normalization').normalizeOutlet;
    if (synd.isBylinelessPortalOutlet(norm(data.outletId || data.outlet || ''))) {
      const dir = require('path').dirname(filePath);
      let names = [];
      try { names = require('fs').readdirSync(dir); } catch { /* unreadable dir: no portal rule */ }
      const prims = synd.bylinelessPortalPrimaryFiles(names, { criticName: data.criticName, fileName: require('path').basename(filePath), url: data.url, showDir: dir }, norm);
      if (prims.length && synd.hasLiveBylinelessPortalPrimary(dir, prims, {
        portalDate: data.publishDate,
        extraCheck: (p, pPath) => explainExclusion(p, show, pPath, opts) === null,
      })) return 'knownSyndicationSecondary';
    }
  }
  // CONTAMINATION SAFETY NET: tour/film signals in the fullText intro, for
  // reviews that haven't been through the LLM ensemble's Step 0 rejection
  // check. Mirrors rebuild-all-reviews.js ~lines 3737-3778 — only checks text
  // fetched after the corpus audit cutoff and not already ensemble-rejected;
  // catches excerpt-only/pre-v5.2/unscored reviews the ensemble never saw.
  // Task #838: catch-of-the-day-off-broadway-2026 off-off-online--edward-
  // karam.json + talkinbroadway--unknown.json, heathers-the-musical-off-west-
  // end-2026 london-box-office--shehrazade-zafar-arif.json.
  if (
    data.fullText && data.textFetchedAt && typeof data.textFetchedAt === 'string' &&
    data.textFetchedAt > (process.env.CONTAMINATION_AUDIT_CUTOFF || '2026-02-13T00:00:00Z') &&
    !data.rejectedBy && !laneOk('tourCrossMarket')
  ) {
    const { isTourReviewExcerpt, tourContextForShow, isFilmTvReview } = require('./excerpt-validation');
    const introText = data.fullText.slice(0, 600);
    if (!data.allowTourSignal && show?.status !== 'tour-stop' && show?.type !== 'special') {
      const tourCheck = isTourReviewExcerpt(introText, tourContextForShow(show));
      if (tourCheck.isTourReview) return 'tourContaminationInText';
    }
    if (!data.allowFilmSignal) {
      const filmCheck = isFilmTvReview(introText);
      if (filmCheck.isFilmTv) return 'filmTvContaminationInText';
    }
  }
  // scoreStatus explicitly marked TO_BE_CALCULATED: getBestScore() (rebuild-
  // helpers.js) returns null immediately for these — a discovery-stage
  // placeholder (e.g. a StageDoor citation awaiting real-URL resolution, still
  // serpRetry-polling) that rebuild drops via skippedNoScore without ever
  // calling logExclusion (task #838's "unlogged stub" gap — a genuine
  // rebuild-all-reviews.js silent-exclusion path, not just a mirror miss).
  // BRO-5227: only while the marker still holds. Once the file has something
  // to score (isStaleToBeCalculated) it must reach the scorer, which shares
  // this predicate through isScoreable(); before, the marker blocked both.
  if (data.scoreStatus === 'TO_BE_CALCULATED'
      && !require('./scorable-text').isStaleToBeCalculated(data, show && show.category)) return 'scoreStatusToBeCalculated';
  // BWW aggregator ambiguity: review was extracted from BWW's /reviews/ page for a show
  // that has title-token-overlap siblings (e.g. "Cats" reviews landing on a
  // "CATS: The Jellicle Ball" page) with no date or URL-year to disambiguate.
  // Excluded until manually cleared via bwwAggregatorAmbiguousClearedNote.
  if (data.bwwAggregatorAmbiguous === true && !data.bwwAggregatorAmbiguousClearedNote) return 'bwwAggregatorAmbiguous';
  // suspectedMisattribution: stale-flag override mirrors wrongShow's pattern at
  // line 1726. Pre-2026-04-29 only is-scoreable.ts honored isLikelyStale*; rebuild
  // unconditionally blocked, which made the LLM/rebuild parity refactor (Notion
  // 34f637c5-416f-810d) lose the override on delegation. Adding it here keeps both
  // predicates symmetric and preserves the registry-aware behavior.
  if (data.suspectedMisattribution === true && !isLikelyStaleSuspectedMisattribution(data, getCriticRegistry())) return 'suspectedMisattribution';
  // Human hatch (BRO-4204 audit S3-T3): the CV pass reads truncated or
  // context-heavy text and calls a real in-window review a "preview" or
  // "feature" (NYSR / newyorktheater.me reviews open with background
  // paragraphs). The same protected breadcrumb family that clears
  // wrongAttribution/wrongFullText (review-write-guard.js _wrongArticleCleared)
  // says a human read the article and it IS this show's review.
  if (!laneOk('nonReview') && isCvWrongArticleHighConfidence(data, opts) && !isStaleCvNonReviewVerdictOverruled(data)) return 'cvWrongArticleHighConfidence';

  // Garbage text or non-review content flagged by collection pipeline or LLM ensemble.
  // Exception: 'not_a_review' rejection fires on excerpt/promo text (ShowScore, LBO)
  // even when the outlet's JSON-LD schema records an explicit star rating. The json-ld
  // star IS the critic's published verdict — authoritative for KNOWN_STAR_OUTLETS. Allow
  // inclusion so the P0.5 path in getBestScore can use the structured-data score.
  if (isRejectedByReasonExclusion(data, opts) && !laneOk('wrongProduction')) return 'rejectionReason';
  // BRO-9281: the same human/settler clear that lifts the rejectionReason rule (human-cleared-rejection.js) lifts this
  // vote count too. Without it a stale writer's rebase restored rejectedBy beside the kept clear marker and the review
  // fell out again under this rule (the held-out settler's restore test caught it; 0 files hit it on 2026-12-13).
  if (data.rejectedBy && Array.isArray(data.rejectedBy) && data.rejectedBy.length >= 2 && !laneOk('wrongProduction')
    && !(data.rejectionReason && require('./human-cleared-rejection').humanClearOverridingRejection(data, data.rejectionReason))) return 'rejectedByMultipleModels';
  // Canonical exclusion signal: rejectedAt timestamp is set by llm-scoring when the ensemble
  // rejects a review (wrong_production, wrong_show, not_a_review, garbage_text). It is only
  // cleared by a re-scrape (collect-review-texts.js line 4247) or explicit manual reset.
  // Without this check, reviews whose rejectionReason was later cleared by clear-failure-flags
  // could slip back into reviews.json — which is what happened with the Vulture FILM review
  // of Hamlet (wrong_production) on 2026-04-20.
  // Exception 1: if text was re-scraped AFTER rejection, treat as revalidated and let downstream
  // scoring decide. collect-review-texts should have cleared rejectedAt in that case but
  // only does so when rejectionReason is still set, so this guard handles the leak.
  // Exception 2: if a human has manually cleared wrongProduction (wrongProductionManualClear,
  // humanReviewedWrongProduction===false, or wrongProductionOverride), the rejection is a
  // stale false positive and the guard must defer — same pattern as lines 1225-1230 and
  // 1289-1296 for other exclusion signals. Discovered 2026-04-22 when 4 audit B-class
  // false-positive clears stayed excluded (giant-2026, heart-wall-we, shedevil-we,
  // authenticator-we): LLM ensemble told "show context specifies Broadway" for WE shows
  // rejected them, and wrongProductionManualClear alone couldn't override the rejectedAt
  // guard. See Notion card 34b637c5-416f-81ff-a6d6-d453e7ed537c.
  if (isRejectedAtExclusion(data) && !laneOk('wrongProduction')) return 'rejectedAt';

  // BRO-6190: registration-wall stub body (see isRegistrationWallStubExclusion).
  const bodyStubReason = getBodyStubExclusionReason(data);
  if (bodyStubReason) return bodyStubReason;

  // Stale wrong-content flag: rebuild's drift-checker excludes this at line 3158.
  // Clear condition: wrongShow + wrongProduction are both gone AND text is substantial.
  // Only exclude if the stale flag is still legitimate (wrong flags not cleared yet).
  if (data.incompleteReason === 'wrong_content' && !laneOk('headlineBackstop')) {
    // Respect manual clears for wrongProduction (mirrors the check above at line 1072)
    const wpCleared =
      data.wrongProductionManualClear === true ||
      data.wrongProductionOverride === true ||
      humanClearsWrongProduction(data) ||
      isFreshWpAutoCleared(data);
    const wpBlocking = data.wrongProduction === true && !wpCleared;
    if ((data.wrongShow && !wrongShowExplicitlyCleared(data)) || wpBlocking) return 'wrongContentFlagsUncleared';
    // If no substantial text, also correct to exclude
    const hasText = !!(data.fullText && data.fullText.trim().length >= 200);
    const hasSignal = !!(data.aggregatorStars != null || data.originalScore != null || data.llmScore);
    if (!hasText && !hasSignal) return 'wrongContentNoUsableSignal';
  }

  // Invalid content tier: rebuild's drift-checker excludes this at line 3158.
  // Respect manual clears — if wrongProduction was the reason and has since been cleared,
  // the contentTier=invalid flag is stale and should not block inclusion. Same for a
  // human clear of the wrongShow / not-a-review verdict that stamped it (BRO-5130).
  if (data.contentTier === 'invalid' && !laneOk('headlineBackstop')) {
    const wpCleared =
      data.wrongProductionManualClear === true ||
      data.wrongProductionOverride === true ||
      humanClearsWrongProduction(data) ||
      isFreshWpAutoCleared(data);
    const wpLifts = wpCleared && wrongProductionClearLiftsInvalidTier(data);
    if (!wpLifts && !invalidTierClearedByHuman(data)) return 'contentTierInvalid';
    // Cleared — fall through and let text/signal check decide
  }

  // fullTextWrongAuthor: rebuild deletes fullText in memory and falls back to excerpts only.
  // On disk the fullText still exists, so we must check excerpt fields directly.
  if (isFullTextWrongAuthorActive(data)) {
    if (!require('./excerpt-fields').hasExcerpt(data)) return 'fullTextWrongAuthorNoExcerpt';
    // Has excerpt — fall through to final text/agg check (excerpts count as content)
    return null;
  }

  // Must have either review text or an aggregator signal. Excerpt-only reviews
  // (fullText:null, recovered via BWW/DTLI/ShowScore/etc roundup excerpt for paywalled
  // outlets — contentTier: 'excerpt') count as text: getScorableText() in
  // llm-scoring/index.ts builds LLM prompts FROM these same excerpt fields, so this gate
  // must recognize them as scoreable or llm-scoring silently skips them as "unknown".
  const hasText = !!(data.fullText && data.fullText.trim()) || require('./excerpt-fields').hasExcerpt(data);
  const hasAggregatorSignal = !!(
    data.aggregatorStars ||
    data.originalScore != null ||
    data.llmScore
  );
  if (!hasText && !hasAggregatorSignal) return 'noTextOrScoreSignal';

  return null;
}

/** The stored critic, or the single-critic outlet's defaultCritic the rebuild fills in for a nameless file. */
function publishedCriticName(data, outletId) {
  const norm = require('./review-normalization');
  const entry = (norm.loadOutletRegistry()?.outlets || {})[outletId];
  const raw = data.criticName;
  const placeholder = !!raw && require('./critic-display-name').isPlaceholderCritic(norm.normalizeCritic(raw), norm.getOutletDisplayName(outletId) || outletId, entry ? { id: outletId, ...entry } : undefined);
  return require('./critic-fill-rules').publishedCritic(raw, entry, placeholder);
}

/**
 * BRO-5901: a syndication primary shields its secondary only when the primary
 * can itself reach the site: explainExclusion(primary) === null (scored OR still
 * scoreable). isLiveSyndicationPrimary alone checks a handful of flags, so a
 * primary excluded by any other guard dropped BOTH copies. The score is NOT
 * required by default: on opening night both copies arrive unscored, and the
 * secondary must stay out of the scorer and the broadcast gate while the
 * primary waits for its score (verify-all-scored.js isScoreableSurvivor, Other
 * Desert Cities 2026). The rebuild loop decides on the primary's real fate
 * instead (scripts/lib/dedup-survivor.js), which covers the unscored window.
 * `requireScore` is the stricter "reaches the score today" form
 * (t1-silent-gap.js, BRO-4457). Recursion is bounded: a primary's own
 * primaries sit strictly earlier in the syndication order.
 * @param {object} data the secondary's review-text JSON
 * @param {object} show
 * @param {string} filePath the secondary's path (its directory is scanned)
 * @param {{primaries?: string[], requireScore?: boolean, opts?: object}} [options]
 *   primaries: precomputed getSyndicationPrimaries result; opts: explainExclusion opts for the primary
 * @returns {boolean}
 */
function hasIncludableSyndicationPrimary(data, show, filePath, { primaries, requireScore = false, opts } = {}) {
  if (!data || !filePath) return false;
  const synd = require('./syndication-pairs');
  const norm = require('./review-normalization').normalizeOutlet;
  const listDir = () => { try { return require('fs').readdirSync(require('path').dirname(filePath)); } catch { return []; } };
  const outletId = norm(data.outletId || data.outlet || '');
  const critic = publishedCriticName(data, outletId); // a nameless single-critic file is that critic (BRO-10476)
  const prims = primaries || synd.getSyndicationPrimariesInDir(critic, outletId, listDir, norm, { show });
  if (!prims.length) return false;
  return synd.hasLiveSyndicationPrimary(require('path').dirname(filePath), prims, critic, {
    extraCheck: (p, pPath) => {
      // BRO-7393: let the scorer populate the unique complete secondary's score.
      // Publishing still keeps the stub until hasFullerSecondary can see a valid score.
      if (opts && opts.forScoring && !hasValidScore(data)
          && synd.findFullerSecondaryFile(require('path').dirname(filePath), require('path').basename(pPath), p, { forScoring: true, show }) === require('path').basename(filePath)) return false;
      return (!requireScore || hasValidScore(p)) && explainExclusion(p, show, pPath, opts) === null;
    },
  });
}

/**
 * Returns true if rebuild-all-reviews.js would include this review in reviews.json.
 *
 * ~35 call sites depend on this boolean; it delegates to explainExclusion() so
 * the two can never disagree. Do not reimplement the rule chain here.
 */
function isIncludableForRebuild(data, show, filePath, opts) {
  return explainExclusion(data, show, filePath, opts) === null;
}

/**
 * Task #1256 — duplicate-of-flagged-twin inheritance.
 *
 * explainExclusion()'s own duplicateOf branch (above) only asks whether the
 * referenced sibling is ALSO a dupe/excluded — it never looks at WHY the
 * sibling is excluded. rebuild-all-reviews.js's inline duplicate-handling
 * loop goes further: when the sibling turns out to be excluded (refExcluded),
 * it treats that as a RECOVERY signal and lets the duplicateOf file straight
 * through — a design built for the legitimate case (a wrongly-excluded twin
 * whose sibling is a genuinely different, valid review; e.g. the Heated
 * Rivalry circular-duplicate pair). It does not distinguish that from the
 * sibling being excluded because its OWN CONTENT is wrong (wrongShow /
 * wrongProduction / isNonReview): two files sharing the same source URL,
 * where the flagged file's content is mis-scraped/mis-attributed and the
 * "duplicate" file is just a second copy of the same bad content under a
 * different filename. Confirmed live on The Play That Goes Wrong (West End
 * 2021): guardian--unknown.json's duplicateOf twin was wrongShow-flagged as
 * A Christmas Carol Goes Wrong content, but the twin's exclusion let this
 * file's IDENTICAL bad content promote into reviews.json and score.
 *
 * This does not replace refExcluded's recovery path — it narrows it. Content-
 * wrongness flags (wrongShow/wrongProduction/nonReview) on the sibling
 * propagate onto the duplicateOf file too, UNLESS that file carries an
 * explicit clear breadcrumb (duplicateOfFlagInheritanceCleared) proving a
 * human verified its content is genuinely distinct from the flagged sibling's
 * — the "GOOD outcome" case (cats-west-end-2026's guardian--unknown.json and
 * london-theatre--marianka-swain.json, where the correct review survived a
 * stale flag on its twin) must still be recoverable. Every other refExcluded
 * reason (pre-window date exclusion, blocked URL, etc.) is untouched — those
 * are not "this content is wrong" signals and stay in the existing recovery
 * path.
 *
 * Scope: one hop only (data -> refData), matching the existing isCircular
 * check a few lines up in explainExclusion, which is also deliberately
 * one-hop — a longer duplicateOf chain (A -> B -> C, where C carries the
 * wrongShow flag but B is clean) is not covered here. That N-node case has
 * its own dedicated mechanism elsewhere (findDuplicateOfCycle /
 * resolveCycleTiebreak in duplicate-cycle.js) for the structurally different
 * "which one file survives a cycle" question; extending inheritance through
 * a chain is a separate follow-up, not required by the corpus evidence this
 * fix was built from (the 103 live cases are all direct A->B pairs sharing
 * one URL).
 *
 * @param {object} data - the file that carries duplicateOf (the "twin")
 * @param {object} refData - the file data.duplicateOf points at
 * @param {object} [show] - forwarded to explainExclusion for refData's own
 *   show-context checks
 * @param {string} [refPath] - path to refData, forwarded to explainExclusion
 *   for its filePath-dependent checks (e.g. if refData itself has a
 *   duplicateOf pointing at a third file)
 * @returns {string|null} the flag reason inherited from refData
 *   ('wrongShow'|'wrongProduction'|'nonReview'), or null when nothing should
 *   be inherited (no content-wrongness flag on refData, or data carries the
 *   explicit clear breadcrumb, or the two texts are confirmed different
 *   articles per textsConfirmedDifferent)
 */
function duplicateOfInheritedFlag(data, refData, show, refPath) {
  if (!data || !refData) return null;
  if (data.duplicateOfFlagInheritanceCleared === true) return null;
  // BRO-5501: a duplicateOf pointer wrongly set on a DIFFERENT review (the 2026
  // West End Evening Standard review pointed at a flagged 2024 file) must not
  // inherit the twin's flag. Only a confirmed text mismatch opts out.
  if (textsConfirmedDifferent(data.fullText, refData.fullText)) return null;
  const refReason = explainExclusion(refData, show, refPath);
  // BRO-5795: a twin's CV-promoted nonReview does not bind this file when this file's own
  // verified CV calls the same text a review (theater-scene Garry Starr: a no-byline "Deb Miller"
  // copy was promoted nonReview, Victor Gluck's own copy verified as a review at 89, and the
  // inherited flag dropped the real review from the site).
  if (refReason === 'nonReview' && ownCvAffirmsReview(data)) return null;
  if (refReason === 'wrongShow' || refReason === 'wrongProduction' || refReason === 'nonReview') {
    return refReason;
  }
  return null;
}

/**
 * BRO-8346: a copy that already carries its OWN content-wrongness verdict
 * (wrongShow / wrongProduction / isNonReview) is excluded by that verdict, so
 * it cannot be the file behind a live review. Its URL being live comes from
 * another file for the same article (the twin the pointer names, or a
 * corrected-URL sibling). The inherited-flag audit must not count it as a leak.
 */
function ownContentFlagExclusion(data, show, filePath) {
  const reason = explainExclusion(data, show, filePath);
  return reason === 'wrongShow' || reason === 'wrongProduction' || reason === 'nonReview' ? reason : null;
}

/** This file's own contentVerification: a valid, correct-production review at high confidence. */
function ownCvAffirmsReview(data) {
  const cv = data && data.contentVerification;
  return !!cv && cv.isValid === true && cv.confidence === 'high' && cv.articleType === 'review'
    && cv.wrongArticle !== true && cv.wrongProduction !== true && data.isNonReview !== true;
}

/**
 * True only when two stored texts are confirmed to be DIFFERENT articles.
 * Samples evenly spaced 8-word runs from the shorter text and counts how many
 * appear in the longer; under 20% found means a different article. A scrape
 * prefix, ads or a truncated copy still leave most runs matching, so those
 * stay "same". Short or missing text (under 60 words) returns false, which
 * keeps inheritance as it was.
 */
function textsConfirmedDifferent(textA, textB) {
  const words = (t) => String(t || '').toLowerCase().normalize('NFKD')
    .replace(/[‘’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const a = words(textA);
  const b = words(textB);
  const N = 8;
  const SAMPLES = 16;
  if (a.length < 60 || b.length < 60) return false;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  const hay = ` ${long.join(' ')} `;
  const step = Math.max(1, Math.floor((short.length - N) / (SAMPLES - 1)));
  let hit = 0;
  let tot = 0;
  for (let i = 0; i + N <= short.length && tot < SAMPLES; i += step) {
    tot++;
    if (hay.includes(` ${short.slice(i, i + N).join(' ')} `)) hit++;
  }
  return tot > 0 && hit / tot < 0.2;
}

/**
 * Pattern Card #4 (gather-reviews.js) — Pending-strand routing decision.
 *
 * `createReviewFile()` routes byline-less reviews (criticName="Unknown") with a URL
 * to data/review-texts/_pending/ to avoid duplicating already-ingested named-critic
 * reviews. The carve-out: trusted/verified discovery sources bypass the pending strand
 * so collect-review-texts.js AUTHOR ENRICHMENT can resolve the byline from page HTML.
 *
 * Explicit allowlist (rather than a prefix match) so a new helper emitting a
 * 'direct-urlsomething' / 'direct-url-unverified' source doesn't silently gain the
 * bypass without a deliberate code change here. Any new trusted source must be
 * added explicitly — tests/unit/pending-strand-routing.test.mjs asserts the set.
 *
 * Current members:
 *   - 'serp-discovery' — SERP hit at a multi-critic outlet (NYT, NYSR, Vulture, Theatrely).
 *     Original carve-out per Express coverage-gap fix #4 (commit f7005e28c3).
 *   - 'direct-url-construction' / 'direct-url-index-fallback' / 'direct-url-override' —
 *     Helper-verified direct URLs from scripts/lib/tb-direct-url.js. The helper gates
 *     on title match + byline-or-verdict signal + date window, so the URL is trustworthy
 *     even when the author-extraction regex can't recover a byline from the page HTML.
 *     Added 2026-04-22 after Schmigadoon TB review was stranded by the original
 *     carve-out's serp-only check.
 *
 * @param {string|undefined} source - The review.source field (case-sensitive contract)
 * @returns {boolean}
 */
const VERIFIED_DISCOVERY_SOURCES = new Set([
  'serp-discovery',
  'direct-url-construction',
  'direct-url-index-fallback',
  'direct-url-override',
]);

function isVerifiedDiscoverySource(source) {
  if (typeof source !== 'string' || !source) return false;
  return VERIFIED_DISCOVERY_SOURCES.has(source);
}

/**
 * Pattern Card #4 — full routing decision for byline-less reviews.
 *
 * @param {Object} review - { criticName, url, source }
 * @returns {boolean} true if the review should be written to _pending/ instead of
 *   the main show directory.
 */
/**
 * Balusters postmortem Class #1 — CV/LLM contradiction check.
 *
 * If the LLM ensemble scored this file with a confident numeric score, it evaluated
 * the article as a review. If CV later flags wrongArticle=true, that's a contradiction
 * — either the ensemble was fooled or CV is wrong. The ensemble has more signal
 * (reads full text, outputs structured score + bucket + reasoning) than CV (2-3 opening
 * paragraphs, classifies type). Prefer the ensemble.
 *
 * Balusters 2026-04-21: Helen Shaw (NYT Critic's Pick, ensemble=80 high-conf) and
 * Ron Fassler (Theater Pizzazz rave, ensemble=88 high-conf) were both CV-flagged
 * wrongArticle=true because they open with historical framing. Without manual
 * intervention they would have been excluded from reviews.json.
 *
 * @param {Object} data - Review data
 * @returns {boolean} true if ensemble gave this a confident score — CV.wrongArticle should be advisory
 */
function hasHighConfidenceLlmScore(data) {
  const llm = data && data.llmScore;
  if (!llm) return false;
  if (!Number.isFinite(llm.score)) return false;
  const conf = String(llm.confidence || '').toLowerCase();
  return conf === 'high' || conf === 'medium';
}

/**
 * Skip predicate for score-reviews-llm.js.
 *
 * Returns true when the review file already has a real numeric assignedScore
 * (any number, including 0 for an extreme Pan) and therefore should NOT be
 * re-scored.
 *
 * Why typeof, not !== null:
 *   - `!== null` skips undefined (the bug) — newly-created files have no field
 *     at all, so they were silently skipped without being scored.
 *   - `!= null` would over-correct: it permits 0 (a valid Pan) to be re-scored
 *     every run because 0 == null is false but 0 is still a valid score.
 *   - `typeof === 'number'` correctly skips any numeric score (including 0)
 *     while still processing files where the field is undefined or null.
 *
 * @param {Object} review - Parsed review-texts JSON file content
 * @returns {boolean} True if the file already has a numeric assignedScore
 */
function isAlreadyLlmScored(review) {
  return typeof review.assignedScore === 'number';
}

function shouldRouteUnknownCriticToPending(review) {
  if (!review || typeof review !== 'object') return false;
  const isUnknownCritic = (review.criticName || '').toString().toLowerCase().trim() === 'unknown';
  if (!isUnknownCritic) return false;
  if (!review.url) return false;
  return !isVerifiedDiscoverySource(review.source);
}

/**
 * Tracking / analytics / auth query params that MUST be stripped before
 * comparing two URLs for duplicate-review dedup. These never identify an
 * article — they identify a click, a mailing, or a redirect chain.
 *
 * Rocky Horror 2026-04-23: Cote Notices David Cote (no param) and BWW-RR-extracted
 * David Finkle (?triedRedirect=true) pointed at the same Substack article but
 * the dedup compared full URLs and saw two distinct keys. Both shipped live.
 *
 * Exact names match. Wildcard prefixes (utm_*, mc_*) via `startsWith`. Keep
 * this list conservative: removing a legitimate article-ID param silently
 * collapses two distinct reviews into one.
 */
const TRACKING_PARAM_NAMES = new Set([
  'triedredirect',
  'fbclid',
  'gclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'igshid',
  'ref',
  'ref_src',
  'ref_url',
  'refsrc',
  'source',
  'src',
  '_hsenc',
  '_hsmi',
  '_openstat',
  'trk',
  'si',
  's_cid',
  'share',
  'shared',
  'sharedfrom',
  // Substack / newsletter tracking
  '_bhlid',
  'publication_id',
  'post_id',
  // Branch / deep-link
  '_branch_match_id',
  '_branch_referrer',
  // Facebook + CMS misc
  'wt_zmc',
  'xid',
  // Google News referrer params (seen in WSJ/NYT indexing)
  'searchresultposition',
  'gaa_at',
  'gaa_n',
  'gaa_ts',
  'gaa_sig',
  // Legacy NYT tracking (every NYT URL before ~2014 had some of these)
  'smid',
  'smtyp',
  'pagewanted',
  '_r',
  'adxnnl',
  'adxnnlx',
  'gwh',
  'gwt',
  // WaPo
  'wpisrc',
  'wpmm',
  'wpmk',
  // Other common article-source trackers
  'partner',
  'emc',
  'nc',
  'algo',
  'impression_id',
  // Google Merchant / Shopping "Search Results Source Landing Tracking ID" —
  // appended to organic links from Google surfaces. Always a tracking value,
  // never an article identifier. Seen on 196 review files; without stripping it,
  // ew.com/.../review/?srsltid=X and ew.com/.../review/ canonicalize differently
  // and the same review double-counts (aint-too-proud EW, 2026-06-01).
  'srsltid',
]);
const TRACKING_PARAM_PREFIXES = ['utm_', 'mc_', 'pk_', 'hsa_', 'mtm_'];

function _isTrackingParam(name) {
  const n = (name || '').toLowerCase();
  if (TRACKING_PARAM_NAMES.has(n)) return true;
  return TRACKING_PARAM_PREFIXES.some(p => n.startsWith(p));
}

/**
 * BRO-9183: The Times serves one article under several addresses (thetimes.co.uk or thetimes.com, /article/<slug> or
 * /culture/theatre-dance/article/<slug>). Search filed the second form under Sunday Times while Show Score filed the
 * first under The Times, so one review counted twice. The slug ends in a unique id; key on it alone.
 * @param {URL} u
 * @returns {string|null} null when `u` is not a Times article
 */
function timesArticleKey(u) {
  if (!/^(www\.)?thetimes\.(com|co\.uk)$/.test(u.hostname)) return null;
  const m = /\/article\/([^/]+)\/?$/.exec(u.pathname.toLowerCase());
  return m ? `https://www.thetimes.com/article/${m[1]}` : null;
}

/**
 * Canonicalize a URL for duplicate detection. Lowercases the hostname, strips
 * the fragment, removes tracking-only query params, and strips the trailing
 * slash. Preserves non-tracking query params because some outlets (older PHP
 * CMS sites, WP with ?p= or ?article_id=) use them as article identifiers.
 *
 * Use this anywhere two review URLs are being compared for "same article":
 *   - rebuild-all-reviews.js seenUrlsByOutlet / seenUrlsGlobal
 *   - gather-reviews.js seenUrlsForOutlet
 *   - multi-critic-serp.js
 *   - llm-extractor.js mergeAggregatorReviews
 *
 * Contract: never throw. Falls back to a lowercased trimmed string on parse
 * failure so pipeline doesn't halt on a malformed URL.
 *
 * @param {string|null|undefined} url
 * @returns {string} canonical form; empty string if input is unusable
 */
function canonicalizeUrlForDedup(url) {
  if (!url || typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    u.hash = '';
    u.hostname = u.hostname.toLowerCase();
    // Collect + sort non-tracking params so param-order-only differences
    // collapse to the same key. e.g., `?a=1&b=2` and `?b=2&a=1` canonicalize
    // to identical strings. Without sorting, SERP results that reorder params
    // would dedup as distinct.
    const kept = [];
    for (const [k, v] of u.searchParams) {
      if (!_isTrackingParam(k)) kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)));
    // Rebuild searchParams in sorted order.
    const sp = new URLSearchParams();
    for (const [k, v] of kept) sp.append(k, v);
    u.search = sp.toString() ? `?${sp.toString()}` : '';
    let s = u.toString().toLowerCase();
    s = s.replace(/\/$/, '');
    return timesArticleKey(u) || s;
  } catch {
    // Best-effort fallback for URLs the URL constructor can't parse.
    // Strip tracking params we can identify via regex — better than leaving
    // them on and having the malformed-URL path silently over-preserve tracking.
    let s = trimmed.toLowerCase().replace(/#.*$/, '');
    // Build a regex union of tracking param names (escaped) + known prefixes.
    const names = [...TRACKING_PARAM_NAMES].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const prefixes = TRACKING_PARAM_PREFIXES.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[a-z0-9_-]*').join('|');
    const trackingRe = new RegExp('([?&])(?:' + names + '|' + prefixes + ')=[^&]*', 'g');
    s = s.replace(trackingRe, (_, sep) => sep).replace(/\?&/g, '?').replace(/[?&]+$/, '').replace(/\/$/, '');
    return s;
  }
}

/**
 * Levenshtein edit distance — two strings, standard DP implementation.
 * Returns edit distance (substitution/insertion/deletion each cost 1).
 */
function _levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  const cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j++) prev[j] = cur[j];
  }
  return prev[n];
}

const FUZZY_CRITIC_MIN_LENGTH = 6;
const FUZZY_CRITIC_MAX_EDIT_DISTANCE = 2;

/**
 * Decide whether two critic-name strings refer to the same person after a
 * typo-tolerant comparison. Returns true when the alphanumeric-normalized
 * strings differ by ≤2 edits AND both are ≥6 chars long (below that threshold
 * the risk of collapsing two distinct short surnames like "Li" / "Liu" is too
 * high). Returns false for exact matches — callers should short-circuit exact
 * matches first (cheaper + this is strictly about fuzzy recovery).
 *
 * Audit 2026-04-24 found 18 latent typo-duplicate pairs in live data that
 * Session 3's URL dedup + static CRITIC_CANONICAL_MAP didn't catch (e.g.,
 * Isabella Biedenahrn vs Biedenharn at EW, Marilyn vs Marylin Stasio at
 * Variety). See ~/Documents/claude-outputs/critic-typo-duplicates-2026-04-24.md.
 *
 * Used by the rebuild-all-reviews.js multi-critic-URL allow-through to
 * reject "two different named critics" when one is a typo of the other.
 *
 * @param {string} a  Raw critic name (any case, any whitespace)
 * @param {string} b  Raw critic name
 * @returns {boolean} true iff a ≈ b within Levenshtein ≤ 2 AND both ≥ 6 alnum chars
 */
function areSameCriticFuzzy(a, b) {
  if (!a || !b || typeof a !== 'string' || typeof b !== 'string') return false;
  const na = a.toLowerCase().replace(/[^a-z0-9]/g, '');
  const nb = b.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!na || !nb) return false;
  if (na === nb) return false; // exact matches aren't fuzzy — callers handle separately
  if (Math.min(na.length, nb.length) < FUZZY_CRITIC_MIN_LENGTH) return false;
  // Quick skip: if lengths differ by more than the distance cap, can't match.
  if (Math.abs(na.length - nb.length) > FUZZY_CRITIC_MAX_EDIT_DISTANCE) return false;
  return _levenshtein(na, nb) <= FUZZY_CRITIC_MAX_EDIT_DISTANCE;
}

/* ──────────────────────────────────────────────────────────────────────────
 * T1-retrieval canonical predicates (Sprint 1, task #291)
 *
 * These unify the "is this outlet's review retrieved / a real review?" checks
 * that previously lived in the now-deleted the deleted scoreable-mirror mirror
 * mirror. Two DISTINCT axes:
 *
 *   SCORED axis    — "will this file reach reviews.json?" — is
 *                    isIncludableForRebuild (above) AND hasValidScore (below).
 *                    Consumers: validate-data, audit-t1-silent-gaps,
 *                    check-review-count-drift, t1-silent-gap.
 *
 *   RETRIEVED axis — "do we physically hold this outlet's real review, so stop
 *                    re-discovering it?" — is isRetrieved / blocksRediscovery
 *                    (below). Consumer: opening-night-poller getFoundOutletIds /
 *                    getKnownUrls (scoped to in-window T1/T2 — see the poller).
 *
 * The two axes are NOT the same predicate: a file excluded from the SCORE by a
 * rebuild context guard (cross-market, date, syndication dedup) but carrying
 * real text IS retrieved and must keep blocking rediscovery — so isRetrieved is
 * intentionally NARROWER than isIncludableForRebuild and does NOT call it
 * (plan "Changes from Critique": task-breakdown reviewer).
 * Cross-ref: memory/feedback_includability_predicates_must_be_canonical.md
 * ────────────────────────────────────────────────────────────────────────── */

// rejectionReason values that mean "the fetched page is NOT a review of
// anything" (wrong KIND of article, or unusable garbage). Deliberately EXCLUDES
// wrong_production / wrong_show — those are a real review MIS-ATTRIBUTED, which
// must NOT reopen rediscovery: the Proof-2026-04-17 scored-wrongProd-FP carve-out
// and the Grace stale-flag class both stay "retrieved". truncated_text is a
// fetch-QUALITY failure (a better fetch recovers the review), not a non-review.
const NON_REVIEW_REJECTION_REASONS = new Set(['not_a_review', 'garbage_text']);

// contentVerification.articleType values that classify the fetched page as a
// non-review editorial artifact. Scoped to the four the plan enumerates; other
// CV types (listicle, obituary, box-office) are left out deliberately to keep
// the discovery-unblocking blast radius small (plan's ≤30-cell gate).
const NON_REVIEW_CV_ARTICLE_TYPES = new Set(['interview', 'feature', 'preview', 'news']);

/**
 * True when a review-text file is a REJECTED NON-REVIEW: the fetched content is
 * definitively the wrong kind of article (interview / feature / preview / news),
 * flagged wrongArticle by content-verification, an ensemble not_a_review /
 * garbage_text rejection, or an invalid content tier — and no human has cleared
 * it. Deliberately EXCLUDES wrongProduction / wrongShow (mis-attribution, not
 * non-review) so scored / stale-flag files keep blocking rediscovery.
 *
 * Union of the four real 2026-07-21 encodings (fixtures in review-guards.test.mjs):
 *   AP/Beaches feature   — cv.articleType='feature' + cv.wrongArticle + invalid
 *   THR interview        — cv.articleType='interview'
 *   BN news              — cv.articleType='news'
 *   Cyrano garbage       — contentTier='invalid' (no manual clear)
 * Counter-example (returns FALSE): Grace stale wrongProduction flag on a real,
 * scored review — mis-attribution, not a non-review.
 *
 * Pure — no I/O beyond a lazy KNOWN_STAR_OUTLETS require (mirrors the other
 * gates in this file).
 * @param {object} data - review-text JSON
 * @returns {boolean}
 */
function isRejectedNonReview(data) {
  if (!data) return false;
  // Manual clear is a human verdict that the file IS a real review of this show.
  if (wrongShowCleared(data)) return false;
  // not_a_review at a known-star outlet whose json-ld carries the critic's star
  // IS a scored verdict (isIncludableForRebuild includes it, lines ~2599) — not a
  // non-review. Keeps this predicate in lock-step with the rebuild gate.
  const isJsonLdStarNotAReview = data.rejectionReason === 'not_a_review' &&
    (data.originalScoreSource === 'json-ld' || data.aggregatorStarsSource === 'json-ld') &&
    require('./score-extractors').KNOWN_STAR_OUTLETS.has(data.outletId);
  if (isJsonLdStarNotAReview) return false;
  // Same exceptions as isIncludableForRebuild's not_a_review/structural-star-score
  // carve-outs (BRO-2282, BRO-2495) — an independent excerpt+thumb/star score or a
  // markup-based star score never read the rejected prose, so rejectionReason alone
  // doesn't make this a non-review. Deliberately scoped to JUST the rejectionReason
  // check below, not an early return for the whole function: neither exception
  // overrides explainExclusion's separate cvWrongArticleHighConfidence gate — a
  // file can carry BOTH a garbage_text/not_a_review rejectionReason AND a
  // high-confidence contentVerification.wrongArticle verdict from a different
  // pipeline stage, and the latter must still mark it non-retrieved (ship-check
  // finding, ties isRejectedNonReview back to explainExclusion's real scope
  // instead of over-widening this predicate).
  const rejectionReasonCleared = hasStructuralStarScore(data) ||
    (data.rejectionReason === 'not_a_review' && hasIndependentExcerptScore(data));
  if (!rejectionReasonCleared && NON_REVIEW_REJECTION_REASONS.has(data.rejectionReason)) return true;
  const cv = data.contentVerification;
  // wrongArticle gated on high confidence to match isIncludableForRebuild's
  // exact exclusion (line ~2588): a medium/low-confidence CV false-positive on a
  // real T1/T2 review must NOT reopen discovery / mark it non-retrieved.
  if (cv && cv.wrongArticle === true && cv.confidence === 'high' && !cvWrongArticleManuallyCleared(data)) return true;
  // articleType is a distinct classification signal (rebuild doesn't gate on it);
  // an interview/feature/preview/news classification is a non-review regardless
  // of the wrongArticle-boolean confidence.
  // ...unless a human read the article and cleared the CV verdict (same hatch
  // as the wrongArticle line above): the articleType came from the same pass.
  if (cv && NON_REVIEW_CV_ARTICLE_TYPES.has(cv.articleType) && !cvWrongArticleManuallyCleared(data)) return true;
  // contentTier 'invalid' with no manual clear (the wrongShowCleared escape above
  // already returned for the human-cleared case) → garbage / unusable page.
  if (data.contentTier === 'invalid' && !invalidTierClearedByHuman(data)) return true;
  return false;
}

// Aggregator excerpt fields that count as retrievable content even when the
// first-party fullText is absent. Moved verbatim from the deleted
// the deleted review-text mirror so the RETRIEVED axis has one home.
function hasAggregatorExcerpt(data) {
  return require('./excerpt-fields').hasExcerpt(data);
}

// The longest available aggregator excerpt field, or null. Picks the longest
// (not just the first truthy) because some files carry more than one excerpt
// field and a short one (a photo caption sitting in one field) shouldn't hide
// a substantial one in another.
function bestAggregatorExcerptText(data) {
  const texts = require('./aggregator-excerpt-labels').getAggregatorExcerpts(data)
    .filter(t => typeof t === 'string' && t.trim().length > 0);
  if (!texts.length) return null;
  return texts.reduce((a, b) => (b.length > a.length ? b : a));
}

// Excerpt text shapes that are NOT a critic's evaluative content, even though
// they're non-empty and sit in an "excerpt" field: photo captions, aggregator
// disclaimer boilerplate. Caught 2 of 13 wrong flips in the corpus parity
// check for the not_a_review excerpt-fallback exception below (task #734
// ship-check, 2026-08-01) — e.g. "Oliver Savile ... in INTO THE WOODS ...
// Photo by Johan Persson." and London Box Office's "Not every review
// published by London Box Office includes a star rating..." disclaimer.
const JUNK_EXCERPT_PATTERNS = [
  /photo\s+(by|credit)\b/i,
  /^photo:/i,
  /not every review published by/i,
];

// Score sources read directly from page markup (image filenames, CSS/SVG
// classes, widget JSON) rather than scanned from the article prose — see
// extractUKStarRating and friends in score-extractors.js. A false
// not_a_review/garbage_text verdict on the PROSE (e.g. cookie-consent
// boilerplate prepended to a real review — BRO-2282, John Proctor Is the
// Villain WE, whatsonstage--sarah-crompton.json: the LLM ensemble saw the
// consent banner and called it garbage_text, but wos-star-images had
// already read 5/5 stars off the page's star-rating <img> tags, untouched
// by that banner) does not taint these — the extractor never looked at the
// rejected prose at all.
// Deliberately narrower than OUTLET_VERIFIED_SOURCES in score-extractors.js:
// excludes prose-scanned extractors (unicode-stars, text-pattern, css-stars,
// word-stars, star-class, numeric-stars, omc-alt-text — which falls back to
// matching against the plain-text body, not just markup) whose input IS the
// same text the ensemble judged not-a-review/garbage, so a false rejection
// could plausibly taint them too. Also excludes json-ld — that already has
// its own, outlet-gated exception (isJsonLdStarNotAReview below); duplicating
// it here without the KNOWN_STAR_OUTLETS check would weaken it.
const STRUCTURAL_STAR_SOURCES = new Set([
  'wos-star-images', 'stage-star-svg', 'telegraph-svg-stars',
  'dailymail-rating-img', 'guardian-star-svg', 'bww-star-image',
  'theatre-weekly-star-image', 'radiotimes-svg-stars', 'radiotimes-page-json',
  'afridiziak-star-image', 'timeout-svg-stars',
]);

/**
 * True when a review-text file's score came from page markup independent of
 * the article prose the ensemble rejected — used by the not_a_review /
 * garbage_text rejectionReason exception below. See STRUCTURAL_STAR_SOURCES
 * for why this is narrower than "any outlet-verified source." Scoped to
 * these two reasons only (not e.g. wrong_show / wrong_production, which are
 * content-correctness verdicts a markup-based star score can't vouch for).
 */
function hasStructuralStarScore(data) {
  if (!data) return false;
  if (data.rejectionReason !== 'not_a_review' && data.rejectionReason !== 'garbage_text') return false;
  if (data.wrongProduction === true || data.wrongShow === true) return false;
  // A later pipeline pass (fix-p0-score-corruption.js) can determine the
  // extracted score was wrong (extraction-no-evidence, aggregator-score-in-
  // p0-slot, ...) and stamp originalScoreCleared=true without touching
  // rejectionReason/scoreSource — same check hasValidScore's hasOrig makes
  // (line ~4330). Without this, a since-invalidated extraction would still
  // pass here.
  if (data.originalScoreCleared === true) return false;
  const source = data.scoreSource || data.originalScoreSource;
  if (!STRUCTURAL_STAR_SOURCES.has(source)) return false;
  return typeof data.originalScoreNormalized === 'number'
    && data.originalScoreNormalized >= 1 && data.originalScoreNormalized <= 100;
}

/**
 * True when a thumb verdict field (dtliThumb / bwwThumb) is a definite
 * up-or-down call. Excludes 'Meh'/'Flat' (neutral — not independent evidence
 * of a specific score direction) and normalizes the case each source writes:
 * llm-extractor.js's DTLI branch stamps dtliThumb upper-case
 * ('UP'/'DOWN'/'MEH'), its BWW branch stamps bwwThumb title-case
 * ('Up'/'Down'/'Meh').
 */
function isDefiniteThumb(thumb) {
  if (typeof thumb !== 'string') return false;
  const upper = thumb.toUpperCase();
  return upper === 'UP' || upper === 'DOWN';
}

/**
 * True when a review-text file has an aggregator excerpt substantial and
 * clean enough to stand on its own as the scoring source, independent of a
 * (possibly garbage) fullText fetch — used by the not_a_review rejectionReason
 * exception below. Deliberately narrow: this is a fallback for "the FULLTEXT
 * fetch failed, but we still hold real third-party-sourced content," not a
 * general excerpt-is-good-enough gate.
 *
 * Requires ALL of:
 *   - an aggregator excerpt field with 150+ chars of non-junk text (excludes
 *     photo captions, aggregator disclaimer boilerplate — see
 *     JUNK_EXCERPT_PATTERNS)
 *   - EITHER aggregatorStars that actually parses to a rating (excludes "N/A"
 *     and other unparseable strings masquerading as a score) OR a definite
 *     dtliThumb/bwwThumb verdict (Up/Down — see isDefiniteThumb). Added
 *     2026-09 (BRO-2495): a THUMB-only score (dtliThumb=Up, scoreSource=thumb)
 *     is exactly as independent of the article body as aggregatorStars is —
 *     the verdict is read off the aggregator's own page, not the paywalled
 *     fullText the ensemble rejected. Before this, every THUMB-scored review
 *     of a paywalled T1 outlet (NYT, WSJ, New Yorker, The Times) was one
 *     ensemble re-run away from silently losing its score: the NYT review of
 *     Paranormal Activity (opening night 2026-08-26) was stamped
 *     not_a_review purely because its stored body was a bot-detection
 *     paywall stub, even though it was correctly THUMB-scored from DTLI.
 *   - no wrongProduction / wrongShow flag, unconditionally (this narrow path
 *     does not defer to the manual-clear machinery the other gates use — if
 *     either flag is set, the file stays excluded here regardless)
 *
 * Still scoped to rejectionReason === 'not_a_review' only (unchanged) —
 * 'garbage_text' is a stronger, collector-time signal per the caller's own
 * scoping comment (see isIncludableForRebuild above); a THUMB verdict + clean
 * excerpt doesn't override that.
 *
 * Corpus parity check (all 41,455 review-text files, task #734 ship-check
 * 2026-08-01): the earlier version of this exception (excerpt presence +
 * aggregatorStars non-null) flipped 14 files from excluded to included; 13
 * were wrong (photo captions, LBO disclaimers, wrong-URL content, forum
 * threads, cookie banners, a file with wrongProduction:true). This tightened
 * version is intentionally conservative.
 */
function hasIndependentExcerptScore(data) {
  if (!data || data.rejectionReason !== 'not_a_review') return false;
  if (data.wrongProduction === true || data.wrongShow === true) return false;
  const excerpt = bestAggregatorExcerptText(data);
  if (!excerpt || excerpt.trim().length < 150) return false;
  if (JUNK_EXCERPT_PATTERNS.some(p => p.test(excerpt))) return false;
  if (isDefiniteThumb(data.dtliThumb) || isDefiniteThumb(data.bwwThumb)) return true;
  if (data.aggregatorStars == null) return false;
  const { parseOriginalScore } = require('./score-parsers');
  return parseOriginalScore(String(data.aggregatorStars)) != null;
}

/**
 * Does this review-text file have any valid score path? Mirrors
 * rebuild-helpers.js:getBestScore priority list (human → adjudicated →
 * originalScore → llmScore → assignedScore → aggregatorStars).
 * Moved verbatim from the deleted review-text mirror (Sprint 1 unification) — the
 * SCORED axis's score-presence half. originalScore must be a value rebuild can
 * actually use (a stored normalized number, or a raw string the parser accepts):
 * a truthy-but-unparseable string ("N/A") is NOT a score.
 *
 * @param {object} data - review-text JSON
 * @returns {boolean}
 */
function hasValidScore(data) {
  if (!data) return false;
  const { parseOriginalScore } = require('./score-parsers');
  const hasHuman = data.humanReviewScore >= 1 && data.humanReviewScore <= 100;
  const hasAdj = data.adjudicatedScore >= 1 && data.adjudicatedScore <= 100;
  const normOk = typeof data.originalScoreNormalized === 'number'
    && data.originalScoreNormalized >= 1 && data.originalScoreNormalized <= 100;
  const hasOrig = !data.originalScoreCleared && !!data.originalScore
    && (normOk || parseOriginalScore(String(data.originalScore)) != null);
  const hasLlm = data.llmScore && data.llmScore.score >= 1 && data.llmScore.score <= 100;
  const hasAssigned = data.assignedScore >= 1 && data.assignedScore <= 100;
  const hasAggStars = !!data.aggregatorStars;
  return !!(hasHuman || hasAdj || hasOrig || hasLlm || hasAssigned || hasAggStars);
}

/**
 * RETRIEVED axis — true when we physically hold this outlet's real review of
 * this show: usable content (fullText / aggregator excerpt), OR an explicit
 * score (scored ⇒ retrieved — preserves the Proof-2026-04-17 carve-out), OR a
 * human manual-clear — AND the file is not a rejected non-review.
 *
 * Narrower than isIncludableForRebuild ON PURPOSE: a file excluded from the
 * SCORE by a rebuild context guard (cross-market, date, syndication dedup) but
 * carrying real text IS retrieved and must keep suppressing rediscovery. Do NOT
 * "unify" this by delegating to isIncludableForRebuild (plan Changes from
 * Critique) — its context exclusions would wrongly reopen discovery on files we
 * already hold, blowing past the ≤30-cell SERP gate.
 *
 * Pure — no I/O.
 * @param {object} data - review-text JSON
 * @returns {boolean}
 */
function isRetrieved(data) {
  if (!data) return false;
  if (isRejectedNonReview(data)) return false;
  const hasText = !!(data.fullText && data.fullText.trim());
  return hasText || hasAggregatorExcerpt(data) || hasValidScore(data) || wrongShowCleared(data);
}

/**
 * Does this file block URL / outlet rediscovery? Identical to isRetrieved: if we
 * already hold the outlet's review (content, score, or manual-clear) we must not
 * re-spend SERP budget re-finding it. `show` is accepted for call-site symmetry
 * with the other guards but unused (the decision is per-file). Scoping the
 * unblocking to in-window T1/T2 is the CALLER's job (opening-night-poller), not
 * this predicate's.
 *
 * @param {object} data - review-text JSON
 * @param {object} [show] - unused; accepted for signature symmetry
 * @returns {boolean}
 */
function blocksRediscovery(data, show) { // eslint-disable-line no-unused-vars
  return isRetrieved(data);
}

/**
 * Is this review file's content trustworthy enough to use as EVIDENCE for
 * inference (outlet-region backfill, registry stats, etc.) — as opposed to
 * "is it includable in reviews.json" (that's explainExclusion, which is
 * heavier-weight and requires a show object).
 *
 * Extracted from rebuild-all-reviews.js's BRO-133 region-backfill evidence
 * collector after two rounds of ship-check review found real omissions in a
 * hand-derived inline version of this filter. Deliberately excludes
 * wrongProduction UNCONDITIONALLY (not scoped to a specific wrongProduction
 * cause): an earlier version that kept counting wrongProduction:true
 * evidence produced 16 confirmed false positives — US regional outlets
 * (Entertainment Tonight, Edmonton Journal, KUTV, etc.) misfiled under a
 * title-collision show got mis-stamped region:'london', because there is no
 * cheap way to distinguish "wrongProduction because a cross-market guard
 * fired" from "wrongProduction because it's a different show entirely" from
 * data fields alone. Mirrors the same unconditional wrongProduction/wrongShow
 * exclusion already used by hasIndependentExcerptScore (above) — not a novel
 * design choice for this file.
 *
 * Pure — no I/O. @see hasIndependentExcerptScore @see explainExclusion
 * @param {object} data - review-text JSON
 * @returns {boolean}
 */
function isReviewContentTrustworthy(data) {
  if (!data) return false;
  return !(
    data.wrongProduction === true ||
    data.wrongShow === true ||
    data.fabricatedEntry === true ||
    data.isRoundupArticle === true
  );
}

// BRO-7327: re-exported so scoring-delta's baseline/candidate replay sees the canonical predicate.
// Plain function + shorthand export: an inline arrow property stops cjs-module-lexer, which hides
// every later export from ESM named imports.
function isSyndicatedDuplicateActive(data, filePath) {
  return require('./syndication-pairs').isSyndicatedDuplicateActive(data, filePath);
}

module.exports = {
  publishedCriticName,
  humanClearsWrongProduction,
  urlNamesOtherArticle,
  isSyndicatedDuplicateActive,
  isUrlCorrectedAwaitingFreshScore,
  isRejectedByReasonExclusion,
  isRejectedAtExclusion,
  isRegistrationWallStubExclusion,
  getBodyStubExclusionReason,
  isFullTextWrongAuthorActive,
  explainShowLevelExclusion,
  REBUILD_ONLY_PASS_REASONS,
  rebuildOnlyPassExclusion,
  buildMultiProdYearGuard,
  shouldSkipScoredReview,
  pickBestDtliSlug,
  dtliSlugPredatesShow,
  extractDtliReviewYears,
  dtliShowYear,
  applyTemporalOverrides,
  getUnparseableDateCount,
  isReviewWithinOwnProductionWindow,
  // In-window + slug-match veto (audit S6-T4)
  IN_WINDOW_VETO_LEAD_DAYS,
  IN_WINDOW_VETO_LAG_DAYS,
  IN_WINDOW_VETO_NO_CLOSING_DAYS,
  urlSlugMatchesShowTitle,
  isWithinInWindowVetoWindow,
  isInWindowSlugMatchedReview,
  isCvSourcedWrongProduction,
  isCvSourcedWrongShow,
  currentCvVerdictStands,
  cvFlagVetoedInWindow,
  soloVerdictHeld,
  isSameTitleDifferentYearFalsePositive,
  isPrematureReviewForUnopenedShow,
  oldProductionReviewReason,
  PRE_OPENING_LEAD_DAYS,
  UNSCHEDULED_MAX_AGE_DAYS,
  applyVenueClassificationCarveout,
  cvWrongProductionIsVenueCarveout,
  isVenueCarveoutPersistedWrongProduction,
  isOwnCastEvidencePersistedWrongProduction,
  isEnsembleCategoryQuibbleRejection,
  offBroadwayCategoryVeto,
  placesArticleAtOtherStaging,
  isVenueClassificationObjection,
  showHasFestivalVenue,
  reasoningAssertsDifferentProduction,
  hasStrongDifferentShowSignal,
  hasDifferentCityProductionSignal,
  hasDifferentStateProductionSignal,
  hasStrongDifferentProductionSignal,
  hasForeignRoundupUrlSignal,
  hasNamedDifferentDirectorSignal,
  STRONG_DIFFERENT_SHOW_MARKERS,
  getWrongProductionReasonFromUrl,
  getWrongProductionReasonForUnknownCritic,
  isCriticUnknown,
  getWrongProductionReasonForBww,
  getWrongProductionReasonForAudit,
  urlYearFromPath,
  urlLooksLikeReview,
  repeatedTitleWordsPresent,
  isSluglessReviewUrl,
  isLikelyWrongProduction,
  isLikelyTourReview,
  isRoundupUrl,
  isLikelyStaleRoundupFlag,
  isLikelyStaleWrongShow,
  reviewedVenueContradicts,
  isLikelyStaleWrongProduction,
  isStaleCvPromotedWrongProduction,
  isStaleCvPromotedWrongShow,
  isStaleCvPromotedNonReview,
  isMisFamilyCvPromotedWrongShow,
  isStaleGenericHomepageWrongShow,
  isStaleBulkTitleWrongShow,
  computeCvIsStale,
  cvSameVerdictWindow,
  shouldPromoteViaStaleCvReasonFallback,
  isNonReviewDemotedByFreshCV,
  isUrlCorrectedReverifiedReview,
  isStaleCvNonReviewVerdictOverruled,
  isCvPartialWindowAdvisory,
  ensembleScoredSinceCv,
  freshEnsembleScoreSinceCv,
  cvWrongArticleManuallyCleared,
  isCvWrongArticleHighConfidence,
  cvNonReviewHumanCleared,
  cvWrongArticleFamily,
  cvArticleTypeNonReview,
  cvArticleTypeVerdictIsPartialWindow,
  CV_ARTICLE_TYPE_NON_REVIEW,
  cvWrongArticlePromotion,
  cvVerdictInputTruncated,
  wrongShowCleared,
  wrongShowExplicitlyCleared,
  invalidTierVerdict,
  invalidTierClearedByHuman,
  isGarbageTierReason,
  invalidTierHumanVerified,
  wrongProductionClearLiftsInvalidTier,
  evaluateLateDateGuard,
  evaluateUrlYearGuard,
  evaluateDirectorGuard,
  setMultiProdGuardShows,
  rejectedAtHumanCleared,
  nonReviewRejectionHumanCleared,
  isTimestampAfter,
  isLikelyStaleSuspectedMisattribution,
  getCriticRegistry,
  _resetCriticRegistryCache,
  isVenueMismatch,
  isUrlTitleMismatch,
  shouldSkipWrongProductionAudit,
  shouldSkipCrossShowUrlFlag,
  multiShowSplitGroup,
  isMultiShowSplitSibling,
  isProductionAwareCvVerdict,
  shouldSkipRoundupAudit,
  isRoundupPageAsReview,
  personalRepostParent: require('./personal-repost-sites').personalRepostParent,
  PERSONAL_REPOST_SITES: require('./personal-repost-sites').PERSONAL_REPOST_SITES,
  isQuotingRoundupHostUrl,
  cvBlocksUkWrongProductionAutoClear,
  isRevivalByCanonicalTitle,
  urlOrTitleLooksLikeReview,
  isWrongShowUnknownLocked,
  evaluateShowMentionGuard,
  pickShowTitleForHeuristic,
  buildShowKeywordSet,
  findShowKeywordInText,
  checkLlmVerificationAgainstKeywords,
  classifyLifecycle,
  shouldBypassFetchGate,
  isFetchHotWindow,
  shouldRetryBbInsufficientText,
  isPressNight,
  isFetchLedgerEntryForOtherUrl,
  shouldRetryUrlDiscovery,
  recordSerpAttempt,
  shouldRetryFetch,
  recordFetchAttempt,
  getPublicationMoment,
  isPrePublication,
  isEligibleForStaleWrongProductionRecovery,
  resolveStaleWrongProductionRecovery,
  pickRerouteTarget,
  isIncludableForRebuild,
  hasIncludableSyndicationPrimary,
  isNamedNonReviewUrlRecord,
  isRefusedSubmissionUrlRecord,
  isCancelledBeforeOpeningShow,
  isUnverifiableWebSearchRow,
  isLegacyWebSearchOnly,
  isPreviewFirstLookPiece,
  isCombinedReviewOfOtherMemberOnly,
  decideEarlyFileExclusion,
  bodylessScoreProvenance,
  isBodylessAggregatorScoreUncorroborated,
  bodylessCorroboratedByProduction,
  explainExclusion,
  duplicateOfRefIsCopy,
  duplicateOfCopyRefVerdict,
  DUPLICATE_OF_COPY_REF_REASONS,
  duplicateOfInheritedFlag,
  ownContentFlagExclusion,
  textsConfirmedDifferent,
  ownCvAffirmsReview,
  hasStructuralStarScore,
  hasIndependentExcerptScore,
  isDefiniteThumb,
  STRUCTURAL_STAR_SOURCES,
  isRejectedNonReview,
  isRetrieved,
  blocksRediscovery,
  isReviewContentTrustworthy,
  hasValidScore,
  hasAggregatorExcerpt,
  NON_REVIEW_REJECTION_REASONS,
  NON_REVIEW_CV_ARTICLE_TYPES,
  isVerifiedDiscoverySource,
  shouldRouteUnknownCriticToPending,
  hasHighConfidenceLlmScore,
  isAlreadyLlmScored,
  canonicalizeUrlForDedup,
  areSameCriticFuzzy,
  // Exported for test assertions
  MAX_RETRIES_WRONG_CONTENT,
  COOLDOWN_MS,
  TRACKING_PARAM_NAMES,
  TRACKING_PARAM_PREFIXES,
  FUZZY_CRITIC_MIN_LENGTH,
  FUZZY_CRITIC_MAX_EDIT_DISTANCE,
};
