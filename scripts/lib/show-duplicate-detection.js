/**
 * show-duplicate-detection.js — detect TITLE-FRAGMENT duplicate show entries.
 *
 * This is the gap left by scripts/audit-duplicate-shows.js: that audit groups
 * candidates by `normalizeTitle|year`, so it can only compare shows that already
 * share a normalized title. Title-fragment dupes have DIFFERENT normalized titles
 * — one entry's title is a fragment of another's — so they never land in the same
 * group and slip through. Examples that shipped (2026-06 audit, handoff #3):
 *   - "Godot's To-Do List" inside a "Krapp's Last Tape / Godot's To-Do List" entry
 *   - "Hito no Chikara" inside the full "Yamato — The Drummers of Japan…" entry
 *
 * Rule: two entries at the SAME canonical venue with OVERLAPPING run dates where
 * one title's significant words are a STRICT SUBSET of the other's (on RAW tokens,
 * not normalized).
 *
 * FALSE-POSITIVE GUARDS (verified 0 hits on the live catalog):
 *   - Revivals share a title but differ in year ⇒ non-overlapping dates ⇒ excluded.
 *   - Repertory trilogies / multi-programme seasons (The Norman Conquests = 3
 *     plays; Alvin Ailey "New Works" vs "Legacy") are SIBLINGS — neither raw title
 *     is a subset of the other ⇒ excluded by the strict-subset test. (We compare
 *     RAW tokens, not normalizeTitle, which strips the distinguishing subtitle and
 *     would collapse the siblings together.)
 */

'use strict';

const { foldDiacritics } = require('./title-match');
const { isRejectedTodayTixId } = require('./todaytix-rejected-filter');

function canonicalVenue(show) {
  return (show.venue || '')
    .toLowerCase()
    .replace(/\s*\(.*?\)\s*/g, ' ') // drop parentheticals e.g. "(Over 18s Only)"
    // "Marjorie S. Deane Little Theater @ The West Side Y" names the building the room
    // sits in; "The Marjorie S. Deane Little Theater" is the same room (Going Bacharach
    // dup, BRO-6481). A leading "the" and an "@ <building>" tail are formatting.
    .replace(/\s*@.*$/, '')
    .replace(/^the\s+/, '')
    // Punctuation is formatting, not identity: "59E59 Theaters - Theater C"
    // and "59E59 Theaters, Theater C" are one room (crazy-mama dup, 2026-09-27).
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Same venue, allowing one name to be the other plus ONLY a room suffix:
// "SoHo Playhouse" vs "Soho Playhouse Main Stage", "New World Stages" vs
// "New World Stages Stage 5" (Jena Friedman: Motherfucker dup, BRO-4503). The
// suffix must be generic room words / a number / a single letter, so a
// different house that merely starts the same ("Park" / "Park Avenue Armory")
// never matches. Stricter-by-suffix cousin of retire-show-action.js sameHouse().
const ROOM_WORDS = new Set(['main', 'stage', 'studio', 'theatre', 'theater', 'house', 'hall', 'room', 'space', 'upstairs', 'downstairs']);
// BRO-8683: one house, two spellings. "Theatre Royal Haymarket" / "Haymarket, Theatre Royal" is
// the same words in another order, and the Shaftesbury Theatre is renamed the Judi Dench Theatre
// from Feb 2027. Either hid London twin pairs from the exact-venue check below.
const HOUSE_RENAMES = [[/\bjudi dench\b/, 'shaftesbury']];
function houseWordKey(v) {
  let k = v;
  for (const [re, to] of HOUSE_RENAMES) k = k.replace(re, to);
  return k.split(' ').filter(Boolean).sort().join(' ');
}
function sameVenueOrRoom(va, vb) {
  return compareVenues(va, vb);
}

function compareVenues(va, vb, keyA, keyB) {
  if (!va || !vb || va === 'tba' || vb === 'tba') return false;
  if (va === vb) return true;
  if ((keyA ?? houseWordKey(va)) === (keyB ?? houseWordKey(vb))) return true;
  const [short, long] = va.length <= vb.length ? [va, vb] : [vb, va];
  if (!long.startsWith(`${short} `)) return false;
  return long.slice(short.length).trim().split(/\s+/).every((w) => ROOM_WORDS.has(w) || /^\d+$|^[a-z]$/.test(w));
}

function runStart(show) {
  return show.previewsStartDate || show.openingDate || null;
}

function datesOverlap(a, b) {
  const as = runStart(a);
  const bs = runStart(b);
  if (!as || !bs) return false;
  const ae = a.closingDate || as;
  const be = b.closingDate || bs;
  return as <= be && bs <= ae;
}

// BRO-8683: "Feeling Afraid" (announced, no dates, no ticket link) sat beside the dated "Feeling
// Afraid As If Something Terrible Is Going To Happen" at the same house. A row with no run date at
// all cannot overlap anything, so datesOverlap hid it. Only the dateless side of a pair counts.
function undatedStray(a, b) {
  const noDates = (s) => !s.previewsStartDate && !s.openingDate && !s.closingDate;
  // A CLOSED dated run is history, so a later announcement is a new run ("Grown-Up Nights!
  // Fraggle Rock" closed in June, the family run is announced), not a stray of it.
  // A run whose closing date has passed is history even if a feed never set status "closed".
  const today = new Date().toISOString().slice(0, 10);
  const live = (s) => !!runStart(s) && s.status !== 'closed' && !(s.closingDate && s.closingDate < today);
  // The dateless side must itself be a live listing: a closed or cancelled stub is history too.
  const stub = (s) => noDates(s) && !['closed', 'cancelled', 'canceled', 'archived'].includes(s.status);
  // The stub must belong to the live run's year (its id year, when it has one): an undated 2024 row
  // beside a 2026 run is an older production, not a stray of it.
  const sameYear = (st, run) => { const m = /-(\d{4})$/.exec(st.id || ''); return !m || m[1] === String(runStart(run) || '').slice(0, 4); };
  return (stub(a) && live(b) && sameYear(a, b)) || (stub(b) && live(a) && sameYear(b, a));
}

function rawTitleTokens(show) {
  return new Set(
    foldDiacritics(show.title || '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 2),
  );
}

// BRO-7156: one run listed twice under a longer and a shorter title, where the
// shorter title is the longer one's leading words: a comma subtitle ("Honor" /
// "Honor, An Artist Lecture"), a byline read into the title ("Lumin" / "Lumin By
// Emma Gibson") or a listing counter ("Berlin" / "Berlin_2027"). The kept-title
// checks above all miss a one-word title (isStrictTitleSubset needs 2+ words,
// normalizeTitle strips only colon/dash tails). Tight by construction: same
// house, the SAME first date, and the same closing date when both state one.
// A 2026-11-13 dry run over shows.json: 45 same-house same-start pairs, 3 hits,
// all three real duplicates.
const PART_WORDS = new Set(['part', 'parts', 'chapter', 'act', 'vol', 'volume', 'book', 'episode', 'series', 'season', 'pt']);
function orderedTitleWords(t) {
  return foldDiacritics(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean);
}
// BRO-8454: one feed lists the run from its first preview, another only from opening
// night ("Iceboy!" 06-20 previews / 06-29 opening vs the long-subtitle listing opening
// 06-30). Same closing date and opening nights at most OPENING_DRIFT_DAYS apart is the
// same run. A 2026-11-28 dry run over shows.json: 8 same-house same-close pairs with a
// different start and openings within 3 days, 1 new hit, a real duplicate.
const OPENING_DRIFT_DAYS = 3;
// The drift match needs the exact same house: two rooms of one venue ("Steppenwolf Theatre" /
// "... Upstairs") can run related titles on the same dates, so a room match is not enough there.
function sameRunAnchor(a, b) {
  const start = runStart(a);
  if (start && start === runStart(b)) return true;
  if (!a.closingDate || a.closingDate !== b.closingDate || !a.openingDate || !b.openingDate) return false;
  if (canonicalVenue(a) !== canonicalVenue(b)) return false;
  const gapDays = Math.abs(Date.parse(a.openingDate) - Date.parse(b.openingDate)) / 86400000;
  return Number.isFinite(gapDays) && gapDays <= OPENING_DRIFT_DAYS;
}
function isSameRunLeadingTitle(a, b) {
  if (!a || !b) return false;
  if (!sameRunAnchor(a, b)) return false;
  if (a.closingDate && b.closingDate && a.closingDate !== b.closingDate) return false;
  if (!sameVenueOrRoom(canonicalVenue(a), canonicalVenue(b))) return false;
  const wa = orderedTitleWords(a.title);
  const wb = orderedTitleWords(b.title);
  const [shorter, longer] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (shorter.length === 0 || shorter.length === longer.length) return false;
  // "The" / "A" alone is not a title.
  if (shorter.join(' ').length < 4) return false;
  if (!shorter.every((w, i) => longer[i] === w)) return false;
  // Parts of a cycle share a house and dates in repertory: "Henry VI" /
  // "Henry VI, Part 2", "Angels in America" / "Angels in America: Perestroika".
  const tail = longer.slice(shorter.length);
  const longTitle = wa.length > wb.length ? a.title : b.title;
  // ...except a feed's "_<year>" listing tail ("Berlin_2027"), which is not a part number.
  const yearListing = tail.length === 1 && /_(?:19|20)\d{2}$/.test(longTitle);
  if (!yearListing && (PART_WORDS.has(tail[0]) || /^(\d+|[ivx]+)$/.test(tail[0]))) return false;
  if (/^[^:]*:/.test(longTitle) && longTitle.slice(0, longTitle.indexOf(':')).trim().split(/[^A-Za-z0-9]+/).filter(Boolean).length <= shorter.length) return false;
  return true;
}

// BRO-9524: a company or presenter prefix on one listing of the same run
// ("Ballet de Santiago Swan Lake" from TodayTix vs "Swan Lake" from Official
// London Theatre, both London Coliseum, both closing 2027-09-25). The short
// title is the long one's trailing words. Both rows must close on the same
// date at the same house, and start on the same day (a row whose start was
// held back as unconfirmedStartDate uses that date).
function isSameRunTrailingTitle(a, b) {
  const day = (v) => (v ? String(v).slice(0, 10) : null);
  if (!a || !b || !day(a.closingDate) || day(a.closingDate) !== day(b.closingDate)) return false;
  const startDay = (s) => day(runStart(s) || s.unconfirmedStartDate);
  const as = startDay(a);
  if (!as || as !== startDay(b)) return false;
  if (!sameVenueOrRoom(canonicalVenue(a), canonicalVenue(b))) return false;
  const wa = orderedTitleWords(a.title);
  const wb = orderedTitleWords(b.title);
  const [shorter, longer] = wa.length <= wb.length ? [wa, wb] : [wb, wa];
  if (shorter.length === 0 || shorter.length === longer.length) return false;
  // One short word ("Hamlet" / "Young Hamlet") is too little to go on.
  if (shorter.length < 2 && shorter.join(' ').length < 8) return false;
  const off = longer.length - shorter.length;
  return shorter.every((w, i) => longer[off + i] === w);
}

// BRO-8454: the duplicate audit groups rows by normalized title, so a run listed as
// "Iceboy!" and as "Iceboy! or, The Completely Untrue Story of..." never lands in one
// group. Leading-title variants share their first word, so bucket on it and pair with
// isSameRunLeadingTitle (same house, same run, no cycle parts).
function findSameRunLeadingTitleDupes(shows) {
  const buckets = new Map();
  for (const s of shows || []) {
    if (!s || !s.id || !s.title) continue;
    const first = orderedTitleWords(s.title)[0];
    if (!first) continue;
    if (!buckets.has(first)) buckets.set(first, []);
    buckets.get(first).push(s);
  }
  const out = [];
  for (const group of buckets.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i];
        const b = group[j];
        if (orderedTitleWords(a.title).join(' ') === orderedTitleWords(b.title).join(' ')) continue;
        if (isDeclaredTransferPair(a, b)) continue;
        if (isSameRunLeadingTitle(a, b)) out.push({ a: a.id, b: b.id, house: canonicalVenue(a) });
      }
    }
  }
  return out;
}

function titleKey(t) {
  return foldDiacritics(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

// True when the shorter title is EXACTLY one side of the longer title's colon:
// "Louis Katz: Conflicted" vs "Conflicted" (performer prefix, a TodayTix
// listing habit) or "Crazy Mama: A True Story..." vs "Crazy Mama" (subtitle).
// This is the one-word-title case the >=2-token subset rule below excludes;
// the exact-segment requirement keeps it from matching "Hamlet" to any
// "Hamlet"-containing title. Caller still requires same venue + overlapping dates.
function isColonSegmentTitle(a, b) {
  const [short, long] = (a.title || '').length <= (b.title || '').length ? [a, b] : [b, a];
  const longTitle = long.title || '';
  const idx = longTitle.indexOf(':');
  const shortKey = titleKey(short.title);
  if (idx < 0) return isPerformerPrefixTitle(short.title || '', longTitle);
  if (shortKey.length < 4 || shortKey === titleKey(longTitle)) return false;
  return shortKey === titleKey(longTitle.slice(0, idx)) || shortKey === titleKey(longTitle.slice(idx + 1));
}

// "Billy Crystal 860" vs "860" (BRO-5014): a performer's name put in front of
// the title with no colon. The prefix must look like a person's name: exactly
// two capitalized words and no joining words, so "Find Your Way Home", "Romeo
// and Juliet", "Prince of Broadway" and "Sid Caesar & Company" do not match
// "Home", "& Juliet", "Broadway" and "Company". The short title must be a real
// title, not a common word: four or more characters, or a number-bearing title
// like "860".
const NAME_WORD_RE = /^\p{Lu}[\p{L}.'’-]*$/u;
const NOT_NAME_WORDS = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'on', 'at', 'to', 'for', 'with', 'my', 'your', 'our', 'his', 'her', 'their', 'new', 'all', 'one', 'two']);
function isPerformerPrefixTitle(shortTitle, longTitle) {
  const shortKey = titleKey(shortTitle);
  const longWords = String(longTitle || '').trim().split(/\s+/);
  // A short title that opens on a symbol ("& Juliet") is itself a fragment.
  const opensOnWord = (s) => /^[\p{L}\p{N}]/u.test(String(s || '').trim());
  if (!shortKey || longWords.length < 3 || !opensOnWord(shortTitle) || !opensOnWord(longWords[2])) return false;
  if (shortKey.length < 4 && !(shortKey.length >= 3 && /\d/.test(shortKey))) return false;
  if (titleKey(longWords.slice(2).join(' ')) !== shortKey) return false;
  return longWords.slice(0, 2).every((w) => NAME_WORD_RE.test(w) && !NOT_NAME_WORDS.has(w.toLowerCase()));
}

// BRO-9529: "Monument Upstairs" minted from a LBO roundup beside "Monument" (both
// Royal Court, the reviews all say "Royal Court Upstairs"). The room name was
// read as part of the title, and a one-word title is under the >=2-token subset
// rule below. The short title must be the long one minus a trailing "Upstairs" /
// "Downstairs" and at least 4 characters; the caller still requires the same
// venue and overlapping dates.
function isRoomQualifierTitle(a, b) {
  const [short, long] = titleKey(a.title).length <= titleKey(b.title).length ? [a, b] : [b, a];
  const shortKey = titleKey(short.title);
  const m = titleKey(long.title).match(/^(.+) (?:upstairs|downstairs)$/);
  return shortKey.length >= 4 && !!m && m[1] === shortKey;
}

// True when one show's significant raw-title tokens are a STRICT subset of the
// other's (fragment relationship), not merely overlapping (siblings).
function isStrictTitleSubset(a, b) {
  const ta = rawTitleTokens(a);
  const tb = rawTitleTokens(b);
  if (isColonSegmentTitle(a, b)) return true;
  if (ta.size < 2 || tb.size < 2 || ta.size === tb.size) return false;
  const [smaller, larger] = ta.size < tb.size ? [ta, tb] : [tb, ta];
  for (const t of smaller) if (!larger.has(t)) return false;
  return true;
}

/**
 * @param {Array<object>} shows - shows.json entries.
 * @returns {Array<{a:string, b:string, venue:string, reason:string}>}
 */
function findTitleFragmentDupes(shows) {
  const dupes = [];
  if (!Array.isArray(shows)) return dupes;
  // BRO-10049: the full audit compares every pair in a snapshot of plain records.
  // Format each row once per scan. A single pair has no repeated work to save.
  const venues = shows.length > 2 ? Array.from(shows, canonicalVenue) : null;
  const keys = venues?.map(houseWordKey);
  for (let i = 0; i < shows.length; i++) {
    for (let j = i + 1; j < shows.length; j++) {
      const a = shows[i];
      const b = shows[j];
      const v = venues ? venues[i] : canonicalVenue(a);
      const other = venues ? venues[j] : canonicalVenue(b);
      if (!compareVenues(v, other, keys?.[i], keys?.[j])) continue;
      if (!datesOverlap(a, b) && !undatedStray(a, b)) continue;
      // Detector only: retire-show-action also uses isStrictTitleSubset and must not widen (BRO-9529 review).
      if (isStrictTitleSubset(a, b) || isRoomQualifierTitle(a, b)) {
        dupes.push({
          a: a.id,
          b: b.id,
          venue: v,
          reason: `"${a.id}" and "${b.id}" share a venue + overlapping dates and one title is a fragment of the other`,
        });
      }
    }
  }
  return dupes;
}

/**
 * TICKETING-IDENTITY duplicate detection — the gap left by BOTH passes above.
 *
 * WHY THIS EXISTS. `amaze-off-broadway-2026` ("AMAZE") and
 * `amaze-magic-off-broadway-2025` ("AMAZE Magic") are the same Jamie Allan
 * production: same New World Stages venue, same closingDate 2027-01-31, same
 * 2h runtime, and the SAME TodayTix listing
 * (https://www.todaytix.com/nyc/shows/44453-amaze-magic). The duplicate split
 * the production's reviews across two pages — 7 of the 8 review-text files the
 * wrongProduction guard flagged under the 2026 entry are the same
 * critic+outlet pairs already sitting correctly under the 2025 entry.
 *
 * Every existing guard missed it, each for its own reason:
 *   - audit-duplicate-shows.js groups by `normalizeTitle|year`, and the 2026
 *     entry has NEITHER openingDate NOR previewsStartDate, so showYear() is
 *     null and the show is skipped before grouping. 191 of 528 non-closed
 *     shows (36%) are invisible to that audit for the same reason, and a
 *     dateless stub is precisely the shape most likely to BE a duplicate.
 *   - Even had it been grouped, normalizeTitle("AMAZE") is "amaze" and
 *     normalizeTitle("AMAZE Magic") is "amaze magic" — different keys.
 *   - findTitleFragmentDupes needs identical canonical venues ("new world
 *     stages" vs "new world stages – stage 5"), overlapping run dates (the
 *     2026 entry has no runStart at all) and >=2 raw title tokens on both
 *     sides ("AMAZE" has one). All three independently reject the pair.
 *
 * So this pass keys on something none of them use: the TICKETING PROVIDER'S
 * OWN SHOW ID. Two catalog entries pointing at one TodayTix listing are one
 * production — that identity comes from the ticket seller, not from our
 * inference over titles, venues and dates, which is exactly why it survives
 * where title/venue/date heuristics fail.
 *
 * PRECISION, measured on the live catalog 2026-09-05: 633 shows across the WHOLE
 * catalog carry a TodayTix identity and exactly ONE key is shared by two entries
 * — the AMAZE pair. Note the cohort gap: audit-duplicate-shows.js filters to
 * status !== 'closed' before calling any pass, so this only ever SEES the 316
 * non-closed shows carrying an identity, not all 633. A duplicate whose older
 * half is already marked closed is therefore invisible to it, the same blind
 * spot the two older passes have and not one this pass introduces.
 *
 * FALSE-POSITIVE GUARDS, both required:
 *   1. Declared transfers. A tryout -> commercial run pair cross-linked with
 *      transferOf/transferredTo is a deliberate TWO-entry relationship that
 *      could legitimately reuse one listing. No live pair needs this today —
 *      all 7 transferOf counterparts are status 'closed', so the guard is not
 *      exercised on current data — but it has to exist before one is, because
 *      the alternative is an audit that fails on correct data.
 *   2. Title agreement. TodayTix RECYCLES numeric ids; see titlesAgree below.
 *      This one is not theoretical — two other consumers already guard it.
 */

// Accepts both the numeric `todaytixId` field and an id embedded in any
// ticketLinks[].url / todaytixUrl, because the two are populated by different
// enrichment paths and a duplicate stub often carries only the URL: the AMAZE
// 2026 entry has NO todaytixId at all, only the ticketLinks URL. Reading one
// field alone would have missed the very pair this exists to catch.
const TODAYTIX_URL_ID = /todaytix\.com\/[^/]+\/shows\/(\d+)/i;

function ticketIdentityKeys(show) {
  const keys = new Set();
  if (!show || typeof show !== 'object') return keys;
  const id = show.todaytixId;
  if (id !== undefined && id !== null && String(id).trim() !== '') {
    keys.add(`todaytix:${String(id).trim()}`);
  }
  const urls = [show.todaytixUrl, ...(Array.isArray(show.ticketLinks) ? show.ticketLinks.map((t) => t && t.url) : [])];
  for (const u of urls) {
    if (!u) continue;
    const m = String(u).match(TODAYTIX_URL_ID);
    if (m) keys.add(`todaytix:${m[1]}`);
  }
  return keys;
}

// A declared transfer is a deliberate two-entry relationship, in either
// direction and from either side. Ids are compared as non-empty (trimmed)
// strings only, so two rows without ids never read as a pair
// (undefined === undefined). Shared with deduplication.js isCrossLinked(),
// which adds the priorRuns-id direction on top of it (S0-T2b) — one rule
// for the dedup check and for this ticket-identity audit.
function declaredId(show) {
  return show && typeof show.id === 'string' && show.id.trim() ? show.id.trim() : null;
}

function isDeclaredTransferPair(a, b) {
  if (!a || !b) return false;
  const idA = declaredId(a);
  const idB = declaredId(b);
  return (idB !== null && (a.transferOf === idB || a.transferredTo === idB))
    || (idA !== null && (b.transferOf === idA || b.transferredTo === idA));
}

// TODAYTIX RECYCLES NUMERIC IDS. A shared listing id is therefore NOT proof of
// one production on its own, and this codebase already knows it in two places:
// update-show-status.js:241 refuses to reopen a closed row on a recycled id
// ("MEMORY.md: TodayTix recycles numeric IDs"), and enrich-todaytix-data.js:226
// refuses to write a start date without the same check, added by an adversarial
// review on 2026-08-12 precisely because a recycled id would hand the status
// pipeline another show's date. A detector that trusted the id alone would turn
// main RED with no code change the first time TodayTix hands a retired id to an
// unrelated show — and the catalog already holds abandoned ids ready to be
// recycled (slam-frank-off-broadway-2026 and the-holes-off-broadway-2026 each
// carry two different TodayTix keys, so one of each pair is already free).
//
// Same prefix-containment test as enrich-todaytix-data.js:226-227, not equality,
// and for the same reason: our titles carry disambiguation the seller's do not
// ("The Cherry Orchard (Park Avenue Armory)"), and a duplicate pair is often a
// short title against a longer one — "AMAZE" vs "AMAZE Magic" agrees here, while
// a genuinely recycled id gives two titles sharing no prefix at all.
function slugifyTitle(t) {
  return String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function titlesAgree(a, b) {
  const ta = slugifyTitle(a.title);
  const tb = slugifyTitle(b.title);
  if (!ta || !tb) return false; // a title-less entry cannot corroborate an id
  return ta.startsWith(tb) || tb.startsWith(ta);
}

/**
 * @param {Array<object>} shows - shows.json entries.
 * @returns {Array<{a:string, b:string, key:string, reason:string}>}
 */
function findSharedTicketIdentityDupes(shows) {
  const { isSeparateReturnRun } = require('./separate-return-run.js'); // lazy: it loads deduplication.js, which loads this file
  const dupes = [];
  if (!Array.isArray(shows)) return dupes;
  const byKey = new Map();
  for (const s of shows) {
    if (!s || !s.id) continue;
    for (const k of ticketIdentityKeys(s)) {
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(s);
    }
  }
  // One pair per (unordered show pair), even when two entries share more than
  // one key — a duplicate that carries BOTH todaytixId and the same URL would
  // otherwise be reported twice, and the audit's baseline is keyed on the
  // unordered id pair, so a double report would also double-count as "new".
  const seen = new Set();
  for (const [key, members] of byKey) {
    if (members.length < 2) continue;
    for (let i = 0; i < members.length; i++) {
      for (let j = i + 1; j < members.length; j++) {
        const a = members[i];
        const b = members[j];
        if (a.id === b.id) continue;
        if (isDeclaredTransferPair(a, b)) continue;
        if (!titlesAgree(a, b)) continue; // recycled listing id, not one production
        // One listing id reused for a return that starts well after the other row closed: two runs, not a pair.
        if (isSeparateReturnRun(a, b) || isSeparateReturnRun(b, a)) continue;
        const pairKey = [a.id, b.id].sort().join('\0');
        if (seen.has(pairKey)) continue;
        seen.add(pairKey);
        dupes.push({
          a: a.id,
          b: b.id,
          key,
          reason: `"${a.id}" and "${b.id}" resolve to the same ticketing listing (${key})`,
        });
      }
    }
  }
  return dupes;
}

// Write-time twin of findSharedTicketIdentityDupes (BRO-5796): the row that
// already holds TodayTix listing `ttId` such that giving it to `show` too would
// mint a pair that audit flags. enrich-todaytix-data and update-show-status
// assigned ids with no check, which is how the AMAZE pair was made. Null when
// `show` already holds the listing itself (an existing pair is the audit's).
// A closed holder never counts: a live listing on a closed row's id means the
// id moved on (the same rule as enrich-todaytix-data directIdMatch).
function findTicketIdentityHolder(shows, show, ttId) {
  if (!Array.isArray(shows) || !show || ttId == null || String(ttId).trim() === '') return null;
  const key = `todaytix:${String(ttId).trim()}`;
  // BRO-8666: a listing a fix plan recorded as another production's. Answering "held" makes both writers
  // (enrich-todaytix-data, update-show-status) leave the row alone instead of re-pinning it by title match.
  if (isRejectedTodayTixId(show, String(ttId).trim())) {
    return { id: `${show.id} (TodayTix ${String(ttId).trim()} rejected for this row)` };
  }
  // BRO-9540: the reject check runs BEFORE the already-holds early return, or a row that still holds a rejected id keeps it.
  if (ticketIdentityKeys(show).has(key)) return null;
  const probe = { ...show, todaytixId: String(ttId).trim() };
  return shows.find((s) => s && s.id && s.id !== show.id && s.status !== 'closed'
    && ticketIdentityKeys(s).has(key)
    && !isDeclaredTransferPair(probe, s)
    && titlesAgree(probe, s)) || null;
}

// A title-only match that would hand `show` a TodayTix listing another row already
// holds. update-show-status matched TodayTix titles to active rows only, so the
// Broadway transfer of The Heart (upcoming, listing 48774) fell through to the
// Off-Broadway row of the same title (listing 46809), which took the Broadway
// run's end date and stayed "open" after its real Dec 13 closing. A row that
// already has its own, different listing is never the same production as a
// listing some other row holds (any status, transfer pairs included). Returns
// that other row, or null.
function titleMatchBelongsToOtherRow(shows, show, ttId) {
  if (!Array.isArray(shows) || !show || ttId == null || String(ttId).trim() === '') return null;
  const key = `todaytix:${String(ttId).trim()}`;
  const own = ticketIdentityKeys(show);
  if (own.size === 0 || own.has(key)) return null;
  return shows.find((s) => s && s.id && s.id !== show.id && ticketIdentityKeys(s).has(key)) || null;
}

// The reopen path's twin: TodayTix reuses one listing for a return engagement
// (Death Note at the Barbican, 2026 run and 2027 return), so a live listing on
// a closed row's id is the newer row's when a row that is not closed holds it
// too. Reopening the old row would hand it the new run's dates. Returns that
// live row, or null.
function liveRowHoldingListing(shows, closedRow, ttId) {
  if (!Array.isArray(shows) || !closedRow || ttId == null || String(ttId).trim() === '') return null;
  const key = `todaytix:${String(ttId).trim()}`;
  // Same title only (the reopen path's normalization): a different-title row on the id is
  // TodayTix recycling a number, which the caller already handles; it must not block a reopen.
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const title = norm(closedRow.title);
  const sameTitle = (t) => !!title && !!t && (t === title || t.includes(title) || title.includes(t));
  return shows.find((s) => s && s.id && s.id !== closedRow.id && s.status !== 'closed' && sameTitle(norm(s.title)) && ticketIdentityKeys(s).has(key)) || null;
}

// Audit for the damage titleMatchBelongsToOtherRow prevents: two same-title rows
// in one market, each on its own TodayTix listing, with the same closing date,
// where at least one date came from TodayTix. Returns "rowA <- rowB (date)" lines.
function findTodayTixDateBleed(shows) {
  const norm = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  const byTitle = new Map();
  for (const s of shows || []) {
    if (!s || !s.id || !s.closingDate || !norm(s.title)) continue;
    const k = `${s.market || ''}|${norm(s.title)}`;
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(s);
  }
  const out = [];
  for (const rows of byTitle.values()) {
    for (const a of rows) {
      if (!/todaytix/i.test(String(a.closingDateSource || ''))) continue;
      const aKeys = ticketIdentityKeys(a);
      if (aKeys.size === 0) continue;
      for (const b of rows) {
        if (b === a || b.closingDate !== a.closingDate) continue;
        const bKeys = ticketIdentityKeys(b);
        if (bKeys.size === 0 || [...aKeys].some((k) => bKeys.has(k))) continue;
        out.push(`${a.id} <- ${b.id} (${a.closingDate})`);
      }
    }
  }
  return out;
}

// URL-shaped twin of findTicketIdentityHolder for writers that discover a ticket
// URL rather than an id (enrich-fallback-ticket-links.js, BRO-6280): the row that
// already holds the TodayTix listing the URL points at, or null (non-TodayTix URL,
// no holder). A tour row given its Broadway parent's listing, or an undated stub
// given the real row's, is the pair findSharedTicketIdentityDupes flags.
function findTicketUrlHolder(shows, show, url) {
  const m = String(url || '').match(TODAYTIX_URL_ID);
  return m ? findTicketIdentityHolder(shows, show, m[1]) : null;
}

function sameMarketPair(a, b) {
  if (a.market && b.market && a.market !== b.market) return false;
  // Two regional records in different cities are different productions however
  // alike the titles and venue words (Hamlet at the RSC in Stratford vs at Chicago
  // Shakespeare, which shared only the token "shakespeare"; BRO-6280).
  if (a.city && b.city && a.city !== b.city) return false;
  return true;
}

// A stub only reads as a duplicate of the other record when it has not been
// placed at a venue of its own: empty/TBA venue, or a venue sharing a token
// with the other record's. A stub with its own distinct real venue (e.g. Jane
// Eyre at Rose Kingston vs Southwark Playhouse Elephant) is an announced,
// separate production that simply has no opening date or reviews yet.
function stubIsUnplacedDupe(isStubRecord, stubTokens, otherTokens) {
  if (!isStubRecord) return false;
  if (stubTokens.size === 0) return true;
  return [...stubTokens].some((t) => otherTokens.has(t));
}

// Generic venue words that don't distinguish a physical venue.
const VENUE_GENERIC = new Set([
  'the', 'theatre', 'theater', 'playhouse', 'royal', 'new', 'old', 'studio',
  'stage', 'hall', 'house', 'arts', 'centre', 'center', 'london', 'west', 'end',
  'off', 'company', 'at', 'and', 'on', 'formerly', 'open', 'air', 'tba',
]);

// Moved here from scripts/audit-duplicate-shows.js (BRO-8454) so its test can require() it.
function auditVenueTokens(venue) {
  return new Set(
    String(venue || '')
      // A US regional venue ends ", Chicago, IL": the city names the metro, not the house,
      // so two different Chicago venues never share a token through it (BRO-8454:
      // The Winter's Tale at Chicago Shakespeare vs a pub staging).
      .replace(/,\s*[^,]+,\s*[A-Z]{2}\s*$/, '')
      .toLowerCase()
      .replace(/\(.*?\)/g, ' ') // drop parentheticals like "(formerly ...)"
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !VENUE_GENERIC.has(w)),
  );
}

module.exports = {
  sameMarketPair,
  stubIsUnplacedDupe,
  findTitleFragmentDupes,
  findSharedTicketIdentityDupes,
  findTicketIdentityHolder,
  findTicketUrlHolder,
  titleMatchBelongsToOtherRow,
  liveRowHoldingListing,
  findTodayTixDateBleed,
  ticketIdentityKeys,
  isDeclaredTransferPair,
  canonicalVenue,
  sameVenueOrRoom,
  isColonSegmentTitle,
  isStrictTitleSubset,
  isSameRunLeadingTitle,
  isSameRunTrailingTitle,
  findSameRunLeadingTitleDupes,
  auditVenueTokens,
  datesOverlap,
};
