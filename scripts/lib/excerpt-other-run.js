'use strict';

const fs = require('fs');
const path = require('path');
const { EXCERPT_FIELDS } = require('./excerpt-fields');
const { normalizeOutlet } = require('./review-normalization');
const { isWrongRunFlagged } = require('./merge-review-fields');
const YEAR = 365.25 * 86400000;
const date = value => value ? Date.parse(String(value).replace(/(\d)(st|nd|rd|th)\b/gi, '$1')) : NaN;
const normalize = value => String(value || '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
const MIN_CHARS = 40;
const excerptsOf = review => EXCERPT_FIELDS.map(f => normalize(review[f])).filter(s => s.length >= MIN_CHARS);
const hasBody = review => !!review && typeof review.fullText === 'string' && !!review.fullText.trim();
const outletOf = review => normalizeOutlet(review.outletId || review.outlet || '');

// How much of an excerpt must be in the sibling's text. One shared 40-character
// phrase is not proof: critics repeat "revival of Tennessee Williams's Cat on a
// Hot Tin Roof" across productions (54 of 168 refusals in a replay of real reviews).
const MIN_COVERED = 0.8;
const MIN_RUN_WORDS = 5;
const words = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  .replace(/[’‘]/g, "'").replace(/[^a-z0-9']+/g, ' ').replace(/(^| )'+|'+(?= |$)/g, '$1').trim().split(' ').filter(Boolean);

const _bodyWords = new WeakMap(); // a corpus scan compares one article with many quotes
function bodyWords(review) {
  const hit = _bodyWords.get(review);
  if (hit && hit.of === review.fullText) return hit.text;
  const text = ` ${words(review.fullText).join(' ')} `;
  _bodyWords.set(review, { of: review.fullText, text });
  return text;
}

/**
 * True when most of the excerpt is in the text, in runs of MIN_RUN_WORDS or
 * more, and what matched is substantial even without the show's title words.
 */
function mostlyQuotes(excerpt, haystack, titleWords) {
  const w = words(excerpt);
  const covered = new Array(w.length).fill(false);
  for (let i = 0; i + MIN_RUN_WORDS <= w.length; i++) {
    let j = i + MIN_RUN_WORDS;
    if (!haystack.includes(` ${w.slice(i, j).join(' ')} `)) continue;
    while (j < w.length && haystack.includes(` ${w.slice(i, j + 1).join(' ')} `)) j++;
    covered.fill(true, i, j);
  }
  const hit = w.filter((_, i) => covered[i]);
  return hit.join(' ').length >= MIN_COVERED * w.join(' ').length
    && hit.filter(x => !titleWords.has(x)).join(' ').length >= MIN_CHARS;
}

/**
 * A dated, linked review may be correct even if an aggregator attached a bad quote: the quote is no reason to refuse
 * or flag the review. foreignExcerptsInWrite drops just the quote.
 */
function isLinkedOwnRunReview(review, opening) {
  const ownDate = date(review.publishDate);
  return !!review.url && Number.isFinite(ownDate) && Math.abs(ownDate - opening) <= YEAR;
}

/** Find a textless review whose excerpt is mostly a quote of a dated sibling review. */
function findExcerptOtherRun({ review, openingDate, siblings, title }) {
  const opening = date(openingDate);
  if (!review || !Number.isFinite(opening) || hasBody(review)) return null;
  if (isLinkedOwnRunReview(review, opening)) return null;
  return quotedSibling({ review, excerpts: excerptsOf(review), opening, siblings, title });
}

/** The dated same-outlet review of another run that most of one of these excerpts quotes, or null. */
function quotedSibling({ review, excerpts, opening, siblings, title }) {
  const outlet = outletOf(review);
  if (!outlet || !excerpts.length) return null;
  const titleWords = new Set(words(title));
  for (const sibling of siblings || []) {
    const siblingOpening = date(sibling.openingDate);
    for (const item of sibling.reviews || []) {
      const other = item.data || item;
      // An uncleared flag makes the sibling unusable as evidence of origin.
      if (isWrongRunFlagged(other) || other.isRoundupArticle) continue;
      const published = date(other.publishDate);
      if (!Number.isFinite(published) || !Number.isFinite(siblingOpening) ||
          Math.abs(published - opening) <= YEAR || Math.abs(published - siblingOpening) > YEAR ||
          outletOf(other) !== outlet) continue;
      // Show Score title-matches a newer production's review onto an older run and
      // stamps that run's opening day (falsettos-1992 holds the 2016 Lighting and
      // Sound America text). Such a file cannot prove a later run's quote is foreign.
      // (Under a day apart, not equality: "April 29th, 1992" parses as local time.)
      if (siblingOpening < opening && Math.abs(published - siblingOpening) < 86400000
          && /^show-score/.test(other.source || '')) continue;
      const text = bodyWords(other);
      // Aggregators join passages and truncate them, so judge covered runs, not the whole string.
      const matches = excerpts.some(excerpt => mostlyQuotes(excerpt, text, titleWords));
      if (matches) return { showId: sibling.id, file: item.file || null };
    }
  }
  return null;
}

/**
 * BRO-10536: a review WITH its own article can still carry another run's quote
 * (An Enemy of the People 2012 showed the same critic's 2024 Show Score line).
 * The review itself is right, so name only the bad fields: quoted from a dated
 * sibling review and not found in this review's own article, when it has one.
 * @returns {Array<{field: string, showId: string, file: string|null}>}
 */
function foreignExcerptFields({ review, openingDate, siblings, title, fields = EXCERPT_FIELDS }) {
  const opening = date(openingDate);
  if (!review || !Number.isFinite(opening)) return [];
  const out = [];
  for (const field of fields) {
    const excerpt = normalize(review[field]);
    if (excerpt.length < MIN_CHARS) continue;
    const hit = quotedSibling({ review, excerpts: [excerpt], opening, siblings, title });
    if (hit && !mostlyQuotes(excerpt, bodyWords(review), new Set())) out.push({ field, ...hit });
  }
  return out;
}

/** True when a record has no body text, only excerpts long enough to judge. */
function isExcerptOnly(review) {
  return !!review && !hasBody(review) && excerptsOf(review).length > 0;
}

const _indexByShows = new WeakMap();
function _siblingsOf(shows, showId) {
  let entry = _indexByShows.get(shows);
  if (!entry) {
    entry = { byId: new Map(shows.map(s => [s.id, s])), index: require('./market-routing').buildSiblingIndex(shows) };
    _indexByShows.set(shows, entry);
  }
  return { show: entry.byId.get(showId), run: entry.index.get(showId), byId: entry.byId };
}

/**
 * findExcerptOtherRun against the review files on disk: reads the folders of the
 * other runs of this title. Runs this show declares it inherits reviews from
 * (priorRuns) are never proof of a foreign quote.
 *
 * @param {object} args
 * @param {string} args.showId  folder the record is filed under
 * @param {object} args.review  the record
 * @param {string} args.rootDir review-texts root
 * @param {object[]} args.shows shows.json list
 * @param {(dir: string) => Array<{file: string, data: object}>} [args.readDir]
 * @param {boolean} [args.allowListedHere] for writes: an unflagged file in this show's folder
 *   already carrying the outlet's excerpt makes this a rename or rewrite, not a new listing, so
 *   a writer that moves the old file aside cannot lose it
 * @returns {{showId: string, file: string}|null}
 */
function findStoredExcerptOtherRun({ showId, review, rootDir, shows, readDir = readReviewDir, allowListedHere = false }) {
  if (!isExcerptOnly(review) || !Array.isArray(shows)) return null;
  const other = _otherRuns({ showId, rootDir, shows, readDir });
  if (!other) return null;
  const excerpts = excerptsOf(review);
  const alreadyHere = allowListedHere && readDir(path.join(rootDir, showId)).some(({ data }) =>
    !isWrongRunFlagged(data) && outletOf(data) === outletOf(review)
    && excerptsOf(data).some(e => excerpts.includes(e)));
  if (alreadyHere) return null;
  return findExcerptOtherRun({ review, openingDate: other.show.openingDate, siblings: other.siblings(), title: other.show.title });
}

/** The show and a reader for its other runs, or null when the title has none to compare with. */
function _otherRuns({ showId, rootDir, shows, readDir = readReviewDir }) {
  const { show, run, byId } = _siblingsOf(shows, showId);
  if (!show || !run || !run.siblings || !run.siblings.length) return null;
  return {
    show,
    siblings: () => run.siblings
      .filter(sib => !isSameRunMovingOn(show, byId.get(sib.id), run))
      .map(sib => ({
        id: sib.id,
        openingDate: (byId.get(sib.id) || {}).openingDate,
        reviews: readDir(path.join(rootDir, sib.id)),
      })),
  };
}

/** foreignExcerptFields against the review files on disk (same arguments as findStoredExcerptOtherRun). */
function findStoredForeignExcerptFields({ showId, review, rootDir, shows, readDir = readReviewDir, fields = EXCERPT_FIELDS }) {
  if (!review || !Array.isArray(shows) || !fields.some(f => normalize(review[f]).length >= MIN_CHARS)) return [];
  const other = _otherRuns({ showId, rootDir, shows, readDir });
  if (!other) return [];
  return foreignExcerptFields({ review, openingDate: other.show.openingDate, siblings: other.siblings(), title: other.show.title, fields });
}

const VENUE_RUN_MAX_YEARS = 10;
const TRANSFER_MAX_YEARS = 4.5;

/** True when `sibling`'s reviews may legitimately be quoted on `show`. */
function isSameRunMovingOn(show, sibling, run) {
  if (!sibling) return false;
  if (run.inheritedRunIds.has(sibling.id)) return true;
  const years = (date(show.openingDate) - date(sibling.openingDate)) / YEAR;
  // A venue-only priorRuns entry names a run, not every revival ever at that house.
  if (Math.abs(years) <= VENUE_RUN_MAX_YEARS && require('./market-routing').isInheritedRun(run, sibling)) return true;
  // Off-Broadway to Broadway transfer with no priorRuns (Cats, Suffs, Hadestown):
  // critics republish their earlier review. One direction only.
  // Intentionally NOT isBroadwayCategory: only a move from Off-Broadway to Broadway proper counts as a transfer.
  return sibling.category === 'off-broadway' && show.category === 'broadway'
    && years > 0 && years <= TRANSFER_MAX_YEARS;
}

function readReviewDir(dir) {
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')); } catch { return []; }
  const reviews = [];
  for (const file of files) {
    try { reviews.push({ file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) }); } catch { /* unreadable review */ }
  }
  return reviews;
}

/** Which show a review path belongs to, and the corpus root; null outside a show folder. */
function _placeOf(filePath) {
  const dir = path.dirname(path.resolve(filePath));
  const showId = path.basename(dir);
  if (showId.startsWith('_') || showId.startsWith('.')) return null;
  let rootDir = path.dirname(dir);
  const pending = path.basename(rootDir) === '_pending';
  if (pending) rootDir = path.dirname(rootDir);
  else if (path.basename(rootDir).startsWith('_')) return null;
  return { showId, rootDir, pending };
}

/**
 * BRO-10536: the excerpts a write would newly put on a review that stands on its own
 * (it has its article, or a link and a date in this run), although they quote another
 * run's review. The review stays; the writer
 * keeps what the file already had in `previous`. Excerpts already on disk are not
 * a new listing and are left alone, as in findExcerptWriteConflict.
 * @returns {Array<{field: string, showId: string, file: string|null, previous: string|null}>}
 */
function foreignExcerptsInWrite({ filePath, review, shows }) {
  if (!review || excerptsOf(review).length === 0) return [];
  const place = _placeOf(filePath);
  if (!place) return [];
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* new file */ }
  const candidate = { ...existing, ...review };
  // A sparse payload leaves the stored article in place. Whether a new url does too is the url invariant's call, not
  // ours: it keeps the body for another spelling of the same article and clears it for a different one.
  if (!hasBody(review) && existing) candidate.fullText = existing.fullText;
  const swapped = !!existing && require('./url-change-invariant').applyUrlChangeInvariant(existing, candidate).changed;
  const list = typeof shows === 'function' ? shows() : shows;
  if (!hasBody(candidate) && !hasBody(review)) {
    // Nothing but the quote vouches for any other review without an article: findExcerptWriteConflict refuses those whole.
    const { show } = Array.isArray(list) ? _siblingsOf(list, place.showId) : {};
    if (!show || !isLinkedOwnRunReview(candidate, date(show.openingDate))) return [];
  }
  candidate.outletId = candidate.outletId || candidate.outlet || path.basename(filePath).split('--')[0];
  const fields = EXCERPT_FIELDS.filter(f => normalize(review[f]).length >= MIN_CHARS
    && normalize(review[f]) !== normalize((existing || {})[f]));
  if (!fields.length) return [];
  return findStoredForeignExcerptFields({ showId: place.showId, review: candidate, rootDir: place.rootDir, shows: list, fields })
    .map(hit => ({ ...hit, previous: (existing && !swapped && existing[hit.field]) || null }));
}

/**
 * Every unflagged stored review quoting another run: `stubs` rest on that quote alone (the review is in doubt), `quotes`
 * are single fields on reviews that stand on their own (clear the field, the review stays).
 */
function scanStoredQuotes({ shows, rootDir, readDir = readReviewDir }) {
  const stubs = [];
  const quotes = [];
  for (const show of shows) {
    for (const { file, data } of readDir(path.join(rootDir, show.id))) {
      if (data.wrongProduction || data.wrongShow || data.duplicateOf) continue;
      const at = `${show.id}/${file}`;
      const args = { showId: show.id, review: data, rootDir, shows, readDir };
      const stub = findStoredExcerptOtherRun(args);
      if (stub) stubs.push({ at, ...stub });
      else for (const x of findStoredForeignExcerptFields(args)) quotes.push({ at, ...x });
    }
  }
  return { stubs, quotes };
}

/** Judge newly arriving excerpts before either a create or an existing-stub merge.
 * Unchanged excerpts are not a new listing. Check only the new quotes, so an old
 * bad quote cannot block an unrelated repair. Pending files use the same corpus.
 */
function findExcerptWriteConflict({ filePath, review, shows }) {
  if (!isExcerptOnly(review)) return null;
  const place = _placeOf(filePath);
  if (!place) return null;
  const { showId, rootDir, pending } = place;
  let existing = null;
  try { existing = JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { /* new file */ }
  const { urlCanonicallyChanged, applyUrlChangeInvariant } = require('./url-change-invariant');
  const changedArticle = existing && urlCanonicallyChanged(existing.url, review.url);
  // A body from an article being replaced cannot vouch for the new quote.
  if (!changedArticle && existing && typeof existing.fullText === 'string' && existing.fullText.trim()) return null;
  const oldQuotes = new Set(changedArticle ? [] : excerptsOf(existing || {}));
  const candidate = { ...existing, ...review };
  if (changedArticle) applyUrlChangeInvariant(existing, candidate);
  for (const field of EXCERPT_FIELDS) {
    if (oldQuotes.has(normalize(candidate[field]))) candidate[field] = null;
  }
  candidate.outletId = candidate.outletId || candidate.outlet || path.basename(filePath).split('--')[0];
  if (!isExcerptOnly(candidate)) return null;
  return findStoredExcerptOtherRun({ showId, review: candidate, rootDir,
    shows: typeof shows === 'function' ? shows() : shows, allowListedHere: !existing && !pending });
}

module.exports = { findExcerptOtherRun, findStoredExcerptOtherRun, findExcerptWriteConflict, foreignExcerptFields, findStoredForeignExcerptFields, foreignExcerptsInWrite, scanStoredQuotes, isExcerptOnly, readReviewDir };
