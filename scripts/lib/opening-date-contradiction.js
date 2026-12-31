'use strict';

/**
 * opening-date-contradiction.js: is a show's stored openingDate later than the
 * date its critics actually reviewed it? (BRO-5156)
 *
 * Why this exists
 * ---------------
 * A stored openingDate that is too LATE makes collect-review-texts.js's
 * anticipatory gate flag real first-night reviews wrongProduction
 * ('anticipatory_pre_opening_post'), so they silently drop out of the score.
 * Hercules WE 2025 held 2025-07-10 (theatremonkey) while all 26 dated reviews
 * fell on 2025-06-24..28; five real reviews were held back. Ten more shows had
 * the same shape when this was written.
 *
 * Nothing caught it because the one corrector, infer-press-night-from-reviews.js,
 * only touches UNCONFIRMED sources (date-source-confidence.js). Labels such as
 * 'ibdb' or 'theatremonkey' were often stamped after the fact by
 * one-time-backfill-opening-date-source.js from category alone, so "confirmed"
 * does not mean checked. This predicate ignores the source label and asks the
 * reviews. It only DETECTS; a person verifies press night against Playbill or a
 * dated first-night review and fixes the date with a data-edit plan.
 *
 * Siblings, and why thresholds differ:
 *  - audit-run-contamination.js class6 counts open shows in reviews.json with
 *    2+ outlets 1-14d early: a coarse corpus-drift number, not per-show triage.
 *  - infer-press-night-from-reviews.js reverse branch auto-WRITES a date, so it
 *    is limited to unconfirmed sources. This one writes nothing, so it can look
 *    at every source and needs a bigger, majority cluster instead.
 *
 * Input is the discovery layer (data/review-texts/{showId}/*.json), not
 * reviews.json: the victims are exactly the files the anticipatory gate removed
 * from reviews.json, so they are counted back in here.
 */

const fs = require('fs');
const path = require('path');
const { normalizeDate } = require('./date-utils');
const { estimatePressNight, isCleanDiscoveredReview } = require('./opening-signal');
const { isWithinPriorRun, isWithinTourLeg } = require('./wrong-production-autoclear');

const DAY_MS = 86400000;
const ANTICIPATORY_REASON = 'anticipatory_pre_opening_post';

// Reviews further than this from the stored date are another run's coverage,
// the same 90-day line infer-press-night-from-reviews.js (MAX_GAP_DAYS) draws.
const WINDOW_DAYS = 90;
// Distinct outlets, not files: the corpus holds same-outlet duplicates.
const MIN_OUTLETS = 5;
// A majority of the outlets must be early, so a Talkin' Broadway day-early post
// or one preview-week blog cannot trip it.
const MIN_EARLY_SHARE = 0.6;
// "Early" = more than the Broadway anticipatory grace before the stored date
// (content-filters.js DEFAULT_GRACE_DAYS_BEFORE_OPENING); reviews the morning
// after press night are normal.
const EARLY_DAYS = 2;

// BRO-7895: a show whose stored opening is this recent (or still ahead) has not
// had its press cluster land yet. The only dated files then are pre-opening
// noise from other productions of the same title (A Christmas Carol West End
// 2026: scanned on press night 11-24 it held 5 early outlets and 0 real
// reviews, a false card; the real reviews arrived 11-25). Scanning waits until
// the cluster has had time to arrive; a true contradiction is flagged a week
// later instead of never.
const RECENT_OPENING_GRACE_DAYS = 7;
// A first performance stored for want of a press night is not a press night yet: the real reviews come after previews.
// Matthew Bourne's Cinderella (Sadler's Wells 2026) held 12-01, scanned on 12-09 it had only the tour leg's reviews;
// critics came 12-10.
const PLACEHOLDER_GRACE_DAYS = 21;
const PLACEHOLDER_SOURCES = new Set(['whatsonstage-first-performance', 'theatricalia-first-performance', 'previews-fallback',
  'venue-first-performance', 'broadwayworld-regional-listing', 'bww-review-text:first-performance']);
/** Days after the stored opening before its reviews can be judged. */
function openingGraceDays(show) {
  return PLACEHOLDER_SOURCES.has(show && show.openingDateSource) ? PLACEHOLDER_GRACE_DAYS : RECENT_OPENING_GRACE_DAYS;
}

const ROOT = path.join(__dirname, '..', '..');
const ACK_PATH = path.join(ROOT, 'data', 'audit', 'opening-date-contradiction-ack.json');

/**
 * Day-precision publish date, or null. Month-only values ('2015-07',
 * 'March 2015') are
 * rejected before normalizeDate, which would resolve them to the 1st and
 * invent an early date. normalizeDate handles 'June 1, 2023',
 * 'December 13th, 2021' and ISO timestamps.
 */
function reviewDay(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^\d{4}-\d{2}$/.test(s) || /^[A-Za-z]+\.? \d{4}$/.test(s)) return null;
  return normalizeDate(s);
}

/**
 * Press coverage of this run: a clean discovered review, or one whose ONLY
 * problem is the anticipatory pre-opening flag (the flag a too-late stored
 * date produces; counting it is the point).
 */
function countsAsRunReview(review) {
  if (isCleanDiscoveredReview(review)) return true;
  if (!review || review.wrongProduction !== true) return false;
  if (review.wrongProductionReason !== ANTICIPATORY_REASON) return false;
  return isCleanDiscoveredReview({ ...review, wrongProduction: false });
}

function outletKey(review) {
  return review.outletId || review.outlet || review.url || null;
}

/**
 * @param {object} show shows.json row
 * @param {object[]} reviewFiles parsed review-text JSON for that show
 * @returns {null|{id, openingDate, openingDateSource, pressNight, outlets, earlyOutlets}}
 */
function findOpeningDateContradiction(show, reviewFiles, opts = {}) {
  if (!show || !show.openingDate) return null;
  const open = normalizeDate(show.openingDate);
  if (!open) return null;
  const openMs = Date.parse(open);
  const nowMs = opts.now == null ? Date.now() : +new Date(opts.now);
  if (!(nowMs - openMs >= openingGraceDays(show) * DAY_MS)) return null;

  // previewsStartDate fences off an earlier production's reviews, but not when
  // it is collapsed onto the stored opening: then it is the same wrong date
  // (Mother Russia OB 2026 stored both as 2026-03-03; previews really began
  // 02-03) and would hide the whole press cluster.
  const previews = show.previewsStartDate ? normalizeDate(show.previewsStartDate) : null;
  const previewsFloor = previews && Date.parse(previews) < openMs - EARLY_DAYS * DAY_MS
    ? previews : null;

  // Earliest in-window date per outlet.
  const byOutlet = new Map();
  for (const review of reviewFiles || []) {
    if (!countsAsRunReview(review)) continue;
    const day = reviewDay(review.publishDate || review.date);
    const key = outletKey(review);
    if (!day || !key) continue;
    if (previewsFloor && day < previewsFloor) continue;
    if (Math.abs(Date.parse(day) - openMs) > WINDOW_DAYS * DAY_MS) continue;
    if (isWithinPriorRun(day, show.priorRuns) || isWithinTourLeg(day, show.tourLegs)) continue;
    const prev = byOutlet.get(key);
    if (!prev || day < prev) byOutlet.set(key, day);
  }

  const days = [...byOutlet.values()];
  if (days.length < MIN_OUTLETS) return null;
  const earlyCutoff = new Date(openMs - EARLY_DAYS * DAY_MS).toISOString().slice(0, 10);
  const early = days.filter((d) => d < earlyCutoff).length;
  if (early / days.length < MIN_EARLY_SHARE) return null;
  const pressNight = estimatePressNight(days);
  if (!pressNight || pressNight >= earlyCutoff) return null;

  return {
    id: show.id,
    openingDate: open,
    openingDateSource: show.openingDateSource || null,
    pressNight,
    outlets: days.length,
    earlyOutlets: early,
  };
}

// BRO-7895: enough early outlets to correct the date without a person. Silver Manhattan (3 of 5 early, critics invited
// during previews) had the right date, so the scan's 60% is not enough to write on.
const CORRECTION_MIN_EARLY_SHARE = 0.8;

/**
 * The opening date the reviews prove, whatever label the stored date carries, or null. The regional reconcile and the
 * press-night inference only touch labels known to be estimates, so a wrong date from a listing that counts as confirmed
 * (Da Vinci's Laundry 2025: WhatsOnStage said 10-15, ten of ten outlets reviewed 10-08 to 10-10) waited for a person.
 * Needs a real previews date: it shows the early reviews belong to this run, not to a transfer or a tour leg
 * (Mr Foote's Other Leg 2015: the September reviews were Hampstead's).
 * @param {object} show
 * @param {object[]} rows this show's reviews (reviews.json rows or review-text files)
 * @returns {null|{openingDate:string, gapDays:number}}
 */
function strongOpeningCorrection(show, rows, { acks = [], now } = {}) {
  if (!show || show.humanCorrectedOpeningDate) return null;
  const previews = show.previewsStartDate ? normalizeDate(show.previewsStartDate) : null;
  const finding = findOpeningDateContradiction(show, rows, { now });
  if (!finding || isAcked(finding, acks) || isSettledAsRight(show, finding)) return null;
  if (finding.earlyOutlets / finding.outlets < CORRECTION_MIN_EARLY_SHARE) return null;
  const { pressNight, openingDate } = finding;
  // Within EARLY_DAYS the scan ignores the previews date, so it proves nothing about whose reviews these are.
  if (!previews || Date.parse(previews) >= Date.parse(openingDate) - EARLY_DAYS * DAY_MS || pressNight < previews) return null;
  return { openingDate: pressNight, gapDays: Math.round((Date.parse(openingDate) - Date.parse(pressNight)) / DAY_MS) };
}

/**
 * BRO-7895: a stored date that is itself a review's publish date (SEEDED_SOURCES) is only an upper bound, so when this scan
 * disproves it, the scan's own evidence moves it: no previews date or listing is needed to overrule. Rows must be the
 * review-text files. reviews.json cannot show the case: rebuild drops regional reviews dated 14+ days before the stored
 * opening, so a seed further out than that hid the very reviews that prove it late (frozen-marriott-regional-2026,
 * spend-spend-spend-royal-exchange-regional-2024, little-shop-of-horrors-crucible-regional-2025).
 * A returning run is left alone: its earlier reviews can form the same cluster. An earlier run or a transfer nobody
 * recorded can too, so this is regional only and 2+ of the early outlets must name this venue in what they wrote.
 * @returns {null|{openingDate:string, gapDays:number}}
 */
function seededOpeningCorrection(show, reviewFiles, { acks = [], now } = {}) {
  const { SEEDED_SOURCES } = require('./uk-regional-opening-date');
  if (!show || show.humanCorrectedOpeningDate || !SEEDED_SOURCES.has(show.openingDateSource)) return null;
  if (show.category !== 'regional') return null;
  if (Array.isArray(show.priorRuns) ? show.priorRuns.length : show.priorRuns) return null;
  const finding = findOpeningDateContradiction(show, reviewFiles, { now });
  if (!finding || isAcked(finding, acks) || isSettledAsRight(show, finding)) return null;
  const { pressNight, openingDate } = finding;
  const previews = show.previewsStartDate ? normalizeDate(show.previewsStartDate) : null;
  if (previews && pressNight < previews) return null; // opening before the first preview fails validate-data
  const earlyCutoff = new Date(Date.parse(openingDate) - EARLY_DAYS * DAY_MS).toISOString().slice(0, 10);
  // Critics drop the town from the house's name ("Marriott Theatre" for "Marriott Lincolnshire Theatre, Lincolnshire").
  const [house, town] = String(show.venue || '').split(',').map((p) => p.trim());
  const short = town && house.includes(` ${town}`) ? house.replace(` ${town}`, '') : null;
  const here = new Set();
  for (const review of reviewFiles || []) {
    if (!countsAsRunReview(review)) continue;
    const day = reviewDay(review.publishDate || review.date);
    const key = outletKey(review);
    if (!key || !day || day >= earlyCutoff || day < pressNight) continue;
    if (namesVenue(show, review.fullText) || (short && namesHouse(short, review.fullText))) here.add(key);
  }
  if (here.size < 2) return null;
  return { openingDate: pressNight, gapDays: Math.round((Date.parse(openingDate) - Date.parse(pressNight)) / DAY_MS) };
}

/** The model check (settle-opening-dates.js) read what the critics wrote and named the stored night, new or unchanged. */
function isSettledAsRight(show, finding) {
  const c = show && show.openingDateCheck;
  return !!(c && ['confirmed', 'moved'].includes(c.result) && c.value === finding.openingDate);
}

// BRO-7895: the daily health check runs about six hours before the daily correction, and the model check runs Mondays and
// Thursdays, so every newly collected contradiction became a card before anything had a chance to fix it (Merrily We Roll
// Along DC 2026: carded in the morning, corrected the same day). A finding younger than this is still being worked on.
// Past it the row warns whatever the reason, so a corrector that stopped running is still reported.
const SETTLING_DAYS = 5;

/**
 * When a review last became able to count, in ms (null when nothing says). A review can sit hidden for months and be
 * released later (BRO-10365: collected Oct 29, released Dec 30), so the day we first saw it is not enough. Only
 * events that change whether it counts: a rescore or a fix to the critic's name must not restart the wait.
 */
const RELEASE_FIELDS = new Set(['wrongProduction', 'wrongShow', 'isNonReview', 'wrongAttribution', 'duplicateOf', 'rejectionReason', 'showNotMentioned',
  'isSyndicatedDuplicate', 'crossOutletDuplicate', 'showId', 'publishDate']);
function liveSince(file) {
  if (!file) return null;
  const fixes = (Array.isArray(file.approvedFixes) ? file.approvedFixes : []).filter((f) => f && RELEASE_FIELDS.has(f.field)).map((f) => f.at);
  const days = [file.firstSeenAt, file.addedAt, file.wrongProductionAutoClearedAt, file.rejectionAutoClearedAt, file.reroutedAt,
    ...fixes].map((at) => Date.parse(at || '')).filter(Number.isFinite);
  return days.length ? Math.max(...days) : null;
}

/** Is this finding too new for the automatic corrections to have had their turn? Missing timestamps count as old. */
function isSettling(show, reviewFiles, opts = {}) {
  const nowMs = opts.now == null ? Date.now() : +new Date(opts.now);
  const cutoff = nowMs - SETTLING_DAYS * DAY_MS;
  const seenLately = (at) => Date.parse(at || '') > cutoff;
  if (Date.parse(normalizeDate(show.openingDate)) + openingGraceDays(show) * DAY_MS > cutoff) return true;
  if (seenLately(show.discoveredAt)) return true;
  return !findOpeningDateContradiction(show, (reviewFiles || []).filter((f) => !(liveSince(f) > cutoff)), opts);
}

// BRO-8955: the mirror case. A stored date that is too EARLY (the previews start
// copied into openingDate) makes the opening-night watcher fire on the wrong
// night. Bigfoot Ripped My Dog In Half (SoHo Playhouse) stored 2026-11-20 (= its
// previewsStartDate, no openingDateSource) while every dated review landed
// 2026-12-02 or later (BRO-8948). Detect-only and advisory: many shows
// legitimately open on their first performance (one-night events, no press
// night), so this needs 2+ outlets whose earliest review is 5+ days later.
const TOO_EARLY_GAP_DAYS = 5;
const TOO_EARLY_MIN_OUTLETS = 2;
// BRO-9125: a sourced press night that was later postponed (Imitation of Life
// 2026: stored 2026-12-03 from Playbill, opened 2026-12-09, all 8 reviews on
// 12-09). A sourced date needs a stronger shape than a previews-copied one:
// 4+ outlets whose first reviews form one tight press-night cluster.
const POSTPONED_MIN_OUTLETS = 4;
const POSTPONED_CLUSTER_DAYS = 2;
const POSTPONED_CLUSTER_SHARE = 0.75;

// One preview-week blog is not the start of the reviews: High School Musical 2026 had 1 of 28 outlets a week before press
// night, and that one hid a stored date seven days early and vetoed the night its own reviews state (BRO-10192).
const RUN_START_SHARE = 0.2;

/** The day by which a fifth of the outlets had reviewed (with up to five outlets: the first review). */
function reviewsBegan(items) {
  const byOutlet = new Map();
  for (const { date, outlet } of items || []) if (date && outlet && !(byOutlet.get(outlet) <= date)) byOutlet.set(outlet, date);
  const days = [...byOutlet.values()].sort();
  return days[Math.max(1, Math.ceil(days.length * RUN_START_SHARE)) - 1] || null;
}

/**
 * The review day an opening night is measured against. An early write-up is set aside only when the first performance is
 * on record and earlier still: otherwise ingest would hold that review back as a pre-opening post once the opening moves later.
 */
function anchorReview(show, items) {
  const first = (items || []).map((i) => i.date).sort()[0] || null;
  return first && show.previewsStartDate && first >= show.previewsStartDate ? reviewsBegan(items) : first;
}

/**
 * Stored openingDate equals previewsStartDate (or has no openingDateSource) while
 * reviews from 2+ distinct outlets all begin TOO_EARLY_GAP_DAYS+ after it
 * (reviewsBegan). Mirror of findOpeningDateContradiction (that one: too LATE).
 * @returns {null|{id, openingDate, openingDateSource, reason, firstReview, outlets, gapDays}}
 */
function findOpeningDateTooEarly(show, reviewFiles, opts = {}) {
  if (!show || !show.openingDate || show.humanCorrectedOpeningDate) return null;
  const open = normalizeDate(show.openingDate);
  if (!open) return null;
  const openMs = Date.parse(open);
  const nowMs = opts.now == null ? Date.now() : +new Date(opts.now);
  // Same wait as the too-late scan (BRO-7895): the press cluster needs time to land.
  if (!(nowMs - openMs >= RECENT_OPENING_GRACE_DAYS * DAY_MS)) return null;

  // Suspect only when the date looks copied from the previews start: equal to it,
  // or unlabelled with no previews date to tell them apart. An unlabelled date
  // that differs from a real previews start is a normal press night.
  const previews = show.previewsStartDate ? normalizeDate(show.previewsStartDate) : null;
  const sameAsPreviews = !!previews && previews === open;
  const noSource = !show.openingDateSource && !previews;
  const sourced = !sameAsPreviews && !noSource;

  const byOutlet = new Map();
  for (const review of reviewFiles || []) {
    if (!countsAsRunReview(review)) continue;
    const day = reviewDay(review.publishDate || review.date);
    const key = outletKey(review);
    if (!day || !key) continue;
    if (Date.parse(day) > nowMs) continue; // a future-dated "review" is not evidence
    if (Math.abs(Date.parse(day) - openMs) > WINDOW_DAYS * DAY_MS) continue;
    if (isWithinPriorRun(day, show.priorRuns) || isWithinTourLeg(day, show.tourLegs)) continue;
    const prev = byOutlet.get(key);
    if (!prev || day < prev) byOutlet.set(key, day);
  }

  const days = [...byOutlet.values()].sort();
  if (days.length < (sourced ? POSTPONED_MIN_OUTLETS : TOO_EARLY_MIN_OUTLETS)) return null;
  // A sourced date stands on one earlier review; a copied one does not.
  const firstReview = sourced ? days[0] : reviewsBegan([...byOutlet].map(([outlet, date]) => ({ outlet, date })));
  const gapDays = Math.round((Date.parse(firstReview) - openMs) / DAY_MS);
  if (gapDays < TOO_EARLY_GAP_DAYS) return null;
  if (sourced) {
    const firstMs = Date.parse(firstReview);
    const inCluster = days.filter((d) => Date.parse(d) - firstMs <= POSTPONED_CLUSTER_DAYS * DAY_MS).length;
    if (inCluster < POSTPONED_MIN_OUTLETS || inCluster / days.length < POSTPONED_CLUSTER_SHARE) return null;
  }

  return {
    id: show.id,
    openingDate: open,
    openingDateSource: show.openingDateSource || null,
    kind: 'too-early',
    reason: sameAsPreviews ? 'previews-start' : (noSource ? 'no-source' : (show.openingDateSource ? 'postponed' : 'unlabelled-cluster')),
    firstReview,
    outlets: days.length,
    gapDays,
  };
}

// BRO-10089: small regional runs rarely reach MIN_OUTLETS. Two critics who name the venue and wrote more than three
// days before the stored opening, with no preview period to explain it, show the date is late.
const NAMED_VENUE_MIN_OUTLETS = 2;
const NAMED_VENUE_EARLY_DAYS = 3;

const normText = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
/** Does the text name the show's venue? "Royal Exchange Theatre, Manchester" matches "at the Royal Exchange". */
function namesVenue(show, text) {
  return namesHouse(show && show.venue, text);
}

function namesHouse(name, text) {
  const venue = normText(String(name || '').split(',')[0]).replace(/^the /, '').replace(/ (theatre|theater|playhouse)$/, '');
  // Whole words: "Hope Theatre" is not "hopes", "Court" is not "courtroom".
  if (venue.length <= 3 || !` ${normText(text)} `.includes(` ${venue} `)) return false;
  // One ordinary word ("I hope it returns") must be used as the house's name; textNamesVenue holds that rule.
  return venue.includes(' ') || require('./content-filters').textNamesVenue(text, name);
}

/**
 * Two or more outlets reviewed this run at this venue more than NAMED_VENUE_EARLY_DAYS before the stored opening.
 * @returns {null|{id, openingDate, openingDateSource, kind, pressNight, outlets}}
 */
function findReviewsBeforeOpening(show, reviewFiles) {
  const open = show && show.openingDate ? normalizeDate(show.openingDate) : null;
  if (!open) return null;
  const openMs = Date.parse(open);
  const previews = show.previewsStartDate ? normalizeDate(show.previewsStartDate) : null;
  const days = new Map();
  for (const review of reviewFiles || []) {
    if (!countsAsRunReview(review)) continue;
    const day = reviewDay(review.publishDate || review.date);
    const key = outletKey(review);
    if (!day || !key) continue;
    const early = (openMs - Date.parse(day)) / DAY_MS;
    if (early <= NAMED_VENUE_EARLY_DAYS || early > WINDOW_DAYS) continue;
    // A write-up from the preview period does not contradict the press night after it.
    if (previews && previews < open && day >= previews) continue;
    if (isWithinPriorRun(day, show.priorRuns) || isWithinTourLeg(day, show.tourLegs)) continue;
    if (!namesVenue(show, review.fullText)) continue;
    if (!days.has(key) || day < days.get(key)) days.set(key, day);
  }
  if (days.size < NAMED_VENUE_MIN_OUTLETS) return null;
  return { id: show.id, openingDate: open, openingDateSource: show.openingDateSource || null, kind: 'before-opening', pressNight: [...days.values()].sort()[0], outlets: days.size };
}

/** Scan every show for reviews before the opening. Returns { flagged, acked }. */
function scanReviewsBeforeOpening(shows, reviewTextsDir, acks) {
  const flagged = [];
  const acked = [];
  for (const show of shows || []) {
    if (!show || !show.openingDate) continue;
    const finding = findReviewsBeforeOpening(show, readShowReviewFiles(reviewTextsDir, show.id));
    if (finding) (isAcked(finding, acks) ? acked : flagged).push(finding);
  }
  return { flagged, acked };
}

/** Scan every show for the too-early shape. Returns { flagged, acked }. */
function scanOpeningDateTooEarly(shows, reviewTextsDir, acks, opts = {}) {
  const flagged = [];
  const acked = [];
  for (const show of shows || []) {
    if (!show || !show.openingDate) continue;
    const finding = findOpeningDateTooEarly(show, readShowReviewFiles(reviewTextsDir, show.id), opts);
    if (!finding) continue;
    (isAcked(finding, acks) ? acked : flagged).push(finding);
  }
  return { flagged, acked };
}

/** @returns {Array<{id, openingDate, ackedAt, note}>} */
function loadAcks(ackPath = ACK_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ackPath, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
  } catch { /* missing/corrupt: nothing acked */ }
  return [];
}

/**
 * An ack covers one (show, stored date) pair: if the date is later edited the
 * show is re-checked, so an ack can never hide a different wrong date.
 */
function ackKind(x) { return x && ['too-early', 'before-opening'].includes(x.kind) ? x.kind : 'too-late'; }

// BRO-8955: acks are per finding kind, so acking an advisory too-early show can
// never hide a later too-late finding for the same id and date (or the reverse).
function isAcked(finding, acks) {
  return (acks || []).some((a) => a && a.id === finding.id && a.openingDate === finding.openingDate && ackKind(a) === ackKind(finding));
}

function addAck(acks, finding, note, nowIso) {
  const kept = (acks || []).filter((a) => a && !(a.id === finding.id && ackKind(a) === ackKind(finding)));
  const row = { id: finding.id, openingDate: finding.openingDate, ackedAt: nowIso, note: note || '' };
  if (ackKind(finding) !== 'too-late') row.kind = ackKind(finding);
  kept.push(row);
  return kept;
}

/** Parsed review-text files for one show directory ([] when absent). */
function readShowReviewFiles(reviewTextsDir, showId) {
  const dir = path.join(reviewTextsDir, showId);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json') || name.startsWith('_')) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))); } catch { /* skip unreadable */ }
  }
  return out;
}

/**
 * Scan every show. Returns { flagged, acked, settling } (acked kept for visibility). settling is filled only with
 * opts.splitSettling (the health row): findings the automatic corrections have not had time to reach yet (isSettling).
 */
function scanOpeningDateContradictions(shows, reviewTextsDir, acks, opts = {}) {
  const flagged = [];
  const acked = [];
  const settling = [];
  for (const show of shows || []) {
    if (!show || !show.openingDate) continue;
    const files = readShowReviewFiles(reviewTextsDir, show.id);
    const finding = findOpeningDateContradiction(show, files, opts);
    if (!finding) continue;
    if (isAcked(finding, acks) || isSettledAsRight(show, finding)) acked.push(finding);
    else if (opts.splitSettling && isSettling(show, files, opts)) settling.push(finding);
    else flagged.push(finding);
  }
  return { flagged, acked, settling };
}

module.exports = {
  ACK_PATH,
  WINDOW_DAYS,
  MIN_OUTLETS,
  MIN_EARLY_SHARE,
  EARLY_DAYS,
  RECENT_OPENING_GRACE_DAYS,
  PLACEHOLDER_GRACE_DAYS,
  PLACEHOLDER_SOURCES,
  SETTLING_DAYS,
  strongOpeningCorrection,
  seededOpeningCorrection,
  isSettling,
  liveSince,
  reviewDay,
  countsAsRunReview,
  findOpeningDateContradiction,
  TOO_EARLY_GAP_DAYS,
  TOO_EARLY_MIN_OUTLETS,
  POSTPONED_MIN_OUTLETS,
  findOpeningDateTooEarly,
  reviewsBegan,
  anchorReview,
  scanOpeningDateTooEarly,
  loadAcks,
  isAcked,
  addAck,
  readShowReviewFiles,
  scanOpeningDateContradictions,
  namesVenue,
  findReviewsBeforeOpening,
  scanReviewsBeforeOpening,
};
