'use strict';
/**
 * BRO-10240: read a show's cast from pages we already know, with no search engine.
 *
 * backfill-cast-web.js found casts only through Google, which hides most links and blocks the
 * opener after a few, so 86 shows on stage had no cast on 2026-12-29. Yet every one of them stores
 * a page about itself (TodayTix, SeatPlan, its own site, its theater's site), and many of those
 * print the cast. This module picks those pages, finds the show's page on its theater's site, and
 * cuts out the part that lists the cast. Fetching is injected; everything else is pure.
 *
 * Trust: a page counts only when its own heading names the show, it names the show's theater
 * (unless the site exists for this one show), and it is not an earlier year's page.
 */
const cheerio = require('cheerio');
const { foldDiacritics } = require('./title-match');
const { isLondonMarket } = require('./venue-classification');
const { isBlockedOfficialUrl, isBlockedDomain, domainMatchesTitle } = require('./official-url-discovery');
const { meaningfulTitleTokens, validateCastSourceUrl } = require('./cast-extraction-guards');

const TOUR_RE = /\b(uk|us|u\.s\.|north american|national|international|world|ireland) tour\b|\btour dates\b|\bon tour\b/i;
const MAX_SITE_FETCHES = 10; // per show, walking theaters' sites; pages stored on the show are always read

const fold = (s) => foldDiacritics(String(s || '')).toLowerCase().replace(/&/g, ' and ')
  .replace(/['‘’.]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const hasPhrase = (hay, needle) => !!needle && ` ${hay} `.includes(` ${needle} `);
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
const isBareHome = (u) => { try { const p = new URL(u); return p.pathname.replace(/\/+$/, '') === '' && !p.search; } catch { return false; } };
const siteOf = (h) => h.split('.').slice(/\.(co|org|ac|com)\.[a-z]{2}$/.test(h) ? -3 : -2).join('.');
const sameSite = (a, b) => { const x = siteOf(hostOf(a)); return !!x && x === siteOf(hostOf(b)); };

const VENUE_FILLER = /\b(the|theatre|theater|theatres|main|house|studio|company|off broadway)\b/g;
/** "Lincoln Center Theater/Mitzi E. Newhouse Theater" -> the names a page may use for the venue. */
function venueNames(venue) {
  return String(venue || '').split(/\s*\/\s*|\s+[-–]\s+|[()]/).map(fold)
    .filter((n) => n.replace(VENUE_FILLER, '').trim().length >= 3);
}
function pageNamesVenue(text, venue) {
  const t = fold(text);
  const place = (n) => n.replace(/ theat(re|er)$/, ''); // "Lyric Hammersmith Theatre" is often "Lyric Hammersmith"
  return venueNames(venue).some((n) => hasPhrase(t, n) || (place(n).includes(' ') && hasPhrase(t, place(n))) || hasPhrase(t, n.replace(/^the /, ''))
    || hasPhrase(t.replace(/\btheater\b/g, 'theatre'), n.replace(/\btheater\b/g, 'theatre')));
}

const LABEL_FILLER = /\b(the|a|new|tickets?|book|musical|play|london|new york|nyc|west end|off broadway|live|show|on stage|official|site|website|todaytix|seatplan|whats on|shows?|events?|productions?|20\d\d)\b/g;
const shortTitle = (t) => String(t || '').split(/:\s|\s[–—-]\s/)[0]; // "Pride - Bridge Theatre" -> "Pride"
const bare = (s) => fold(s).replace(LABEL_FILLER, ' ').replace(/\s+/g, ' ').trim();
/** Does this short string (heading, link text, slug) name the show? */
function namesShow(label, title) {
  const l = fold(label);
  // A one-word title ("Pride", "Cinderella") sits inside other shows' titles, so a whole part of
  // the label must be the title.
  const own = bare(shortTitle(title)) || fold(title);
  if (!own.includes(' ')) return String(label || '').split(/[|:/]|\s[–—-]\s/).some((part) => (bare(part) || fold(part)) === own);
  const short = shortTitle(title);
  if (hasPhrase(l, fold(title)) || (fold(short).length >= 4 && hasPhrase(l, fold(short)))) return true;
  const tokens = meaningfulTitleTokens(title);
  return tokens.length >= 3 && tokens.every((t) => hasPhrase(l, t));
}

/** The theater's website from data/venue-info.json ({venues:{key:{name,fields:{website}}}}). */
function venueWebsite(venue, venueInfo) {
  const wanted = new Set([fold(venue), ...venueNames(venue)]);
  for (const v of Object.values((venueInfo && venueInfo.venues) || {})) {
    const site = v && v.fields && v.fields.website;
    if (site && wanted.has(fold(v.name))) return site;
  }
  return null;
}

// BRO-10240: a site named after this one show (onedaymusical.com) is about this production even when
// its cast page never prints the theater. Only for a title no other row shares.
function isShowsOwnSite(url, show) {
  if (!url || isBlockedDomain(url)) return false;
  const core = String(show.title || '').replace(/[\s:,–—-]+(the|a new)\s+musical$/i, ''); // onedaymusical.com
  return [show.title, core].some((t) => domainMatchesTitle(url, t, show.category));
}

/** The show's own site, and one its row already names (its site or a ticket link). */
function isStoredOwnSite(url, show) {
  const stored = [show.officialUrl, ...(show.ticketLinks || []).map((t) => t && t.url)];
  return isShowsOwnSite(url, show) && stored.some((u) => u && hostOf(u) === hostOf(url));
}

/** Pages stored on the show that describe it, best first, plus sites to look for its page on. */
function castSeeds(show, venueInfo) {
  const stored = [show.officialUrl, show.todaytixUrl, ...(show.ticketLinks || []).map((t) => t && t.url)]
    .filter((u) => /^https?:\/\//i.test(u || ''));
  const pages = [];
  const sites = [];
  for (const url of new Set(stored)) {
    const host = hostOf(url);
    if (/(^|\.)todaytix\.com$/.test(host)) pages.push({ url, kind: 'todaytix' });
    else if (/(^|\.)seatplan\.com$/.test(host)) pages.push({ url, kind: 'seatplan' });
    else if (isBlockedOfficialUrl(url)) continue; // resellers, Wikipedia, press
    else if (isShowsOwnSite(url, show)) pages.push({ url, kind: 'own' });
    else if (isBareHome(url)) sites.push(url);
    else if (!/ticketmaster|eventbrite|ovationtix|ticketleap|telecharge|square\.site/.test(host)) pages.push({ url, kind: 'venue' });
  }
  const site = venueWebsite(show.venue, venueInfo);
  if (site) sites.push(site);
  // venue-write-guard-ok: page-kind sort order, no show venue is written here
  const rank = { own: 0, venue: 1, todaytix: 2, seatplan: 3 };
  pages.sort((a, b) => rank[a.kind] - rank[b.kind]);
  const seen = new Set();
  return { pages, sites: sites.filter((s) => !seen.has(hostOf(s)) && seen.add(hostOf(s))) };
}

function links(html, base) {
  const $ = cheerio.load(html || '');
  const out = [];
  $('a[href]').each((_, a) => {
    try {
      const u = new URL($(a).attr('href'), base);
      u.hash = '';
      if (/^https?:$/.test(u.protocol) && sameSite(u.href, base)) out.push({ url: u.href, text: $(a).text().replace(/\s+/g, ' ').trim() });
    } catch { /* not a link */ }
  });
  return out;
}
const slugOf = (u) => { try { return decodeURIComponent(new URL(u).pathname); } catch { return ''; } };
const uniq = (arr) => [...new Set(arr)];

const CAST_PATH_RE = /(^|[/-])(cast|castcreative|creatives?|company|whos-who)(?=$|[/-])/i;
/** A production's cast page linked from its own page. */
function castLinks(html, base) {
  return uniq(links(html, base)
    .filter((l) => CAST_PATH_RE.test(slugOf(l.url)) || /^(meet the |the )?(cast|company)\b/i.test(l.text))
    .map((l) => l.url)).filter((u) => u.replace(/\/$/, '') !== base.replace(/[#?].*$/, '').replace(/\/$/, ''));
}

const NOT_SHOW_PATH_RE = /\/(news|blog|press|reviews?|category|tag|author|wp-content|podcasts?|shop|basket|archive|past|stories|features?)\b/i;
/** Links on a theater's site that go to this show's page. */
function showLinks(candidates, show, shows) {
  return uniq(candidates
    .filter((l) => !isBareHome(l.url) && !NOT_SHOW_PATH_RE.test(slugOf(l.url)))
    .filter((l) => namesShow(slugOf(l.url), show.title) || (l.text.length < 200 && namesShow(l.text, show.title)))
    .filter((l) => validateCastSourceUrl(l.url, show, shows).ok)
    .sort((a, b) => Number(namesShow(slugOf(b.url), show.title)) - Number(namesShow(slugOf(a.url), show.title)) || a.url.length - b.url.length)
    .map((l) => l.url.replace(/\?.*$/, (q) => (/[?&](id|show|p)=/.test(q) ? q : ''))));
}
const LISTING_RE = /what-?s-?on|season|shows?$|productions?$|performances?|calendar|programme|now-playing|on-stage|events?$/i;
function listingLinks(html, base) {
  return uniq(links(html, base).filter((l) => LISTING_RE.test(slugOf(l.url).replace(/\/$/, '')) || /^what.?s on|^shows$|^see all/i.test(l.text))
    .map((l) => l.url)).filter((u) => !isBareHome(u)).sort((a, b) => a.length - b.length);
}
const sitemapLocs = (xml) => [...String(xml || '').matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi)].map((m) => m[1]);

/** Heading text and readable text of a page. Line breaks are kept so names and roles stay apart. */
function readPage(html) {
  const $ = cheerio.load(html || '');
  const heading = [$('title').first().text(), $('h1').map((_, e) => $(e).text()).get().join(' | '), $('meta[property="og:title"]').attr('content')].join(' | ');
  $('script,style,noscript,svg,nav,footer,template').remove();
  $('span,strong,b,a').each((_, e) => { $(e).append(' '); });
  $('br,p,div,li,h1,h2,h3,h4,h5,td,tr,dt,dd,section,article,figcaption').each((_, e) => { $(e).append('\n'); });
  const text = $('body').text().replace(/[^\S\n]+/g, ' ').replace(/ ?\n[ \n]*/g, '\n').trim();
  return { heading, text };
}

const CAST_SIGNAL_RE = /\b(cast( list)?\b(?! (recording|album|updates|member))|starring|performed by|performers?:|the company|elenco|reparto|con las actuaciones)/gi;
/**
 * The part of the page that lists the cast, or null when the page prints none. TodayTix prints
 * "Cast list: A (as B), ..." and, elsewhere, older copy naming a replaced actor and reader reviews,
 * so only the list is used there.
 */
function castExcerpt(text, kind) {
  if (kind === 'todaytix') {
    const flat = text.replace(/\s+/g, ' ');
    const m = flat.match(/\bCast list:\s*(.{4,1500}?)(?= (?:Hide )?Venue\b| (?:Sets?|Costumes?|Lighting|Sound|Design|Video|Music|Choreography|Producer|Wigs?)[^:,]{0,40}:|$)/);
    return m && !/^(tba|tbc|to be announced)\b/i.test(m[1]) ? `Cast list: ${m[1].trim()}` : null;
  }
  // Biographies are long paragraphs full of other shows' titles; a line that names the cast stays whole.
  text = text.split('\n').map((l) => (l.length > 250 && l.search(CAST_SIGNAL_RE) < 0 ? `${l.slice(0, 100)}…` : l.slice(0, 1500))).join('\n');
  const spans = [];
  for (const m of text.matchAll(CAST_SIGNAL_RE)) {
    const start = Math.max(0, m.index - 200);
    const end = Math.min(text.length, m.index + 6000);
    const last = spans[spans.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else spans.push([start, end]);
  }
  return spans.length ? spans.map(([a, b]) => text.slice(a, b)).join('\n...\n').slice(0, 20000) : null;
}

/** Newest year the page gives for the run is before this show's: a past season's page. */
function isEarlierYearPage(text, show) {
  const year = Number(String(show.openingDate || show.previewsStartDate || '').slice(0, 4));
  if (!year) return false;
  const month = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec';
  const years = [...String(text).matchAll(new RegExp(`\\b(?:${month})[a-z]*\\.?,?\\s+(?:\\d{1,2}(?:st|nd|rd|th)?,?\\s+)?(20\\d\\d)\\b`, 'gi'))].map((m) => Number(m[1]));
  return years.length > 0 && Math.max(...years) < year;
}

const LONG_RUN_DAYS = 180;
/** On stage for half a year: a listing written at the opening may name actors who have left. */
function isLongRun(show, now = Date.now()) {
  const opened = Date.parse(show.openingDate || show.previewsStartDate || '');
  return Number.isFinite(opened) && now - opened > LONG_RUN_DAYS * 864e5;
}

/** Another production of this title played the same theater, so undated listings may describe it. */
function hasEarlierRunHere(show, shows) {
  const base = (t) => fold(String(t || '').replace(/\s*\([^)]*\)\s*$/, '').split(/:\s|\s[–—-]\s/)[0]);
  return (shows || []).some((s) => s.id !== show.id && base(s.title) === base(show.title) && fold(s.venue) === fold(show.venue));
}

/** "/whats-on/cinderella-2019": theaters keep past seasons' pages online, and an annual show reuses its title. */
function isEarlierYearSlug(url, show) {
  const year = Number(String(show.openingDate || show.previewsStartDate || '').slice(0, 4));
  const years = [...slugOf(url).matchAll(/(?<![0-9])(20\d\d)(?![0-9s])/g)].map((m) => Number(m[1])).filter((y) => !String(show.title).includes(String(y)));
  return !!year && years.length > 0 && Math.max(...years) < year;
}

/** ok, or why this page may not supply the show's cast. */
function checkDirectPage({ url, kind, heading, text }, show, shows = []) {
  // A listing page is stored on the show itself; its slug year is an old title ("tosca-2022", "the-dead-1904").
  const src = kind === 'todaytix' || kind === 'seatplan' ? { ok: true } : validateCastSourceUrl(url, show, shows);
  if (!src.ok) return src;
  if ((kind === 'own' || kind === 'venue') && isEarlierYearSlug(url, show)) return { ok: false, reason: 'earlier-year' };
  if (kind === 'own' && !hasPhrase(fold(`${heading} ${text}`), bare(shortTitle(show.title)) || fold(show.title))) return { ok: false, reason: 'title-not-named' };
  if (kind !== 'own' && kind !== 'press' && !namesShow(heading, show.title)) return { ok: false, reason: 'heading-names-another-page' };
  if (kind !== 'own' && !pageNamesVenue(text + ' ' + heading, show.venue)) return { ok: false, reason: 'venue-not-named' };
  // A show's own site may cover its tour or another city, so without the theater's name it only
  // counts for a title no other production shares.
  if (kind === 'own' && !pageNamesVenue(text + ' ' + heading, show.venue) && TOUR_RE.test(text)) return { ok: false, reason: 'site-covers-a-tour' };
  if (kind === 'own' && !pageNamesVenue(text + ' ' + heading, show.venue)
    && shows.some((s) => s.id !== show.id && fold(s.title) === fold(show.title))) return { ok: false, reason: 'venue-not-named' };
  if (isEarlierYearPage(text, show)) return { ok: false, reason: 'earlier-year' };
  if (kind === 'seatplan' && (isLongRun(show) || hasEarlierRunHere(show, shows))) return { ok: false, reason: 'may-describe-earlier-run' };
  return { ok: true };
}

/** Every listed name must be printed in the excerpt: a model cannot add a performer from memory. */
function namesPrintedIn(cast, excerpt) {
  const t = fold(excerpt);
  return (cast || []).filter((m) => m && hasPhrase(t, fold(m.name)));
}

// Theater news sites (theatreweekly.com and westendtheatre.com wall scripts off after a few reads) whose own search answers for free (WordPress JSON).
const PRESS_SEARCH = {
  london: ['https://www.whatsonstage.com/wp-json/wp/v2/news'],
  newYork: ['https://www.theatermania.com/wp-json/wp/v2/news'],
};
const FULL_CAST_RE = /\b(full|complete|meet|announc\w*|reveal\w*|confirm\w*|unveil\w*)\b.*\b(cast|casting|company)\b|\b(cast|casting|company)\b.*\b(announc|reveal|confirm|unveil)/i;
/** Search URL for casting news from this production's run-up (a long run: the last half year only). */
function pressSearchUrl(endpoint, show, now = Date.now()) {
  const opened = Date.parse(show.openingDate || show.previewsStartDate || '') || now;
  const after = isLongRun(show, now) ? now - LONG_RUN_DAYS * 864e5 : opened - 330 * 864e5;
  // An annual show's next cast is news while this year's run is still on; a long run recasts at any time.
  const before = isLongRun(show, now) ? '' : `&before=${new Date(opened + 30 * 864e5).toISOString().slice(0, 19)}`;
  const title = shortTitle(show.title).replace(/ (live on stage|the musical)$/i, '').replace(/[^\p{L}\p{N}' ]+/gu, ' ').trim();
  return `${endpoint}?search=${encodeURIComponent(title)}&after=${new Date(after).toISOString().slice(0, 19)}${before}&per_page=40&_fields=link,title,date`;
}
/** Casting articles about this show from a search answer: [{url, heading}], newest first. Only cast
 * announcements count: an interview or photo story may be about actors who have since left. */
function pressArticles(body, show) {
  let rows;
  try { rows = JSON.parse(body); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  return rows.map((p) => ({ url: p.link, heading: cheerio.load(String((p.title && p.title.rendered) || '')).text() }))
    .filter((a) => /^https?:/.test(a.url || '') && FULL_CAST_RE.test(a.heading) && headlineNamesShow(a.heading, show.title));
}
/** Headlines wrap a title in other words, so a one-word title needs its capital and a clear edge. */
function headlineNamesShow(heading, title) {
  const core = bare(shortTitle(title)) || fold(title);
  if (core.includes(' ')) return namesShow(heading, title) || hasPhrase(fold(heading), core);
  const word = core[0].toUpperCase() + core.slice(1);
  return new RegExp(`(^|[‘'"“]|\\b(?:for|of|in|by) )(?:${word}|${word.toUpperCase()})(?=$|[’'"”,:]| (?:the musical|musical|at|announces?|reveals?|cast|full)\\b)`, 'u').test(heading);
}

/**
 * Which of two lists for the same show to keep. The fuller one wins only when it repeats most of the
 * names already found on a closer source; otherwise it may be another season's cast.
 */
function betterCast(current, next) {
  if (!current) return next;
  const names = new Set(next.cast.map((m) => fold(m.name)));
  const shared = current.cast.filter((m) => names.has(fold(m.name))).length;
  return next.cast.length >= current.cast.length * 1.5 && shared >= current.cast.length / 2 ? next : current;
}

/** Prompt for an excerpt already known to be about the right production. */
function knownPagePrompt(show, excerpt) {
  return `The text below comes from a page about the production "${show.title}" at ${show.venue}. List the performers in this production's cast.

RULES:
- Return ONLY a JSON array of objects with "name" and "role".
- Include every performer the text lists as in the cast, also when it gives no character name (then leave out "role") and also when the role is "Ensemble", "Puppeteer" or similar.
- Names must be copied exactly as printed. Never add a name from memory.
- Leave out understudies, swings, standbys, covers, musicians, and everyone on the creative or production team (writer, director, designer, choreographer, producer).
- If several performers share or alternate one role, include only the first, unless the text presents them as guest stars taking turns. Leave out performers who join only for a tour.
- An article may name people leaving, or a partial cast; list everyone it says is in this production.
- Leave out people named only in reviews, quotes, or as the cast of a film, book, earlier run, tour or another city. If the text has separate casts per city, use only the one for ${show.venue}.
- "role" is the character's name only.
- If the text says casting is still to be announced, or lists no performers, return [].

Text:
${excerpt}`;
}

const unshoutWord = (w) => w.replace(/\p{L}+/gu, (p) => (p.length < 2 ? p : p[0] + p.slice(1).toLowerCase()))
  .replace(/^\P{L}*\p{Lu}[Jj]$/u, w.toUpperCase()) // TJ, AJ
  .replace(/^Mc(\p{Ll})/u, (_, c) => `Mc${c.toUpperCase()}`);
/** "TYRONE HUNTLEY" -> "Tyrone Huntley"; "Alex ABH" and "Kat B" stay. */
function unshout(s) {
  const words = String(s || '').split(' ');
  // "McVETY" and "McCREDIE" are shouted too.
  const shouted = (w) => w.replace(/^Mc/, 'MC') === w.toUpperCase() && w.replace(/[^\p{L}]/gu, '').length >= 4;
  const all = words.length > 1 && s === s.toUpperCase() && words.some(shouted);
  return words.map((w) => (all || shouted(w) ? unshoutWord(w) : w)).join(' ');
}
const UNSUNG_RE = /\b(understud|swing|standby|cover)/i;
const GROUP_ROLE_RE = /\b(puppeteers?|dancers?|singers?|ensemble|chorus|company|swings?|musicians?|lost boys|narrators?|soloists?|acrobats?)\b/i;
const MAX_WITH_UNNAMED_ROLES = 15;
/** Tidy names and roles, and leave out understudies and (on a long list) the unnamed ensemble. */
function tidyKnownCast(cast, excerpt = '') {
  const guests = /\bshare the role|guest stars?\b/i.test(excerpt);
  const taken = new Set();
  const out = [];
  const seen = new Set();
  for (const m of cast || []) {
    const name = unshout(m.name).replace(/\s+/g, ' ').trim();
    if (seen.has(fold(name))) continue;
    let role = unshout(m.role || '').replace(/\s*(?:,|&|\band\b)?\s*(?:male |female )?(?:understud(?:y|ies)|swing|standby|cover)\b.*$/i, '')
      .replace(/^ensemble\s*[,/&]\s*/i, '').replace(/^as\s+/i, '').replace(/\s+(?:thru|through|from|until)\b[^/]*\d.*$/i, '').replace(/\bothers\.$/, 'others').trim();
    if (/^(ensemble|cast|company|performer|actor)$/i.test(role)) role = '';
    if (!role && UNSUNG_RE.test(m.role || '')) continue;
    seen.add(fold(name));
    // Two people in one named part alternate; keep the first, unless the page says guest stars take turns.
    if (role && !guests && !GROUP_ROLE_RE.test(role)) {
      if (taken.has(fold(role))) continue;
      taken.add(fold(role));
    }
    out.push(role ? { name, role } : { name });
  }
  const named = out.filter((m) => m.role);
  return out.length > MAX_WITH_UNNAMED_ROLES && named.length >= 4 ? named : out;
}

/**
 * Yield {url, kind, excerpt} for each trusted page that prints a cast, cheapest and closest first.
 * fetchHtml(url, {stored}) returns html or null; `stored` marks a page the show row names.
 */
async function* directCastPages(show, { shows = [], venueInfo = null, fetchHtml, log = () => {} }) {
  let budget = MAX_SITE_FETCHES;
  const seen = new Set();
  const get = async (url, opts) => {
    const key = url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '');
    if (seen.has(key) || (!(opts && opts.stored) && budget <= 0)) return null;
    seen.add(key);
    if (!(opts && opts.stored)) budget--;
    return fetchHtml(url, opts || {});
  };
  const { pages, sites } = castSeeds(show, venueInfo);

  async function* visit(page, opts) {
    const html = await get(page.url, opts);
    if (!html) return;
    const read = readPage(html);
    const check = checkDirectPage({ ...page, ...read }, show, shows);
    if (!check.ok) { log(`  Not used (${check.reason}): ${page.url}`); return; }
    // The production's own cast page first; the page itself may only name the star.
    if (page.kind === 'own' || page.kind === 'venue') {
      for (const url of castLinks(html, page.url).filter((u) => page.kind === 'own' || slugOf(u).startsWith(`${slugOf(page.url).replace(/\/$/, '')}/`)).slice(0, 2)) {
        const sub = await get(url);
        const subText = sub ? readPage(sub).text : '';
        if (isEarlierYearSlug(url, show) || isEarlierYearPage(subText, show)) continue;
        const excerpt = castExcerpt(subText, page.kind);
        if (excerpt) yield { url, kind: page.kind, excerpt };
      }
    }
    const excerpt = castExcerpt(read.text, page.kind);
    if (excerpt) yield { url: page.url, kind: page.kind, excerpt };
  }

  for (const p of pages.filter((x) => x.kind === 'own' || x.kind === 'venue')) yield* visit(p, { stored: true });
  for (const site of sites) {
    const home = await get(site);
    const found = home ? showLinks(links(home, site), show, shows) : [];
    if (!found.length && home) {
      for (const listing of listingLinks(home, site).slice(0, 3)) {
        const html = await get(listing);
        if (html) found.push(...showLinks(links(html, listing), show, shows));
        if (found.length) break;
      }
    }
    if (!found.length) {
      const origin = (() => { try { return new URL(site).origin; } catch { return null; } })();
      const locs = sitemapLocs(origin && await get(`${origin}/sitemap.xml`));
      const maps = locs.filter((u) => /\.xml(\?|$)/.test(u));
      const urls = locs.filter((u) => !/\.xml(\?|$)/.test(u));
      for (const m of uniq(maps.filter((u) => /show|event|production|whats|page/i.test(u)).concat(maps)).slice(0, 3)) {
        if (sameSite(m, site)) urls.push(...sitemapLocs(await get(m)));
      }
      found.push(...showLinks(urls.map((url) => ({ url, text: '' })), show, shows));
    }
    for (const url of uniq(found).slice(0, 2)) yield* visit({ url, kind: 'venue' }, {});
  }
  // Listing pages last: often only the leads, and SeatPlan's are not always kept up to date.
  for (const p of pages.filter((x) => x.kind === 'todaytix' || x.kind === 'seatplan')) yield* visit(p, { stored: true });
  for (const site of PRESS_SEARCH[isLondonMarket(show.category) ? 'london' : 'newYork']) {
    for (const a of pressArticles(await fetchHtml(pressSearchUrl(site, show), {}), show).slice(0, 2)) {
      const page = await fetchHtml(a.url, {});
      if (!page) continue;
      const whole = readPage(page).text;
      const at = whole.indexOf(a.heading);
      const text = whole.slice(Math.max(0, at), Math.max(0, at) + 9000);
      const check = checkDirectPage({ url: a.url, kind: 'press', heading: a.heading, text }, show, shows);
      if (!check.ok) { log(`  Not used (${check.reason}): ${a.url}`); continue; }
      yield { url: a.url, kind: 'press', excerpt: text };
    }
  }
}

module.exports = {
  PRESS_SEARCH, directCastPages, isStoredOwnSite, castSeeds, venueWebsite, namesShow, pageNamesVenue, castLinks, showLinks,
  listingLinks, readPage, castExcerpt, isEarlierYearPage, hasEarlierRunHere, checkDirectPage, namesPrintedIn, tidyKnownCast, pressSearchUrl, pressArticles, betterCast, knownPagePrompt, isLongRun, MAX_SITE_FETCHES,
};
