/**
 * add-show — the "create one shows.json entry" action for execute-approved-fix.js.
 *
 * Cloud sessions cannot push the private core-data repo (sessions never push
 * main), and data-edit only edits existing shows. A plan may now carry
 * { type: 'add-show', show: {...}, crossLinkFrom?: '<existing show id>' } and CI
 * applies it. Pure (no I/O): takes the shows array, mutates it, returns a result.
 *
 * Guardrails: id/slug shape, required fields, refuses an existing id or slug,
 * a fixed field allowlist, and stamps discoverySource so the entry is auditable
 * (validate-show-venue.js treats manual-user-request as provisional).
 */

const { sanitizeVenueForWrite, isBroadwayCategory } = require('./venue-classification');
const { MARKET_BEFORE_TOUR_RE } = require('./tour-family');
const { marketSuffixMismatch } = require('./show-id-market-suffix');
const { settledLondonCategory } = require('./london-category');
const { setSynopsis, SYNOPSIS_SOURCES } = require('./synopsis-source');
const { isCrossCountryShowPair } = require('./prior-run-market');
const { isShoutedTitle, isExemptFromTitleCase } = require('./title-display-case');

const REQUIRED = ['id', 'title', 'slug', 'venue', 'status', 'type', 'category', 'market'];
const ALLOWED = new Set([
  ...REQUIRED,
  'openingDate', 'closingDate', 'previewsStartDate', 'openingDateSource', 'isRevival',
  'tags', 'images', 'synopsis', 'theaterAddress', 'ticketLinks', 'cast', 'creativeTeam',
  'ibdbRevivalChecked', 'runtime', 'intermissions', 'ageRecommendation', 'discoverySource',
  'provisional', 'tourOf', 'tourScheduleSlug', 'tourLaunchEvidence', 'statusSource',
  'closingDateSource', 'closingDateUpdatedAt', 'discoveredAt', 'season', 'evidenceUrls',
  // BRO-4768: an earlier run of the same production (return engagement)
  'firstRunStart',
  // BRO-6515: metro slug from data/venue-metros.json (scripts/lib/venue-metro.js)
  'city',
  // BRO-6518: local (non-transfer) show, see scripts/lib/local-market.js
  'localOnly',
  // BRO-7429: work identity (scripts/lib/work-identity.js). workKey names a work that is not the
  // title's default one; sameWorkAs lists the same-title rows a reviewer confirmed are the same work.
  'workKey', 'sameWorkAs',
  // BRO-8054: title-normalization provenance (scripts/lib/show-title-normalize.js applyNormalizedTitle).
  // A listing source that strips a title artifact records what it printed, so search still finds it.
  'titleNormalizedFrom', 'titleNormalizedAt', 'akaTitles',
  // BRO-7668: the theatre's own site from the listing (tic-stage.js), the show page's buy button.
  'officialUrl',
]);
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const STATUSES = ['upcoming', 'announced', 'previews', 'open', 'closed'];
const CATEGORIES = ['off-broadway', 'broadway', 'west-end', 'off-west-end', 'regional', 'tour'];
const TOUR_ONLY = ['tourOf', 'tourScheduleSlug', 'tourLaunchEvidence'];

// regional/tour entries have their own shape (feedback_regional_show_add_runbook,
// tour-entry.js buildTourEntry); validate-data.js blocks the build on a broken
// one, so refuse it here before CI writes it.
function marketShapeProblem(shows, show) {
  // The id is a live URL minted once: its market suffix must agree with the
  // category at write time, or tests/unit/show-id-market-suffix.test.mjs turns
  // main red after the row lands (BRO-6114, yentl-west-end-2026 as off-west-end).
  const idMismatch = marketSuffixMismatch(show);
  if (idMismatch) return `add-show: id "${show.id}" disagrees with category "${show.category}" (${idMismatch.reason})`;
  // validate-data.js rewrites a London category from venue/genre on every CI run but never the id
  // (BRO-9069: cirque-alice-west-end-2026 at the Royal Festival Hall became off-west-end and broke
  // main). Refuse a row whose category would be rewritten, so the id matches where it ends up.
  const settled = settledLondonCategory(show);
  if (settled.held) return `add-show: "${show.title}" is closed at a West End venue with no closingDate; add the date and category "${settled.held}" with a matching id`;
  if (settled.category !== show.category) return `add-show: category "${show.category}" would be rewritten to "${settled.category}" by validate-data (${settled.reason}); add it as "${settled.category}" with a matching id`;
  if (show.category !== 'tour' && TOUR_ONLY.some(f => show[f] !== undefined)) {
    return `add-show: ${TOUR_ONLY.join('/')} only belong on category "tour"`;
  }
  if ((show.market === 'regional' || show.market === 'tour') && show.category !== show.market) {
    return `add-show: market "${show.market}" needs category "${show.market}"`;
  }
  if (show.category === 'regional') {
    if (show.market !== 'regional') return 'add-show: category "regional" needs market "regional"';
    if (!/-regional(-|$)/.test(show.id)) return 'add-show: regional id must contain "-regional"';
    // "Theater, City, ST" (US) or "Theater, Town" (UK feeder venues).
    if (!/^[^,]+,\s*[^,]+/.test(show.venue)) return `add-show: regional venue "${show.venue}" must read "Theater, City, ST"`;
  }
  if (show.category === 'tour') {
    if (show.market !== 'tour') return 'add-show: category "tour" needs market "tour"';
    if (!/-tour-\d{4}$/.test(show.id)) return 'add-show: tour id must end "-tour-<year>"';
    // The market belongs to the parent, not the tour: mexodus-off-broadway-2026
    // tours as mexodus-tour-2026 (review-guards.js isLikelyTourReview keys on
    // the plain shape).
    if (MARKET_BEFORE_TOUR_RE.test(show.id)) return 'add-show: tour id must not carry a market ("-off-broadway-tour-<year>"); use "<base>-tour-<year>"';
    if (show.venue !== 'North American Tour') return 'add-show: tour venue must be "North American Tour"';
    // tourOf is optional (BRO-4931): a tour of an Off-Broadway, regional or West
    // End show names it; a standalone touring show omits it (never null) and is
    // anchored by its Tours To You page instead.
    if (show.tourOf === null || show.tourOf === '') return 'add-show: omit tourOf for a standalone tour, never set it empty';
    if (show.tourOf === undefined) {
      if (!show.tourScheduleSlug) return 'add-show: a standalone tour (no tourOf) needs tourScheduleSlug';
    } else {
      const parent = shows.find(s => s.id === show.tourOf);
      if (!parent) return `add-show: tourOf "${show.tourOf}" not found`;
      if (parent.category === 'tour') return `add-show: tourOf "${show.tourOf}" is itself a tour; name the production it tours`;
    }
  }
  return null;
}

const { findTitleFragmentDupes, findSharedTicketIdentityDupes, findSameRunLeadingTitleDupes } = require('./show-duplicate-detection');
const { findDuplicateShows, rowsSharingKey } = require('./shows-duplicate-rule');
const { findTourStopPages } = require('./tour-stop-duplicate');
const { settledLondonGenre } = require('./genre-classification');

const titleWords = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3);

// The detectors are O(n^2); only rows sharing a title word or a ticket id with
// the new row can pair with it, so test that small neighbourhood.
function newRowDuplicate(shows, show, distinctFrom, { ticketOnly = false } = {}) {
  const ok = new Set(Array.isArray(distinctFrom) ? distinctFrom : []);
  const words = new Set(titleWords(show.title));
  const near = shows.filter(s => titleWords(s.title).some(w => words.has(w)));
  const pool = [{ ...show }, ...near];
  // BRO-8454: the same run under a short and a long-subtitle title ("Iceboy!" / "Iceboy! or ..."),
  // which the fragment detector's length rule misses.
  const leading = ticketOnly ? [] : findSameRunLeadingTitleDupes(pool).map((h) => ({ ...h, reason: 'same-run-leading-title' }));
  const hits = [...(ticketOnly ? [] : findTitleFragmentDupes(pool)), ...leading, ...findSharedTicketIdentityDupes(pool)];
  for (const h of hits) {
    const other = h.a === show.id ? h.b : h.b === show.id ? h.a : null;
    if (other && !ok.has(other)) return { other, reason: h.reason || 'title-fragment' };
  }
  if (ticketOnly) return null;
  // The prebuild gate's rule (BRO-6578): the fragment detector skips an
  // identical title at the same venue, which the build then fails on. Declared
  // ids leave the pool first so they cannot mask an undeclared match.
  const rule = findDuplicateShows([...rowsSharingKey(shows.filter(s => !ok.has(s.id) && s.id !== show.id), show), { ...show }]);
  const f = rule.find(x => x.show.id === show.id);
  if (f) return { other: f.existing.id, reason: f.reason };
  // BRO-10254: a UK tour and a page for one of its London weeks sit in different markets, so the rule above misses them.
  const stop = findTourStopPages([...near, show]).find(p => p.stop === show.id || p.tour === show.id);
  const twin = stop && (stop.stop === show.id ? stop.tour : stop.stop);
  if (twin && !ok.has(twin)) return { other: twin, reason: 'tour-stop' };
  return null;
}

function applyAddShow(shows, action, { isRetired, root, synopsisSource, retiredEntries } = {}) {
  const show = action && action.show;
  if (!show || typeof show !== 'object') return { ok: false, reason: 'add-show: missing show object' };
  // A Broadway production announced before its theater is booked has no venue yet
  // (dreamgirls, private-lives exist this way); every other shape needs one.
  const venueTbd = show.venue === null && show.status === 'announced' && isBroadwayCategory(show);
  for (const f of REQUIRED) if (!show[f] && !(f === 'venue' && venueTbd)) return { ok: false, reason: `add-show: missing required field "${f}"` };
  const extra = Object.keys(show).filter(k => !ALLOWED.has(k));
  if (extra.length) return { ok: false, reason: `add-show: fields not allowed: ${extra.join(', ')}` };
  if (!ID_RE.test(show.id) || !ID_RE.test(show.slug)) return { ok: false, reason: 'add-show: id/slug must be lowercase-kebab' };
  if (show.city != null && !ID_RE.test(show.city)) return { ok: false, reason: `add-show: city "${show.city}" must be a metro slug (scripts/lib/venue-metro.js)` };
  if (!STATUSES.includes(show.status)) return { ok: false, reason: `add-show: bad status "${show.status}"` };
  if (!CATEGORIES.includes(show.category)) return { ok: false, reason: `add-show: bad category "${show.category}"` };
  const shape = marketShapeProblem(shows, show);
  if (shape) return { ok: false, reason: shape };
  // engine.ts ORs the "revival" tag in, so isRevival:false next to it is contradictory; validate-data errors on it after landing (BRO-9589).
  if (Array.isArray(show.tags) && show.tags.includes('revival') && show.isRevival !== true) return { ok: false, reason: `add-show: "${show.id}" has the "revival" tag but isRevival is not true; set isRevival:true or drop the tag` };
  if (!venueTbd && sanitizeVenueForWrite(show.venue) === null) return { ok: false, reason: `add-show: venue "${show.venue}" is a placeholder` };
  if (shows.some(s => s.id === show.id)) return { ok: false, reason: `add-show: id "${show.id}" already exists` };
  // A retired id comes back only after an explicit unretire (BRO-5557: promoters re-minted retired rows).
  const retired = typeof isRetired === 'function' ? isRetired(show.id) : require('./retired-show-ids').isRetiredId(show.id);
  if (retired) return { ok: false, reason: `add-show: id "${show.id}" is in the retired-show registry (data/retired-show-ids.json); unretire it first if this is a deliberate re-add` };
  // BRO-9687: a retired show re-added under a NEW id (cirque-alice-west-end-2026 vs retired cirque-alice-off-west-end-2026)
  // slipped past the id check. Match on title + venue, folding "X - Southbank Centre" to "X". Opt-out: action.unretireOf equal to the matched id.
  // venue-write-guard-ok: retired-registry comparison objects, never written to shows.json
  if (show.title && show.venue) {
    const rs = require('./retired-show-ids');
    const fold = (v) => String(v).split(/\s+[-–—]\s+/)[0];
    const entries = (retiredEntries || rs.loadRetiredIds()).filter(e => e.title && e.venue).map(e => ({ ...e, venue: fold(e.venue) }));
    const hit = rs.matchesRetired({ title: show.title, venue: fold(show.venue) }, entries);
    if (hit && hit.matchedBy === 'title+venue' && action.unretireOf !== hit.id) return { ok: false, reason: `add-show: "${show.title}" at "${show.venue}" matches retired show "${hit.id}" (data/retired-show-ids.json); unretire it and rename onto that id instead of minting a new id (a deliberate re-add names it as action.unretireOf)` };
  }
  if (shows.some(s => s.slug === show.slug)) return { ok: false, reason: `add-show: slug "${show.slug}" already exists` };
  // BRO-9317: a shouted title (BWW listing "THE FULL MONTY") fails validate-data the moment it lands, and that error
  // blocks every workflow that validates before pushing core data. Refuse it here with the test validate-data runs
  // (show-title-normalize manualReview). After the exists checks so a re-run still reports "already exists".
  if (isShoutedTitle(show.title) && !isExemptFromTitleCase(show.id, show.title)) return { ok: false, reason: `add-show: title "${show.title}" looks shouted; use the source's own casing (og:title / JSON-LD name / the theatre's page) or add the id to KEEP_SHOUTED_IDS if the caps are real branding` };
  // BRO-6881: a pointer to art that is not on disk fails validate-data --strict the moment the row lands
  // (5 LA regional rows, BRO-6855). Given a repo root, refuse local pointers whose file is absent.
  if (root && show.images && typeof show.images === 'object') {
    for (const [k, v] of Object.entries(show.images)) {
      if (typeof v === 'string' && v.startsWith('/images/') && !require('fs').existsSync(require('path').join(root, 'public', v))) {
        return { ok: false, reason: `add-show: images.${k} ${v} is not on disk; land the art with the plan or leave images.${k} unset` };
      }
    }
  }

  // Write-time duplicate gate (BRO-5789): audit-duplicate-shows.js found these
  // pairs only after the row shipped. Same detectors, run for the new row only.
  // An owner-confirmed distinct production lists the other id in
  // action.distinctFrom.
  // A declared priorRunOf / crossLinkFrom link is an explicit statement that the
  // other row is a related but separate run, so those ids are exempt too.
  const declared = [].concat(action.distinctFrom || [], action.priorRunOf || [], action.crossLinkFrom || []);
  const dup = newRowDuplicate(shows, show, declared);
  if (dup) return { ok: false, duplicateOf: dup.other, reason: `add-show: "${show.id}" duplicates existing "${dup.other}" (${dup.reason}); if it is a genuinely distinct production list "${dup.other}" in the action's distinctFrom` };

  // BRO-7429: workKey / sameWorkAs are accepted fields. A new row that cannot be told apart from a same-title
  // sibling is NOT refused here (the type label is unreliable: regional Annie is labelled "play"); validate-data
  // warns about it and tic-stage-shows resolves it from the page text.

  let from = null;
  if (action.crossLinkFrom) {
    from = shows.find(s => s.id === action.crossLinkFrom);
    if (!from) return { ok: false, reason: `add-show: crossLinkFrom "${action.crossLinkFrom}" not found` };
    if (!show.openingDate) return { ok: false, reason: 'add-show: crossLinkFrom needs show.openingDate' };
  }
  // priorRunOf: the reverse link, for a return engagement added after the
  // original run (lost-in-del-valle-return-off-broadway-2026 shape): the NEW
  // entry carries priorRuns pointing at the existing earlier run.
  let prior = null;
  if (action.priorRunOf) {
    prior = shows.find(s => s.id === action.priorRunOf);
    if (!prior) return { ok: false, reason: `add-show: priorRunOf "${action.priorRunOf}" not found` };
    // PriorRun.openingDate is required (src/types/show.ts); a null one is
    // silently skipped by findMatchingPriorRun, same reason crossLinkFrom
    // refuses a dateless show.
    if (!prior.openingDate) return { ok: false, reason: `add-show: priorRunOf "${action.priorRunOf}" has no openingDate` };
  }

  const added = { ...show, venue: venueTbd ? null : sanitizeVenueForWrite(show.venue), discoverySource: show.discoverySource || 'manual-user-request' };
  // Approved additions carry manual provenance, just like approved synopsis edits.
  // A plan never supplies its own stamp (synopsisSource is not ALLOWED). Only a
  // calling script names the source of text it fetched itself (BRO-9410: tic-daily
  // passes 'listing' for a theatreinchicago listing description).
  if (added.synopsis) setSynopsis(added, added.synopsis, SYNOPSIS_SOURCES.includes(synopsisSource) ? synopsisSource : 'manual');
  // Persist the declared distinction on the row: the prebuild gate (and the
  // shows.json write guard) read show.distinctFrom, not the action (BRO-6578).
  if (Array.isArray(action.distinctFrom) && action.distinctFrom.length) {
    const have = Array.isArray(show.distinctFrom) ? show.distinctFrom : [];
    added.distinctFrom = [...new Set([...have, ...action.distinctFrom])];
  }
  if (prior) {
    const run = { id: prior.id, venue: sanitizeVenueForWrite(prior.venue), openingDate: prior.openingDate || null };
    if (prior.closingDate) run.closingDate = prior.closingDate;
    // BRO-8133: previews open the prior run's review window (wrong-production-autoclear priorRunWindow).
    if (prior.previewsStartDate) run.previewsStartDate = prior.previewsStartDate;
    // Opera (or an explicit action.inheritReviews:false): the earlier run is a separate past-run entry (BRO-6811).
    // BRO-8714: an earlier run in another country (London before an Off-Broadway transfer) stays out of the score.
    if (action.inheritReviews === false || added.type === 'opera' || (action.inheritReviews !== true && isCrossCountryShowPair(added, prior))) run.inheritReviews = false;
    // An explicit cross-country opt-in is recorded, so validate-data sees a decision, not an unflagged run.
    else if (action.inheritReviews === true && isCrossCountryShowPair(added, prior)) run.inheritReviews = true;
    added.priorRuns = [run];
  }
  // BRO-9843: label a London dance/circus/magic run at intake. Until the next validate-data pass wrote it,
  // the 2018 and 2022 Tango After Dark pages went live badged "Play".
  const genre = settledLondonGenre(added);
  if (genre) added.genre = genre;
  shows.push(added);
  if (from) {
    from.priorRuns = from.priorRuns || [];
    if (!from.priorRuns.some(r => r.id === show.id)) {
      const run = { id: show.id, openingDate: show.openingDate };
      if (show.closingDate) run.closingDate = show.closingDate;
      if (show.previewsStartDate) run.previewsStartDate = show.previewsStartDate; // BRO-8133
      run.venue = venueTbd ? null : sanitizeVenueForWrite(show.venue);
      // The new entry is the EARLIER run linked from a later one. For an opera revival it must stay a
      // separate past run: without inheritReviews:false the rebuild copies its reviews onto the revival
      // (Tosca 2026 scored on 2018 reviews, BRO-6811).
      if (action.inheritReviews === false || from.type === 'opera' || show.type === 'opera' || (action.inheritReviews !== true && isCrossCountryShowPair(from, show))) run.inheritReviews = false;
      else if (action.inheritReviews === true && isCrossCountryShowPair(from, show)) run.inheritReviews = true;
      from.priorRuns.push(run);
    }
  }
  return { ok: true, msg: `shows.json: added ${show.id}${from ? ` (priorRuns link on ${from.id})` : ''}${prior ? ` (priorRuns -> ${prior.id})` : ''}` };
}

// BRO-6629: an add-show entry is never gathered on its own (ten census-added Off-Broadway
// shows sat with only their census reviews). execute-approved-fix.yml dispatches
// gather-reviews for the ids this returns: rows whose opening date has passed (a stale
// 'previews' status included), so a show that is still announced does not spend ~130
// outlet searches before any review exists.
function gatherableAddedShowIds(addedShows, today = new Date().toISOString().slice(0, 10)) {
  return (addedShows || [])
    .filter(s => s && s.id && ['open', 'closed', 'previews'].includes(s.status) && s.openingDate && String(s.openingDate).slice(0, 10) <= today)
    .map(s => s.id);
}

// BRO-8968: a rerun finds the row already added (`id "X" already exists`), so it is gathered
// again. A `slug "X" already exists` refusal means ANOTHER row holds the slug and this id was
// never written: dispatching gather for it ends in "Show not found" (exit 2, a red run).
function addShowRowIsPresent(show, result) {
  if (!result) return false;
  if (result.ok) return true;
  return !!(show && show.id) && String(result.reason || '').includes(`id "${show.id}" already exists`);
}

module.exports = { applyAddShow, newRowDuplicate, gatherableAddedShowIds, addShowRowIsPresent };
