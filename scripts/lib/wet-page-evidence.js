'use strict';
/**
 * wet-page-evidence.js (BRO-7275)
 *
 * What a westendtheatre.com show page says about ONE run. Every show page carries
 * the same header: "[No longer booking] Venue <theatre> , London Performance dates
 * [Booking to] <date>" (53 of 53 pages checked 2026-12-22).
 *
 * The West End audit used to card a show POSSIBLY-CLOSED whenever the page named the
 * title but gave no usable date. All 4 shows it carded that way were running:
 *   - the page was another production: English National Ballet's Nutcracker at the
 *     Coliseum was matched to Matthew Bourne's Nutcracker at Sadler's Wells, booking
 *     to 30 January 2022 (BRO-9567);
 *   - the extractor missed a date the page does state (BRO-8818, BRO-4808).
 * A page with no date is silence. A closed show's page says "No longer booking".
 */

const DATE = '(\\d{1,2})(?:st|nd|rd|th)?\\s+(January|February|March|April|May|June|July|August|September|October|November|December)\\s+(\\d{4})';
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const VENUE_FILLER = new Set(['the', 'theatre', 'theater', 'london', 'formerly', 'at', 'in']);

function decode(s) {
  return String(s || '').replace(/&#0?39;|&rsquo;|&#8217;/g, "'").replace(/&amp;/g, '&');
}

/**
 * @param {string} text - stripped page text
 * @returns {{found: boolean, venue: string|null, startDate: string|null, endDate: string|null, noLongerBooking: boolean}}
 *   startDate only when the page gives a range ("11 January 2027 - 18 January 2027")
 */
function parseWetRun(text) {
  const t = decode(text);
  const m = /(No longer booking\s+)?Venue\s+([^,]{2,100}?)\s*,\s*London\s+Performance dates\s+/.exec(t);
  if (!m) return { found: false, venue: null, startDate: null, endDate: null, noLongerBooking: false };
  const after = t.slice(m.index + m[0].length, m.index + m[0].length + 60);
  const range = new RegExp(`^(?:Booking (?:to|until)\\s+)?${DATE}(?:\\s*(?:-|–|—|to|until)\\s*${DATE})?`, 'i').exec(after);
  const iso = ([d, month, y]) => `${y}-${String(MONTHS.indexOf(month.toLowerCase()) + 1).padStart(2, '0')}-${d.padStart(2, '0')}`;
  const first = range ? iso(range.slice(1, 4)) : null;
  const startDate = range && range[6] ? first : null;
  const endDate = startDate ? iso(range.slice(4, 7)) : first;
  // venue-write-guard-ok: parsed from the page only to compare with the stored venue, never written
  return { found: true, venue: m[2].trim(), startDate, endDate, noLongerBooking: !!m[1] };
}

/** A venue's names: the whole, and each part of "Complex - Stage" / "New (formerly Old)". */
function venueNames(v) {
  const plain = decode(v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/['‘’]/g, '');
  return [plain, ...plain.split(/\s+-\s+|[()]/)].map((name) => {
    const words = name.split(/[^a-z0-9]+/).filter(w => w && !VENUE_FILLER.has(w));
    const core = words.filter(w => w !== 'royal');
    return (core.length ? core : words).join('');
  }).filter(Boolean);
}

/**
 * Same theatre? A complex and its stage agree, as do a renamed theatre and its old
 * name. One shared word does not (Palace / Victoria Palace, Apollo / Apollo Victoria).
 * Unknown on either side counts as agreement.
 */
function venuesAgree(a, b) {
  const x = venueNames(a);
  const y = venueNames(b);
  return !x.length || !y.length || x.some(n => y.includes(n));
}

/**
 * Why this page is about a finished run of another production, or null: the page is
 * then dropped without a person looking, so only the dates may prove it. Another theatre does not: the show may have moved and our venue
 * be the stale half (Black Is The Color Of My Voice, Duchess to Garrick). See
 * identityDoubt.
 */
function otherProductionReason(run, show) {
  if (!run || !run.found || !show) return null;
  const start = (show.previewsStartDate || show.openingDate || '').slice(0, 10);
  // A week of slack: a one-night show's page can be a day off our stored date.
  if (run.endDate && start && Date.parse(run.endDate) < Date.parse(start) - 7 * 86400000) {
    return `page run ended ${run.endDate}, before this production began ${start}`;
  }
  return null;
}

/**
 * Why we cannot be sure this page is about our run, or null when it is ours. Two
 * productions of one title can overlap, so a page that merely has not ended proves
 * nothing: the theatre must be known on both sides and match, the page's run must not
 * start after ours ends or have stopped booking, and the header must state the date about to be used.
 */
function identityDoubt(run, show, extractedDate) {
  if (!run || !run.found) return 'page has no venue and date header';
  if (!show || !show.venue) return `page is for ${run.venue}, we store no venue`;
  if (!venuesAgree(run.venue, show.venue)) return `page is for ${run.venue}, we store ${show.venue}`;
  const closing = (show.closingDate || '').slice(0, 10);
  if (run.startDate && closing && run.startDate > closing) return `page run starts ${run.startDate}, after ours ends ${closing}`;
  if (run.noLongerBooking && closing && extractedDate > closing) return `page says "No longer booking", with a date after our close ${closing}`;
  if (run.endDate !== extractedDate) return `page header says ${run.endDate || 'no date'}, its text says ${extractedDate}`;
  return null;
}

module.exports = { identityDoubt, parseWetRun, venuesAgree, otherProductionReason };
