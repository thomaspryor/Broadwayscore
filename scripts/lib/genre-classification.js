/**
 * genre-classification.js — discovery-side genre inference + the non-theatrical
 * policy list. CommonJS mirror of the policy in src/lib/genre.ts (which is
 * browser-bundled and can't be require()'d from a plain-node discovery script).
 * tests/unit/genre-policy-parity.test.mjs fails if NON_THEATRICAL_GENRES drifts
 * between the two files.
 *
 * Genre is a show's PERFORMANCE TYPE beyond play/musical/special: dance, magic,
 * comedy (stand-up), cabaret, concert, circus. These keep critic scores and are
 * listed under Comedy, Dance & Events, not the West End plays/musicals listing.
 *
 * classifyGenre() is intentionally CONSERVATIVE — it only returns a genre when a
 * venue or a high-confidence title/description signal makes it unambiguous, and
 * returns null otherwise (a play titled "The Dancer" must NOT become dance). An
 * existing manual genre on the show always wins.
 */

'use strict';

const NON_THEATRICAL_GENRES = ['dance', 'magic', 'comedy', 'cabaret', 'concert', 'circus'];
const NON_THEATRICAL_SET = new Set(NON_THEATRICAL_GENRES);

function isNonTheatricalGenre(genre) {
  return !!genre && NON_THEATRICAL_SET.has(genre);
}

/** Listed under Comedy, Dance & Events: twin of isEventShow in src/lib/genre.ts. */
function isEventShow(show) {
  return !!show && show.type !== 'opera' && (isNonTheatricalGenre(show.genre) || show.type === 'special');
}

// Venues that are unambiguously dance houses — anything programmed here is dance
// unless an explicit manual genre says otherwise. (Regent's Park, the Coliseum,
// the Globe etc. are deliberately NOT here: they programme plays/musicals/opera
// too, so a venue signal alone would misclassify.)
const DANCE_VENUES = new Set([
  "sadler's wells",
  'sadlers wells',
  'peacock theatre',
  'peacock',
]);

// High-confidence title/description patterns. Deliberately NOT bare genre words:
// "Cabaret" (the Kander & Ebb musical), "Magic Mike" (a dance show), and plays
// that are "comedies" would all false-positive. Each pattern needs a specific,
// unambiguous performance signal. Order matters: first match wins.
const GENRE_PATTERNS = [
  { genre: 'dance', re: /\b(ballet|dance theater|dance theatre|tap dance|rambert|alvin ailey|matthew bourne|akram khan|english national ballet|royal ballet|tango)\b/i },
  // NOT bare "magic" (Magic Mike). Named magic acts + explicit "magic show".
  { genre: 'magic', re: /\b(illusionist|magic show|derren brown|now you see me)\b/i },
  { genre: 'circus', re: /\b(circus|cirque|acrobat)\b/i },
  // NOT bare "cabaret" (the musical). Burlesque/drag + the tribute-act phrasing.
  { genre: 'cabaret', re: /\b(burlesque|drag (?:show|brunch))\b|:\s*a tribute\b/i },
  { genre: 'concert', re: /\bin concert\b|\blive in concert\b/i },
  // Stand-up comedy is the most false-positive-prone (many plays are "comedies"),
  // so require explicit stand-up / live-comedy phrasing, NOT the bare word and
  // NOT "an evening with" (matches talks/Q&As/literary events).
  { genre: 'comedy', re: /\b(stand-?up|live comedy|comedy special)\b/i },
];

// A venue-derived dance classification is suppressed when the title says the show
// is really a musical or a concert (dance houses occasionally host jukebox
// musicals / gig-theatre — e.g. "...The Chaka Khan Musical" at the Peacock).
const NOT_DANCE_DESPITE_VENUE = /\b(musical|in concert|the concert|gig theatre)\b/i;

const BALLET_TITLES = /\b(?:nutcracker|swan lake|giselle|copp[eé]lia|sleeping beauty|la bayad[eè]re|le corsaire)\b/i;

/**
 * Infer a show's genre, or null when no high-confidence signal exists.
 * @param {object} show - needs at least { title, venue, description }.
 * @returns {string|null}
 */
function classifyGenre(show) {
  if (!show) return null;
  if (show.genre) return show.genre; // manual genre is authoritative
  if (/^ballet shoes\b/i.test(show.title || '')) return null; // the Streatfeild play

  // The ROH producer brand appears on opera and ballet alike. It is not a
  // dance signal; actual ballet wording elsewhere in the copy still counts.
  const hay = `${show.title || ''} ${show.description || ''}`
    .replace(/\bRoyal Ballet (?:and|&(?:amp;)?) Opera\b/gi, '');

  // Specific title/description signals win first (a named dance company at a
  // non-dance venue should still classify; a musical at a dance house should not).
  for (const { genre, re } of GENRE_PATTERNS) {
    if (re.test(hay)) return genre;
  }

  const venue = (show.venue || '').trim().toLowerCase();
  // The Coliseum programmes opera and musicals too, so the venue alone says
  // nothing, but a repertory ballet title there is the ballet (English National
  // Ballet's Nutcracker sat on the site as a play, BRO-9727).
  if (/^london coliseum\b/.test(venue) && BALLET_TITLES.test(show.title || '') && !NOT_DANCE_DESPITE_VENUE.test(hay)) return 'dance';
  if (DANCE_VENUES.has(venue) && !NOT_DANCE_DESPITE_VENUE.test(hay)) return 'dance';

  return null;
}

const DANCE_COPY = /\b(?:choreograph\w*|dance (?:work|piece|comedy|company|production)|dancers)\b/i;

/**
 * The genre validate-data.js gives a London row that has none, or null. Intake classifies once, often before the row
 * has a synopsis or from a feed that skips it, so Nutcracker, Cirque Alice and six more sat on the site as plays
 * (BRO-9731). This runs on every validate pass over existing rows, so it is stricter than classifyGenre(): only a
 * title signal, a ballet title at the Coliseum, or a dance house whose synopsis says dance. A venue alone is not
 * enough here (musicals and plays tour through Sadler's Wells and the Peacock).
 */
function settledLondonGenre(show) {
  if (!show || show.genre || !/^(off-)?west-end$/.test(show.category || '')) return null;
  if (show.type === 'musical' || show.type === 'opera') return null;
  const venue = (show.venue || '').trim();
  if (/^ballet shoes\b/i.test(show.title || '')) return null; // the Streatfeild play
  // venue-write-guard-ok: reads the venue to classify, never writes one
  const coliseum = /^london coliseum\b/i.test(venue) ? venue : '';
  const fromTitle = classifyGenre({ title: show.title, venue: coliseum });
  if (fromTitle) return fromTitle;
  return DANCE_VENUES.has(venue.toLowerCase()) && DANCE_COPY.test(show.synopsis || '') ? 'dance' : null;
}

module.exports = {
  settledLondonGenre,
  NON_THEATRICAL_GENRES,
  isNonTheatricalGenre,
  isEventShow,
  classifyGenre,
  DANCE_VENUES,
};
