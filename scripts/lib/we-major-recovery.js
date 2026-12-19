'use strict';

/**
 * BRO-6155: pure logic for recovering missing major-outlet reviews on West End
 * historical shows (seasons 2016-17..2020-21). Extracted per CLAUDE.md §15 so
 * we-major-recovery.test.mjs exercises the real functions.
 *
 * Slot = (show, major outlet) with no scored review in reviews.json.
 */

const { WE_HISTORICAL_DISCOVERY_SOURCES } = require('./we-historical-corroboration.js');
const {
  earliestShowDate, DAYS_BEFORE_PREVIEW, UK_DAYS_BEFORE_PREVIEW, DAYS_AFTER_CLOSE,
} = require('./date-guard.js');

// slot -> how to search and file it. `domain` is the SERP site: scope (the
// held reviews' real hosts; the SERP matcher compares bare hosts, so no path
// suffix). `serp: false` = never searched: Observer reviews sit on
// theguardian.com/stage or observer.co.uk, so a Guardian-host hit cannot be
// told from a Guardian review).
// `outletId` is passed to ingest verbatim so the file lands under the same
// identity as the reviews we already hold. `ids` = outletIds that fill the slot.
const MAJOR = [
  { slot: 'guardian', outletId: 'guardian', ids: ['guardian'], domain: 'theguardian.com', tier: 1 },
  { slot: 'telegraph', outletId: 'telegraph', ids: ['telegraph'], domain: 'telegraph.co.uk', tier: 1 },
  { slot: 'standard', outletId: 'standard', ids: ['standard'], domain: 'standard.co.uk', tier: 1 },
  { slot: 'times', outletId: 'times-uk', ids: ['times-uk'], domain: 'thetimes.co.uk', hosts: ['thetimes.co.uk', 'thetimes.com'], tier: 1 },
  { slot: 'ft', outletId: 'financialtimes', ids: ['financialtimes'], domain: 'ft.com', tier: 1 },
  { slot: 'stage', outletId: 'thestage', ids: ['thestage'], domain: 'thestage.co.uk', tier: 2 },
  { slot: 'whatsonstage', outletId: 'whatsonstage', ids: ['whatsonstage'], domain: 'whatsonstage.com', tier: 2 },
  { slot: 'timeout', outletId: 'timeout-london', ids: ['timeout-london'], domain: 'timeout.com', tier: 2 },
  { slot: 'independent', outletId: 'independent', ids: ['independent'], domain: 'independent.co.uk', tier: 2 },
  { slot: 'observer', outletId: 'observer', ids: ['observer'], domain: 'theguardian.com', tier: 2, serp: false },
  { slot: 'artsdesk', outletId: 'artsdesk', ids: ['artsdesk'], domain: 'theartsdesk.com', tier: 3 },
  { slot: 'daily-mail', outletId: 'daily-mail', ids: ['daily-mail', 'mail-on-sunday'], domain: 'dailymail.co.uk', tier: 3 },
];
const BY_SLOT = new Map(MAJOR.map(m => [m.slot, m]));
const SLOT_OF = new Map(MAJOR.flatMap(m => m.ids.map(i => [i, m.slot])));

const isScored = r => typeof r.assignedScore === 'number' && Number.isFinite(r.assignedScore);
const startYear = s => +((String(s).match(/^(\d{4})/) || [])[1] || 0);

/** One row per we-historical show in [from, to] season start years. */
function buildSlots(shows, reviews, from = 2016, to = 2020) {
  const by = new Map();
  for (const r of reviews) {
    if (!isScored(r)) continue;
    if (!by.has(r.showId)) by.set(r.showId, []);
    by.get(r.showId).push(r);
  }
  const rows = [];
  for (const s of shows) {
    if (!WE_HISTORICAL_DISCOVERY_SOURCES.has(s.discoverySource)) continue;
    const y = startYear(s.season);
    if (y < from || y > to) continue;
    const rs = by.get(s.id) || [];
    const have = new Set(rs.map(r => SLOT_OF.get(r.outletId)).filter(Boolean));
    rows.push({
      id: s.id, title: s.title, season: s.season, counted: rs.length, majorHeld: have.size,
      missing: MAJOR.map(m => m.slot).filter(x => !have.has(x)),
    });
  }
  return rows;
}

function summarize(rows) {
  const out = {};
  for (const r of rows) {
    const o = (out[r.season] = out[r.season] || { shows: 0, major: 0, counted: 0, slots: 0 });
    o.shows++; o.major += r.majorHeld; o.counted += r.counted; o.slots += r.missing.length;
  }
  return Object.fromEntries(Object.entries(out).sort().map(([k, v]) => [k, {
    shows: v.shows, avgMajor: +(v.major / v.shows).toFixed(2),
    avgCounted: +(v.counted / v.shows).toFixed(2), missingSlots: v.slots,
  }]));
}

/**
 * Work queue, highest value first: T1 outlets, then T2, then T3; inside a tier
 * the shows with the fewest counted reviews (nearest the 5-review display
 * threshold) go first.
 */
function orderQueue(rows, { slots = null } = {}) {
  const q = [];
  for (const r of rows) {
    for (const slot of r.missing) {
      if (slots && !slots.has(slot)) continue;
      q.push({ showId: r.id, title: r.title, season: r.season, slot, tier: BY_SLOT.get(slot).tier, counted: r.counted });
    }
  }
  return q.sort((a, b) => a.tier - b.tier || a.counted - b.counted || a.showId.localeCompare(b.showId) || a.slot.localeCompare(b.slot));
}

// ---- date window (same rule as the rebuild's date flagger) ----------------

const addDays = (iso, n) => new Date(Date.parse(iso) + n * 864e5).toISOString().slice(0, 10);

/** [start, end] YYYY-MM-DD a review of this show may be dated in, or null when the show has no usable date. */
/** Declared earlier runs of the same production (priorRuns not marked inheritReviews:false). */
const inheritedRuns = show => (Array.isArray(show && show.priorRuns) ? show.priorRuns : [])
  .filter(pr => pr && pr.inheritReviews !== false && pr.openingDate);
/** The show's venue plus each inherited prior run's venue: a first-run review names the first house. */
const showVenues = show => [show && show.venue, ...inheritedRuns(show).map(pr => pr.venue)].filter(Boolean);
function showWindow(show, outletId) {
  // A declared first run (BRO-9311) opens the window: its reviews belong to this production.
  const earliest = [earliestShowDate(show), ...inheritedRuns(show).map(pr => pr.openingDate)].filter(Boolean).sort()[0];
  if (!earliest) return null;
  const trusted = new Set(['thestage', 'financialtimes', 'guardian', 'times-uk', 'telegraph', 'standard', 'whatsonstage', 'independent']);
  const before = trusted.has(outletId) ? UK_DAYS_BEFORE_PREVIEW : DAYS_BEFORE_PREVIEW;
  // An open-ended run is capped a year after opening: a review a year on is another production.
  const end = show.closingDate ? addDays(show.closingDate, DAYS_AFTER_CLOSE) : addDays(show.openingDate || earliest, 365);
  return { start: addDays(earliest, -before), end };
}

// ---- WhatsOnStage review posts (free WP REST) -> missing slots -------------

const { foldDiacritics } = require('./title-match');
const norm = s => foldDiacritics(String(s || '')).toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ')
  .replace(/^(the|a|an) /, '').replace(/ the musical$| a new musical$| the play$/, '').trim();
const venueNorm = t => norm(t).replace(/\btheatre\b/g, '').replace(/\s+/g, ' ').trim();
// Names a house went by when older reviews were written, so a 2011 review naming the
// Cottesloe still agrees with a row stored under the Dorfman (BRO-6503).
const FORMER_VENUE_NAMES = { dorfman: ['cottesloe'], 'harold pinter': ['comedy'], sondheim: ['queen s'], 'trafalgar': ['trafalgar studios'] };
// "Theatre Royal Haymarket" is "Haymarket" in a review's place line; same for Drury Lane.
// Only a "Theatre Royal X" name loses its "royal" ("Royal Court" must not become "court").
// `alt` names are ordinary words ("comedy", "haymarket"), so in free text they count only
// as a place: "Comedy, London" or "Comedy Theatre", never "a black comedy".
const venueNames = t => {
  const v = venueNorm(t);
  if (!v) return { main: null, alt: [] };
  const n = norm(t);
  const alt = [];
  if (/(^| )theatre royal /.test(n) || /haymarket theatre royal|drury lane theatre royal/.test(n)) alt.push(v.replace(/^royal /, '').replace(/ royal$/, ''));
  for (const [k, names] of Object.entries(FORMER_VENUE_NAMES)) if (` ${v} `.includes(` ${k} `)) alt.push(...names);
  return { main: v, alt: [...new Set(alt)].filter(x => x && x !== v), head: venueHead(t, v) };
};
// "Minerva Theatre, Chichester": the house before the comma, as text names it ("minerva theatre")
// and bare ("minerva"). Only distinctive names (6+ letters) count, never "royal" from "Theatre Royal, Bath".
const venueHead = (t, v) => {
  const i = String(t || '').indexOf(',');
  if (i <= 0) return [];
  const h = venueNorm(String(t).slice(0, i));
  return h && h !== v && h.replace(/ /g, '').length >= 6 ? [...new Set([norm(String(t).slice(0, i)), h])] : [];
};
const venueVariants = t => { const { main, alt, head } = venueNames(t); return main ? [main, ...alt, ...head] : []; };
const venueInText = (venue, text) => {
  const { main, alt, head } = venueNames(venue);
  if (!main) return true;
  return text.includes(` ${main} `) || head.some(h => text.includes(` ${h} `)) || alt.some(a => text.includes(` ${a} london `) || text.includes(` ${a} theatre `) || text.includes(` ${a} studios `));
};
const venueAgrees = (a, b) => { const x = venueVariants(a), y = venueVariants(b); return x.some(n => y.includes(n)); };

/**
 * Posts for a show's missing WhatsOnStage slot: same title, dated in [opening-14d, opening+60d],
 * and the venue named in the post equals the show's (a post naming another venue is another
 * production). A post naming no venue counts only as the single title+date hit.
 */
function matchWosPosts(rows, shows, posts) {
  const byId = new Map(shows.map(s => [s.id, s]));
  const out = [];
  for (const r of rows) {
    if (!r.missing.includes('whatsonstage')) continue;
    const s = byId.get(r.id);
    if (!s || !s.openingDate) continue;
    const lo = addDays(s.openingDate, -14), hi = addDays(s.openingDate, 60);
    let hits = posts.filter(p => p.date >= lo && p.date <= hi && norm(p.title) === norm(s.title));
    const n = hits.length;
    hits = hits.filter(p => (p.venue ? venueAgrees(p.venue, s.venue) : n === 1));
    if (hits.length) out.push({ showId: r.id, slot: 'whatsonstage', posts: hits.map(h => ({ url: h.url, date: h.date })) });
  }
  return out;
}


// ---- WhatsOnStage review round-ups (free WP REST, category 69) -> missing slots --------

/**
 * Candidates from WOS round-up posts (lib/wos-roundup.js parses them): a round-up names a
 * show (italic title, or its legacy listing link) and is dated the day after press night,
 * so it counts for a row when a title matches, it is dated in [opening-14d, opening+60d],
 * and its body names the row's venue, or it is the only title+date hit. Each linked critic
 * whose outlet fills a missing slot becomes that slot's candidate URL; run --candidates
 * ingests it through the same date-window and wrong-show guards.
 */
const NAMES_A_VENUE = / (?:theatre|theater|playhouse|opera house|coliseum|palladium|warehouse|vic|court|studios|arts centre|hall) /;

function matchRoundups(rows, shows, roundups) {
  const { parseRoundupEntries, roundupTitles, roundupHeadline, roundupUrlFitsSlot } = require('./wos-roundup.js');
  const { decodeHtmlEntities } = require('./text-cleaning');
  const byId = new Map(shows.map(s => [s.id, s]));
  const prepared = roundups.map(p => ({
    date: String(p.date || '').slice(0, 10), link: p.link,
    titles: roundupTitles(p).map(norm),
    headline: ` ${norm(roundupHeadline(p))} `,
    // Entities decoded first: Wyndham&#8217;s would otherwise read as "wyndham 8217 s" and miss the venue.
    head: ` ${norm(decodeHtmlEntities(String(p.acf?.body || p.body || '').replace(/<[^>]+>/g, ' ')).slice(0, 2500))} `,
    body: p.acf?.body || p.body || '',
  }));
  const out = [];
  for (const r of rows) {
    const s = byId.get(r.id);
    if (!s || !s.openingDate) continue;
    const t = norm(s.title);
    // Plain headline words count only for titles of 6+ letters, so "Ghost" or "Hair"
    // never matches a headline that merely uses the word.
    const named = p => p.titles.includes(t) || (t.replace(/ /g, '').length >= 6 && p.headline.includes(` ${t} `));
    // This run, then each declared earlier run of the same production (a transfer's
    // Hampstead or National run, BRO-9311): its round-up reviewed the same show.
    // venue-write-guard-ok: in-memory match windows, never written to shows.json
    const runs = [{ venue: s.venue, lo: addDays(s.openingDate, -14), hi: addDays(s.openingDate, 60), prior: false }];
    for (const pr of Array.isArray(s.priorRuns) ? s.priorRuns : []) {
      if (!pr || pr.inheritReviews === false || !pr.openingDate || !pr.venue) continue;
      // Ends before this run's own window starts: a West End round-up that says "transfers
      // from the Royal Court" belongs to this run, not to the first one.
      let hi = addDays(pr.closingDate || pr.openingDate, pr.closingDate ? 14 : 60);
      if (hi >= runs[0].lo) hi = addDays(runs[0].lo, -1);
      runs.push({ venue: pr.venue, lo: addDays(pr.openingDate, -14), hi, prior: true });
    }
    const posts = [];
    for (const run of runs) {
      let hits = prepared.filter(p => p.date >= run.lo && p.date <= run.hi && named(p));
      // Venue: a hit naming the run's venue wins; one naming some other theatre is another
      // production (a tour, a regional run); a lone hit naming no theatre at all is kept for
      // this run only (2013+ round-ups often open straight on the critics), never for a prior run.
      const ours = hits.filter(p => venueInText(run.venue, p.head));
      if (ours.length) hits = ours;
      else hits = run.prior ? [] : hits.filter(p => !NAMES_A_VENUE.test(p.head));
      if (hits.length === 1 && !posts.includes(hits[0])) posts.push(hits[0]);
    }
    if (!posts.length) continue;
    const missing = new Set(r.missing);
    const bySlot = new Map();
    for (const post of posts) {
      for (const e of parseRoundupEntries(post.body)) {
        if (!e.slot || !e.url || !missing.has(e.slot)) continue;
        // The link must be that outlet's own site: a "Guardian" label on another outlet's link
        // would be filed under whatever outlet ingest resolves, past the slot's guards.
        if (!roundupUrlFitsSlot(e.url, e.slot, BY_SLOT.get(e.slot))) continue;
        // Every linked critic for the slot is kept, in post order: when the first link is dead or
        // fails the wrong-show guard, run tries the next.
        const list = bySlot.get(e.slot) || [];
        if (!list.some(x => x.e.url === e.url)) list.push({ e, post });
        bySlot.set(e.slot, list);
      }
    }
    for (const [slot, list] of bySlot) {
      out.push({ showId: r.id, slot, source: 'wos-roundup', roundup: list[0].post.link,
        posts: list.map(({ e, post }) => ({ url: e.url, date: post.date, critic: e.critic, stars: e.stars })) });
    }
  }
  return out;
}

/**
 * Earlier runs of a West End row's production that the row does not declare (BRO-9311): a WOS
 * round-up naming the title, dated 21-240 days before the row's press night, that names another
 * London venue and not the row's own. Chariots of Fire (Hampstead, May 2012, then the Gielgud)
 * and One Man, Two Guvnors (National, May 2011, then the Adelphi) are the cases that lost their
 * first-run reviews. Pure; returns candidates for a reviewed priorRuns fix, never writes.
 * @returns {Array<{showId, venue, roundupDate, impliedOpening, link}>}
 */
// The National's stages are one house for this check: a first run declared at the Cottesloe
// answers a round-up that says "National Theatre".
const NT_STAGES = ['national', 'olivier', 'lyttelton', 'cottesloe', 'dorfman'];
const sameHouse = (a, b) => {
  const nt = v => NT_STAGES.some(x => ` ${venueNorm(v)} `.includes(` ${x} `));
  return nt(a) && nt(b);
};
// Stricter than venueInText for free text: a short one-word house ("Rose", "Palace", "Savoy") counts
// only with "Theatre" after it, so "Mama Rose" or "Buckingham Palace" is not a venue.
const namesHouse = (venue, text) => {
  const { main } = venueNames(venue);
  if (!main) return false;
  if (main.includes(' ') || main.length >= 7) return venueInText(venue, text); // "minerva", "tricycle" read as names
  return text.includes(` ${main} theatre `) || (norm(venue) !== main && text.includes(` ${norm(venue)} `));
};
function findPriorRunCandidates(shows, roundups, { from = '2000-01-01', to = '2100-01-01' } = {}) {
  const { roundupTitles } = require('./wos-roundup.js');
  const { decodeHtmlEntities } = require('./text-cleaning');
  // London houses plus the out-of-town and fringe houses that feed West End transfers.
  const FEEDERS = ['Chichester Festival Theatre', 'Minerva Theatre', 'Hampstead Theatre', 'Menier Chocolate Factory', 'Donmar Warehouse',
    'Almeida Theatre', 'Young Vic', 'Tricycle Theatre', 'Royal Exchange', 'Crucible Theatre', "Regent's Park Open Air Theatre",
    'Royal Court', 'National Theatre', 'Kiln Theatre', 'Bridge Theatre', 'Southwark Playhouse', 'Park Theatre', 'Bush Theatre',
    'Royal and Derngate', 'Theatre Royal Bath', 'Watermill Theatre', 'Curve', 'Birmingham Rep', 'Leeds Playhouse', 'Liverpool Everyman'];
  const venues = [...new Set([...FEEDERS, ...shows.filter(s => /west-end/.test(s.category || '') && s.venue).map(s => s.venue)])];
  const prepared = roundups.map(p => ({
    date: String(p.date || '').slice(0, 10), link: p.link, titles: roundupTitles(p).map(norm),
    head: ` ${norm(decodeHtmlEntities(String(p.acf?.body || p.body || '').replace(/<[^>]+>/g, ' ')).slice(0, 2500))} `,
  }));
  const out = [];
  for (const s of shows) {
    if (!/^we-historical/.test(s.discoverySource || '') || !s.openingDate || s.openingDate < from || s.openingDate > to) continue;
    const t = norm(s.title);
    const declared = (s.priorRuns || []).map(r => r && r.venue).filter(Boolean);
    const lo = addDays(s.openingDate, -PRIOR_RUN_LOOKBACK_DAYS), hi = addDays(s.openingDate, -21);
    for (const p of prepared) {
      if (p.date < lo || p.date > hi || !p.titles.includes(t)) continue;
      const other = venues.filter(v => !venueAgrees(v, s.venue) && !sameHouse(v, s.venue) && namesHouse(v, p.head));
      if (!other.length || other.some(v => declared.some(d => venueAgrees(d, v) || sameHouse(d, v)))) continue;
      // Venue names are matched as words, so a round-up can name several (the first run's house and
      // the transfer house it mentions): the candidate lists them all for the reviewed fix to pick.
      out.push({ showId: s.id, title: s.title, venuesNamed: other, roundupDate: p.date, impliedOpening: addDays(p.date, -1), link: p.link, rowOpening: s.openingDate, rowVenue: s.venue });
    }
  }
  return out;
}

// ---- Which free sources have run on which season (BRO-9311) ----------------
// Root cause this guards: each source was added to the recovery after some seasons were
// already done (The Observer in Nov 2026, WOS round-ups in Dec 2026) and only ever ran on
// the seasons being worked on then, so 2010-13 never got them and nothing said so. Each
// source pass that covers a season completely leaves a marker in the candidates file; a
// full run records it per season in the campaign state, and the season audit reads it.
const RECOVERY_SOURCES = ['wos', 'wos-roundup', 'guardian', 'observer', 'standard-sitemap'];
const seasonLabels = (from, to) => { const out = []; for (let y = from; y <= to; y++) out.push(`${y}-${y + 1}`); return out; };
const sourceMarker = (source, from, to) => ({ marker: 'source-ran', source, seasons: seasonLabels(from, to) });
const isSourceMarker = c => Boolean(c && c.marker === 'source-ran');
/** A pass counts as covering its seasons when at most 5% of its lookups failed (a retry run re-searches anyway). */
const passComplete = (asked, failed) => asked === 0 || failed / asked <= 0.05;
/**
 * Marker for the seasons in [from, to] that this pass covered. `tally` is
 * {season: {asked, failed}} per lookup (a row, or a row whose month fetch failed); a season
 * is covered when its own lookups pass passComplete, so failures bunched in one season
 * cannot mark it searched on the strength of the others. A season with no lookups had
 * nothing missing for this source and counts as covered. Null when no season qualifies.
 */
function coveredSeasonMarker(source, from, to, tally) {
  const seasons = seasonLabels(from, to).filter(season => {
    const t = (tally || {})[season] || { asked: 0, failed: 0 };
    return passComplete(t.asked, t.failed);
  });
  return seasons.length ? { marker: 'source-ran', source, seasons } : null;
}
/**
 * Earliest date the round-up fetch must start for these rows: the season start minus
 * PRIOR_RUN_LOOKBACK_DAYS (the transfer scan's reach), or a declared prior run's opening
 * minus 14 days when that is earlier. Pure; ISO dates compare as strings.
 */
const PRIOR_RUN_LOOKBACK_DAYS = 240;
function roundupFetchStart(shows, rows, seasonStart) {
  const ids = new Set((rows || []).map(r => r.id));
  let start = addDays(seasonStart, -PRIOR_RUN_LOOKBACK_DAYS);
  for (const s of shows || []) {
    if (!ids.has(s.id)) continue;
    for (const pr of s.priorRuns || []) {
      if (!pr || !pr.openingDate || pr.inheritReviews === false) continue;
      const d = addDays(pr.openingDate, -14);
      if (d < start) start = d;
    }
  }
  return start;
}
/** Markers cut to the seasons in [from, to]: what a run over those seasons may record. */
const scopeMarkers = (markers, from, to) => {
  const here = new Set(seasonLabels(from, to));
  return (markers || []).map(mk => ({ ...mk, seasons: (mk.seasons || []).filter(x => here.has(x)) }));
};
/**
 * Guardian Content API search text for a title: the API answers HTTP 400 to a phrase holding
 * ':' '/' '[' and similar ("2:22 A Ghost Story", "Heathers: The Musical", "[title of show]"),
 * which cost 23 lookups on Dec 14. Punctuation becomes a space; the API tokenizes the article
 * text the same way, so the phrase still matches.
 */
const guardianQueryTitle = title => String(title || '').replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim();
/**
 * Search windows for a show's Guardian/Observer review: its own opening, then each declared
 * first run that shares its reviews (BRO-9311: Chariots of Fire's Hampstead review).
 */
function guardianWindows(show) {
  const out = [];
  if (show && show.openingDate) out.push({ lo: addDays(show.openingDate, -14), hi: addDays(show.openingDate, 60), venue: show.venue });
  for (const pr of inheritedRuns(show)) {
    let hi = addDays(pr.closingDate || pr.openingDate, pr.closingDate ? 14 : 60);
    if (out[0] && hi >= out[0].lo) hi = addDays(out[0].lo, -1);
    const lo = addDays(pr.openingDate, -14);
    if (lo <= hi && pr.venue) out.push({ lo, hi, venue: pr.venue });
  }
  return out;
}
/**
 * One Guardian/Observer search pass over rows (pure apart from the injected `search`/`wait`).
 * search(show, window, q) resolves {status, results}. A 429 is retried once after a pause (a
 * per-second burst); a second 429 means the key's daily quota is spent: the pass stops and every
 * row not searched counts as failed, and its season is withheld from the marker however small
 * its share (Dec 14: 72 lookups 429'd in one pass). Returns {out, tally, asked, failed, ok,
 * quotaSpent, blockedSeasons}.
 */
async function guardianPass({ rows, shows, slot, search, wait = async () => {}, log = () => {} }) {
  const out = [], tally = {}, blockedSeasons = new Set();
  let asked = 0, failed = 0, ok = 0, quotaSpent = false;
  for (const r of rows) {
    const s = shows.get(r.id);
    if (!s || !s.openingDate) continue;
    asked++;
    const q = guardianQueryTitle(s.title);
    if (quotaSpent || !q) { failed++; tallyLookup(tally, r.season, true); if (quotaSpent) blockedSeasons.add(r.season); continue; }
    for (const pr of Array.isArray(s.priorRuns) ? s.priorRuns : []) if (pr && pr.inheritReviews !== false && pr.openingDate && !pr.venue) log(`${r.id}: prior run ${pr.openingDate} has no venue; not searched`);
    const posts = [];
    let rowFailed = false;
    for (const w of guardianWindows(s)) {
      let res;
      try {
        res = await search(s, w, q);
        if (res.status === 429) { await wait(5000); res = await search(s, w, q); }
      } catch (e) { rowFailed = true; log(`${r.id}: ${e.message}`); await wait(1100); continue; }
      if (res.status === 429) { quotaSpent = true; rowFailed = true; blockedSeasons.add(r.season); log(`::warning::${slot.toUpperCase()}: Guardian API quota spent (HTTP 429 twice) at ${r.id}; rows not yet searched stay unsearched and their seasons unmarked. Re-run after the quota resets.`); break; }
      if (res.status !== 200) { rowFailed = true; log(`${r.id}: HTTP ${res.status}`); }
      else posts.push(...matchGuardianResults(s, res.results || [], slot, w));
      await wait(1100); // developer keys allow 1 call a second
    }
    if (rowFailed) failed++; else ok++;
    tallyLookup(tally, r.season, rowFailed);
    const seen = new Set();
    const uniq = posts.filter(p => !seen.has(p.url) && seen.add(p.url));
    if (uniq.length) out.push({ showId: r.id, slot, posts: uniq });
  }
  return { out, tally, asked, failed, ok, quotaSpent, blockedSeasons };
}
/** coveredSeasonMarker minus seasons a pass could not finish (quota spent mid-season). */
function passMarker(source, from, to, tally, blockedSeasons) {
  const m = coveredSeasonMarker(source, from, to, tally);
  if (!m) return null;
  const seasons = m.seasons.filter(x => !(blockedSeasons && blockedSeasons.has(x)));
  return seasons.length ? { ...m, seasons } : null;
}
/** Count one lookup for `season` into `tally`. */
function tallyLookup(tally, season, failed) {
  const t = (tally[season] = tally[season] || { asked: 0, failed: 0 });
  t.asked++; if (failed) t.failed++;
  return tally;
}
/** seasonSources {season: {source: iso}} with the markers' sources stamped at `at`. Pure. */
function recordSourcesRan(seasonSources, markers, at) {
  const out = JSON.parse(JSON.stringify(seasonSources || {}));
  for (const m of markers || []) {
    if (!isSourceMarker(m) || !RECOVERY_SOURCES.includes(m.source)) continue;
    for (const season of m.seasons || []) { out[season] = out[season] || {}; out[season][m.source] = at; }
  }
  return out;
}
/** Recovery sources never recorded as run on the season. */
function missingRecoverySources(seasonSources, season) {
  const ran = (seasonSources || {})[season] || {};
  return RECOVERY_SOURCES.filter(src => !ran[src]);
}

// ---- Guardian Content API search results -> missing guardian slots ---------

/**
 * Candidates for a show's missing Guardian slot from Content API search results (section=stage,
 * queried over the show's opening window with show-tags=tone and show-fields=headline,publication,bodyText).
 * A result counts when it is tagged tone/reviews, published by The Guardian (not The Observer, which shares
 * theguardian.com/stage and is filed under another outlet), its headline names the show title, it is dated in
 * [opening-14d, opening+60d], and its text names the show's venue (a same-titled regional or Broadway
 * production is another production). More than one such result means the title is ambiguous, so none is kept.
 */
// Pre-2013 news and blog pieces also carry tone/reviews (a Pulitzer story, a
// casting item, a theatreblog essay), so a review needs a star rating or
// "review" in its headline, and theatreblog posts never count (BRO-6503).
// outlet-census.js uses this too.
function guardianItemIsReview(r) {
  if (/\/theatreblog\//.test(r.webUrl || '')) return false;
  const f = r.fields || {};
  const headline = f.headline || r.webTitle || '';
  if (/\b(round ?up|readers?'? reviews?)\b/i.test(headline)) return false;
  return /\breview\b/i.test(headline) || /^[1-5]$/.test(String(f.starRating || '').trim());
}
// BRO-7998: the same Content API search also yields The Observer's reviews (publication "The Observer",
// filed under outletId observer). `slot` picks which publication a result must carry.
const PUBLICATION_OF = {
  guardian: /^(the guardian|theguardian\.com|guardian\.co\.uk)$/i,
  observer: /^the observer$/i,
};
function matchGuardianResults(show, results, slot = 'guardian', window = null) {
  const pubRe = PUBLICATION_OF[slot];
  if (!pubRe) throw new Error(`matchGuardianResults: unknown slot ${slot}`);
  if (!show || !show.openingDate) return [];
  const { lo, hi, venue } = window || guardianWindows(show)[0];
  const t = norm(show.title);
  if (!t || t.length < 4) return [];
  const hits = results.filter(r => {
    const date = String(r.webPublicationDate || '').slice(0, 10);
    if (date < lo || date > hi) return false;
    // Web-first pieces before the July 2013 domain move carry 'guardian.co.uk' (BRO-6503).
    if (!pubRe.test((r.fields && r.fields.publication) || '')) return false;
    if (!(r.tags || []).some(x => x.id === 'tone/reviews')) return false;
    if (!guardianItemIsReview(r)) return false;
    const f = r.fields || {};
    const headline = f.headline || r.webTitle || '';
    if (!` ${norm(headline)} `.includes(` ${t} `)) return false;
    const text = ` ${norm([f.standfirst, f.trailText, f.bodyText].filter(Boolean).join(' '))} `;
    return venueInText(venue || show.venue, text); // a first run's review names its own house
  });
  return hits.length === 1 ? [{ url: hits[0].webUrl, date: String(hits[0].webPublicationDate).slice(0, 10) }] : [];
}

// ---- spend tally ----------------------------------------------------------

/**
 * Dollars for scraper-spend-ledger rows. Scrapingdog is priced at the PAYG add-on
 * rate (the highest it can bill), so the tally is an upper bound. Bright Data rows
 * carry credits 0 and are one request each. Rows with no price (browserbase, memo
 * skips, breaker rows) add nothing.
 */
function ledgerUsd(rows, pricing, sinceIso = null) {
  if (sinceIso) rows = rows.filter(r => r.ts >= sinceIso);
  let usd = 0;
  const byProvider = {};
  for (const r of rows) {
    let u = 0;
    if (r.provider === 'scrapingdog') u = (r.credits || 0) * (pricing.scrapingdog.paygUsdPerUnit ?? pricing.scrapingdog.usdPerUnit);
    else if (r.provider === 'scrapingbee') u = (r.credits || 0) * pricing.scrapingbee.usdPerUnit;
    else if (r.provider === 'brightdata' && /^(web-unlocker|serp-unlocker|serp-api|collector-tier3)$/.test(r.fn || '') && r.success !== false) u = pricing.brightdata.usdPerUnit;
    usd += u;
    byProvider[r.provider] = (byProvider[r.provider] || 0) + u;
  }
  return { usd, byProvider };
}

/**
 * Running cost against a hard cap. Spend is the measured scraper dollars plus the
 * LLM scoring dollars already incurred and projected for the files this run wrote.
 */
class CostTally {
  constructor({ capUsd, scoringUsdPerReview = 0.04, reserveUsd = 0, priorScraperUsd = 0, priorWritten = 0 }) {
    this.capUsd = capUsd;
    this.scoringUsdPerReview = scoringUsdPerReview;
    this.reserveUsd = reserveUsd; // held back for work that follows (scoring of what is already written)
    this.priorScraperUsd = priorScraperUsd; // earlier runs of this campaign
    this.priorWritten = priorWritten;
    this.runScraperUsd = 0;
    this.written = 0;
  }
  get scraperUsd() { return this.priorScraperUsd + this.runScraperUsd; }
  setScraperUsd(usd) { this.runScraperUsd = usd; }
  recordWritten(n = 1) { this.written += n; }
  get projectedScoringUsd() { return (this.priorWritten + this.written) * this.scoringUsdPerReview; }
  get projectedTotalUsd() { return this.scraperUsd + this.projectedScoringUsd + this.reserveUsd; }
  /** True when one more slot (a search, plus a fetch and its scoring if it hits) could cross the cap. */
  wouldExceed(nextCallUsd) {
    return this.projectedTotalUsd + nextCallUsd + this.scoringUsdPerReview > this.capUsd;
  }
  line() {
    return `COST TALLY scraper=$${this.scraperUsd.toFixed(3)} scoring(proj ${this.priorWritten + this.written} files)=$${this.projectedScoringUsd.toFixed(3)} total=$${this.projectedTotalUsd.toFixed(3)} cap=$${this.capUsd}`;
  }
}

/** True when host belongs to the slot's outlet (bare host compare, www stripped). */
function hostMatchesSlot(m, host) {
  const h = String(host).replace(/^www\./, '');
  return (m.hosts || [m.domain]).some(d => h === d || h.endsWith('.' + d));
}

/**
 * True when the last URL path segment names THIS production of the show. The Stage puts the title in the headline
 * and URL, not in the review body, so the body-names-title guard cannot clear a real Stage review. Rules:
 * roundup slugs never match; the title tokens must appear in order (or, for a title of 9+ letters, squeezed
 * together, e.g. "Wonder.land" in damon-albarns-wonderland); a venue named after "-at-" must share a significant
 * word with the show's venue (a same-titled production elsewhere is another production); a slug with no venue
 * may carry at most two words beyond the title (and "review").
 */
function urlSlugNamesTitle(url, title, venue) {
  let slug = '';
  try { slug = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); } catch { return false; }
  const toks = (x) => String(x || '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
  const t = toks(title);
  const head = toks(slug.split('--')[0]);
  if (!t.length || !head.length) return false;
  if (/round-?up/.test(slug.toLowerCase()) || head.includes('roundup') || (head.includes('round') && head.includes('up'))) return false;
  const named = ` ${head.join(' ')} `.includes(` ${t.join(' ')} `)
    || (t.join('').length >= 9 && head.join('').includes(t.join('')));
  if (!named) return false;
  // Look for "-at-<venue>" only after the title, so a title containing "at" (Taken at Midnight) is not read as a venue.
  let titleEnd = 0;
  for (let i = 0; i + t.length <= head.length; i++) if (t.every((w, k) => head[i + k] === w)) { titleEnd = i + t.length; break; }
  const atAt = head.indexOf('at', titleEnd);
  if (atAt > 0 && atAt < head.length - 1) {
    const SKIP = new Set(['theatre', 'theater', 'london', 'royal', 'the', 'national', 'west', 'end']);
    const vt = toks(venue);
    let sig = vt.filter((w) => w.length >= 3 && !SKIP.has(w));
    // A venue made only of generic words ("National Theatre") must still be named: drop just the/theatre, and let
    // the National's three houses count for it.
    if (!sig.length) sig = vt.filter((w) => !['the', 'theatre', 'theater'].includes(w)).concat(vt.includes('national') ? ['olivier', 'lyttelton', 'dorfman', 'cottesloe'] : []);
    const slugVenue = head.slice(atAt + 1);
    return !sig.length || sig.some((w) => slugVenue.includes(w));
  }
  const extra = head.filter((w) => w !== 'review' && !t.includes(w)).length;
  return extra <= 2;
}

module.exports = {
  urlSlugNamesTitle,
  hostMatchesSlot, MAJOR, BY_SLOT, SLOT_OF, buildSlots, summarize, orderQueue, showWindow,
  norm, venueAgrees, matchWosPosts, matchRoundups, matchGuardianResults, guardianItemIsReview, ledgerUsd, CostTally, addDays,
  findPriorRunCandidates, RECOVERY_SOURCES, sourceMarker, isSourceMarker, passComplete, coveredSeasonMarker, tallyLookup, showVenues, inheritedRuns, seasonLabels, scopeMarkers, guardianQueryTitle, guardianWindows, guardianPass, passMarker, roundupFetchStart, PRIOR_RUN_LOOKBACK_DAYS, recordSourcesRan, missingRecoverySources,
};
