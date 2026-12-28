'use strict';

// London production evidence for validate-show-venue (BRO-5178). URLs locate
// sources only: titles, venues and dates always come from the fetched page.
const { JSDOM } = require('jsdom');
const { normalizeTitle } = require('./title-match');
const { normalizeVenueName } = require('./venue-classification');
const { venuesMatch } = require('./deduplication');
const { parseJsonLd, hasJsonLdType } = require('./jsonld');
const { parseDateRangeText } = require('./ob-listing-platforms');
const { oltVenueName } = require('./olt-enrichment');
const { compareShow, classifyComparison, wrongProductionPage, daysBetween, DATE_DELTA_DAYS } = require('./venue-date-compare');
// venue-write-guard-ok: validation report rows only; never writes shows.json.

const LONDON_LISTINGS = ['londontheatre.co.uk', 'officiallondontheatre.com'];
// These two houses have no dated reader in OWE_VENUE_CONFIGS. Searching their
// own pages avoids treating a short international visit as a Playbill miss.
const EXTRA_VENUES = [
  { name: 'Barbican Theatre', url: 'https://www.barbican.org.uk/whats-on/theatre-dance' },
  { name: 'Coronet Theatre', url: 'https://www.thecoronettheatre.com/whats-on/' },
  // No ticketing feed (ob-venue-reader-coverage.js), but each /show/<slug>/ page prints the run range (BRO-8447).
  { name: 'Jermyn Street Theatre', url: 'https://www.jermynstreettheatre.co.uk/whats-on/' },
  // Houses with the most open off-West-End shows and no venue source (BRO-8447 cousin sweep).
  { name: 'Soho Theatre', url: 'https://sohotheatre.com/whats-on/' },
  { name: 'Marylebone Theatre', url: 'https://www.marylebonetheatre.com/whats-on/' },
  // Parish church hosting West End Does Christmas 2026; the church site is its own venue source (BRO-9300 land fix).
  { name: 'St Marylebone Church', coversVenues: ['St Marylebone Parish Church'], url: 'https://www.stmarylebone.org/' },
  { name: 'The Other Palace', coversVenues: ['The Other Palace - Main Theatre', 'The Other Palace - Studio', 'The Other Palace Main Auditorium'], url: 'https://theotherpalace.co.uk/whats-on/' },
  { name: 'Barbican Centre', url: 'https://www.barbican.org.uk/whats-on/theatre-dance' },
  // Active off-West-End venues without a discovery reader (BRO-8459).
  { name: 'London Hippodrome (Over 18s Only)', url: 'https://www.hippodromecasino.com/' },
  // BRO-2487 land fix: The Paddington Bear Experience is listed at the Riverside Building, County Hall; the unit test failed on main without a source for that spelling.
  { name: 'London County Hall', coversVenues: ['Riverside Building County Hall'], url: 'https://witnesscountyhall.com/' },
  { name: 'Troubadour Canary Wharf Theatre', url: 'https://www.troubadourtheatres.com/' },
  { name: 'Theatre Royal Haymarket', coversVenues: ['Haymarket, Theatre Royal', 'Theatre Royal, Haymarket'], url: 'https://trh.co.uk/' },
  { name: 'Donmar Warehouse', url: 'https://www.donmarwarehouse.com/whats-on/' },
  { name: 'Peacock Theatre', url: 'https://www.sadlerswells.com/whats-on/' },
  { name: "Belle Livingstone's 58th Street Country Club", url: 'https://58thstreet.co.uk/' },
  { name: 'ABBA Arena', url: 'https://abbavoyage.com/' },
  { name: 'Ugly Duck', url: 'https://www.uglyduck.org.uk/' },
  { name: 'Apollo Theatre', coversVenues: ['Apollo Theatre, Shaftesbury Avenue'], url: 'https://theapollotheatre.co.uk/' },
  { name: 'Charing Cross Theatre', url: 'https://www.charingcrosstheatre.co.uk/' },
  { name: 'Hackney Empire', url: 'https://hackneyempire.co.uk/whats-on/' },
  { name: 'Shoreditch Town Hall', url: 'https://shoreditchtownhall.com/whats-on/' },
  { name: "Shakespeare's Globe", coversVenues: ['Globe Theatre', 'Sam Wanamaker Playhouse'], url: 'https://www.shakespearesglobe.com/whats-on/' },
  { name: 'The Traitors: Live Experience', url: 'https://www.thetraitorslive.co.uk/' },
  { name: 'Excel London', url: 'https://www.excel.london/whats-on' },
  { name: 'Empress Museum', url: 'https://comealiveshow.com/' },
  { name: 'The Arts at Marble Arch', coversVenues: ['The Arts at Marble Arch Powered by TodayTix'], url: 'https://www.artsatmarblearch.com/' },
  { name: 'Secret Cinema, Greenwich Peninsula', url: 'https://www.secretcinema.com/' },
  { name: 'The Vaults Theatre', url: 'https://www.thevaults.london/' },
  { name: 'The O2 Arena', url: 'https://www.theo2.co.uk/events' },
  { name: 'Rose Theatre', url: 'https://rosetheatre.org/whats-on' },
  { name: 'House Of Sisters Grimm', url: 'https://houseofsistersgrimm.com/' },
  { name: "Sadler's Wells", coversVenues: ["Sadler's Wells East"], url: 'https://www.sadlerswells.com/whats-on/' },
  { name: 'Polka Theatre', url: 'https://polkatheatre.com/whats-on/' },
  { name: 'Bloomsbury Theatre', url: 'https://bloomsburytheatre.com/events' },
  { name: 'Theatre503', url: 'https://theatre503.com/whats-on/' },
  { name: 'Lightroom', url: 'https://lightroom.uk/' },
  { name: 'Unicorn Theatre', url: 'https://www.unicorntheatre.com/whats-on' },
  { name: 'Judi Dench Theatre', url: 'https://www.shaftesburytheatre.com/' },
  { name: 'Royal Opera House', url: 'https://www.rbo.org.uk/' },
  { name: 'Royal Court Theatre Upstairs', url: 'https://royalcourttheatre.com/whats-on/' },
  { name: 'Soho Theatre Walthamstow', url: 'https://sohotheatre.com/whats-on/' },
  { name: 'Gracepoint', url: 'https://gracepointuk.com/' },
  { name: 'Underbelly Boulevard', url: 'https://underbellyboulevard.com/tickets/' },
  { name: 'The Yard Theatre', url: 'https://www.theyardtheatre.co.uk/' },
  // Tristan and Yseult (2027) is listed at the Alexandra Palace Theatre; the closed Malory Towers run says just "Alexandra Palace" (BRO-9069).
  { name: 'Alexandra Palace Theatre', coversVenues: ['Alexandra Palace'], url: 'https://www.alexandrapalace.com/whats-on/' },
  // Cirque Alice (Dec 2026) plays the Southbank Centre's Royal Festival Hall (BRO-9069).
  { name: 'Royal Festival Hall', coversVenues: ['Southbank Centre', 'Royal Festival Hall, Southbank Centre'], url: 'https://www.southbankcentre.co.uk/whats-on/' },
];

function isLondonShow(show) {
  return ['west-end', 'off-west-end'].includes(show.category)
    || (!show.category && show.market === 'west-end');
}

// Keep the existing Playbill implementation intact for every other region.
function routeVenueValidation(show, { london, playbill }) {
  return (isLondonShow(show) ? london : playbill)(show);
}

function londonSources(show) {
  const { OWE_VENUE_CONFIGS } = require('./venue-listing-discover');
  const key = normalizeVenueName(show.venue);
  const venue = [...OWE_VENUE_CONFIGS, ...EXTRA_VENUES].find(c =>
    [c.name, ...(c.coversVenues || []), ...(c.coverageExact || [])]
      .some(name => normalizeVenueName(name) === key));
  return [...new Set([...(venue ? [new URL(venue.url).hostname.replace(/^www\./, '')] : []), ...LONDON_LISTINGS])];
}

// OLT / London Theatre JSON-LD Events carry the FIRST UPCOMING PERFORMANCE as startDate, not the
// run's opening night (BRO-7737): a show that opened on 2026-10-07 read "2026-11-18" (the day the
// page was fetched), and a closed 2025 run read "2026-12-20" (next Christmas's return). Such a
// start can only contradict an opening date that falls AFTER it; an earlier opening is consistent.
const LISTING_START_MAX_GAP_DAYS = 400;
function isListingAggregator(url) {
  try { return LONDON_LISTINGS.includes(new URL(url).hostname.replace(/^www\./, '')); } catch { return false; }
}
function dropListingOpeningDateMismatch(mismatches, show, parsed, url) {
  if (!isListingAggregator(url) || !show.openingDate || !parsed?.dates?.openingDate) return mismatches;
  if (!parsed.fromJsonLd) return mismatches; // printed run ranges ARE the opening, keep them strict
  if (show.openingDate > parsed.dates.openingDate) return mismatches;
  // Only the next performance of THIS run or its annual return is plausible: a start years
  // later is another production at the same house (reviewer finding, BRO-7737).
  const gapDays = (Date.parse(parsed.dates.openingDate) - Date.parse(show.openingDate)) / 86400000;
  if (!(gapDays <= LISTING_START_MAX_GAP_DAYS)) return mismatches;
  return mismatches.filter(m => m.field !== 'openingDate');
}

function allowedSource(url, domains) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && domains.includes(u.hostname.replace(/^www\./, ''))
      && !/\.(?:pdf|jpe?g|png)$/i.test(u.pathname);
  } catch { return false; }
}

function titleMatches(title, expected) {
  // Venue headings sometimes include a producing company and author credit,
  // e.g. "Berliner Ensemble: De Profundis By Oscar Wilde". No fuzzy substring
  // match: "Hamlet" must not certify "Hamletmachine" or a related-show card.
  const names = [String(title || ''), ...String(title || '').split(/:\s+/)];
  return names.some(name => [name, name.replace(/\s+by\s+.+$/i, '')]
    .some(t => normalizeTitle(t) === normalizeTitle(expected)));
}

function isoDate(value) {
  if (typeof value !== 'string') return null;
  const m = value.match(/^\d{4}-\d{2}-\d{2}(?=$|T)/);
  if (!m) return null;
  const date = new Date(`${m[0]}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === m[0] ? m[0] : null;
}

function eventNodes(value) {
  if (!value || typeof value !== 'object') return [];
  if (Array.isArray(value)) return value.flatMap(eventNodes);
  const own = ['Event', 'TheaterEvent', 'PerformingArtsEvent'].some(t => hasJsonLdType(value, t)) ? [value] : [];
  return [...own, ...eventNodes(value['@graph']), ...eventNodes(value.mainEntity)];
}

function parsedEvidence(title, venue, start, end) {
  return {
    titleParse: { rawTitle: title, market: 'London', venue, year: null },
    dates: { openingDate: start, closingDate: end },
    tagLine: null,
  };
}

function parseLondonEvidence(html, show) {
  const dom = new JSDOM(html);
  try {
    const doc = dom.window.document;
    const events = [];
    for (const script of doc.querySelectorAll('script[type="application/ld+json"]')) {
      for (const ev of eventNodes(parseJsonLd(script.textContent))) {
        if (!titleMatches(ev.name, show.title)) continue;
        const start = isoDate(ev.startDate);
        const end = isoDate(ev.endDate);
        if (!start || !end || end < start) continue;
        // A same-day Event is one performance (OLT lists the first date), not the run's
        // end: stick-man and speculations read as closing on their opening day (BRO-5975).
        const runEnd = end === start && show.closingDate && show.closingDate !== start ? null : end;
        const locations = Array.isArray(ev.location) ? ev.location : [ev.location];
        // Official London Theatre puts the venue's page address in location.name and its name in
        // location.title; read raw, "Park Theatre" failed against a link every night (BRO-8432).
        const venue = locations.map(oltVenueName).find(Boolean) || null;
        events.push({ ...parsedEvidence(ev.name, venue, start, runEnd), fromJsonLd: true });
      }
    }
    // Preserve separate runs; never merge same-title events across years or
    // venues. Prefer the requested house and closest date when a listing has
    // several runs, while retaining a wrong-house candidate as a mismatch.
    if (events.length) {
      const ownStart = show.openingDate || show.previewsStartDate; // a run not yet opened has only previews
      const rank = e => (venuesMatch(e.titleParse.venue || '', show.venue || '') ? 0 : 1e7)
        + (ownStart ? Math.abs(Date.parse(e.dates.openingDate) - Date.parse(ownStart)) / 86400000 : 0);
      return events.sort((a, b) => rank(a) - rank(b))[0];
    }

    // Venue event pages also publish UK date ranges as visible text. Only
    // read the production heading and its nearby date block, never the URL,
    // footer year, publication date, or a season's related-show cards.
    for (const el of doc.querySelectorAll('script, style, nav, footer, aside')) el.remove();
    const heading = doc.querySelector('main h1, article h1, h1');
    if (!heading || !titleMatches(heading.textContent.trim(), show.title)) return null;
    const root = heading.closest('main, article') || doc.body;
    for (const el of root.querySelectorAll('p, div, br, h1, h2, h3, time')) {
      el.before(doc.createTextNode(' '));
      el.after(doc.createTextNode(' '));
    }
    const text = root.textContent.replace(/\s+/g, ' ').trim();
    const headingText = heading.textContent.replace(/\s+/g, ' ').trim();
    const offset = text.indexOf(headingText) + headingText.length;
    let nearby = text.slice(offset, offset + 400);
    const nextHeading = [...root.querySelectorAll('h1, h2, h3')]
      .find(el => el !== heading && (heading.compareDocumentPosition(el) & 4)
        && /related|also like|you may|other productions?|other events|more events/i.test(el.textContent));
    if (nextHeading) {
      const boundary = nearby.indexOf(nextHeading.textContent.replace(/\s+/g, ' ').trim());
      if (boundary >= 0) nearby = nearby.slice(0, boundary);
    }
    // An explicit year is mandatory; parseDateRangeText's nearest-year
    // inference is suitable for discovery, not cross-validating a revival.
    const range = nearby.match(/(?:\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+)?\b\d{1,2}(?:st|nd|rd|th)?(?:\s+[A-Za-z]+)?(?:\s+\d{4})?\s*[-\u2013\u2014]\s*(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*\s+)?\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s+\d{4}\b/i);
    if (!range) return null;
    const dates = parseDateRangeText(range[0], { dayFirst: true });
    if (!dates.firstDate || !dates.lastDate) return null;
    // A page's visible production venue can confirm the house. Its host alone
    // cannot: the Barbican and National Theatre each have several auditoria.
    const venueNode = root.querySelector('[itemprop="location"], .event-venue, .venue, .location');
    const venueText = venueNode?.textContent.replace(/\s+/g, ' ').trim();
    const venue = venueText && nearby.includes(venueText) ? venueText : null;
    return parsedEvidence(heading.textContent.trim(), venue, dates.firstDate, dates.lastDate);
  } finally { dom.window.close(); }
}

/**
 * The other catalogue row whose run this page describes, or null (BRO-8432). A return
 * engagement keeps the title and the house, so the venue cannot tell the runs apart: Arcola's
 * one Quartet in Autumn page shows the 2027 return, never the 2026 premiere. Needs a row
 * linked to this one through priorRuns (either way round) whose start or end the page prints,
 * while this show's own dates are both far off. An unlinked same-title row is not enough: a
 * duplicate or a bad stub must still read as a mismatch.
 */
function rowForOtherRun(show, parsed, catalogue, linked = linkedByPriorRuns) {
  const page = parsed?.dates || {};
  const pageVenue = parsed?.titleParse?.venue;
  const near = row => [[row.previewsStartDate, page.openingDate], [row.openingDate, page.openingDate], [row.closingDate, page.closingDate]]
    .some(([a, b]) => { const d = daysBetween(a, b); return d !== null && d <= DATE_DELTA_DAYS; });
  if (near(show)) return null;
  return (catalogue || []).find(row => row && row.id !== show.id && linked(row, show)
    && (!pageVenue || venuesMatch(pageVenue, row.venue || '')) && near(row)) || null;
}

function linkedByPriorRuns(row, show) {
  const lists = (a, id) => (a.priorRuns || []).some(run => run && run.id === id);
  return lists(row, show.id) || lists(show, row.id);
}

/**
 * The Playbill path's version (BRO-8432): the other row already owns this exact Playbill page
 * (`pinned` is data/playbill-urls.json's shows map). The Very Hungry Caterpillar's 2026 return to
 * the DR2 drew the 2023 run's page and failed the nightly audit. Only for the same title, with
 * both runs dated and not overlapping, so a duplicate row still fails. priorRuns links are left to
 * compareShow, which already explains those fields and keeps the match.
 */
function rowOwningPlaybillPage(show, parsed, catalogue, { url, pinned }) {
  const start = row => row.previewsStartDate || row.openingDate;
  const before = (a, b) => Boolean(a.closingDate && start(b) && a.closingDate < start(b));
  return rowForOtherRun(show, parsed, catalogue, row => Boolean(url) && (pinned || {})[row.id] === url
    && titleMatches(row.title, show.title) && (before(row, show) || before(show, row)));
}

/**
 * Does the page print one performance of a run shows.json has as still open with no end date?
 * (BRO-8432.) Mamma Mia! The Party has run at The O2 since 2019 and the venue's page names only
 * its next bookable night (31 December 2026), so the audit read 2026 as the run's opening year.
 * A single night inside an open-ended run says nothing about when that run opened. A page that
 * prints a span, or a night before the recorded start, still counts.
 */
function isNightOfOpenRun(show, parsed) {
  const { openingDate: night, closingDate: end } = parsed?.dates || {};
  const start = show.previewsStartDate || show.openingDate;
  return show.status === 'open' && !show.closingDate && Boolean(night && start) && night === end && start < night;
}

async function validateLondonShow(show, {
  fetchPage = require('./scraper').fetchPage,
  serpQuery = require('./url-discovery').serpQuery,
  catalogue = [],
  log = () => {},
} = {}, budget) {
  const domains = londonSources(show);
  const base = { id: show.id, title: show.title, venue: show.venue, validationSource: 'london', playbillUrl: null, mismatches: [], parsed: null };
  const tried = new Set();
  let anyQueryCompleted = false;
  let fetchFailed = false;
  let fallback = null;
  // Same-title pages dropped as another production; surfaced like the Playbill path's
  // rejectedWrongPage so validate-show-venue prints its "confirm venue and year" warning.
  const rejected = [];
  const outOfTime = () => budget?.exceeded() === true;
  // Maximum three page fetches per show, including existing evidence links.
  // No LLM calls, no per-performance requests, and no Playbill cache writes.
  async function check(url) {
    if (outOfTime() || !allowedSource(url, domains) || tried.has(url) || tried.size >= 3) return null;
    tried.add(url);
    log(`  London source: ${url}`);
    try {
      const response = await fetchPage(url, { timeout: 30000 });
      const parsed = parseLondonEvidence(response.content || '', show);
      if (!parsed) return null;
      const otherRun = rowForOtherRun(show, parsed, catalogue);
      if (otherRun) {
        log(`  London source rejected: describes ${otherRun.id}: ${url}`);
        rejected.push({ url, reason: `run of ${otherRun.id}`, pageVenue: parsed.titleParse?.venue || null });
        return null;
      }
      // Empty URL intentionally: compareShow's Playbill URL-year heuristic
      // must never derive London metadata from a URL.
      const comparison = compareShow({ ...show, category: show.category || 'west-end' }, parsed, '');
      comparison.mismatches = dropListingOpeningDateMismatch(comparison.mismatches, show, parsed, url);
      // Undated provisional rows still name a production year. Read that
      // year from the record ID, and the source year from the actual event
      // date. Numeric titles must not supply the record's production year.
      if (!show.openingDate) {
        // The announced previews date beats the id year: an id minted in 2026 for a
        // run that starts 2027-03-30 (bluebirds-off-west-end-2026) is not a wrong year.
        const idYear = show.id?.match(/(?:^|-)((?:19|20)\d{2})$/)?.[1];
        const previewsYear = typeof show.previewsStartDate === 'string' && /^\d{4}-/.test(show.previewsStartDate)
          ? show.previewsStartDate.slice(0, 4) : null;
        // Only the id year or the next: a previews date copied from an old page must not mask a stale id.
        const expectedYear = previewsYear && idYear && (Number(previewsYear) - Number(idYear) === 1) ? previewsYear : (idYear || previewsYear);
        const sourceYear = parsed.dates.openingDate.slice(0, 4);
        if (expectedYear && expectedYear !== sourceYear) {
          comparison.mismatches.push({ field: 'opening-year', shows: Number(expectedYear), playbill: Number(sourceYear) });
        }
      }
      // Only when the page names our own house: elsewhere the dates are what tells the runs apart.
      if (comparison.venueCheck === 'match' && isNightOfOpenRun(show, parsed)) {
        comparison.mismatches = comparison.mismatches.filter(m => !['opening-year', 'openingDate', 'closingDate'].includes(m.field));
      }
      // BRO-8432: the Playbill path drops a page that describes another production (other
      // venue AND a year or more away, BRO-7737/8915); this path never did, so a same-title
      // revival listing (August: Osage County 2008 vs a 2027 Noel Coward run, Ballad Lines
      // 2026 vs a 2027 Other Palace transfer) failed audit-provisional-venues every night.
      // The show's own officialUrl is never rejected: if it contradicts both venue and dates,
      // shows.json is what is wrong, and that must stay a mismatch.
      const wrongPage = url !== show.officialUrl
        && wrongProductionPage({ mismatches: comparison.mismatches, venueCheck: comparison.venueCheck, category: show.category });
      if (wrongPage) {
        log(`  London source rejected: describes a different production (${wrongPage} far off): ${url}`);
        rejected.push({ url, reason: wrongPage, pageVenue: parsed.titleParse?.venue || null });
        return null;
      }
      const row = { ...base, ...comparison, parsed, sourceUrl: url, urlSource: 'london', result: classifyComparison(comparison) };
      if (row.result === 'match') return row;
      // A second source may expose the venue or describe the correct run.
      if (!fallback || (fallback.result === 'mismatch' && row.result === 'venue-unverified')) fallback = row;
    } catch (e) {
      fetchFailed = true;
      log(`  London fetch failed: ${e.message}`);
    }
    return null;
  }
  for (const url of [show.officialUrl, ...(show.evidenceUrls || [])].filter(Boolean)) {
    if (outOfTime()) break;
    const row = await check(url);
    if (row) return row;
  }
  for (const domain of domains) {
    if (outOfTime() || tried.size >= 3) break;
    const query = `site:${domain} "${show.title}" "${show.venue || ''}"`;
    let results;
    try { results = await serpQuery(query, { nbResults: 5 }); }
    catch (e) { log(`  London search failed: ${e.message}`); continue; }
    if (!Array.isArray(results)) continue;
    anyQueryCompleted = true;
    for (const result of results) {
      if (outOfTime()) break;
      const row = await check(result.url);
      if (row) return row;
    }
  }
  if (fallback) return fallback;
  // Every page that answered described another production: the providers answered, so this is
  // the definitive no-page outcome, not a SERP outage (rejections can fill the 3-fetch cap
  // before any query runs).
  // A budget cut or a failed fetch still wins: those are not an answer.
  const answered = anyQueryCompleted || (rejected.length > 0 && tried.size >= 3);
  const result = outOfTime() ? 'budget-exhausted' : fetchFailed ? 'fetch-error' : answered ? 'no-london-url' : 'serp-error';
  return rejected.length ? { ...base, result, rejectedWrongPage: rejected[0] } : { ...base, result };
}

module.exports = { rowForOtherRun, rowOwningPlaybillPage, isNightOfOpenRun, dropListingOpeningDateMismatch, isLondonShow, routeVenueValidation, londonSources, parseLondonEvidence, validateLondonShow };
