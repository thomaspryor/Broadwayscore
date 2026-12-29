/**
 * date-source-confidence.js
 *
 * Single rule: "is this show's openingDate from a source we can trust?"
 *
 * Different markets have different authoritative sources:
 *   - Broadway: IBDB is authoritative (preview-vs-opening distinction is correct).
 *   - Off-Broadway: IBDB historically conflates first-preview with opening.
 *     KENREX 2026-04-28 root cause: shows.json had openingDate=2026-04-15 from
 *     IBDB but the real press night was 2026-04-26. Treat IBDB as unconfirmed
 *     for OB.
 *   - West End / Off-West End: Theatremonkey + Playbill London schedule are
 *     authoritative; todaytix/showscore/unknown/null/undefined are unconfirmed.
 *
 * Why this lives in lib/ rather than each enrich script's local scope:
 * the rule has to be the same in every script that decides whether to overwrite
 * a show's openingDate. Per-script copies would drift, and the OB-vs-Broadway
 * IBDB exception is exactly the kind of subtle nuance a reader needs spelled
 * out in one place. (Reviewer feedback: "encoding policy in the wrong place".)
 *
 * Usage:
 *   const { isUnconfirmedDateSource } = require('./lib/date-source-confidence');
 *   if (isUnconfirmedDateSource(show)) { ... }
 */

'use strict';

const { REVIEW_WAVE_SOURCES } = require('./uk-regional-opening-date');

// Sources that are unconfirmed regardless of market.
const ALWAYS_UNCONFIRMED = new Set([
  ...REVIEW_WAVE_SOURCES, // BRO-10192: worked out from review dates, stated by nobody
  'todaytix',
  'showscore',
  'unknown',
  // Written by the REVERSE branch of infer-press-night-from-reviews.js
  // (BRO-2280): a press night inferred from a review cluster published BEFORE
  // a collapsed TodayTix date. That is a weaker claim than the forward
  // inference — the reviews it reads could belong to another production — so
  // it stays overwritable by Theatremonkey / Playbill instead of being
  // terminal.
  //
  // This does not make the inference re-fire on the next run: a
  // reverse-corrected show has previewsStartDate null (no longer collapsed,
  // which the reverse branch requires) and its whole review cluster now sits
  // on or after the corrected openingDate.
  'inferred-from-reviews-reverse',
  // lib/opening-date-fallback.js: first-performance date used as a last
  // resort when no source gave a press night. Always overwritable.
  'previews-fallback',
  // BRO-4381: TheaterMania's opening_date (discover-new-shows.js, OB). A
  // listings site, usually right, but Playbill / review inference outrank it.
  'theatermania',
  // BRO-5080: a WhatsOnStage listing with no preview date gives the first
  // performance, written collapsed (scripts/lib/we-historical-dates.js).
  'whatsonstage-first-performance',
  // BRO-6450: the same, from a Theatricalia venue history (we-historical-dates.js).
  'theatricalia-first-performance',
  // BRO-5851: that first performance kept after a sourced search found no
  // press night (we-historical-dates.js NO_PRESS_NIGHT_FOUND_SOURCE).
  'first-performance-no-press-night-found',
  // BRO-5080: press night = most common review date - 1 (81% exact on the
  // sourced sample). Unconfirmed so Theatremonkey/Playbill can overwrite it;
  // infer-press-night-from-reviews.js never re-infers over it.
  'inferred-from-reviews-mode',
  // A Guardian review's publish date (BRO-4923 regional rows, BRO-5171
  // Off-West End rows): press night was on or before it, usually a day or
  // more earlier, so any press-night source may overwrite it.
  'guardian-review',
  // theatreinchicago.com first-review publish date (BRO-6518), same reasoning.
  'tic-first-review',
  'bww-first-review',
  // BRO-6725: census-review is the census run's rename of guardian-review (same
  // meaning: a first-review date, press night was on or before it); first-review-date
  // is the earliest review across outlets, written by reconcile-uk-regional-opening-dates.js.
  'census-review',
  'first-review-date',
  // BRO-10089: the same thing under the names city-finder-stage.js and orphan-auto-draft.js write. Missing here, 94
  // rows holding a review's date counted as confirmed and nothing could correct them.
  'census-earliest-review-date',
  'earliest-review-date',
  'earliest-published-review-date',
  'orphan-review-dates-estimate',
  null,
  undefined,
  '',
]);

// Sources that are unconfirmed ONLY for off-Broadway shows.
// IBDB conflates first-preview and opening for OB but is correct for Broadway.
const UNCONFIRMED_FOR_OFF_BROADWAY = new Set([
  'ibdb',
]);

/**
 * Returns true when this show's openingDate came from a source that should be
 * considered unconfirmed for the show's market — i.e., a press-night enrich
 * script may overwrite it from a more authoritative source.
 *
 * @param {object} show - show entry from shows.json. Must have at least
 *   `category` and `openingDateSource` fields.
 * @returns {boolean}
 */
function isUnconfirmedDateSource(show) {
  if (!show) return false;
  const src = show.openingDateSource;

  if (ALWAYS_UNCONFIRMED.has(src)) return true;

  if (show.category === 'off-broadway' && UNCONFIRMED_FOR_OFF_BROADWAY.has(src)) {
    return true;
  }

  return false;
}

/**
 * True when openingDateSource records a CONFIRMED no-preview run: a page
 * source checked that opening night was the first performance and tagged the
 * value `<source>:no-previews` (hand-sourced venue/producer pages, and the OB
 * enricher's same-date CONFIRM path, BRO-6493), `:opening-confirmed` (a
 * producer page named that date as opening night) or
 * `:showcase-first-performance` (a one-night showcase). Such a row's
 * openingDate === previewsStartDate is correct, not IBDB conflation.
 */
const CONFIRMED_SAME_DAY_SUFFIX = /:(no-previews|opening-confirmed|showcase-first-performance)$/;
function isConfirmedNoPreviewSource(src) {
  return typeof src === 'string' && CONFIRMED_SAME_DAY_SUFFIX.test(src);
}

module.exports = {
  isUnconfirmedDateSource,
  isConfirmedNoPreviewSource,
  // Exported for tests / debug only — call sites should use the predicate.
  ALWAYS_UNCONFIRMED,
  UNCONFIRMED_FOR_OFF_BROADWAY,
};
