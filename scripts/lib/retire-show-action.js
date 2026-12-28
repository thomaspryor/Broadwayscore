/**
 * retire-show — the "delete one junk shows.json entry" action for
 * execute-approved-fix.js (BRO-4398).
 *
 * Cloud sessions cannot push the private core-data repo, and until now no
 * plan action could remove a row: the 2026-09-30 Off-West End promotion
 * wrote Kiln cinema screenings and a one-off concert that only a Mac session
 * could take out. A plan may now carry
 *   { type: 'retire-show', id, expectTitle, reason, blockTitleVenue?, duplicateOf? }
 * and CI applies it. Pure apart from the injected `retire` (default:
 * lib/retired-show-ids.js retireId, which appends the registry entry and
 * archives the full row in data/deleted-shows.json, so discovery, the
 * push-core-data reconciliation and validate-data all keep it out).
 *
 * Guardrails:
 *   - `expectTitle` must equal the row's title (compare-and-set: a wrong id
 *     in a plan refuses instead of deleting another show);
 *   - only a `provisional: true` row (an automated, not-yet-corroborated
 *     add; zero reviews, BRO-5897) can be retired this way, or a duplicate named with `duplicateOf`
 *     (same title, same house as the kept row, zero reviews; id-only; a
 *     differently-titled listing of the same run also needs `evidenceUrl`
 *     and the same closing date, BRO-5706), or a
 *     non-production named with `nonProduction` (BRO-4449/BRO-4505: a film
 *     screening, one-night concert or stand-up set minted before the dated
 *     venue readers existed): still announced/upcoming (or previews with no
 *     openingDate, BRO-7080: an open-ended attraction), never dated as
 *     opened, zero reviews, and `evidenceUrl` cites the venue listing;
 *     or a regional non-production named with `regionalNonProduction`
 *     (BRO-8467: a local-only city-finder / bww-local row for a volunteer or
 *     one-night company, a wrong-year listing; `kind` non-professional |
 *     not-a-production | wrong-year, https `evidenceUrl`, zero reviews left
 *     once this plan's review-file deletes are counted, any status);
 *   - `reason` is required (the registry breadcrumb);
 *   - `blockTitleVenue: true` for junk that must never return under any id;
 *     leave it off for a duplicate (the kept row shares title+venue).
 * The registry entry is written before the row is spliced out, so a failure
 * part-way leaves the row in place (validate-data warns) rather than a
 * deleted row the next push could resurrect.
 */

const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const { normalizeVenueName } = require('./venue-classification');
const { normalizeTitle, foldDiacritics } = require('./title-match');
const { isStrictTitleSubset, isSameRunLeadingTitle, findSharedTicketIdentityDupes } = require('./show-duplicate-detection');

// Same building: normalized names equal, or one is the other plus only a
// generic building/room word ("Barbican" / "Barbican Centre"). Never a
// different house that merely starts the same ("Lyric" / "Lyric Hammersmith",
// "Park" / "Park Avenue Armory").
const HOUSE_WORDS = new Set(['centre', 'center', 'theatre', 'theater', 'main', 'house', 'studio', 'stage', 'hall']);
// "Marjorie S. Deane Little Theater @ The West Side Y" names the building the room
// sits in, and a leading "the" is formatting (BRO-6481), as in show-duplicate-detection.
function houseKey(v) {
  // A parenthesised stage name is a room of the same house
  // ("The Old Globe (Donald and Darlene Shiley Stage)"), BRO-7080.
  return normalizeVenueName(String(v || '').replace(/\s*\([^)]*\)/g, '').replace(/\s*@.*$/, '').replace(/^\s*the\s+/i, ''));
}
// A house renamed for a run that spans the change names one building (BRO-8683: the
// Shaftesbury Theatre becomes the Judi Dench Theatre in Feb 2027). Keep this list short and sourced.
const HOUSE_ALIASES = { 'judi dench': 'shaftesbury' };
// Word order is formatting: "Haymarket, Theatre Royal" is "Theatre Royal Haymarket" (BRO-8683).
function sortedWords(k) { return k.split(/[^a-z0-9]+/).filter(Boolean).sort().join(' '); }
function sameHouse(a, b) {
  const ka = HOUSE_ALIASES[houseKey(a)] || houseKey(a);
  const kb = HOUSE_ALIASES[houseKey(b)] || houseKey(b);
  if (!ka || !kb) return false;
  if (ka === kb || sortedWords(ka) === sortedWords(kb)) return true;
  const [short, long] = ka.length <= kb.length ? [ka, kb] : [kb, ka];
  if (!long.startsWith(`${short} `)) return false;
  // A single-letter room tail is a room of the same house ("59E59 Theaters Theater B").
  return long.slice(short.length).trim().split(/[\s-]+/).filter(Boolean).every(w => HOUSE_WORDS.has(w) || /^[a-z]$/.test(w));
}

const NON_PRODUCTION_STATUSES = new Set(['announced', 'upcoming']);
const UNDATED_PREVIEWS_MIN_DAYS = 180;

function isoOrNull(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}

// The duplicate's run sits inside the kept row's run: it starts no earlier
// than the kept run and the kept run has not closed before it starts. A
// later revival or return run at the same house fails this.
function sameRun(kept, row, ticketDup) {
  const keptStart = isoOrNull(kept.previewsStartDate) || isoOrNull(kept.openingDate);
  const keptEnd = isoOrNull(kept.closingDate);
  const rowStart = isoOrNull(row.previewsStartDate) || isoOrNull(row.openingDate);
  const rowEnd = isoOrNull(row.closingDate);
  // BRO-5797: an undated stub that resolves to the kept row's ticketing listing
  // (the daily shared-ticket-identity audit's pair) has no run of its own to
  // compare; it is inside the kept run when it does not outlast it.
  // Guards: both runs still live, the stub states a closing date, and it is not an announced return run.
  if (!rowStart && ticketDup && keptStart) {
    if (kept.status === 'closed' || row.status === 'closed' || row.status === 'announced' || row.status === 'upcoming') return false;
    return !!(keptEnd && rowEnd && rowEnd <= keptEnd);
  }
  if (!keptStart || !rowStart) return false;
  if (rowStart < keptStart) return false;
  if (keptEnd && rowStart > keptEnd) return false;
  if (keptEnd && rowEnd && rowEnd > keptEnd) return false;
  return true;
}

/**
 * Why `row` may NOT be retired as a duplicate of `duplicateOf`, or null when
 * it may: the kept row exists and is another row, the two share a title
 * (normalizeTitle, or one title is the other's strict subset, e.g. "860" vs
 * "Billy Crystal 860") at the same house and market, the retired row's run sits
 * inside the kept row's run, and the retired row has no reviews (scored or
 * collected review texts).
 */
// BRO-5706: a stray listing of a run under a different title ("Angel Bones - English
// National Opera" vs "Angel's Bone"). Accepted only with an https evidenceUrl (the venue
// listing) and: undated announced/upcoming stray, kept row open and dated, identical
// closing date. House, market and zero reviews are checked by the caller.
// House and company words ("English National Opera", "Theatre", "Live") say where a
// show plays, not which show it is, so they never count as a shared title word.
const GENERIC_TITLE_WORDS = new Set(['opera', 'national', 'english', 'royal', 'theatre', 'theater', 'company', 'live', 'gala', 'concert', 'special', 'musical', 'show', 'london', 'west', 'broadway', 'with', 'from', 'that', 'this', 'tour']);

function titleStems(t) {
  return new Set(normalizeTitle(t).split(/[^a-z0-9]+/).filter(w => w.length >= 4 && !GENERIC_TITLE_WORDS.has(w)).map(w => w.replace(/s$/, '')));
}

function evidenceNamesKept(kept, url) {
  const links = (Array.isArray(kept.ticketLinks) ? kept.ticketLinks : []).map(l => l && l.url).filter(Boolean);
  return !!((kept.todaytixId && String(url).includes('/' + kept.todaytixId + '-')) || links.includes(url));
}

function evidenceDuplicate(kept, row, evidenceUrl) {
  if (typeof evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(evidenceUrl)) return false;
  if (!NON_PRODUCTION_STATUSES.has(row.status) || isoOrNull(row.openingDate) || isoOrNull(row.previewsStartDate)) return false;
  if (kept.status !== 'open' || !isoOrNull(kept.openingDate)) return false;
  // BRO-8683: a stray with no dates at all and no ticket listing of its own (a bare "announced" row
  // minted from a venue page) names the kept run when the kept run is dated; it states nothing that
  // could differ. A stray that carries a closing date still has to match the kept row's.
  const bareStray = !isoOrNull(row.closingDate) && !isoOrNull(row.openingDate) && !isoOrNull(row.previewsStartDate)
    && !(Array.isArray(row.ticketLinks) && row.ticketLinks.length) && !row.todaytixId
    && !!isoOrNull(kept.closingDate) && isStrictTitleSubset(kept, row)
    // The evidence must be the kept run's own listing (its TodayTix id or a stored ticket link), and a
    // stray flagged as a revival may be a later season of the same title: refuse that (review, BRO-8683).
    && row.isRevival !== true && evidenceNamesKept(kept, evidenceUrl);
  if (!bareStray && (!isoOrNull(row.closingDate) || row.closingDate !== kept.closingDate)) return false;
  // Rep houses close several productions on one date: the titles must still share a word.
  const kw = titleStems(kept.title);
  return [...titleStems(row.title)].some(w => kw.has(w));
}

// BRO-6854: a city-finder row (discoverySource "cityfinder-*") carries only a rough
// openingDate taken from a listing page, often days before the press night the kept row
// states. It still names the same run when it has no previews/closing date of its own
// beyond the kept run, and its date is at most FINDER_DRIFT_DAYS before the kept start.
const FINDER_DRIFT_DAYS = 14;
function finderDriftRun(kept, row) {
  if (typeof row.discoverySource !== 'string' || !row.discoverySource.startsWith('cityfinder-')) return false;
  if (isoOrNull(row.previewsStartDate)) return false;
  const keptStart = isoOrNull(kept.previewsStartDate) || isoOrNull(kept.openingDate);
  const rowStart = isoOrNull(row.openingDate);
  if (!keptStart || !rowStart || rowStart >= keptStart) return false;
  const gapDays = (Date.parse(keptStart) - Date.parse(rowStart)) / 86400000;
  if (gapDays > FINDER_DRIFT_DAYS) return false;
  // A finder row that states any closing date is a run of its own (it may have ended before the kept run began): refuse.
  if (row.closingDate) return false;
  return true;
}

// BRO-8475: one run minted twice with a misspelt title ("Liza Pulman And JoeStiloe" vs
// "Liza Pulman And Joe Stilgoe"). Same title once spaces and punctuation go, up to two
// letters apart, on a title long enough (20+ letters) that two letters cannot make a
// different show. House, market, run dates and zero reviews are checked by the caller.
function squash(t) { return foldDiacritics(normalizeTitle(t)).replace(/[^a-z0-9]/g, ''); }
function editDistanceAtMost(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length] <= max;
}
function misspeltTitle(kept, row) {
  const a = squash(kept.title);
  const b = squash(row.title);
  if (a.length < 20 || b.length < 20 || a === b || !editDistanceAtMost(a, b, 2)) return false;
  // Only the words that differ may carry the typo, and they must be long plain-letter text:
  // a changed digit, year, roman numeral, part letter or short name ("Part 1"/"Part 2",
  // "Dan"/"Don") is a different show, never a misspelling.
  const left = normalizeTitle(kept.title).split(/\s+/).filter(Boolean);
  const right = normalizeTitle(row.title).split(/\s+/).filter(Boolean);
  for (const w of [...left]) {
    const i = right.indexOf(w);
    if (i >= 0) { right.splice(i, 1); left.splice(left.indexOf(w), 1); }
  }
  // The typo must be a run-together or split word ("JoeStiloe" / "Joe Stilgoe"): a swap inside one
  // word of the same word count ("Christine"/"Christina") can be a different person.
  if (left.length === right.length) return false;
  const da = left.join('');
  const db = right.join('');
  return /^[a-z]{8,}$/.test(da) && /^[a-z]{8,}$/.test(db) && editDistanceAtMost(da, db, 2);
}

// BRO-8338: "The Extraordinary Nutcracker" / "Extraordinary Nutcrackers" (city-finder wording of one
// run): equal once a leading article and a trailing plural s on the last word are dropped. Needs 3+
// words-worth of text so a short title never matches.
function articlePluralTitle(kept, row) {
  const fold = (t) => normalizeTitle(t).replace(/^(the|a|an)\s+/, '').replace(/s$/, '').replace(/[^a-z0-9]/g, '');
  const a = fold(kept.title);
  const b = fold(row.title);
  return a.length >= 16 && a === b && squash(kept.title) !== squash(row.title);
}

// BRO-8683: a "return run" row the venue's own page does not show (Sacrilegious: one Riverside run
// 5 Dec 2026 to 23 Jan 2027, plus an Apr-May 2027 row minted from one inconsistent ticket listing).
// Needs the plan to say so (`phantomReturnRun: true`) and cite the venue/season page, and the row to
// be unmistakably empty: same title and house as the kept row, never opened, no ticket listing of its
// own, starting after the kept run closed. Reviews and market are checked by the caller.
function phantomReturnRun(kept, row, evidenceUrl, flag) {
  if (flag !== true) return false;
  if (typeof evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(evidenceUrl)) return false;
  if (normalizeTitle(kept.title) !== normalizeTitle(row.title)) return false;
  if (!NON_PRODUCTION_STATUSES.has(row.status) || isoOrNull(row.openingDate)) return false;
  if (Array.isArray(row.ticketLinks) && row.ticketLinks.length) return false;
  if (row.todaytixId) return false; // isRevival is not checked: the pipeline sets it on any later run of a title, ghost rows included
  const rowStart = isoOrNull(row.previewsStartDate);
  const keptEnd = isoOrNull(kept.closingDate);
  // A return run years later is a real season, not a ghost of this one: cap the gap (180 days, so a yearly return never qualifies).
  return !!(rowStart && keptEnd && rowStart > keptEnd && (Date.parse(rowStart) - Date.parse(keptEnd)) / 86400000 <= 180);
}

// BRO-9476: one announced run listed twice, once under a wrong house (Evita 2027: Winter Garden vs Gerald
// Schoenfeld). Editing the wrong row's venue first is refused by the shows write guard (it would mint an exact
// duplicate), so the plan names the wrong house instead: `wrongHouse: true` + the https listing that places the
// run at the kept row's house. Only a never-opened row (upcoming/announced, no opening date, no ticket listing of
// its own) qualifies; title, market, run dates and zero reviews are still checked by the caller.
// The listing must name the kept row's house (every house word in the URL), and the wrong row must start within
// 45 days after the kept row's start: a later start is a different run (transfer, return, second company).
const WRONG_HOUSE_START_GAP_DAYS = 45;
function wrongHouseDuplicate(kept, row, evidenceUrl, flag, phantomFlag) {
  if (flag !== true || phantomFlag === true) return false; // a later phantom return run stays same-house only
  if (typeof evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(evidenceUrl)) return false;
  if (!NON_PRODUCTION_STATUSES.has(row.status) || isoOrNull(row.openingDate)) return false;
  if (Array.isArray(row.ticketLinks) && row.ticketLinks.length) return false;
  if (row.todaytixId) return false;
  const words = houseKey(kept.venue).split(/[^a-z0-9]+/).filter(w => w.length > 2);
  const url = evidenceUrl.toLowerCase();
  if (!words.length || !words.every(w => url.includes(w))) return false;
  const keptStart = isoOrNull(kept.previewsStartDate) || isoOrNull(kept.openingDate);
  const rowStart = isoOrNull(row.previewsStartDate);
  if (!keptStart || !rowStart) return false;
  const gap = (Date.parse(rowStart) - Date.parse(keptStart)) / 86400000;
  return gap >= 0 && gap <= WRONG_HOUSE_START_GAP_DAYS; // sameRun refuses an earlier start anyway
}

// BRO-10107: one run listed under the producing company and under the hall it played (Court Theatre vs
// Rockefeller Memorial Chapel). `offSiteRun: true` + an https url naming both, same title, city and closing date,
// openings within a week. The venue edit that would satisfy sameHouse is refused by the shows write guard.
function offSiteRun(kept, row, evidenceUrl, flag) {
  if (flag !== true || typeof evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(evidenceUrl)) return false;
  if (normalizeTitle(kept.title) !== normalizeTitle(row.title) || !row.city || kept.city !== row.city) return false;
  if (!isoOrNull(row.closingDate) || row.closingDate !== kept.closingDate) return false;
  if (!(Math.abs(Date.parse(isoOrNull(kept.openingDate)) - Date.parse(isoOrNull(row.openingDate))) <= 7 * 86400000)) return false;
  const path = evidenceUrl.toLowerCase().replace(/^https:\/\/[^/]+/, '');
  return [kept.venue, row.venue].every((v) => {
    const word = houseKey(v).split(/[^a-z0-9]+/).find((w) => w.length > 3 && !HOUSE_WORDS.has(w));
    return !!word && path.includes(word);
  });
}

function duplicateRefusal(row, duplicateOf, shows, reviewCount, evidenceUrl, phantomFlag, wrongHouseFlag, offSiteFlag) {
  if (typeof duplicateOf !== 'string' || !ID_RE.test(duplicateOf) || duplicateOf === row.id) return 'duplicateOf must name another show id';
  const kept = shows.find(s => s && s.id === duplicateOf);
  if (!kept) return `duplicateOf "${duplicateOf}" is not in shows.json`;
  // A shared ticketing listing with agreeing titles ("AMAZE" vs "AMAZE Magic") is the
  // audit's own proof of one production, so a single-word prefix title is accepted too.
  const ticketDup = findSharedTicketIdentityDupes([kept, row]).length > 0;
  const evidenceDup = evidenceDuplicate(kept, row, evidenceUrl);
  // isSameRunLeadingTitle: "Honor" / "Honor, An Artist Lecture", same house, same dates (BRO-7156).
  if (normalizeTitle(kept.title) !== normalizeTitle(row.title) && !isStrictTitleSubset(kept, row) && !isSameRunLeadingTitle(kept, row) && !misspeltTitle(kept, row) && !articlePluralTitle(kept, row) && !ticketDup && !evidenceDup) return `title "${row.title}" does not match "${kept.title}"`;
  const offSite = offSiteRun(kept, row, evidenceUrl, offSiteFlag);
  if (!offSite && !sameHouse(kept.venue, row.venue) && !(wrongHouseDuplicate(kept, row, evidenceUrl, wrongHouseFlag, phantomFlag) && normalizeTitle(kept.title) === normalizeTitle(row.title))) return `venue "${row.venue}" is not the same house as "${kept.venue}"`;
  if ((kept.market || null) !== (row.market || null)) return `market ${row.market} differs from ${kept.market}`;
  if (!offSite && !evidenceDup && !phantomReturnRun(kept, row, evidenceUrl, phantomFlag) && !sameRun(kept, row, ticketDup) && !finderDriftRun(kept, row)) return `run dates do not fall inside ${duplicateOf}'s run (a revival or return run is not a duplicate)`;
  if (typeof reviewCount !== 'function') return 'review count unavailable';
  const n = reviewCount(row.id);
  if (n !== 0) return `${row.id} has ${n} review(s): move them before retiring`;
  return null;
}

/**
 * Why `row` may NOT be retired as a non-production, or null when it may. A
 * row that has opened or carries any review is a real run; those go through
 * a human Mac session, never a plan.
 */
function nonProductionRefusal(row, action, reviewCount, now) {
  if (action.duplicateOf !== undefined) return 'nonProduction and duplicateOf are exclusive';
  if (typeof action.evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(action.evidenceUrl)) return 'nonProduction needs evidenceUrl (https link to the venue listing that shows it is not a production)';
  // A `previews` row with no openingDate (BRO-7080): TodayTix gives an open-ended
  // attraction (Shrek's Adventure, Armory Public Tours) a start date, so status
  // derivation files it as previews forever. It was never dated as opened, and
  // the zero-review and evidence checks below still apply.
  // A real show in its first weeks of previews also has no openingDate and no
  // reviews, so the start must be at least UNDATED_PREVIEWS_MIN_DAYS old: no real
  // production previews for six months without announcing an opening.
  const undatedPreviews = row.status === 'previews' && !isoOrNull(row.openingDate);
  if (undatedPreviews) {
    const start = isoOrNull(row.previewsStartDate);
    const nowMs = (now instanceof Date ? now : now ? new Date(now) : new Date()).getTime();
    if (!start) return 'previews row with no openingDate and no previewsStartDate: cannot tell an attraction from a new show';
    const days = Math.floor((nowMs - Date.parse(start)) / 86400000);
    if (days < UNDATED_PREVIEWS_MIN_DAYS) return `previews started ${start} (${days} days ago): a previews row must be ${UNDATED_PREVIEWS_MIN_DAYS}+ days old with no opening before it can be retired as a non-production`;
  }
  if (!NON_PRODUCTION_STATUSES.has(row.status) && !undatedPreviews) return `status is "${row.status}": only an announced/upcoming row (or a long-running previews row with no openingDate) can be retired as a non-production`;
  // `outOfTier: true` (BRO-6531): an out-of-tier listing (Off-Off-Broadway) carries a scheduled
  // opening date from its source. It may go while that date is still ahead; one that has
  // opened is a real run either way.
  if (action.outOfTier !== undefined && action.outOfTier !== true) return 'outOfTier must be true when present';
  const opening = isoOrNull(row.openingDate);
  if (opening) {
    const today = (now instanceof Date ? now : now ? new Date(now) : new Date()).toISOString().slice(0, 10);
    if (action.outOfTier !== true || opening <= today) return `openingDate ${row.openingDate} is set: a row dated as opened is a real run`;
    const previews = isoOrNull(row.previewsStartDate);
    if (previews && previews <= today) return `previews started ${previews}: a row in previews is a real run`;
  }
  if (typeof reviewCount !== 'function') return 'review count unavailable';
  const n = reviewCount(row.id);
  if (n !== 0) return `${row.id} has ${n} review(s): move them before retiring`;
  return null;
}

// BRO-8467: a regional hub row that should never have been added. Unlike `nonProduction` (announced/upcoming, never
// dated as opened) this may be closed and may have had reviews, but ONLY a city-finder / BroadwayWorld-local row of the
// regional hubs, and each kind is checked against something the repo can verify, not the plan author's say-so:
//   non-professional: the venue resolves to an allowlisted company whose city-finder-config flag is pro:false;
//   not-a-production: the title is a one-night event (city-finder-emit EVENT_TITLE_RE) or the run is a single day;
//   wrong-year: the row has never opened (upcoming, or an opening date still in the future) and cites evidenceUrl (the theatre's page for the real run).
// Reviews must already be gone (the plan's review-file-op deletes run first, remainingReviewCount), so a closed row
// with live reviews cannot be erased by accident.
const REGIONAL_KINDS = ['non-professional', 'not-a-production', 'wrong-year'];
function regionalNonProductionRefusal(row, action, reviewCount, now) {
  if (action.duplicateOf !== undefined || action.nonProduction !== undefined || action.reMinted !== undefined) return 'regionalNonProduction is exclusive with duplicateOf, nonProduction and reMinted';
  if (!REGIONAL_KINDS.includes(action.kind)) return `kind must be one of ${REGIONAL_KINDS.join(', ')}`;
  if (typeof action.evidenceUrl !== 'string' || !/^https:\/\/[^\s/]+\.[^\s]+$/.test(action.evidenceUrl)) return 'regionalNonProduction needs evidenceUrl (https link to the theatre\'s own page)';
  if (row.market !== 'regional' || row.localOnly !== true) return 'only a regional hub row (market regional, localOnly) can be retired this way';
  const src = String(row.discoverySource || '');
  if (!(src.startsWith('cityfinder-') || src === 'bww-local-reviews')) return `discoverySource "${src}" is not a city-finder or bww-local row`;
  if (action.kind === 'non-professional') {
    const company = require('./city-finder-config').companyForVenue(row.venue);
    if (!company) return `venue "${row.venue}" matches no allowlisted company`;
    if (company.pro !== false) return `${company.name} is pro:${company.pro} in city-finder-config: not a non-professional company`;
  } else if (action.kind === 'not-a-production') {
    const { EVENT_TITLE_RE } = require('./city-finder-emit');
    const singleDay = row.openingDate && row.openingDate === row.closingDate;
    if (!EVENT_TITLE_RE.test(row.title) && !singleDay) return `"${row.title}" is neither a one-night-event title nor a single-day run`;
  } else if (row.status !== 'upcoming' && row.status !== 'announced') {
    // A hub row can carry a stale status flag (a 2027 date flipped to closed); a future opening date still proves it never opened.
    const today = (now instanceof Date ? now : now ? new Date(now) : new Date()).toISOString().slice(0, 10);
    if (!(typeof row.openingDate === 'string' && row.openingDate > today)) return `wrong-year needs a never-opened (upcoming/announced or future-dated) row, status is "${row.status}"`;
  }
  if (typeof reviewCount !== 'function') return 'review count unavailable';
  const n = reviewCount(row.id);
  if (n !== 0) return `${row.id} has ${n} review(s): delete them in this plan (review-file-op) before retiring`;
  return null;
}

function applyRetireShow(shows, action, { retire, now, reviewCount, isRetired } = {}) {
  const a = action || {};
  if (typeof a.id !== 'string' || !ID_RE.test(a.id)) return { ok: false, reason: 'retire-show: id must be a lowercase-kebab show id' };
  if (typeof a.reason !== 'string' || !a.reason.trim()) return { ok: false, reason: `retire-show ${a.id}: a reason is required` };
  if (typeof a.expectTitle !== 'string' || !a.expectTitle) return { ok: false, reason: `retire-show ${a.id}: expectTitle is required (compare-and-set)` };
  if (a.blockTitleVenue !== undefined && typeof a.blockTitleVenue !== 'boolean') return { ok: false, reason: `retire-show ${a.id}: blockTitleVenue must be a boolean` };
  const idx = shows.findIndex(s => s && s.id === a.id);
  if (idx === -1) return { ok: false, reason: `retire-show: no show with id "${a.id}"` };
  const row = shows[idx];
  if (row.title !== a.expectTitle) return { ok: false, reason: `retire-show ${a.id}: title is "${row.title}", plan expected "${a.expectTitle}" — refused` };
  if (a.nonProduction !== undefined && a.nonProduction !== true) return { ok: false, reason: `retire-show ${a.id}: nonProduction must be true when present` };
  if (a.regionalNonProduction !== undefined && a.regionalNonProduction !== true) return { ok: false, reason: `retire-show ${a.id}: regionalNonProduction must be true when present` };
  if (a.regionalNonProduction === true) {
    const why = regionalNonProductionRefusal(row, a, reviewCount, now);
    if (why) return { ok: false, reason: `retire-show ${a.id}: ${why}` };
  } else if (a.nonProduction === true) {
    const why = nonProductionRefusal(row, a, reviewCount, now);
    if (why) return { ok: false, reason: `retire-show ${a.id}: ${why}` };
  } else if (a.duplicateOf !== undefined) {
    // A non-automated row may go when it duplicates another row (same title,
    // same house) and has no reviews; it is retired id-only, never with a
    // title+venue block, since the kept row shares both.
    if (a.blockTitleVenue === true) return { ok: false, reason: `retire-show ${a.id}: a duplicate is retired id-only (blockTitleVenue would refuse the kept show's own listing)` };
    const why = duplicateRefusal(row, a.duplicateOf, shows, reviewCount, a.evidenceUrl, a.phantomReturnRun, a.wrongHouse, a.offSiteRun);
    if (why) return { ok: false, reason: `retire-show ${a.id}: ${why}` };
  } else if (row.provisional !== true) {
    return { ok: false, reason: `retire-show ${a.id}: only provisional (automated, uncorroborated) rows can be retired by a plan, a duplicate named with duplicateOf, or a non-production named with nonProduction + evidenceUrl, or a regional non-production named with regionalNonProduction + kind + evidenceUrl` };
  } else {
    // BRO-5897: a provisional row's collected reviews were stranded in a retired folder (ANON's
    // NYT + Vulture sat 5 days off every show page), so this path counts them like the others.
    if (typeof reviewCount !== 'function') return { ok: false, reason: `retire-show ${a.id}: review count unavailable` };
    const n = reviewCount(row.id);
    if (n !== 0) return { ok: false, reason: `retire-show ${a.id}: ${row.id} has ${n} review(s): move or delete them (review-file-op, then a rebuild if they were scored) before retiring` };
  }
  // A row whose id the registry already holds was re-minted after its retirement (the
  // venue-page promoter ignored the registry until BRO-5557). `reMinted: true` removes just
  // the row; the registry entry and archive from the first retirement stay as they are.
  if (a.reMinted !== undefined && a.reMinted !== true) return { ok: false, reason: `retire-show ${a.id}: reMinted must be true when present` };
  if (a.reMinted === true) {
    if (a.blockTitleVenue === true) return { ok: false, reason: `retire-show ${a.id}: reMinted removes only the row; blockTitleVenue needs a fresh retirement` };
    const registry = require('./retired-show-ids');
    const held = typeof isRetired === 'function' ? isRetired(a.id) : registry.isRetiredId(a.id);
    if (!held) return { ok: false, reason: `retire-show ${a.id}: reMinted names an id the retired registry does not hold` };
    shows.splice(idx, 1);
    return { ok: true, msg: `removed re-minted ${a.id} ("${row.title}" @ ${row.venue}); the registry already held the id` };
  }
  const doRetire = typeof retire === 'function' ? retire : require('./retired-show-ids').retireId;
  try {
    doRetire(a.id, { reason: (a.nonProduction === true || a.regionalNonProduction === true || (a.duplicateOf !== undefined && a.evidenceUrl)) ? `${a.reason.trim()} (evidence: ${a.evidenceUrl})` : a.reason.trim(), archivedRow: row, blockTitleVenue: a.blockTitleVenue === true, ...(now ? { now } : {}) });
  } catch (e) {
    return { ok: false, reason: `retire-show ${a.id}: ${e.message}` };
  }
  shows.splice(idx, 1);
  // A merged duplicate keeps its old URLs reachable: build-slug-redirects.js turns the
  // kept row's `aliases` into permanent redirects to its slug (BRO-5797).
  if (a.duplicateOf !== undefined) {
    const kept = shows.find(s => s && s.id === a.duplicateOf);
    const add = [row.id, row.slug].filter(x => x && x !== kept.id && x !== kept.slug);
    if (add.length) kept.aliases = [...new Set([...(Array.isArray(kept.aliases) ? kept.aliases : []), ...add])];
  }
  return { ok: true, msg: `retired ${a.id} ("${row.title}" @ ${row.venue})${a.blockTitleVenue ? ' — title+venue blocked' : ''}` };
}

// Reviews a retire would orphan. A reviews.json row whose review file this same
// plan already moved or deleted is stale (the next rebuild re-attributes it), so
// a plan can move a duplicate's reviews onto the kept row and retire the
// duplicate in one run (BRO-7080). Files are named "<outletId>--<critic>.json".
function remainingReviewCount({ showId, scoredRows = [], textFiles = [], removedPaths = [] }) {
  // One stale row per file moved away, per outlet: a second row of that outlet
  // with no file (a manual entry) still counts.
  const removedByOutlet = new Map();
  for (const p of removedPaths) {
    const [dir, file] = String(p).split('/');
    if (dir !== showId || !file) continue;
    const outlet = file.split('--')[0];
    removedByOutlet.set(outlet, (removedByOutlet.get(outlet) || 0) + 1);
  }
  let scored = 0;
  for (const r of scoredRows) {
    if (!r || r.showId !== showId) continue;
    const left = removedByOutlet.get(r.outletId) || 0;
    if (left > 0) removedByOutlet.set(r.outletId, left - 1);
    else scored++;
  }
  return scored + textFiles.length;
}

module.exports = { applyRetireShow, remainingReviewCount };
