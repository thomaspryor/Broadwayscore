'use strict';

/**
 * Season listings for finder-based city hubs (BRO-7250). Pure functions, no I/O: the CLI is
 * scripts/city-season-sync.js. A hub should list the local professional productions running now or
 * opening soon BEFORE any review exists, so the source is the producing theatre's own season page
 * (read by an LLM, every row checked against the page text) plus BroadwayWorld's regional listing
 * (dates and art, allowlisted theatres only).
 *
 * Rules carried from the hub work (BRO-6854, BRO-7239): a closing date is only written with its source;
 * tours, concerts, readings, galas, youth and amateur companies never become hub shows; ids follow
 * "<slug>-regional-<year>" (add-show-action.js).
 */

const { norm, hasPhrase, addDays } = require('./city-review-finder');
const { SEASON_SOURCES, MULTI_HOUSE_COMPANIES, companyVenueNames } = require('./city-finder-config');
const { sanitizeVenueForWrite } = require('./venue-classification');
const { isShoutedTitle } = require('./title-display-case');
const { typeForTitle } = require('./city-finder-emit');

const HORIZON_DAYS = 100; // "the next ~3 months"
const MAX_RUN_DAYS = 200; // a longer "run" is a season banner, not a production

const NON_PRODUCTION_RE = /\b(tour|school|youth|teen|kids?|family series|jr\.?|concert|recital|tribute|tree lighting|reading|gala|benefit|fundraiser|workshop|class(es)?|camp|auditions?|open house|improv|karaoke|trivia|silent movie|in concert|live in|storytime|story time|rental|subscription|season ticket|gift|membership|tbd)\b/i;

/** Houses that mostly present touring work: never a producing theatre for a local hub. */
const PRESENTERS = new Set(['ArtsEmerson', 'Emerson Colonial Theatre']);

/** The producing theatre a listing's venue string names, or null (not on the allowlist). */
function resolveTheatre(city, venue) {
  const n = norm(venue);
  if (!n) return null;
  for (const t of city.theatres) {
    const names = [t.name, ...(t.aliases || []), ...((SEASON_SOURCES[t.name] || {}).venues || [])];
    if (names.some((a) => hasPhrase(n, a))) return PRESENTERS.has(t.name) ? null : t;
  }
  return null;
}

const isIso = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')) && !Number.isNaN(Date.parse(d));

/** A row is usable when it has real dates, runs now or inside the horizon, and is not a banner or non-production. */
function usableWindow(row, today, horizonDays = HORIZON_DAYS) {
  if (!isIso(row.start) || !isIso(row.end) || row.start > row.end) return false;
  if ((Date.parse(row.end) - Date.parse(row.start)) / 86400000 > MAX_RUN_DAYS) return false;
  // BRO-10282: one night is a reading or a concert, not a production (the emit path already said so;
  // this path listed six of them as plays). A run already narrowed by its page keeps its first performance.
  if (row.start === row.end) return false;
  return row.end >= today && row.start <= addDays(today, horizonDays);
}

/** BroadwayWorld's word filter stars out letters inside ordinary names ("HitchC*CK"). Only names it is known to break. */
const unstarredTitle = (t) => String(t || '').replace(/\bhitchc\*ck/gi, 'Hitchcock').replace(/\bd\*ck (?=whittington|tracy|van dyke)/gi, 'Dick ').replace(/\bmoby[- ]d\*ck\b/gi, 'Moby Dick');

/** BroadwayWorld regional-listing rows -> season rows, allowlisted professional theatres only. */
function fromBwwRows(rows, city, today, horizonDays = HORIZON_DAYS) {
  const out = [];
  for (const r of rows || []) {
    const t = resolveTheatre(city, r.theatre);
    if (!t || !t.pro || NON_PRODUCTION_RE.test(r.title)) continue;
    const row = { title: unstarredTitle(r.title), theatre: t.name, city: t.city || r.city, start: r.start, end: r.end, source: 'broadwayworld-regional-listing', pageUrl: r.bwwUrl, image: r.image || null };
    if (usableWindow(row, today, horizonDays)) out.push(row);
  }
  return out;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const FULL = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
/** The page names this month with a day number beside it ("Nov 12", "12 November"), not just a word that starts alike. */
const monthIn = (text, iso) => {
  const i = Number(iso.slice(5, 7)) - 1;
  const m = `(?:${MONTHS[i]}\\.?|${FULL[i]})`;
  return new RegExp(`\\b${m}\\s*\\d{1,2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?\\s*${m}\\b`, 'i').test(text);
};

/**
 * BRO-8493: the month must be named NEAR the title, not anywhere on the page (a footer, a header or another
 * show's dates would corroborate a date the LLM invented for this title). True when the start or end month
 * (with a day number) shows up within MONTH_WINDOW chars of any occurrence of the title in the page text.
 */
const MONTH_WINDOW = 400;
function* titleWindows(pageText, title) {
  const words = String(title).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!words.length) return;
  const text = String(pageText || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${words.join('[^\\p{L}\\p{N}]+')}(?![\\p{L}\\p{N}])`, 'giu');
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const from = Math.max(0, m.index - MONTH_WINDOW);
    yield { text: text.slice(from, m.index + m[0].length + MONTH_WINDOW), start: m.index - from, end: m.index + m[0].length - from };
  }
}

function monthNearTitle(pageText, title, row) {
  for (const { text: win } of titleWindows(pageText, title)) {
    if (monthIn(win, row.start) || monthIn(win, row.end)) return true;
  }
  return false;
}

/**
 * BRO-8717: a season page can print a past run even when the reader returns a future year.
 * Check here too: without a production link, settleRunDates cannot corroborate it later.
 * No fallback year: only explicitly dated ranges can contradict the reader. Annual shows
 * that also print a current run survive, as do unrelated dates and year-less listings.
 */
function wrongYearNearTitle(pageText, title, row) {
  const runs = [];
  for (const { text, start, end } of titleWindows(pageText, title)) {
    const matches = [...text.matchAll(new RegExp(RANGE_RE.source, RANGE_RE.flags))];
    const associated = [];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const after = m.index + m[0].length;
      const between = after <= start ? text.slice(after, start) : m.index >= end ? text.slice(end, m.index) : null;
      if (between === null) continue;
      // Only dates and date labels may connect the title to its run. Another title or
      // prose breaks that association, even when it sits inside the 400-char window.
      const labels = norm(between.replace(new RegExp(RANGE_RE.source, RANGE_RE.flags), ' '));
      if (!/^(?:(?:past event|(?:last|this|next|previous) season|dates?|performances?|from|and)\s*)*$/.test(labels)) continue;
      associated.push({ index: m.index, end: matches[i + 1]?.index, following: m.index >= end });
    }
    // The title's own following dates, even year-less ones, take precedence over
    // a preceding listing's dates. Date-before-title headers still work on their own.
    const following = associated.filter((match) => match.following);
    for (const match of following.length ? following : associated) {
      // Retain the opening line after this range, but not a following production's range.
      const range = runRangeFromShowPage(text.slice(match.index, match.end));
      if (range) runs.push(range);
    }
  }
  return runs.some((run) => sameRunOtherYear(row, run))
    && !runs.some((run) => run.first <= row.end && run.end >= row.start);
}

/**
 * BRO-8477: a heading the page renders in capitals comes back from the reader in capitals, and a shouted
 * title in shows.json fails validate-data. BRO-3920 bars guessing a casing from the string, so the only
 * casing used is one the page itself prints in mixed case. Returns that spelling, or null (hold the row).
 */
function casedSpelling(title, pageText) {
  const src = String(title).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/['\u2019]/g, "['\u2019]").replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${src}(?![\\p{L}\\p{N}])`, 'giu');
  // Title-case shape only: a lowercase sentence fragment ("the great gatsby soundtrack") is prose, not the title.
  for (const m of String(pageText || '').match(re) || []) if (/\p{Ll}/u.test(m) && !isShoutedTitle(m, { minWords: 1 }) && m.split(/\s+/).every((w) => !/^\p{Ll}/u.test(w) || SMALL_WORDS.has(w.toLowerCase().replace(/[^a-z]/g, '')))) return m.replace(/\s+/g, ' ');
  return null;
}
const SMALL_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'in', 'on', 'at', 'to', 'for', 'by', 'with', 'from', 'is', 'as', 'but', 'nor', 'vs']);

/**
 * BRO-9317: the cased spelling a page's structured metadata gives (og:title, <title>, JSON-LD "name"), or null.
 * BroadwayWorld's regional listing prints every title in capitals ("THE FULL MONTY"); the theatre's own page says
 * "The Full Monty | Smash Hit Musical Comedy | San Jose Stage". A metadata value counts only when one of its
 * " | " / " - " segments has exactly the shouted title's words and is not itself shouted. Never guessed from the string.
 */
function casedFromMeta(title, html) {
  const key = (t) => String(t).toLowerCase().replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const want = key(title);
  if (!want) return null;
  const decode = (v) => String(v).replace(/&amp;/g, '&').replace(/&#0?39;|&apos;|&#x27;/gi, "'").replace(/&rsquo;|&#8217;/g, '’').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
  const h = String(html || '');
  const vals = [];
  const meta = (re) => { for (const m of h.matchAll(re)) vals.push(decode(m[2])); };
  meta(/<meta[^>]+property=["']og:title["'][^>]*?\scontent=(["'])(.*?)\1/gi);
  meta(/<meta[^>]+content=(["'])(.*?)\1[^>]*property=["']og:title["']/gi);
  for (const m of h.matchAll(/<title[^>]*>([^<]+)<\/title>/gi)) vals.push(decode(m[1]));
  // JSON-LD only: a "name" anywhere in page scripts (hydration state, tag lists) is not the title.
  for (const blk of h.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    for (const m of blk[1].matchAll(/"name"\s*:\s*"([^"]{1,200})"/g)) vals.push(decode(m[1]));
  }
  const titleShaped = (t) => /\p{Ll}/u.test(t) && !isShoutedTitle(t, { minWords: 1 })
    && t.split(/\s+/).every((w) => !/^\p{Ll}/u.test(w) || SMALL_WORDS.has(w.toLowerCase().replace(/[^a-z]/g, '')));
  for (const v of vals) {
    for (const seg of [v, ...v.split(/\s+[|–—-]\s+/)]) {
      const t = seg.trim();
      if (key(t) === want && titleShaped(t)) return t;
    }
  }
  return null;
}

/**
 * LLM rows read from a theatre's season page -> season rows. Nothing the page does not say survives:
 * the title must appear in the page text, the start or end month must be named within ~400 chars of it, and a production link
 * must be one of the page's own links.
 */
function fromPageRows(rows, { theatre, pageText, pageLinks = [], pageUrl, today, horizonDays = HORIZON_DAYS }) {
  const hay = norm(pageText);
  const links = new Set(pageLinks);
  const out = [];
  for (const r of rows || []) {
    if (!r || !r.title || NON_PRODUCTION_RE.test(r.title)) continue;
    if (!` ${hay} `.includes(` ${norm(r.title)} `)) continue;
    let title = String(r.title).trim();
    if (isShoutedTitle(title)) { title = casedSpelling(title, pageText); if (!title) continue; }
    const row = { title, theatre: theatre.name, city: theatre.city, start: r.start, end: r.end, source: 'theatre-season-page', type: r.type, pageUrl: links.has(r.url) ? r.url : pageUrl, image: null };
    if (!usableWindow(row, today, horizonDays)) continue;
    if (!monthNearTitle(pageText, title, row) && !monthNearTitle(pageText, r.title, row)) continue;
    if (wrongYearNearTitle(pageText, r.title, row)) continue;
    out.push(row);
  }
  return out;
}

/**
 * Shows queued in pending-fix plans, so the daily job does not propose them twice. A plan that failed
 * validation, was rejected or was superseded must NOT count: its shows never reached shows.json and would
 * otherwise be locked out forever (BRO-7250 review). `skipFile(name)` drops the caller's own plan files.
 */
const LIVE_PLAN_STATUS = new Set(['pending', 'applied', 'partial']);
function pendingShows(plans) {
  const out = [];
  for (const pj of plans || []) {
    if (!pj || !LIVE_PLAN_STATUS.has(pj.status)) continue;
    for (const a of (pj.plan && pj.plan.actions) || []) if (a && a.show) out.push(a.show);
  }
  return out;
}

/**
 * BRO-7291 (class 6, wrong dates from season pages): the run printed on a production's OWN page
 * ("Extended! Oct 27 – Dec 13", "First Look (previews): Oct 27 - Nov 1 mat"). A season page or listing is a
 * summary that an LLM reads; GRIM came out of one as Nov 27 while its own page said Oct 27. Returns
 *   { first, end, opening, snippet }  first/last performance; opening = an "opening (night)|opens <date>" line, else
 *   the day after the last preview (same day for a matinee), else the first performance. null when no run is printed.
 * `year` is the season year (the row's start year); a range that wraps the new year moves its end to year + 1.
 */
const MON_RE = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MON_N = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const DASH = '\\s*(?:-|–|—|to|through|thru)\\s*';
// "Sun, Jan 31, 2027 - Sun, Mar 21, 2027" (Berkeley Rep, BRO-10282): the closing date may carry its weekday too.
const WEEKDAY = '(?:(?:sun|mon|tues?|wed(?:nes)?|thur?s?|fri|sat(?:ur)?)(?:day)?\\.?,?\\s+)?';
const RANGE_RE = new RegExp(`\\b${MON_RE}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d\\d))?${DASH}${WEEKDAY}(?:${MON_RE}\\.?\\s+)?(\\d{1,2})(?!\\d)(?:st|nd|rd|th)?(?:,?\\s+(20\\d\\d))?`, 'gi');
const PREVIEW_RE = new RegExp(`preview(?:s|ing)?\\b[^.:]{0,20}:?\\s*${MON_RE}\\.?\\s+\\d{1,2}${DASH}(?:${MON_RE}\\.?\\s+)?(\\d{1,2})(?!\\d)(?:,?\\s+20\\d\\d)?(\\s+mat(?:inee)?\\b)?`, 'i');
const OPENS_RE = new RegExp(`\\b(?:opening(?:\\s+night)?|opens|official opening)\\s*:?\\s*(?:(?:sun|mon|tues?|wed(?:nes)?|thur?s?|fri|sat(?:ur)?)(?:day)?\\.?,?\\s+)?${MON_RE}\\.?\\s+(\\d{1,2})(?!\\d)`, 'i');
const pad2 = (n) => String(n).padStart(2, '0');
const monN = (m) => MON_N[String(m).toLowerCase().slice(0, 3)];
const okDate = (y, m, d) => { const t = new Date(Date.UTC(y, m - 1, d)); return t.getUTCMonth() === m - 1 && t.getUTCDate() === d; };
/** One RANGE_RE match -> { first, end } (ISO), or null for a non-date or a window that is not a run. */
function runFromMatch(m, year) {
  const m1 = monN(m[1]); const d1 = Number(m[2]);
  const m2 = m[4] ? monN(m[4]) : m1; const d2 = Number(m[5]);
  // "Jan 5 – Feb 9, 2027": the end's year names the start's too (one earlier when the run wraps the new year)
  const y1 = Number(m[3] || (m[6] ? Number(m[6]) - (m2 < m1 ? 1 : 0) : year));
  if (!y1 || !m1 || !m2 || !okDate(y1, m1, d1)) return null;
  let y2 = Number(m[6] || y1);
  if (!m[6] && (m2 < m1 || (m2 === m1 && d2 < d1))) y2 = y1 + 1;
  if (!okDate(y2, m2, d2)) return null;
  const first = `${y1}-${pad2(m1)}-${pad2(d1)}`;
  const end = `${y2}-${pad2(m2)}-${pad2(d2)}`;
  const days = (Date.parse(end) - Date.parse(first)) / 86400000;
  if (days < 1 || days > MAX_RUN_DAYS) return null; // a single performance window or a season banner
  return { first, end, y1 };
}
/** The run printed straight after the title ("Lizard Boy February 19 - April 3, 2027"), as { index }, or null. */
function runAfterTitle(t, title, year) {
  const key = norm(title);
  if (!key) return null;
  for (const m of t.matchAll(new RegExp(RANGE_RE.source, RANGE_RE.flags))) {
    const before = norm(t.slice(Math.max(0, m.index - title.length - 40), m.index).replace(new RegExp(`${WEEKDAY}$`, 'i'), ''));
    if ((before === key || before.endsWith(` ${key}`)) && runFromMatch(m, year)) return { index: m.index };
  }
  return null;
}
/**
 * The first run printed, as { first, end, opening, snippet, runs }. `runs` lists EVERY run the page prints
 * ({ first, end }, the first one included) so a caller can tell "last year's dates" from "only last year's dates".
 */
function runRangeFromShowPage(text, { year, title } = {}) {
  const t = String(text || '').replace(/\s+/g, ' ');
  // BRO-10282: a site menu can print other shows' runs above this one's (San Francisco Playhouse). When the page
  // prints the title directly followed by a run, that run is this show's; otherwise the first run stands.
  const titled = title ? runAfterTitle(t, title, year) : null;
  const re = new RegExp(RANGE_RE.source, RANGE_RE.flags);
  let m;
  let out = null;
  const runs = [];
  while ((m = re.exec(t))) {
    const run = runFromMatch(m, year);
    if (!run) continue;
    const { first, end, y1 } = run;
    runs.push({ first, end });
    if (out || (titled && m.index !== titled.index)) continue;
    let opening = first;
    const pv = PREVIEW_RE.exec(t);
    const op = OPENS_RE.exec(t);
    const pick = (mon, day) => { const mm = monN(mon); const dd = Number(day); if (!mm) return null; for (const yy of [y1, y1 + 1]) { const iso = `${yy}-${pad2(mm)}-${pad2(dd)}`; if (okDate(yy, mm, dd) && iso >= first && iso <= end) return iso; } return null; };
    // An explicit opening line wins; else the day after the last preview (the same day when previews end on a
    // matinee: GRIM "previews Oct 27 - Nov 1 mat", regular performances from Nov 1 eve); else the first performance.
    const opened = op && pick(op[1], op[2]);
    const lastPreview = pv && pick(pv[2] || pv[1], pv[3]);
    if (opened) opening = opened;
    // "Pay What You Can Preview Runs Jan 21 – Feb 14" (City Lights) is a ticket label beside the run, not the previews.
    else if (lastPreview && lastPreview < end) opening = pv[4] ? lastPreview : addDays(lastPreview, 1);
    out = { first, end, opening, snippet: t.slice(Math.max(0, m.index - 30), m.index + m[0].length + 10).trim() };
  }
  return out && { ...out, runs };
}

/**
 * BRO-10282: 'musical' when the production's own page credits a score, else null. The title list in city-finder-emit
 * cannot know a new title, so The Interestings and Lizard Boy went up as plays while their pages credit "Music and
 * Lyrics by". A credit is required: "musical" alone also appears in site menus and other shows' blurbs. It must follow this
 * show's title, since the same page also advertises other shows with their credits. "Original score by" is no evidence:
 * plays credit their incidental music that way.
 */
const SCORE_CREDIT_RE = /\b(?:music\s*(?:and|&|,)\s*lyrics|book\s*(?:and|&|,)\s*(?:music|lyrics)|lyrics)\s*(?:(?:and|&)\s*(?:book|music)\s*)?by\b/gi;
const CREDIT_REACH = 600; // a credit this far or less below the show's own title is that show's
function typeFromShowPage(text, title = '') {
  if (/\bplay with music\b/i.test(`${title} ${text}`)) return null;
  const t = String(text || '').replace(/\s+/g, ' ');
  const key = norm(title);
  for (const m of t.matchAll(SCORE_CREDIT_RE)) {
    if (!key || ` ${norm(t.slice(Math.max(0, m.index - CREDIT_REACH), m.index))} `.includes(` ${key} `)) return 'musical';
  }
  return null;
}

/** Days between two ISO dates (absolute). */
const gapDays = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 86400000;
/** A listing and a season page that disagree on the run by more than this need the production's own page. */
const DATE_CONFLICT_DAYS = 3;

const keyOf = (r) => `${norm(r.title)}|${norm(r.theatre)}`;

/** One row per production: theatre-page dates win over the listing; the listing's art is kept. */
function mergeSeason(lists) {
  const byKey = new Map();
  for (const row of lists.flat()) {
    const k = keyOf(row);
    const prev = byKey.get(k);
    if (!prev) { byKey.set(k, { ...row, sources: [row.source] }); continue; }
    const winner = row.source === 'theatre-season-page' && prev.source !== 'theatre-season-page' ? row : prev;
    const loser = winner === row ? prev : row;
    // BRO-7291 class 6: two sources that disagree on the run are a question for the production's own page, not a coin toss.
    const conflict = prev.dateConflict || gapDays(row.start, prev.start) > DATE_CONFLICT_DAYS || gapDays(row.end, prev.end) > DATE_CONFLICT_DAYS
      ? { [row.source]: `${row.start}..${row.end}`, [prev.source]: `${prev.start}..${prev.end}`, ...(prev.dateConflict || {}) } : null;
    byKey.set(k, { ...winner, image: winner.image || loser.image, bwwUrl: [winner, loser].map((x) => x.pageUrl).find((u) => /broadwayworld/.test(u || '')) || null, sources: [...new Set([...(prev.sources || [prev.source]), row.source])], ...(conflict ? { dateConflict: conflict } : {}) });
  }
  return [...byKey.values()].sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
}

/** ISO date moved by whole years (Feb 29 -> Mar 1 in a non-leap year is fine: it only feeds a gap check). */
const shiftYears = (iso, n) => `${Number(iso.slice(0, 4)) + n}${iso.slice(4)}`;
/**
 * The page's run is the row's run with a different year: same first/opening and closing day-of-year
 * (within DATE_CONFLICT_DAYS) once moved into the row's closing year, and the years really differ.
 */
function sameRunOtherYear(row, range) {
  if (!isIso(row.start) || !isIso(row.end) || !isIso(range.first) || !isIso(range.end)) return false;
  const n = Number(row.end.slice(0, 4)) - Number(range.end.slice(0, 4));
  if (!n) return false;
  const end = shiftYears(range.end, n);
  const starts = [range.first, range.opening].filter(isIso).map((d) => shiftYears(d, n));
  return gapDays(end, row.end) <= DATE_CONFLICT_DAYS && starts.some((d) => gapDays(d, row.start) <= DATE_CONFLICT_DAYS);
}

/**
 * Settle a merged season row's dates against its production page (BRO-7291 class 6). `range` is
 * runRangeFromShowPage's result for row.pageUrl (null when there is no production page or it printed no run).
 * The page's run wins over the season page and the listing. Without it, a row whose sources disagree is held.
 * @returns {{ row: object, held: string|null }}
 */
function settleRunDates(row, range, pageUrl) {
  // BRO-8259: the page prints THIS run in another year (ArtsEmerson's "Past Event Jan 31—Feb 09, 2025" for
  // Life & Times of Michael K; the season-page LLM gave it 2027). The row's year is a guess, the page's is not:
  // hold it rather than drop the range as a sidebar and publish a past production as upcoming.
  // An annual show whose page also prints THIS year's run (any printed run overlapping the row) is not held.
  const overlaps = (r) => r.first <= row.end && r.end >= row.start;
  if (range && sameRunOtherYear(row, range) && !(range.runs || []).some(overlaps)) {
    return { row, held: `production page prints this run in ${range.end.slice(0, 4)} ("${range.snippet}"), not ${row.end.slice(0, 4)}: a past (or future) season, not this one` };
  }
  // A range that does not even overlap what the sources said is another production's (a sidebar, "also playing").
  if (range && !(range.first <= row.end && range.end >= row.start)) range = null;
  if (range) {
    return { row: { ...row, start: range.opening, end: range.end, firstPerformance: range.first, source: 'theatre-show-page', dateNote: `production page "${range.snippet}" (${pageUrl})` }, held: null };
  }
  if (row.dateConflict) return { row, held: `sources disagree on the run (${Object.entries(row.dateConflict).map(([k, v]) => `${k} ${v}`).join(' vs ')}) and the production page printed none` };
  return { row, held: null };
}

/**
 * Existing hub show for a season row (same title and year; the venue names the theatre). BRO-8402: for a multi-house
 * company the venue is a house ("Emerson Paramount Center, Boston, MA"), not the company, so any of its houses (and
 * the row's own settled venue) count as naming it.
 */
function findExisting(row, shows) {
  const yr = (d) => String(d || '').slice(0, 4);
  const same = shows.filter((s) => norm(s.title) === norm(row.title) && [yr(s.openingDate), yr(s.closingDate)].some((y) => y && (y === yr(row.start) || y === yr(row.end))));
  const names = companyVenueNames(row.theatre).filter(Boolean).map((n) => norm(n).replace(/^the /, '')).filter(Boolean);
  const atHouse = (s) => names.some((th) => norm(s.venue || '').includes(th));
  // BRO-10282: one run at one theatre is one show even when a page adds words to its title ("Coriolanus Translated by
  // Sean San José" beside our "Coriolanus").
  const extended = (a, b) => a.startsWith(`${b} `) || b.startsWith(`${a} `);
  const near = (a, b) => isIso(a) && isIso(b) && gapDays(a, b) <= DATE_CONFLICT_DAYS;
  return same.find(atHouse)
    || shows.find((s) => atHouse(s) && extended(norm(s.title), norm(row.title)) && near(s.closingDate, row.end) && (near(s.openingDate, row.start) || near(s.previewsStartDate, row.start)))
    || null;
}

/**
 * BRO-8402: the house a multi-house company's production page prints, or null. `text` is the page's visible text
 * (season-page-reader pageToText), `html` its raw HTML (for JSON-LD), `houses` the company's canonical houses
 * (MULTI_HOUSE_COMPANIES). Order of trust:
 *   1. a visible "Venue <name> <street address>" line: the canonical house it names ("Jackie Liebergott Black Box
 *      Theatre, Emerson Paramount Center" -> "Emerson Paramount Center"), else null (a guest venue keeps the company name);
 *   2. only when the page prints no Venue label at all: JSON-LD location.name, and only if it names a known house.
 * The visible line wins because ArtsEmerson's JSON-LD is a site-wide default (Kunene and the King prints
 * "Emerson Cutler Majestic Theatre" while its JSON-LD says "Emerson Paramount Center").
 */
const VENUE_LINE_RE = /\bVenue\b:?\s+([^\d|]{3,120}?)[\s,]+(\d{1,5}\s+[A-Z][A-Za-z.]*(?:\s+[A-Z][A-Za-z.]*)*\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Way|Pl|Place|Sq|Square|Dr|Drive)\b)/g;
function houseNamed(line, houses) {
  const n = ` ${norm(line)} `;
  let best = null;
  for (const h of houses || []) {
    const words = String(h).split(/\s+/);
    for (const form of [h, words.length > 2 ? words.slice(1).join(' ') : null].filter(Boolean)) {
      const at = n.indexOf(` ${norm(form)} `);
      if (at >= 0 && (!best || at < best.at)) best = { at, house: h };
    }
  }
  return best && best.house;
}
function venueFromShowPage({ text = '', html = '' } = {}, houses = []) {
  const t = String(text).replace(/\s+/g, ' ');
  let printed = null;
  for (const m of t.matchAll(VENUE_LINE_RE)) {
    const line = m[1].replace(/[\s,]+$/, '').trim();
    if (!/\p{L}/u.test(line)) continue;
    const house = houseNamed(line, houses);
    if (house) return house;
    printed = true; // a Venue line naming no known house (a guest venue): keep the company name, never trust JSON-LD
  }
  // Reviewers (BRO-8402): a Venue label whose address the regex missed is not "no Venue line"; JSON-LD is a
  // site-wide default, so it is trusted only when the page has no Venue label at all.
  if (printed || /\bVenue\b/.test(t)) return null;
  const ld = /"location"\s*:\s*\{[^{}]*?"name"\s*:\s*"([^"]{2,120})"/.exec(String(html));
  return (ld && houseNamed(ld[1], houses)) || null;
}

const slugify = (t) => String(t).toLowerCase().replace(/&/g, ' and ').replace(/['’]/g, '').normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/** id "<title>-regional-<year>"; a clash adds the theatre's first word; a second clash drops the row. */
function showId(row, taken) {
  const year = row.start.slice(0, 4);
  const base = slugify(row.title);
  const first = slugify(row.theatre).replace(/^the-/, '').split('-')[0];
  return [`${base}-regional-${year}`, `${base}-${first}-regional-${year}`].find((id) => !taken.has(id)) || null;
}

/**
 * The add-show entry for a season row. Dates are the theatre's own (closingDate + closingDateSource);
 * `images` is filled by the caller once the art is on disk.
 */
function buildShow(row, { id, hubSlug, hub, city, today }) {
  // BRO-8402: a multi-house company's venue is the house its production page printed (row.venue, set by
  // city-season-sync settleDates); every other company, or a page that printed none, keeps the company name.
  const place = (MULTI_HOUSE_COMPANIES[row.theatre] && row.venue) || row.theatre;
  return {
    id, title: row.title, slug: id,
    venue: sanitizeVenueForWrite(`${place}, ${row.city || city.defaultCity}, ${city.state}`),
    status: row.start > today ? 'upcoming' : 'open',
    // BRO-9052: BWW listing rows carry no type; use the shared emit musical list (Rent was typed play).
    type: row.type === 'musical' || row.type === 'play' ? row.type : typeForTitle(row.title),
    category: 'regional', market: 'regional',
    ...(row.firstPerformance && row.firstPerformance < row.start ? { previewsStartDate: row.firstPerformance } : {}),
    openingDate: row.start, openingDateSource: row.dateNote || row.source,
    closingDate: row.end, closingDateSource: row.dateNote || row.source,
    discoverySource: hub.discoverySource,
    localOnly: true, city: hubSlug,
    discoveredAt: today,
    evidenceUrls: [row.pageUrl, row.bwwUrl].filter(Boolean).filter((u, i, a) => a.indexOf(u) === i).slice(0, 3),
  };
}

/**
 * BRO-10282: field edits that bring a hub show already listed from BroadwayWorld in line with the run its own theatre
 * prints. Until now a listed show was skipped on every later run, so a wrong listing (The Interestings closing five weeks
 * early, Topdog/Underdog two months early) stayed for good. Dates from the listing, or read earlier from the production's
 * own page (a run gets extended), are replaced, and only by that page; dates a person or another check set are left alone.
 */
const LISTING_SOURCE = 'broadwayworld-regional-listing';
const PAGE_SOURCES = new Set(['theatre-show-page']);
// No oldValue: new-fix-plan.js fills it in plan order (an openingDate edit rewrites openingDateSource first).
function correctListed(show, row) {
  if (!show || !PAGE_SOURCES.has(row.source) || show.status === 'closed') return [];
  const out = [];
  const set = (field, newValue) => { if (newValue && show[field] !== newValue) out.push({ type: 'data-edit', file: 'shows.json', showId: show.id, field, newValue }); };
  const fromPage = (src) => /^production page "/.test(src || '');
  const due = (src, moved) => src === LISTING_SOURCE || (fromPage(src) && moved); // no edit just to reword the note
  if (due(show.closingDateSource, show.closingDate !== row.end)) { set('closingDate', row.end); set('closingDateSource', row.dateNote); }
  if (due(show.openingDateSource, show.openingDate !== row.start)) {
    if (row.firstPerformance && row.firstPerformance < row.start) set('previewsStartDate', row.firstPerformance);
    set('openingDate', row.start); set('openingDateSource', row.dateNote);
  }
  if (row.type === 'musical' && show.type === 'play') set('type', 'musical');
  return out;
}

/**
 * BRO-8486 (BRO-8455 item 3): what to do with each candidate's image. A production with no real image, or whose image is
 * shared with another production (the theatre's site-wide banner), is still ADDED, just without art; validate-data flags
 * it and the Mon/Thu fetch-show-images cron fills it. Never a reason to drop the production (the Grinch, Scrooge, Fargo
 * and A Christmas Story were lost that way). Returns one { keep: true, withArt, note } per candidate, same order.
 */
function planArt(cands) {
  const perHash = {};
  for (const c of cands) if (c.hash) perHash[c.hash] = (perHash[c.hash] || 0) + 1;
  return cands.map((c) => {
    const shared = !!(c.hash && perHash[c.hash] > 1);
    const withArt = !!c.art && !shared;
    return { keep: true, withArt, note: withArt ? null : shared ? 'image shared with another production (site-wide banner)' : 'no real image' };
  });
}

module.exports = { correctListed, typeFromShowPage, casedFromMeta, casedSpelling, planArt, runRangeFromShowPage, settleRunDates, DATE_CONFLICT_DAYS, HORIZON_DAYS, NON_PRODUCTION_RE, resolveTheatre, usableWindow, fromBwwRows, fromPageRows, mergeSeason, findExisting, pendingShows, showId, buildShow, slugify, venueFromShowPage };
