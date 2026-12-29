'use strict';
/**
 * BRO-6606: URLs a SERP candidate can have that are never a review of a stage production.
 * The UK regional SERP pass ingested a Letterboxd film comment, a book shop product page,
 * a film-site tour announcement and two pre-opening announcements as reviews. Letterboxd
 * had already been cleaned out once before (_superseded-misattributed).
 */

const NON_REVIEW_HOSTS = /(^|\.)(letterboxd\.com|goodreads\.com|imdb\.com|rottentomatoes\.com|amazon\.[a-z.]+|bookshop\.org|waterstones\.com|wordery\.com|audible\.[a-z.]+|discogs\.com|allmusic\.com|pitchfork\.com|loudersound\.com|rateyourmusic\.com|albumoftheyear\.org|musicbrainz\.org)$|(^|\.)[a-z0-9-]*bookshop[a-z0-9-]*\./i;
// Announcement slugs ("full-details-announced-for ...", "casting announced") carry no review word.
// Whole slug tokens only: a bare "casting" appears in real review slugs ("casting-ideal-material..."), and
// "broadcasting" / "to-tourism" must not match.
const ANNOUNCEMENT = /(^|[/-])(announces?|announced|cast-revealed|tickets-on-sale|on-sale-now|full-details|returns-as|to-tour|uk-tour)($|[/-])/i;

// BRO-9259: a cast-recording (CD / album) review is about the record, not the staging. It says
// "review", so it must be caught before the review-word escape below. Gap recovery's link search
// filed four (SFGate CD-Review-Promises-Promises, Album-review-Pippin..., stageandcinema
// groundhog-day-cd). "album-review" only at a segment start: "the-family-album-review" is a show.
const CAST_RECORDING = /(?:^|[/_-])cd[-_]reviews?(?:$|[/_.-])|(?:^|\/)album[-_]reviews?[-_]|cast[-_]recording|[/-]cd\/?$/i;

/**
 * The host half of isNonReviewUrl: a film-fan, book-shop or record site never carries a
 * stage review. Safe to apply to rows already on file; the announcement slugs below are
 * not (theatrereviews.com titles real reviews "...-tickets-on-sale-through-...").
 */
function isNonReviewHost(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  const host = u.hostname.toLowerCase();
  return NON_REVIEW_HOSTS.test(`${host}/`) || NON_REVIEW_HOSTS.test(host);
}

function isNonReviewUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (isNonReviewHost(url)) return true;
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep the raw path on a bad % escape */ }
  path = path.toLowerCase();
  if (CAST_RECORDING.test(path)) return true;
  if (/review|verdict|stars?\b/.test(path)) return false;
  return ANNOUNCEMENT.test(path);
}

// BRO-7569: pages on an outlet's own site that are not a review of the production even
// though the aggregator attached them to the review row. The gap engine accepted the
// Times interview "charlotte-ritchie-interview-cloud-9" as Susannah Butter's Cloud 9
// review (7,700 chars, stub -> complete). Same rule as above: a path that says
// review/verdict/stars is never ruled out. Sections are whole path segments.
const NON_REVIEW_SECTIONS = new Set([
  'opinion', 'long-reads', 'promoted-content', 'recipes', 'shop', 'money', 'video', 'videos',
  'obituaries', 'obituary', 'puzzles', 'games', 'cooking', 'tax', 'luxury',
]);
const NON_REVIEW_SLUG = /(?:^|[/-])(?<!the-)(?:interviews?|obituary|podcast|gift-guide)(?:$|[/-])(?!\w*broadway|hampstead)/i;

function isNonReviewSectionUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  let path = u.pathname;
  try { path = decodeURIComponent(path); } catch { /* keep raw */ }
  path = path.toLowerCase();
  if (/review|verdict|stars?\b/.test(path)) return false;
  if (NON_REVIEW_SLUG.test(path)) return true;
  // 'news' is a review section on some outlets; only treat it as non-review on The Stage, where reviews live in /reviews/.
  if (/(^|\.)thestage\.co\.uk$/.test(u.hostname) && /^\/(news|opinion|features|careers|long-reads|promoted-content|jobs)\b/.test(path)) return true;
  const segs = path.split('/').filter(Boolean);
  return segs.slice(0, -1).some((x) => NON_REVIEW_SECTIONS.has(x));
}

module.exports = { isNonReviewUrl, isNonReviewHost, isNonReviewSectionUrl };

// BRO-7963: the Sunday Times printed an Ian McKellen feature interview under
// culture/tv-radio, a section that also holds real Times theatre reviews, so the
// url cannot be blocked. The prose gives it away: the interviewer writes in the
// first person ("I say", "when I ask"), tags quotes with a manner ("says with a
// smile") and the page closes on a reader prompt. A review uses none of these.
// Each marker is deliberately narrow (a review may say "he says" or "she smiles");
// two DISTINCT markers are needed, so one stray phrase never refuses a review.
const INTERVIEW_MARKERS = [
  ['says_with', /\b(?:says|said|replies|laughs|admits|recalls)\s+with\s+(?:a|an)\s+(?:smile|laugh|grin|shrug|chuckle|sigh)\b/i],
  ['manner_verb', /["”’]\s*(?:he|she|they|He|She|They)[ \t]+(?:laughs|smiles|grins|shrugs|chuckles|sighs|beams)\b/i],
  ['interviewer_i', /(?:^|[,.;—–)]\s*)I (?:say|ask|point out|put it to (?:him|her|them))\b|\b(?:he|she|they) (?:tells|told) me\b|\bwhen I (?:ask|asked|meet|met)\b|\b(?:his|her|their) (?:agent|publicist|PR) (?:is|sits|hovers)\b/i],
  ['qa', /(?:^|\n)\s*(?:Q|Question)\s*[:.]\s+\S[\s\S]{0,400}?\n\s*(?:A|Answer)\s*[:.]\s+\S/],
];

// Two families: how the interviewee's quotes are tagged, and the interviewer's own voice. A review that
// quotes a line of dialogue can hit both tag markers ("Fine," he laughs ... says with a smile), so tags alone
// need to recur (4+ occurrences); otherwise one marker from each family is required.
const TAGS = new Set(['says_with', 'manner_verb']);

/** @returns {{interview: boolean, markers: string[]}} */
function interviewTextSignals(text) {
  const s = String(text || '');
  const markers = INTERVIEW_MARKERS.filter(([, re]) => re.test(s)).map(([name]) => name);
  const voice = markers.some((m) => !TAGS.has(m));
  const tagHits = INTERVIEW_MARKERS.filter(([n]) => TAGS.has(n))
    .reduce((n, [, re]) => n + (s.match(new RegExp(re.source, re.flags.replace('g', '') + 'g')) || []).length, 0);
  const tags = markers.some((m) => TAGS.has(m));
  return { interview: (voice && tags) || tagHits >= 4 || markers.filter((m) => !TAGS.has(m)).length >= 2, markers, tagHits };
}

module.exports.interviewTextSignals = interviewTextSignals;

// BRO-8647: a news story or preview feature at a stored review url (WSJ 2026-11-30 re-pilot: a 2016 lawsuit
// story, a 2023 closing-night feature, a pre-opening rehearsal feature, all accepted as longer novel prose).
// The prose gives them away the other way round from an interview: no critic voice (almost no evaluative
// words) plus reporting vocabulary (lawsuit/jury, closing, backstage crew, rehearsal, "opening Sunday").
// Calibrated on the 73k-file review-texts corpus: catches all 3 shapes, 51 of 1,308 flagged isNonReview, and
// 0.4% of unflagged files (many visibly news/features that were never flagged). Used only on recovery
// acceptance, where a refusal just leaves the stored text alone.
const EVALUATIVE = /\b(?:brilliant\w*|dazzl\w+|stirring|riveting|gripping|moving|charming|witty|hilarious|funny|delightful|joyous|thrilling|powerful|compelling|captivating|engaging|stellar|superb|splendid|marvel\w+|magnificent|masterful|magnetic|luminous|touching|poignant|heartbreaking|electrifying|soaring|sublime|lackluster|dull|tedious|flat|clumsy|muddled|bland|overlong|leaden|uneven|disappoint\w*|forgettable|bloated|sluggish|underwhelming|slack|tepid|shrill|hammy|lifeless|inert|best|worst|finest|strongest|weakest|\w+ly (?:directed|staged|acted|sung|written|paced)|well[- ](?:cast|acted|sung|staged|directed)|stand-?out|highlight|triumph\w*|misfire|mess|terrific|fine(?!-tune)|wonderful|excellent|beautiful|great|winning|assured|rousing|inventive|vivid|elegant|sharp|smart|lovely|impressive|disappointing)\b/gi;
const REPORTING = /\b(?:lawsuit|sued|jury|liable|infringement|plaintiffs?|defendants?|settlement|final curtain|will (?:soon )?close|announced|head electrician|crew|backstage|rehears\w+|(?:has|have) been working|fine-tune|opening (?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|tonight|next week)|takes? a seat)\b/gi;
const MIN_REPORTING_HITS = 3;
const MAX_EVALUATIVE_PER_1K = 1;

/**
 * @param {string} text
 * @param {string} [url]  a url whose path says review/verdict/stars is never refused
 * @returns {{news: boolean, reporting: number, evaluativePer1k: number}}
 */
function newsFeatureTextSignals(text, url) {
  const s = String(text || '');
  // DISTINCT terms: a courtroom plot repeats "jury" and a backstage comedy repeats "rehearsal".
  const reporting = new Set((s.match(REPORTING) || []).map((w) => w.toLowerCase().replace(/\s+/g, ' '))).size;
  const evaluativePer1k = s.length ? (s.match(EVALUATIVE) || []).length / (s.length / 1000) : 0;
  let reviewUrl = false;
  try { reviewUrl = /(?:^|[^a-z])(?:reviews?|stars?)(?:[^a-z]|$)/i.test(decodeURIComponent(new URL(url).pathname)); } catch { /* no url */ }
  return { news: !reviewUrl && reporting >= MIN_REPORTING_HITS && evaluativePer1k < MAX_EVALUATIVE_PER_1K, reporting, evaluativePer1k };
}

module.exports.newsFeatureTextSignals = newsFeatureTextSignals;
module.exports.EVALUATIVE = EVALUATIVE;
