'use strict';
/**
 * UK tours the catalogue is missing (BRO-10023).
 *
 * Nothing used to look for UK tours: the UK census step dropped every headline
 * with "tour" in it, receiving houses are not regional producers, and the tour
 * scripts are North American only. Hamilton toured for two years unlisted.
 *
 * Signal: The Reviews Hub writes every headline as "Title – House, Town". One
 * title at three or more houses outside London, close in time, is a tour (two is
 * often two separate productions of a well-known title). Other outlets then join by title and date. A page needs three
 * outlets (the regional score floor), but the listings we read hold about 16 and most tour reviews are in regional papers
 * and blogs. So a tour with fewer is listed as "short": search the web before leaving it out. Leaving them out silently
 * dropped about 25 tours on 2026-12-27, Kinky Boots, Wicked and Back to the Future among them (BRO-10174).
 *
 * Pure functions, no network. Input rows: { o: outletId, d: YYYY-MM-DD, h: headline, u: url }.
 */
const { norm } = require('./venue-metro');

const DAY = 86400000;
const HUB = 'thereviewshub';
const MIN_OUTLETS = 3;
const MIN_HOUSES = 3;
const GAP_DAYS = 240; // a longer silence means a new tour of the same title
const BEFORE_DAYS = 45;
const AFTER_DAYS = 90;

// Not a play or a musical, or not a live tour. Concerts, dance, opera and stand-up have no page here.
const NOT_THEATRE = /\b(ballets?|brighton fringe|vampires rock|opera north|opera\b(?! house)|orchestra|symphony|philharmonic|concert|tribute|in conversation|an evening with|live on stage|cirque|circus|motionhouse|dance|comedy (?:club|store)|stand ?up|pantomime|panto|jongleurs|candlelight|rambert|matthew bournes?|strictly|riverdance|film|festival of|swan lake|nutcracker|edward scissorhands|la boheme|la traviata|tosca|carmen|magic flute|don giovanni|cosi fan tutte|marriage of figaro|rigoletto|peter grimes|madama butterfly|a christmas carol|trockadero)\b/;
// Several companies stage these at once, so two houses in a season are usually two productions, not one on the road.
const SHAKESPEARE = /^(hamlet|macbeth|othello|king lear|romeo and juliet|a? ?midsummer nights dream|tempest|twelfth night|as you like it|much ado about nothing|merchant of venice|winters tale|julius caesar|antony and cleopatra|coriolanus|cymbeline|pericles|measure for measure|alls well that ends well|comedy of errors|taming of the shrew|merry wives of windsor|loves labours lost|richard (?:ii|iii|2|3)|henry (?:iv|v|vi|viii)\b.*|titus andronicus|troilus and cressida|timon of athens)$/;
const NOT_A_HOUSE = /\b(cinema|film festival|fringe|online|digital|edinburgh festival|assembly|pleasance|underbelly|gilded balloon|summerhall|bfi|channel|bbc|netflix|zoom|streaming)\b/;
const PANTO = /^(aladdin|cinderella|snow white|sleeping beauty|jack and the beanstalk|dick whittington|peter pan|mother goose|beauty and the beast|robin hood|goldilocks|puss in boots|rapunzel)$/;
// A run of the same title that is not this tour: a West End house or the National.
const LONDON_TOWN = /\blondon\b/;
const LONDON_TOURING_HOUSE = /\b(new wimbledon|richmond theatre|churchill theatre|orchard|ashcroft|fairfield|sadlers wells|peacock theatre|troubadour|alexandra palace|rose theatre)\b/;
const NOT_A_REVIEW = /\b(announc\w*|preview|cast (?:photos|revealed|confirmed)|first look|trailer|interview|competition|extends|tickets|begins performances|round ?up|to star|to play)\b/;

const clean = (h) => norm(String(h || '').replace(/&#8217;|’|‘|'/g, '').replace(/&#8211;|–|—/g, ' - ').replace(/&#0?38;|&amp;|&/g, ' and '))
  .replace(/^(?:theatre )?review /, '').trim();
// Every prefix goes, not only the first: "agatha christies the mirror crackd" and "the mirror crackd" are one show.
const bare = (t) => t.replace(/^(?:(?:the|a|an|disneys|roald dahls|agatha christies|national theatres|mischief theatres) )+/, '')
  .replace(/ (?:the musical|a new musical|the play|on stage|uk tour|on tour|tour)$/, '').trim();

/** "Title – House, Town" -> { title, house }, or null. */
function hubHeadline(headline) {
  const h = String(headline || '').replace(/&#8211;|—/g, '–').replace(/&#8217;/g, '’').replace(/&#0?38;|&amp;/g, '&');
  const at = h.lastIndexOf(' – ');
  if (at < 2) return null;
  const title = h.slice(0, at).replace(/[‘’']s? ?(?:review)$/i, '').trim();
  const house = h.slice(at + 3).trim();
  return title && house ? { title, house } : null;
}

const isLondonOnly = (house) => { const n = norm(house); return LONDON_TOWN.test(n) || LONDON_TOURING_HOUSE.test(n); };
const time = (d) => Date.parse(`${String(d).slice(0, 10)}T12:00:00Z`);

// "review-kiss-of-the-spider-woman-uk-tour": two houses are enough when a review itself says it is touring.
const saysTour = (r) => /\b(?:uk|national|ireland)\b.{0,12}\btour\b|\btouring\b|\bon tour\b/.test(norm(r.h));

/** Group rows into tours: one title at 3+ houses outside London (2 when a review says "UK tour"), no silence over GAP_DAYS. */
function findTours(rows, { minOutlets = MIN_OUTLETS } = {}) {
  const byTitle = new Map();
  for (const r of rows) {
    if (r.o !== HUB || !r.d) continue;
    const p = hubHeadline(r.h);
    if (!p) continue;
    const key = bare(clean(p.title));
    if (key.length < 3 || PANTO.test(key) || SHAKESPEARE.test(key) || NOT_THEATRE.test(clean(p.title)) || NOT_A_HOUSE.test(norm(p.house))) continue;
    const same = [...byTitle.keys()].find((k) => noAnd(k) === noAnd(key)) || key;
    if (!byTitle.has(same)) byTitle.set(same, []);
    byTitle.get(same).push({ ...r, title: p.title, house: p.house });
  }
  const others = rows.filter((r) => r.o !== HUB && r.d && r.u && !NOT_A_REVIEW.test(clean(r.h)) && (r.o !== 'whatsonstage' || /review/i.test(r.h)))
    .map((r) => ({ ...r, key: bare(clean(r.h)) }));
  const tours = [];
  for (const [key, list] of byTitle) {
    list.sort((a, b) => time(a.d) - time(b.d));
    const legs = [];
    for (const r of list) {
      const leg = legs[legs.length - 1];
      if (leg && time(r.d) - time(leg[leg.length - 1].d) <= GAP_DAYS * DAY) leg.push(r); else legs.push([r]);
    }
    for (const leg of legs) {
      const houses = [...new Set(leg.map((r) => norm(r.house).replace(/^the /, '')))];
      const onTheRoad = new Set(leg.filter((r) => !isLondonOnly(r.house)).map((r) => norm(r.house).replace(/^the /, '')));
      if (onTheRoad.size < 2) continue;
      const from = time(leg[0].d) - BEFORE_DAYS * DAY;
      const to = time(leg[leg.length - 1].d) + AFTER_DAYS * DAY;
      // Match on whole words: "annie" must not collect "annie wobbler", so the next word must start a venue or the word review.
      const joined = others.filter((r) => time(r.d) >= from && time(r.d) <= to && sameTitle(r, key));
      const reviews = [...leg, ...joined].sort((a, b) => time(a.d) - time(b.d));
      const outlets = [...new Set(reviews.map((r) => r.o))];
      if (outlets.length < minOutlets) continue;
      if (onTheRoad.size < MIN_HOUSES && !reviews.some(saysTour)) continue;
      tours.push({ key, title: leg[0].title, houses: [...new Set(leg.map((r) => r.house))], first: reviews[0].d, last: reviews[reviews.length - 1].d, outlets, reviews });
    }
  }
  return tours.sort((a, b) => b.outlets.length - a.outlets.length || b.houses.length - a.houses.length);
}

const AFTER_TITLE = /^(?:$|(?:the |a |a new )?musical\b|on stage\b|review\b|at\b|on\b|with\b|starring\b|uk\b|tour\b|(?:the |new |old |royal |grand |his |her |kings |queens )*(?:\w+ ){0,3}(?:theatre|theatr|theat|playhouse|play|hippodrome|hippodr|hippo|hipp|opera|empire|empi|palace|lowry|curve|mayflower|alexandra|arts|centre|rep|everyman|festival|alhambra|lyceum|lyceu|coliseum|barbican|hall|house|millenniu|clwyd|marlowe|orchard|birmingham|bath|buildin)\b)/;
// A headline read from a web address has no "&": "Owain & Henry" comes back as "owain henry" (BRO-10515).
const noAnd = (t) => t.replace(/ and (?=\S)/g, ' ');
function sameTitle(row, key) {
  const [a, b] = [noAnd(row.key), noAnd(key)];
  if (a === b) return true;
  if (!a.startsWith(`${b} `)) return false;
  return AFTER_TITLE.test(a.slice(b.length + 1));
}

const UK = new Set(['regional', 'west-end', 'off-west-end']);
const US_STATE = /, [A-Z]{2}\s*$/;

/** True when The Reviews Hub reviewed the tour at this venue ("Leeds Playhouse, Leeds" ~ "Leeds Playhouse"). */
function playedAt(tour, venue) {
  const tidy = (v) => norm(v).replace(/^the /, '');
  const name = tidy(String(venue || '').split(',')[0]);
  return !!name && tour.houses.some((h) => { const x = tidy(h); return ` ${x} `.includes(` ${name} `) || ` ${tidy(venue)} `.includes(` ${x} `); });
}

/** Catalogue rows that already stand for a tour: a uk-tour row of that title in the window, or the regional house that made it
 *  (War Horse at the Lowry, The Lion, the Witch and the Wardrobe at Leeds). A London run in the window is only named. */
function catalogueMatch(tour, shows) {
  const out = { tourRow: null, origin: null, stops: [] };
  for (const s of shows) {
    if (!UK.has(s.category) || US_STATE.test(s.venue || '') || bare(clean(s.title)) !== tour.key) continue;
    const opened = Date.parse(s.openingDate || s.previewsStartDate || '');
    if (Number.isNaN(opened)) continue;
    const isTourRow = (s.tags || []).includes('uk-tour');
    // A listed tour with no closing date is still on the road; any other undated run is taken as about a year.
    const closed = Date.parse(s.closingDate || '') || (isTourRow ? Infinity : opened + 400 * DAY);
    const inWindow = opened <= time(tour.last) + 30 * DAY && closed >= time(tour.first) - 60 * DAY;
    if (!inWindow) continue;
    if (isTourRow) out.tourRow = s.id;
    else if (opened >= time(tour.first) - 120 * DAY) {
      out.stops.push(s.id);
      // The house that made it opens the tour; another theatre's staging months later is a different production.
      if (s.category === 'regional' && !out.origin && opened <= time(tour.first) + 21 * DAY && playedAt(tour, s.venue)) out.origin = s.id;
    }
  }
  return out;
}

const tidyHouse = (v) => norm(v).replace(/^the /, '');
const urlKey = (u) => String(u || '').replace(/^https?:\/\/(?:www\.)?/i, '').replace(/[?#].*$/, '').replace(/\/+$/, '').toLowerCase();

// "Lyceum Theatre, Sheffield" -> sheffield; "Darlington Hippodrome" stands whole.
const roadWords = (tour) => tour.houses.filter((h) => !isLondonOnly(h)).map((h) => tidyHouse(h.split(',').pop()));
const holds = (text, words) => !!words && ` ${text} `.includes(` ${words} `);

/**
 * Whether a review was seen at this listed run of the same title. The words of the review decide first (its theatre or
 * a town on the road), because reviews are filed on the wrong page (18 were on 2026-12-27) and a London review we have
 * not filed yet is in no page's list. Only then does the page that holds it count.
 */
function seenAtRun(r, s, tour, heldBy) {
  const opened = Date.parse(s.previewsStartDate || s.openingDate || '');
  const closed = Date.parse(s.closingDate || '') || (s.status === 'closed' ? opened + 400 * DAY : Infinity);
  if (!(time(r.d) >= opened - 45 * DAY && time(r.d) <= closed + 30 * DAY)) return false;
  const [name = '', town = 'london'] = String(s.venue || '').replace(/\(.*?\)/g, '').split(',').map(norm);
  if (r.house) {
    const at = tidyHouse(r.house);
    return at === tidyHouse(name) || (holds(at, tidyHouse(name)) && holds(at, town)) || (town === 'london' && LONDON_TOWN.test(at));
  }
  const text = norm(`${String(r.h || '').replace(/[-–—]/g, ' ')} ${String(r.u || '').replace(/^https?:\/\/[^/]+/, '').replace(/[-_/]/g, ' ')}`);
  if (roadWords(tour).some((t) => t !== town && holds(text, t))) return false;
  const short = tidyHouse(name).replace(/ theatre$/, '');
  return (short.length >= 5 && holds(text, short)) || heldBy.get(urlKey(r.u)) === s.id;
}

/**
 * The tour's reviews minus those of a run of the same title we already list. Six of Heathers' eight outlets (2026-W53)
 * had reviewed the London run, as had most of High Society's and Choir of Man's, so the count and the links on the card
 * were the wrong production's.
 */
function reviewsOfItsOwn(tour, shows, heldBy) {
  const runs = shows.filter((s) => UK.has(s.category) && !(s.tags || []).includes('uk-tour') && !US_STATE.test(s.venue || '') && bare(clean(s.title)) === tour.key);
  return tour.reviews.filter((r) => !runs.some((s) => seenAtRun(r, s, tour, heldBy)));
}

/** Tours with no uk-tour row, biggest first, at any outlet count (see `short`). `reviews` (our counted reviews) keeps a listed run's reviews out of the count. */
function missingTours(rows, shows, { reviews = [] } = {}) {
  const heldBy = new Map(reviews.filter((r) => r.url).map((r) => [urlKey(r.url), r.showId]));
  const out = [];
  for (const t of findTours(rows, { minOutlets: 1 })) {
    const match = catalogueMatch(t, shows);
    if (match.tourRow || match.origin) continue;
    const own = reviewsOfItsOwn(t, shows, heldBy);
    if (!own.length) continue;
    const outlets = [...new Set(own.map((r) => r.o))];
    out.push({ ...t, ...match, reviews: own, houses: [...new Set(own.filter((r) => r.house).map((r) => r.house))], outlets, short: outlets.length < MIN_OUTLETS, first: own[0].d, last: own[own.length - 1].d });
  }
  return out.sort((a, b) => b.outlets.length - a.outlets.length || b.houses.length - a.houses.length);
}

/**
 * Counted reviews of a tour stop that sit on the London page of the same title (18 did on 2026-12-27: Sheffield and
 * Salford reviews of The Car Man counted for Sadler's Wells). Ingest refuses a URL another page holds, so the tour page
 * stays short of reviews and nobody is told. A review is a tour stop's when the tour row covers its date and either the
 * London run does not, or The Reviews Hub's headline names a theatre outside London. These are leads, not proof (a late
 * London review can fall here), and another outlet's review during an open London run is not seen.
 */
function tourReviewsOnLondonPages(reviews, shows, rows = []) {
  const day = (d) => { const t = Date.parse(d || ''); return Number.isNaN(t) ? null : t; };
  const houseOf = new Map();
  for (const r of rows) if (r.o === HUB && r.u) { const p = hubHeadline(r.h); if (p) houseOf.set(urlKey(r.u), p.house); }
  const toursByTitle = new Map();
  for (const s of shows) {
    if (!(s.tags || []).includes('uk-tour')) continue;
    const k = bare(clean(s.title));
    toursByTitle.set(k, [...(toursByTitle.get(k) || []), s]);
  }
  const london = new Map();
  for (const s of shows) if (s.category === 'west-end' || s.category === 'off-west-end') { const t = toursByTitle.get(bare(clean(s.title))); if (t) london.set(s.id, { show: s, tours: t }); }
  const out = [];
  for (const r of reviews) {
    const hit = london.get(r.showId);
    const at = day(r.publishDate);
    if (!hit || at === null || !r.url) continue;
    const tours = hit.tours.filter((t) => { const from = day(t.previewsStartDate || t.openingDate); return from !== null && at >= from - 3 * DAY && at <= (day(t.closingDate) ?? Infinity) + 14 * DAY; });
    if (!tours.length) continue;
    const from = day(hit.show.previewsStartDate || hit.show.openingDate);
    const to = day(hit.show.closingDate);
    const outsideRun = (from !== null && at < from - 2 * DAY) || (to !== null && at > to + 30 * DAY);
    const house = houseOf.get(urlKey(r.url));
    // Whole name only: "Palace Theatre, Manchester" is not the Palace Theatre in London.
    const onTheRoad = !!house && !isLondonOnly(house) && tidyHouse(house) !== tidyHouse(hit.show.venue);
    if (outsideRun || onTheRoad) out.push({ url: r.url, date: String(r.publishDate).slice(0, 10), from: hit.show.id, to: tours.map((t) => t.id).join(' or ') });
  }
  return out;
}

module.exports = { tourReviewsOnLondonPages, hubHeadline, findTours, catalogueMatch, missingTours, MIN_OUTLETS, _clean: clean, _bare: bare, _noAnd: noAnd };
