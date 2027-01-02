'use strict';

/**
 * Rows written only by the legacy LLM 'web-search' discovery step (BRO-5081).
 *
 * That step made up the row by itself: no aggregator or page ever vouched for
 * it, so its url, byline and excerpt fields (dtliExcerpt and friends) are the
 * step's own guesses. 0 of 34 reachable review pages contained the excerpt.
 * Pure, no I/O.
 *
 * The writer was gather-reviews.js searchForReview(), which asked Claude for a
 * review url WITHOUT web-search tools and wrote whatever came back tagged
 * source:'web-search' (deleted in df2f305f80e, Feb 2026: "271 fabricated
 * entries"). Its rows are still the bulk of the dead urls the gap engine hit
 * in BRO-7171 Stage 4 (WaPo 25/31, WSJ 15/16, New Yorker 10/12, NYT 4/5:
 * invented ids like ".../8c5c5a5a-e4a1-11e5-..._story.html",
 * "...-4c8b8c8a"). findWebSearchSourceWrites() is the class guard that keeps
 * any new code from writing that tag again (legacy-web-search.test.mjs).
 */
// Our own refetch of a url adds this tag even when it gets no new text, so it vouches for the url and never for
// the row's invented excerpt or a score read from it (BRO-10439: two such scores went live after a refetch).
const URL_INGEST_SOURCE = 'ingest-urls';
function isLegacyWebSearchOnly(data) {
  if (!data) return false;
  const sources = [].concat(data.sources || [], data.source || []).filter((x) => typeof x === 'string' && x);
  return sources.includes('web-search') && sources.every((x) => x === 'web-search' || x === URL_INGEST_SOURCE);
}

// `source: 'web-search'`, `source = "web-search"`, `sources.push('web-search')`.
const WRITE_RE = /\bsources?\s*(?::|=(?!=)|\.push\(|\.add\()\s*\[?\s*['"`]web-search['"`]/g;

/**
 * Lines of `src` that tag a record source as 'web-search'. Comment lines are
 * ignored; comparisons (`=== 'web-search'`) are not writes. Pure.
 * @param {string} src
 * @returns {Array<{line:number, text:string}>}
 */
function findWebSearchSourceWrites(src) {
  const out = [];
  String(src || '').split('\n').forEach((text, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(text)) return;
    WRITE_RE.lastIndex = 0;
    if (WRITE_RE.test(text)) out.push({ line: i + 1, text: text.trim() });
  });
  return out;
}

// A human checked and found no such review exists: never routed to url finding.
function isUserVerifiedFabrication(data) {
  return !!data && data.fabricatedEntry === true && /^User-verified/i.test(String(data.fabricatedReason || ''));
}

const FLAG_REASON_PREFIX = 'Legacy web-search row (BRO-7171):';

/**
 * Should a legacy web-search-only row carry fabricatedEntry (the flag the
 * rebuild, the collector and coverage-holes skip on)? Only on evidence that
 * the stored url never served this review: no url, or the url is dead
 * (stored httpStatus 404/410, incompleteReason url_dead, a failed-fetches
 * url_dead row, or a fresh status probe of 404/410), AND no fetched article
 * text is on file (empty, or the text is just the row's own excerpt). Many
 * web-search urls were real (591 rows hold complete text), so a live url, a
 * paywall or an unreadable page is never enough. A fabricatedEntry of false
 * is a deliberate clear (review-field-edit: clear-only) and stays. Pure.
 * @param {object} data review file
 * @param {{ffReason?: string, probeStatus?: number|null}} [ev]
 * @returns {{fabricatedEntry: true, fabricatedReason: string}|null}
 */
function legacyWebSearchFlagPatch(data, { ffReason = '', probeStatus = null } = {}) {
  if (!isLegacyWebSearchOnly(data) || data.fabricatedEntry === true || data.fabricatedEntry === false) return null;
  if (data.contentTier === 'complete') return null;
  const text = String(data.fullText || '').trim();
  if (text) {
    const { EXCERPT_FIELDS } = require('./excerpt-fields');
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const t = norm(text);
    const ownExcerpt = EXCERPT_FIELDS.some((f) => typeof data[f] === 'string' && data[f].trim().length >= 20 && t.includes(norm(data[f]).slice(0, 60)));
    const fetched = !!(data.textFetchedAt || data.fetchMethod || data.recoveredVia);
    if (fetched && !ownExcerpt) return null; // real text came from somewhere
  }
  const dead = (s) => s === 404 || s === 410;
  let evidence = null;
  if (!data.url) evidence = 'no url';
  else if (dead(data.httpStatus)) evidence = `url answered ${data.httpStatus}`;
  else if (dead(probeStatus)) evidence = `url answered ${probeStatus}`;
  else if (data.incompleteReason === 'url_dead') evidence = 'incompleteReason url_dead';
  else if (/^url_dead/.test(String(ffReason || ''))) evidence = `failed fetch ${ffReason}`;
  if (!evidence) return null;
  return { fabricatedEntry: true, fabricatedReason: `${FLAG_REASON_PREFIX} ${evidence}, no fetched text; the row, url and excerpt came only from the deleted LLM web-search step` };
}

// The step wrote its one made-up sentence into BOTH of these fields ("dtliExcerpt: x.dtliExcerpt || x.excerpt", and the
// same for showScoreExcerpt) and often into fullText. When DTLI, Show Score or a roundup listed the same review later,
// the row gained a real source tag and kept the sentence, so isLegacyWebSearchOnly no longer covered it: 123 published
// quotes and about 50 scores on Jan 2 2027. Measured on complete pages: 93-96% of other rows' excerpts are
// on the critic's page, against 17% (dtli) and 3% (Show Score) of these rows' untagged ones (BRO-10533).
const STEP_WRITTEN_FIELDS = { dtliExcerpt: /^dtli$/, showScoreExcerpt: /^show-score/ };
const MIN_PAGE_CHARS = 300; // the step's own summaries in fullText run 50-299 characters
const WHOLE_PAGE_CHARS = 2500; // by length, not contentTier: the rebuild re-tiers a file after this runs
const QUOTE_RUN_WORDS = 7;
const sourcesOf = (data) => [].concat(data.sources || [], data.source || []).filter((x) => typeof x === 'string' && x);
const plain = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function isWebSearchRow(data) {
  return !!data && sourcesOf(data).includes('web-search');
}

// A curated excerpt may trim a sentence or stitch several with "...": one 7-word run on the page, or every stitched
// piece, is enough.
function isOnPage(quote, body) {
  const words = plain(quote).split(' ');
  for (let i = 0; i + QUOTE_RUN_WORDS <= words.length; i++) {
    if (body.includes(words.slice(i, i + QUOTE_RUN_WORDS).join(' '))) return true;
  }
  const pieces = quote.replace(/read more\s*$/i, '').split(/\.{3}|\u2026|\[[^\]]*\]/).map(plain).filter((x) => x.split(' ').length >= 3);
  return pieces.length > 0 && pieces.every((x) => body.includes(x));
}

/**
 * The text fields of a web-search row that the deleted step made up. Pure.
 *
 * The step put the same sentence in both fields, so when they differ one was replaced later by a list's own quote. The
 * Show Score one is real when the page prints it or Show Score lists the review and no whole page contradicts it; the
 * dtli one is real exactly when the Show Score one is not, or by the same two proofs. All 555 published rows whose two
 * fields differ were read against this on Jan 2 2027.
 *
 * A cleaned record remembers the sentence, because a later guarded write can put a nulled fullText back. From then on
 * only that sentence counts: the real quote left alone in its field must not be judged again.
 * @param {object} data review file
 * @returns {string[]}
 */
function inventedTextFields(data) {
  if (!isWebSearchRow(data)) return [];
  const text = typeof data.fullText === 'string' ? data.fullText.trim() : '';
  // A page already known to be another article proves nothing about a quote, either way.
  const wrongPage = !!(data.wrongShow || data.wrongProduction || data.showNotMentioned || data.misattributedFullText || data.fullTextWrongAuthor);
  const hasPage = text.length >= MIN_PAGE_CHARS;
  const present = Object.keys(STEP_WRITTEN_FIELDS).filter((f) => typeof data[f] === 'string' && plain(data[f]));
  if (typeof data.inventedTextRemoved === 'string') {
    const known = data.inventedTextRemoved.split('\n').filter(Boolean);
    const back = present.filter((f) => known.includes(plain(data[f])));
    if (text && !hasPage && known.some((k) => plain(text).includes(k.slice(0, 60)))) back.push('fullText');
    return back;
  }
  if (!present.length) return [];
  const body = hasPage && !wrongPage ? plain(text) : '';
  const sources = sourcesOf(data);
  const same = present.length === 2 && plain(data.dtliExcerpt) === plain(data.showScoreExcerpt);
  const wholePage = !wrongPage && text.length >= WHOLE_PAGE_CHARS;
  const isReal = (field) => (body !== '' && isOnPage(data[field], body))
    || (!same && !wholePage && sources.some((x) => STEP_WRITTEN_FIELDS[field].test(x)));
  const out = present.filter((f) => !isReal(f));
  if (out.length === 2 && !same) out.splice(out.indexOf('dtliExcerpt'), 1);
  // The summary it also stored as the article: a short text that is one of the sentences above.
  if (text && !hasPage && out.some((f) => plain(text).includes(plain(data[f]).slice(0, 60)))) out.push('fullText');
  return out;
}

/** Null the made-up fields in place, keeping a note of the sentence (normalised). Returns whether anything went. */
function removeInventedText(data) {
  const fields = inventedTextFields(data);
  if (!fields.length) return false;
  const known = typeof data.inventedTextRemoved === 'string' ? data.inventedTextRemoved.split('\n') : [];
  for (const f of fields) if (STEP_WRITTEN_FIELDS[f]) known.push(plain(data[f]));
  data.inventedTextRemoved = [...new Set(known)].join('\n');
  for (const f of fields) data[f] = null;
  return true;
}

/** The record without that made-up text: the same object when there is none, else a cleaned copy. */
function withoutInventedText(data) {
  if (!inventedTextFields(data).length) return data;
  const copy = { ...data };
  removeInventedText(copy);
  return copy;
}

// Scores read before this date could be read from the made-up text; the scorer no longer sees it.
const INVENTED_TEXT_FIX_AT = '2027-01-02T03:00:00Z';

/**
 * A model score that may have been read from the made-up text: it says it read an excerpt, or a page with excerpts
 * appended, or says nothing. A rating the critic printed, or a person's score, never came from it. Pure.
 */
function isInventedTextScore(data) {
  if (!isWebSearchRow(data) || !data.llmScore) return false;
  if (!data.inventedTextRemoved && !inventedTextFields(data).length) return false;
  if (data.humanReviewScore || data.adjudicatedScore || (data.originalScore && data.originalScoreSource)) return false;
  const meta = data.llmMetadata || {};
  const scoredAt = Date.parse(meta.scoredAt || '');
  if (Number.isFinite(scoredAt) && scoredAt >= Date.parse(INVENTED_TEXT_FIX_AT)) return false;
  const src = meta.textSource || {};
  if (String(data.fullText || '').trim().length < MIN_PAGE_CHARS) return true;
  if (src.type) return src.type !== 'fullText' || src.excerptsAppended === true;
  // No record of what it read: the page, if the page was already there when it was scored.
  const fetchedAt = Date.parse(data.textFetchedAt || '');
  return !(Number.isFinite(fetchedAt) && Number.isFinite(scoredAt) && fetchedAt <= scoredAt);
}

const SCORE_READ_FIELDS = ['llmScore', 'llmConfidence', 'llmMetadata', 'ensembleData', 'assignedScore', 'scoreSource'];

/**
 * Ready a record for a merge, in place: no made-up sentence, and no score read from one. Both sides need it. A source
 * because the target need not carry the 'web-search' tag, so once copied there nothing could tell (63 files on Jan 2
 * 2027, the last of them from the weekly duplicate cleanup, BRO-10533); a target because what it holds keeps out the
 * source's real quote and score, and the caller then deletes the source. Returns whether anything went.
 */
function dropInventedForMerge(data) {
  const score = isInventedTextScore(data);
  const text = removeInventedText(data);
  if (score) for (const k of SCORE_READ_FIELDS) delete data[k];
  return score || text;
}

module.exports = { dropInventedForMerge, isWebSearchRow, inventedTextFields, removeInventedText, withoutInventedText, isInventedTextScore, INVENTED_TEXT_FIX_AT, isLegacyWebSearchOnly, findWebSearchSourceWrites, isUserVerifiedFabrication, legacyWebSearchFlagPatch, FLAG_REASON_PREFIX };
