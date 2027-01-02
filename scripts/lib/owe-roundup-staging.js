'use strict';
// venue-write-guard-ok: a venue here is a catalogue or table spelling staged as a candidate; the shows.json write goes through buildOffWestEndVenueShowEntry -> sanitizeVenueForWrite.
/**
 * London shows only a review round-up names -> Off-West End staging (BRO-10559).
 *
 * Every other London finder reads a theatre's or ticket seller's listing. Small houses (Jack Studio, White Bear, Tabard,
 * Omnibus) have no listing we read, and a second A Christmas Carol was taken for the Old Vic's. On 2027-01-02 about 30
 * London shows with 5 to 16 reviews each, listed in Best of Theatre round-ups since August, had no page. The round-ups
 * were read only for shows we already had.
 *
 * A round-up is staged when MIN_REVIEWS of its links are registered outlets and the theatre is one we know. The review
 * links are the evidence: promote-owe-venue-candidates.js fetches one and checks it names the title before it writes.
 * What is left over (unknown theatre, West End house, unsure match) goes on the weekly card, so nothing is dropped unseen.
 * Off: UK_ROUNDUPS_DISABLED=1. Pure except readLondonRoundups.
 */
const { norm } = require('./venue-metro');
const { _bare: bare, _noAnd: noAnd } = require('./uk-tour-gaps');
const { clean, isOutOfScope, inLondon, townIn, sameKey } = require('./uk-show-gaps');
const { roundupHeadline, parseRoundup, runDates, articleText, entries } = require('./uk-roundup-reviews');
const { extractBestOfTheatreRows } = require('./bestoftheatre-roundup-discover');
const { resolveOutletFromUrl } = require('./review-normalization');
const { isWestEndVenue, isNonTheatreVenue, isLondonReceivingHouse, normalizeVenueName } = require('./venue-classification');
const { candidateHash } = require('./owe-candidate-hash');

const SOURCE = 'review-roundup';
const DATE = /property="article:published_time" content="([^"]+)"/i;
const MIN_REVIEWS = 3;
const EVIDENCE_LINKS = 3;
const DAY = 86400000;

// London theatres with reviewed shows and no page in the catalogue yet: the name we print for each.
const SMALL_HOUSES = ['Jack Studio Theatre', 'Tabard Theatre', 'Barons Court Theatre', 'Lion and Unicorn Theatre', 'Bridge House Theatre',
  'Playhouse East', 'The Big House', 'Lower Marsh Arts Club', 'White Bear Theatre', 'Omnibus Theatre', 'The Cockpit', 'Greenwich Theatre',
  'Richmond Theatre', 'New Wimbledon Theatre', 'Churchill Theatre, Bromley', 'Fairfield Halls, Croydon', 'Alexandra Palace Theatre',
  'Shoreditch Town Hall', 'Battersea Arts Centre', 'Old Red Lion Theatre', 'Drayton Arms Theatre', 'The Hope Theatre', 'Etcetera Theatre',
  'Camden People\'s Theatre', 'Union Theatre', 'The Space', 'Golden Goose Theatre', 'Brockley Jack Studio Theatre', 'OSO Arts Centre', 'Pleasance Theatre'];
// Opera and dance houses: their seasons come from listings, and most of what they stage has no page here by choice.
const OPERA_DANCE_HOUSE = /\b(?:royal opera house|linbury|coliseum|sadlers? wells|peacock theatre|the place|rambert)\b/;
const NOT_A_RUN = /\b(?:one-night|one night only|single performance|for one night|gala (?:concert|performance)|fundraising concert)\b/i;
const WEST_END = 'a West End theatre: add it by hand as west-end';
const TOUR_STOP = /\b(?:tour(?:s|ing)? (?:revival|production|version|until|to|continues|ends)|(?:UK|national|Ireland) tour|on tour|then tours?)\b/i;

const PANTO = /\bpanto(?:mimes?|s)?\b/i;

const houseWords = (v) => norm(String(v || '').replace(/^@/, '').replace(/['’]s\b/g, 's')).replace(/^the /, '').replace(/\bsohoplace\b/, 'soho place');
const GENERIC = new Set(['theatre', 'the', 'royal', 'and', 'of', 'at', 'arts', 'centre', 'studio', 'studios', 'new', 'playhouse', 'house', 'hall', 'main', 'london', 'upstairs', 'downstairs', 'park']);

// One address under several names: a complex and its rooms, and a renamed house.
const ROOMS = [['national theatre', 'olivier', 'lyttelton', 'dorfman'], ['young vic', 'maria', 'clare'], ['duke of yorks', 'tom stoppard']];

// Different theatres whose names share a word. The longest of these found in a name says which one it is.
const LOOKALIKES = ['bridge house', 'bridge theatre', 'young vic', 'old vic', 'old red lion', 'lion and unicorn', 'unicorn theatre', 'alexandra palace', 'other palace',
  'palace theatre', 'barons court', 'royal court', 'soho theatre walthamstow', 'soho theatre', 'soho place', 'cartridge place', 'stratford east', 'waterloo east', 'playhouse east',
  'sadlers wells', 'pearly queen', 'queen elizabeth hall', 'troubadour wembley park', 'troubadour canary wharf', 'park theatre', 'eventim apollo', 'apollo victoria', 'apollo theatre',
  'lyric hammersmith', 'lyric theatre'].sort((a, b) => b.length - a.length);
const lookalike = (s) => LOOKALIKES.find((n) => ` ${s} `.includes(` ${n} `));

/** Two names for one building, or possibly so: they share a telling word, or either has none ("Park Theatre"), where the whole name decides. */
function maybeSameHouse(a, b) {
  const x = houseWords(a);
  const y = houseWords(b);
  if (!x || !y) return true;
  if (lookalike(x) && lookalike(y) && lookalike(x) !== lookalike(y)) return false;
  if (` ${x} `.includes(` ${y} `) || ` ${y} `.includes(` ${x} `)) return true;
  const telling = (s) => s.split(' ').filter((w) => w.length > 2 && !GENERIC.has(w));
  const ys = new Set(telling(y));
  return telling(x).some((w) => ys.has(w)) || ROOMS.some((g) => g.some((n) => x.includes(n)) && g.some((n) => y.includes(n)));
}

/** Map of normalised name -> the spelling to store, over the London theatres in the catalogue and SMALL_HOUSES. */
function londonHouses(shows) {
  const count = new Map();
  for (const s of shows) {
    if ((s.category !== 'west-end' && s.category !== 'off-west-end') || !s.venue || /^tb[ac]$/i.test(s.venue)) continue;
    const k = normalizeVenueName(s.venue);
    if (!count.has(k)) count.set(k, new Map());
    count.get(k).set(s.venue, (count.get(k).get(s.venue) || 0) + 1);
  }
  const out = new Map([...count].map(([k, m]) => [k, [...m].sort((a, b) => b[1] - a[1])[0][0]]));
  for (const h of SMALL_HOUSES) {
    out.set(normalizeVenueName(h), h);
    out.set(normalizeVenueName(h.split(',')[0]), h); // "Fairfield Halls"
  }
  return out;
}

/** Round-up titles are in capitals; the article's own text has the real ones. A title never seen in mixed case is returned as printed. */
function realCase(title, text) {
  const words = title.split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['’‘]/g, "['’‘]"));
  const re = new RegExp(`(${words.join('\\s+')})(\\s+(?:is|runs|ran|plays|played|continues)\\s+(?:booking\\s+)?(?:at|in|until)\\b)?`, 'gi');
  const seen = new Map();
  // The article's own last line ("HAM runs at Soho Theatre Upstairs") settles it: some titles really are in capitals.
  for (const [, t, line] of text.matchAll(re)) if (line || (t !== t.toUpperCase() && /^[^a-z]/.test(t))) seen.set(t, (seen.get(t) || 0) + (line ? 100 : 1));
  const best = [...seen].sort((x, y) => y[1] - x[1])[0];
  return (best ? best[0] : title).replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
}

/** { title, house, date, opens, closes, url, text, rows } for a round-up of a London show, else null (outside London, opera, dance). */
function parseLondonRoundup(html, url) {
  if (parseRoundup(html, url)) return null; // a theatre outside London, or a tour
  const p = roundupHeadline(html);
  if (!p || p.tour) return null;
  const house = p.house.replace(/,\s*London$/i, '');
  // parseRoundup also passes over shows outside London it does not want: "Underbelly, Edinburgh", or a title with London in it.
  if (!inLondon(house) && (townIn(norm(house.split(',').pop())) || townIn(norm(house)))) return null;
  // isOutOfScope also refuses London, which is the point here, so only its not-a-show half is asked.
  if (isOutOfScope(p.title, { london: true }) || OPERA_DANCE_HOUSE.test(houseWords(house))) return null;
  const date = ((html.match(DATE) || [])[1] || '').slice(0, 10);
  if (!date) return null;
  const text = articleText(html);
  const run = runDates(text, date);
  const rows = extractBestOfTheatreRows(html).filter((r) => /^https?:/.test(r.url || ''));
  return { title: realCase(p.title, text), house, date, opens: run.opens, closes: run.closes, url, text, rows };
}

const time = (d) => Date.parse(`${String(d).slice(0, 10)}T12:00:00Z`);

const link = (u) => String(u || '').replace(/^https?:\/\/(?:www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();
/** Map of review link -> show id, from reviews.json. */
const filedLinks = (reviews) => new Map((reviews || []).filter((r) => r && r.url && r.showId).map((r) => [link(r.url), r.showId]));

/**
 * The page a round-up already has: { show, sure }. Sure: the same building and either the same title while it ran or two
 * of these very reviews; or the same title's UK tour,
 * when the round-up says it tours or the theatre takes tours. Unsure, for a look by a worker: that title's tour otherwise; two of these reviews are on a page
 * that differs in theatre, or a page of this title has no dates. A second Cinderella across town is neither.
 * @param {{title: string, house: string, date: string, rows?: object[]}} r
 */
function cataloguedAs(r, shows, filed = new Map()) {
  const key = bare(clean(r.title));
  const on = new Map();
  for (const x of r.rows || []) { const id = filed.get(link(x.url)); if (id) on.set(id, (on.get(id) || 0) + 1); }
  let unsure = null;
  for (const s of shows) {
    if (!['west-end', 'off-west-end', 'regional'].includes(s.category)) continue;
    const house = !!s.venue && maybeSameHouse(r.house, s.venue);
    if ((on.get(s.id) || 0) >= 2) { if (house) return { show: s, sure: true }; unsure = unsure || { show: s, why: 'whose page has some of these reviews' }; }
    const k = bare(clean(s.title));
    const short = Math.min(k.length, key.length);
    if (!sameKey(k, key) && !(short >= 6 && (` ${noAnd(key)} `.includes(` ${noAnd(k)} `) || ` ${noAnd(k)} `.includes(` ${noAnd(key)} `)))) continue;
    const opened = Date.parse(s.previewsStartDate || s.openingDate || '');
    const closed = Date.parse(s.closingDate || '') || Infinity;
    if (Number.isFinite(opened) && (opened > time(r.date) + 30 * DAY || closed < time(r.date) - 45 * DAY)) continue;
    if (s.category === 'regional') { if ((s.tags || []).includes('uk-tour') && sameKey(k, key) && closed >= time(r.date) - 14 * DAY) {
      // White Bear's A Christmas Carol is not the one on tour, nor is Croydon's own Cinderella.
      if (TOUR_STOP.test(r.text || '') || (isLondonReceivingHouse(r.house) && !PANTO.test(r.text || ''))) return { show: s, sure: true };
      unsure = unsure || { show: s, why: 'a tour of the same title' };
    } continue; }
    // "Hamlet" inside an undated "Hamlet Live" at the same house proves nothing.
    if (house && (sameKey(k, key) || Number.isFinite(opened))) return { show: s, sure: true };
    if (!Number.isFinite(opened)) unsure = unsure || { show: s, why: 'which has no dates' };
  }
  return unsure ? { ...unsure, sure: false } : null;
}

const registered = (rows) => {
  const by = new Map();
  for (const r of rows) { const o = (resolveOutletFromUrl(r.url) || {}).outletId; if (o && !by.has(o)) by.set(o, r.url); }
  return [...by].map(([outletId, url]) => ({ outletId, url }));
};

/**
 * @param {Array<object>} roundups parseLondonRoundup() results
 * @param {{shows: object[], reviews?: object[], tombstones?: Set<string>, staged?: object[]}} ctx
 * @returns {{rows: object[], left: Array<{roundup: object, reason: string}>}} `left` has no page and was not staged
 */
function stageRoundupCandidates(roundups, { shows = [], reviews = [], tombstones = new Set(), staged = [] } = {}) {
  const houses = londonHouses(shows);
  const filed = filedLinks(reviews);
  const hashes = new Set(staged.map((c) => c && (c.candidateHash || candidateHash(c))));
  const rows = [];
  const left = [];
  for (const r of roundups) {
    const have = cataloguedAs(r, shows, filed);
    if (have && have.sure) continue;
    const links = registered(r.rows);
    if (links.length < MIN_REVIEWS) continue;
    const skip = (reason) => left.push({ roundup: r, reason });
    if (tombstones.has(r.url)) { skip('the daily step dropped it once'); continue; }
    if (have) { skip(`may be ${have.show.id}, ${have.why}`); continue; }
    if (!r.closes && NOT_A_RUN.test(r.text)) continue;
    if (isWestEndVenue(r.house)) { skip(WEST_END); continue; }
    const venue = houses.get(normalizeVenueName(r.house)) || houses.get(normalizeVenueName(r.house.split(',')[0]));
    if (!venue) { skip('theatre not in our list (SMALL_HOUSES in scripts/lib/owe-roundup-staging.js)'); continue; }
    if (isWestEndVenue(venue)) { skip(WEST_END); continue; }
    if (isNonTheatreVenue(venue)) { skip('a concert hall, not a theatre'); continue; }
    // These houses take tours; the one show made for them is the pantomime, and the article has to say so.
    if (isLondonReceivingHouse(venue) && (TOUR_STOP.test(r.text) || !PANTO.test(r.text))) { skip('a touring theatre, and not clearly its own pantomime: add the tour, or check the tour page'); continue; }
    if (!r.closes) { skip('the round-up states no closing date, and a page without one stays open'); continue; }
    const row = {
      title: r.title, venue, category: 'off-west-end', source: SOURCE, discoverySource: SOURCE, sourceUrl: r.url,
      // Press night was on or before the round-up; 'first-review-date' lets settle-opening-dates.js replace it.
      openingDate: [r.opens, r.date, r.closes].filter(Boolean).sort()[0], openingDateSource: 'first-review-date', closingDate: r.closes,
      evidence: links.slice(0, EVIDENCE_LINKS).map((l) => ({ kind: 'review-url', url: l.url, outletId: l.outletId })), provisional: true,
    };
    const h = candidateHash(row);
    if (hashes.has(h)) continue;
    hashes.add(h);
    rows.push(row);
  }
  return { rows, left };
}

/** Every London round-up posted since `since` (YYYY-MM-DD): { roundups, failed: [url] }. A page with no headline or date we can read is a failure. Stops after maxMs. */
async function readLondonRoundups({ fetchPage, since, maxMs = Infinity, wait = () => new Promise((r) => setTimeout(r, 400)) }, budget = null) {
  const out = { roundups: [], failed: [] };
  const started = Date.now();
  for (const e of await entries(fetchPage)) {
    if (e.lastmod && e.lastmod.slice(0, 10) < since) continue;
    if (Date.now() - started > maxMs || (budget && budget.exceeded())) { out.failed.push(e.url); continue; }
    let html = null;
    try { html = ((await fetchPage(e.url)) || {}).content; } catch { /* counted below */ }
    if (!html || !roundupHeadline(html) || !DATE.test(html)) { out.failed.push(e.url); continue; }
    const r = parseLondonRoundup(html, e.url);
    if (r && !r.rows.length) out.failed.push(e.url);
    else if (r && r.date >= since) out.roundups.push(r);
    await wait();
  }
  return out;
}

module.exports = { SOURCE, parseLondonRoundup, stageRoundupCandidates, readLondonRoundups, cataloguedAs, londonHouses, maybeSameHouse, realCase };
