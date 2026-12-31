/**
 * Generic-title corroboration (BRO-2764).
 *
 * Shows whose title is only common words ("The Story", "Love", "King") substring-
 * match large volumes of unrelated coverage (Toy Story 5, "A Ghost Story", book
 * reviews) during discovery. For those shows a candidate URL must carry a second
 * signal, venue OR a cast name OR a creative-team name (director/playwright),
 * before it becomes a candidate.
 *
 * "Generic" is computed, not listed: a token is common when it appears in the
 * titles of >= COMMON_TOKEN_MIN_TITLES distinct shows in shows.json; a title is
 * generic when every non-structural token is common. Pure functions; the shows
 * corpus is passed in (or lazily loaded once by getTokenDocFreq()).
 */
const fs = require('fs');
const path = require('path');

const COMMON_TOKEN_MIN_TITLES = 10;
// Structural words carry no identity, so they never make a title specific.
const STRUCTURAL = new Set(['the', 'a', 'an', 'of', 'and', 'in', 'on', 'at', 'to', 'for', 'is', 'my', 'your']);
const VENUE_GENERIC = new Set(['theatre', 'theater', 'stage', 'house', 'hall', 'center', 'centre', 'company', 'broadway', 'london', 'new york', 'west end']);

const VENUE_WORDS = new Set(['theatre', 'theater', 'theatres', 'the', 'company', 'house', 'hall', 'centre', 'center']);

const _DISABLED = String(process.env.GENERIC_TITLE_CORROBORATION || '').toLowerCase() === 'off';

function norm(s) {
  return String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[’']s\b/g, '') // possessive: "Wilson’s" must still match "Wilson"
    .replace(/[’']/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function titleTokens(title) {
  return norm(title).split(' ').filter(Boolean);
}

/** Map token -> number of distinct normalized show titles containing it. */
function buildTokenDocFreq(shows) {
  const seenTitles = new Set();
  const df = new Map();
  for (const s of shows || []) {
    const key = norm(s && s.title);
    if (!key || seenTitles.has(key)) continue;
    seenTitles.add(key);
    for (const tok of new Set(key.split(' '))) df.set(tok, (df.get(tok) || 0) + 1);
  }
  return df;
}

let _dfCache = null;
function getTokenDocFreq() {
  if (!_dfCache) {
    try {
      const raw = JSON.parse(fs.readFileSync(require('./shows-json-path').showsJsonPath(), 'utf8'));
      _dfCache = buildTokenDocFreq(Array.isArray(raw) ? raw : raw.shows);
    } catch (e) {
      console.warn(`[generic-title-matching] shows.json unreadable (${e.message}); gate inactive`);
      _dfCache = new Map();
    }
  }
  return _dfCache;
}

/** True when every non-structural token of the title is common across show titles. */
function isGenericTitle(title, df = getTokenDocFreq(), minTitles = COMMON_TOKEN_MIN_TITLES) {
  const content = titleTokens(title).filter(t => !STRUCTURAL.has(t));
  if (content.length === 0) return false;
  return content.every(t => (df.get(t) || 0) >= minTitles);
}

function hasPhrase(haystack, phrase) {
  return phrase.length > 0 && (` ${haystack} `).includes(` ${phrase} `);
}

function venueTerms(venue) {
  const out = new Set();
  for (const seg of String(venue || '').split(/[(),\-–/]/)) {
    const n = norm(seg).replace(/^the /, '').trim();
    if (n.length >= 5 && !VENUE_GENERIC.has(n)) out.add(n);
    // "Garrick Theatre" is reviewed as "at the Garrick": also accept the name sans generic words.
    const core = n.split(' ').filter(w => !VENUE_WORDS.has(w)).join(' ');
    if (core.length >= 5 && !VENUE_GENERIC.has(core)) out.add(core);
  }
  return [...out];
}

function personTerms(name) {
  const full = norm(name);
  if (!full) return [];
  const out = [full];
  const parts = full.split(' ');
  // Surname alone only when long enough to be distinctive.
  if (parts.length > 1 && parts[parts.length - 1].length >= 5) out.push(parts[parts.length - 1]);
  return out;
}

/**
 * @param {Object} show - {title, venue, cast:[{name}], creativeNames:[str] | creativeTeam:[{name}]}
 * @param {string} text - candidate title + snippet + url
 * @returns {{signal: 'venue'|'cast'|'creative'|null, term?: string}}
 */
function findCorroboration(show, text) {
  const hay = norm(text);
  for (const t of venueTerms(show.venue || show.theater)) if (hasPhrase(hay, t)) return { signal: 'venue', term: t };
  for (const c of show.cast || []) {
    for (const t of personTerms(c && (c.name || c))) if (hasPhrase(hay, t)) return { signal: 'cast', term: t };
  }
  const creative = show.creativeNames || (show.creativeTeam || []).map(c => c && (c.name || c));
  for (const c of creative || []) {
    for (const t of personTerms(c)) if (hasPhrase(hay, t)) return { signal: 'creative', term: t };
  }
  return { signal: null };
}

/** True for a title with exactly one non-structural token ("Gloria", "Paddington"). */
function isOneWordTitle(title) {
  return titleTokens(title).filter(t => !STRUCTURAL.has(t)).length === 1;
}

/**
 * BRO-4891: a one-word title fuzzy-matches any work containing that word
 * (gloria-2026 collected 11 "On Your Feet!" reviews because they name Gloria
 * Estefan). Such a candidate must carry the production's year or venue.
 * Cast/creative names do not count here: they are exactly what over-matches.
 * @returns {{signal: 'year'|'venue'|null, term?: string}}
 */
function findYearOrVenue(show, text) {
  const hay = norm(text);
  for (const t of venueTerms(show.venue || show.theater)) if (hasPhrase(hay, t)) return { signal: 'venue', term: t };
  for (const d of [show.openingDate, show.previewsStartDate]) {
    const y = String(d || '').slice(0, 4);
    if (/^\d{4}$/.test(y) && hasPhrase(hay, y)) return { signal: 'year', term: y };
  }
  return { signal: null };
}

// City names that are everyday words in a review.
const WORD_CITIES = new Set(['reading', 'mobile', 'orange', 'independence', 'normal', 'enterprise']);
const STAGE_WORD = /\b(?:musicals?|broadway|theat(?:er|re)|stage|national tour|touring)\b/i;
function quotesTitle(headline, titleWords) {
  return [...String(headline).matchAll(/['"\u2018\u201c]([^'"\u2018\u2019\u201c\u201d]+)['"\u2019\u201d]/g)]
    .some(m => titleTokens(m[1].replace(/,$/, '')).join(' ') === titleWords.join(' '));
}
/**
 * BRO-10189: a tour's own venue is "North American Tour" and its opening year is its first city's, so a local
 * review never names either. The stop being searched ({ city, venue }) is what it names. The headline must
 * carry the show's title too, or an "On Your Feet!" review that mentions Gloria would pass on the city alone.
 * Many local headlines name no place ("'Anastasia' is musically inviting"), so a quoted title or a stage word
 * beside it also counts: the search and the ingest both hold the page to the stop's dates.
 */
function namesTourStop(show, candidate) {
  const stop = show.tourStop;
  if (!stop || !candidate.title) return null;
  const headline = norm(candidate.title);
  const own = titleTokens(show.title);
  if (!own.filter(t => !STRUCTURAL.has(t)).every(t => hasPhrase(headline, t))) return null;
  if (STAGE_WORD.test(candidate.title) || quotesTitle(candidate.title, own)) return 'stage headline';
  const hay = norm(`${candidate.title || ''} ${candidate.snippet || ''}`); // never the URL (CLAUDE.md rule 3)
  const city = norm(String(stop.city || '').split(',')[0]);
  const terms = venueTerms(stop.venue).concat(WORD_CITIES.has(city) ? [] : [city]);
  return terms.find(t => t && !t.split(' ').some(w => own.includes(w)) && hasPhrase(hay, t)) || null;
}

/**
 * Candidate-generation gate. ok:true for non-generic titles (no behavior change).
 * @returns {{ok: boolean, reason?: string, detail?: string, signal?: string}}
 */
function checkGenericTitleCandidate({ show, candidate, df }) {
  if (_DISABLED || !show || !candidate || !show.title) return { ok: true };
  const freq = df || getTokenDocFreq();
  // Only a word that also sits in another show's title is ambiguous ("Gloria"
  // vs "A Night with Gloria Steinem"); a unique one like "Hamilton" is not.
  if (isOneWordTitle(show.title) && !isGenericTitle(show.title, freq)
      && titleTokens(show.title).some(t => !STRUCTURAL.has(t) && (freq.get(t) || 0) >= 2)) {
    const text1 = `${candidate.title || ''} ${candidate.snippet || ''} ${candidate.url || ''}`;
    const yv = findYearOrVenue(show, text1);
    if (yv.signal) return { ok: true, signal: yv.signal };
    if (namesTourStop(show, candidate)) return { ok: true, signal: 'tour-stop' };
    if (!show.openingDate && !show.venue && !show.theater) return { ok: true, signal: 'unverifiable' };
    return {
      ok: false,
      reason: 'one-word-title-needs-year-or-venue',
      detail: `"${show.title}" is a one-word title; candidate names neither its year nor its venue`,
    };
  }
  if (!isGenericTitle(show.title, df || getTokenDocFreq())) return { ok: true };
  // Nothing to corroborate with (new/slug-only shows): accept the small
  // contamination risk rather than silently under-collect (cf. url-discovery's
  // canDisambiguateGenericTitle).
  const hasPeople = (show.cast || []).length > 0 || (show.creativeNames || show.creativeTeam || []).length > 0;
  if (!hasPeople) return { ok: true, signal: 'unverifiable' };
  const text = `${candidate.title || ''} ${candidate.snippet || ''} ${candidate.url || ''}`;
  const c = findCorroboration(show, text);
  if (c.signal) return { ok: true, signal: c.signal };
  return {
    ok: false,
    reason: 'generic-title-uncorroborated',
    detail: `"${show.title}" is a generic title; no venue/cast/creative corroboration in candidate`,
  };
}

const BODY_VENUE_DAYS_BEFORE = 7;
const BODY_VENUE_DAYS_AFTER = 60;
/**
 * BRO-8491: The Times prints a generic title only in its headline ("A Christmas Carol review: joyous ...") and the
 * house in the body ("the Old Vic stalls"), so the headline alone never corroborated. The article's own body naming
 * THIS production's venue, published around THIS opening, does. Venue only: cast and creative names recur across
 * productions of the same work. Undated reviews and shows never pass. Pure.
 */
function bodyNamesVenueNearOpening({ show, body, publishDate }) {
  const pub = Date.parse(String(publishDate || '').slice(0, 10));
  const open = Date.parse(String((show && show.openingDate) || '').slice(0, 10));
  if (!Number.isFinite(pub) || !Number.isFinite(open)) return false;
  const days = (pub - open) / 86400000;
  if (days < -BODY_VENUE_DAYS_BEFORE || days > BODY_VENUE_DAYS_AFTER) return false;
  const hay = norm(body);
  return venueTerms(show.venue || show.theater).some((t) => hasPhrase(hay, t));
}

function _resetCachesForTest(df = null) { _dfCache = df; }

module.exports = {
  bodyNamesVenueNearOpening,
  COMMON_TOKEN_MIN_TITLES, buildTokenDocFreq, isGenericTitle, findCorroboration,
  checkGenericTitleCandidate, isOneWordTitle, findYearOrVenue, namesTourStop, _resetCachesForTest,
};
