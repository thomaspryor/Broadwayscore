'use strict';
/**
 * Import dates (BRO-10036). When a website (or an aggregator) is rebuilt, every old article can get the
 * day of the rebuild as its publish date: Did They Like It stamped "April 22, 2014" on 2005-2012 reviews from
 * 15 outlets, London Theatre 2016-06-08 and 2022-01-25, Time Out New York 2025-11-02, Vulture 2018-2019.
 * flag-wrong-production-by-date.js read those as "years after closing, so another production" and hid
 * about 400 real reviews.
 *
 * An import date is an UPPER BOUND: the article existed by then. So
 *   - it can never prove a review ran after this run closed (the false flag this module lifts);
 *   - it does prove a review is NOT of a run that opened later (before-preview flags are left alone).
 * It also says nothing about WHICH earlier run was reviewed, so a review is only released when something
 * other than the date ties it to this run (runEvidence). No tie: the date guard's flag stands.
 *
 * Pure: no fs, no process. The caller supplies the corpus rows and the shows.
 */
const { parseDate } = require('./date-utils');
const { showTitleYears, urlYearsExcludingTitle } = require('./show-title-years');
const { IMPORT_CLEAR, STRANDED_CLEAR } = require('./run-tied-clear');

const DAY = 86400000;
const PILE_CLOSED_DAYS = 180; // a run closed this long before the date cannot have been reviewed on it
const PILE_MIN_TITLES = 3; // different titles, so ten copies of one Christmas Carol review are never a pile
// Aggregators whose listing pages are one per production. The year is the earliest closing they cover.
const RUN_SPECIFIC_SOURCES = { dtli: 2006, 'bww-reviews': 2000, 'bww-roundup': 2000, 'playbill-verdict': 2000 };
const NYC = new Set(['broadway', 'off-broadway']);
// Authors are the same on every production, so a playwright's name says nothing about which run it was.
const RUN_ROLE = /direct|choreograph/i;
// The Guardian and San Diego Reader print the month as a word: /2013/mar/20/ (BRO-10429).
const MONTH_IN_PATH = /\/((?:19|20)\d\d)\/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)(?=\/)/gi;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const numericMonths = (u) => u.replace(MONTH_IN_PATH, (_, y, m) => `/${y}/${String(MONTHS.indexOf(m.toLowerCase()) + 1).padStart(2, '0')}`);
const TEXT_FIELDS = ['fullText', 'wrongFullText', 'dtliExcerpt', 'bwwExcerpt', 'showScoreExcerpt', 'playbillVerdictExcerpt', 'nycTheatreExcerpt'];

const iso = (d) => d.toISOString().slice(0, 10);
const dayOf = (v) => { const d = v ? parseDate(v) : null; return d && !isNaN(d.getTime()) ? iso(d) : null; };
const fold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’‘'`.]/g, '').toLowerCase()
  .replace(/[^a-z0-9]+/g, ' ').trim();
const baseTitle = (t) => fold(String(t || '').replace(/\s*\(.*?\)/g, '')).replace(/^(the|a|an) /, '');
const showStart = (s) => [s.previewDate, s.previewsStartDate, s.openingDate].filter(Boolean).map(String).sort()[0] || null;

/** Pile keys a review belongs to: its outlet, and the aggregator whose listing gave the date. */
function pileKeys(review) {
  const day = dayOf(review && (review.importPublishDate || review.publishDate));
  if (!day) return [];
  const keys = review.outletId ? [`outlet:${review.outletId}|${day}`] : [];
  if (Object.hasOwn(RUN_SPECIFIC_SOURCES, review.source || '')) keys.push(`source:${review.source}|${day}`);
  return keys;
}

/**
 * Find the import dates in a corpus.
 * @param {Iterable<{show: object, review: object}>} rows
 * @returns {Set<string>} pile keys (see pileKeys)
 */
function findImportDatePiles(rows) {
  const piles = new Map();
  for (const { show, review } of rows) {
    if (!show) continue;
    for (const key of pileKeys(review)) {
      if (!piles.has(key)) piles.set(key, new Map());
      const titles = piles.get(key);
      const t = baseTitle(show.title);
      const day = Date.parse(key.slice(key.lastIndexOf('|') + 1));
      const longClosed = !!show.closingDate && day > Date.parse(show.closingDate) + PILE_CLOSED_DAYS * DAY;
      const seen = titles.get(t) || { longClosed: true, years: new Set(), urls: new Set() };
      seen.longClosed = seen.longClosed && longClosed; // a title with one live run may really be that day's review
      seen.years.add(String(show.closingDate || '').slice(0, 4));
      seen.urls.add(review.url || `${show.id}:none`);
      titles.set(t, seen);
    }
  }
  const out = new Set();
  for (const [key, titles] of piles) {
    const old = [...titles.values()].filter((t) => t.longClosed);
    const urls = new Set(old.flatMap((t) => [...t.urls]));
    if (old.length >= PILE_MIN_TITLES && urls.size >= PILE_MIN_TITLES) out.add(key);
  }
  return out;
}

// The date the record has NOW decides; a date parked earlier only keeps its pile recognisable (findImportDatePiles).
const isImportDated = (review, piles) => pileKeys({ ...review, importPublishDate: null }).some((k) => piles.has(k));

/**
 * Year and month printed in a url path: /2009/12/, 2008-01-10, ap/20090426, nypost.com/seven/01182008. Used only as
 * evidence for a run whose stored date is already known to be wrong, never stored as the publish date. The shared
 * url-date.js wants a full date; old blog and column urls carry only the month. A year in the show's own title
 * ("1984") is not a date.
 */
function urlYearMonth(url, show) {
  const u = numericMonths(String(url || '').replace(/^https?:\/\/web\.archive\.org\/web\/\d+[a-z_]*\//, '').replace(/[?#].*$/, ''));
  const titleYears = showTitleYears(show);
  const ok = (y, m) => (+y >= 1970 && +y <= 2100 && +m >= 1 && +m <= 12 && !titleYears.has(+y) ? { year: +y, month: +m } : null);
  let m = u.match(/(?:^|[^\d])((?:19|20)\d\d)[/-](\d\d?)(?=[/-]|$)/);
  if (m && ok(m[1], m[2])) return ok(m[1], m[2]);
  m = u.match(/(?:^|[^\d])((?:19|20)\d\d)(\d\d)([0-3]\d)(?!\d)/);
  if (m && ok(m[1], m[2])) return ok(m[1], m[2]);
  m = u.match(/nypost\.com\/seven\/(\d\d)([0-3]\d)(20\d\d)(?!\d)/);
  return m ? ok(m[3], m[1]) : null;
}

function runNames(show) {
  const people = [...(show.cast || []), ...(show.creativeTeam || []).filter((c) => RUN_ROLE.test(c.role || ''))];
  return new Set(people.map((p) => fold(p && p.name)).filter((n) => n.includes(' ')));
}
/** "the savoy theatre" -> "savoy". A house whose short name is an everyday word ("Broadway Theatre") never counts. */
function venueKey(s) {
  const k = fold(s.venue).replace(/\b(the|theatre|theater)\b/g, '').replace(/ +/g, ' ').trim();
  return ['broadway', 'new', 'palace', 'royal', 'music box', 'circle', 'other', 'other place'].includes(k) ? '' : k;
}

/**
 * What, other than the date, ties this review to THIS run?
 * @param {object} a
 * @param {object} a.review
 * @param {object} a.show
 * @param {object[]} a.sameTitle - other catalogue productions of the title (this show excluded)
 * @param {string} [a.writtenBy] - the article existed by this day (default: its stored date)
 * @returns {{ ok: boolean, why: string }}
 */
function runEvidence({ review, show, sameTitle, writtenBy = null }) {
  const cutoff = writtenBy || dayOf(review.importPublishDate || review.publishDate);
  const start = showStart(show);
  if (!start || !(show.closingDate || writtenBy) || !cutoff) return { ok: false, why: 'no-run-dates' };
  // A run that opened after the import cannot be what the article reviewed.
  const rivals = sameTitle.filter((s) => { const o = showStart(s); return !o || o <= cutoff; });

  const ym = urlYearMonth(review.url, show);
  if (ym) {
    const t = Date.UTC(ym.year, ym.month - 1, 15);
    const inRun = (s) => { const o = showStart(s); return !!o && t >= Date.parse(o) - 60 * DAY && t <= Date.parse(s.closingDate || '2100-01-01') + 45 * DAY; };
    if (!inRun(show)) return { ok: false, why: 'url-date-outside-run' };
    if (!rivals.some(inRun)) return { ok: true, why: 'url-date' };
  }

  const text = ` ${fold(TEXT_FIELDS.map((f) => review[f] || '').join(' \n '))} `;
  const has = (n) => text.includes(` ${n} `);
  const mine = runNames(show);
  const theirs = new Set(rivals.flatMap((s) => [...runNames(s)]));
  const own = [...mine].filter((n) => !theirs.has(n) && has(n)).length;
  const other = [...theirs].filter((n) => !mine.has(n) && has(n)).length;
  if (other > 0 && other >= own) return { ok: false, why: 'names-another-run' };

  const venue = venueKey(show);
  const venueHit = venue.length > 3 && !rivals.some((s) => venueKey(s) === venue)
    && (has(venue) || ` ${fold(review.url)} `.includes(` ${venue} `));
  if (own >= 2) return { ok: true, why: 'names' };
  if (own === 1 && (venueHit || !rivals.length)) return { ok: true, why: 'name' };
  if (venueHit) return { ok: true, why: 'venue' };

  // The listing page itself is about one production: enough when no other New York run could be the one listed.
  const era = Object.hasOwn(RUN_SPECIFIC_SOURCES, review.source || '') ? RUN_SPECIFIC_SOURCES[review.source] : null;
  const listed = (s) => NYC.has(s.category || 'broadway') && +String(s.closingDate || '9999').slice(0, 4) >= era;
  // A full article that names nobody from a run we know the people of is about something else (Grease: Live, 2016).
  if (era && mine.size >= 5 && !own && text.split(' ').length > 250) return { ok: false, why: 'text-names-nobody-from-run' };
  if (era && listed(show) && !rivals.some(listed)) return { ok: true, why: `only-run-${review.source}-lists` };
  return { ok: false, why: 'no-evidence' };
}

/**
 * The single-article version of the same fault: the url prints a month inside this run, and the stored date is a later
 * one (the page's "updated" date: vulture.com/2013/10/...a-time-to-kill stored as 2019-12-19). The url month wins.
 * Stricter than the pile rule: the url month must not be past the closing month.
 */
function urlOutranksDate(review, show, day) {
  const ym = urlYearMonth(review.url, show);
  if (!ym || !show.closingDate) return false;
  const urlMonth = `${ym.year}-${String(ym.month).padStart(2, '0')}`;
  return urlMonth < day.slice(0, 7) && urlMonth <= String(show.closingDate).slice(0, 7);
}

const DATED_NOTE = /^Date guard: review .+ after \d{4}-\d{2}-\d{2} \(close\+/;

/**
 * The content check is handed the stored date, so an import date poisons its verdict too: "published August 3, 2009,
 * not April 22, 2014 as expected". True when its reasoning cites the import year, which is not a year of this run.
 */
function contentCheckBlamesDate(cv, day, show) {
  const year = day.slice(0, 4);
  const why = String(cv.reasoning || '');
  if (cv.isFilmTv === true || /\bpreview (article|piece)|not a review|\bfilm adaptation\b/i.test(why)) return false;
  return +year > +String(show.closingDate).slice(0, 4) && new RegExp(`\\b${year}\\b`).test(why);
}

/** A verdict on the record that does not rest on the bad date, or null. `basis` is the note the bad date writes. */
function otherVerdict(review, show, day, basis) {
  if (review._locked === true) return 'held-verdict';
  if (review.wrongProduction && (review.wrongProductionReason || !basis.test(String(review.wrongProductionNote || '')))) return 'other-flag-basis';
  if (review.wrongShow || review.wrongArticle || review.wrongAttribution) return 'wrong-show';
  const cv = review.contentVerification || {};
  if (cv.wrongArticle === true || (cv.wrongProduction === true && !contentCheckBlamesDate(cv, day, show))) return 'content-check-says-other';
  const auto = require('./wrong-production-autoclear');
  if (auto.isWrongProductionHeld(review) || auto.hasEnsembleConsensus(review, 'wrong_production')
    || auto.hasEnsembleConsensus(review, 'wrong_show')) return 'held-verdict';
  return require('./wrong-production-clear').clearHeldReason(review) ? 'held-verdict' : null;
}

const DEFAULTED_NOTE = /^Pre-opening guard: review dated (\d{4})-07-01 is \d+\+ days before show/;
const EARLY_NOTE = /^(Review published \d+ days before show opened|Auto-flagged: (published|URL date \S+ is) \d+ days before show|Pre-opening guard: review dated \S+ is \d+\+ days before show|Date guard: (review|publishDate) .+ is \d+d before )/;
const EARLY_DAYS = 30; // a date nearer the first performance than this can be a real early look
const EARLY_MIN_WORDS = 250;

/**
 * The mirror image: the stored date is long BEFORE the run while the url prints a month inside it. The date came from
 * the body ("November 15, 2014, to be exact, I saw...") or from an older record of the title at this outlet.
 * Stricter than the others because the old record's text may have come along too: the page must call itself a review,
 * and the full text on file must name this run's people or house.
 */
function decideEarlyDated({ review, show, sameTitle }) {
  if (!review || !show || review.wrongProduction !== true || !EARLY_NOTE.test(String(review.wrongProductionNote || ''))) return { action: 'none' };
  const start = showStart(show);
  const ym = urlYearMonth(review.url, show);
  // The note's date can be older than the stored one: a flag read off a url that has since been corrected.
  const day = [dayOf(review.publishDate), (String(review.wrongProductionNote).match(/\d{4}-\d{2}-\d{2}/) || [])[0]].filter(Boolean).sort()[0];
  if (!start || !ym || !day || !/review/i.test(review.url) || /roundup|interview|preview/i.test(review.url)) return { action: 'none' };
  const urlMonth = `${ym.year}-${String(ym.month).padStart(2, '0')}`;
  if (urlMonth < start.slice(0, 7) || urlMonth > String(show.closingDate || '9999').slice(0, 7)) return { action: 'none' };
  if (Date.parse(day) > Date.parse(start) - EARLY_DAYS * DAY) return { action: 'none' };
  // The date guard's own window, by the day: outside it a release would only be flagged again.
  const inWindow = (d) => Date.parse(d) >= Date.parse(start) - 14 * DAY && !(Date.parse(d) > Date.parse(show.closingDate) + 7 * DAY);
  const urlDay = numericMonths(String(review.url)).match(/((?:19|20)\d\d)[/-](\d\d)[/-]([0-3]\d)(?!\d)/);
  if (urlDay && !inWindow(urlDay.slice(1).join('-'))) return { action: 'none' };
  const keep = (why) => ({ action: 'keep', why });
  const standing = otherVerdict(review, show, day, EARLY_NOTE);
  if (standing) return keep(standing);
  const text = review.fullText || review.wrongFullText || '';
  if (typeof text !== 'string' || text.split(/\s+/).length < EARLY_MIN_WORDS) return keep('early-date-no-text');
  // Judge the text alone: the url already agrees, and an excerpt may belong to the older article.
  const ev = runEvidence({ review: { fullText: text, importPublishDate: `${urlMonth}-28` }, show, sameTitle, writtenBy: `${urlMonth}-28` });
  // A house name alone is too weak here: a review of the older staging can mention where the new one is.
  if (!ev.ok || !/^names?$/.test(ev.why)) return keep(ev.ok ? 'no-evidence' : ev.why);
  const stored = dayOf(review.publishDate);
  return { action: 'release', early: true, keepDate: !!stored && inWindow(stored), why: `url month and ${ev.why}` };
}

/**
 * The same fault with a made-up date. An older rebuild guard read the year in a url and filled in July 1, so a
 * December 2015 review of an October 2015 opening was "dated 2015-07-01, 90+ days before the show" and hidden. The
 * guard now needs a full date, but the flags it left have no date to be re-checked against, so nothing cleared them.
 * Released when the url month (or, with only a year in the url, the text) ties the review to this run.
 */
function decideDefaultedDate({ review, show, sameTitle }) {
  if (!review || !show || review.wrongProduction !== true || review.publishDate) return { action: 'none' };
  const m = String(review.wrongProductionNote || '').match(DEFAULTED_NOTE);
  if (!m) return { action: 'none' };
  const keep = (why) => ({ action: 'keep', why });
  const start = showStart(show);
  if (!start || start.slice(0, 4) !== m[1]) return keep('url-date-outside-run');
  const standing = otherVerdict(review, show, `${m[1]}-07-01`, DEFAULTED_NOTE);
  if (standing) return keep(standing);
  const ym = urlYearMonth(review.url, show);
  // A month before the first performance is a tryout or an interview, not this run.
  if (ym && `${ym.year}-${String(ym.month).padStart(2, '0')}` < start.slice(0, 7)) return keep('url-date-outside-run');
  const ev = runEvidence({ review, show, sameTitle, writtenBy: `${m[1]}-12-31` });
  return ev.ok ? { action: 'release', why: ev.why } : keep(ev.why);
}

/** Flags that say only "this page belongs to that other show". Each must be the whole note. */
const OWNER_NOTES = [
  /^URL matches (\S+) \(year-based\)$/,
  /^Same URL correctly belongs in (\S+)$/,
  /^Same URL exists in (\S+) which is closer to review year \d{4}$/,
];

/**
 * Two productions held one page, and a cleanup hid the copy whose year looked further off. It went wrong two ways:
 * the winning year was a site import date (Variety's 2009 Blithe Spirit handed to London 2014), or the winning copy has
 * since been hidden or removed too, so the review is on neither page. Released when the review is tied to this run.
 * @param {boolean} shownElsewhere - another show's page displays this url now
 */
function decideStranded({ review, show, piles, sameTitle, shownElsewhere }) {
  if (!review || !show || review.wrongProduction !== true) return { action: 'none' };
  const imported = !!review.importPublishDate && !review.publishDate; // tied to this run once already, by the rules below
  const onImportDate = isImportDated(review, piles);
  const notes = [review._wrongProductionReason, review.wrongProductionNote].filter(Boolean).map(String);
  const says = (n) => OWNER_NOTES.some((rx) => rx.test(n));
  if (!notes.some(says) || !notes.every((n) => says(n) || (onImportDate && DATED_NOTE.test(n)))) return { action: 'none' };
  const keep = (why) => ({ action: 'keep', why });
  if (shownElsewhere && !imported) return { action: 'none' };
  if (review.isCombinedReview || review.isRoundupArticle) return { action: 'none' }; // one page, several shows
  const start = showStart(show);
  if (!start) return { action: 'none' };
  const stored = dayOf(review.publishDate);
  const near = (d, after) => Date.parse(d) >= Date.parse(start) - 14 * DAY && Date.parse(d) <= Date.parse(after) + 7 * DAY;
  if (stored && !onImportDate && !near(stored, show.closingDate || '2100-01-01')) return keep('stranded-date-outside-run');
  const standing = otherVerdict(review, show, dayOf(review.importPublishDate) || stored || start, /^/);
  if (standing) return keep(standing);
  // Both copies carry this url, so it cannot settle which one is right: the words must name this run's people.
  const ev = runEvidence({ review: { ...review, url: '' }, show, sameTitle, writtenBy: imported ? null : new Date().toISOString().slice(0, 10) });
  if (!ev.ok) return keep(ev.why);
  if (!imported && ev.why !== 'names') return keep('no-evidence');
  return { action: 'release', stranded: true, samePage: true, keepDate: !onImportDate, why: ev.why };
}

const LATE_DAYS = 45; // later than this it is usually a return, a tour or a page-update date: left to the date guard
const LATE_MIN_WORDS = 250;
const FILMED = /\b(nt live|(national theatre|nt) (live|at home)|(filmed|recorded|streamed|streaming|screened|screening)\b[^.]{0,60}\b(production|performance|stage|show|version|cinemas?|online|platform)|in cinemas|movie theaters?|pro-?shot|live ?stream)/i;
// Words a review prints while the show runs: a listing line, or where and how long it plays.
const RUN_LINE = /\b(venue:|runs? (through|until|indefinitely|to)|running (at|through|until)|booking (through|until|to)|(now|currently) (playing|running|on)|(is|are|being|be) (now )?(playing|performed|staged|presented|running)|opened (on broadway )?at|continues (through|until)|(through|until|to) (january|february|march|april|may|june|july|august|september|october|november|december|(jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)\b\.?) \d|(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2} ?[-\u2013\u2014] ?\d{1,2}, (?:19|20)\d\d)/i;

/**
 * BRO-10427: the plain late review. A student paper ran its Romeo and Juliet review 18 days after the closing, named
 * the theatre, the director and the dates, and was hidden as "likely a different production" because nothing looked
 * past the date. Judged only by the full text, and only when no other production of the title was running by then.
 * Also used before the date guard writes its flag, so such a review is not hidden in the first place.
 */
function decideLateReview({ review, show, sameTitle, file = '' }) {
  const none = { action: 'none' };
  const vetted = review && show && require('./vetted-late-reviews').vettedLateReview(show.id, file);
  // The date must be the only thing held against it: a copy also hidden as another show's page is decideStranded's call.
  const otherReasons = review ? [review.wrongProductionNote, review._wrongProductionReason, review.wrongProductionReason].filter(Boolean).map(String) : [];
  if (review && review.wrongProduction && !(otherReasons.length && otherReasons.every((n) => DATED_NOTE.test(n)))) return none;
  if (vetted && review._locked !== true && !review.wrongShow && !review.wrongArticle && !review.wrongAttribution && review.humanReviewedWrongProduction !== true) {
    // A date inside the run is a real one that somebody has found since: keep it.
    const d = dayOf(review.publishDate);
    const falseDate = !vetted.keepDate && !!d && !!show.closingDate && Date.parse(d) > Date.parse(show.closingDate) + require('./date-guard').DAYS_AFTER_CLOSE * DAY;
    return { action: 'release', late: true, vetted: true, settled: !falseDate && review.allowLateDate === true, keepDate: !falseDate, why: 'its text, read one by one' };
  }
  const day = review && show ? dayOf(review.publishDate) : null;
  const start = show && showStart(show);
  if (!day || !start || !show.closingDate) return none;
  const late = Math.round((Date.parse(day) - Date.parse(show.closingDate)) / DAY);
  const { DAYS_AFTER_CLOSE } = require('./date-guard');
  if (late <= DAYS_AFTER_CLOSE || late > LATE_DAYS) return none;
  const keep = (why) => ({ action: 'keep', why });
  const standing = otherVerdict(review, show, day, DATED_NOTE);
  if (standing) return keep(standing);
  const text = review.fullText || review.wrongFullText || '';
  if (typeof text !== 'string' || text.split(/\s+/).length < LATE_MIN_WORDS) return keep('late-no-text');
  if (review.isNotReview || review.isNonReview || review.isRoundupArticle || review.isCombinedReview) return keep('late-not-a-review');
  // The Hollywood Reporter files its theater reviews under /movies/movie-reviews/, so that path says nothing.
  if (FILMED.test(text) || /\/(movies|film|tv)\//i.test(String(review.url || '').replace('/movies/movie-reviews/', '/'))) return keep('late-filmed');
  if (!RUN_LINE.test(text)) return keep('late-no-run-line');
  // The same staging playing somewhere else by then (a transfer, a tour stop) could be what the article saw.
  const mine = runNames(show);
  const sameStaging = (r) => [...runNames(r)].some((n) => mine.has(n)) || (venueKey(r) && venueKey(r) === venueKey(show));
  const on = (r) => { const o = showStart(r); return !o || (Date.parse(o) <= Date.parse(day) + 14 * DAY && Date.parse(r.closingDate || '2100-01-01') >= Date.parse(show.closingDate)); };
  if (sameTitle.some((r) => on(r) && sameStaging(r))) return keep('late-other-run-on');
  const ev = runEvidence({ review: { fullText: text, publishDate: review.publishDate }, show, sameTitle });
  const house = venueKey(show);
  if (!ev.ok) return keep(ev.why);
  if (!/^names?$/.test(ev.why) || !house || !` ${fold(text)} `.includes(` ${house} `)) return keep('no-evidence');
  return { action: 'release', late: true, keepDate: true, why: `${ev.why} and the theatre in a late review` };
}

/**
 * Decide what to do with one review.
 *   'release' - the date is an import date and the review is this run's: drop the date (and a flag resting on it)
 *   'keep'    - import-dated, but nothing ties it to this run, or another verdict stands: leave it to the date guard
 *   'none'    - the date is not known to be wrong, or it is not after closing
 */
function decideImportDated({ review, show, piles, sameTitle }) {
  const day = review && show ? dayOf(review.publishDate) : null;
  if (!day) return { action: 'none' };
  const inPile = isImportDated(review, piles);
  if (!inPile && !urlOutranksDate(review, show, day)) return { action: 'none' };
  const { DAYS_AFTER_CLOSE } = require('./date-guard');
  if (!show.closingDate || Date.parse(day) <= Date.parse(show.closingDate) + DAYS_AFTER_CLOSE * DAY) return { action: 'none' };
  const keep = (why) => ({ action: 'keep', why });
  // Two bad dates on one record: the made-up July 1 of this run's own year behind the flag, the import date stored since.
  const defaulted = String(review.wrongProductionNote || '').match(DEFAULTED_NOTE);
  const standing = otherVerdict(review, show, day, defaulted && defaulted[1] === String(showStart(show)).slice(0, 4) ? DEFAULTED_NOTE : DATED_NOTE);
  if (standing) return keep(standing);
  const ev = runEvidence({ review, show, sameTitle });
  // Outside a pile only the url date itself is evidence; a name in the text does not make a real date wrong.
  if (!inPile && ev.why !== 'url-date') return { action: 'none' };
  return ev.ok ? { action: 'release', why: ev.why } : keep(ev.why);
}

const CLEARED_LATE_DAYS = 365; // under a year a real date happens: an archive posted months later, a return we do not list

/**
 * BRO-9677: a ruling (a person, or a model vote applied as an approved fix) put this review on this run, and the stored
 * date is over a year after the run closed. The ruling settles the run, so the date is what is wrong, and it still does
 * harm: the page prints it, and a later revival's opening can claim the review (TheaterMania's 2012 An Enemy of the
 * People, dated by the 2024 revival's listing, showed "March 2024" and tripped the cross-production alarm). Only the
 * date is dropped. A date inside a declared earlier run or tour leg is real.
 */
function decideClearedFalseDate({ review, show }) {
  const none = { action: 'none' };
  const day = review && show ? dayOf(review.publishDate) : null;
  if (!day || !show.closingDate || review._locked === true) return none;
  // Scripts set the clear too, from a guess the date itself may refute: only an approved fix is a ruling.
  if (!require('./approved-fix-flag').hasApprovedFlag(review, 'wrongProductionManualClear') || review.wrongProductionManualClear !== true || review.wrongProduction || review.wrongShow || review.wrongArticle) return none;
  if (!(Date.parse(day) > Date.parse(show.closingDate) + CLEARED_LATE_DAYS * DAY)) return none;
  const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');
  if (isWithinPriorRun(new Date(day), show.priorRuns) || isWithinTourLeg(new Date(day), show.tourLegs)) return none;
  return { action: 'release', dateOnly: true, why: 'a ruling that outranks the date' };
}

/** Apply a release in place: park the import date, drop the flag that rested on it, restore a parked body. */
function applyImportDateRelease(review, why, { keepDate = false, stranded = false, late = false, vetted = false } = {}) {
  const wasFlagged = review.wrongProduction === true;
  if (vetted) review.allowLateDate = true; // the rebuild has its own late-date check, which reads only this
  const day = keepDate ? null : review.publishDate; // keepDate: the stored date is right, only the flag was wrong
  if (wasFlagged) {
    const cv = review.contentVerification;
    if (cv && cv.wrongProduction === true) review.importCvReasoning = cv.reasoning; // the clear below overwrites it
    const note = review.wrongProductionNote || review._wrongProductionReason;
    // The body was parked because of the flag. Put it back before the tier is worked out again.
    // Not when it was also found to be some other page (a hijacked domain's photography tips).
    if (!review.misattributedFullText && !review.showNotMentioned && !review.textMismatch) require('./wrong-production-autoclear').restoreParkedFullText(review);
    require('./wrong-production-clear').clearWrongProductionFlags(review, {
      source: 'import-date-piles', reason: `${stranded ? 'hidden as another show\'s page' : late ? 'dated a few weeks after the closing' : 'the date behind the flag is a site import, page-update or defaulted date'}, review tied to this run by ${why}`, noOverrideStamp: true,
    });
    review.wrongProductionAutoCleared = `${stranded ? STRANDED_CLEAR : IMPORT_CLEAR}: ${why} (was: ${note})`;
    review.wrongProductionAutoClearedAt = new Date().toISOString().slice(0, 10);
  }
  if (review.contentTierReason === 'Wrong production' && review.contentTier !== 'invalid') {
    // A deleted reason is a protected field: the push restore would put "Wrong production" back. Replace it.
    review.contentTierReason = require('./content-quality').classifyContentTier(review).tierReason || 'Wrong-production flag lifted';
  }
  if (day) { // a defaulted date was never stored, so there is nothing to park
    review.importPublishDate = day;
    review.publishDate = null;
    delete review.dateSource;
  }
  return { wasFlagged };
}

const HOME_MIN = 20;

/** Critic -> outlet -> how many reviews, from records whose byline did not come off a Did They Like It listing. */
function bylineCounts(rows) {
  const by = new Map();
  for (const { review } of rows) {
    const c = fold(review.criticName);
    if (!c.includes(' ') || review.source === 'dtli') continue;
    if (!by.has(c)) by.set(c, new Map());
    by.get(c).set(review.outletId, (by.get(c).get(review.outletId) || 0) + 1);
  }
  return by;
}

/**
 * The Did They Like It import that carried the bad dates also put one show's Times critic on its other outlets
 * ("Ben Brantley, USA Today"). True when the listing is the only source for the byline: the critic has a home
 * elsewhere, never wrote for this outlet in any other record, and the text does not name them.
 */
function isForeignByline(review, counts) {
  const c = fold(review.criticName);
  if (review.source !== 'dtli' || !c.includes(' ')) return false;
  const outlets = counts.get(c);
  if (!outlets || outlets.get(review.outletId)) return false;
  if (![...outlets.values()].some((n) => n >= HOME_MIN)) return false;
  return !fold(review.fullText).includes(c);
}

const sameArticle = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '');

/** The site already shows this critic's review for this outlet: a hidden copy adds nothing and could push it out. */
function alreadyShown(review, siblings, { early = false } = {}) {
  const critic = fold(review.criticName);
  const visible = (s) => s.outletId === review.outletId && s.assignedScore != null && !s.duplicateOf && !s.wrongProduction && !s.wrongShow && !s.wrongAttribution;
  // A record dated from the title's older production kept that production's critic, so match the page as well.
  const body = fold(review.fullText || review.wrongFullText).slice(0, 400);
  if (body.length >= 200 && siblings.some((s) => visible(s) && fold(s.fullText).slice(0, 400) === body)) return true;
  if (early && review.url && siblings.some((s) => visible(s) && sameArticle(s.url) === sameArticle(review.url))) return true;
  return !!critic && critic !== 'unknown' && siblings.some((s) => visible(s) && fold(s.criticName) === critic
    && !s.importPublishDate && !String(s.wrongProductionAutoCleared || '').startsWith(IMPORT_CLEAR));
}

/**
 * A review hidden for years skipped the repairs its visible siblings got. Fix what would otherwise go public with it.
 * @param {object[]} siblings - the show's other records
 * @returns {string[]} what was fixed
 */
function repairReleased(review, { counts, siblings = [], early = false }) {
  const done = [];
  // The older production's record supplied the critic too (Charles Isherwood on a 2026 Times review).
  const staleCritic = early && (review.source === 'web-search' || Object.hasOwn(RUN_SPECIFIC_SOURCES, review.source || ''))
    && !['', 'unknown'].includes(fold(review.criticName)) && !` ${fold(review.fullText)} `.includes(` ${fold(review.criticName)} `);
  if (isForeignByline(review, counts) || staleCritic) {
    const twin = siblings.find((s) => s.outletId === review.outletId && s.criticName && !/^unknown$/i.test(s.criticName)
      && review.url && sameArticle(s.url) === sameArticle(review.url) && !isForeignByline(s, counts) && !(early && s.wrongProduction));
    review.importedCriticName = review.criticName;
    review.criticName = twin ? twin.criticName : 'Unknown';
    done.push('byline');
  }
  // Star icons scraped off Time Out listing pages are not the critic's rating (reconcile-source-scores.js, Bug A).
  if (review.scoreSource === 'star-icon' && review.originalScore) {
    require('./rescore-flagging').queueRescoreForClearedRating(review, 'star-icon on a released review');
    if (review.needsRescore !== true && review.humanReviewScore == null) {
      require('./rescore-flagging').markRescoreNeeded(review, 'unreliable star-icon rating cleared on release');
    }
    review._starIconOriginalScore = review.originalScore;
    review.originalScore = null;
    review.originalScoreNormalized = null;
    review.originalScoreCleared = true; // without it the push restore puts the junk star back (review-write-guard CLEAR_BREADCRUMBS)
    review.originalScoreClearedReason = 'star icon scraped off a listing page';
    require('./score-source-provenance').setScoreSourcePreservingProvenance(review, 'star-icon-cleared');
    require('./star-reliability').invalidateStarSidedAdjudication(review, 'star-icon cleared on release');
    done.push('star-icon');
  }
  return done;
}

/** Same-title index: show id -> the other productions of that title. */
function sameTitleIndex(shows) {
  const by = new Map();
  for (const s of shows) { const k = baseTitle(s.title); if (!by.has(k)) by.set(k, []); by.get(k).push(s); }
  return (show) => (by.get(baseTitle(show.title)) || []).filter((s) => s.id !== show.id);
}

/**
 * The other direction: an import date that happens to land inside a run makes an old review look current. Some sites
 * end the address with the production's year (/reviews/aladdin-the-old-vic-2004). When nothing trustworthy dates the
 * review and that year is 3+ years before this production began, it is an earlier production's review.
 * Deliberate, narrow exception to "never take metadata from an address": the year only hides, is never stored, and
 * gives way to a real date, to any year of this run in the same address, and to years before review sites existed
 * (.../what-feminism-looked-like-in-1928 is the story's year).
 */
function evaluateAddressYearGuard({ review, show, piles }) {
  const none = { flag: false };
  const start = show && showStart(show);
  if (!start || !review.url || (show.priorRuns || []).length || (show.tourLegs || []).length) return none;
  if (dayOf(review.publishDate) && !isImportDated(review, piles)) return none;
  let m;
  try { m = /-((?:19|20)\d\d)(?:\.html?)?\/?$/.exec(new URL(review.url).pathname); } catch { return none; }
  const year = m && +m[1], began = +start.slice(0, 4);
  if (!year || year < 1995 || showTitleYears(show).has(year) || !(began - year >= 3)) return none;
  if (urlYearsExcludingTitle(review.url, show).some((y) => y >= began - 2)) return none;
  return { flag: true, year, began };
}

/** The flag above lifts itself once its basis is gone: a real date arrived, or the show now declares the earlier run. */
function releaseAddressYear(review) {
  const note = review.wrongProductionNote;
  require('./wrong-production-autoclear').restoreParkedFullText(review);
  require('./wrong-production-clear').clearWrongProductionFlags(review, { source: 'import-date-piles', reason: 'address-year basis is gone', noOverrideStamp: true });
  review.wrongProductionAutoCleared = `address year no longer outranks this review's date or runs (was: ${note})`;
  review.wrongProductionAutoClearedAt = new Date().toISOString().slice(0, 10);
}

module.exports = { evaluateAddressYearGuard, releaseAddressYear, findImportDatePiles, isImportDated, urlYearMonth, runEvidence, decideImportDated, decideDefaultedDate, decideEarlyDated, decideStranded, decideLateReview, decideClearedFalseDate, FILMED, applyImportDateRelease, sameTitleIndex, pileKeys, bylineCounts, isForeignByline, alreadyShown, repairReleased };
