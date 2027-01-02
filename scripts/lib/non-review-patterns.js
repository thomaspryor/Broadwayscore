/**
 * Shared non-review content detection (heuristic Layer 1).
 *
 * Single source of truth used by:
 *   - scripts/audit-non-reviews.js        (corpus audit + CI gate)
 *   - scripts/newspapers-com-extract.js   (reject bad OCR before saving)
 *
 * Catches text that is NOT a critical theater review: press releases, cast
 * news, previews, interviews, listicles, obituaries, paywall walls — AND
 * wrong-page newspaper OCR (weather pages, sports scoreboards, listings/stock
 * grids), which is the class that shipped an LA Times weather page scored 88
 * and a Chicago Tribune sports page scored 72 before this gate existed.
 *
 * `definitive: true` marks page-type signals a genuine review never contains
 * (a tide table, a SCOREBOARD header). A single definitive match in the
 * opening, absent strong review language, is high-confidence non-review.
 */

const OBIT_AGE_LEAD_CHARS = 200;

const NON_REVIEW_PATTERNS = [
  // Press releases / promotional
  { pattern: /(?:is pleased to announce|announces?\s+(?:that|the)|tickets? (?:are\s+)?(?:now\s+)?on sale|available at the box office)/i, type: 'press_release' },
  // Cast announcements
  { pattern: /(?:joins? the cast|has been cast|will star in|casting (?:announced|complete))/i, type: 'cast_announcement' },
  // Previews / anticipation articles
  // "to first look at what preceded it" is a critic's verb phrase (Leiter on Rope, BRO-7999), not a
  // "First Look at ..." preview headline, so a preceding "to " is not a match.
  { pattern: /(?:what to expect|(?<!\bto\s)first look at|sneak peek|before (?:it|the show) opens|preview article|previews begin)/i, type: 'preview_article' },
  // News/closings
  { pattern: /(?:closes? (?:early|unexpectedly|on)|final performance|closing notice|has been (?:cancelled|postponed|delayed))/i, type: 'news_article' },
  // Interviews
  { pattern: /(?:in (?:an|this) interview|(?:we|I) (?:spoke|sat down|chatted) with|Q&A with|exclusive interview)/i, type: 'interview' },
  { pattern: /Q:\s.{5,80}\nA:\s/i, type: 'interview' },
  // Listicles
  { pattern: /(?:top \d+ (?:shows|musicals|plays)|best (?:shows|musicals|plays) of \d{4}|our picks for|ranking (?:the|every)|must-see shows)/i, type: 'listicle' },
  // Award coverage
  { pattern: /(?:tony (?:nominations|winners|predictions)|award (?:nominations|winners)|receives? \d+ nomination)/i, type: 'awards_coverage' },
  // Photo galleries
  { pattern: /(?:photo gallery|see the photos|in photos|production photos|first photos)/i, type: 'photo_gallery' },
  // Obituaries
  { pattern: /(?:has died|passed away|in memoriam)/i, type: 'obituary' },
  // An age beside a death is the obituary's headline fact, so it sits in the lead. Deeper in the
  // opening it is a review recalling a composer's death (Popescu on Rent: "Larson died aged 35",
  // BRO-7999). maxIndex bounds where the match may start; heuristicClassify honours it.
  { pattern: /(?:(?:age|aged) \d{2,3}).{0,40}(?:died|death|passed|memorial|funeral|tribute)/i, type: 'obituary', maxIndex: OBIT_AGE_LEAD_CHARS },
  { pattern: /(?:died|death|passed|memorial|funeral|tribute).{0,40}(?:(?:age|aged) \d{2,3})/i, type: 'obituary', maxIndex: OBIT_AGE_LEAD_CHARS },
  { pattern: /\bremembering\b.{0,20}(?:who|life|legacy|career)/i, type: 'obituary' },
  // Garbage scrapes — advisory only (NOT definitive). Real scraped reviews often
  // carry an incidental "BROWSER UPDATE"/"please upgrade your browser" boilerplate
  // fragment alongside the actual review text; making these single-match-definitive
  // false-flags ~72 genuine WSJ/HuffPost reviews. The reviewSignals>=2 guard keeps
  // them from gating real reviews; pure junk (no review signals, 2+ matches) still
  // reaches high-confidence via the standard rule.
  { pattern: /(?:BROWSER UPDATE|To gain access to the full experience|please upgrade your browser)/i, type: 'garbage_scrape' },
  { pattern: /(?:Subscribe to continue|subscribe now to read|sign in to continue reading|Already a subscriber)/i, type: 'paywall_wall' },
  { pattern: /(?:\.has-text-align-justify|margin-left:\s*auto|div\.admz)/i, type: 'css_junk' },

  // ── Wrong-page newspaper OCR (the embarrassing class) ──────────────────
  // Weather pages: tide tables, forecast grids, sunrise/sunset lines. A
  // theater review never carries these.
  // A bare "forecast" is prose ("the weather forecast" in the Independent's
  // review of Pressure, a play about a D-Day meteorologist, BRO-5824); on a
  // weather page it sits beside a list of high/low pairs like "75/40, 8/-2"
  // (two pairs, so a "50/50 gamble" metaphor cannot trip it).
  { pattern: /\bthe weather\b[\s\S]{0,60}(?:county|sunrise|high\b.{0,10}\blow|forecast(?:[\s\S]{0,40}?-?\b\d{1,3}°?\s*\/\s*-?\d{1,3}\b°?){2})/i, type: 'weather_page', definitive: true },
  { pattern: /\btide(?:s)?\b.{0,25}(?:table|\bhi(?:gh)?\b.{0,15}\blo(?:w)?\b|feet)/i, type: 'weather_page', definitive: true },
  // Require clock times so Fiddler's "Sunrise, Sunset" song (and similar) don't match.
  { pattern: /\bsunrise\b.{0,12}\d{1,2}:\d{2}\s*[ap]?\.?m?\.?.{0,25}\bsunset\b.{0,12}\d{1,2}:\d{2}/i, type: 'weather_page', definitive: true },
  { pattern: /\b(?:five|5)[-\s]day forecast\b/i, type: 'weather_page', definitive: true },
  // (Dropped bare "partly cloudy NN/NN" — FP'd on review metaphors like "a 50/50
  // gamble". The signals above already catch real weather pages.)
  // Sports pages: require sports CONTEXT near "scoreboard" so review metaphors
  // ("a scoreboard of emotions") don't trip the hard CI gate.
  { pattern: /\bscoreboard\b[\s\S]{0,120}\b(?:standings|box score|final score|sports|innings?|quarterback|touchdowns?|\bN[BFH]L\b|\bMLB\b)\b/i, type: 'sports_page', definitive: true },
  { pattern: /\bbox score\b[\s\S]{0,80}\b(?:innings?|at bat|rebounds?|assists?|final|quarter)\b/i, type: 'sports_page', definitive: true },
  { pattern: /\|\s*sports\s*\|/i, type: 'sports_page', definitive: true },
  { pattern: /\bstandings\b[\s\S]{0,40}\b(?:gb|wins?|losses?|pct)\b/i, type: 'sports_page', definitive: true },
];

// Patterns that strongly indicate it IS a review (suppress false positives).
const REVIEW_INDICATORS = [
  /(?:stars?|rating|grade|score):\s*[A-F][+-]?/i,
  /\b(?:directed by|written by|choreographed by)\b/i,
  /(?:opened? (?:last|this) (?:night|week)|opening night)/i,
  /(?:the (?:production|performance|staging|direction) (?:is|was|feels?))/i,
  /(?:brilliantly|masterfully|unfortunately|disappointing|thrilling|riveting|stunning)/i,
  /(?:curtain call|standing ovation|intermission)/i,
  /\d\s*(?:out of|\/)\s*(?:5|10|4)\s*stars?/i,
  /(?:stars?|rating):\s*\d/i,
];

const LEAD_STAR_RATING = /★{1,5}[☆½]*/;
const STAR_VETOED_TYPES = new Set(['awards_coverage', 'obituary']);

/**
 * Heuristic non-review classification.
 * Returns { isNonReview, type, confidence: 'high'|'medium', evidence } or null.
 *
 * A `definitive` page-type signal (weather/sports/listings) anywhere in the
 * opening, with fewer than 2 strong review signals, is high-confidence — a real
 * review never contains a tide table or a SCOREBOARD header. Other signals keep
 * the original "2 matches in the opening + 0 review signals = high" rule.
 */
// WhatsOnStage article pages open with the photo-gallery widget's label and
// counter ("Photo Gallery 602 Hanging used to be ..."). That is page chrome in
// front of a real review, not a gallery page: Hangmen, Pigeon English and
// Stepping Out (all Daisy Bowie-Sell) were flagged photo_gallery on it (BRO-6268).
const LEADING_GALLERY_WIDGET = /^\s*Photo Gallery\s+\d+\s+/i;

// A saved web page opens with the paper's own menu ("News | Weather | Community | Entertainment |
// Sports | ..."). Those are section names, not what the page is about: the Tampa Tribune's Wonderland
// review was called a sports page on it (BRO-9295). A line counts as a menu when it lists four or more
// pipe-separated items and at least three are newspaper sections other than sports.
const MENU_SECTION = /^(?:home|news|local|weather|community|entertainment|business|opinion|life(?:style)?|living|jobs|cars|autos|homes|real estate|classifieds?|obituaries|travel|arts|politics)\b/i;
function isSiteMenuLine(line) {
  const items = line.split('|').map((x) => x.trim()).filter(Boolean);
  return items.length >= 4 && items.filter((x) => MENU_SECTION.test(x)).length >= 3;
}

function heuristicClassify(text) {
  if (!text || text.length < 50) return null;
  text = text.replace(LEADING_GALLERY_WIDGET, '');
  if (text.includes('|')) text = text.split('\n').filter((line) => line.length > 400 || !isSiteMenuLine(line)).join('\n');
  if (text.length < 50) return null;

  let reviewSignals = 0;
  for (const pattern of REVIEW_INDICATORS) {
    if (pattern.test(text)) reviewSignals++;
  }

  // Definitive page-type signals: scan a wider window (these can appear after a
  // short mis-OCR'd lead) but still demand the absence of real review language.
  const wide = text.substring(0, 1200);
  for (const { pattern, type, definitive } of NON_REVIEW_PATTERNS) {
    if (!definitive) continue;
    const m = wide.match(pattern);
    if (m && reviewSignals < 2) {
      return { isNonReview: true, type, confidence: 'high', evidence: m[0].slice(0, 80) };
    }
  }

  const opening = text.substring(0, 400);
  const matches = [];
  for (const { pattern, type, maxIndex } of NON_REVIEW_PATTERNS) {
    const m = opening.match(pattern);
    if (m && (maxIndex === undefined || m.index <= maxIndex)) matches.push({ type, evidence: m[0] });
  }
  if (matches.length === 0) return null;
  if (reviewSignals >= 2) return null;
  // A star-glyph rating in the opening ("★★★★☆" under the headline) is the
  // critic's verdict when the only signal is a TOPIC a review can mention: the
  // show's past awards or a death (BRO-4956: a 4-star Plays International review
  // of Jane Eyre was flagged awards_coverage for recalling its "Tony
  // nominations"). Press releases and casting news quote other outlets' stars
  // ("★★★★★ The Times"), so those types are never vetoed.
  if (LEAD_STAR_RATING.test(opening) && matches.every((m) => STAR_VETOED_TYPES.has(m.type))) return null;

  if (matches.length >= 2 && reviewSignals === 0) {
    return { isNonReview: true, type: matches[0].type, confidence: 'high', evidence: matches.map(m => m.evidence).join('; ') };
  }
  return { isNonReview: true, type: matches[0].type, confidence: 'medium', evidence: matches[0].evidence };
}

module.exports = { OBIT_AGE_LEAD_CHARS, NON_REVIEW_PATTERNS, REVIEW_INDICATORS, heuristicClassify };
