'use strict';

/**
 * Per-city config for scripts/lib/city-review-finder.js (BRO-6854). Pure data.
 * The city's registry entry (data/city-hubs.json) carries `finder: { key, since, files }`;
 * outlets and producing theatres live here because they are code-adjacent (adapter kinds).
 *
 * Outlet fields: id, name, kind (wp | wpcom | sitemap | bww | index) + adapter fields.
 * Theatre fields: name (as BroadwayWorld / the outlets print it), aliases, pro (professional company).
 */

const monthsBetween = (from, to) => {
  const out = [];
  let [y, m] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  while (y < ty || (y === ty && m <= tm)) { out.push([y, String(m).padStart(2, '0')]); m += 1; if (m > 12) { m = 1; y += 1; } }
  return out;
};
const { foldDiacritics } = require('./title-match');
const slug = (t) => foldDiacritics(String(t)).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

const FINDERS = {
  'san-diego': {
    key: 'san-diego',
    bwwRegion: 'san-diego',
    state: 'CA',
    defaultCity: 'San Diego',
    outlets: [
      { id: 'sandiegouniontribune', name: 'San Diego Union-Tribune', kind: 'sitemap', base: 'https://www.sandiegouniontribune.com', slugPrefix: 'review-' },
      { id: 'broadwayworld-sd', name: 'BroadwayWorld San Diego', kind: 'bww', region: 'san-diego' },
      { id: 'stage-west', name: 'Stage West', kind: 'index', base: 'https://www.davidcoddon.com',
        pages: (w) => monthsBetween(w.from.slice(0, 7), w.to.slice(0, 7)).map(([y, m]) => `https://www.davidcoddon.com/theatre-reviews/archives/${m}-${y}`) },
      { id: 'sandiegostory', name: 'San Diego Story', kind: 'wp', base: 'https://sandiegostory.com' },
      { id: 'sdjewishworld', name: 'San Diego Jewish World', kind: 'wp', base: 'https://www.sdjewishworld.com' },
      { id: 'stageandcinema', name: 'Stage and Cinema', kind: 'wp', base: 'https://stageandcinema.com' },
      { id: 'fromanotherzero', name: 'From Another Zero', kind: 'wp', base: 'https://fromanother0.com' },
      { id: 'makaylahoppe', name: 'Makayla Hoppe', kind: 'wp', base: 'https://makaylahoppe.com' },
      { id: 'kurahashi', name: 'Theatre Reviews Kurahashi', kind: 'wpcom', host: 'theatrereviewskurahashi.wordpress.com' },
      { id: 'timesofsandiego', name: 'Times of San Diego', kind: 'wp', base: 'https://timesofsandiego.com' },
      { id: 'culturevulture', name: 'Culture Vulture', kind: 'wp', base: 'https://culturevulture.net' },
    ],
    // Productions the census (BRO-6834, through 2026-09-20) predates and BroadwayWorld's rolling listing no longer shows.
    extraProductions: [
      { title: 'Topdog/Underdog', theatre: 'The Old Globe', start: '2026-10-01' },
      { title: 'JOB', theatre: 'Cygnet Theatre', start: '2026-10-07' },
      { title: 'Ripcord', theatre: 'The Roustabouts Theatre Co', start: '2026-10-08' },
      { title: 'Carrie: The Musical', theatre: 'Oceanside Theatre Company', start: '2026-10-16' },
      { title: 'As You Like It', theatre: 'New Village Arts', start: '2026-10-16' },
    ],
    theatres: [
      { name: 'The Old Globe', city: 'San Diego', aliases: ['globe theatres', 'old globe theatre'], pro: true },
      { name: 'La Jolla Playhouse', city: 'La Jolla', pro: true },
      { name: 'Cygnet Theatre', city: 'San Diego', pro: true },
      { name: 'North Coast Repertory Theatre', city: 'Solana Beach', aliases: ['north coast rep'], pro: true },
      { name: 'Moxie Theatre', city: 'San Diego', pro: true },
      { name: "Lamb's Players Theatre", city: 'Coronado', aliases: ['lambs players'], pro: true },
      { name: 'Diversionary Theatre', city: 'San Diego', pro: true },
      { name: 'New Village Arts', city: 'Carlsbad', pro: true },
      { name: 'Backyard Renaissance', city: 'San Diego', pro: true },
      { name: 'Moonlight Stage Productions', city: 'Vista', aliases: ['moonlight amphitheatre', 'moonlight stage'], pro: true },
      { name: 'San Diego Musical Theatre', city: 'San Diego', pro: true },
      { name: 'San Diego Repertory Theatre', city: 'San Diego', aliases: ['san diego rep'], pro: true },
      { name: 'Ion Theatre', city: 'San Diego', pro: true },
      { name: 'Intrepid Shakespeare Company', city: 'Encinitas', pro: true },
      { name: 'The Roustabouts Theatre Co', city: 'San Diego', aliases: ['roustabouts'], pro: true },
      { name: 'Welk Resort Theatre', city: 'Escondido', pro: true },
      { name: 'Oceanside Theatre Company', city: 'Oceanside', aliases: ['sunshine brooks theatre', 'brooks theatre'], pro: false },
      { name: 'Scripps Ranch Theatre', city: 'San Diego', pro: false },
      { name: 'OnStage Playhouse', city: 'Chula Vista', pro: false },
      // BRO-8711: its Beauty's Daughter was nominated for a San Diego professional theatre award:
      // https://static1.squarespace.com/static/66e325dd88abd45701b2882e/t/69569a0b99c9830913c7ad4a/1767283211922/Craig%2BNoel%2BAwards%2B2025%2BNominations%2BPress%2Brelease.pdf
      { name: 'OnWord Theatre', city: 'San Diego', pro: true },
      { name: 'Coronado Playhouse', city: 'Coronado', pro: false },
    ],
  },
  boston: {
    key: 'boston',
    bwwRegion: 'boston',
    state: 'MA',
    defaultCity: 'Boston',
    outlets: [
      { id: 'sleeplesscritic', name: 'Sleepless Critic', kind: 'wp', base: 'https://sleeplesscritic.com' },
      { id: 'netheatregeek', name: 'New England Theatre Geek', kind: 'wp', base: 'https://www.netheatregeek.com' },
      { id: 'artsfuse', name: 'Arts Fuse', kind: 'wp', base: 'https://artsfuse.org' },
      { id: 'stageandcinema', name: 'Stage and Cinema', kind: 'wp', base: 'https://stageandcinema.com' },
      { id: 'bostonglobe', name: 'Boston Globe', kind: 'sitemap', base: 'https://www.bostonglobe.com', dayIndex: 'https://www.bostonglobe.com/arc/outboundfeeds/sitemap-index-by-day/?outputType=xml', pathIncludes: '/arts/' },
      { id: 'broadwayworld-boston', name: 'BroadwayWorld Boston', kind: 'bww', region: 'boston' },
      { id: 'cambridgeday', name: 'Cambridge Day', kind: 'wp', base: 'https://www.cambridgeday.com' },
      { id: 'theatermirror', name: 'Theatre Mirror', kind: 'wp', base: 'https://www.theatermirror.net' },
      { id: 'wbur', name: 'WBUR', kind: 'index', base: 'https://www.wbur.org',
        pages: () => ['https://www.wbur.org/news/section/arts-culture', 'https://www.wbur.org/news/section/arts-culture?page=2', 'https://www.wbur.org/news/section/arts-culture?page=3'] },
      { id: 'metromag', name: 'Metro Mag', kind: 'index', base: 'https://www.metrmag.com',
        // 12 reviews a page, newest first, 19 pages deep (2026-11): a recent window needs the first few only.
        pages: (w) => {
          const days = Math.max(1, (Date.now() - Date.parse(w.from)) / 86400000);
          const n = days > 60 ? 19 : 4;
          return ['https://www.metrmag.com/latest-reviews', ...Array.from({ length: n - 1 }, (_, i) => `https://www.metrmag.com/latest-reviews//-page/${i + 2}`)];
        } },
    ],
    theatres: [
      { name: 'Huntington Theatre Company', city: 'Boston', aliases: ['huntington theatre', 'huntington'], pro: true },
      { name: 'American Repertory Theater', city: 'Cambridge', aliases: ['a.r.t.', 'art loeb stage'], pro: true },
      { name: 'Lyric Stage Company of Boston', city: 'Boston', aliases: ['lyric stage'], pro: true },
      { name: 'SpeakEasy Stage Company', city: 'Boston', aliases: ['speakeasy stage'], pro: true },
      { name: 'Central Square Theater', city: 'Cambridge', pro: true },
      { name: 'ArtsEmerson', city: 'Boston', aliases: ['emerson paramount', 'front porch arts collective'], pro: true },
      { name: 'Emerson Colonial Theatre', city: 'Boston', aliases: ['colonial theatre'], pro: true },
      { name: 'Greater Boston Stage Company', city: 'Stoneham', pro: true },
      { name: 'North Shore Music Theatre', city: 'Beverly', pro: true },
      { name: 'Merrimack Repertory Theatre', city: 'Lowell', pro: true },
      { name: "Actors' Shakespeare Project", city: 'Boston', pro: true },
      { name: 'Commonwealth Shakespeare Company', city: 'Boston', pro: true },
      { name: 'Company One Theatre', city: 'Boston', pro: true },
      { name: 'The Company Theatre', city: 'Norwell', pro: true },
      { name: 'Apollinaire Theatre Company', city: 'Chelsea', aliases: ['chelsea theatre works'], pro: true },
      { name: 'Arlekin Players Theatre', city: 'Boston', aliases: ['calderwood pavilion'], pro: true },
      { name: 'Boston Playwrights\' Theatre', city: 'Boston', pro: true },
      { name: 'Hub Theatre Company of Boston', city: 'Boston', pro: true },
      // BRO-8455: both produced 2026 seasons the allowlist silently dropped (Gloucester Stage: Bad Books, Betrayal,
      // Dalloway: First Love, Moon Man Walk; Wheelock: Finding Nemo).
      { name: 'Gloucester Stage Company', city: 'Gloucester', aliases: ['gloucester stage'], pro: true },
      { name: 'Wheelock Family Theatre', city: 'Boston', aliases: ['wheelock family'], pro: true },
      // BRO-8467: sullivanrep.com titles itself "Professional Repertory Theater Company" (nonprofit professional
      // theater, contracted artists), so it is emitted like the other houses; it was wrongly pro:false.
      { name: 'Sullivan Rep', city: 'Dedham', pro: true },
      { name: 'Treehouse Collective', city: 'Chelsea', pro: false },
    ],
  },
  // BRO-9052: San Francisco Bay Area. No roundup site; reviews come from the Bay Area WordPress outlets the census
  // (data/audit/us-city-census-2026.json, sf-bay-area) found, plus BroadwayWorld's regional listing.
  'sf-bay-area': {
    key: 'sf-bay-area',
    bwwRegion: 'san-francisco',
    state: 'CA',
    defaultCity: 'San Francisco',
    outlets: [
      { id: 'theatrius', name: 'Theatrius', kind: 'wp', base: 'https://theatrius.com' },
      // Theatre Eddys (theatreeddys.com) has no usable search: its wp-json answers with another site's posts and its
      // month archives time out through every fetch tier (2026-12-09), so only census seed URLs reach it.
      { id: 'stageandcinema', name: 'Stage and Cinema', kind: 'wp', base: 'https://stageandcinema.com' },
      { id: 'piedmontexedra', name: 'Bay City News (via Piedmont Exedra)', kind: 'wp', base: 'https://piedmontexedra.com' },
      { id: 'paloaltoonline', name: 'Palo Alto Online', kind: 'wp', base: 'https://www.paloaltoonline.com' },
      { id: 'mercurynews', name: 'San Jose Mercury News', kind: 'wp', base: 'https://www.mercurynews.com' },
      { id: 'broadwayworld-sf', name: 'BroadwayWorld San Francisco', kind: 'bww', region: 'san-francisco' },
    ],
    theatres: [
      { name: 'American Conservatory Theater', city: 'San Francisco', aliases: ['a.c.t.', 'toni rembe theater', 'american conservatory theater (strand)'], pro: true },
      { name: 'Berkeley Repertory Theatre', city: 'Berkeley', aliases: ['berkeley rep', 'roda theatre', 'peets theatre'], pro: true },
      { name: 'San Francisco Playhouse', city: 'San Francisco', aliases: ['sf playhouse'], pro: true },
      { name: 'Magic Theatre', city: 'San Francisco', pro: true },
      { name: 'Marin Theatre Company', city: 'Mill Valley', aliases: ['marin theatre'], pro: true },
      { name: 'TheatreWorks Silicon Valley', city: 'Palo Alto', aliases: ['theatreworks'], pro: true },
      { name: 'Shotgun Players', city: 'Berkeley', pro: true },
      { name: 'Aurora Theatre Company', city: 'Berkeley', aliases: ['aurora theatre'], pro: true },
      { name: 'California Shakespeare Theater', city: 'Orinda', aliases: ['cal shakes'], pro: true },
      { name: 'The Marsh', city: 'San Francisco', aliases: ['the marsh berkeley', 'marsh san francisco'], pro: true },
      { name: 'Oakland Theater Project', city: 'Oakland', aliases: ['oakland theater project / z space'], pro: true },
      { name: 'Center REP', city: 'Walnut Creek', aliases: ['center repertory company', 'center rep (walnut creek)'], pro: true },
      { name: 'San Jose Stage Company', city: 'San Jose', aliases: ['san jose stage'], pro: true },
      { name: 'New Conservatory Theatre Center', city: 'San Francisco', aliases: ['nctc'], pro: true },
      { name: 'Theatre Rhinoceros', city: 'San Francisco', pro: true },
      { name: 'City Lights Theater Company', city: 'San Jose', pro: true },
      { name: 'Marin Shakespeare Company', city: 'San Rafael', pro: true },
      { name: 'Central Works', city: 'Berkeley', pro: true },
      { name: 'Z Space', city: 'San Francisco', aliases: ['word for word at z space'], pro: true },
      { name: 'Crowded Fire Theater', city: 'San Francisco', pro: true },
      { name: 'Lorraine Hansberry Theatre', city: 'San Francisco', pro: true },
      { name: 'Golden Thread Productions', city: 'San Francisco', aliases: ['golden thread', 'sf bay area theatre company'], pro: true },
      { name: 'African-American Shakespeare Company', city: 'San Francisco', pro: true },
      { name: 'San Francisco Mime Troupe', city: 'San Francisco', pro: true },
      { name: 'inkBoat', city: 'Oakland', pro: true },
      { name: 'The Freight', city: 'Berkeley', aliases: ['the freight and salvage'], pro: true },
      { name: 'Palo Alto Players', city: 'Palo Alto', pro: false },
      { name: 'The Pear Theatre', city: 'Mountain View', aliases: ['pear theatre'], pro: false },
      { name: 'Los Altos Stage Company', city: 'Los Altos', pro: false },
      { name: 'Hillbarn Theatre', city: 'Foster City', pro: false },
      { name: 'Ray of Light Theatre', city: 'San Francisco', pro: false },
      { name: 'Masquers Playhouse', city: 'Point Richmond', pro: false },
      { name: 'Berkeley Playhouse', city: 'Berkeley', pro: false },
      { name: 'Woodminster Summer Musicals', city: 'Oakland', pro: false },
    ],
  },
};

/** Finder outlet id -> id in data/outlet-registry.json (what ingest-urls takes); ids not listed are the same in both. */
const REGISTRY_ID = {
  sandiegouniontribune: 'san-diego-union-tribune', 'broadwayworld-sd': 'broadwayworld', 'broadwayworld-boston': 'broadwayworld',
  sandiegostory: 'san-diego-story', sdjewishworld: 'san-diego-jewish-world', fromanotherzero: 'from-another-zero',
  kurahashi: 'theatrereviewskurahashi', culturevulture: 'culture-vulture', cambridgeday: 'cambridge-day',
  theatermirror: 'theater-mirror', bostonglobe: 'boston-globe', metromag: 'metrmag',
  'broadwayworld-sf': 'broadwayworld', paloaltoonline: 'palo-alto-online', mercurynews: 'san-jose-mercury-news',
};
const registryId = (finderId) => REGISTRY_ID[finderId] || finderId;

/**
 * BRO-7250: where each producing theatre lists its own season (read by scripts/city-season-sync.js), and the
 * other names a listing may print for its stages. Keyed by the theatre name above. A theatre with no `pages`
 * is read from BroadwayWorld's regional listing only (the Old Globe and San Diego Rep block fetchers).
 */
const SEASON_SOURCES = {
  'The Old Globe': { pages: ['https://www.theoldglobe.org/shows--tickets/current-and-upcoming/'], venues: ['old globe theatre', 'donald and darlene shiley stage', 'sheryl and harvey white theatre', 'lowell davies festival theatre'] },
  'La Jolla Playhouse': { pages: ['https://lajollaplayhouse.org/shows-events/'], venues: ['mandell weiss theatre', 'potiker theatre', 'la jolla playhouse mandell weiss'] },
  // BRO-7976: the season page links each production on the .org host.
  'Cygnet Theatre': { pages: ['https://www.cygnettheatre.com/shows/'], siteHosts: ['cygnettheatre.org'] },
  'North Coast Repertory Theatre': { pages: ['https://northcoastrep.org/'], venues: ['north coast repertory'] },
  'Moxie Theatre': { pages: ['https://moxietheatre.com/'] },
  // BRO-8455: /shows is a 404 and the home page lists no season; the season lives on <year>-season pages.
  "Lamb's Players Theatre": { pages: ['https://www.lambsplayers.org/', 'https://www.lambsplayers.org/2027-season'], venues: ['lamb s players', 'lambs players theatre'] },
  'Diversionary Theatre': { pages: ['https://diversionary.org/'] },
  'New Village Arts': { pages: ['https://www.newvillagearts.org/shows'] },
  'Backyard Renaissance': { pages: ['https://backyardrenaissance.com/'] },
  'Moonlight Stage Productions': { pages: ['https://moonlightstage.com/'] },
  'San Diego Musical Theatre': { pages: ['https://sdmt.org/'], venues: ['sdmt stage'] },
  'San Diego Repertory Theatre': { venues: [] },
  'Huntington Theatre Company': { pages: ['https://www.huntingtontheatre.org/season/'], venues: ['huntington theatre maso studio', 'huntington theatre', 'calderwood pavilion huntington'] },
  'American Repertory Theater': { pages: ['https://americanrepertorytheater.org/shows-events/'], venues: ['loeb drama center', 'art oberon'] },
  'Lyric Stage Company of Boston': { pages: ['https://www.lyricstage.com/'] },
  'SpeakEasy Stage Company': { pages: ['https://www.speakeasystage.com/shows'], venues: [] },
  'Central Square Theater': { pages: ['https://www.centralsquaretheater.org/'] },
  'ArtsEmerson': { pages: ['https://artsemerson.org/whats-on/'], venues: [] },
  // BRO-8455: /shows is a nav page (4 rows read, 0 kept); the main-stage list is the production index.
  'Greater Boston Stage Company': { pages: ['https://www.greaterbostonstage.org/shows-tickets/mainstage/'] },
  'North Shore Music Theatre': { pages: ['https://nsmt.org/'] },
  'Merrimack Repertory Theatre': { pages: ['https://mrt.org/'] },
  // BRO-8455: the home page carries no season rows; upcoming-events is the season list.
  'Gloucester Stage Company': { pages: ['https://gloucesterstage.com/upcoming-events/'] },
  'Commonwealth Shakespeare Company': { pages: ['https://commshakes.org/'] },
  'Company One Theatre': { pages: ['https://companyone.org/'] },
  // BRO-10282: the listing alone was wrong on 2 of 35 (The Interestings closing five weeks early, Topdog/Underdog
  // two months early); these season pages were each read and dated on 2026-12-29.
  'American Conservatory Theater': { pages: ['https://www.act-sf.org/whats-on/'] },
  'Berkeley Repertory Theatre': { pages: ['https://www.berkeleyrep.org/shows/'] },
  'San Francisco Playhouse': { pages: ['https://sfplayhouse.org/2026-2027-season/'] },
  'Marin Theatre Company': { pages: ['https://www.marintheatre.org/'] },
  'New Conservatory Theatre Center': { pages: ['https://nctcsf.org/'] },
  'City Lights Theater Company': { pages: ['https://cltc.org/current-events/'] },
  'San Jose Stage Company': { pages: ['https://www.thestage.org/season-44'] },
  'Magic Theatre': { pages: ['https://magictheatre.org/calendar'] },
  // The season is a client-rendered app; the HTML shell has no production dates.
  "Actors' Shakespeare Project": { pages: ['https://actorsshakespeareproject.org/'], fetchOptions: { preferPlaywright: true, renderJs: true } },
  "Boston Playwrights' Theatre": { venues: ['boston playwrights theatre'] },
  // BRO-8476: both were pro-allowlisted with no season source, so Finding Nemo (Wheelock) and Jagged Little Pill
  // (The Company Theatre) could only ever come from BroadwayWorld's listing.
  'Wheelock Family Theatre': { pages: ['https://www.wheelockfamilytheatre.org/'] },
  'The Company Theatre': { pages: ['https://www.companytheatre.com/shows'] },
};

/**
 * BRO-8476: pro theatres that deliberately have no season page (listing-only, or no usable site found). A pro theatre
 * is in SEASON_SOURCES or here; season-sources.test.mjs fails otherwise, so an allowlist addition cannot silently skip the
 * theatre's own page again.
 */
const SEASON_SOURCE_OPT_OUT = new Set([
  // BRO-9052: SF Bay Area pro houses read from BroadwayWorld's regional listing until each season page is verified.
  // The Marsh (no dates on its list) and Apollinaire (titles in capitals only) were read on 2026-12-29 and give nothing usable.
  'TheatreWorks Silicon Valley', 'Shotgun Players', 'Aurora Theatre Company', 'California Shakespeare Theater', 'The Marsh', 'Oakland Theater Project', 'Center REP', 'Theatre Rhinoceros', 'Marin Shakespeare Company', 'Central Works', 'Z Space', 'Crowded Fire Theater', 'Lorraine Hansberry Theatre', 'Golden Thread Productions', 'African-American Shakespeare Company', 'San Francisco Mime Troupe', 'inkBoat', 'The Freight',
  'Ion Theatre', 'Intrepid Shakespeare Company', 'The Roustabouts Theatre Co', 'Welk Resort Theatre',
  // BRO-8711: the home page has no dated upcoming season; use the regional listing until one is published.
  'OnWord Theatre',
  'Emerson Colonial Theatre', 'Apollinaire Theatre Company', 'Arlekin Players Theatre', 'Hub Theatre Company of Boston', 'Sullivan Rep',
]);

/**
 * BRO-8402: companies that play in more than one house of their own. The add-show venue for such a company is the
 * house its production page prints ("Emerson Paramount Center, Boston, MA"), never the company name ("ArtsEmerson,
 * Boston, MA", which is not a building). Every other company keeps its own name as the venue. Canonical house names,
 * spelled as data/shows.json already spells them.
 */
const MULTI_HOUSE_COMPANIES = {
  'ArtsEmerson': ['Emerson Paramount Center', 'Emerson Cutler Majestic Theatre'],
};

/** The names a show venue may use for a company: its own name plus, for a multi-house company, each house. */
const companyVenueNames = (name) => [name, ...(MULTI_HOUSE_COMPANIES[name] || [])];

function getFinder(key) {
  const f = FINDERS[key];
  if (!f) throw new Error(`unknown finder city "${key}" (known: ${Object.keys(FINDERS).join(', ')})`);
  return f;
}

const normCompany = (v) => String(v || '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

/**
 * BRO-8467: the allowlisted company a venue string names ("OnStage Playhouse, Chula Vista, CA" -> the OnStage entry),
 * matched on the name or an alias of the venue's first comma segment. Null when no allowlisted company matches.
 * Lets rows minted outside the finder (bww-local-reviews, retire-show) honour the same pro flag as emit.
 */
function companyForVenue(venue) {
  const head = normCompany(String(venue || '').split(',')[0]).replace(/^the /, '');
  if (!head) return null;
  for (const f of Object.values(FINDERS)) {
    for (const t of f.theatres || []) {
      const names = [...companyVenueNames(t.name), ...(t.aliases || [])].map(normCompany).map((n) => n.replace(/^the /, ''));
      if (names.includes(head)) return t;
    }
  }
  return null;
}

function seasonFetchOptions(url) {
  return Object.values(SEASON_SOURCES).find((source) => source.pages?.includes(url))?.fetchOptions || {};
}

module.exports = { companyForVenue, companyVenueNames, MULTI_HOUSE_COMPANIES, SEASON_SOURCES, SEASON_SOURCE_OPT_OUT, seasonFetchOptions, FINDERS, getFinder, registryId, REGISTRY_ID, monthsBetween, slug };
