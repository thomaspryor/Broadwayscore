'use strict';
/**
 * EDGAR Form D matcher (BRO-9017 item 6). Pure: no network. scripts/search-edgar-form-d.js does the fetching and
 * hands each parsed filing here. A hit becomes a pending-review row, never a commercial.json write.
 */
const { isOtherMarketCompanyName } = require('./sec-edgar-scraper');
const { foldDiacritics } = require('./title-match');

const STOP = new Set(['the', 'a', 'an', 'of', 'and', 'on', 'in', 'at', 'for', 'to']);
const ENTITY_RE = /\b(llc|l\.l\.c|ltd|limited|lp|l\.p|liability|partnership|co)\b/i;
// A producing entity for a tour, a regional or a West End run is not the Broadway raise.
const OTHER_RUN_RE = /\b(tour|touring|national|london|west end|uk|off[- ]broadway|workshop|development)\b/i;

function tokens(s) {
  return foldDiacritics(String(s || '').toLowerCase()).replace(/&/g, ' and ').replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/).filter((t) => t && !STOP.has(t));
}

const GENERIC = new Set(['broadway', 'theatre', 'theater', 'productions', 'production', 'show', 'play', 'musical', 'new', 'york']);

/** Longest run of consecutive title words that the entity name also has in the same order. */
function longestCommonRun(titleTokens, entityTokens) {
  let best = 0;
  for (let i = 0; i < titleTokens.length; i++) {
    for (let j = 0; j < entityTokens.length; j++) {
      let k = 0;
      while (i + k < titleTokens.length && j + k < entityTokens.length && titleTokens[i + k] === entityTokens[j + k]) k++;
      if (k > best) best = k;
    }
  }
  return best;
}

/**
 * True when the filer is a producing entity that carries the show's name. Filers abbreviate ("JLC Much Ado Limited
 * Partnership" for Much Ado About Nothing, "Blueberries Broadway Ltd Liability Co" for Here There Are Blueberries), so a
 * run of two or more title words matches, as does a lone distinctive title word (6+ letters) or a one-word title.
 */
function entityMatchesShow(entityName, showTitle) {
  if (!entityName || !showTitle) return false;
  if (!ENTITY_RE.test(entityName)) return false;
  if (OTHER_RUN_RE.test(entityName) && !OTHER_RUN_RE.test(showTitle)) return false;
  if (isOtherMarketCompanyName(entityName)) return false;
  const want = tokens(showTitle);
  if (want.length === 0) return false;
  const run = longestCommonRun(want, tokens(entityName));
  if (run >= 2) return true;
  if (run === 1 && want.length === 1) return true;
  if (run === 1) {
    const have = new Set(tokens(entityName));
    return want.some((t) => t.length >= 6 && !GENERIC.has(t) && have.has(t));
  }
  return false;
}

/**
 * A raise filed 30 months before to 6 months after the opening belongs to this production, not an earlier staging
 * or a revival. A filing or show with no date cannot be tied to the production, so it is not a hit (review: a
 * similarly named LLC with no date used to pass).
 */
function filingInWindow(filingDate, openingDate) {
  if (!filingDate || !openingDate) return false;
  const f = Date.parse(filingDate), o = Date.parse(openingDate);
  if (Number.isNaN(f) || Number.isNaN(o)) return false;
  const day = 86400000;
  return f >= o - 30 * 30 * day && f <= o + 6 * 30 * day;
}

/** The capitalization a filing supports and what kind of figure it is. */
function filingCapitalization(parsed) {
  if (!parsed) return null;
  if (parsed.capitalizedAmount) return { amount: parsed.capitalizedAmount, basis: 'sold' };
  if (parsed.amountSold && parsed.amountSold >= 100000) return { amount: parsed.amountSold, basis: 'sold' };
  if (parsed.totalOfferingAmount && parsed.totalOfferingAmount >= 100000) return { amount: parsed.totalOfferingAmount, basis: 'maximum' };
  return null;
}

/** commercial.json entry that has no capitalization, or one with no citation behind it. */
function needsCapitalization(entry) {
  if (!entry || entry.capitalization == null) return true;
  const hasSource = (typeof entry.capitalizationSource === 'string' && entry.capitalizationSource.trim())
    || (Array.isArray(entry.sources) && entry.sources.some((s) => s && s.url));
  return !hasSource;
}

/**
 * Pick the best matching filing. `candidates` are {filing, parsed}; a sold figure beats a maximum, an amendment beats
 * the original, the later filing beats the earlier.
 */
function pickBestFiling(show, candidates) {
  const ok = [];
  for (const c of candidates) {
    const name = (c.parsed && c.parsed.companyName) || (c.filing && c.filing.companyName);
    if (!entityMatchesShow(name, show.title)) continue;
    if (!filingInWindow(c.filing && c.filing.filingDate, show.openingDate)) continue;
    const cap = filingCapitalization(c.parsed);
    if (!cap) continue;
    ok.push({ ...c, cap, name });
  }
  ok.sort((a, b) => (b.cap.basis === 'sold') - (a.cap.basis === 'sold')
    || (b.filing.isAmendment ? 1 : 0) - (a.filing.isAmendment ? 1 : 0)
    || String(b.filing.filingDate).localeCompare(String(a.filing.filingDate)));
  return ok[0] || null;
}

/** The pending-review row for a hit. detectedBy is not on the claim allowlist: it carries no recoupment claim. */
function buildPendingRow(show, hit, now = new Date().toISOString()) {
  const verb = hit.cap.basis === 'sold' ? 'Amount sold' : 'Maximum offering';
  return {
    title: show.title,
    slug: show.slug,
    openingDate: show.openingDate || null,
    status: show.status,
    capitalization: hit.cap.amount,
    capitalizationBasis: hit.cap.basis,
    capitalizationSource: `SEC Form D (${hit.name}, filed ${hit.filing.filingDate || 'date n/a'}): ${verb} $${hit.cap.amount.toLocaleString('en-US')}.`,
    sources: [{ type: 'sec', url: hit.filing.filingUrl, date: hit.filing.filingDate || null }],
    confidence: 'high',
    detectedBy: 'edgar-form-d-search',
    researchedAt: now,
  };
}

// BRO-9017: sec-edgar-scraper's BROADWAY_LLC_PATTERNS without the touring and development entities (other runs,
// not Broadway capitalizations). Each pattern is one EDGAR request at a 1s floor; the full 13 ran the weekly sweep job
// out of time (run 48175612273). The LP, Musical, Theatrical and Productions forms stay: real Broadway filers use them.
const BROADWAY_PRODUCTION_PATTERNS = [
  '{show}', '{show} Broadway', '{show} LLC', '{show} Broadway LLC', '{show} Broadway Ltd Liability Co',
  '{show} Musical LLC', '{show} Theatrical', '{show} Productions', '{show} Limited Partnership',
];

/** A filing can only match a show with a real opening date (filingInWindow needs one), so only those are searched. */
function searchable(show) {
  return Number.isFinite(Date.parse(show.openingDate || ''));
}

/**
 * Search order. Shows never searched come first, then the one searched longest ago, so a run that stops at its time
 * limit is picked up where it left off next week and every show is reached in turn. Ties go newest opening first.
 * searchedAt is { showId: ISO time of its last completed search }.
 */
function orderTargets(shows, searchedAt = {}) {
  const last = (s) => { const t = Date.parse(searchedAt[s.id] || ''); return Number.isFinite(t) ? t : -Infinity; };
  const open = (s) => { const t = Date.parse(s.openingDate || ''); return Number.isFinite(t) ? t : -Infinity; };
  return [...shows].sort((a, b) => (last(a) - last(b)) || (open(b) - open(a)) || 0);
}

/** Filings read per show (newest first). */
const MAX_FILINGS_READ = 4;

/**
 * A search counts as done (stamped in the ledger, and allowed to queue a hit) only
 * when nothing failed: scraping was on, every EDGAR name search answered, and every
 * filing we tried to read loaded. Anything less is retried first next run, so an SEC
 * outage or a half-read filing set is never recorded as a clean miss or a stale pick.
 */
function searchCompleted({ filingCount = 0, loadedCount = 0, failedRequests = 0, disabled = false } = {}) {
  if (disabled || failedRequests > 0) return false;
  return loadedCount === Math.min(filingCount, MAX_FILINGS_READ);
}

/** True once maxMinutes have passed since startMs. */
function deadlinePassed(startMs, maxMinutes, nowMs = Date.now()) {
  return Number.isFinite(maxMinutes) && nowMs - startMs >= maxMinutes * 60000;
}

module.exports = {
  entityMatchesShow, filingInWindow, filingCapitalization, needsCapitalization, pickBestFiling, buildPendingRow, tokens,
  BROADWAY_PRODUCTION_PATTERNS, orderTargets, deadlinePassed, searchable, searchCompleted, MAX_FILINGS_READ,
};
