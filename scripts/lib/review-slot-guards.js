/**
 * review-slot-guards — pure predicates for the BRO-4430 coverage failures,
 * where a real review of the right production was dropped because a date, URL
 * or byline on its file was wrong, or a stale file blocked the outlet's slot.
 *
 * Each predicate is shared by every write path that hit the failure, so the
 * ingest collision check, the file writer, the URL swap and the URL repair
 * writers cannot drift apart again:
 *
 *   isStaleNonReviewSlot   a flagged file whose own url is a non-review page
 *                          (cast announcement, show/listing page, round-up)
 *                          must not block the real review for that outlet
 *                          (The Body of Mary TheaterMania, The Pass NYTG).
 *   isAggregatorPageUrl    an aggregator / round-up page is never an outlet's
 *                          own review url, so no backfill may write it into
 *                          `url` (How the Other Half Loves FT got the
 *                          westendtheatre.com round-up and was then dropped by
 *                          the rebuild's isBlockedReviewUrl gate).
 *   urlOwnedByOtherCritic  a url repair must not repoint a named critic's file
 *                          onto a url a sibling file already holds for a
 *                          DIFFERENT named critic at the same outlet (NYSR:
 *                          Finkle's file took Scheck's url, Sommers' took
 *                          Torre's, and each real review was then lost).
 *   isDatelessRevivalHold  the rebuild's dateless-revival hold only lifts when
 *   shouldRetryDatelessHoldFetch  a date arrives; the collector must fetch the
 *                          stored url for one instead of SERP-rediscovering a
 *                          url nobody doubted (An American Daughter NY Sun sat
 *                          held forever after its SERP rediscovery abandoned).
 */

const { isReviewTextFile } = require('./review-text-sidecars');
const { isCollectedBeforePreviewsHold } = require('./collected-before-previews');

const DAY_MS = 86400000;
const DATELESS_HOLD_RETRY_COOLDOWN_MS = 14 * DAY_MS;

function _classify(url) {
  const { classifyReviewUrl } = require('./non-review-url-patterns');
  return classifyReviewUrl(url);
}

function _sameUrl(a, b) {
  return require('./review-url-collision').sameArticleUrl(a, b);
}

/**
 * True when `url` is an aggregator or round-up page: a host the rebuild
 * refuses outright (domain-filters isBlockedReviewUrl) or a round-up/hub page
 * (review-guards isRoundupUrl). Neither can be any outlet's own review url.
 * @param {string} url
 * @returns {boolean}
 */
function isAggregatorPageUrl(url) {
  if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url)) return false;
  const { isBlockedReviewUrl } = require('./domain-filters');
  if (isBlockedReviewUrl(url)) return true;
  const { isRoundupUrl } = require('./review-guards');
  const r = isRoundupUrl(url);
  return !!(r && r.isRoundup);
}

/**
 * True when `existing` is a flagged record whose own url is not a review page,
 * and `incomingUrl` is a different url that IS a review candidate. Such a
 * file's flag describes the non-review page, not a prior production of the
 * review, so it must neither block the incoming review nor keep its slot.
 * @param {object} existing  review-text record already on disk
 * @param {string} incomingUrl
 * @returns {boolean}
 */
function isStaleNonReviewSlot(existing, incomingUrl) {
  if (!existing || typeof existing !== 'object') return false;
  if (!existing.url || !incomingUrl) return false;
  if (existing._locked === true || existing.urlManualOverride === true) return false;
  // Duplicates are not stale slots: their pointer names the real record.
  if (existing.duplicateOf) return false;
  const flagged = existing.wrongProduction === true
    || existing.wrongShow === true
    || existing.isNonReview === true;
  if (!flagged) return false;
  if (_sameUrl(existing.url, incomingUrl)) return false;
  // classifyReviewUrl only (it already covers round-ups): isBlockedReviewUrl
  // also blocks some REAL review shapes (playbill.com/news/article, /features/),
  // and a flagged prior-production review there must keep blocking.
  // BRO-4431: a classifier's "not a review" verdict on the file is the same
  // evidence when the url shape can't give it (westendbestfriend.co.uk files
  // news and reviews alike under /news/: a National Theatre Live broadcast
  // post held the Golden Boy review's slot, issue 913).
  // A wrongProduction/wrongShow record also marked isNonReview only counts
  // when its content verdict agrees (wrong_content): CV promotion can mis-set
  // isNonReview on a real prior-production review, which must keep blocking.
  const nonReviewVerdict = existing.isNonReview === true
    && ((existing.wrongProduction !== true && existing.wrongShow !== true)
      || existing.incompleteReason === 'wrong_content');
  if (_classify(existing.url).ok && !nonReviewVerdict) return false;
  const incomingVerdict = _classify(incomingUrl);
  return incomingVerdict.ok === true && !isAggregatorPageUrl(incomingUrl);
}

// BRO-6742: an outlet's interview slug ("interview-noga-flaishon-discusses-
// memoriam", "/interviews/...") and its review slug ("review-memoriam-...").
// "qa" alone is left out: too short to tell from other slug words. The word
// must open a path segment: a title like "Murdoch: The Final Interview" puts
// it mid-slug on real reviews ("murdoch-the-final-interview-off-broadway").
const INTERVIEW_SLUG = /(?:^|\/)(?:interview|interviews|in-conversation|q-and-a)(?=[/_.-]|$)/i;
const REVIEW_SLUG = /review|critic|critique/i;

function _pathOf(url) {
  try {
    const u = new URL(url);
    let p = u.pathname + u.search;
    try { p = decodeURIComponent(p); } catch { /* malformed escape: test it raw */ }
    return p;
  } catch { return null; }
}

/**
 * True when `existing` holds an outlet+critic slot with an INTERVIEW page of
 * this show and `incomingUrl` is that same outlet's REVIEW of it (BRO-6742).
 *
 * The slot is <outlet>--<critic>.json, so a critic who interviews the writer
 * before opening and reviews the show after fills the slot with the
 * interview first. The interview reads as complete text, so the url upgrade
 * (maybeUpgradeUrl, which only replaces bad content) kept it and every later
 * ingest of the review failed with "Stale merge" (Read About Stuff on
 * Memoriam and The Moth, 2026-10: the interview was even scored as a review).
 *
 * Both urls must say so: the existing path names an interview and never says
 * review/critic/critique, the incoming path says review, both are the same
 * publication, and the incoming url is a review candidate. Measured on
 * reviews.json 2026-11-01: 7 of 44,539 live rows have an interview slug; 5 of
 * them also say review, so this can only move the other 2, and only when the
 * same critic's review url arrives for the same show. Human url pins win.
 * @param {object} existing  review-text record already on disk
 * @param {string} incomingUrl
 * @returns {boolean}
 */
function isInterviewSlotSupersededBy(existing, incomingUrl) {
  if (!existing || typeof existing !== 'object' || !existing.url || !incomingUrl) return false;
  if (existing._locked === true || existing.urlManualOverride === true || existing.urlVerified === true) return false;
  if (existing.duplicateOf) return false;
  if (_sameUrl(existing.url, incomingUrl)) return false;
  const oldPath = _pathOf(existing.url);
  const newPath = _pathOf(incomingUrl);
  if (!oldPath || !newPath) return false;
  if (!INTERVIEW_SLUG.test(oldPath) || REVIEW_SLUG.test(oldPath)) return false;
  if (!REVIEW_SLUG.test(newPath)) return false;
  const { publicationHostOf } = require('./non-review-url-patterns');
  const oldHost = publicationHostOf(existing.url);
  if (!oldHost || oldHost !== publicationHostOf(incomingUrl)) return false;
  return _classify(incomingUrl).ok === true && !isAggregatorPageUrl(incomingUrl);
}

function _namedCritic(name) {
  if (!name || typeof name !== 'string') return null;
  const t = name.trim();
  if (!t || /^unknown$/i.test(t)) return null;
  const { normalizeCritic } = require('./review-normalization');
  return normalizeCritic(t);
}

/**
 * The sibling file that already holds `url` for a different NAMED critic, or
 * null. An Unknown on either side proves nothing about identity, so it never
 * counts as a conflict (the byline may simply be unresolved).
 * @param {object} args
 * @param {string} args.showDir       data/review-texts/<showId>
 * @param {string} args.url           candidate url for this file
 * @param {string} args.selfFilename  this file's basename
 * @param {string} args.selfCriticName this file's criticName
 * @param {object} [args.fs]          injected fs for tests
 * @returns {{filename: string, criticName: string}|null}
 */
function urlOwnedByOtherCritic({ showDir, url, selfFilename, selfCriticName, fs: fsImpl } = {}) {
  const self = _namedCritic(selfCriticName);
  if (!self || !showDir || !url) return null;
  const fs = fsImpl || require('fs');
  const path = require('path');
  let files;
  try { files = fs.readdirSync(showDir).filter((f) => isReviewTextFile(f)); }
  catch { return null; }
  for (const file of files) {
    if (file === selfFilename) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8')); }
    catch { continue; }
    if (!data || !data.url || !_sameUrl(data.url, url)) continue;
    // A sibling already known to be wrong cannot own the url.
    if (data.duplicateOf || data.wrongAttribution === true) continue;
    const other = _namedCritic(data.criticName);
    if (other && other !== self) return { filename: file, criticName: data.criticName };
  }
  return null;
}

/**
 * BRO-5858: the sibling file that already holds `url` (same article), for raw
 * url writers that bypass the slot guards (the wrongUrl SERP retries). Stricter
 * than urlOwnedByOtherCritic: an Unknown byline on either side still counts,
 * because a raw write onto a held url always leaves two live files on one url.
 * Siblings already marked duplicateOf / wrongAttribution cannot hold it.
 * @param {object} args
 * @param {string} args.showDir      data/review-texts/<showId>
 * @param {string} args.url          candidate url for this file
 * @param {string} args.selfFilename this file's basename
 * @param {object} [args.fs]         injected fs for tests
 * @returns {{filename: string, criticName: string|null}|null}
 */
function urlHeldBySibling({ showDir, url, selfFilename, fs: fsImpl } = {}) {
  if (!showDir || !url) return null;
  const fs = fsImpl || require('fs');
  const path = require('path');
  let files;
  try { files = fs.readdirSync(showDir).filter((f) => isReviewTextFile(f)); }
  catch { return null; }
  for (const file of files) {
    if (file === selfFilename) continue;
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8')); }
    catch { continue; }
    if (!data || !data.url || !_sameUrl(data.url, url)) continue;
    if (data.duplicateOf || data.wrongAttribution === true) continue;
    return { filename: file, criticName: data.criticName || null };
  }
  return null;
}

/**
 * The file in ANOTHER show's folder that already holds `url`, when the url
 * itself names that show (cross-show-url detector): {showId, filename} or
 * null. Proves the url belongs to that show's review, not this file's
 * (BRO-3065: Here There Are Blueberries carried WhatsOnStage's Here We Are
 * review url, which here-we-are-west-end-2025 already holds). Siblings
 * already flagged wrong or duplicate never count.
 * @param {object} args
 * @param {string} args.reviewTextsDir  data/review-texts
 * @param {string} args.folder          this file's show folder
 * @param {string} args.url             this file's current url
 * @param {string} [args.publishDate]   this file's publishDate
 * @param {Function} [args.detect]      injected detector for tests
 * @param {object} [args.fs]            injected fs for tests
 * @returns {{showId: string, filename: string}|null}
 */
function urlOwnedByOtherShow({ reviewTextsDir, folder, url, publishDate, detect, fs: fsImpl } = {}) {
  if (!reviewTextsDir || !folder || !url) return null;
  const detectFn = detect || require('./cross-show-url').detectCrossShowUrlMismatch;
  const m = detectFn(folder, url, { publishDate });
  if (!m || !m.matchedShowId || m.matchedShowId === folder) return null;
  const fs = fsImpl || require('fs');
  const path = require('path');
  const dir = path.join(reviewTextsDir, m.matchedShowId);
  let files;
  try { files = fs.readdirSync(dir).filter((f) => isReviewTextFile(f)); }
  catch { return null; }
  for (const file of files) {
    let data;
    try { data = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); }
    catch { continue; }
    if (!data || !data.url || !_sameUrl(data.url, url)) continue;
    if (data.duplicateOf || data.wrongAttribution === true || data.wrongShow === true) continue;
    return { showId: m.matchedShowId, filename: file };
  }
  return null;
}

// BRO-8209: a Talkin' Broadway Off Broadway review page is one review per dated url
// (/page/ob/MM_DD_YY.html; a second review the same day is MM_DD_YYa/b/c/d.html (any letter is accepted here), see
// tb-direct-url buildTbObCandidateUrls). Two shows' reviews stored at the same dated url
// mean one of them points at the other's page. The url has no show slug, so
// detectCrossShowUrlMismatch cannot see it. Falls for Jodie's Michael Dale review sat on
// The Hairy Ape's page 10_05_26.html while TB's own index lists it at 10_05_26b.html.
const TB_DATED_PAGE_RE = /^https?:\/\/(?:www\.)?talkinbroadway\.com\/page\/ob\/(\d{1,2})_(\d{2})_(\d{2})([a-z]?)\.html?$/i;

function tbDatedPage(url) {
  const m = TB_DATED_PAGE_RE.exec(String(url || '').trim());
  // The month keeps its written form: 09_29_26 and 9_29_26 are separate pages in tb-direct-url's candidate list.
  return m ? { date: `${m[1]}_${m[2]}_${m[3]}`, suffix: m[4].toLowerCase() } : null;
}

/**
 * The other show's unflagged Talkin' Broadway review file that holds this same dated page, or null.
 * @param {{reviewTextsDir: string, folder: string, url: string, fs?: object}} args
 * @returns {{showId: string, filename: string}|null}
 */
function tbDatedPageHeldByOtherShow({ reviewTextsDir, folder, url, fs: fsImpl } = {}) {
  if (!reviewTextsDir || !folder || !tbDatedPage(url)) return null;
  const fs = fsImpl || require('fs');
  const path = require('path');
  const want = tbDatedPage(url);
  let shows;
  try { shows = fs.readdirSync(reviewTextsDir); } catch { return null; }
  for (const showId of shows) {
    if (showId === folder || showId.startsWith('.')) continue;
    let files;
    try { files = fs.readdirSync(path.join(reviewTextsDir, showId)).filter((f) => f.startsWith('talkinbroadway--') && isReviewTextFile(f)); } catch { continue; }
    for (const file of files) {
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(reviewTextsDir, showId, file), 'utf8')); } catch { continue; }
      const held = tbDatedPage(data && data.url);
      if (!held || held.date !== want.date || held.suffix !== want.suffix) continue;
      if (data.duplicateOf || data.wrongAttribution === true || data.wrongShow === true) continue;
      // A holder that is itself a non-review, a round-up or an uncleared wrong-production row is no proof of ownership.
      if (data.isRoundupArticle === true || data.nonReview === true || data.isNonReview === true) continue;
      if (data.wrongProduction === true && !data.wrongProductionManualClear && !data.wrongProductionOverride) continue;
      return { showId, filename: file };
    }
  }
  return null;
}

/** True when `next` is the same Talkin' Broadway dated page as `current` with a different letter suffix (a, b, c, d...). */
function isTbSameDaySuffixRepair(current, next) {
  const a = tbDatedPage(current);
  const b = tbDatedPage(next);
  return !!(a && b && a.date === b.date && a.suffix !== b.suffix);
}

/**
 * True when the record is held by the rebuild's dateless-revival guard
 * (rebuild-all-reviews.js, reason 'dateless-revival').
 * @param {object} d
 * @returns {boolean}
 */
function isDatelessRevivalHold(d) {
  if (!d || d.wrongProduction !== true) return false;
  // BRO-5877: the note names the guard that owns the flag. A re-flag by the
  // date guard writes only its note and leaves a stale reason behind, so the
  // reason decides only when there is no note (same rule as
  // shouldAutoClearDatelessRevival).
  if (typeof d.wrongProductionNote === 'string' && d.wrongProductionNote) {
    return d.wrongProductionNote.startsWith('Dateless revival guard');
  }
  return d.wrongProductionReason === 'dateless-revival';
}

/**
 * True when the collector should fetch a dateless-revival hold's STORED url
 * (or a collected-before-previews hold's) to recover its publish date. The hold's only open question is the date, so
 * the url is not in doubt and SERP rediscovery is the wrong tool; one fetch
 * per 14 days (the same wrongShowRetryAt clock the other flag retries use).
 * @param {object} d
 * @param {number} [nowMs]
 * @returns {boolean}
 */
function shouldRetryDatelessHoldFetch(d, nowMs = Date.now()) {
  // BRO-4855: the collected-before-previews hold also lifts only on a date.
  if (!isDatelessRevivalHold(d) && !isCollectedBeforePreviewsHold(d)) return false;
  if (d.publishDate) return false;
  if (!d.url || !/^https?:\/\//i.test(d.url)) return false;
  if (d._locked === true) return false;
  const last = d.wrongShowRetryAt ? Date.parse(d.wrongShowRetryAt) : NaN;
  return !Number.isFinite(last) || nowMs - last > DATELESS_HOLD_RETRY_COOLDOWN_MS;
}

// Lowercased url path with every non-alphanumeric run as one hyphen, framed by
// hyphens so a phrase can be matched on whole-token boundaries.
function _urlPathSlug(url) {
  if (!url || typeof url !== 'string') return '';
  let p;
  try { p = new URL(url).pathname; } catch { return ''; }
  return `-${p.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')}-`;
}

function _phraseSlug(s) {
  if (!s || typeof s !== 'string') return '';
  return s.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/['’]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// "The Other Palace - Main Theatre" -> "other-palace"; "Duke of York's Theatre" -> "duke-of-yorks".
function _venueSlug(venue) {
  if (!venue || typeof venue !== 'string') return '';
  const head = venue.split(/\s[-–—]\s|,/)[0];
  return _phraseSlug(head).replace(/^the-/, '').replace(/-(theatre|theater)$/, '');
}

// Same article under a cosmetic url variant: http/https, www, query string,
// trailing slash, an /amp suffix, thetimes.co.uk vs thetimes.com. A query is
// kept only where it IS the article id (post.cfm?p=29317, ?id=, ?ID=).
function _articleKey(url) {
  let u;
  try { u = new URL(url); } catch { return String(url || '').toLowerCase(); }
  const host = u.hostname.toLowerCase().replace(/^(www|amp|m)\./, '').replace(/^thetimes\.co\.uk$/, 'thetimes.com');
  const p = u.pathname.toLowerCase().replace(/\/amp\/?$/, '').replace(/\/+$/, '');
  const id = ['p', 'id', 'ID', 'articleid'].map((k) => u.searchParams.get(k)).find(Boolean);
  return `${host}${p}${id ? `?${id}` : ''}`;
}

function _slugHas(pathSlug, phrase) {
  return !!phrase && phrase.length >= 4 && pathSlug.includes(`-${phrase}-`);
}

/**
 * BRO-8830: the slot holds a piece the content check rejected as not a review
 * (a preview interview, a "show focus" feature) and nothing else flags it.
 * The same critic's real review, at a different article url, used to merge
 * into it as "no-changes" (the rejection held it out) and was never written:
 * loureviews' 2026-10-26 Pulman & Stilgoe preview swallowed the 2026-11-07
 * review, and the coverage probe re-reported it as a gap until a person came.
 * Such a slot is superseded exactly like a wrongProduction/wrongShow slot.
 */
function isNonReviewPieceSlot(existing) {
  return !!existing && existing.rejectionReason === 'not_a_review'
    && existing.wrongProduction !== true && existing.wrongShow !== true;
}

/**
 * A non-review slot a person has touched (scored, pinned, cleared, protected)
 * is never moved: same protections as priorRunSlotSupersededBy, plus the
 * manual clears manual-review-fields.js sets.
 */
function nonReviewSlotHumanHeld(existing) {
  return existing.urlVerified === true || existing.humanReviewScore != null || !!existing.manualContentTier
    || existing.source === 'manual-entry' || (Array.isArray(existing.protectedFields) && existing.protectedFields.length > 0)
    || !!existing.nonReviewManualClear || !!existing.wrongArticleManualClear
    || !!require('./human-cleared-rejection').humanClearOverridingRejection(existing, existing.rejectionReason);
}

/**
 * True when an incoming review should take over an outlet+critic slot held by
 * a flagged record about another show or production (BRO-4956).
 *
 * The slot is the filename <outlet>--<critic>.json. One critic reviewing two
 * productions that both land in this show's folder (London Box Office's
 * Stuart King on Juniper Blood in 2025 and Blood of my Blood in 2026) used to
 * lose the second review for good: detectIngestCollision refused it while it
 * was dateless, and once dated the writer merged it into the flagged file and
 * refused with "Stale merge". The flagged file has nothing to keep for this
 * show, so it is retired to the graveyard and the incoming review is written
 * clean.
 *
 * The incoming review must be provably this production:
 *   - dated inside opening-30d .. opening+365d (the existing in-window rule), or
 *   - dateless, its url naming this show's full title where the flagged file's
 *     url does not (a different show), or naming this show's venue where the
 *     flagged file's url names neither (a different production of the title).
 * A dated review outside the window, or any url-level other-production signal,
 * never takes the slot, so the Beaches 2026-04-22 protection holds: a prior
 * production's review cannot clear a flag by arriving under a new url.
 *
 * @param {object} existing  flagged record already on disk
 * @param {{url: string, publishDate?: string, outletId?: string, criticNamed?: boolean}} incoming
 *   criticNamed false = the incoming byline is unresolved (Unknown)
 * @param {object} show      shows.json row (title, venue, openingDate, ...)
 * @returns {boolean}
 */
function flaggedSlotSupersededBy(existing, incoming, show) {
  if (!existing || typeof existing !== 'object' || !incoming || !show) return false;
  const nonReviewPiece = isNonReviewPieceSlot(existing);
  if (existing.wrongProduction !== true && existing.wrongShow !== true && !nonReviewPiece) return false;
  if (existing._locked === true || existing.urlManualOverride === true || existing.duplicateOf) return false;
  if (existing.wrongProductionManualClear || existing.wrongShowManualClear) return false;
  // A human confirmed this flag: never undo it by moving the file.
  if (existing.humanReviewedWrongProduction === true || existing.wrongProductionOverride === true) return false;
  const inUrl = incoming.url;
  if (!inUrl || !/^https?:\/\//i.test(inUrl)) return false;
  if (existing.url && (_sameUrl(existing.url, inUrl) || _articleKey(existing.url) === _articleKey(inUrl))) return false;
  // Same date as the flagged record: likely the same (re-dated) article, not a second review.
  if (incoming.publishDate && existing.publishDate && String(incoming.publishDate).slice(0, 10) === String(existing.publishDate).slice(0, 10)) return false;
  // A preview or interview comes before the review: a non-review piece is only replaced by an article
  // dated LATER than it (both dates required), so two non-review pieces by one critic can never swap each
  // other back and forth on re-ingest (BRO-8830). Human-held slots never move.
  if (nonReviewPiece) {
    // Only the same NAMED critic's review: an unresolved byline proves nothing about who wrote it (BRO-3182).
    if (incoming.criticNamed !== true) return false;
    if (nonReviewSlotHumanHeld(existing)) return false;
    const { toDateMs } = require('./date-utils');
    const inMs = incoming.publishDate ? toDateMs(incoming.publishDate) : NaN;
    const exMs = existing.publishDate ? toDateMs(existing.publishDate) : NaN;
    if (!Number.isFinite(inMs) || !Number.isFinite(exMs) || inMs <= exMs) return false;
    // The replacement must say it is a review in its own url, as the interview-slot guard requires
    // (a later feature or interview by the same critic never retires the slot).
    const inPath = _pathOf(incoming.url);
    if (!inPath || !REVIEW_SLUG.test(inPath)) return false;
  }
  if (_classify(inUrl).ok !== true || isAggregatorPageUrl(inUrl)) return false;
  // A flagged non-review page keeps its own in-place url swap (BRO-4430/4431).
  if (isStaleNonReviewSlot(existing, inUrl)) return false;
  const { otherProductionSignal, URL_SIGNALS } = require('./other-production-signal');
  if (otherProductionSignal({ url: inUrl, outletId: incoming.outletId }, show, { only: URL_SIGNALS })) return false;
  if (require('./review-normalization').reviewSlugNamesDifferentShow(inUrl, show.title)) return false;

  const inSlug = _urlPathSlug(inUrl);
  const exSlug = _urlPathSlug(existing.url);
  const title = _phraseSlug(show.title);

  const openingMs = show.openingDate ? Date.parse(show.openingDate) : NaN;
  if (incoming.publishDate) {
    const pd = require('./date-utils').toDateMs(incoming.publishDate);
    if (Number.isFinite(pd) && Number.isFinite(openingMs)) {
      const inWindow = pd >= openingMs - 30 * DAY_MS && pd <= openingMs + 365 * DAY_MS;
      // An unresolved byline proves nothing about identity (BRO-3182), so it
      // also needs the url to name this show.
      return inWindow && (incoming.criticNamed !== false || _slugHas(inSlug, title));
    }
  }

  if (!_slugHas(inSlug, title)) return false;
  // The flagged url names the show at all (even by a short title or one token):
  // same title, so only the venue can tell the productions apart.
  const exNamesShow = _slugHas(exSlug, title) || require('./review-normalization').urlSlugNamesShow(existing.url, show.title);
  if (!exNamesShow) return true;
  const venue = _venueSlug(show.venue);
  return _slugHas(inSlug, venue) && !_slugHas(exSlug, venue);
}

/**
 * BRO-8504: the slot holder is NOT flagged but is provably an earlier run's review.
 * Its own url carries a date (BWW ...-20251104, /2025/11/04/) more than 60 days before
 * this run's first preview/opening, while the incoming review is dated inside this run's
 * window. A wrong publishDate on the old file (here 2026-10-26, copied from the new
 * review's page) hid that from every date guard, so the same critic's real review of this
 * production was refused with "Stale merge" (garry-starr BWW Other Palace, gatsby-tour).
 * The writer retires the old file to the graveyard and writes the review clean, exactly
 * as for a flagged slot (flaggedSlotSupersededBy).
 */
function embeddedUrlDateMs(url) {
  let p = '';
  try { p = new URL(url).pathname; } catch { return NaN; }
  const toMs = (y, m, d) => Date.parse(`${y}-${m}-${d}T00:00:00Z`);
  let m = /-((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\/?$/.exec(p); // slug-ending date only (BWW style)
  // BWW regional articles carry a 20010101 placeholder, not a publication date (BRO-8504 sweep).
  if (m) return m[1] + m[2] + m[3] === '20010101' ? NaN : toMs(m[1], m[2], m[3]);
  m = /\/((?:19|20)\d{2})\/(0[1-9]|1[0-2])\/(0[1-9]|[12]\d|3[01])(?:\/|$)/.exec(p);
  return m ? toMs(m[1], m[2], m[3]) : NaN;
}
function priorRunSlotSupersededBy(existing, incoming, show) {
  if (!existing || typeof existing !== 'object' || !incoming || !show || !show.openingDate) return false;
  if (existing.wrongProduction === true || existing.wrongShow === true || existing.duplicateOf) return false;
  if (existing._locked === true || existing.urlManualOverride === true || existing.urlVerified === true) return false;
  if (existing.humanReviewScore != null || existing.manualContentTier) return false;
  if (existing.source === 'manual-entry' || (Array.isArray(existing.protectedFields) && existing.protectedFields.length)) return false;
  if (!existing.url || !incoming.url || !/^https?:\/\//i.test(incoming.url)) return false;
  if (_sameUrl(existing.url, incoming.url) || _articleKey(existing.url) === _articleKey(incoming.url)) return false;
  if (_classify(incoming.url).ok !== true || isAggregatorPageUrl(incoming.url) || isAggregatorPageUrl(existing.url)) return false;
  const startMs = Math.min(...[show.previewsStartDate, show.openingDate].map((d) => Date.parse(d)).filter(Number.isFinite));
  const exMs = embeddedUrlDateMs(existing.url);
  if (!Number.isFinite(startMs) || !Number.isFinite(exMs) || exMs >= startMs - 60 * DAY_MS) return false;
  // A transfer or revival declares earlier runs whose reviews COUNT for this show: a slot
  // dated inside one of them is genuine. (Other priorRuns, e.g. a later Garrick run on a
  // show whose Arts Theatre run is not declared, do not protect it.)
  if (Array.isArray(show.priorRuns) && show.priorRuns.length
      && require('./wrong-production-autoclear').isWithinPriorRun(new Date(exMs).toISOString().slice(0, 10), show.priorRuns)) return false;
  // The incoming review must itself be this run's: right show, a named critic (or a url that
  // names the show), and dated in the window by its own url or stated date.
  const { otherProductionSignal, URL_SIGNALS } = require('./other-production-signal');
  if (otherProductionSignal({ url: incoming.url, outletId: incoming.outletId }, show, { only: URL_SIGNALS })) return false;
  if (require('./review-normalization').reviewSlugNamesDifferentShow(incoming.url, show.title)) return false;
  if (incoming.criticNamed === false && !_slugHas(_urlPathSlug(incoming.url), _phraseSlug(show.title))) return false;
  const openingMs = Date.parse(show.openingDate);
  const inMs = Number.isFinite(embeddedUrlDateMs(incoming.url)) ? embeddedUrlDateMs(incoming.url)
    : (incoming.publishDate ? require('./date-utils').toDateMs(incoming.publishDate) : NaN);
  return Number.isFinite(inMs) && Number.isFinite(openingMs) && inMs >= startMs - 30 * DAY_MS && inMs <= openingMs + 365 * DAY_MS;
}

/**
 * BRO-9696: a Theatre Record print row (TR text, its publishDate is TR's print date) holds
 * the critic's review of ONE production. An incoming article by the same outlet + critic,
 * dated a year or more away and at another url, is a different review: merging it swapped
 * the url, cleared the print date and stamped the new article's date (Wicked West End: the
 * 2006 Daily Mail review took a 2021 Mail+ edition url and date, and read as a review of the
 * 2021 US tour). PURE.
 * @returns {string|null} reason to refuse the merge, or null
 */
const PRINT_ROW_OTHER_YEAR_DAYS = 365;
function printRowOtherYearArticle(existingData, input) {
  if (!existingData || !input || !input.url || !input.publishDate) return null;
  // A person who supplied this url on purpose decides (manual ingest, BRO-9696 review).
  if (input.urlManualOverride === true || input.urlManualOverride === 'true') return null;
  const printRow = existingData.source === 'theatre-record' || !!existingData.theatreRecordUrl;
  if (!printRow || !existingData.publishDate) return null;
  if (existingData.url && existingData.url === input.url) return null;
  const { normalizeDate, toDateMs } = require('./date-utils');
  const day = (v) => { const n = normalizeDate(String(v)); return n ? toDateMs(n) : toDateMs(String(v)); };
  const a = day(existingData.publishDate);
  const b = day(input.publishDate);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  const days = Math.round(Math.abs(b - a) / 86400000);
  return days >= PRINT_ROW_OTHER_YEAR_DAYS
    ? `print-row-other-year: Theatre Record row dated ${String(existingData.publishDate).slice(0, 10)}, incoming article ${String(input.publishDate).slice(0, 10)} (${days}d apart)`
    : null;
}

module.exports = {
  printRowOtherYearArticle,
  priorRunSlotSupersededBy,
  embeddedUrlDateMs,
  isAggregatorPageUrl,
  isStaleNonReviewSlot,
  isInterviewSlotSupersededBy,
  isNonReviewPieceSlot,
  flaggedSlotSupersededBy,
  urlOwnedByOtherCritic,
  tbDatedPage,
  tbDatedPageHeldByOtherShow,
  isTbSameDaySuffixRepair,
  urlHeldBySibling,
  urlOwnedByOtherShow,
  isDatelessRevivalHold,
  shouldRetryDatelessHoldFetch,
  DATELESS_HOLD_RETRY_COOLDOWN_MS,
};
