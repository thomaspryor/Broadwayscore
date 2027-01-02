'use strict';
/**
 * own-run-holds.js (BRO-10085): reviews a blanket rule keeps off the site although their own text names this production.
 *
 * Four rules never read the text:
 *   cross-market     a US outlet on a London show, or a London outlet on a New York one, is dropped as the other
 *                    city's review (critics do travel: 2026 London openings covered by New York outlets)
 *   director         an older production's review that names a newer production's director is dropped
 *   ambiguousProduction  market routing hid a review because another run of the title matched its date or address and
 *                    this one did not; one weak signal, never the text (223 hidden, 55 already scored, BRO-10035)
 *   fabricatedEntry  a row the deleted web-search step wrote is dropped even when a real article was fetched for it
 * They are right most of the time (a 2024 Broadway review of a title London saw a year later), so nothing here lifts
 * them. It picks the reviews worth asking about: a real stored article, dated inside this production's run, naming its
 * theatre or two of its cast. The held-out settler's model vote decides (class M).
 *
 * A fifth (BRO-10532): the date guard. A date a little outside the run says nothing when the article names this
 * production's own theatre, so those are voted on too (dateGuardCandidate).
 *
 * Pure apart from reading the outlet registry once.
 */
const { foldDiacritics } = require('./title-match');

const MIN_BODY = 1000;
const MIN_CAST = 2;

let _maps = null;
function marketMaps() {
  if (_maps) return _maps;
  const registry = require('../../data/outlet-registry.json');
  const { buildOutletMaps } = require('./outlet-region-map');
  const { buildOutletRegionMap, buildRegisteredOutletIds } = require('./cross-market-guard');
  const m = buildOutletMaps(registry);
  _maps = {
    outletRegionMap: buildOutletRegionMap(registry),
    registeredOutletIds: buildRegisteredOutletIds(registry),
    internationalTradeOutlets: m.internationalTradeOutlets,
    dualMarketOutlets: m.dualMarket,
    tier12Outlets: m.tier12Outlets,
  };
  return _maps;
}

/** Does the rebuild's own market gate (either direction) drop this review, whatever its flags say? */
function marketGateHolds(d, show, maps = marketMaps()) {
  if (!d || !show) return false;
  const { normalizeOutlet } = require('./review-normalization');
  const rawOutlet = String(d.outletId || d.outlet || '').toLowerCase();
  const canonicalOutlet = normalizeOutlet(rawOutlet);
  if (require('./recovery-exclusions').reverseCrossMarketExclusion({ data: d, show, canonicalOutlet, rawOutlet, ...maps }).exclude) return true;
  const { isLondonMarket } = require('./venue-classification');
  if (!isLondonMarket(show.category) || d.allowEarlyDate || d.allowCrossMarket
    || require('./opening-night-lane/trust-model').laneBypasses(d, 'tourCrossMarket', show)
    || maps.dualMarketOutlets.has(canonicalOutlet) || maps.dualMarketOutlets.has(rawOutlet)) return false;
  return require('./cross-market-guard').evaluateForwardCrossMarketGuard({
    ...maps, canonicalOutlet, rawOutlet, url: d.url, contentVerification: d.contentVerification,
    reviewDate: d.publishDate ? require('./date-utils').parseDate(d.publishDate) : null, priorRuns: show.priorRuns,
  }).shouldFlag;
}

/** explainExclusion plus the market gate, which explainExclusion does not know about. */
function explainWithMarketGate(d, show, filePath) {
  return require('./review-guards').explainExclusion(d, show, filePath) || (marketGateHolds(d, show) ? 'crossMarket' : null);
}

/**
 * Would validate-data.js refuse this review as a London paper on a Broadway show? The rebuild keeps such a row when the
 * content check passed, the data check only accepts allowCrossMarket, so a review a vote had just brought back (Stephen
 * Collins of BritishTheatre.com on Pippin at the Music Box, 2026-12-30) turned the check red (BRO-9295).
 */
function dataCheckRefuses(d, show, maps = marketMaps()) {
  if (!d || !show) return false;
  const { normalizeOutlet } = require('./review-normalization');
  const raw = String(d.outletId || d.outlet || '').toLowerCase();
  const ids = [...new Set([raw, normalizeOutlet(raw)])];
  const isDualMarket = ids.some((id) => maps.dualMarketOutlets.has(id));
  return ids.some((id) => require('./cross-market-guard').classifyReverseCrossMarket({
    region: maps.outletRegionMap[id], isDualMarket, isTier12: maps.tier12Outlets.has(id),
    isBroadway: require('./venue-classification').isBroadwayCategory(show), allowCrossMarket: d.allowCrossMarket === true,
  }).level === 'error');
}

/** What a "review of this production" vote still has to lift: the rules above, then the data check's own market rule. */
function explainForVote(d, show, filePath) {
  return explainWithMarketGate(d, show, filePath) || (dataCheckRefuses(d, show) ? 'crossMarket' : null);
}

const normName = (s) => ` ${require('./venue-tokens').normalizeForMatch(foldDiacritics(s || '')).replace(/'/g, '').replace(/[^a-z0-9]+/g, ' ').trim()} `;
// Every New York review says "broadway", and the Broadway Theatre's token is that word.
const CITY_WORDS = new Set(['broadway', 'london', 'new york', 'off broadway', 'west end']);

/** This production's own theatre, or at least two of its cast, named in the stored article. */
function namesOwnRun(d, show) {
  const body = normName(d && d.fullText);
  const venues = require('./venue-tokens').venueTokens(String((show && show.venue) || '').split(',')[0])
    .map((t) => normName(t)).filter((t) => t.trim().length >= 5 && !CITY_WORDS.has(t.trim()));
  if (venues.some((t) => body.includes(t))) return true;
  return require('./own-show-text-evidence').ownShowTextEvidence(d && d.fullText, show).castHits.length >= MIN_CAST;
}

const HEAD_CHARS = 2500;
const isDateGuardHold = (d) => !!(d && d.wrongProduction === true && /^Date guard:/.test(String(d.wrongProductionNote || '')));

/** This production's theatre (never just its city) named near the top of the article. */
function namesOwnHouse(d, show) {
  const { namesPlace } = require('./regional-news-discovery');
  return namesPlace(String((d && d.fullText) || '').slice(0, HEAD_CHARS), show, { houseOnly: true });
}

// Two things the vote let through by hand check (2027-01-02), so neither is its call: a filmed or streamed showing
// (Bloody Difficult Women, an NT Live Seagull) and a later return run (Elephant at the Bush a year on).
const SCREENED_RE = /\b(?:streaming|streamed|live[- ]?stream(?:ed|ing)?|nt live|watch online|broadcast team|filmed (?:at|production|performance))\b/i;
const RETURN_RUN_RE = /\b(?:now returns|sell[- ]?out run|second run|(?:initial|first|original) run (?:at|in)|originally (?:performed|staged|seen)\b[^.]{0,80}\blast year)/i;

/** Does the top of the page (or its link) say it watched a screen, or a run that came back to this house? */
function screenedOrReturnRun(d, show) {
  const head = String((d && d.fullText) || '').slice(0, HEAD_CHARS);
  if (/[-/](?:streaming|online|nt-live)\b/i.test(String((d && d.url) || '')) || SCREENED_RE.test(head) || RETURN_RUN_RE.test(head)) return true;
  // "returns to <this theatre>" only: an actor returning to the West End says nothing about the run.
  const { housePhrases } = require('./regional-news-discovery');
  const words = normName(head);
  // The short name too: "returns to the Bush".
  const short = [normName(String((show && show.venue) || '').split(',')[0]).trim().replace(/^the /, '').split(' ')[0]]
    .filter((t) => t.length >= 4 && !CITY_WORDS.has(t) && !['royal', 'theatre', 'theater', 'west', 'london'].includes(t));
  return [...housePhrases(show && show.venue), ...short].some((p) => new RegExp(` (?:return(?:s|ing) to|back at) (?:the )?${p} `).test(words));
}

/** The record once a vote has lifted everything it may lift (settleRecord's chain), and what still hides it. */
function simulateRelease(d, show, filePath) {
  const { releaseEdits, applyPlan } = require('./held-out-settlement');
  let next = JSON.parse(JSON.stringify(d));
  let rule = explainForVote(next, show, filePath);
  for (let i = 0; rule && rule !== 'fabricatedEntry' && i < 4; i++) {
    const edits = releaseEdits(rule, next);
    if (!edits) break;
    next = applyPlan(next, { edits });
    const after = explainForVote(next, show, filePath);
    if (after === rule) break;
    rule = after;
  }
  return { rule, next };
}

/**
 * BRO-10532: may the vote be asked about a date-guard hold? A vote release counts as a human clear, so the guards that
 * read the article for an earlier or other run (rebuild-only, explainExclusion never reports them) are asked first, and
 * so is the data check's 180-day backstop, which a release would turn red.
 */
function dateGuardCandidate(d, show, filePath) {
  if (!isDateGuardHold(d) || !namesOwnHouse(d, show) || screenedOrReturnRun(d, show)) return false;
  // The voters must see the whole page: a streaming or return-run note past their cut would go unread.
  if (String(d.fullText).length > require('./coverage-hole-settlement').MAX_TEXT_CHARS) return false;
  if (require('./prior-run-republish-guard').detectPriorRunRepublish({ text: d.fullText, show }).flag) return false;
  if (require('./run-contamination').evaluateRepublishedReview({ fullText: d.fullText, show, publishDate: d.publishDate }).exclude) return false;
  const { rule, next } = simulateRelease(d, show, filePath);
  if (rule) return false;
  // Judged on the released record: flags the vote also lifts would otherwise hide it from these two checks.
  if (require('./date-plausibility').evaluateDatePlausibility({ review: next, show }).implausible) return false;
  return !require('./other-production-signal').detectOtherProductionUrl(next, show);
}

/**
 * The blanket rule holding this review, when its text says it reviews this run; null otherwise.
 * @param {string|null} rule  explainWithMarketGate's answer
 * @param {string} [filePath]
 */
function ownRunHold(d, show, rule, filePath) {
  if (!d || !show || !rule) return null;
  // A date-guard hold is outside the run by definition, so the run-window test below cannot apply to it.
  if (rule === 'wrongProduction' && isDateGuardHold(d)) {
    return String(d.fullText || '').length >= MIN_BODY && !require('./legacy-web-search').isUserVerifiedFabrication(d)
      && dateGuardCandidate(d, show, filePath) ? 'dateGuard' : null;
  }
  const kind = rule === 'wrongProduction' && /^Cross-market: /.test(String(d.wrongProductionNote || '')) ? 'crossMarket'
    : rule === 'wrongProduction' && d.wrongProductionReason === 'ambiguous-production' ? 'ambiguousProduction'
    : rule === 'crossMarket' || rule === 'directorMismatch' || rule === 'fabricatedEntry' ? rule : null;
  if (!kind) return null;
  if (String(d.fullText || '').length < MIN_BODY) return null;
  if (require('./legacy-web-search').isUserVerifiedFabrication(d)) return null;
  if (!require('./review-guards').isReviewWithinOwnProductionWindow(show, d.publishDate)) return null;
  // Here the hold itself is a date guess, so a date inside this run is reason enough to ask; the vote must be unanimous.
  if (kind === 'ambiguousProduction') return kind;
  return namesOwnRun(d, show) ? kind : null;
}

module.exports = { screenedOrReturnRun, isDateGuardHold, namesOwnHouse, dateGuardCandidate, marketGateHolds, explainWithMarketGate, explainForVote, namesOwnRun, ownRunHold, marketMaps, MIN_BODY, MIN_CAST };
