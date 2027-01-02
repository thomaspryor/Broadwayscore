'use strict';
// venue-write-guard-ok: venues here are only grouped and reported; the shows.json write goes through buildAction -> sanitizeVenueForWrite.
/**
 * Single-theatre UK shows outside London the catalogue is missing (BRO-10515).
 *
 * The tour finder (uk-tour-gaps.js) needs one title at three theatres, and the Guardian trigger sees one paper. A new
 * production at one house, or the first stop of a tour, was therefore found by nothing: 30 shows that three or more
 * outlets had reviewed between September 2026 and January 2027 had no page, A Little Night Music at the Royal Exchange
 * (6 outlets) and The Three Musketeers at the RSC among them.
 *
 * Signal: the same title reviewed in the same town by several outlets within WINDOW_DAYS.
 * Pure functions, no network. Input rows: { o: outletId, d: YYYY-MM-DD, h: headline, u: url }.
 */
const { norm, TABLE } = require('./venue-metro');
const { hubHeadline, _clean, _bare: bare, _noAnd: noAnd } = require('./uk-tour-gaps');
const { ukVenueEntry } = require('./uk-regional-guardian');

// "Panto Review: Aladdin" is Aladdin. The tour finder keeps the word: it leaves pantomimes out.
const clean = (h) => _clean(h).replace(/^(?:panto|pantomime|festive|christmas|musical) review /, '');

const DAY = 86400000;
const WINDOW_DAYS = 60;
const MIN_OUTLETS = 3;
const HUB = 'thereviewshub';
const OUTER_LONDON = new Set(['bromley', 'hornchurch', 'kingston upon thames', 'richmond upon thames', 'croydon', 'wimbledon']);

// Towns the outlets name that venue-metros.json has no metro for yet.
const MORE_TOWNS = ['Newcastle under Lyme', 'Keswick', 'Halifax', 'Harrogate', 'Lincoln', 'Perth', 'Swansea', 'Durham', 'Lancaster',
  'Doncaster', 'Huddersfield', 'Wakefield', 'Oldham', 'Prescot', 'Shrewsbury', 'Winchester', 'Worcester', 'Lichfield', 'Crewe', 'Buxton', 'Bangor',
  'Aberystwyth', 'Burnley', 'Rotherham', 'Stockton', 'Middlesbrough', 'Carlisle', 'Preston', 'Warrington', 'Sale', 'Stockport', 'Dartford', 'Swindon',
  'Basingstoke', 'Bedford', 'Dunstable', 'Stevenage', 'Watford', 'Tunbridge Wells', 'Folkestone', 'Margate', 'Barnstaple', 'Weymouth', 'Yeovil', 'Wrexham', 'Newport',
  'Corby', 'Rhyl', 'Southport', 'Birkenhead', 'New Brighton', 'Walsall', 'Solihull', 'Redditch', 'Kilmarnock', 'Ayr', 'Stirling', 'Dunfermline', 'Kirkcaldy', 'Musselburgh', 'Hayes', 'Stoke', 'Poole', 'Mold'];
const TOWNS = new Map(); // normalised name -> town it stands for
for (const [place, metro] of Object.entries(TABLE.places)) if (/-uk$/.test(metro) && !OUTER_LONDON.has(norm(place))) TOWNS.set(norm(place), norm(place));
for (const t of MORE_TOWNS) TOWNS.set(norm(t), norm(t));
for (const [a, b] of [['newcastle upon tyne', 'newcastle'], ['stoke', 'stoke on trent'], ['stratford', 'stratford upon avon'], ['newcastle under lyme', 'newcastle under lyme']]) TOWNS.set(a, b);

// House names that place a review on their own ("Three Musketeers, RSC"). "Theatre Royal" and "Grand" are in every town, so those need the town.
// A venue stored as "House, Town" has a name other towns share (Corn Exchange, Lyric Theatre, King's Theatre), so the bare name proves nothing
// unless it is listed here or is one of the venue's own aliases.
const OWN_NAME = new Set(['curve', 'northern stage', 'live theatre', 'montgomery theatre']);
const HOUSES = new Map();
for (const v of TABLE.venues) {
  const m = TABLE.metros[v.metro];
  if (!m || m.country !== 'UK') continue;
  const said = [v.venue, ...(v.aliases || [])].map(norm).join(' | ');
  const town = [...TOWNS.keys()].filter((t) => ` ${said} `.includes(` ${t} `)).sort((a, b) => b.length - a.length)[0];
  const house = norm(v.venue.split(',')[0]);
  const names = [...(v.venue.includes(',') && !OWN_NAME.has(house) ? [] : [house]), ...(v.aliases || []).map(norm)];
  for (const a of names) if (a.length >= 3 && a !== 'home' && !/^(?:palace|lyceum|opera house|unity|lyceum theatre|palace theatre|everyman)$/.test(a)) HOUSES.set(a, TOWNS.get(town) || norm(m.name));
}
for (const [a, b] of [['rsc', 'stratford upon avon'], ['the other place', 'stratford upon avon'], ['ustinov', 'bath'], ['new vic', 'newcastle under lyme'], ['hull truck', 'hull'],
  ['watermill', 'newbury'], ['barn theatre', 'cirencester'], ['yvonne arnaud', 'guildford'], ['theatr clwyd', 'mold'], ['sherman theatre', 'cardiff'], ['storyhouse', 'chester'],
  ['belgrade theatre', 'coventry'], ['mercury theatre', 'colchester'], ['new wolsey', 'ipswich'], ['royal and derngate', 'northampton'], ['wales millennium centre', 'cardiff'],
  ['traverse theatre', 'edinburgh'], ['theatre by the lake', 'keswick'], ['shakespeare north', 'prescot'], ['minerva theatre', 'chichester'], ['wycombe swan', 'high wycombe'], ['home manchester', 'manchester']]) HOUSES.set(a, b);
const PLACES = [...new Map([...HOUSES, ...TOWNS])].sort((a, b) => b[0].length - a[0].length);

const LONDON = /\b(london|leicester square|duke of york ?s|cambridge theatre|west end|southwark|walthamstow|stratford east|young vic|(?<!bristol )old vic|national theatre(?! wales| of scotland)|globe|barbican|donmar|hampstead|hammersmith|palladium|sadlers|soho theatre|kiln|almeida)\b/;
// One night, one concert, or not theatre. Opera and dance have no regional page here.
const NOT_A_SHOW = /\b(ballets?|royal opera house|opera (?:north|de)|(?:welsh national|scottish|glyndebourne|english touring|northern) (?:opera|ballet)|orchestra|symphony|philharmonic|concert|tribute|in conversation|an evening with|circus|comedy (?:club|store)|stand ?up|film|festival(?! theatre)|fringe|assembly (?:rooms|roxy|george square|hall)|pleasance|underbelly|gilded balloon|summerhall|bbc|university|student|amateur|drama studio|dance|exhibition|podcast|round ?up|swan lake|nutcracker|la boheme|la traviata|tosca|carmen|magic flute|don giovanni|cosi fan tutte|marriage of figaro|rigoletto|turandot|gianni schicchi|peter grimes|madama butterfly)\b/;
const NOT_A_REVIEW = /\b(announc\w*|confirms|casting|unveils|preview|cast (?:photos|revealed|confirmed)|first look|trailer|interview|competition|extends|tickets|begins performances|to star|to play|things to|guide to|best (?:shows|theatre|pantos?))\b/;
// Time Out reviews London, and a ticket page is no review.
const NOT_A_REVIEW_URL = /\/london\/|\/tickets\//;
const isReviewRow = (r) => !!(r.u && r.d && r.h) && !NOT_A_REVIEW.test(clean(r.h)) && (r.o !== 'whatsonstage' || /review/i.test(r.h)) && !NOT_A_REVIEW_URL.test(r.u) && !NOT_A_SHOW.test(clean(r.h));

/** London (unless asked for it), one night, or not theatre. */
const isOutOfScope = (text, { london = false } = {}) => (!london && LONDON.test(norm(text))) || NOT_A_SHOW.test(norm(text));

const inLondon = (text) => LONDON.test(norm(text));

const time = (d) => Date.parse(`${String(d).slice(0, 10)}T12:00:00Z`);
const holds = (text, words) => ` ${text} `.includes(` ${words} `);
const slugText = (u) => { try { return norm(decodeURIComponent(new URL(u).pathname).split('/').filter(Boolean).pop().replace(/[-_]/g, ' ')); } catch { return ''; } };
const townIn = (text) => { const hit = PLACES.find(([p]) => holds(text, p)); return hit ? hit[1] : null; };

/** The London theatres we list ("park theatre", "jermyn street theatre"), so a London run of the same title is not counted for the town. */
function londonHouses(shows) {
  const out = new Set();
  for (const s of shows) {
    if (s.category !== 'west-end' && s.category !== 'off-west-end') continue;
    const name = norm(String(s.venue || '').split(/[,(]/)[0]).replace(/^the /, '');
    // One word ("Lyceum", "Globe") or a name shared with a town's theatre ("Swan Theatre") proves nothing.
    if (name.split(' ').length >= 2 && !HOUSES.has(name) && !SHARED_NAME.test(name) && !townIn(name)) out.add(name);
  }
  return out;
}
const SHARED_NAME = /^(?:royal court|lyceum|palace|lyric|garrick|criterion|grand|kings|empire|playhouse|swan|new|royal|opera house|old|everyman) ?(?:theatre|house)?$|^theatre royal$/;

/** { title, key, town, house } for a headline that names the theatre or town after the title, else null. */
function parseRow(r) {
  if (r.o === HUB) {
    const p = hubHeadline(r.h);
    if (!p || LONDON.test(norm(p.house))) return null;
    const town = townIn(norm(p.house.split(',').pop())) || townIn(norm(p.house));
    return town ? { title: p.title, key: bare(clean(p.title)), town, house: p.house } : null;
  }
  const text = clean(r.h);
  if (LONDON.test(text)) return null;
  const at = PLACES.map(([p, t]) => ({ t, i: ` ${text} `.indexOf(` ${p} `), p })).filter((x) => x.i > 2).sort((a, b) => a.i - b.i || b.p.length - a.p.length);
  if (!at.length) return null;
  // The title ends at "review" or at the theatre, whichever comes first.
  const rev = text.search(/ reviews?\b/);
  const cut = rev > 2 && rev < at[0].i ? rev : at[0].i - 1;
  const title = text.slice(0, cut).replace(/(?: (?:at|in|the|by|from|theatre|musical))+$/, '').trim();
  if (!title || title.split(' ').length > 9) return null;
  return { title: null, key: bare(title), town: townIn(text.slice(cut)) || at[0].t, house: null };
}

const GENERIC = new Set(['theatre', 'the', 'royal', 'and', 'arts', 'centre', 'studio', 'new', 'playhouse', 'house', 'hall', 'rep', 'repertory', 'main']);
/** One town can stage two Cinderellas at once: a round-up's house and a venue must share a telling word. */
function sameHouse(house, venue, town) {
  const words = (s, skip) => norm(s).split(' ').filter((w) => w.length > 2 && !skip.has(w));
  const all = new Set(words(venue, new Set()));
  const telling = words(house, new Set([...GENERIC, ...town.split(' ')]));
  // "Theatre Royal, Bath" has no telling word: every word of it must be in the venue.
  return telling.length ? telling.some((w) => all.has(w)) : words(house, new Set(['the', 'and'])).every((w) => all.has(w));
}

// Only a round-up names its house reliably, so one side must come from one; a headline that names no house joins the first.
const otherHouse = (x, r, p) => (r.town || x.named) && p.house && (x.named || x.house) && !sameHouse(p.house, x.named || x.house, p.town) && !sameHouse(x.named || x.house, p.house, p.town);

/** Productions: one title in one town, reviews within WINDOW_DAYS of the first. Rows that name no town join a title seen in only one. */
function findProductions(rows, { london = new Set() } = {}) {
  const inLondon = (r) => { const t = `${clean(r.h)} | ${slugText(r.u)}`; return [...london].some((v) => holds(t, v)); };
  const groups = [];
  const loose = [];
  for (const r of rows.filter((r) => isReviewRow(r) && (r.town || !inLondon(r))).sort((a, b) => time(a.d) - time(b.d))) {
    // A round-up row (uk-roundup-reviews.js) comes with its title and town already read.
    const p = r.town ? { title: r.title, key: bare(clean(r.title)), town: r.town, house: r.house } : r.o === 'british-theatre' ? null : parseRow(r);
    if (!p || p.key.length < 3) { loose.push(r); continue; }
    const g = groups.find((x) => x.town === p.town && time(r.d) - time(x.first) <= WINDOW_DAYS * DAY && sameKey(x.key, p.key)
      && !otherHouse(x, r, p));
    if (g) {
      g.reviews.push({ ...r, house: p.house });
      if (p.key.length < g.key.length) g.key = p.key;
      if (!g.title && p.title) g.title = p.title;
      if (!g.house && p.house) g.house = p.house;
      if (r.town) g.named = r.house; // the round-up's own word for the theatre
    } else groups.push({ key: p.key, title: p.title, town: p.town, house: p.house, first: r.d, ...(r.town ? { named: r.house } : {}), reviews: [{ ...r, house: p.house }] });
  }
  for (const r of loose) {
    const text = `${clean(r.h)} | ${slugText(r.u)}`;
    if (LONDON.test(text)) continue;
    // British Theatre Guide cuts its address at 15 characters of title.
    const named = (g) => (r.o === 'british-theatre' ? g.key.length >= 5 && bare(slugText(r.u)).startsWith(g.key.slice(0, 11)) : startsText(text, g.key));
    const near = groups.filter((g) => Math.abs(time(r.d) - time(g.first)) <= WINDOW_DAYS * DAY && named(g));
    const town = townIn(text);
    // Another town in the line is another theatre's production.
    const hit = near.length > 1 || town ? near.filter((g) => town && g.town === town) : near;
    if (hit.length === 1) hit[0].reviews.push({ ...r, house: null });
  }
  for (const g of groups) {
    g.reviews.sort((a, b) => time(a.d) - time(b.d));
    g.first = g.reviews[0].d;
    g.last = g.reviews[g.reviews.length - 1].d;
    g.outlets = [...new Set(g.reviews.map((r) => r.o))];
  }
  return groups.sort((a, b) => b.outlets.length - a.outlets.length || (a.first < b.first ? -1 : 1));
}

// "dr seuss how the grinch" ~ "dr seusss how the grinch", "mr popper s penguins" ~ "mr poppers penguins".
const fold = (k) => noAnd(k).replace(/^(?:disney|dr seuss|agatha christie|roald dahl|charles dickens|matthew bourne) ?s* /, '').replace(/ s /g, 's ');
/** One show under two spellings ("owain henry", "owain and henry"); for comparing with a tour or a stored decision. */
const sameShow = (x, y) => fold(bare(x)) === fold(bare(y));
function sameKey(x, y) {
  const a = fold(x);
  const b = fold(y);
  return a === b || a.replace(/ /g, '') === b.replace(/ /g, '') || (Math.min(a.length, b.length) >= 6 && (a.startsWith(`${b} `) || b.startsWith(`${a} `)));
}
// A sentence headline ("dazzles in A Little Night Music, Sondheim's waltz") names the show anywhere; a short or one-word title only counts at the start.
const startsText = (text, key) => {
  const k = noAnd(key);
  const parts = text.split(' | ').map(noAnd);
  return key.split(' ').length >= 3 ? parts.some((t) => holds(t, k)) : parts.some((t) => bare(t) === k || bare(t).startsWith(`${k} `));
};

const UK = new Set(['regional', 'west-end', 'off-west-end']);
const US_STATE = /, [A-Z]{2}\s*(?:\(|$)/;

/** The catalogue row that already is this production: same title, same town (or a UK tour of it), running when it was reviewed. */
function listedAs(g, shows) {
  return shows.find((s) => {
    if (!UK.has(s.category) || US_STATE.test(s.venue || '') || !sameKey(bare(clean(s.title)), g.key)) return false;
    const opened = Date.parse(s.previewsStartDate || s.openingDate || '');
    const tour = (s.tags || []).includes('uk-tour') || !!s.tourParent;
    const closed = Date.parse(s.closingDate || '') || (tour ? Infinity : opened + 200 * DAY);
    if (Number.isNaN(opened) || opened > time(g.last) + 30 * DAY || closed < time(g.first) - 14 * DAY) return false;
    if (tour || (townIn(norm(s.venue)) === g.town && !(g.named && !sameHouse(g.named, s.venue, g.town)))) return true;
    // A co-production that moved on: a review here names the theatre whose page we have ("Hope Mill Theatre, Liverpool Playhouse").
    const house = norm(String(s.venue || '').split(',')[0]).replace(/^the /, '');
    return s.category === 'regional' && house.split(' ').length >= 2 && !SHARED_NAME.test(house) && g.reviews.some((r) => holds(clean(r.h), house));
  }) || null;
}

/** Productions with minOutlets or more and no page, each with `entry`, the venue-table house it can be added at without a person (or null). */
function missingShows(rows, shows, { minOutlets = MIN_OUTLETS } = {}) {
  const all = findProductions(rows, { london: londonHouses(shows) });
  return all.filter((g) => g.outlets.length >= minOutlets && !listedAs(g, shows)).map((g) => {
    const towns = [...new Set(all.filter((x) => sameShow(x.key, g.key) && Math.abs(time(x.first) - time(g.first)) <= 120 * DAY).map((x) => x.town))];
    return { ...g, towns, entry: entryFor(g) };
  });
}

/** The producing house in data/uk-regional-venues.json the reviews name, or null for an unknown or receiving house. */
function entryFor(g) {
  for (const r of g.reviews) {
    for (const t of [r.house, r.h]) {
      const e = t && ukVenueEntry(t);
      if (e && townIn(norm(`${e.venue} ${e.city} ${(e.aliases || []).join(' ')}`)) === g.town) return e;
    }
  }
  return null;
}

module.exports = { parseRow, findProductions, missingShows, listedAs, sameShow, sameKey, townIn, sameHouse, isOutOfScope, inLondon, clean, MIN_OUTLETS, WINDOW_DAYS };
