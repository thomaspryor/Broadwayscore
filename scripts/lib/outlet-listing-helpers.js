'use strict';
const { publishedStampToLocalDate } = require('./local-date');

/**
 * outlet-listing-helpers.js
 *
 * Shared logic for the outlet-listing-poller. Extracted to a separate module
 * so tests can require() the real function rather than copying it.
 *
 * Key export: findMatchingShows(headline, urlSlug, activeShows)
 *
 * Cross-show detection design:
 *   - Scans ALL active (open/previews) shows against each discovered article
 *   - Uses normalizeTitle + word/phrase matching with safety guards for
 *     common-word show titles (Six, Rent, Cats, etc.)
 *   - Returns an array so callers can file the same article under 2+ shows
 */

const { normalizeTitle, foldDiacritics } = require('./title-match');
const { COMMON_WORD_SHOW_TITLES } = require('./multi-show-splitter');
const { toDateMs } = require('./date-utils');
const { decodeHtmlEntities: decodeEntities, stripTypedTags } = require('./text-cleaning');
const { listingSuffixBase } = require('./title-normalization');

/**
 * Escape a string for use inside a RegExp.
 */
function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Match a headline + URL slug against all active shows and return every show
 * whose title appears in the combined text.
 *
 * Guards:
 *  - Titles in COMMON_WORD_SHOW_TITLES ("six", "rent", "chicago" etc.) are
 *    skipped here (the per-show SERP collector handles them). One-word titles
 *    under 5 chars ("fish", "rope") match only when the headline, slug or feed
 *    description also names a full cast, director or writer name of that show
 *    (namesShowCredit): "fish market" files nothing, "Melis Aker's Fish" lands
 *    on *Fish*.
 *  - Multi-word titles (≥2 tokens) must appear as whole words after
 *    normalization, and an "&"-led title ("& Juliet" -> "and juliet") may
 *    not follow another word ("Romeo and Juliet").
 *
 * @param {string} headline - Article headline/title from listing page
 * @param {string} urlSlug  - URL slug/path of the article
 * @param {Array}  activeShows - Shows with status open or previews
 * @param {string} [creditText] - feed description/summary; only used to find a cast or director name (or, for a brand-new production, a writer name) for one-word titles under 5 letters
 * @param {{nowMs?: number, publishDate?: string}} [opts] publishDate (YYYY-MM-DD) lets a credit-less short-title show match on a headline that is exactly its title, inside its run window
 * @returns {Array} subset of activeShows that match
 */
// normalizeTitle JOINS hyphenated words ("Grown-Ups" → "grownups", deliberate
// for exact title-to-title matching, see title-match.js). A headline or URL
// slug is running text, not a title: "Deep-Heat Rivalry" and the slug
// "review-deep-heat-rivalry-at-…" both collapse to one token and never
// contain "deep heat rivalry" (BRO-4185: Theatre Weekly's review was in its
// RSS feed and matched nothing). So also compare a hyphens-as-spaces form of
// both sides. Kept local — title-match's contract is unchanged.
function hyphenSpaced(s) {
  return normalizeTitle(String(s || '').replace(/[-‐‑‒–—]/g, ' '));
}

// A one-word title under 5 letters ("Fish", "Soon", "Rope") is too ambiguous to
// match on the title alone, and used to be skipped outright. Skipped meant never
// matched by this outlet-first sweep: Theater Pizzazz and Off Off Online both ran
// a Fish review in their RSS feeds the day after opening and the poller filed
// neither (BRO-5326; 13 of 251 running shows were in this blind spot). Such a
// title now matches when the headline, slug or feed description ALSO names a
// full cast, director or writer name of that show.
//
// Deliberately NOT extended to COMMON_WORD_SHOW_TITLES (Six, Chicago, Oliver...):
// their writers and composers are shared by every production of the title, so
// "Kander and Ebb's Cabaret at Chicago Shakespeare" would file under Chicago
// (found by review, reproduced, reverted). Composer/lyricist/source credits are
// excluded for the same reason, and because they can be a biopic's subject
// (MJ lists "Michael Jackson" under Music & Lyrics).
// Two kinds of credit, because they identify different things:
//  - Cast and directors belong to ONE production. They always count.
//  - Playwright, book and author credits belong to EVERY production of the play
//    ("Patrick Hamilton's Rope at Theatre Royal Bath" is not Rope off-Broadway),
//    so they count only while the show is a brand-new production (previews began
//    within YOUNG_PRODUCTION_DAYS, not a revival): the play is new, so no other
//    production exists yet. That is Fish: a world premiere, reviewed under
//    "Melis Aker's Fish".
// Not counted: casting, music and associate/assistant directors (named across many
// productions), composers, lyricists and songwriters, choreographers.
const PRODUCTION_ROLE_RE = /\bdirector\b/i;
const SHARED_ROLE_RE = /\b(playwright|writer|book|author|creator)\b/i;
const NOT_A_CREDIT_RE = /casting|music(al)?\s+director|associate|assistant|co-?director|song|compos|lyric|choreograph/i;
const YOUNG_PRODUCTION_DAYS = 120;
const DAY_MS = 24 * 60 * 60 * 1000;

function isYoungProduction(show, nowMs) {
  if (!show || show.isRevival === true) return false;
  const t = Date.parse(show.previewsStartDate || show.openingDate || '');
  return !Number.isNaN(t) && nowMs - t <= YOUNG_PRODUCTION_DAYS * DAY_MS && nowMs - t >= -DAY_MS * 365;
}

// Full-name credits that identify THIS production (see the two kinds above).
function creditNames(show, nowMs = Date.now()) {
  const young = isYoungProduction(show, nowMs);
  const roleOk = (p) => {
    const role = String((p && p.role) || '');
    if (NOT_A_CREDIT_RE.test(role)) return false;
    return PRODUCTION_ROLE_RE.test(role) || (young && SHARED_ROLE_RE.test(role));
  };
  const people = [...(show.creativeTeam || []).filter(roleOk), ...(show.cast || [])];
  // Full names only: a first or last name alone ("Mark") would match anything.
  return people.map((p) => hyphenSpaced(p && p.name)).filter((n) => n && n.split(/\s+/).length >= 2);
}

function namesShowCredit(combined, show, nowMs = Date.now()) {
  const hay = ` ${combined} `;
  // normalizeTitle drops the apostrophe, so "Melis Aker's Fish" reads "melis akers".
  return creditNames(show, nowMs).some((name) => hay.includes(` ${name} `) || hay.includes(` ${name}s `));
}

// BRO-5358: Soon, Rope, Baby, MYTH and Nina are one-word titles under 5 letters
// whose shows.json rows carry no cast or creative team yet, so namesShowCredit
// can never be true and the outlet-first poller could never file them. For such
// a show the show's OWN venue, as a whole phrase in the headline, slug or feed
// description, is the credit context ("Soon at St. Luke's Theatre"). Guards:
//  - only when the show has no usable credits (otherwise credits stay the rule);
//  - a venue that is a bare generic word ("Theatre", "TBD") is not a signal;
//  - a one-word venue under 6 letters (JACK) must appear exactly as stored
//    (all-caps), so the name "Jack" or "jack of all trades" does not count;
//  - if another active show at the same venue matched by its own title, the
//    venue belongs to that show, not to this one (decided in findMatchingShows).
// Tour "venues" (BRO-6921): any page about any tour says "the North American tour".
const GENERIC_VENUES = new Set(['theatre', 'theater', 'tbd', 'tba', 'various', 'off broadway', 'broadway', 'west end', 'london', 'new york', 'online', 'virtual',
  'tour', 'touring', 'national tour', 'north american tour', 'us tour', 'us national tour', 'uk tour', 'uk and ireland tour', 'uk ireland tour']);
function venuePhrase(show) {
  const norm = hyphenSpaced(show && show.venue);
  if (!norm || GENERIC_VENUES.has(norm)) return '';
  return norm;
}

// BRO-7372: shows.json writes a house with its stage as "Playwrights Horizons/Judith O. Rubin
// Theater" or "The Public Theater/Newman Theater", and some carry a space suffix ("The Other
// Palace - Main Theatre"). A page or headline names the house ("at Playwrights Horizons"),
// almost never the whole string, so matching on the full string alone made every credit-less
// show with such a venue unconfirmable: Exeunt's review of the ripple, the wave that carried
// me home was dropped as "does not confirm the show" (and cached as such for a week).
// The forms a page may use for one venue, full string first. Each extra form must be two or
// more words (a bare "Public" or "Main" proves nothing) and not a generic venue word.
const GENERIC_VENUE_WORDS = new Set(['theatre', 'theater', 'theatres', 'theaters', 'stage', 'hall', 'house', 'main', 'studio', 'room', 'space', 'auditorium', 'playhouse']);
// Place words say where, not which house: "A.R.T./New York Theatres" must not make "new york theatres" a form.
const PLACE_WORDS = new Set(['new', 'york', 'nyc', 'city', 'manhattan', 'brooklyn', 'london', 'west', 'end', 'off', 'broadway', 'the', 'of', 'at', 'and']);
function venueForms(show) {
  const full = venuePhrase(show);
  if (!full) return [];
  const out = [full];
  const raw = String((show && show.venue) || '');
  // BRO-9078: the house's other spoken names ("Shakespeare's Globe" for "Globe Theatre").
  for (const f of require('./title-match').spokenVenueForms(raw)) if (f && !out.includes(f)) out.push(f);
  // A comma means "House, City, ST": the city is what tells two houses of one name apart, and
  // cutting at a bracket or dash first would drop it again. Such a venue matches whole or not at all.
  if (raw.includes(',')) {
    // BRO-8610: unless the house's own name already carries that city ("Chichester Festival Theatre, Chichester"):
    // then the house alone still names the city, and a page that writes only the house is house proof.
    const [houseRaw, ...rest] = raw.split(',');
    const house = hyphenSpaced(houseRaw);
    const city = hyphenSpaced(rest[0] || '');
    // The same generic/place filter as the House/Stage path, with the city's own words counted as place words: the form
    // needs a word that names the house ("festival", "old vic", "rep"), so "Chicago Theatre, Chicago" yields no
    // "chicago theatre" (generic prose), and "Leeds Playhouse, Leeds" stays whole-string only (ship-check, BRO-8610).
    const cityWords = new Set(city.split(/\s+/));
    const words = house.split(/\s+/);
    // Filler that names no house ("Theatre in Leeds", "Teatro de Madrid", "Leeds Theatre Company") is not distinctive either.
    const FILLER = new Set(['in', 'on', 'de', 'la', 'le', 'du', 'des', 'del', 'el', 'for', 'centre', 'center', 'company', 'co', 'group', 'arts', 'art', 'performing', 'teatro', 'theatre', 'théâtre']);
    const distinctive = words.some((w) => w.length >= 2 && !GENERIC_VENUE_WORDS.has(w) && !PLACE_WORDS.has(w) && !cityWords.has(w) && !FILLER.has(w));
    if (city && words.length >= 2 && house !== city && !GENERIC_VENUES.has(house) && distinctive
      && ` ${house} `.includes(` ${city} `) && !out.includes(house)) out.push(house);
    return out;
  }
  const [houseRaw, ...stages] = raw.split('/');
  // The house: the text before the stage separator, cut at a " - Main Theatre" suffix or a bracket.
  // NOT cut at a comma: "Paramount Theatre, Aurora, IL" keeps its city, since a page about
  // another city's Paramount must not confirm it (reviewer, BRO-7372).
  const cut = (x) => hyphenSpaced(x.split(/\s[-–—]\s|\(/)[0].replace(/[()]/g, ' '));
  const candidates = [cut(houseRaw), ...stages.map(cut)];
  for (const form of candidates) {
    if (!form || out.includes(form) || GENERIC_VENUES.has(form)) continue;
    const words = form.split(/\s+/);
    if (words.length < 2 || words.every((w) => GENERIC_VENUE_WORDS.has(w) || PLACE_WORDS.has(w) || w.length < 2)) continue;
    out.push(form);
  }
  return out;
}

// Another running show at the same house: a form both carry cannot tell the two apart. Compared
// as whole words, not exact strings: "signature theatre" is inside "signature theatre company".
const formWithin = (f, g) => ` ${g} `.includes(` ${f} `);
function sharesVenueForm(a, b) {
  const theirs = venueForms(b);
  return venueForms(a).some((f) => theirs.some((g) => formWithin(f, g) || formWithin(g, f)));
}

// Real feeds title an off-Broadway review with the bare show name: Off Off Online's
// "Soon" and Theater Scene's "Soon" (BRO-5358) name no venue, cast or writer. For a
// credit-less short-title show, an item whose WHOLE headline is the title ("Soon",
// "Review: Soon", "Soon review"), published inside the show's own run window, is
// credit enough: the date pins it to this production, the exact headline to the show.
const RUN_LEAD_DAYS = 3;
const RUN_TAIL_DAYS = 21;
function publishedInRunWindow(show, publishDate) {
  const pub = toDateMs(publishDate);
  const start = Date.parse(show.previewsStartDate || show.openingDate || '');
  if (Number.isNaN(pub) || Number.isNaN(start)) return false;
  const end = Date.parse(show.openingDate || '') || start;
  return pub >= start - RUN_LEAD_DAYS * DAY_MS && pub <= Math.max(start, end) + RUN_TAIL_DAYS * DAY_MS;
}

/**
 * The date rule for a headline that names the show and its house. With no opening date on file the window above ends 21 days
 * after previews began, so One Day (previews 2026-11-17, press night 12-09, reviewed 12-10) fell outside it (BRO-8126).
 * An undated show's window therefore runs to its last performance; with no closing date either, the usual window stands.
 */
function publishedInRun(show, publishDate) {
  if (publishedInRunWindow(show, publishDate)) return true;
  const pub = toDateMs(publishDate);
  const start = Date.parse((show && show.previewsStartDate) || '');
  const end = Date.parse((show && show.closingDate) || '');
  return !show.openingDate && pub >= start && pub <= end;
}

/**
 * BRO-7574: the date rule for a match the article page still has to prove (title plus the show's own credit or house).
 * 1 Minute Critic reviewed Traitorz (opened 2026-11-13, running to 2027-01-31) on 2026-12-16, day 33: past the 21-day
 * tail, so its page, which names the cast member on file, was never read. A dated item is in time until the last
 * performance (closed since or not). No opening or closing date on file: the usual window, since such a run would never
 * end. Past the usual window the page must also name the house (pastPressWeeks), so a tour with a shared writer or star is not filed.
 */
function publishedWhileRunning(show, publishDate) {
  if (publishedInRunWindow(show, publishDate)) return true;
  const pub = toDateMs(publishDate);
  const opened = Date.parse((show && show.openingDate) || '');
  const end = Date.parse((show && show.closingDate) || '');
  return pub >= opened && pub <= end + DAY_MS - 1;
}
/** Could this sibling have been running on that date? A missing closing date counts as still running unless it has closed. */
function mayRunOn(show, publishDate) {
  if (publishedWhileRunning(show, publishDate)) return true;
  const pub = toDateMs(publishDate);
  const start = Date.parse(show.previewsStartDate || show.openingDate || '');
  const end = Date.parse(show.closingDate || '');
  if (Number.isNaN(end) && show.status === 'closed') return false;
  return !(pub < start) && !(pub > end + DAY_MS - 1);
}

/**
 * BRO-8695: an item older than the run's lookback (kept only for an outlet with `lookbackDays`) may be an earlier
 * production's review, so it is filed only to a show whose run had started when it is dated: no lead days before a known
 * first preview (a return engagement can start days after the last one closed). Undated either side: no.
 */
function pastLookbackDateOk(show, publishDate) {
  const pub = toDateMs(publishDate);
  const start = Date.parse((show && (show.previewsStartDate || show.openingDate)) || '');
  const lead = show && show.previewsStartDate ? 0 : RUN_LEAD_DAYS * DAY_MS;
  return !Number.isNaN(pub) && !Number.isNaN(start) && pub >= start - lead;
}

// BRO-8189: some outlets serve a metered page to the fetcher, so the page check sees only the
// headline, deck, photo caption and first paragraph. The New York Sun's review of The Dead, 1904 was
// found 16 minutes after it went up (window run 2026-12-02 12:24 UTC) and refused: the visible text
// names the title but no cast (shows.json had none), no director and not the venue. The refusal was
// cached for a week, so every later run skipped it. For an outlet marked titleOnlyAtOpening, a page
// that names the full title (checked here against the page text) and is dated within days of the show's
// opening is confirmed: in the pool, near press night, the title names the production. Not when
// another running show has the same title (two Christmas Carols): only a credit can tell those apart.
const TITLE_ONLY_BEFORE_OPENING_DAYS = 1;
const TITLE_ONLY_AFTER_OPENING_DAYS = 14;
const TITLE_ONLY_HEAD_CHARS = 400;
function titleOnlyAtOpening(show, pageDate, rivals = [], pageText = null) {
  const opening = Date.parse((show && show.openingDate) || '');
  const pub = toDateMs(pageDate);
  if (Number.isNaN(opening) || !Number.isFinite(pub)) return false;
  if (pub < opening - TITLE_ONLY_BEFORE_OPENING_DAYS * DAY_MS || pub > opening + TITLE_ONLY_AFTER_OPENING_DAYS * DAY_MS) return false;
  const title = hyphenSpaced(show.title);
  if (!title) return false;
  // The FULL title must be on the page (pageNamesTitle also accepts a bare main title like "Blue Man Group").
  // ...in the headline and deck (the first TITLE_ONLY_HEAD_CHARS of text), not a caption or a passing mention further down.
  if (pageText != null && !` ${hyphenSpaced(String(pageText).slice(0, TITLE_ONLY_HEAD_CHARS))} `.includes(` ${title} `)) return false;
  // A same-title rival only blocks if it was still running on the page date (a closed earlier staging does not).
  return !(rivals || []).some((o) => o && o.id !== show.id && hyphenSpaced(o.title) === title
    && !(String(o.status || '').toLowerCase() === 'closed' && !Number.isFinite(Date.parse(o.closingDate || '')) && Date.parse(o.openingDate || '') < opening)
    && !(Number.isFinite(Date.parse(o.closingDate || '')) && Date.parse(o.closingDate) < pub));
}

/**
 * BRO-9179: does the article's OWN heading prove the show? London Box Office heads every review "Review: FLORENCE at Park Theatre",
 * but a sitemap item carries no headline and the page often names no credit on file (Florence, Tango After Dark). Same strict rule
 * as a labelled feed headline: the whole title, then exactly this show's house. A creator-possessive title ("Matthew Bourne's
 * Cinderella") may be headed without the creator, if the article's opening names them. `headingRe` captures the heading in group 1.
 */
const HEADING_CREATOR_CHARS = 1500;
function pageHeadingProvesShow(text, show, headingRe) {
  const m = String(text || '').match(headingRe);
  if (!m) return false;
  if (headlineIsTitleAtVenue(m[1], show, { labelled: true })) return true;
  const creator = creatorPossessiveForm(show);
  return !!creator && ` ${hyphenSpaced(String(text).slice(0, HEADING_CREATOR_CHARS))} `.includes(` ${creator.owner} `)
    && headlineIsTitleAtVenue(m[1], { ...show, title: creator.rest }, { labelled: true });
}
/** The confirmOnPage titleOnly hook for an outlet config marked headingProof, houseInArticle or titleOnlyAtOpening, else null (BRO-8189). */
function titleOnlyHookFor(outletCfg, rivals = []) {
  if (outletCfg && outletCfg.headingProof) return (show, { pageText } = {}) => pageHeadingProvesShow(pageText, show, outletCfg.headingProof);
  if (outletCfg && outletCfg.houseInArticle) return (show, { pageDate, pageText } = {}) => articleNamesOwnHouse(show, pageDate, pageText, outletCfg.houseInArticle);
  if (!outletCfg || !outletCfg.titleOnlyAtOpening) return null;
  return (show, { pageDate, pageText } = {}) => titleOnlyAtOpening(show, pageDate, rivals, pageText);
}
/**
 * BRO-9215: a blog that prints the venue's address under each review ("Venue: Southwark Playhouse Borough, 77-85 Newington
 * Causeway, London SE1 6BD") but often names no credit we have on file. Its related-posts rail names other shows at the same
 * houses, which voids the venue in pageConfirmsShow. So read only the article (up to `railRe`): dated in the run, and this
 * show's own house followed by its street and a London postcode: capitalised words, numbers and commas only, and no second
 * venue, so "Park Theatre the show now plays the Lowry, Salford M50 3AZ" is no address. A house inside a longer name
 * ("Troubadour Wembley Park Theatre", "Soho Theatre Walthamstow") is not ours. No rail found = no proof.
 */
const VENUE_WORD = '(?:Theatre|Playhouse|Empire|Halls?|Palladium|Coliseum|Hippodrome|Pavilion|Lyceum|Vic|Rep|Lowry|Studios?|(?:Arts )?Centre)';
const ADDRESS_AFTER_RE = new RegExp(`^(?![ ,]+(?:East|Walthamstow|Hammersmith)\\b)(?:[ ,]+(?!${VENUE_WORD}\\b)(?:[A-Z\\d][\\w'\u2019\\-\u2013]*|of|the|on|in|upon|and|&))*?[ ,]+(?:EC|WC|NW|SE|SW|E|N|W|BR|CR|DA|EN|HA|IG|KT|RM|SM|TW|UB)\\d[A-Z\\d]? ?\\d[A-Z]{2}\\b`);
// shows.json writes some houses with their sponsor ("The Arts at Marble Arch powered by TodayTix"); pages name only the house.
const ownHouseForms = (show) => venueForms(show).map((f) => f.replace(/ powered by .*$/, ''));
// Capitalised words that can sit before a house on the page without being part of its name (tags are stripped to spaces).
const BEFORE_HOUSE_RE = /^(?:The|At|In|Venue|Tickets|Where|Location|Address|Theatre|January|February|March|April|May|June|July|August|September|October|November|December) $/;
function articleNamesOwnHouse(show, pageDate, text, railRe) {
  const end = String(text || '').search(railRe);
  // Nothing dated before the first performance: a booking notice prints the address too.
  if (end < 0 || !publishedInRun(show, pageDate) || toDateMs(pageDate) < Date.parse(show.previewsStartDate || show.openingDate || '')) return false;
  const article = foldDiacritics(String(text).slice(0, end)).replace(/\bSt\. /g, 'St ').replace(/\s+/g, ' ');
  const titleEnd = foldDiacritics(String(show.title || '')).trim().split(/\s+/).pop();
  return ownHouseForms(show).filter((f) => f.split(/\s+/).length >= 2).some((f) => {
    const words = f.split(/\s+/).map((w) => (/^theat(?:re|er)$/.test(w) ? 'theat(?:re|er)' : escapeRegex(w)).replace(/s$/, "['\u2019]?s"));
    const at = new RegExp(`(\\S+ )?\\b${words.join('[^A-Za-z0-9]+')}\\b`, 'gi');
    return [...article.matchAll(at)].some((m) => (!/^[A-Z][\w'\u2019]* $/.test(m[1] || '') || BEFORE_HOUSE_RE.test(m[1]) || m[1].trim() === titleEnd)
      && ADDRESS_AFTER_RE.test(article.slice(m.index + m[0].length, m.index + m[0].length + 120)));
  });
}

function headlineIsTitle(headline, show) {
  const norm = hyphenSpaced(show && show.title);
  const h = hyphenSpaced(String(headline || '').replace(/[_/]+/g, ' '));
  return !!norm && !!h && (h === norm || h === `review ${norm}` || h === `${norm} review`);
}

// The poller FILES whatever matches, so a venue credit also needs the item to call
// itself a review: "Soon to open at St. Luke's Theatre" is news, not a review.
const REVIEW_WORD_RE = /\b(review|reviews|reviewed)\b/i;

function namesShowVenue(combined, rawText, show, nowMs = Date.now()) {
  if (creditNames(show, nowMs).length > 0) return false;
  if (!REVIEW_WORD_RE.test(`${rawText || ''} ${combined}`)) return false;
  const forms = venueForms(show);
  if (!forms.length) return false;
  const hay = ` ${combined} |${openedHay(rawText)}`; // BRO-9078: "Review: Fish (Royal Court Theatre)"
  const norm = forms.find((f) => hay.includes(` ${f} `));
  if (!norm) return false;
  if (norm !== forms[0]) return true; // a house or stage form: always two or more words, see venueForms
  const tokens = norm.split(/\s+/);
  if (tokens.length === 1 && norm.length < 6) {
    const stored = String(show.venue).trim();
    return new RegExp(`(^|[^A-Za-z0-9])${escapeRegex(stored)}($|[^A-Za-z0-9])`).test(String(rawText || ''));
  }
  return true;
}

// BRO-7821: The Reviews Hub titles every review "<Show> – <Venue>, <City>" and carries no
// "review" word, so a credit-less short title (Nero, 4 letters) at its own venue never passed
// namesShowVenue's review-word rule and waited for a sweep. The headline shape itself (the
// whole title, a dash, then this show's own house) is what a review of this production looks
// like; news reads "X announced for Y". Needs the run window too, like headlineIsTitle.
const HEADLINE_NEWS_TAIL_RE = /\b(?:extend[sed]*|announce[sd]?|interview|tickets?|trailer|photos?|cast|casting|news|win[s]?|returns?|transfer[s]?|first look|cancel(?:led|s)?|postpone[sd]?|on sale|sold out|sells out|opens|to open)\b/i;
// BRO-8743: `loose` lets the headline's title differ from the stored one only by a plural "s" on a
// word ("Fly, You Fool" for Fly You Fools: The Recs, 2026-11-29). Punctuation already folds away.
function titleTokensLooselyEqual(a, b) {
  const x = a.split(/\s+/).filter(Boolean);
  const y = b.split(/\s+/).filter(Boolean);
  if (x.length !== y.length || x.length < 2) return false;
  const stem = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);
  return x.every((w, i) => w === y[i] || stem(w) === stem(y[i]));
}
// BRO-7401 / BRO-8126: `labelled` reads the "Review: <Title>, <House>" headline Everything Theatre and BroadwayWorld put on
// every London review ("Review: Orlando: A Pornobiography, New Diorama", "Review: GOBLIN, Park Theatre"), also with
// "Starring ..." between or instead of the house. Stricter than the dash form: the title is a whole title form and the rest is
// exactly this show's house (a final "Theatre" or "London" may be missing or added), so "Lyceum Theatre Sheffield" and
// another house are no proof. With no house, two or more names after "Starring" are needed, each a credit on file.
const REVIEW_LABEL_RE = /^\s*(?:bww\s+)?(?:theat(?:re|er)\s+)?review\s*:\s*/i;
const HEADLINE_SEP_RE = /\s*,\s+|\s+at\s+|\s+[-‐‑‒–—]\s+/gi;
function cutsAfterSeparators(text) {
  return [...text.matchAll(HEADLINE_SEP_RE)].map((m) => [text.slice(0, m.index), text.slice(m.index + m[0].length)]);
}
const HOUSE_FILLER = new Set(['the', 'of', 'at', 'and', 'london', 'west', 'end', 'new', 'old', 'royal', 'city', 'off', 'broadway']);
// Other names BroadwayWorld gives a house as we file it: Southwark Playhouse by its two sites, the Barbican by its theatre.
const HOUSE_SITES = { 'southwark playhouse': ['southwark playhouse elephant', 'southwark playhouse borough'], 'barbican centre': ['barbican theatre', 'barbican'] };
// Houses a critic may name for this show: its own, the building its stage is in ("National Theatre" for the Dorfman), or a stage of its building.
function headlineHouses(show, houses) {
  const { parentBuildingOf, stagesOfBuilding } = require('./venue-aliases');
  const market = show.market || show.category;
  const parent = parentBuildingOf(show.venue, market);
  const all = [...houses, hyphenSpaced(show.venue || ''), ...[...(parent ? parent.parentNames : []), ...stagesOfBuilding(show.venue, market)].map(hyphenSpaced)].filter(Boolean);
  return [...new Set(all.flatMap((h) => [h, ...(HOUSE_SITES[h] || [])]))];
}
function sameHouseExactly(phrase, forms) {
  const bare = (x) => oneTheatreSpelling(x).replace(/ london$/, '');
  const short = (x) => x.replace(/ theatre$/, '');
  const a = bare(hyphenSpaced(phrase));
  // BRO-8126: "ExCel London" is the house's whole name; without its "london" the one short word left ("excel") proves nothing.
  const whole = oneTheatreSpelling(hyphenSpaced(phrase));
  if (whole.split(/\s+/).length >= 2 && whole.split(/\s+/).some((w) => w !== 'london' && !HOUSE_FILLER.has(w) && !GENERIC_VENUE_WORDS.has(w))
    && forms.map(oneTheatreSpelling).includes(whole)) return true;
  return forms.map(bare).some((f) => {
    if (a === f) return f.split(/\s+/).length >= 2 || (f.length >= 6 && !HOUSE_FILLER.has(f) && !GENERIC_VENUE_WORDS.has(f));
    const s = short(a);
    return s === short(f) && s.split(/\s+/).length >= 2 && s.split(/\s+/).some((w) => !HOUSE_FILLER.has(w) && !GENERIC_VENUE_WORDS.has(w));
  });
}
function labelledHeadlineProves(headline, show, ownHouses) {
  const text = decodeEntities(String(headline || '')).replace(RATING_GLYPHS_RE, ' ').trim();
  if (!REVIEW_LABEL_RE.test(text)) return false;
  const body = text.replace(REVIEW_LABEL_RE, '').trim();
  const titles = titleForms(show);
  const credits = creditNames(show);
  const houses = headlineHouses(show, ownHouses);
  return cutsAfterSeparators(body).some(([lead, rest]) => {
    if (!titles.includes(hyphenSpaced(lead.replace(/[_/]+/g, ' '))) || HEADLINE_NEWS_TAIL_RE.test(rest)) return false;
    if (sameHouseExactly(rest, houses)) return true;
    if (!/^starring\b/i.test(rest)) return false;
    if (cutsAfterSeparators(rest).some(([, tail]) => sameHouseExactly(tail, houses))) return true;
    const names = rest.replace(/^starring\s+/i, '').split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean);
    return names.length >= 2 && names.every((part) => credits.includes(hyphenSpaced(part)));
  });
}
// BRO-8695: a recorded rename is the same house ("“Rent” at the Tom Stoppard Theatre", filed as the Duke of York's).
function houseFormsWithRenames(show) {
  return [...new Set([...venueForms(show), ...require('./venue-aliases').unambiguousVenueNames(show.venue, show.market || show.category).map(hyphenSpaced)])];
}
function headlineIsTitleAtVenue(headline, show, { loose = false, labelled = false } = {}) {
  const houses = () => houseFormsWithRenames(show);
  if (labelled) return labelledHeadlineProves(headline, show, houses());
  // BRO-8944: Plays International headlines a review `“Lear” at the Yard Theatre`: the title in quotes, then
  // " at <house>". No dash and no "review" word, so a 4-letter credit-less title (Lear) never matched. The
  // quotes are what mark the title as the whole title; the rest keeps the dash form's rules. Each form is
  // checked on its own: "“Lear” at the Yard Theatre – London" also fits the dash form with a wrong split.
  const text = String(headline || '').trim();
  // BRO-7821: the dash may sit flush against the title ("Nero- Southwark Playhouse Elephant, London",
  // The Reviews Hub 2026-11-08); it still needs a space after it, so "Spider-Man" never splits.
  const forms = [
    text.match(/^(.+?)\s*[-‐‑‒–—]\s+(.+)$/),
    text.match(/^“([^”]+)”\s+at\s+(.+)$/i) || text.match(/^"([^"]+)"\s+at\s+(.+)$/i) || text.match(/^‘([^’]+)’\s+at\s+(.+)$/i),
  ].filter(Boolean);
  const norm = hyphenSpaced(show && show.title);
  if (!norm) return false;
  return forms.some((m) => {
    const lead = hyphenSpaced(m[1].replace(/[_/]+/g, ' '));
    if (lead !== norm && !(loose && titleTokensLooselyEqual(lead, norm))) return false;
    // After the house only a city may follow ("..., London"): ":" / "|" / "(" tails and news words
    // ("extends run", "cast announced", "interview", "tickets") are not a review headline.
    if (/[:|(]/.test(m[2]) || HEADLINE_NEWS_TAIL_RE.test(m[2])) return false;
    const rest = ` ${hyphenSpaced(m[2].replace(/[_/]+/g, ' '))} `;
    return houses().some((f) => {
      // Short or one-word houses keep namesShowVenue's strictness: not a loose lowercase phrase.
      if (f.split(/\s+/).length < 2 && f.length < 6) return false;
      if (!rest.startsWith(` ${f} `)) return false;
      return rest.slice(f.length + 2).trim().split(/\s+/).filter(Boolean).length <= 2;
    });
  });
}

/**
 * PURE (BRO-8952). Does the article's URL slug read exactly "<this show's title> [at] <its own house> review" (or "<title> review [at]
 * <house>")? A sitemap item has no headline at all, so venueHeadlineMatches had nothing to read: the Evening Standard's Speculations
 * review (2026-11-05, .../speculations-at-marylebone-theatre-review-b1303733.html) is on no list but the 24h sitemap, and shows.json
 * kept the show "announced" and undated until after the item had left it.
 * This only NOMINATES a show for the page check (CLAUDE.md section 3: a URL proves nothing). No free words are allowed anywhere: "film review",
 * "review revisited" and "review 2019" are other pieces. Only a house's known sites (HOUSE_SITES) may lengthen its name.
 */
function slugIsTitleAtVenueReview(url, show) {
  let last;
  try { last = decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || ''); } catch { return false; }
  const words = hyphenSpaced(last.replace(/\.(?:html?|php|aspx?)$/i, '').replace(/_/g, ' ')).split(/\s+/).filter(Boolean);
  const id = words[words.length - 1] || '';
  if (/^[a-z]?\d{4,}$/.test(id) && !/^(?:19|20)\d{2}$/.test(id)) words.pop(); // article id (b1303733, 1858817), never a year
  const title = hyphenSpaced(show && show.title);
  if (!title) return false;
  // BRO-9179: outlets leave the creator off a possessive title ("cinderella-sadlers-wells-review" is Matthew Bourne's Cinderella).
  // The house must still be this show's own, so another house's plain Cinderella never fits.
  const creator = creatorPossessiveForm(show);
  // Slugs join or split at an apostrophe ("the-king-s-ransom", "the-kings-ransom"): compare whole words run together.
  const after = (from, phrase) => {
    const want = phrase.replace(/\s+/g, '');
    let run = '';
    for (let i = from; i < words.length && run.length < want.length; i++) { run += words[i]; if (run === want) return i + 1; }
    return -1;
  };
  let i = after(0, title);
  if (i < 0 && creator) i = after(0, creator.rest);
  if (i < 0) return false;
  const reviewFirst = words[i] === 'review';
  if (reviewFirst) i++;
  if (words[i] === 'at') i++;
  const own = [...venueForms(show), ...require('./venue-aliases').unambiguousVenueNames(show.venue, show.market || show.category).map(hyphenSpaced)];
  return headlineHouses(show, own).some((f) => {
    if (f.split(/\s+/).length < 2 && f.length < 6) return false; // same strictness as headlineIsTitleAtVenue
    let end = after(i, f);
    if (end < 0 && words[i] === 'the') end = after(i + 1, f);
    if (end < 0) return false;
    // "Sadler's Wells Theatre" is our "Sadler's Wells" (BRO-9179: The Upcoming's Cinderella); same allowance as sameHouseExactly.
    if (/^theat(?:re|er)$/.test(words[end] || '') && f.split(/\s+/).length >= 2 && !/ theat(?:re|er)$/.test(f)) end++;
    return words.slice(end).join(' ') === (reviewFirst ? '' : 'review');
  });
}

/**
 * The one show an item's slug nominates for a page check, or null. `pageDateOk` is the date rule the page's OWN publish date
 * must pass: a sitemap's <lastmod> is when the article was last saved, so an old review saved again looks new.
 */
function slugReviewNominee(url, shows, { allShows = shows, nowMs = Date.now() } = {}) {
  const hits = (shows || []).filter((show) => show && slugIsTitleAtVenueReview(url, show));
  if (hits.length !== 1) return null;
  return { show: hits[0], needsPageDate: true, pageDateOk: (d) => venueMatchDateOk(hits[0], d, { allShows, nowMs, exact: true }) };
}

// BRO-8743: last-resort match for an item no title rule matched, read from the "<Show> – <Venue>"
// headline The Recs (and The Reviews Hub) put on every review. Two first-pass misses:
//  - Speculations (Marylebone Theatre, 2026-11-05) was still status "announced" with no dates when the
//    review ran, so it was in no match pool at all. An announced show joins here, and only here, when the
//    headline names its exact title AND its own house: that is a review of a running production.
//  - Fly You Fools (Southwark Playhouse, 2026-11-29) was headlined "Fly, You Fool": `loose` title equality.
// A running show still needs the run window; an announced show with dates needs it too. The result is
// used only when exactly one show qualifies, so a house running two near-titled shows files nothing.
const UNDATED_ANNOUNCED_MAX_AGE_DAYS = 14;
const REVIEW_SIGNAL_RE = /[★☆]|\breview(?:s|ed)?\b|\b[1-5]\s*(?:\/|out of)\s*5\b|\bstars?\b/i;
function venueHeadlineMatches(headline, shows, publishDate, { allShows = shows, nowMs = Date.now() } = {}) {
  if (!headline || Number.isNaN(toDateMs(publishDate))) return [];
  const hits = (shows || []).filter((show) => {
    if (!show) return false;
    const announced = show.status === 'announced';
    if (!headlineIsTitleAtVenue(headline, show, { loose: !announced })) return false;
    // An undated announced row: the headline must read as a review.
    if (announced && !show.previewsStartDate && !show.openingDate && !REVIEW_SIGNAL_RE.test(String(headline))) return false;
    return venueMatchDateOk(show, publishDate, { allShows, nowMs, exact: headlineIsTitleAtVenue(headline, show) });
  });
  return hits.length === 1 ? hits : [];
}
/** The date half of a title-and-house match. `exact`: the title was the show's exact one, not the loose plural form. */
function venueMatchDateOk(show, publishDate, { allShows = [], nowMs = Date.now(), exact = false } = {}) {
  const pub = toDateMs(publishDate);
  if (Number.isNaN(pub)) return false;
  const announced = show.status === 'announced';
  // BRO-8695: a running show named by its exact title and own house is reviewed all through its run (Rent, 23 days
  // after opening); only the loose title form keeps the press-weeks tail.
  // A closed show with no closing date keeps the tail too: its run would never end.
  if (!announced || show.previewsStartDate || show.openingDate) {
    if (publishedInRunWindow(show, publishDate)) return true;
    const closing = toDateMs(show.closingDate);
    return !announced && exact && pastLookbackDateOk(show, publishDate)
      && (Number.isNaN(closing) ? show.status !== 'closed' : pub <= closing + RUN_TAIL_DAYS * DAY_MS);
  }
  // Undated announced row: nothing pins the item to THIS production, so ask for more. The item must be recent, and no
  // other row (any status, a closed earlier run included) may carry the same title at the same house (a return
  // engagement would take its reviews).
  if (pub < nowMs - UNDATED_ANNOUNCED_MAX_AGE_DAYS * DAY_MS || pub > nowMs + 2 * DAY_MS) return false;
  const norm = hyphenSpaced(show.title);
  return !(allShows || []).some((o) => o && o !== show && o.id !== show.id
    && hyphenSpaced(o.title) === norm && sharesVenueForm(o, show));
}

// BRO-8743: one item matching several productions of ONE title (the Broadway "It's a Wonderful Life: A Live Radio
// Play" and two regional companies of it) files under all of them unless the item says which. A headline or slug
// that names a market ("(Broadway review)", "/off-broadway-review/", "West End") keeps only that market's
// productions. Different titles (a roundup), or no market word, or no production in the named market: unchanged.
// The market word must head a "<market> review" phrase ("(Broadway review)", "/off-broadway-review/"): a bare
// word can be part of the title (Broadway Bound) or a regional review's "heading to Broadway".
const MARKET_WORDS = [
  { re: /\boff[\s-]+broadway[\s-]+review/i, ok: (s) => s.category === 'off-broadway' },
  { re: /(?<!off[\s-]{1,3})\bbroadway[\s-]+review/i, ok: (s) => require('./venue-classification').isBroadwayCategory(s) },
  { re: /\bwest[\s-]+end[\s-]+review/i, ok: (s) => s.market === 'west-end' || s.category === 'west-end' || s.category === 'off-west-end' },
];
/** BRO-9494: "'<Title>' Off-Broadway review ...": the headline opens with this show's title, then its own market and "review". */
function headlineIsMarketReview(headline, show) {
  const text = decodeEntities(String(headline || '')).replace(/[\u2010-\u2015]/g, '-').trim();
  const hits = MARKET_WORDS.map((m) => ({ m, hit: m.re.exec(text) })).filter((x) => x.hit);
  if (!show || hits.length !== 1 || !hits[0].m.ok(show)) return false;
  return titleForms(show).includes(hyphenSpaced(text.slice(0, hits[0].hit.index).replace(/[_/]+/g, ' ')));
}
/**
 * BRO-8618: "Review: <Title> at <House>" or WhatsOnStage's "<Title> at <House> – review": the headline calls itself a review
 * and names this show's whole title at this show's house. The house may be worded loosely ("The Vaults" for our "The Vaults
 * Theatre"), so the caller must still prove the production on the page; the page alone is not enough, since a review of
 * the title elsewhere can name one of our cast ("Cranford at The Lowry").
 */
const HOUSE_OPTIONAL_WORDS = new Set(['the', 'at', 'of', 'and', 'london', 'theatre', 'theater', 'theatres', 'theaters']);
function houseNameWords(phrase) {
  // Only words an outlet drops freely. "Old"/"New" (Old Vic, New Vic) and "Studio"/"Hall" (Hackney Empire Studio) name another stage (BRO-10421).
  const words = [...new Set(hyphenSpaced(phrase).split(/\s+/).filter((w) => w.length >= 2 && !HOUSE_OPTIONAL_WORDS.has(w)))].sort();
  return words.some((w) => !HOUSE_FILLER.has(w) && !GENERIC_VENUE_WORDS.has(w) && !PLACE_WORDS.has(w)) ? words.join(' ') : '';
}
function headlineIsLabelledReview(headline, show) {
  const text = decodeEntities(String(headline || '')).replace(RATING_GLYPHS_RE, ' ').trim();
  const body = text.replace(REVIEW_LABEL_RE, '').replace(/\s+[-‐‑‒–—]\s+review\s*$/i, '');
  if (!show || body === text) return false;
  return cutsAfterSeparators(body).some((cut) => isTitleAndHouse(cut, show));
}
/** [title, house] as an outlet printed them: this show's whole title and this show's own house. */
function isTitleAndHouse([lead, rest], show) {
  // Title matching drops brackets, and "Dick Whittington and His Cat (Adult Version)" is not the family panto at the same house.
  if (/[([]/.test(lead) && !/[([]/.test(show.title || '')) return false;
  if (!titleForms(show).includes(hyphenSpaced(lead.replace(/[_/]+/g, ' '))) || HEADLINE_NEWS_TAIL_RE.test(rest)) return false;
  const houses = headlineHouses(show, houseFormsWithRenames(show));
  // Every naming word must agree, not just one: "Soho Theatre Walthamstow" is not Soho Theatre.
  return sameHouseExactly(rest, houses)
    || (houseNameWords(rest) !== '' && houses.some((h) => houseNameWords(h) === houseNameWords(rest)));
}
/**
 * BRO-10421: the other ways a UK outlet prints title and house on a review, none of which starts with "Review:".
 *   The Arts Desk:          "A Christmas Carol, Old Vic review - Giles Terera is a sensational Scrooge ..."
 *   The Spy in the Stalls:  "JACK AND THE BEANSTALK ★★★★ Hackney Empire"
 *   British Theatre Guide:  headline "Cinderella"; the feed's description is "Theatre review of Cinderella (Joel Horwood)
 *                           from <company> at Lyric Hammersmith Theatre - reviewer: Simon Sladen"
 * Title and house must both be this show's, whole: pantos share a title, so the house is what tells them apart. Like
 * headlineIsLabelledReview it only earns a page read; the page must still prove the production.
 */
function itemIsTitleHouseReview({ headline, description }, show) {
  if (!show) return false;
  const text = decodeEntities(String(headline || '')).trim();
  const cuts = [];
  const beforeReview = text.match(/^(.+?)\s+review(?:\s*[-‐‑‒–—:]\s|\s*$)/i);
  if (beforeReview) cuts.push(...cutsAfterSeparators(beforeReview[1].replace(RATING_GLYPHS_RE, ' ')));
  const aroundStars = text.split(RATING_GLYPHS_RE).map((x) => x.trim()).filter(Boolean);
  if (aroundStars.length === 2) cuts.push(aroundStars);
  const credit = decodeEntities(String(description || '')).trim().match(/^theatre review of (.+) - reviewer: \S.*$/i);
  const afterTitle = credit && text && credit[1].toLowerCase().startsWith(text.toLowerCase()) ? credit[1].slice(text.length) : '';
  // The house is whatever follows an " at " up to the end; the company ("from Lyric Hammersmith Theatre at ...") never counts.
  // Between title and company only the writers' bracket may stand: anything else ("- The Adults Only Panto", a second bracket) is another title.
  const writers = afterTitle.match(/^\s*(?:\(([^()]*)\)\s*)?from\s/i);
  if (writers && !/\b(?:adults?|version|edition|panto|only|relaxed|schools?)\b/i.test(writers[1] || '')) {
    for (const m of afterTitle.matchAll(/\s+at\s+/gi)) cuts.push([text, afterTitle.slice(m.index + m[0].length)]);
  }
  return cuts.some((cut) => isTitleAndHouse(cut, show));
}
function preferNamedMarket(shows, headline, urlSlug) {
  if (!Array.isArray(shows) || shows.length < 2) return shows;
  const titles = new Set(shows.map((s) => hyphenSpaced(String(s.title || '').replace(/[_/]+/g, ' '))));
  if (titles.size !== 1) return shows;
  const text = `${decodeEntities(String(headline || ''))} ${String(urlSlug || '').replace(/[-_/.]+/g, ' ')}`.replace(/[\u2010-\u2015]/g, '-');
  const named = MARKET_WORDS.filter((m) => m.re.test(text));
  if (named.length !== 1) return shows;
  const kept = shows.filter(named[0].ok);
  return kept.length ? kept : shows;
}

// BRO-8742: one item matched same-titled productions in different markets ("A View from the Bridge" at La MaMa
// and at Chicago's Chopin Theatre) and names neither city. Keep the productions in markets the outlet reviews:
// 3+ of its reviews, or 2%+ of its history, in that market (regional shows count per city). Outlets with under
// minReviews reviews, a set where every or no production is home, or differing titles: unchanged.
// counts: outletHomeMarketCounts(reviews, shows). Never drops a sole match. An item naming the city of a production
// it would drop ("London Dispatch: ... Romeo and Juliet" from a New York outlet) keeps every match.
function homeMarketKey(show) {
  const m = (show && show.market) || 'unknown';
  return m === 'regional' ? `regional:${(show && show.city) || ''}` : m;
}
function outletHomeMarketCounts(reviews = [], shows = []) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const counts = new Map();
  for (const r of reviews) {
    if (!r || !r.outletId) continue;
    const key = homeMarketKey(byId.get(r.showId));
    const c = counts.get(r.outletId) || { total: 0 };
    c.total++;
    c[key] = (c[key] || 0) + 1;
    counts.set(r.outletId, c);
  }
  return counts;
}
function itemNamesPlaceOf(show, text) {
  const m = show && show.market;
  if (m === 'west-end') return /\b(london|west[\s-]+end)\b/i.test(text);
  if (m === 'broadway') return /\b(new[\s-]+york|nyc|manhattan|off[\s-]+broadway|on[\s-]+broadway|broadway[\s-]+review)\b/i.test(text); // not a bare "Broadway" ("Broadway in Chicago")
  const city = String((show && show.city) || '').replace(/-[a-z]{2}$/i, '').replace(/-/g, ' ').trim();
  return city.length >= 3 && new RegExp(`\\b${city.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text.replace(/[-_/.]+/g, ' '));
}
function preferOutletHomeMarket(shows, outletId, counts, { minReviews = 20, text = '' } = {}) {
  if (!Array.isArray(shows) || shows.length < 2) return shows;
  const titles = new Set(shows.map((s) => hyphenSpaced(String(s.title || '').replace(/[_/]+/g, ' '))));
  if (titles.size !== 1) return shows;
  const c = counts && counts.get(outletId);
  if (!c || c.total < minReviews) return shows;
  const home = (s) => { const n = c[homeMarketKey(s)] || 0; return n >= 3 || n / c.total >= 0.02; };
  const kept = shows.filter(home);
  if (!kept.length || kept.length === shows.length) return shows;
  const named = decodeEntities(String(text || '')).replace(/[-_/.]+/g, ' ');
  return shows.some((s) => !kept.includes(s) && itemNamesPlaceOf(s, named)) ? shows : kept;
}

// BRO-8640: a headline or slug that names one production's house says which production it reviews.
// Liam O'Dell's "lear-review-the-yard-theatre-london-...-king-lear-..." matched the Yard's Lear AND the
// Sheffield Crucible King Lear by title; filed under both, the Crucible stub claimed the URL first and the
// cross-show ownership guard then refused the Yard (and The Telegraph's Yard review went the same way).
// Rules: (1) a matched show whose own house the item names wins over the matched shows of a RELATED title
// (one title the whole words of the other: "Lear" / "King Lear"); unrelated titles (a roundup naming one
// house) are untouched. (2) none named, but the item names the house of another production of a matched
// title (allShows, not long closed, not the same building), it is that production's item: nothing matches.
// Only multi-word house forms count ("Yard Theatre", not "Yard"). No house named: unchanged.
// Generic lead words never make two houses one building ("Theatre Royal Bath" / "Theatre Royal York").
const HOUSE_LEAD_GENERIC = new Set(['theatre', 'theater', 'royal', 'national', 'grand', 'playhouse', 'opera', 'city', 'arts', 'centre', 'center', 'studio', 'studios', 'little', 'new', 'old', 'park', 'west', 'east', 'north', 'south']);
const RIVAL_CLOSED_GRACE_MS = 60 * 24 * 60 * 60 * 1000;
function relatedTitles(a, b) {
  const x = ` ${hyphenSpaced(a)} `, y = ` ${hyphenSpaced(b)} `;
  return x.trim() !== '' && y.trim() !== '' && (x.includes(y) || y.includes(x));
}
// The headline or slug names this show's own house (a multi-word venue form: "Hackney Empire", not "Yard").
function itemHay(headline, urlSlug) {
  return openedHay(`${decodeEntities(String(headline || ''))} ${String(urlSlug || '').replace(/[-_/.]+/g, ' ')}`);
}
function itemNamesShowHouse(show, headline, urlSlug, hay = itemHay(headline, urlSlug)) {
  return venueForms(show).some((f) => f.split(/\s+/).length >= 2 && hay.includes(` ${f} `));
}

// BRO-8216: a "<Title> at <House> Review" headline names the house of the production it reviews, even when that
// house has no shows.json row. Theatre & Tonic reviewed four Jack and the Beanstalk pantos (Hackney Empire,
// Theatre Royal Nottingham, Mercury Theatre Colchester, Greenwich Theatre) in one week; all four matched our Hackney
// show by title, took turns in its one theatreandtonic slot, and the Hackney review was overwritten (2026-12-04
// 14:42 and 19:18 window runs), so the sweep found it later. Rule (3) below: when the headline is this show's title
// followed by "at <house>", and no distinctive word of that house is in the show's venue (or a recorded former
// name), the item is another production's. The house is the phrase up to its first house word ("Old Vic",
// "Hackney Empire"), or "Theatre Royal <Town>". Generic house words never decide it, and a house with no
// distinctive word ("at the London Palladium") or no house word ("at The Yard") leaves the match unchanged.
// London shows only: US headlines name the producing company as often as the building ("at Roundabout
// Theatre", "at Porchlight Music Theatre"), which a 8,053-slug backtest showed would drop real reviews.
const AT_HOUSE_WORD_RE = /^(?:theatre|theater|empire|playhouse|hall|studios?|palladium|coliseum|hippodrome|centre|center|pavilion|lyceum|vic|opera|rep)$/;
const AT_HOUSE_GENERIC = new Set(['the', 'a', 'of', 'and', 'at', 'on', 'in', 'theatre', 'theater', 'theatres', 'royal', 'empire', 'playhouse',
  'hall', 'music', 'studio', 'studios', 'house', 'main', 'opera', 'arts', 'art', 'centre', 'center', 'london', 'londons', 'new', 'old', 'grand',
  'city', 'national', 'palladium', 'coliseum', 'hippodrome', 'pavilion', 'lyceum', 'vic', 'rep', 'space', 'stage', 'company', 'uk', 'tour', 'west', 'end', 'wests']);
// Words too common across houses to say two names are one building ("Theatre Royal", "Empire").
const AT_KEEP_IGNORED = new Set(['the', 'and', 'theatre', 'theater', 'theatres', 'royal', 'empire', 'playhouse', 'hall', 'music', 'studio',
  'studios', 'house', 'main', 'centre', 'center', 'arts', 'art', 'stage', 'space', 'company', 'london', 'londons', 'new', 'city', 'west', 'end', 'tour', 'review']);
const stemWord = (w) => w.replace(/s$/, '');
const distinctHouseWords = (text) => text.split(/\s+/).filter((w) => w.length >= 3 && !/\d/.test(w) && !AT_HOUSE_GENERIC.has(w)).map(stemWord);
// Words of every name the show's house goes by: the venue as written (stage in brackets kept), recorded
// renames (Duke of York's / Tom Stoppard), the building a stage is in (The Maria / Young Vic), and the stages
// of a building (Shakespeare's Globe / Sam Wanamaker Playhouse).
function venueWordsOf(show) {
  const va = require('./venue-aliases');
  const venue = show.venue, market = show.market || show.category;
  const parent = va.parentBuildingOf(venue, market);
  const names = [venue, ...va.otherVenueNames(venue, market), ...(parent ? parent.parentNames : []), ...va.stagesOfBuilding(venue, market),
    // A transfer's earlier houses and a tour's stops are this production too (review finding on BRO-8216).
    ...(Array.isArray(show.priorRuns) ? show.priorRuns : []).map((r) => r && r.venue), ...(Array.isArray(show.tourLegs) ? show.tourLegs : []).map((r) => r && r.venue)];
  const fold = (n) => foldDiacritics(String(n || '')).toLowerCase().replace(/['‘’]/g, '').replace(/[^a-z0-9]+/g, ' ');
  return new Set(names.flatMap((n) => fold(n).split(/\s+/)).filter(Boolean).map(stemWord));
}
// The house an "at ..." phrase names: its words up to the last house word in the next five ("Hackney Empire",
// "Young Vic Maria Theatre"), or "Theatre Royal <Town>". null when no house word follows.
function atHousePhrase(rest) {
  // BRO-7821: a leading "review" word is the headline's label, not part of the house: "– review: Theatre Royal
  // Stratford East" made the house "review theatre", whose only distinctive word ("review") vetoed the show's own house.
  // After a stripped label the house must start the phrase (house word within four words, as in "Duke of York's
  // Theatre", or "Theatre Royal ..."): "– review: Kelsey Grammer English National Opera" names people, not a house.
  const unlabelled = ` ${rest}`.replace(/^(?:\s+(?:review|reviews|reviewed))+(?=\s|$)/, '');
  const labelled = unlabelled.length !== rest.length + 1;
  const words = unlabelled.split(/\s(?:review|reviews|reviewed)(?:\s|$)/)[0].trim().split(/\s+/).filter((w) => w && w !== 'the').slice(0, 5);
  let i = -1;
  words.forEach((w, k) => { if (AT_HOUSE_WORD_RE.test(w)) i = k; });
  // "and" joins titles in a roundup ("Taken at Midnight and The Ruling Class"), never a house name.
  if (i < 0 || words.slice(0, i + 1).includes('and')) return null;
  if (labelled && i > 3 && !(words[0] === 'theatre' && words[1] === 'royal')) return null;
  if (words[0] === 'theatre' && words[1] === 'royal') return words.slice(0, Math.max(3, i + 1)).join(' ');
  return words.slice(0, i + 1).join(' ');
}
const RATING_GLYPHS_RE = /[\u2605\u2606\u2729-\u2730\u00bd\u2b50]+/g;
// BRO-9743: The Reviews Hub uses "<Title> - <House>, <Town>" listings, including
// houses with no theatre word (The Lowry, Social 63 Humber Street). Only trust
// that publisher's format: other outlets use title-cased descriptive subtitles.
// Apply it in every market, keeping the title exact and requiring named parts.
// The looser "at <company>" rule below still applies only to London shows.
function listingHeadlineHouse(show, headline, outletId) {
  if (outletId !== 'thereviewshub') return '';
  // A tour's stored venue can be its first stop, not the house this review names.
  if (show.category === 'tour' || show.market === 'tour' || require('./market-label').isUkTourVenue(show.venue)) return '';
  const parts = decodeEntities(String(headline)).replace(RATING_GLYPHS_RE, ' ').split(/\s+[-\u2013\u2014]\s+/);
  if (parts.length !== 2) return '';
  const stripLabel = (s) => s.replace(/^\s*reviews?\s*:\s*/i, '').replace(/\s+review\s*$/i, '').trim();
  if (!titleForms(show).includes(hyphenSpaced(stripLabel(parts[0])))) return '';
  const places = stripLabel(parts[1]).split(',').map((s) => s.trim());
  if (places.length < 2 || places.some((s) => !s || !s.split(/\s+/).every((w) =>
    /^[\p{Lu}\d]/u.test(w) || /^(?:the|of|and|at|in|on|upon|under|de|la|le|du|&)$/.test(w)))) return '';
  return hyphenSpaced(places[0]);
}
/**
 * BRO-9078: "Fish (Kiln Theatre)" puts the house in brackets; read it as "Fish at Kiln Theatre". Only when the whole
 * bracket is a known London house: a company ("(English National Opera)"), an origin note ("(direct from the Young
 * Vic)") or a subtitle stays deleted by normalizeTitle, as before. Nothing is opened when the headline names the
 * show's own house, so "(Young Vic) – Adelphi Theatre" keeps the Adelphi run.
 */
function openHouseBrackets(show, headline) {
  if (!headline.includes('(') || itemNamesShowHouse(show, headline, '')) return headline;
  const vc = require('./venue-classification');
  return headline.replace(/\s*\(([^()]*)\)/g, (whole, inner) => {
    const v = inner.trim().replace(/\blyttlelton\b/i, 'Lyttelton'); // All That Dazzles' spelling
    return vc.isWestEndVenue(v) || vc.isOffWestEndProducingHouse(v) ? ` at ${v} ` : whole;
  });
}
function headlineNamesOtherHouse(show, headline, { outletId = null } = {}) {
  if (!show || !headline || !venuePhrase(show)) return false;
  const mine = venueWordsOf(show);
  const listedHouse = listingHeadlineHouse(show, headline, outletId);
  if (listedHouse) {
    const words = listedHouse.split(/\s+/).filter((w) => w.length >= 3 && !/\d/.test(w) && !AT_KEEP_IGNORED.has(w)).map(stemWord);
    if (words.length && !words.some((w) => mine.has(w))) return true;
  }
  if (!require('./venue-classification').isLondonMarket(show.category)) return false;
  // A spaced dash separates title and house like "at" does: The Reviews Hub's "<Show> – <House>, <Town>".
  // BRO-8820: a star rating glued between title and house ("PEMBERLEY★★★★Park Theatre", a WordPress RSS title
  // with its markup stripped) is a word break, or the house's first word sticks to the title's last.
  const hay = ` ${hyphenSpaced(openHouseBrackets(show, decodeEntities(String(headline))).replace(RATING_GLYPHS_RE, ' ').replace(/\s[-\u2013\u2014]\s/g, ' at '))} `;
  for (const f of titleForms(show)) {
    const at = hay.indexOf(` ${f} `);
    if (at < 0) continue;
    // "<Title> at <house>", or a subtitle of up to five words between ("Cinderella: A Fairytale at Bristol Old
    // Vic", "Cinderella – An Immersive Pantomime Experience – East Riddlesden Hall"): the first "at" a house follows.
    const words = hay.slice(at + f.length + 2).trim().split(/\s+/);
    for (let k = 0; k <= 5 && k < words.length; k++) {
      if (words[k] !== 'at') continue;
      if (words.slice(0, k).some((w) => /^review/.test(w))) break;
      const rest = words.slice(k + 1).join(' ');
      const house = atHousePhrase(rest);
      if (!house) continue;
      const distinct = distinctHouseWords(house);
      // Any word of ours anywhere after "at" keeps it: "Sam Wanamaker Playhouse at Shakespeare's Globe", and
      // "National Theatre" for a Lyttelton show (only words every house shares are ignored here).
      const ours = house.split(/\s+/).filter((w) => w.length >= 3 && !/\d/.test(w) && !AT_KEEP_IGNORED.has(w)).map(stemWord);
      if (distinct.length && !ours.some((w) => mine.has(w))) return true;
      break;
    }
  }
  return false;
}

// BRO-9179: an outlet whose review slugs end in the house ("cinderella-sadlers-wells-review",
// "review-cinderella-lyric-hammersmith": London Box Office) names the production it reviews, but a sitemap gives
// no headline, so the "<Title> at <House>" veto above never sees it. True when the slug, with the show's own title
// words taken out, names a distinctive word of ANOTHER London house and none of this show's house words. A slug
// with no house in it (about half of LBO's older ones: "review-annie") never vetoes. Backtest over every live
// London Box Office file (2026-12-11): 0 of the correct matches vetoed.
// Stemmed too: venueWordsOf and the slug fold both stem ("upstairs" -> "upstair"), so the raw form alone never matches.
const SLUG_HOUSE_IGNORED = (() => { const raw = [...AT_KEEP_IGNORED, 'review', 'reviews', 'upstairs', 'downstairs', 'musical', 'opera', 'play', 'ballet', 'national', 'old', 'grand', 'park']; return new Set([...raw, ...raw.map(stemWord)]); })();
const slugHouseWordsCache = new WeakMap();
function londonHouseWords(allShows) {
  if (!Array.isArray(allShows)) return new Set(); // no shows, no other house to name (WeakMap keys must be objects)
  if (slugHouseWordsCache.has(allShows)) return slugHouseWordsCache.get(allShows);
  const vc = require('./venue-classification');
  const out = new Set();
  for (const s of allShows || []) {
    if (!s || !s.venue || !vc.isLondonMarket(s.category)) continue;
    for (const w of venueWordsOf(s)) if (w.length >= 4 && !SLUG_HOUSE_IGNORED.has(w)) out.add(w);
  }
  slugHouseWordsCache.set(allShows, out);
  return out;
}
function slugNamesOtherHouse(show, urlSlug, allShows) {
  if (!show || !urlSlug || !require('./venue-classification').isLondonMarket(show.category) || !venuePhrase(show)) return false;
  const fold = (t) => foldDiacritics(String(t || '')).toLowerCase().replace(/['‘’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean).map(stemWord);
  const titleWords = new Set(fold(show.title));
  const words = fold(String(urlSlug).split('/').filter(Boolean).pop());
  const mine = venueWordsOf(show);
  // Our own house anywhere in the slug keeps it, title included ("Pinocchio (Globe)" / pinocchio-shakespeares-globe-review).
  // Same floor as the other-house words: a shared "of" (Duke of York's / Sadler's... of...) proves nothing (ship-check).
  if (words.some((w) => w.length >= 4 && mine.has(w) && !SLUG_HOUSE_IGNORED.has(w))) return false;
  const rest = words.filter((w) => !titleWords.has(w));
  const houses = londonHouseWords(allShows);
  return rest.some((w) => houses.has(w) && !mine.has(w));
}

// BRO-7470: londontheatre headlined the London Palladium's Cinderella "a glass act in the Palladium panto" (slug
// "...-palladium-panto"): no full house name, so the daily poll filed it to the Lyric Hammersmith panto too. One word
// is enough only when it can mean nothing but that house. A curated list, not "any distinctive venue word": globe,
// court, bridge, palace and coward all read as prose or people (ship-check; a replay over 7,356 stored London reviews
// dropped 29 right shows that way), and southwark is a district two houses share.
const ONE_WORD_HOUSES = new Set(['palladium', 'coliseum', 'hammersmith', 'haymarket', 'adelphi', 'almeida', 'sadlers', 'hampstead', 'barbican',
  'aldwych', 'lyceum', 'menier', 'donmar', 'shaftesbury', 'piccadilly', 'marylebone', 'battersea', 'shoreditch'].map(stemWord));
/**
 * Tie-break between same-titled London productions the item already matched: keep the one whose house it names by one
 * ONE_WORD_HOUSES word (headline or last URL segment, never a section path). Settles nothing when no show, or a show it
 * would drop, is named that way, or when the word is in a title. A lone match is never touched.
 */
function preferOneWordHouse(shows, headline, urlSlug) {
  const { isLondonMarket } = require('./venue-classification');
  if (shows.length < 2 || !shows.every((s) => isLondonMarket(s.category))) return shows;
  const words = new Set(itemHay(headline, String(urlSlug || '').split('/').filter(Boolean).pop() || '').trim().split(/\s+/).map(stemWord));
  const titleWords = new Set(shows.flatMap((s) => titleForms(s).flatMap((f) => f.split(/\s+/))).map(stemWord));
  const named = [...ONE_WORD_HOUSES].filter((w) => words.has(w) && !titleWords.has(w));
  if (!named.length) return shows;
  const mine = shows.map((s) => [...venueWordsOf(s)]);
  const keep = shows.filter((_, i) => named.some((w) => mine[i].includes(w)));
  // Same title only (a shared title form): "Matthew Bourne's Cinderella" in a double review with the Palladium's stays.
  const sameTitle = (a, b) => titleForms(a).some((f) => titleForms(b).includes(f));
  const generic = new Set([...AT_KEEP_IGNORED].map(stemWord)); // venueWordsOf and words are stemmed
  const drop = shows.filter((s, i) => !keep.includes(s) && keep.some((k) => sameTitle(k, s))
    && !mine[i].some((w) => w.length >= 4 && !generic.has(w) && words.has(w))); // its own house named too: keep it
  return shows.filter((s) => !drop.includes(s));
}

function preferNamedVenue(shows, headline, urlSlug, { allShows = [], publishDate = null, outletId = null } = {}) {
  if (!Array.isArray(shows) || shows.length === 0) return shows;
  shows = shows.filter((s) => {
    const other = headlineNamesOtherHouse(s, headline, { outletId });
    if (other) console.log(`  [venue-veto] ${s.id}: headline names another house, item dropped: ${String(headline).slice(0, 100)}`); // visible, so a wrong drop can be found
    return !other;
  }); // rule (3), BRO-8216
  if (shows.length === 0) return shows;
  const hay = itemHay(headline, urlSlug);
  const namesHouse = (s) => itemNamesShowHouse(s, headline, urlSlug, hay);
  const named = shows.filter(namesHouse);
  if (named.length) return shows.filter((s) => named.includes(s) || !named.some((k) => relatedTitles(k.title, s.title)));
  const ids = new Set(shows.map((s) => s.id));
  // A return run in the same building under another name ("Barbican Centre" 2026, "Barbican Theatre" 2027)
  // is the same house: its name on the page says nothing against the matched run.
  const lead = (x) => venuePhrase(x).replace(/^the\s+/, '').split(/\s+/)[0] || '';
  const sameHouse = (o) => shows.some((m) => sharesVenueForm(o, m)
    || (lead(o).length >= 4 && !HOUSE_LEAD_GENERIC.has(lead(o)) && lead(o) === lead(m)));
  const pub = toDateMs(publishDate);
  const longClosed = (o) => o.status === 'closed' && Number.isFinite(pub)
    && Number.isFinite(Date.parse(o.closingDate || '')) && Date.parse(o.closingDate) < pub - RIVAL_CLOSED_GRACE_MS;
  // The other production's own title must be in the item too: "The Story ... Olivier Theatre" is not
  // West Side Story at the Olivier just because one title's words sit inside the other's.
  const namesTitle = (o) => titleForms(o).some((f) => formInHay(f, hay));
  const other = (allShows || []).some((o) => o && !ids.has(o.id) && shows.some((m) => relatedTitles(m.title, o.title))
    && namesTitle(o) && namesHouse(o) && !sameHouse(o) && !longClosed(o));
  return other ? [] : preferOneWordHouse(shows, headline, urlSlug);
}

// A book review names the musical's title or characters without being about
// the stage show (1 Minute Critic's "'Galinda: A Charmed Childhood' book
// review" landed on both Wicked entries, BRO-4656). Only the explicit "book
// review" label or a books-section path counts, and a theatre word keeps the
// item (a review comparing a musical with its source novel).
const BOOK_REVIEW_RE = /\bbook[\s-]+reviews?\b/i;
const THEATRE_WORD_RE = /\b(?:musical|stage|broadway|theat(?:er|re)|tour(?:ing)?|production|cast|play)\b/i;
// A books-section path (WSJ's /arts-culture/books/ "'Auslander' Review" put a
// novel on The Outsiders) counts the same as the label.
const BOOKS_SECTION_RE = /(?:^|\/)books?\//i;
function looksLikeBookReview(headline, urlSlug) {
  const text = `${headline || ''} ${String(urlSlug || '').replace(/[-_/]+/g, ' ')}`;
  return (BOOK_REVIEW_RE.test(text) || BOOKS_SECTION_RE.test(String(urlSlug || ''))) && !THEATRE_WORD_RE.test(text);
}

// Is the one-word title `word` (normalized, lowercase) a whole word of the URL path?
function slugNamesWord(urlSlug, word) {
  return ` ${hyphenSpaced(String(urlSlug || '').replace(/[/_.]+/g, ' '))} `.includes(` ${word} `);
}

// Does the headline write `word` with a capital first letter (or in capitals)?
// A one-word title the headline writes only inside a hyphenated compound is not
// named there: theupcoming's "Phoebe Waller-Bridge offers rent-free London flat"
// filed to The Bridge (2026-11-04), because the slug "phoebe-waller-bridge-..."
// splits on the hyphen. A slug that just repeats the compound adds nothing; one
// that names the word elsewhere ("/the-bridge-review/") is its own evidence.
// True hyphens only: an unspaced en dash is a separator.
const HYPHENS = '\\u2010\\u2011-';
function headlineOnlyInCompound(headline, word, urlSlug = '') {
  const h = foldDiacritics(String(headline || '')).toLowerCase();
  const w = foldDiacritics(word).toLowerCase();
  if (!h || !w) return false;
  const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!new RegExp(`(^|[^a-z0-9])${esc}(?![a-z0-9])`).test(h)) return false;
  const loose = new RegExp(`(^|[^a-z0-9${HYPHENS}])${esc}(?![a-z0-9]|[${HYPHENS}][a-z0-9])`);
  if (loose.test(h)) return false;
  if (!urlSlug) return true;
  const compounds = (h.match(new RegExp(`[a-z0-9]+(?:[${HYPHENS}][a-z0-9]+)+`, 'g')) || [])
    .map((c) => c.replace(new RegExp(`[${HYPHENS}]`, 'g'), '-'))
    .filter((c) => c.split('-').includes(w));
  let rest = foldDiacritics(String(urlSlug)).toLowerCase().replace(/[\u2010\u2011]/g, '-');
  for (const c of compounds) rest = rest.split(c).join(' ');
  return !slugNamesWord(rest, w);
}
function headlineCapitalizes(headline, word) {
  const h = foldDiacritics(String(headline || ''));
  const w = foldDiacritics(word);
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cap = w.charAt(0).toUpperCase() + w.slice(1);
  return new RegExp(`(^|[^A-Za-z])(${esc(cap)}|${esc(w.toUpperCase())})(?![A-Za-z])`).test(h);
}

// BRO-9419: a title with a possessive creator ("Matthew Bourne's Cinderella") also reads without the 's, as a URL slug
// writes it ("matthew-bourne-cinderella-..."). Only multi-word results of 3+ words, so a short title never loosens.
function titleFormsWithoutPossessive(title, norm) {
  const forms = [norm];
  const raw = String(title || '');
  // Contractions ("It's", "Who's", "What's") are not possessives: stripping them would match ordinary prose.
  if (/\w['\u2019]s\b/.test(raw) && !/\b(?:it|he|she|that|there|here|what|who|where|how|let|when|why)['\u2019]s\b/i.test(raw)) {
    const alt = hyphenSpaced(raw.replace(/(\w)['\u2019]s\b/g, '$1').replace(/[_/]+/g, ' '));
    if (alt && alt !== norm && alt.split(/\s+/).length >= 3) forms.push(alt);
  }
  return forms;
}

// BRO-7470: "<Creator>'s <Title>" with words between the creator and the title. londontheatre.co.uk headlined
// Matthew Bourne's Cinderella "'Matthew Bourne's New Adventures – Cinderella' review" (slug
// "matthew-bournes-new-adventures-cinderella-review-sadlers-wells"): neither the stored title nor its
// possessive-free form is in it, so the first pass filed the review to the two panto Cinderellas instead.
// The creator must be a full name (2+ words) or on the show's creativeTeam, so "It's a Wonderful Life" never
// qualifies. Returns {owner, ownerPossessive, rest} (normalized) or null.
const CREATOR_GAP_MAX_WORDS = 3;
const creatorFormCache = new WeakMap();
function creatorPossessiveForm(show) {
  if (!show || typeof show !== 'object') return null;
  const teamKey = (show.creativeTeam || []).map((p) => p && p.name).join('|');
  const hit = creatorFormCache.get(show);
  if (hit && hit.title === show.title && hit.teamKey === teamKey) return hit.form;
  let form = null;
  const raw = String(show.title || '');
  const m = raw.match(AUTHOR_POSSESSIVE_RE);
  if (m && !/^(?:it|he|she|that|there|here|what|who|where|how|let|when|why)$/i.test(m[1])) {
    const owner = hyphenSpaced(m[1]);
    const rest = hyphenSpaced(m[2].replace(/[_/]+/g, ' '));
    const onTeam = (show.creativeTeam || []).some((p) => hyphenSpaced(p && p.name) === owner);
    // "A Doll's House", "No Man's Land": the "owner" is part of the title, not a creator, so it needs to be on the
    // creativeTeam or name-like (two or more words, not led by a determiner).
    const determinerLed = /^(?:a|an|the|no|my|our|your|his|her|their|this|that|one)\s/i.test(m[1]);
    const nameLike = owner.split(/\s+/).length >= 2 && !determinerLed;
    // normalizeTitle folds "Bourne's" to "bournes". A bare-apostrophe owner ("Charles Dickens' A Christmas Carol")
    // normalizes to the plain name, so its possessive cannot be told apart from "Charles Dickens adapted by ...": no form.
    const hasS = /^['\u2019]s\s/.test(raw.slice(m[1].length));
    if (owner && rest && hasS && (onTeam || nameLike)) form = { owner, ownerPossessive: `${owner}s`, rest };
  }
  creatorFormCache.set(show, { title: show.title, teamKey, form });
  return form;
}
// BRO-9465: a critic may leave the creator out and name the house instead. The Upcoming headlined Matthew Bourne's
// Cinderella "Cinderella at Sadler’s Wells | Theatre review" (2026-12-11): no rule gave it to Bourne's show, and the house
// veto rightly kept it off the panto Cinderellas, so it was filed nowhere. The whole headline must be "<title without its
// creator> at <the show's own house>", with at most a review label around it; the caller adds the date rule.
const TITLE_AT_HOUSE_LABEL_RE = /\s*(?:[|\-–—:]\s*)?(?:(?:theatre|theater|dance|ballet|opera|musical|stage|show)\s+)?review\s*$/i;
function headlineIsCreatorTitleAtOwnHouse(headline, show) {
  const form = creatorPossessiveForm(show);
  if (!form) return false;
  const body = decodeEntities(String(headline || '')).replace(/^\s*review\s*[:|\-–—]\s*/i, '').replace(TITLE_AT_HOUSE_LABEL_RE, '').trim();
  const m = body.match(/^(.+?)\s+at\s+(.+)$/i);
  return !!m && hyphenSpaced(m[1].replace(/[_/]+/g, ' ')) === form.rest && sameHouseExactly(m[2].replace(/^the\s+/i, ''), houseFormsWithRenames(show));
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Spans [start, end) in a space-padded normalized HEADLINE where the creator form appears: the creator WITH its
// possessive ("matthew bournes"), then up to CREATOR_GAP_MAX_WORDS other words, then the rest of the title. Headline
// only: a show title is never inferred from URL words (REVIEW.md rule 4). The possessive is required: "August Wilson
// before Fences" names the creator without owning the title. A gap word that joins or separates titles ("Matthew
// Bourne's Swan Lake and Cinderella", "August Wilson's Jitney review: before Fences") ends the form.
const CREATOR_GAP_STOP = new Set(['and', 'or', 'nor', 'but', 'plus', 'with', 'vs', 'versus', 'before', 'after', 'then', 'not', 'review', 'reviews', 'reviewed', 'at', 'in']);
function creatorFormSpans(show, hay) {
  const f = creatorPossessiveForm(show);
  if (!f || !hay) return [];
  const owners = [f.ownerPossessive, `${f.owner} s`];
  const re = new RegExp(` (?:${owners.map(escRe).join('|')})((?: \\S+){0,${CREATOR_GAP_MAX_WORDS}}?) ${escRe(f.rest)}(?= )`, 'g');
  const spans = [];
  let mm;
  while ((mm = re.exec(hay))) {
    if (!mm[1].split(' ').some((w) => CREATOR_GAP_STOP.has(w))) spans.push([mm.index, mm.index + mm[0].length]);
    re.lastIndex = mm.index + 1;
  }
  return spans;
}

// A plain title ("Cinderella") matched only inside another matched show's creator form ("Matthew Bourne's New
// Adventures Cinderella") belongs to that show (BRO-7470). Judged on the headline alone, like the match step: the
// plain show is dropped when every mention of its title there sits inside the creator form, so a slug shortened to
// "cinderella-review" does not re-admit it, and a headline naming a separate panto Cinderella beside Bourne's keeps it.
function dropTitlesInsideCreatorForm(shows, hays) {
  if (shows.length < 2) return shows;
  const norm = (s) => hyphenSpaced(String(s.title || '').replace(/[_/]+/g, ' '));
  return shows.filter((show) => {
    const n = norm(show);
    const owners = shows.filter((o) => o !== show && creatorPossessiveForm(o) && ` ${creatorPossessiveForm(o).rest} `.includes(` ${n} `));
    if (!owners.length) return true;
    return !hays.some((hay) => {
      const spans = owners.flatMap((o) => creatorFormSpans(o, hay));
      if (!spans.length) return false;
      let rest = '';
      let at = 0;
      for (const [s, e] of spans.sort((a, b) => a[0] - b[0])) { if (s > at) rest += hay.slice(at, s); rest += ' | '; at = Math.max(at, e); }
      rest += hay.slice(at);
      return !rest.includes(` ${n} `);
    });
  });
}

function findMatchingShows(headline, urlSlug, activeShows, creditText = '', { nowMs = Date.now(), publishDate = null, rivalIndex = undefined } = {}) {
  if (!headline && !urlSlug) return [];
  if (looksLikeBookReview(headline, urlSlug)) return [];
  // Slug separators become spaces too (hyphenSpaced handles the dashes):
  // normalizeTitle glues "hamilton-review-..." into one word the whole-word
  // test below can never find a title in.
  const combined = hyphenSpaced(String(headline || '').replace(/[_/]+/g, ' ')
    + ' ' + String(urlSlug || '').replace(/[/_.]+/g, ' '));
  if (!combined) return [];
  // Glued path segments ("TheBalusters.html", "Ragtime2025.html" on Talkin'
  // Broadway) only count when the segment STARTS with the glued title, so
  // "duchess-theatre" never yields "chess" and "romeo-and-juliet" never
  // yields "and juliet".
  // Only truly glued segments (no separators at all); a hyphenated slug is
  // already covered by `combined`, and prefix-matching it would let
  // "deep-heatwave" yield "Deep Heat".
  const gluedSegments = String(urlSlug || '').split(/[/.]+/)
    .filter((s) => s && !/[-_\s]/.test(s));

  // Credit context may also come from the feed item's description; the title
  // itself must still appear in the headline or slug.
  const creditHay = `${combined} ${hyphenSpaced(String(creditText || ''))}`;

  const slugHayForAlt = ` ${hyphenSpaced(String(urlSlug || '').replace(/[/_.]+/g, ' '))} `;
  const matches = [];
  // Matched on the show's venue alone (see namesShowVenue); checked after the loop.
  const venueOnly = new Set();
  const rawText = `${headline || ''} ${creditText || ''}`;

  for (const show of activeShows) {
    const norm = hyphenSpaced(String(show.title || '').replace(/[_/]+/g, ' '));
    if (!norm) continue;

    const tokens = norm.split(/\s+/).filter(Boolean);

    // A common-word show with no credits yet (Baby, BRO-5358) has nothing but
    // its venue to go on: venue belongs to one production, unlike a writer
    // credit shared by every production of the title, so it stays safe here.
    const commonWord = COMMON_WORD_SHOW_TITLES.has(norm);
    if (commonWord && !(creditNames(show, nowMs).length === 0 && venuePhrase(show))) {
      // Common one-word shows (Six, Rent, Chicago, Giant, etc.) are handled by
      // the per-show SERP collector (collect-outlet-reviews.js). Skip them here
      // to avoid false positives from generic theater articles.
      continue;
    }
    // Very short single-word titles not in the common set (e.g. "Job", "Fur",
    // "Fish") match only with production-credit context (namesShowCredit).
    const needsCredit = commonWord || (tokens.length === 1 && norm.length < 5);

    // Multi-word titles or longer single-word distinctive titles: the title
    // must appear as whole words. A raw includes() also matched inside longer
    // words and, since normalizeTitle turns "&" into "and", put The Stage's
    // "Romeo and Juliet review" on "& Juliet" (and-juliet-2022, 2026-09-27).
    // So an "&"-led title may not follow another word either. Whole words
    // also keep "heat" spaced out of a slug from matching inside "theatre"
    // (BRO-4185's concern).
    const hay = ` ${combined} `;
    let ok = false;
    // BRO-9419: "<Creator>'s <Title>" is written "Matthew Bourne Cinderella" in a Guardian slug; the possessive-free form counts too.
    for (const [i, form] of titleFormsWithoutPossessive(show.title, norm).entries()) {
      // The possessive-free form is read from the slug only: in prose "it a wonderful life" is not "It's a Wonderful Life".
      const h = i === 0 ? hay : slugHayForAlt;
      let at = h.indexOf(` ${form} `);
      while (at !== -1 && !ok) {
        ok = !(tokens[0] === 'and' && at > 0);
        at = h.indexOf(` ${form} `, at + 1);
      }
      if (ok) break;
    }
    // BRO-7470: creator form with words between ("Matthew Bourne's New Adventures – Cinderella"), headline only.
    if (!ok) {
      const headHay = ` ${hyphenSpaced(String(headline || '').replace(/[_/]+/g, ' '))} `;
      ok = creatorFormSpans(show, headHay).length > 0;
    }
    // BRO-9465: kept like a venue credit: a show at the same house matched on its own full title wins.
    if (!ok && headlineIsCreatorTitleAtOwnHouse(headline, show) && publishedInRunWindow(show, publishDate)) {
      ok = true;
      venueOnly.add(show);
    }
    // A one-word title found only in the headline (not the URL) must be written
    // as a title there, capitalized: "this song cycle with heart" is not a
    // review of "The Heart" (NYTG, BRO-6921). Slugs are lowercase, so a slug
    // match (whole-word or glued, below) still counts on its own.
    if (ok && tokens.length === 1 && !needsCredit && !slugNamesWord(urlSlug, norm)
      && !headlineCapitalizes(headline, norm)) ok = false;
    // Checked before the glued-segment fallback, which must not re-admit it ("/BridgeBuilding.html").
    const compoundOnly = tokens.length === 1 && headlineOnlyInCompound(headline, norm, urlSlug);
    if (compoundOnly) ok = false;
    if (!ok && !compoundOnly) {
      const glued = foldDiacritics(norm).replace(/[^a-z0-9]/g, '');
      ok = glued.length >= 6 && tokens[0] !== 'and'
        // normalizeTitle drops a leading article; the glued URL keeps it.
        // The title must end the segment or stop at a digit or a capital
        // ("Ragtime2025", "TheBalusters"), never mid-word.
        && gluedSegments.some((seg) => ['', 'the', 'a', 'an'].some((art) => {
          const lower = foldDiacritics(seg).toLowerCase();
          if (!lower.startsWith(art + glued)) return false;
          const next = seg.charAt(art.length + glued.length);
          return next === '' || /[0-9A-Z]/.test(next);
        }));
    }
    if (ok && needsCredit && !namesShowCredit(creditHay, show, nowMs)) {
      if (namesShowVenue(creditHay, rawText, show, nowMs)) venueOnly.add(show);
      else if (creditNames(show, nowMs).length === 0 && (headlineIsTitle(headline, show) || headlineIsTitleAtVenue(headline, show)) && publishedInRunWindow(show, publishDate)) venueOnly.add(show);
      else ok = false;
    }
    if (ok) {
      matches.push(show);
    }
  }

  // A venue credit is void when another show at the same venue matched on its
  // own title: "Hamlet at St. Luke's Theatre ... soon" belongs to Hamlet.
  const kept = matches.filter((show) => !venueOnly.has(show)
    || !matches.some((o) => o !== show && !venueOnly.has(o) && sharesVenueForm(o, show)));
  const longestOnly = dropTitlesInsideLongerMatch(dropTitlesInsideCreatorForm(kept, [` ${hyphenSpaced(String(headline || '').replace(/[_/]+/g, ' '))} `]),headline ? hyphenSpaced(String(headline).replace(/[_/]+/g, ' ')) : combined, urlSlug);
  return dropTitlesOwnedByRival(longestOnly, headline, urlSlug, rivalIndex);
}

// A title that appears only inside a LONGER show's title belongs to that show even when the
// longer show is not in the pool (upcoming, closed, another market). The Reviews Hub's
// "a-christmas-carol-goes-wrong-grand-theatre-wolverhampton" matched the Old Vic's "A Christmas
// Carol" because "Christmas Carol Goes Wrong" is an upcoming show the poller never offers (BRO-8321).
function dropTitlesOwnedByRival(shows, headline, urlSlug, rivalIndex) {
  if (!shows.length) return shows;
  const { rivalSwallowsTitle, defaultRivalIndex } = require('./rival-title');
  const index = rivalIndex === undefined ? defaultRivalIndex() : rivalIndex;
  if (!index) return shows;
  const slug = String(urlSlug || '');
  return shows.filter((show) => !rivalSwallowsTitle(`${headline || ''} ${slug}`, show, index));
}

// A title found only as part of a longer matched title is that longer show:
// TheaterMania's "Review: Two Girls, ..." also matched "Girls" (a West End
// show), and TSC's "School Girls; Or, ..." did the same (BRO-6921). The shorter
// show is dropped only when every mention of it sits inside the longer title,
// so "Girls and Two Girls: a double bill" keeps both.
function dropTitlesInsideLongerMatch(shows, combined, slugText = '') {
  if (shows.length < 2) return shows;
  const norm = (s) => hyphenSpaced(String(s.title || '').replace(/[_/]+/g, ' '));
  const hay = ` ${combined} `;
  // BRO-9419: the slug writes "Matthew Bourne's Cinderella" as "matthew-bourne-cinderella", so the plain
  // "Cinderella" that also matched belongs to it: a title left over once the slug's longer form is cut out is dropped.
  const slugHay = slugText ? ` ${hyphenSpaced(String(slugText).replace(/[/_.]+/g, ' '))} ` : '';
  const ownedBySlug = (show) => {
    if (!slugHay) return false;
    const n = norm(show);
    if (!slugHay.includes(` ${n} `)) return false;
    const owners = shows.filter((o) => o !== show).flatMap((o) => titleFormsWithoutPossessive(o.title, norm(o)).slice(1))
      .filter((f) => f.length > n.length && ` ${f} `.includes(` ${n} `) && slugHay.includes(` ${f} `));
    if (!owners.length) return false;
    let rest = slugHay;
    for (const f of owners.sort((a, b) => b.length - a.length)) rest = rest.split(` ${f} `).join(' | ');
    return !rest.includes(` ${n} `);
  };
  return shows.filter((show) => {
    if (ownedBySlug(show)) return false;
    const n = norm(show);
    const longer = shows.map(norm).filter((on) => on.length > n.length && ` ${on} `.includes(` ${n} `));
    if (!longer.length || !hay.includes(` ${n} `)) return true;
    let rest = hay;
    for (const on of longer.sort((a, b) => b.length - a.length)) rest = rest.split(` ${on} `).join(' | ');
    return rest.includes(` ${n} `);
  });
}

// --- Page-confirmed matches (BRO-6921) ---
// findMatchingShows needs the WHOLE stored title in the headline or slug, and a
// one-word title under 5 letters also needs a credit there. Real off-Broadway
// review items carry neither: NYSR's "Copperfield! Top-Drawer Musical Take on
// the Dickens Classic" (stored title "Copperfield! The New Musical"), Vulture's
// slug "anon-play-washburn-mcc-theater-review" ("ANON – a tempest at our kitchen
// table"), TheaterMania's "Review: Fish, a Coming-of-Age Comedy About ISIS" and
// Theater Scene's bare "Fish". Each was in the outlet's own feed and matched
// nothing, so it reached the site only when a person ingested it.
// Such an item becomes a CANDIDATE when a title form (the full title, or the
// main title before a subtitle separator) appears as whole words, the item reads
// as a review, and it was published inside the show's run window. A candidate
// is filed only after the article page itself names one of the show's own
// production credits (cast, director; a writer while the production is new) or
// its venue: the same evidence the feed-only rule asks for, read from the page.

// "ANON – a tempest…", "Copperfield! The New Musical", "Sweeney Todd: The Demon
// Barber". The separator must be followed by more title, so "Oh, Mary!" keeps
// its full form only.
const SUBTITLE_SEP_RE = /\s+[-‐‑‒–—]\s+|[:!?;]\s+/;
// Up to three capitalised words ending in a possessive ("Clifford Odets’", "Neil Simon's"), then the title proper.
// The owner must be a person on the show's own creativeTeam (a Playwright, Composer...): "Joe Turner's Come and Gone"
// (a character) and "Long Day's Journey Into Night" (not a name) get no extra form.
const AUTHOR_POSSESSIVE_RE = /^((?:[A-Z][\p{L}.-]*\s+){0,2}[A-Z][\p{L}.-]*)(?:['’]s|['’])\s+(.+)$/u;
// Per show object and title: every feed item is checked against every active show.
const titleFormsCache = new WeakMap();
function titleForms(show) {
  if (show && typeof show === 'object') {
    const hit = titleFormsCache.get(show);
    if (hit && hit.title === show.title) return hit.forms;
    const forms = computeTitleForms(show);
    titleFormsCache.set(show, { title: show.title, forms });
    return forms;
  }
  return computeTitleForms(show);
}
function computeTitleForms(show) {
  const full = hyphenSpaced(String((show && show.title) || '').replace(/[_/]+/g, ' '));
  const forms = full ? [full] : [];
  const parts = String((show && show.title) || '').split(SUBTITLE_SEP_RE);
  if (parts.length > 1) {
    const main = hyphenSpaced(parts[0].replace(/[_/]+/g, ' '));
    if (main && main !== full && main.replace(/\s+/g, '').length >= 3 && !COMMON_WORD_SHOW_TITLES.has(main)) forms.push(main);
  }
  // BRO-7402: "Clifford Odets’ Waiting for Lefty" is titled "Waiting For Lefty" by Front Row Center, so an
  // author-possessive prefix is not part of the name outlets print. Three or more words must remain ("best man", "white christmas" are too generic), or no extra form.
  const possessive = String((show && show.title) || '').match(AUTHOR_POSSESSIVE_RE);
  const owner = possessive ? hyphenSpaced(possessive[1]) : '';
  const onTeam = owner && ((show && show.creativeTeam) || []).some((p) => hyphenSpaced(p && p.name) === owner);
  if (onTeam) {
    const rest = hyphenSpaced(possessive[2].replace(/[_/]+/g, ' '));
    if (rest && rest.split(/\s+/).length >= 3 && !forms.includes(rest) && !COMMON_WORD_SHOW_TITLES.has(rest)) forms.push(rest);
  }
  // BRO-8190: the main title before a quoted/colon/dash subtitle, the show identity every other matcher shares
  // (show-names.js mainTitleSplit, unique among all shows). TheaterMania headlined Blue Man Group “A New Holiday
  // Surprise” as "Blue Man Group's Broadway Christmas Show...": no subtitle, and the possessive folds to "groups" in
  // headline and slug alike, so the possessive-folded form counts too.
  try {
    const { mainTitleSplit, mainTitleIsUnique, registryShowTitles } = require('./show-names');
    const split = mainTitleSplit(show && show.title);
    if (split && mainTitleIsUnique(show.title, split.main, registryShowTitles())) {
      const main = hyphenSpaced(split.main.replace(/[_/]+/g, ' '));
      for (const f of [main, split.form === 'quoted' && !/s$/.test(main) ? main + 's' : '']) if (f && !forms.includes(f) && !COMMON_WORD_SHOW_TITLES.has(f)) forms.push(f);
    }
  } catch { /* registry unavailable: full-title forms only */ }
  return forms;
}

// Whole-word, and an "&"-led form may not follow another word (findMatchingShows' rule).
function formInHay(form, hay) {
  const first = form.split(/\s+/)[0];
  let at = hay.indexOf(` ${form} `);
  while (at !== -1) {
    if (!(first === 'and' && at > 0)) return true;
    at = hay.indexOf(` ${form} `, at + 1);
  }
  return false;
}

// A headline that LEADS with the show's title is how outlets with a mixed
// review/news category title their reviews (BRO-6921 follow-up): "Mint Theater
// Company's Phyl: A Woman Ahead of Her Time" (Times Square Chronicles),
// "'Kramer/Fauci' revives ..." and "Family affairs: 'Good Time Charlie' is
// sweet but shallow" (Gay City News). Their news posts name a show mid-sentence
// ("Qween Jean wins Tony Award for 'Cats: The Jellicle Ball'") or under a news
// kicker ("Theatre News: ..."), which these shapes do not admit.
const Q_OPEN = `'"\u2018\u201C`;
const Q_ANY = `'"\u2018\u2019\u201C\u201D`;
const POSSESSIVE = `(?:[^${Q_ANY}:]{1,60}?['\u2019]s\\s+)?`;
// Inside quotes an apostrophe followed by a letter is part of the title
// ("'Ain't No Mo''", "'Brooklyn's Bridge'"), not the closing quote.
const QUOTED_BODY = `(?:[^'"\u2019\u201D]|['\u2019](?=[A-Za-z]))`;
// An optional kicker before the quoted title ("Family affairs: 'Good Time
// Charlie' ..."); news kickers fail NEWS_WORD_RE below.
const REVIEW_KICKER = `(?:[^:${Q_ANY}]{1,40}:\\s*)?`;
const LEAD_QUOTED_RE = new RegExp(`^${REVIEW_KICKER}${POSSESSIVE}[${Q_OPEN}](${QUOTED_BODY}{2,80})['"\u2019\u201D]`, 'i');
const LEAD_COLON_RE = new RegExp(`^${POSSESSIVE}([^:${Q_ANY}]{2,80}?)\\s*:\\s`);
const LEAD_COLON_WHOLE_RE = /^([^:]{2,100}?)\s*:\s/;
// BRO-9519: FT's review headlines lead with the title and an em or en dash ("Jumpers — moral philosophy meets ...").
const LEAD_DASH_RE = /^([^:\u2013\u2014]{2,100}?)\s+[\u2013\u2014]\s/;
// Title-led news: "Hamlet: Cast Announced for Spring", "Phyl Extends at the Mint".
const NEWS_WORD_RE = /\b(?:news|cast(?:ing)?\s+(?:announced|set|change|update)|announce[ds]?|extends?|extension|tickets?|on sale|first look|photos?|video|trailer|clos(?:es|ing)|dies|died|obituary|transfers?|tour|lottery|rush|sets? (?:opening|dates?)|will (?:open|star|return)|to star|joins?|premieres? (?:date|set))\b/i;
function headlineLooksLikeNews(headline) {
  return NEWS_WORD_RE.test(decodeEntities(String(headline || '')));
}
function titleLedHeadline(headline, forms) {
  const h = decodeEntities(String(headline || '')).trim();
  if (!h || NEWS_WORD_RE.test(h)) return false;
  const spaced = (x) => hyphenSpaced(String(x).replace(/[_/]+/g, ' '));
  // The whole lead before the colon counts too ("August Wilson's Fences: ..."
  // for a show titled that way); when a shorter show also matches the feed,
  // dropTitlesInsideLongerMatch keeps only the longer one.
  const whole = LEAD_COLON_WHOLE_RE.exec(h);
  if (whole && forms.includes(spaced(whole[1]))) return true;
  const dash = LEAD_DASH_RE.exec(h);
  if (dash && forms.includes(spaced(dash[1]))) return true;
  for (const re of [LEAD_QUOTED_RE, LEAD_COLON_RE]) {
    const m = re.exec(h);
    if (m && forms.includes(spaced(m[1]))) return true;
  }
  return false;
}

/**
 * Does a mixed review/news feed item read as a review of this show? The word
 * "review", a headline that is the bare title, or one that leads with the title
 * (titleLedHeadline). Used for titleLedReviews outlets, whose feed also carries
 * news naming the same shows ("A Few Good Men Meets the Press: ...").
 */
function itemReadsAsReview(item, show, { titleAtHouse = false } = {}) {
  const headline = String((item && item.headline) || '');
  let slug = '';
  try { slug = new URL(item.url).pathname; } catch { slug = String((item && item.url) || ''); }
  if (REVIEW_WORD_RE.test(`${headline} ${slug} ${(item && item.description) || ''}`)) return true;
  const forms = titleForms(show);
  const bare = hyphenSpaced(decodeEntities(headline).replace(/[_/]+/g, ' '));
  if (forms.some((f) => bare === f)) return true;
  if (titleAtHouse) {
    if (titleAtOwnHouse(bare, forms, show)) return true;
    const read = titleLeadReadsAsReview(headline, forms, show);
    if (read !== null) return read;
  }
  return titleLedHeadline(headline, forms);
}

// BRO-9215: "<Title>[ at <own house>]" then a colon or spaced dash, then the critic's words ("A Dickens of a Christmas at
// Park Theatre: A Little Too Much Dickens?", "CEILIDH - a new musical"). Checked at every separator, since a title or a
// verdict can carry its own. false when those words announce a feature or name another house ("- The Lowry, Salford");
// null when no separator follows the title.
const FEATURE_TAIL_START_RE = /^(?:an? |the |in |our )?(?:exclusive )?(?:interview|q ?& ?a\b|conversation with|meet the|behind the scenes|rehearsals?|previews?|coming (?:soon|to (?:london|the west end))|what to expect|everything you need|inside story)\b/i;
const HOUSE_TAIL_RE = new RegExp(`^(?:The )?(?:[A-Z][\\w'\u2019]* ){0,4}${VENUE_WORD}(?: [A-Z][\\w'\u2019]*){0,3}(?:, .*)?$`);
function titleLeadReadsAsReview(headline, forms, show) {
  const h = decodeEntities(String(headline || '')).trim();
  const spaced = (x) => hyphenSpaced(x.replace(/[_/]+/g, ' '));
  const tails = [...h.matchAll(/\s*:\s+|\s+[-\u2013\u2014]\s+/g)]
    .filter((m) => { const lead = spaced(h.slice(0, m.index)); return forms.includes(lead) || titleAtOwnHouse(lead, forms, show); })
    .map((m) => ({ dash: m[0].trim() !== ':', text: h.slice(m.index + m[0].length) }));
  if (!tails.length) return null;
  const mine = new Set(distinctHouseWords(hyphenSpaced(show.venue || '')));
  const ownHouse = (x) => ownHouseForms(show).some((f) => ` ${spaced(x)} `.includes(` ${f} `)) || distinctHouseWords(spaced(x)).some((w) => mine.has(w));
  // The other-house test is for dashes only: a colon verdict may say "Pure Theatre".
  const otherHouse = (x) => {
    const bare = x.replace(/^at (?:the )?/i, '');
    const cased = bare === bare.toUpperCase() ? bare.toLowerCase().replace(/(^|\s)[a-z]/g, (c) => c.toUpperCase()) : bare;
    return HOUSE_TAIL_RE.test(cased) && !ownHouse(x);
  };
  return !headlineLooksLikeNews(h) && !tails.some((x) => FEATURE_TAIL_START_RE.test(x.text) || (x.dash && otherHouse(x.text)));
}

// BRO-9215: a headline that is exactly "<Title> at [the] <this show's own house>" and nothing else
// ("JACK AND THE BEANSTALK AT THE HACKNEY EMPIRE", London Born & Bred) names one production the way a
// bare-title headline does. Opt-in per outlet (titleAtHouseReviews): on other feeds an exact "<Show> at <House>"
// headline can be a photo essay or explainer. Multi-word house forms only ("Hackney Empire", never "Yard"); any trailing
// words ("... extends run", "... cast announced") leave it to the other rules.
function titleAtOwnHouse(bare, forms, show) {
  const houses = ownHouseForms(show).filter((v) => v.split(/\s+/).length >= 2);
  if (!houses.length) return false;
  if (forms.some((f) => houses.some((v) => bare === `${f} at ${v}` || bare === `${f} at the ${v}`))) return true;
  // The full stored title, normalized as one phrase: normalizeTitle drops a trailing "The Musical" from a bare title,
  // not mid-phrase, so "Paddington The Musical at Savoy Theatre" only equals the whole phrase normalized together.
  const title = String((show && show.title) || '').replace(/[_/]+/g, ' ');
  return !!title && houses.some((v) => bare === hyphenSpaced(`${title} at ${v}`) || bare === hyphenSpaced(`${title} at the ${v}`));
}

// Both markets known and different (broadway | west-end | regional | tour); an unknown market stays a rival.
// They must also share no credited name (writer, director, cast): a transfer or tour of the same production
// carries the same credits, so one page confirms both and only the sibling rule keeps them apart.
function differentMarkets(a, b) {
  if (!(a && b && a.market && b.market && a.market !== b.market)) return false;
  const names = new Set(creditNames(a));
  return !creditNames(b).some((n) => names.has(n));
}

/**
 * Shows a feed item may be about that findMatchingShows could not file on the
 * item alone. Each still needs pageConfirmsShow() on the article page.
 *
 * @param {object} item {headline, url, publishDate, description}
 * @param {Array} activeShows
 * @param {{alreadyMatched?: Array, reviewOnlyFeed?: boolean, nowMs?: number}} [opts]
 *   reviewOnlyFeed: the outlet's feed (after its urlFilter) carries only reviews,
 *   so a headline with no "review" word still counts as one (NYSR, Theater Scene).
 *   titleLedReviews: the outlet's feed mixes reviews and news, and a headline that
 *   leads with the title (titleLedHeadline) counts as a review (TSC, Gay City News).
 * @returns {Array<{show: object, form: string, needsPageDate?: boolean, pastPressWeeks?: boolean}>}
 */
// BRO-9420: a title-only feed match is a guess; a page-confirmed show in another market (credits proved on the page)
// outranks it. Without this the London "It's a Wonderful Life" kept a stub (and a false multi-show flag) beside Broadway's.
function dropShowsOutrankedByConfirmed(matched, confirmed) {
  const ids = new Set(confirmed.map((s) => s.id));
  return matched.filter((s) => ids.has(s.id) || !confirmed.some((c) => differentMarkets(c, s)));
}

/**
 * BRO-9466: on an outlet that prints every show title in capitals ("The Clarke Sisters Get Their Broadway Debut In
 * WANTED — Review"), a title that is also an ordinary word (Wanted, Giant) is named when it is a whole capitalised run
 * of a headline that is otherwise in mixed case. It only nominates: the page check still decides.
 */
function headlinePrintsCapsTitle(headline, form) {
  const text = decodeEntities(String(headline || ''));
  if (!/\p{Ll}{2}/u.test(text)) return false;
  return (text.match(/(?<![\p{L}\p{N}])\p{Lu}[\p{Lu}\p{N}'’]*(?:[ -][\p{Lu}\p{N}'’]+)*(?![\p{L}\p{N}])/gu) || [])
    .some((run) => hyphenSpaced(run) === form);
}

function findPageConfirmCandidates(item, activeShows, { alreadyMatched = [], reviewOnlyFeed = false, titleLedReviews = false, capsTitles = false, nowMs = Date.now() } = {}) {
  const headline = String((item && item.headline) || '');
  let slug = '';
  try { slug = new URL(item.url).pathname; } catch { slug = String((item && item.url) || ''); }
  if (looksLikeBookReview(headline, slug)) return [];
  const hay = ` ${hyphenSpaced(headline.replace(/[_/]+/g, ' ') + ' ' + slug.replace(/[/_.]+/g, ' '))} `;
  const rawText = `${headline} ${slug} ${(item && item.description) || ''}`;
  const skip = new Set(alreadyMatched.map((s) => s.id));
  const out = [];
  for (const show of activeShows) {
    if (skip.has(show.id)) continue;
    const forms = titleForms(show);
    if (!forms.length || (COMMON_WORD_SHOW_TITLES.has(forms[0]) && !(capsTitles && headlinePrintsCapsTitle(headline, forms[0])))) continue;
    // A one-word form written only inside a hyphenated compound (Waller-Bridge,
    // Sleight-of-Heart) is not named, as in findMatchingShows.
    const form = forms.find((f) => formInHay(f, hay) && !(!f.includes(' ') && headlineOnlyInCompound(headline, f, slug)));
    if (!form) continue;
    // Sibling productions share a main title (Alvin Ailey's "Legacy" and "New
    // Works" programmes, a run and its return): their credits and venue match
    // too, so the page cannot tell them apart. Ambiguous forms are left to the
    // full-title matcher.
    // A dated item only needs to be told apart from siblings running then: a
    // return engagement and its earlier run (Kramer/Fauci Feb vs Oct 2026) do
    // not overlap, so the publish date settles which one an October review is of.
    // BRO-9420: only a sibling in the SAME market is ambiguous. A West End "It's a Wonderful Life" is not a rival
    // of Broadway's "It's A Wonderful Life: A Live Radio Play": the feed match put NYSR's review on the London
    // show, the cross-market guard refused it, and the Broadway show (dropped here as ambiguous) never got it.
    // BRO-7574: past the show's own press weeks, any sibling still running then is a rival, not only a newly opened one.
    const rivalRuns = item.publishDate && publishedInRunWindow(show, item.publishDate) ? publishedInRunWindow : mayRunOn;
    if (activeShows.some((o) => o.id !== show.id && !differentMarkets(o, show) && titleForms(o).includes(form)
      && (!item.publishDate || rivalRuns(o, item.publishDate)))) continue;
    // A review: the review-only feed, the word "review", or a headline that is the bare title.
    const bare = forms.some((f) => hyphenSpaced(headline.replace(/[_/]+/g, ' ')) === f);
    if (!reviewOnlyFeed && !bare && !(titleLedReviews && titleLedHeadline(headline, forms))
      && !REVIEW_WORD_RE.test(rawText)) continue;
    // Dated by the feed. An undated listing item could be a review of an earlier
    // run of the same show (same cast, so the page check would pass), so it is a
    // candidate only while the show runs now, and confirmOnPage then requires the
    // page's own publish date to fall in the run window (needsPageDate).
    if (item.publishDate) {
      if (!publishedWhileRunning(show, item.publishDate)) continue;
      out.push(publishedInRunWindow(show, item.publishDate) ? { show, form } : { show, form, pastPressWeeks: true });
    } else {
      if (!publishedInRunWindow(show, new Date(nowMs).toISOString().slice(0, 10))) continue;
      out.push({ show, form, needsPageDate: true });
    }
  }
  return out;
}

// A block's edge ends a sentence even with no full stop (<h1>Title</h1><p>At the ...). It stays in pageText as U+2029
// (paragraph separator), which every reader already treats as white space.
const BLOCK_EDGE = '\u2029';
const PAGE_BLOCK_RE = /<\/?(?:title|h[1-6]|p|div|br|hr|li|ul|ol|dl|dt|dd|table|tr|td|th|caption|section|article|header|main|blockquote|figure|figcaption|form|button|option)\b[^>]*>/gi;
/** Visible text of an article page, entity-decoded, scripts and styles dropped. */
function pageText(html) {
  // Nav menus, sidebars ("more reviews" rails) and footers name other shows'
  // casts, which must not confirm this one. Not <article>/<main>: TheaterMania
  // puts the review body outside <article> and uses it only for sidebar teasers.
  return decodeEntities(String(html || '')
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(nav|aside|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, ` ${BLOCK_EDGE} `)
    .replace(PAGE_BLOCK_RE, ` ${BLOCK_EDGE} `)
    .replace(/<[^>]+>/g, ' ')).replace(/\s+/g, collapseSpace);
}
// A long run of white space (empty nested blocks) makes SENTENCE_END_RE's lookbehind quadratic: one page hung it for over 100s.
const collapseSpace = (run) => (run.includes(BLOCK_EDGE) ? BLOCK_EDGE : ' ');

/**
 * Does the article page name this production? A title form, plus one of its own
 * credits (creditNames: cast, director, a writer while the production is new)
 * as whole words. The venue counts only for a show with no credits on file,
 * and only when no other running show the page also names shares that venue
 * (BRO-7401).
 *
 * @param {string} text  visible page text (pageText)
 * @param {object} show
 * @param {{nowMs?: number, otherShows?: Array}} [opts] nowMs: when the item
 *   was published (the young-production writer rule); otherShows: the shows
 *   running now, for the shared-venue rule.
 */
function pageHay(text) { return ` ${hyphenSpaced(String(text || '').replace(/[_/]+/g, ' '))} `; }
/**
 * BRO-9078: pageHay plus the same text with its brackets opened. normalizeTitle deletes "(...)", right for a title but
 * not for a page: UK outlets print the house and the cast in brackets ("Review: The Lives of Others (Adelphi Theatre)",
 * "a Stasi officer (Stephen Dillane)"), so the page check never saw them and answered "not confirmed". The bracket-less
 * half stays: a title interrupted by a bracket still matches there. The "|" keeps a phrase from spanning the two halves.
 */
const BRACKETS_RE = /[()[\]]/;
function openedHay(text) {
  const t = String(text || '');
  return BRACKETS_RE.test(t) ? `${pageHay(t)}|${pageHay(t.replace(/[()[\]]/g, ' '))}` : pageHay(t);
}

/** One spelling for theater/theatre, so a venue compares equal in either (BRO-8945). */
const oneTheatreSpelling = (t) => t.replace(/\btheater(s?)\b/g, 'theatre$1');

/** Does the page text carry one of the show's title forms at all? (A bot wall or paywall stub does not.) */
function pageNamesTitle(text, show) { const hay = openedHay(text); return titleForms(show).some((f) => formInHay(f, hay)); }

/** Does the page text name the show's own house (a form of two or more words)? Theater/theatre compare equal. */
function pageNamesHouse(text, show) {
  const hay = oneTheatreSpelling(openedHay(text));
  return venueForms(show).map(oneTheatreSpelling).some((f) => f.split(/\s+/).length >= 2 && hay.includes(` ${f} `))
    || hayNamesHouseAndCity(hay, show);
}

/**
 * BRO-10446: our "House, City, ST" venues ("Black Ensemble Theater, Chicago, IL") are matched whole (venueForms), and no
 * review prints that string, so 1,900 shows could never be confirmed by their house. A page that gives the house and, anywhere
 * else, the city has named both; the city still tells two Paramounts apart (BRO-7372). `hay` is oneTheatreSpelling(openedHay).
 */
function hayNamesHouseAndCity(hay, show) {
  const [house, city] = String((show && show.venue) || '').split(',').map((x) => oneTheatreSpelling(hyphenSpaced(x.replace(/\(.*?\)|\(.*$/g, ' '))));
  if (!house || !city || GENERIC_VENUES.has(house)) return false;
  const words = house.split(/\s+/);
  const ownWord = words.some((w) => w.length >= 3 && !GENERIC_VENUE_WORDS.has(w) && !PLACE_WORDS.has(w) && !city.split(/\s+/).includes(w));
  return words.length >= 2 && ownWord && hay.includes(` ${house} `) && hay.replaceAll(` ${house} `, ' | ').includes(` ${city} `);
}

/** How often the text prints the show's title (BRO-8945): a review names its show again and again, a passing mention once. */
function titleMentions(text, show) {
  const hay = pageHay(text);
  return Math.max(0, ...titleForms(show).map((f) => hay.split(` ${f} `).length - 1));
}

/**
 * How often the text prints a one-word or common-word title AS a title (BRO-8945): in quotes by itself, or capitalised
 * in the middle of a sentence. "She wanted more" and a sentence that opens "Wanted posters ..." are not the show Wanted.
 * Null for a title distinctive enough that its words alone are proof.
 */
function commonTitlePrinted(text, show) {
  const title = String((show && show.title) || '').trim();
  const norm = hyphenSpaced(title);
  if (!norm || (norm.includes(' ') && !COMMON_WORD_SHOW_TITLES.has(norm))) return null;
  const t = String(text || '').replace(/\s+/g, ' ');
  const esc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const quoted = t.match(new RegExp(`["“‘']${esc}[,.!?;:]?["”’']`, 'gi')) || [];
  const midSentence = t.match(new RegExp(`[\\p{Ll}\\d,;] ${esc}(?![\\p{L}\\p{N}])`, 'gu')) || [];
  return quoted.length + midSentence.length;
}

/**
 * BRO-8190: a review can name nobody we credit. TheaterMania's Blue Man Group review prints the whole title and the
 * Lunt-Fontanne, and no performer, so the page confirmed while our cast list was empty and stopped confirming once it was
 * filled in. Then the show's own house can stand in for a credit (the house rules in pageConfirmsShow still apply), but
 * only when the headline names the show, the page prints its whole title (three words or more) and no other running show
 * carries that title: New York reviews of A Christmas Carol name the Old Vic, whose own staging was running in London.
 * The house must stand beside that whole title (houseBesideTitle): named elsewhere on the page it can be a past home, a
 * tour's last stop or another show's.
 */
function fullTitleReview(show, hay, headline, otherShows) {
  const forms = titleForms(show);
  if (!headline || !forms.length || forms[0].split(/\s+/).length < 3 || !formInHay(forms[0], hay)) return false;
  // "Charles Dickens' A Christmas Carol" is a rival of "A Christmas Carol" too.
  if (otherShows.some((o) => o.id !== show.id && titleForms(o).some((f) => formWithin(forms[0], f)))) return false;
  const head = pageHay(decodeEntities(String(headline)));
  return forms.some((f) => formInHay(f, head));
}
// Anywhere in the sentence (its title and house removed): the show was, or will be, somewhere else.
const ELSEWHERE_RE = / (?:no longer|move[sd]?|moving|heads|heading|come|comes|came|coming|arrive[sd]?|direct|finished|original|originally|previously|formerly|earlier|played|ran|seen|premiered|debuted|closed|left|ended|transfer(?:s|red|ring)?|until|unlike|tour|touring|ago|(?:last|next) (?:year|season|spring|summer|fall|autumn|winter)) /;
// The only words that may stand between the title and its house: "is now playing at the", "opened last night at the",
// "runs from November 12 at the". Any other word ("wowed crowds at", "finished its run at", another show, another town)
// refuses. A refusal only leaves the review to the hourly sweep, as before this rule; a wrong pairing would file it to
// the wrong production.
const MONTH = '(?:january|february|march|april|may|june|july|august|september|october|november|december)';
const TITLE_TO_HOUSE_RE = new RegExp(`^(?:(?:which|that|is|now|currently|has|just|officially|playing|plays|running|runs|onstage|onscreen|opened|opens|open|opening|tonight|last night|this (?:week|month|season)|in (?:previews|a limited run)|from(?= (?:${MONTH}|\\d))|${MONTH}|\\d{1,2}(?:st|nd|rd|th)?|on(?= (?:broadway|${MONTH}))|off|broadway|broadways|at|the) )*$`);
const HOUSE_TO_TITLE_RE = /^(?:(?:is|now) )*(?:presents|presenting|hosts|hosting|houses|staging|(?:new |current )*(?:production|revival|staging) of) (?:the |a )?$/;
// The word before the house: "the Bristol Old Vic" is not the Old Vic.
const LEADS_HOUSE_RE = / (?:at|the|on|broadway|broadways) $/;
// Where a sentence ends: a block's edge, or a stop before a capital or a quote, unless the stop belongs to a short form ("St. Ann's", "J. Smith").
const SENTENCE_END_RE = new RegExp(`${BLOCK_EDGE}|(?<!(?:^|[^\\p{L}])(?:\\p{L}|St|Ste|Dr|Mr|Mrs|Ms|Jr|Sr|Ft|Mt|vs|No)\\.)(?<=[.!?]\\s*["'’”)]*)\\s+(?=\\p{Lu}|["'‘“])`, 'u');
// A clause ends here: "<title> is now playing; at the Lyceum Theatre, a revival opens".
const CLAUSE_MARK_RE = /[;:–—]|\s-+\s/g;
// After the house: "... and is currently in Boston", "... and now plays Boston", "..., and Boston now has it".
const MOVED_ON_RE = / (?:currently in (?!previews )|now (?:at|in|on|playing|running|plays) |(?:and|but) (?:[a-z]+ )?now )/;
/** One sentence says the show, by its whole title, is at this house now: nothing between them but "is now playing at the", nothing in it that points to another place or time. */
function houseBesideTitle(text, show, house, nowMs) {
  const title = oneTheatreSpelling(titleForms(show)[0]);
  const runYear = Number(String(show.previewsStartDate || show.openingDate || '').slice(0, 4)) || new Date(nowMs).getUTCFullYear();
  const [T, H] = [` ${title} `, ` ${house} `];
  const norm = (s) => oneTheatreSpelling(pageHay(s));
  // "Title (the Lyceum Theatre)" reads as "Title at the Lyceum Theatre"; any other bracket stays in the way as one word.
  // (House forms never start with "the": normalizeTitle drops it.)
  const openHouse = (s) => s.replace(/[([]([^()[\]]*)[)\]]/g, (m, inner) => (norm(inner).replace(/^ (?:at )?(?:the )?/, ' ') === H ? ` at ${inner.replace(/^\s*at\s+/i, '')} ` : ' bracketed '));
  return String(text || '').replace(/\s+/g, collapseSpace).split(SENTENCE_END_RE).some((raw) => {
    const sentence = openHouse(raw);
    const s = norm(sentence);
    // The house is looked for outside the title: "The Ghosts of the Kit Kat Club is in Boston" does not name its house.
    const t = s.indexOf(T);
    const h = s.replace(T, ` ${'~'.repeat(T.length - 2)} `).indexOf(H);
    if (t === -1 || h === -1 || (h > 0 && !LEADS_HOUSE_RE.test(s.slice(0, h + 1)))) return false;
    const rest = s.replace(T, ' ~ ').replace(H, ' ~ ');
    if (ELSEWHERE_RE.test(rest) || (rest.match(/\b(?:19|20)\d\d\b/g) || []).some((y) => Number(y) < runYear)) return false;
    // "opened at the Lyceum Theatre and is now playing in Boston"
    const words = (x) => x.split(' ').filter(Boolean).length;
    const [gapStart, gapEnd] = h > t ? [words(s.slice(0, t + T.length)), words(s.slice(0, h + 1))] : [words(s.slice(0, h + H.length)), words(s.slice(0, t + 1))];
    // The clause marks between the two names (a mark inside the title or the house is not one).
    const marks = [...sentence.matchAll(CLAUSE_MARK_RE)].filter(({ index }) => { const n = words(norm(sentence.slice(0, index))); return n >= gapStart && n <= gapEnd; }).map(([m]) => m);
    // "opened at the Lyceum Theatre and is now playing in Boston"
    if (h > t) return !marks.length && TITLE_TO_HOUSE_RE.test(s.slice(t + T.length, h + 1)) && !MOVED_ON_RE.test(s.slice(h + H.length - 1));
    if (/ (?:after|since|following|before) | now in /.test(s.slice(0, h + 1))) return false;
    // "their Broadway debut at the Lunt-Fontanne Theatre: <title>": a colon, or a word that says the house is staging it.
    return marks.length ? gapStart === gapEnd && marks.join('') === ':' : HOUSE_TO_TITLE_RE.test(s.slice(h + H.length, t + 1));
  });
}

const JOINED_HOUSE_MIN = 8; // shorter joins read as ordinary words
function pageConfirmsShow(text, show, { nowMs = Date.now(), otherShows = [], headline = '' } = {}) {
  const hay = openedHay(text);
  if (!titleForms(show).some((f) => formInHay(f, hay))) return false;
  const credits = creditNames(show, nowMs);
  const houseAsCredit = credits.length > 0;
  if (houseAsCredit) {
    if (credits.some((n) => hay.includes(` ${n} `) || hay.includes(` ${n}s `))) return true;
    if (!fullTitleReview(show, hay, headline, otherShows)) return false;
  }
  // A one-word venue ("JACK", "Signature") is too common a word to prove anything from a page:
  // venueForms keeps only forms of two or more words. A form another running show carries too
  // (the same house) cannot tell the two apart, so it is dropped; the show's own stage can stay.
  // BRO-7401: a rival in the very same house (identical venue form) only matters when the page names
  // it too. Off-West End houses keep finished runs "open" with no closing date (Marylebone Theatre's
  // The Smile Of Her and Tartuffe Remixed), and those silent rivals voided Everything Theatre's
  // Speculations review. A form that is only part of a different venue's name ("Old Vic" in
  // "Bristol Old Vic") stays ambiguous whatever the page names, so it is still dropped.
  const rivals = otherShows.filter((o) => o.id !== show.id);
  // A rival named only inside a bracket is a passing mention ("(last seen in Hamlet)"), so it voids nothing (BRO-9078).
  const plainHay = pageHay(text);
  const named = (o) => titleForms(o).some((t) => formInHay(t, plainHay));
  const houseForms = (o) => venueForms(o).map(oneTheatreSpelling);
  // Same house = the rival carries this exact form among its own ("Marylebone Theatre/Main Stage"
  // also yields "Marylebone Theatre"); then only a rival the page names voids it.
  // BRO-8820: a form inside a longer house name ("Park Theatre" in "Troubadour Wembley Park Theatre") is not
  // ambiguous when the item's own headline gives this house as the production's house (the headline's last words,
  // or right after "at"), none of the longer name's other words are in the headline, and the page names neither the
  // rival nor any longer piece of its house ("Wembley Park Theatre"): The Spy in the Stalls' "MISS BENNET: CHRISTMAS
  // AT PEMBERLEY ★★★★ Park Theatre". A headline with no house, or one naming it in passing ("Old Vic star turns to
  // horror"), keeps the old rule. Only publisher headlines are passed in (never census slugs, ship-check).
  // BRO-8945: "Theater at St. Jean's" (our data) is "Theatre at St. Jean's" on the page; with no credits on file the
  // spelling alone refused Kilgallen.
  const venueHay = oneTheatreSpelling(hay);
  const headHay = headline ? oneTheatreSpelling(openedHay(decodeEntities(String(headline)).replace(RATING_GLYPHS_RE, ' ').replace(/[.,;:!?)\]'"’”\s]+$/, ''))) : '';
  // BRO-8610: or as a comma-separated part, when every part after it (up to the "|") is a stage of the house, a street number
  // or London for a London show: "Dog Mom by Tate Elizabeth Hanyok, Southwark Playhouse, The Little | until ..." was refused
  // because Jane Eyre was running at "Southwark Playhouse Elephant". "Annie, Park Theatre, Birmingham" names another house.
  const headParts = headline ? decodeEntities(String(headline)).split('|')[0].split(',').map((x) => oneTheatreSpelling(hyphenSpaced(x))) : [];
  const inLondon = show.category === 'west-end' || show.category === 'off-west-end';
  const placesHouse = (p) => /^(?:the )?(?:little|large|studio|main house|main stage|downstairs|upstairs)(?: \d)?$/.test(p) || /^\d+[a-z]? /.test(p)
    || (inLondon && /^london(?: [a-z]{1,2} ?\d.*)?$/.test(p));
  const headlineGivesHouse = (f) => headHay.trimEnd().endsWith(` ${f}`) || headHay.includes(` at ${f} `)
    || (headParts.includes(f) && headParts.slice(headParts.indexOf(f) + 1).every(placesHouse));
  const extraWords = (f, x) => x.split(/\s+/).filter((w) => w.length >= 3 && !f.split(/\s+/).includes(w));
  // Every run of the longer name's words that holds ours and more ("wembley park theatre", "troubadour wembley park theatre").
  const longerPieces = (f, x) => {
    const w = x.split(/\s+/); const out = [];
    for (let i = 0; i < w.length; i++) for (let j = i + 1; j <= w.length; j++) {
      const piece = w.slice(i, j).join(' ');
      if (piece !== f && formWithin(f, piece)) out.push(piece);
    }
    return out;
  };
  const headlineClears = (f, x) => headlineGivesHouse(f) && !extraWords(f, x).some((w) => headHay.includes(` ${w} `))
    && !longerPieces(f, x).some((piece) => venueHay.includes(` ${piece} `));
  // BRO-9430: nor does a rival the page names when the publisher's headline is this whole title at this house and "review".
  // WhatsOnStage ends each page with links to its reviews of the same house's other shows: "The Smile of Her at Marylebone
  // Theatre – review" (finished, still "open" with no closing date) voided Speculations. A rival of the same title still does.
  const ownReview = !!headline && headlineIsLabelledReview(headline, show);
  const sameTitle = (o) => titleForms(o).some((t) => titleForms(show).includes(t));
  const voids = (f, o) => {
    const g = houseForms(o);
    if (g.some((x) => x.replace(/ /g, '') === f.replace(/ /g, ''))) return named(o) && (!ownReview || sameTitle(o)); // joined or spaced, one house
    return g.some((x) => formWithin(f, x) && (named(o) || !headHay || !headlineClears(f, x)));
  };
  // BRO-10446: unless the page also names another running show of the same house, the rule voids() keeps below.
  const sameVenue = (o) => hyphenSpaced(String(o.venue || '').split(',').slice(0, 2).join(',')) === hyphenSpaced(String(show.venue || '').split(',').slice(0, 2).join(','));
  if (!houseAsCredit && hayNamesHouseAndCity(venueHay, show) && !rivals.some((o) => sameVenue(o) && named(o))) return true;
  return houseForms(show)
    .filter((f) => f.split(/\s+/).length >= 2 && !rivals.some((o) => voids(f, o)))
    // BRO-9900: publishers also join a house's words ("AsylumNYC" for our "Asylum NYC"), and a show with no credits
    // on file has only its venue to confirm it. oneTheatreSpelling cannot reach inside a joined word, so try both.
    .some((f) => {
      if (venueHay.includes(` ${f} `)) return !houseAsCredit || houseBesideTitle(text, show, f, nowMs);
      if (houseAsCredit) return false;
      const joined = f.replace(/ /g, '');
      return joined.length >= JOINED_HOUSE_MIN && [joined, joined.replace('theatre', 'theater')].some((j) => venueHay.includes(` ${j} `));
    });
}

/**
 * BRO-7372: a fingerprint of the code that decides "this page confirms this show". The poller
 * stamps its "did not confirm" cache with it and drops the whole cache when it changes, so a
 * fix to the confirmation rules takes effect on the next run instead of after the 7-day TTL.
 * Derived from the functions' own source, so nobody has to remember to bump a version.
 */
function confirmLogicFingerprint() {
  // The whole module's source: the decision leans on helpers and constants (computeTitleForms,
  // GENERIC_VENUES, credit regexes...) a per-function list would miss. A harmless edit to this
  // file drops the cache once; a missed rule change would keep stale verdicts for 7 days.
  const fs = require('fs');
  // bundle-safe-ok: lazy, called only by the poller scripts, never from a Next route
  const src = [__filename, require.resolve('./title-match'), require.resolve('./contested-title'), require.resolve('./title-match-elsewhere')].map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  return require('crypto').createHash('sha1').update(src).digest('hex').slice(0, 12);
}

/**
 * Build the list of qualifying outlets from reviews.json + shows.json.
 * Returns outletIds for outlets that reviewed ≥minShowCount distinct shows
 * that opened within the past lookbackDays.
 *
 * @param {Array}  allReviews    - reviews array from reviews.json
 * @param {Array}  allShows      - shows array from shows.json
 * @param {Set}    skipOutlets   - outletIds to exclude (dedicated scrapers, etc.)
 * @param {Object} [opts]
 * @param {number} [opts.minShowCount=5]
 * @param {number} [opts.lookbackDays=120]
 * @returns {string[]} sorted by review count descending
 */
function deriveQualifyingOutlets(allReviews, allShows, skipOutlets, opts = {}) {
  const { minShowCount = 5, lookbackDays = 120 } = opts;
  const cutoff = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);

  const recentShows = new Set(
    allShows
      .filter(s => {
        const d = s.openingDate || s.previewsStartDate;
        return d && new Date(d) >= cutoff;
      })
      .map(s => s.id)
  );

  const outletShowSets = {};
  for (const review of allReviews) {
    if (!recentShows.has(review.showId)) continue;
    const id = review.outletId;
    if (!id || skipOutlets.has(id)) continue;
    if (!outletShowSets[id]) outletShowSets[id] = new Set();
    outletShowSets[id].add(review.showId);
  }

  return Object.entries(outletShowSets)
    .filter(([, s]) => s.size >= minShowCount)
    .sort((a, b) => b[1].size - a[1].size)
    .map(([id]) => id);
}

/**
 * Merge the dynamically-derived qualifying outlets with the "always-on" outlets
 * we've explicitly configured a dedicated strategy for (RSS/sitemap/WP API).
 *
 * Why: deriveQualifyingOutlets gates on review volume (≥minShowCount shows/4mo),
 * which is right for SERP-fallback outlets discovered from reviews.json. But an
 * outlet with a hand-configured strategy is high-value by definition and must be
 * polled EVERY run even when its show count is below the gate — otherwise it
 * depends solely on per-show SERP timing, which silently drops late/low-rank
 * reviews. That gap missed The Recs' 5-star The Lost Boys review (2026-04).
 *
 * Order: derived outlets first (sorted by volume), then any configured outlets
 * not already present. Skip-listed outlets are excluded from both sources.
 *
 * @param {string[]} derived       - output of deriveQualifyingOutlets
 * @param {string[]} configuredIds - outletIds with an explicit strategy config
 * @param {Set}      skipOutlets   - outletIds to exclude
 * @returns {string[]} deduped union
 */
function mergeAlwaysOnOutlets(derived, configuredIds, skipOutlets = new Set()) {
  const seen = new Set();
  const out = [];
  for (const id of [...derived, ...configuredIds]) {
    if (!id || skipOutlets.has(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Parse an RSS 2.0 / Atom feed XML string and return articles published
 * within the lookback window.
 *
 * @param {string} xml
 * @param {Date}   cutoff
 * @returns {Array<{url: string, headline: string, publishDate: string|null}>}
 */
// An unparseable date is an Invalid Date — truthy, never `< cutoff`, and its
// toISOString() throws RangeError, which used to abort the whole outlet
// (BRO-4185). Treat it as "no date" instead.
function parseFeedDate(dateMatch) {
  if (!dateMatch) return null;
  const d = new Date(dateMatch[1].trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

// Item description/summary as plain text, kept only as production-credit context
// for findMatchingShows (never matched against titles). Off Off Online titles a
// review just "Fish" and names the playwright only in the description.
function feedText(body, tags) {
  for (const tag of tags) {
    const m = body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i'));
    if (!m) continue;
    return m[1].replace(/<!\[CDATA\[|\]\]>/g, '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&#(\d+);/g, (m, n) => { const c = Number(n); return c <= 0x10ffff ? String.fromCodePoint(c) : m; })
      .replace(/&nbsp;/g, ' ').replace(/[\u00a0\u2007\u202f]/g, ' ')
      .replace(/\s+/g, ' ').trim().slice(0, 800);
  }
  return '';
}

/**
 * True when the text is an XML document whose root element is one of `roots`
 * (the first tag after BOM, declaration, stylesheet PIs, comments and doctype).
 * A proxied fetch can return a 200 block or interstitial page that a parser
 * would read as an empty feed ("no new reviews") instead of a failure, and an
 * HTML page that merely mentions <rss somewhere must not pass (BRO-6340).
 */
function hasXmlRoot(text, roots) {
  const body = String(text || '')
    .replace(/^\uFEFF/, '')
    .replace(/^(?:\s+|<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)*/i, '');
  const m = body.match(/^<([A-Za-z][\w:.-]*)/);
  return !!m && roots.some(r => r.toLowerCase() === m[1].toLowerCase());
}

/** RSS 2.0, Atom or RSS 1.0 (RDF) feed. */
function looksLikeFeed(text) {
  return hasXmlRoot(text, ['rss', 'feed', 'rdf:RDF']);
}

/** XML sitemap or sitemap index. */
function looksLikeSitemap(text) {
  return hasXmlRoot(text, ['urlset', 'sitemapindex']);
}

function parseRssFeed(xml, cutoff) {
  const items = [];

  // RSS 2.0 items
  // `<item[\s>]` also matches RSS 1.0's `<item rdf:about="…">` (BRO-4185).
  const itemMatches = [...xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)];
  for (const [, body] of itemMatches) {
    const urlMatch = body.match(/<link>([^<]+)<\/link>/) || body.match(/<guid[^>]*>([^<]+)<\/guid>/);
    const titleMatch = body.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const dateMatch = body.match(/<pubDate>([^<]+)<\/pubDate>/i) || body.match(/<published>([^<]+)<\/published>/i);
    if (!urlMatch) continue;
    const url = urlMatch[1].trim();
    // BRO-8743: decode every entity, not just &amp;/&lt;/&gt;. WordPress feeds write the dash as &#8211; and the
    // apostrophe as &#8217;: "Fly, You Fool &#8211; Southwark Playhouse" never read as "<Show> – <Venue>".
    const headline = titleMatch ? stripTypedTags(decodeEntities(titleMatch[1])).trim() : '';
    const pubDate = parseFeedDate(dateMatch);
    if (pubDate && pubDate < cutoff) continue;
    if (!url.startsWith('http')) continue;
    const author = feedText(body, ['dc:creator', 'author']) || null; // BRO-7471: read by feedItemCritic for allow-listed outlets only
    const categories = [...body.matchAll(/<category[^>]*>([\s\S]*?)<\/category>/gi)]
      .map((m) => decodeEntities(m[1].replace(/<!\[CDATA\[|\]\]>/g, '')).trim())
      .filter((c) => PLAY_TAG_RE.test(c) || CONTENT_TYPE_TAG_RE.test(c)); // BRO-8125: the only tags read
    items.push({ url, headline, publishDate: pubDate ? publishedStampToLocalDate(pubDate, url) : null, description: feedText(body, ['description']), author,
      ...(categories.length ? { categories } : {}) });
  }

  // Atom entries
  const entryMatches = [...xml.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/gi)];
  for (const [, body] of entryMatches) {
    // Prefer rel="alternate"; accept either quote style (Blogger emits href='…').
    const urlMatch = body.match(/<link[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
      || body.match(/<link[^>]+href=["']([^"']+)["']/i)
      || body.match(/<id>([^<]+)<\/id>/);
    const titleMatch = body.match(/<title[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/i);
    const dateMatch = body.match(/<published>([^<]+)<\/published>/i) || body.match(/<updated>([^<]+)<\/updated>/i);
    if (!urlMatch) continue;
    const url = urlMatch[1].trim();
    const headline = titleMatch ? stripTypedTags(decodeEntities(titleMatch[1])).trim() : ''; // BRO-8743: all entities, as above
    const pubDate = parseFeedDate(dateMatch);
    if (pubDate && pubDate < cutoff) continue;
    if (!url.startsWith('http')) continue;
    const author = feedText(body, ['name', 'dc:creator']) || null; // Atom <author><name>
    items.push({ url, headline, publishDate: pubDate ? publishedStampToLocalDate(pubDate, url) : null, description: feedText(body, ['summary']), author });
  }

  return items;
}

// BRO-8125: NYT reviews with no "review" in the headline or slug (35 of 229 since 2025-06 have none in the slug: The
// Lives of Others, "A Vibrating Rage Runs Through 'Elektra' and 'La Distance'"). The feed's own data tells them from
// features and news: the byline (one critic who reviews for the outlet; reporters write the closing and recoupment news)
// and the show tags ("Spring Awakening (Play)"). A tag names the show, so the URL slug is never read for these items.
const PLAY_TAG_RE = /^(.+?)\s+\(Play\)$/;
const CONTENT_TYPE_TAG_RE = /^Content Type:/i; // "Personal Profile", "Service": features, never on a review
// Critics write features too: "How Frankie Valli and 'Jersey Boys' Hit a High Note", "To Look Military Sharp, 'A Few Good Men' ...".
const FEATURE_LEAD_RE = /^(?:how|why|what|when|where|who|meet|inside|behind|to)\b/i;
const UNLABELED_MAX_SHOW_TAGS = 3; // a combined review; the "closing in January" lists carry a dozen
const UNLABELED_DAYS_PAST = 10;
const OUTLET_CRITIC_MIN_REVIEWS = 3;
const criticKey = (n) => foldDiacritics(String(n || '')).toLowerCase().replace(/[^a-z]+/g, ' ').trim();

/** The show titles an item's feed tags name, as one match text ("Penelope (Play)" -> "Penelope"). */
function playTagTitles(categories) {
  return (categories || []).map((c) => (PLAY_TAG_RE.exec(c) || [])[1]).filter(Boolean);
}

/** Folded names of critics with OUTLET_CRITIC_MIN_REVIEWS+ reviews on file for the outlet. */
function outletCritics(allReviews, outletId) {
  const n = new Map();
  for (const r of allReviews || []) {
    if (!r || r.outletId !== outletId || !r.criticName) continue;
    const k = criticKey(r.criticName);
    n.set(k, (n.get(k) || 0) + 1);
  }
  return new Set([...n].filter(([k, c]) => k && k !== 'unknown' && c >= OUTLET_CRITIC_MIN_REVIEWS).map(([k]) => k));
}

/** May an item with no review word be a review at all? One critic's byline, no profile/service tag, no news or list wording. */
function unlabeledItemMayBeReview(item, critics) {
  if (!item || !item.author || !critics.has(criticKey(item.author))) return false;
  const cats = item.categories || [];
  if (cats.some((c) => CONTENT_TYPE_TAG_RE.test(c)) || playTagTitles(cats).length > UNLABELED_MAX_SHOW_TAGS) return false;
  const { isListicleHeadline } = require('./listicle-headline');
  const headline = String(item.headline || '').trim();
  return !FEATURE_LEAD_RE.test(headline) && !headlineLooksLikeNews(headline) && !isListicleHeadline(headline);
}

/** "Why <Show> Is Extending": news or a feature by its headline alone. A page check cannot tell (the page names the show and
 *  its cast), so items for shows past the normal window are refused on it. A headline that says "review" never is. */
function headlineReadsAsFeature(headline) {
  const t = String(headline || '').trim();
  return !/\breview\b/i.test(t) && (FEATURE_LEAD_RE.test(t) || headlineLooksLikeNews(t));
}

/** ...and of this show: published 0-10 days after its stored opening date (features run before or long after). */
function unlabeledReviewDateOk(publishDate, show) {
  const d = Math.floor((toDateMs(publishDate) - toDateMs(show && show.openingDate)) / 86400000);
  return d >= 0 && d <= UNLABELED_DAYS_PAST; // NaN (no date) is false
}

// ...and its page must read as a review: NYT reviews close with an info box ("Through Dec. 20 at the Lortel, Manhattan;
// ... Running time: 2 hours"). Of NYT pieces since 2025-06, 189 of 201 labeled and 22 of 34 label-less reviews on the
// site have it; 5 of 34 label-less pieces marked as non-reviews do, 4 of those by a reporter or in a list (refused earlier).
// The "at <house>" is required: "through Dec. 20" alone turns up in any feature. No page (NYT blocks the fetch) or no box means not filed: the item is tried again
// the next day, and the aggregator gap sweep still files what this never confirms.
const INFO_BOX_RUN_RE = /(?:Through|Until)\s+(?:Jan|Feb|March|April|May|June|July|Aug|Sept|Oct|Nov|Dec)[a-z]*\.?\s+\d{1,2}(?:,\s+\d{4})?,?\s+at\s/;
// An open run has no end date: "At the Shubert Theater, Manhattan; galileomusical.com . Running time: 2 hours".
const INFO_BOX_OPEN_RUN_RE = /;\s+[\w.-]+\.[a-z]{2,}\s*\.\s+Running time:/;
function unlabeledPageReadsAsReview(text) {
  const t = String(text || '');
  return INFO_BOX_RUN_RE.test(t) || INFO_BOX_OPEN_RUN_RE.test(t);
}

// BRO-8034 (third miss, Matthew Bourne's Cinderella 2026-12-10): FT headlines some reviews as a sentence ("Matthew Bourne's
// Blitz-era Cinderella finds romance amid the rubble"), which no headline rule can tell from a feature ("National Theatre
// to stage Cloud 9"). The article page can: FT closes a review with its rating and run, "★★★★☆ To January 13,
// nationaltheatre.org.uk"; features carry no stars.
// The rating line is the stars, then the run's dates, ending at the booking site (the next paragraph is not part of it).
// Stars with no dates after them ("Hamlet ★★★★☆" in a related-stories box) are another piece's rating.
const MONTH_DAY_RE = /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+\d{1,2}\b/i;
function ratingLines(text) {
  return [...String(text || '').matchAll(/[\u2605\u2606]{5}([^\u2605\u2606]{0,120})/g)]
    .map(([, tail]) => (/^[^]*?\b[a-z0-9-]+\.(?:com|co\.uk|org\.uk|org|net|uk|eu|[a-z]{2})\b/i.exec(tail) || [tail])[0])
    .filter((line) => MONTH_DAY_RE.test(line));
}
function pageIsStarRated(text) { return ratingLines(text).length > 0; }
/** The rating line is this production's: it gives the show's last night AND its house. Either alone is not
 *  proof (another city's run can end the same day; another show plays the same house). Used when the page names none of the
 *  credits on file, or breaks the title up as Cinderella's does. */
function starLineNamesRun(text, show) {
  const end = /^\d{4}-(\d{2})-(\d{2})/.exec(String((show && show.closingDate) || ''));
  if (!end) return false;
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'][Number(end[1]) - 1];
  const lastNight = new RegExp(`\\bto\\s+${month}[a-z]*\\.?\\s+${Number(end[2])}\\b`, 'i');
  const houses = headlineHouses(show, venueForms(show)).filter((f) => f.split(/\s+/).length >= 2).map(oneTheatreSpelling);
  return ratingLines(text).some((line) => lastNight.test(line)
    && houses.some((f) => oneTheatreSpelling(pageHay(line)).includes(` ${f} `)));
}

/** The info box names this production by title and house ("Elektra Through Dec. 13 at the Polonsky Shakespeare Center"):
 *  proof enough when the review names none of the cast on file. */
function infoBoxNamesShow(text, show) {
  const t = String(text || '');
  const houses = venueForms(show).filter((f) => f.split(/\s+/).length >= 2);
  for (const m of t.matchAll(new RegExp(INFO_BOX_RUN_RE.source, 'g'))) {
    const before = pageHay(t.slice(Math.max(0, m.index - 100), m.index));
    const after = pageHay(t.slice(m.index, m.index + 160));
    if (titleForms(show).some((f) => formInHay(f, before)) && houses.some((f) => after.includes(` ${f} `))) return true;
  }
  return false;
}

// BRO-7471: where a feed item names the critic. The poller filed every feed stub as critic "Unknown", so
// it landed on <outlet>--unknown.json; when that slot already held a flagged record (a promo or news piece
// rejected as not_a_review) the writer refused the real review (flagged-filename-collision). The Afronauts'
// WhatsOnStage review (2026-11-24) was refused that way at 12:51 and the sweep filed it at 13:33.
//   'description-pipe': WhatsOnStage's dc:creator is the uploader ("tomm", "awood"); the critic opens the
//                       description: "Sarah Crompton| Chris Fung's thriller ... ||London|tags".
//   'dc-creator':       the feed author IS the critic. Only outlets whose dc:creator matched the stored
//                       criticName on every known review (>=5, 0 mismatches, 2026-12-05 check over the live
//                       feeds vs reviews.json). Feeds that carry an editor, an uploader or the outlet name
//                       (theater-life, theatreandtonic, all-that-dazzles-uk, thereviewshub, the-recs) are
//                       left out on purpose: a wrong name on a review is worse than "Unknown".
const FEED_BYLINE_SOURCES = Object.freeze({
  whatsonstage: 'description-pipe',
  'afridiziak-theatre-news': 'dc-creator', 'city-am': 'dc-creator', culturesauce: 'dc-creator',
  'exeunt-magazine': 'dc-creator', 'josh-at-the-movies': 'dc-creator', liamodell: 'dc-creator',
  'new-york-notebook': 'dc-creator', nypost: 'dc-creator', 'off-off-online': 'dc-creator',
  onceaweektheatre: 'dc-creator', 'one-minute-critic': 'dc-creator', 'pages-on-stages': 'dc-creator',
  pinkprincetheatre: 'dc-creator', reviewsgate: 'dc-creator', stageandcinema: 'dc-creator',
  theartsdispatch: 'dc-creator', 'theatre-vibe': 'dc-creator', thewrap: 'dc-creator',
  unmissabletheatre: 'dc-creator', viewfromthegods: 'dc-creator',
});

/**
 * PURE. The critic a feed item names, or null (the caller files "Unknown" as before).
 * Only for outlets in FEED_BYLINE_SOURCES, and only a name that reads as a person.
 */
function feedItemCritic(outletId, item) {
  const how = FEED_BYLINE_SOURCES[outletId];
  if (!how || !item) return null;
  let raw = null;
  if (how === 'description-pipe') {
    // WhatsOnStage's own shape only: "<Name>| <standfirst> ||<Region>|<tags>" (no space before the first pipe).
    const d = String(item.description || '');
    // BRO-9430: the region list can name several places ("||London,Tour|"); a touring review read as no byline.
    const m = /\|\|[A-Za-z ,-]*\|/.test(d) ? d.match(/^\s*([^|\s][^|]{1,58}[^|\s])\|/) : null;
    raw = m ? m[1] : null;
  } else if (how === 'dc-creator') {
    raw = item.author || null;
  }
  if (!raw) return null;
  const { isPlausiblePersonName, isJunkCriticName } = require('./byline-recovery');
  const name = String(raw).replace(/\s+/g, ' ').trim();
  return isPlausiblePersonName(name) && !isJunkCriticName(name) ? name : null;
}

/**
 * BRO-7821: a byline-less feed stub files as "<outlet>--unknown.json". When that slot already holds a
 * FLAGGED file with a different url (a wrong-production stub from an earlier run: The Reviews Hub's
 * Newcastle "Jack and the Beanstalk" on the Hackney Empire show), the writer refuses the write
 * (flagged-filename-collision, BRO-3182) and the real review waits for the sweep: Jack and the Beanstalk
 * – Hackney Empire, London (posted 2026-12-04 17:12) was refused by the 19:21 window run and every run
 * after it, and audit-aggregator-gap filed it 2026-12-05 12:50.
 * Most such refusals ARE other productions (Greenwich and Colchester Jacks, an Edinburgh Christmas Carol)
 * and stay refused. So the retry runs only when the headline names THIS show's title at THIS show's own house
 * (never read from the URL slug) and does not read as news; it then reads the critic from the article page and files under that
 * name. The named slot must be free or hold this url (slotCritic, i.e. stubCriticName), so nothing merges
 * into another review.
 * BRO-9494: some outlets never print the house. New York Theatre Guide headlines "'Spring Awakening' Off-Broadway review
 * — ..." on an undated listing, and its slot held a 2017 review of another production, so the 2026-12-14 review was
 * refused until someone filed it by hand. Such a headline (headlineIsMarketReview) also gets the page read, but
 * the page must then prove the production: dated inside this show's run and naming its credits or house (the poller's
 * own page check, pageConfirmsShow). The page's date is passed on to write() for an undated item.
 * BRO-8618: so does "Review: <Title> at <House>" (headlineIsLabelledReview). Theatre Weekly headlines every review that way,
 * and its slot was held by a rejected "First look images" page on Nine Night, Club NVRLND, Cranford and One Day, so
 * the poller read and confirmed each review and then refused to file it.
 * BRO-10421: and so do the title-and-house forms of The Arts Desk, The Spy in the Stalls and British Theatre Guide
 * (itemIsTitleHouseReview); `description` is the feed item's own, where British Theatre Guide names the house.
 * Returns { retried: false, reason } or { retried: true, criticName, result }.
 */
async function collisionBylineRetry({ show, url, headline, outletId, publishDate, description = '', fetchHtml, slotCritic, write, rivalShows = [] }) {
  // Read from the headline only, never the URL slug (CLAUDE.md: no metadata from URLs). The headline must
  // be "<this show's title> – <this show's house>[, City]" (headlineIsTitleAtVenue): the house alone would let
  // another production at the same house (its next panto, a one-night gig) be filed under this show.
  if (!show) return { retried: false, reason: 'not-title-at-venue' };
  // A "<Title>, <House> review - <standfirst>" headline is a review whatever its standfirst says ("enjoyable transfer of ...").
  const titleHouse = itemIsTitleHouseReview({ headline, description }, show);
  if ((!titleHouse && headlineLooksLikeNews(headline)) || /\binterview/i.test(String(headline || ''))) return { retried: false, reason: 'reads-as-news' };
  const byHouse = headlineIsTitleAtVenue(headline, show, { loose: true });
  const labelled = !byHouse && headlineIsLabelledReview(headline, show);
  if (!byHouse && !labelled && !titleHouse && !headlineIsMarketReview(headline, show)) return { retried: false, reason: 'not-title-at-venue' };
  let html = null;
  try { html = await fetchHtml(url); } catch { html = null; }
  if (!html) return { retried: false, reason: 'fetch-failed' };
  let date = publishDate || null;
  if (!byHouse) {
    // The page's own date counts even when the feed has one: an old review posted again carries a fresh feed date (BRO-10421).
    const pageDate = require('./article-extractor').extractPublishDate(String(html), url) || null;
    date = date || pageDate;
    if (!date || !publishedInRunWindow(show, date) || (pageDate && !publishedInRunWindow(show, pageDate))) return { retried: false, reason: 'not-dated-in-run' };
    if (!pageConfirmsShow(pageText(html), show, { nowMs: toDateMs(date), otherShows: rivalShows, headline })) return { retried: false, reason: 'page-not-confirmed' };
  }
  // The shared page-byline reader (outlet rules, excludeNames veto), never extractAuthorFromHtml directly (BRO-7792).
  const { readPageBylineForShow } = require('./page-byline-for-show');
  const { isPlausiblePersonName, isJunkCriticName } = require('./byline-recovery');
  const excludeNames = [...(show.cast || []), ...(show.creativeTeam || [])].map((p) => p && p.name).filter(Boolean);
  let name = null;
  try { name = readPageBylineForShow({ html: String(html), text: '', url, outletId, excludeNames, publishDate: date }).criticName; } catch { name = null; }
  name = name ? String(name).replace(/\s+/g, ' ').trim() : null;
  if (!name || !isPlausiblePersonName(name) || isJunkCriticName(name)) return { retried: false, reason: 'no-byline' };
  const critic = slotCritic(name);
  if (!critic || String(critic).toLowerCase() === 'unknown') return { retried: false, reason: 'named-slot-taken' };
  return { retried: true, criticName: critic, result: write(critic, date) };
}

/**
 * Extract article URLs from a WordPress REST API response.
 *
 * @param {Array}  posts   - Array of WP post objects
 * @param {Date}   cutoff
 * @returns {Array<{url: string, headline: string, publishDate: string}>}
 */
function parseWpApiPosts(posts, cutoff) {
  const items = [];
  for (const post of posts) {
    const url = post.link || post.url;
    const headline = post.title?.rendered || post.title || '';
    const rawDate = post.date || post.date_gmt;
    if (!url || !rawDate) continue;
    const pubDate = new Date(rawDate);
    if (pubDate < cutoff) continue;
    // post.date is the site's local wall-clock stamp (no zone): its date part IS the calendar date.
    // Only the date_gmt fallback is UTC and needs converting (BRO-5499).
    const publishDate = post.date ? String(post.date).slice(0, 10) : publishedStampToLocalDate(`${String(post.date_gmt).slice(0, 19)}Z`, url);
    // BRO-8820: block tags become a space (anchorText, BRO-8189). The Spy in the Stalls' title.rendered is
    // "MISS BENNET: CHRISTMAS AT PEMBERLEY</br></br><span>★★★★</span></br></br><font>Park Theatre</font>"; stripped
    // bare it read "...PEMBERLEY★★★★Park Theatre", so the venue veto never saw "Park" and dropped the review.
    items.push({ url, headline: anchorText(String(headline)), publishDate });
  }
  return items;
}

/**
 * Parse an XML sitemap and return URLs matching the filter that are >= cutoff.
 *
 * Handles the missing-<lastmod> case: if an entry lacks <lastmod>, it is
 * INCLUDED (not dropped) — the caller's active-show filter is the safety net.
 * This prevents a CDN-cached sitemap with no <lastmod> from silently zeroing out
 * the feed (the failure mode that plagued the broken Vulture RSS strategy).
 *
 * @param {string}  xml
 * @param {Date}    cutoff
 * @param {RegExp}  [urlFilter]  — only return URLs matching this pattern
 * @returns {Array<{url: string, headline: null, publishDate: string|null}>}
 */
function parseSitemapXml(xml, cutoff, urlFilter) {
  const items = [];
  const urlBlocks = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/gi)];
  for (const [, body] of urlBlocks) {
    const locMatch = body.match(/<loc>([^<]+)<\/loc>/);
    if (!locMatch) continue;
    const url = locMatch[1].trim();
    if (!url.startsWith('http')) continue;
    if (urlFilter && !urlFilter.test(url)) continue;

    const lastmodMatch = body.match(/<lastmod>([^<]+)<\/lastmod>/);
    if (lastmodMatch) {
      const lastmod = new Date(lastmodMatch[1].trim());
      if (!isNaN(lastmod) && lastmod < cutoff) continue;
    }
    // No <lastmod> → include (don't silently drop — see function comment)

    // lastmod is a UTC instant: store the publisher-local date, not the UTC day (BRO-5499)
    items.push({ url, headline: null, publishDate: lastmodMatch ? publishedStampToLocalDate(lastmodMatch[1].trim(), url) : null });
  }
  return items;
}

/**
 * PURE (BRO-7470). Sitemap <lastmod> that a CMS rewrote in bulk is not a publish date.
 * londontheatre.co.uk and newyorktheatreguide.com stamp EVERY review with the regeneration
 * day (2026-12-05: 1373 of 1373 and 1004 of 1004 review entries inside a 2-day span), so a
 * 7-day lookback read the whole archive as "this week" and filed 2000-2018 reviews under
 * 2026 shows with publishDate 2026-12-01 (Nine Night's 2018 Trafalgar Studios review went
 * live on the 2026 Kiln run). No outlet publishes BULK_LASTMOD_MIN_SAME_DAY reviews on one
 * day, so that many in-window items on one lastmod day means the dates are bulk-touched.
 * Several sources were flagged by hand (ignoreLastmod) after their own incident; this
 * catches the next one without a flag.
 */
const BULK_LASTMOD_MIN_SAME_DAY = 50;
function bulkTouchedLastmod(items, { minSameDay = BULK_LASTMOD_MIN_SAME_DAY } = {}) {
  const byDay = new Map();
  for (const it of items || []) {
    const d = it && it.publishDate ? String(it.publishDate).slice(0, 10) : null;
    if (d) byDay.set(d, (byDay.get(d) || 0) + 1);
  }
  let day = null, count = 0;
  for (const [d, n] of byDay) if (n > count) { day = d; count = n; }
  const days = [...byDay].filter(([, n]) => n >= minSameDay).map(([d]) => d);
  return { bulk: count >= minSameDay, day, count, days };
}

/**
 * Items with their untrusted lastmod dates dropped (all of them, or only those on `days`, the
 * bulk-touched days), marked dateUntrusted so the poller page-confirms them and dates them from the page.
 */
function undateItems(items, days = null) {
  const only = days ? new Set(days) : null;
  return (items || []).map((i) => (only && !(i.publishDate && only.has(String(i.publishDate).slice(0, 10)))
    ? i : { ...i, publishDate: null, dateUntrusted: true }));
}

/**
 * PURE (BRO-7470). Title matches that still go through the page check (pageConfirmAll outlets,
 * census items, closed shows). An UNDATED item could be an earlier run's review (same title and
 * cast, so the credit check passes), so like findPageConfirmCandidates it needs the page's own
 * publish date inside the show's run (needsPageDate). Census items read with ignoreLastmod
 * or bulk-touched lastmod are undated; before this they were confirmed with no date check.
 */
function feedMatchCandidates(feedMatched, { confirmAll = false, publishDate = null, needsPage = () => false } = {}) {
  return (feedMatched || []).filter((show) => confirmAll || show.status === 'closed' || needsPage(show))
    .map((show) => (publishDate ? { show, form: 'feed-match' } : { show, form: 'feed-match', needsPageDate: true }));
}

/**
 * BRO-8034: outlets whose article URLs are opaque (ft.com/content/<uuid>) and whose
 * reviews a generic `site:` query never surfaces: the one query for the whole outlet
 * returns 10 of the outlet's newest theatre pieces, so a given show's review is
 * usually not among them. financialtimes was missed on 4 openings (Lives of Others,
 * Cloud 9, Desire Under the Elms, Eurotrash) and only found later by the aggregator
 * sweep. These outlets are queried once PER SHOW, by title, instead.
 */
const PER_SHOW_SERP_OUTLETS = new Set(['financialtimes']);
// PER_SHOW_SERP_MAX env overrides the cap; 0 switches per-show queries off (kill switch).
const PER_SHOW_SERP_MAX = (() => { const n = parseInt(process.env.PER_SHOW_SERP_MAX || '30', 10); return Number.isFinite(n) && n >= 0 ? n : 30; })();

const PER_SHOW_PRIORITY_CATEGORIES = new Set(['west-end', 'off-west-end', 'broadway']);
const NY_SUN_PRIORITY_CATEGORIES = new Set(['broadway', 'off-broadway']);

/**
 * BRO-8034 (second pass): the SERP queries for one show on a per-show outlet, in the order to try them. The
 * first version (`site:ft.com "<full title>" review`, one query) was live when Adriana Mater (2026-11-28) was
 * missed again. Live probes 2026-12-08 showed no single phrasing finds every FT review:
 * - the full listing title "Adriana Mater - English National Opera" returns nothing (FT prints "Adriana Mater,
 *   English National Opera — ..."): the phrase is the title before a " - Company/Venue" qualifier
 *   (listingSuffixBase), or, for a one-word base ("Tosca - English National Opera"), each part quoted alone;
 * - "review" in the query drops FT reviews whose headline lacks it ("... The Lives of Others is an unsettling
 *   must-see", Adriana Mater, Tosca) but is what surfaces others (Eurotrash);
 * - Desire Under the Elms came back only with the venue named ("Almeida").
 * fetchViaSerpPerShow tries these in order and stops at the first that names the show on the outlet.
 */
function buildPerShowSerpQueries(domain, show) {
  const raw = String((show && show.title) || '');
  const clean = (t) => String(t || '').replace(/["\u201c\u201d]/g, '').replace(/\s+/g, ' ').trim();
  const base = listingSuffixBase(raw);
  const parts = base ? [] : raw.split(/\s+[-\u2010-\u2015]\s+/).map(clean).filter(Boolean);
  const phrase = parts.length >= 2 ? parts.map((p) => `"${p}"`).join(' ') : (clean(base || raw) ? `"${clean(base || raw)}"` : '');
  if (!phrase) return [];
  const words = clean(base || raw);
  // A one-word bare title ("Eurotrash", "Cinderella") alone pulls in FT's general news: "review" goes first for it.
  const distinctive = parts.length >= 2 || (words.split(' ').length >= 2 && words.length >= 6);
  const venue = clean(String((show && show.venue) || '').replace(/\s+[-\u2013\u2014]\s+.*$/, '').replace(/^the\s+/i, '').replace(/\s+(theatre|theater|playhouse)$/i, ''));
  const qs = distinctive ? [`site:${domain} ${phrase}`, `site:${domain} ${phrase} review`] : [`site:${domain} ${phrase} review`];
  // A dashed listing title already names its company or house; the venue phrasing adds a query, not identity.
  const dashed = !!base || parts.length >= 2;
  if (!dashed && venue.length >= 4 && !phrase.toLowerCase().includes(venue.toLowerCase())) qs.push(`site:${domain} ${phrase} "${venue}"`);
  return qs;
}
// Total per-show queries per outlet run: the fallback phrasings are spent in target order until this runs out,
// so a run costs at most 1.5x the one-query-per-show version (45 at the default 30 shows), not 3x.
const PER_SHOW_SERP_QUERY_MAX = (() => { const n = parseInt(process.env.PER_SHOW_SERP_QUERY_MAX || '', 10); return Number.isFinite(n) && n >= 0 ? n : Math.ceil(PER_SHOW_SERP_MAX * 1.5); })();
const normHeadline = (t) => ` ${normalizeTitle(decodeEntities(String(t || '')))} `;
/**
 * Does a SERP headline name the show it was queried for? The main title (before a colon or spaced-dash part)
 * must appear as whole words after the matcher's own normalization (entities, apostrophes, punctuation, accents):
 * "Tosca review — English National Opera’s ..." names "Tosca - English National Opera"; "Transcript: Will Kevin
 * Warsh ruin Christmas?" does not name "Adriana Mater". Identity beyond that is the downstream matcher's job.
 */
function perShowHeadlineNamesShow(headline, show) {
  const raw = String((show && show.title) || '');
  const main = (listingSuffixBase(raw) || raw).split(/\s+[-\u2010-\u2015]\s+|:\s+/)[0];
  const want = normalizeTitle(decodeEntities(main));
  return !!want && normHeadline(headline).includes(` ${want} `);
}
/** The first query to try (kept for callers and tests that want one). */
function buildPerShowSerpQuery(domain, show) { return buildPerShowSerpQueries(domain, show)[0] || null; }
/** The quoted phrases a hit's headline must all contain for the per-show query loop to stop (lower-cased, folded). */
function perShowQueryPhrases(query) {
  return [...String(query || '').matchAll(/"([^"]+)"/g)].map((m) => foldDiacritics(m[1]).toLowerCase());
}

/**
 * The shows to query for a per-show outlet: already opened (a review cannot exist before
 * the opening), opened within 14 days, with the outlet's main markets first,
 * newest opening first, capped. FT prioritizes London and Broadway; NY Sun
 * prioritizes Broadway and Off-Broadway. The daily cron is
 * ~24h apart so the 24h SERP cache rarely hits: the cap is the cost control.
 */
function perShowSerpTargets(shows, max = PER_SHOW_SERP_MAX, now = Date.now(), outletId = '') {
  // Reviews land within days of the opening; the 4 FT misses were found 1-7 days late.
  const floor = new Date(now - 14 * 864e5).toISOString().slice(0, 10);
  const today = new Date(now + 864e5).toISOString().slice(0, 10); // +1d: UK press nights run ahead of UTC
  const priority = outletId === 'new-york-sun' ? NY_SUN_PRIORITY_CATEGORIES : PER_SHOW_PRIORITY_CATEGORIES;
  return (shows || [])
    .filter(s => s && s.title && s.id && s.openingDate && String(s.openingDate) >= floor && String(s.openingDate) <= today)
    .slice()
    .sort((a, b) => (priority.has(a.category) ? 0 : 1) - (priority.has(b.category) ? 0 : 1)
      || String(b.openingDate || '').localeCompare(String(a.openingDate || '')))
    .slice(0, max);
}

/**
 * Build a SERP site: query for the given domain. UK outlets (.co.uk) use the
 * correct British English spelling "theatre"; US outlets use "theater".
 *
 * Exported for unit testing.
 *
 * @param {string} domain  e.g. "thestage.co.uk" or "theatermania.com"
 * @returns {string}
 */
function buildSerpQuery(domain) {
  const isUk = domain.endsWith('.co.uk');
  return `site:${domain} ${isUk ? 'theatre' : 'theater'} review`;
}

// BRO-8189: a card anchor holds several blocks (photo credit, headline, deck, byline). Stripping
// the tags with nothing in their place glued them together: NY Sun's "<figcaption>Joan Marcus</figcaption>
// <h3>‘2:22 — A Ghost Story’…" read "Joan Marcus‘2:22 — A Ghost Story’", which normalizes to
// "joan marcus2 22 a ghost story", so a title at the start of a headline never matched as whole words.
// Block-level tags now become a space; inline tags (<em>, <span>) still join, so a word split by
// markup stays one word.
const BLOCK_TAG_RE = /<\/?(?:p|div|h[1-6]|figure|figcaption|li|ul|ol|br|hr|header|footer|section|article|time|picture|img|source|table|tr|td|th|dt|dd|blockquote)\b[^>]*>/gi;
function anchorText(html) {
  return stripTypedTags(decodeEntities(String(html || '').replace(BLOCK_TAG_RE, ' ').replace(/<[^>]+>/g, ''))).replace(/\s+/g, ' ').trim();
}

// Anchor texts that are buttons or badges, never a story's headline (altHeadline outlets, BRO-8945).
const LISTING_LABEL_RE = /^(?:(?:see |view )?details(?:\s*\/\s*tickets)?|buy tickets|(?:read )?more|video|trending|hot ticket)$/i;

/**
 * Extract article URLs from a generic HTML listing page.
 * Looks for <a href> links on the outlet's domain with URL patterns
 * that suggest individual article pages (not nav/category/tag pages).
 *
 * @param {string} html
 * @param {string} domain
 * @returns {Array<{url: string, headline: string}>}
 */
function extractListingUrls(html, domain, { altHeadline = false } = {}) {
  const seen = new Set();
  const items = [];
  const altItems = new Map();

  // Match all anchor tags with href
  const aMatches = [...html.matchAll(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)];
  for (const [, href, rawText] of aMatches) {
    let url;
    try {
      url = href.startsWith('http') ? href : `https://${domain}${href.startsWith('/') ? href : '/' + href}`;
      new URL(url); // validate
    } catch { continue; }

    const urlObj = new URL(url);
    // Strict domain check: accept only exact match or www. subdomain.
    // Substring check (e.g. "broadway.timeout.com".includes("timeout.com")) is too permissive
    // and admits ticket/calendar subdomains that aren't article pages.
    const normalizedDomain = domain.replace(/^www\./, '');
    const urlHostNorm = urlObj.hostname.replace(/^www\./, '');
    if (urlHostNorm !== normalizedDomain) continue;

    // Skip navigation/utility links
    const path = urlObj.pathname;
    // BRO-8619: londontheatrereviews.co.uk posts are slugless one-segment URLs (/post.cfm?p=29763);
    // a numeric post-id query makes such a page an article, not a nav link.
    const isIdQueryPost = /\.cfm$/i.test(path) && /^\?p=\d+$/.test(urlObj.search);
    if (!isIdQueryPost && (path === '/' || path === '' || path.split('/').filter(Boolean).length < 2)) continue;
    if (/\/(tag|category|author|page|search|about|contact|advertise|subscribe|calendar)\//i.test(path)) continue;

    // BRO-8619: londontheatrereviews.co.uk wraps a whole card (title, date, summary) in one anchor; the
    // summary can name other shows, so use only the card's title element when it has one.
    const cardTitle = rawText.match(/class="post_add_link_title"[^>]*>([\s\S]*?)<\/div>/i);
    // BRO-8945: cititour.com/NYC_News/ wraps title and preview text in one anchor; the preview can name other shows.
    const storyTitle = altHeadline && rawText.match(/class="story-title"[^>]*>([\s\S]*?)<\/span>/i);
    let headline = anchorText(cardTitle ? cardTitle[1] : storyTitle ? storyTitle[1] : rawText);
    // A label ("Details", a "HOT TICKET" badge over the thumbnail) is not a headline. Kept as one, it can match no
    // show, and it claimed the URL so the real title further down the page was skipped.
    if (altHeadline && LISTING_LABEL_RE.test(headline)) headline = '';
    // BRO-8945: cititour.com's home page links each story only through a thumbnail whose alt text is the
    // headline ("Donna Vivino Kills It in Kilgallen"); with no text anchor, its reviews were never extracted.
    // The alt is only a fallback: a text anchor for the same URL later in the page wins (altOnly, resolved below).
    let altOnly = false;
    if (!headline && altHeadline) {
      const alt = rawText.match(/<img\b[^>]*\balt="([^"]+)"/i);
      if (alt) { headline = decodeEntities(alt[1]).replace(/\s+/g, ' ').trim(); altOnly = true; }
    }
    if (!headline || headline.length < 5) continue;
    if (altOnly) { if (!altItems.has(url)) altItems.set(url, headline); continue; }

    // Dedup after headline check: image-only anchors (empty headline) must not
    // poison the seen set and block the subsequent text anchor for the same URL.
    if (seen.has(url)) continue;
    seen.add(url);

    // BRO-8945: the teaser opens with the critic's byline on a review and with none on a news post (bylinedReviews).
    const teaser = storyTitle && rawText.match(/class="story-preview"[^>]*>([\s\S]*?)<\/span>/i);
    items.push(teaser ? { url, headline, preview: anchorText(teaser[1]) } : { url, headline });
  }
  for (const [url, headline] of altItems) if (!seen.has(url)) items.push({ url, headline });

  return items;
}

// --- Feed staleness (BRO-6352) ---
// TheWrap's tag feed and observer.com's theater feed froze in June 2026; the
// poller read "0 items in window" as "no new reviews" for 4 months while both
// outlets kept publishing (caught only by hand in BRO-6340). The poller now
// records each rss/sitemap feed's newest item here and flags a feed whose
// newest matching item is old while reviews.json still shows the outlet alive.
const OUTLET_FEED_HEALTH_REL = 'data/audit/outlet-feed-health.json';
const FEED_STALE_DAYS = 45;
const { OUTLET_ALIVE_DAYS } = require('./outlet-feed-health-lists');

/** Newest `publishDate` (YYYY-MM-DD string) among items, or null when none is dated. */
function newestItemDate(items) {
  let newest = null;
  for (const it of items || []) {
    const d = it && typeof it.publishDate === 'string' ? it.publishDate.slice(0, 10) : null;
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && (!newest || d > newest)) newest = d;
  }
  return newest;
}

/** Oldest `publishDate` among items, or null when none is dated. */
function oldestItemDate(items) {
  let oldest = null;
  for (const it of items || []) {
    const d = it && typeof it.publishDate === 'string' ? it.publishDate.slice(0, 10) : null;
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d) && (!oldest || d < oldest)) oldest = d;
  }
  return oldest;
}

/** outletId → newest review publishDate (YYYY-MM-DD) in reviews.json. */
function latestReviewDateByOutlet(reviews) {
  const out = {};
  for (const r of reviews || []) {
    if (!r || !r.outletId || typeof r.publishDate !== 'string') continue;
    const d = r.publishDate.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (!out[r.outletId] || d > out[r.outletId]) out[r.outletId] = d;
  }
  return out;
}

/** BRO-10468: is the newest yearly sitemap enough? Not while the window reaches back into the year before it. */
function sitemapYearsDone(found, cutoff, thisYear) {
  return found.length > 0 && new Date(cutoff).getFullYear() >= thisYear;
}

/**
 * A feed is stale when the outlet is still publishing (a review in reviews.json
 * within aliveDays) but the feed's newest MATCHING item is older than staleDays,
 * or the feed has no matching items at all. Undated items that are present are
 * not judged stale (sitemaps without <lastmod>): there is nothing to compare.
 * No matching item in a site-wide feed whose items (oldestAny) only reach back
 * less than staleDays is not stale either: the window is too short to judge
 * (south-london's /feed/ holds ~a week of all-topic posts). A feed with no
 * dated item at all (empty, or a 200 challenge page) IS stale.
 * A feed holding one post in all (La Voce di New York's, BRO-10468) is stale however fresh that post is: nothing but the
 * newest article ever shows in it, so a review is gone by the next read.
 * A dead outlet (no recent review) is never flagged: a silent feed is expected.
 */
function isFeedStale({ newestFiltered, filteredCount, newestAny = null, oldestAny = null, latestReviewDate, now = Date.now(), staleDays = FEED_STALE_DAYS, aliveDays = OUTLET_ALIVE_DAYS }) {
  if (!latestReviewDate) return false;
  const reviewMs = Date.parse(latestReviewDate);
  if (isNaN(reviewMs) || now - reviewMs > aliveDays * DAY_MS) return false;
  if (filteredCount === 1 && newestAny && newestAny === oldestAny && newestFiltered === newestAny) return true;
  if (!newestFiltered) {
    if (filteredCount > 0) return false;
    if (!newestAny) return true;
    const oldestMs = Date.parse(oldestAny || newestAny);
    return !isNaN(oldestMs) && now - oldestMs > staleDays * DAY_MS;
  }
  const feedMs = Date.parse(newestFiltered);
  if (isNaN(feedMs)) return false;
  return now - feedMs > staleDays * DAY_MS;
}

module.exports = {
  sitemapYearsDone,
  bulkTouchedLastmod, undateItems, feedMatchCandidates, BULK_LASTMOD_MIN_SAME_DAY, // BRO-7470
  FEED_BYLINE_SOURCES,
  feedItemCritic,
  collisionBylineRetry, itemIsTitleHouseReview, itemNamesShowHouse, // BRO-7821
  pageIsStarRated, starLineNamesRun, // BRO-8034
  headlineOnlyInCompound,
  publishedInRunWindow,
  publishedWhileRunning,
  pageNamesHouse,
  publishedInRun,
  titleOnlyAtOpening, titleOnlyHookFor, // BRO-8189
  OUTLET_FEED_HEALTH_REL,
  FEED_STALE_DAYS,
  OUTLET_ALIVE_DAYS,
  newestItemDate,
  oldestItemDate,
  latestReviewDateByOutlet,
  isFeedStale,
  namesShowVenue,
  venueForms,
  looksLikeBookReview,
  headlineReadsAsFeature, playTagTitles, outletCritics, unlabeledItemMayBeReview, unlabeledReviewDateOk, unlabeledPageReadsAsReview, infoBoxNamesShow, // BRO-8125
  findMatchingShows,
  pastLookbackDateOk, venueHeadlineMatches, slugIsTitleAtVenueReview, slugReviewNominee, pageHeadingProvesShow,
  headlineIsTitleAtVenue,
  preferNamedMarket,
  preferOutletHomeMarket, outletHomeMarketCounts, // BRO-8742
  preferNamedVenue,
  headlineNamesOtherHouse,
  slugNamesOtherHouse, // BRO-9179
  findPageConfirmCandidates,
  dropShowsOutrankedByConfirmed,
  titleLedHeadline,
  itemReadsAsReview,
  REVIEW_WORD_RE, // BRO-9215
  headlineLooksLikeNews,
  pageConfirmsShow,
  hyphenSpaced, // BRO-8610: the compound-venue class guard normalizes a venue's city the same way
  confirmLogicFingerprint,
  titleMentions, commonTitlePrinted, creditNames, headlinePrintsCapsTitle,
  pageNamesTitle,
  pageText,
  titleForms,
  deriveQualifyingOutlets,
  mergeAlwaysOnOutlets,
  parseRssFeed,
  looksLikeFeed,
  looksLikeSitemap,
  namesShowCredit,
  parseWpApiPosts,
  parseSitemapXml,
  extractListingUrls,
  buildSerpQuery,
  buildPerShowSerpQuery,
  buildPerShowSerpQueries,
  perShowQueryPhrases,
  perShowHeadlineNamesShow,
  PER_SHOW_SERP_QUERY_MAX,
  perShowSerpTargets,
  PER_SHOW_SERP_OUTLETS,
  PER_SHOW_SERP_MAX,
};
