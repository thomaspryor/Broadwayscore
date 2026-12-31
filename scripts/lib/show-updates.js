/**
 * show-updates.js (BRO-9318)
 *
 * What counts as news for the weekly "show updates" email (followed shows +
 * Want to See shows). Pure: no I/O. detect-show-changes.js builds the state
 * and calls these; send-follow-notifications.js groups the result per reader.
 *
 * Triggers are Tom's list (Dec 14 2026):
 *   - any newly published critic review (names the outlets)
 *   - the critic score's whole number changes (the number the site shows)
 *   - the audience letter grade changes (or a show gets its first grade)
 *   - previews start, opening night
 *   - the last two weeks before a show closes (once per closing date)
 *   - award nominations and wins
 *   - a lottery or rush is added
 *   - closing announced / extended / shortened (show-change-diff.js)
 * Not news on their own: creative-team edits, opening-date edits, recoupment.
 */

'use strict';

const crypto = require('crypto');

const FINAL_WEEKS_DAYS = 14;
// A show closing in the next couple of days is too late to act on from a weekly email.
const FINAL_WEEKS_MIN_DAYS = 3;
const MAX_OUTLETS_NAMED = 3;

// A review is new when it was published since the last email, give or take the
// week it can take to reach us. Same idea as the app's critic alerts
// (follow-critics.js): the publish date decides, never the day we found it.
const REVIEW_CATCH_UP_DAYS = 7;
const DEFAULT_REVIEW_AGE_DAYS = 14; // no record of when the last email's data was read
// A critic score move is news only with a review this recent behind it (Tom, Dec 14).
const SCORE_NEWS_REVIEW_DAYS = 45;
// One email a week. Shorter than a week so a late send never eats the next Thursday.
const MIN_DAYS_BETWEEN_SENDS = 4;

// awards.json key -> how a reader says it. Tony and Pulitzer first.
const AWARD_BODIES = [
  ['tony', 'Tony Award'],
  ['olivier', 'Olivier Award'],
  ['dramadesk', 'Drama Desk Award'],
  ['outerCriticsCircle', 'Outer Critics Circle Award'],
  ['dramaLeague', 'Drama League Award'],
  ['lortel', 'Lortel Award'],
  ['obie', 'Obie Award'],
  ['nyDramaCritics', 'NY Drama Critics Circle Award'],
  ['criticsCircle', 'Critics Circle Award'],
  ['eveningStandard', 'Evening Standard Award'],
  ['whatsOnStage', 'WhatsOnStage Award'],
  ['oba', 'OBA Award'],
  ['pulitzer', 'Pulitzer Prize'],
];

const GRADE_BANDS = [
  [90, 'A+'], [88, 'A'], [83, 'A-'], [78, 'B+'], [73, 'B'], [68, 'B-'],
  [63, 'C+'], [58, 'C'], [53, 'C-'], [48, 'D'],
];

/** Letter grade for a combined audience score (mirror of src/lib/audience-grade-utils.ts). */
function audienceLetter(score) {
  if (score == null || !Number.isFinite(score)) return null;
  for (const [min, g] of GRADE_BANDS) if (score >= min) return g;
  return 'F';
}

/** Short stable key for one review, so the next run can tell which reviews are new. */
function reviewKey(r) {
  const raw = `${r.outletId || r.outlet || ''}|${(r.criticName || '').toLowerCase().trim()}`;
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

const TRACKING_PARAM_RE = /^(utm_\w+|srsltid|fbclid|gclid|mc_\w+|src|ref|r|showWelcomeOnShare)$/i;

/** Short stable key for a review's link, or null. Survives a corrected critic name. */
function reviewUrlKey(r) {
  if (!r.url) return null;
  let u;
  try { u = new URL(r.url); } catch { return null; }
  const query = [...u.searchParams].filter(([k]) => !TRACKING_PARAM_RE.test(k)).map(([k, v]) => `${k}=${v}`).join('&');
  const raw = `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${query ? `?${query}` : ''}`.toLowerCase();
  return crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
}

/** Sorted, de-duplicated reviewKeys + reviewUrls of one show's reviews, to store in its state. */
function reviewIdentity(reviews) {
  const uniq = list => [...new Set(list.filter(Boolean))].sort();
  return { reviewKeys: uniq(reviews.map(reviewKey)), reviewUrls: uniq(reviews.map(reviewUrlKey)) };
}

/**
 * Which of a show's reviews are news.
 *   fresh:  not on the page last time, and published since the last email
 *           (plus REVIEW_CATCH_UP_DAYS). These are named in the email.
 *   recent: not on the page last time, published within SCORE_NEWS_REVIEW_DAYS.
 *           Enough to explain a critic score move, too old to call new.
 * "On the page last time" means its outlet + critic OR its link was there. The
 * critic name alone is not enough: on Dec 30 2026, 57 of the 160 reviews the
 * email called new were already on the page and had only had a missing critic
 * name filled in (BRO-10354). A review with no date cannot be called new
 * either: that email also announced a 2012 Matilda review. A last state with
 * no links stored cannot tell a renamed review from a new one, so it reports none.
 */
function newlyPublishedReviews(reviews, prev, { prevAt = null, now = new Date() } = {}) {
  if (!prev || !prev.reviewKeys || !prev.reviewUrls) return { fresh: [], recent: [] };
  const keys = new Set(prev.reviewKeys);
  const urls = new Set(prev.reviewUrls);
  const day = ms => new Date(ms).toISOString().slice(0, 10);
  const last = prevAt ? Date.parse(prevAt) : NaN;
  const freshFrom = day(Number.isFinite(last) ? last - REVIEW_CATCH_UP_DAYS * 86400000 : now.getTime() - DEFAULT_REVIEW_AGE_DAYS * 86400000);
  const recentFrom = day(now.getTime() - SCORE_NEWS_REVIEW_DAYS * 86400000);
  const latest = day(now.getTime() + 86400000); // a day of slack for London and Sydney
  const taken = new Set();
  const newestFirst = [...(reviews || [])].sort((a, b) => String(b.publishDate || '').localeCompare(String(a.publishDate || '')));
  const recent = newestFirst.filter(r => {
    if (!r.publishDate || r.publishDate < recentFrom || r.publishDate > latest) return false;
    const key = reviewKey(r);
    if (keys.has(key) || urls.has(reviewUrlKey(r)) || taken.has(key)) return false;
    taken.add(key);
    return true;
  });
  return { fresh: recent.filter(r => r.publishDate >= freshFrom), recent };
}

/**
 * What a run may do, given the last send. One email a week: the Dec 30 2026
 * email went out on a Wednesday because the job that replaces dropped
 * schedules was given an out-of-date run list, and Thursday's would have
 * followed a day later (BRO-10354).
 *   'run'    detect this week's news and send it
 *   'retry'  the last send stopped part-way: finish it from its checkpoint,
 *            without detecting again (that would reword items already sent)
 *   'wait'   the last send finished too recently: do nothing
 */
function sendGate(digest, checkpoint, now = new Date()) {
  const unfinished = !!(checkpoint && (checkpoint.sent || []).length);
  // The checkpoint's time covers a run that died before it could save the digest.
  const times = [digest && digest.lastSentAt, unfinished && checkpoint.timestamp].map(t => Date.parse(t || '')).filter(Number.isFinite);
  if (!times.length || now.getTime() - Math.max(...times) >= MIN_DAYS_BETWEEN_SENDS * 86400000) return 'run';
  return unfinished ? 'retry' : 'wait';
}

/**
 * Record a send in the digest (mutates): news leaves only for shows whose every
 * reader got it, and any email that went out starts the week, even if another
 * failed. Returns { delivered: [showId], allDelivered }.
 */
function recordSend(digest, { readersPerShow, sentPerShow, alreadyHad = [], sentCount, now = new Date() }) {
  const got = id => (sentPerShow[id] || 0) >= readersPerShow[id];
  const delivered = Object.keys(readersPerShow).filter(got);
  // Shows every reader already got on an earlier, partial run.
  for (const id of new Set(alreadyHad)) if (!readersPerShow[id]) delivered.push(id);
  for (const id of delivered) delete digest.changes[id];
  if (sentCount) digest.lastSentAt = now.toISOString();
  return { delivered, allDelivered: Object.keys(readersPerShow).every(got) };
}

/** Year an award season ends: "2025-26" -> 2026, a Pulitzer's 2026 -> 2026. */
function awardSeasonEnd(c) {
  const m = /^(\d{4})(-\d{2})?$/.exec(String(c.season || c.year || ''));
  return m ? Number(m[1]) + (m[2] ? 1 : 0) : null;
}

// Held after the season they are filed under: the Evening Standard Awards in
// November or December (2025's are stored as 2024-25), the Obies as late as the
// following winter. These stay news until the end of the next February.
const LATE_CEREMONIES = new Set(['eveningStandard', 'obie']);

/**
 * Is a changed award count news? Only during its season, or until the end of
 * the August after it (LATE_CEREMONIES: the February after that). awards.json is also corrected for past years, and those
 * corrections are not news: on Dec 30 2026 followers were about to be told
 * Hamilton had "Won 7 Olivier Awards" (2018), one of 61 such lines (BRO-10296).
 * No season on record means we cannot say it is new, so it is not sent.
 */
function isRecentAward(key, seasonEnd, now) {
  if (!Number.isInteger(seasonEnd)) return false;
  const until = LATE_CEREMONIES.has(key) ? Date.UTC(seasonEnd + 1, 2, 1) : Date.UTC(seasonEnd, 8, 1);
  return now.getTime() < until;
}

/**
 * { [awardKey]: { n, t, w: wins, y: season end year } } for one awards.json show entry.
 * n counts categories for most bodies. t counts nominees (two actors in one category
 * is 2), the total the show page prints (nominationCount), so t is what a reader is told.
 */
function awardCounts(entry) {
  const out = {};
  if (!entry) return out;
  for (const [key] of AWARD_BODIES) {
    const c = entry[key];
    if (!c) continue;
    const w = Array.isArray(c.wins) ? c.wins.length : 0;
    const n = key === 'pulitzer'
      ? w + (Array.isArray(c.finalist) ? c.finalist.length : 0)
      : (typeof c.nominations === 'number' ? c.nominations : (c.nominatedFor || []).length);
    if (n || w) out[key] = { n: Math.max(n, w), t: Math.max(n, w, c.nominationCount || 0, (c.nominatedFor || []).length), w, y: awardSeasonEnd(c) };
  }
  return out;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function listNames(names, total) {
  const shown = names.slice(0, MAX_OUTLETS_NAMED);
  const rest = total - shown.length;
  if (!shown.length) return '';
  if (rest > 0) return `${shown.join(', ')} and ${rest} more`;
  if (shown.length === 1) return shown[0];
  return `${shown.slice(0, -1).join(', ')} and ${shown[shown.length - 1]}`;
}

function newReviewsMessage(count, outlets) {
  const names = listNames(outlets || [], count);
  return names ? `${plural(count, 'new critic review')}: ${names}` : `${plural(count, 'new critic review')}`;
}

function formatDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

function daysUntil(iso, now) {
  const today = new Date(now.toISOString().slice(0, 10) + 'T12:00:00Z');
  return Math.round((new Date(`${iso}T12:00:00Z`) - today) / 86400000);
}

const GRADE_FLOORS = Object.fromEntries(GRADE_BANDS.map(([min, g]) => [g, min]));
GRADE_FLOORS.F = 0;
const GRADE_ORDER = ['F', 'D', 'C-', 'C', 'C+', 'B-', 'B', 'B+', 'A-', 'A', 'A+'];
const GRADE_MARGIN = 1;      // must clear the boundary by a full point
const GRADE_MAX_JUMP = 15;   // a bigger weekly swing must hold to the next run

/**
 * Which audience grade to report, given the last reported one.
 * prev.audienceGrade is the grade readers were last told (or the first one
 * seen); cur.audienceGrade is today's raw grade from cur.audienceScore.
 * - flicker: the score must sit GRADE_MARGIN inside the new band;
 * - big swing (> GRADE_MAX_JUMP from the score at the last reported grade):
 *   held as pending, reported only if the same grade is still there next run;
 * - untrusted data or fewer audience reviews than last time: no change.
 * Returns { grade, scoreAt, pending, changed, from } to store / report.
 */
function acceptAudienceGrade(prev, cur) {
  const keep = { grade: prev.audienceGrade ?? null, scoreAt: prev.audienceGradeScore ?? prev.audienceScore ?? null, pending: null, changed: false, from: null };
  // A baseline written before BRO-9318 has no audienceGrade key: adopt today's, no news.
  if (!Object.prototype.hasOwnProperty.call(prev, 'audienceGrade')) {
    return { ...keep, grade: cur.audienceGrade || null, scoreAt: cur.audienceScore ?? null };
  }
  const next = cur.audienceGrade;
  const score = cur.audienceScore;
  if (score == null || !next) return keep;
  // Same grade: follow the score, so slow drift is not later mistaken for a jump.
  if (next === keep.grade) return { ...keep, scoreAt: score };
  if (cur.audienceTrusted === false) return keep;
  if (prev.audienceReviews != null && cur.audienceReviews != null && cur.audienceReviews < prev.audienceReviews) return keep;
  if (keep.grade) {
    const up = GRADE_ORDER.indexOf(next) > GRADE_ORDER.indexOf(keep.grade);
    const floor = GRADE_FLOORS[next];
    const ceiling = GRADE_FLOORS[GRADE_ORDER[GRADE_ORDER.indexOf(next) + 1]];
    if (up && score < floor + GRADE_MARGIN) return keep;
    if (!up && ceiling != null && score > ceiling - GRADE_MARGIN) return keep;
    if (keep.scoreAt != null && Math.abs(score - keep.scoreAt) > GRADE_MAX_JUMP) {
      const held = prev.audiencePending && prev.audiencePending.grade === next;
      if (!held) return { ...keep, pending: { grade: next, score } };
    }
  }
  return { grade: next, scoreAt: score, pending: null, changed: true, from: keep.grade };
}

/**
 * New news for one show, comparing this run's state with the last one.
 * prev/cur fields: status, reviewCount, reviewKeys, reviewUrls, criticRounded,
 * audienceGrade, audienceTrusted, closingDate, finalWeeksFor, awards.
 * ctx.newReviews() -> { fresh, recent } (newlyPublishedReviews), most important outlets first.
 * Returns { changes: [...], finalWeeksFor } (finalWeeksFor to store in state).
 */
function diffShowUpdates(prev, cur, ctx = {}) {
  const now = ctx.now || new Date();
  const changes = [];
  let finalWeeksFor = prev.finalWeeksFor || null;

  if (prev.status !== cur.status && cur.status === 'previews' && (prev.status === 'upcoming' || prev.status === 'announced')) {
    changes.push({ type: 'previews-start', message: 'Previews have started' });
  }

  // Any newly published review. See newlyPublishedReviews for what counts.
  const found = !ctx.openingNight && ctx.newReviews ? ctx.newReviews() : { fresh: [], recent: [] };
  if (found.fresh.length) {
    const outlets = [...new Set(found.fresh.map(r => r.outlet).filter(Boolean))];
    changes.push({ type: 'new-reviews', count: found.fresh.length, outlets, message: newReviewsMessage(found.fresh.length, outlets) });
  }

  // Critic score: the whole number the site shows.
  if (cur.criticRounded != null && prev.criticRounded != null && cur.criticRounded !== prev.criticRounded && !ctx.openingNight) {
    changes.push({
      type: 'score-change', from: prev.criticRounded, to: cur.criticRounded, recentReview: found.recent.length > 0,
      message: `Critic score ${cur.criticRounded > prev.criticRounded ? 'up' : 'down'} from ${prev.criticRounded} to ${cur.criticRounded}`,
    });
  }

  // Audience letter grade, with two guards (BRO-9318 backtest: ~5 shows a
  // week flicker across a boundary by under a point, and some "move" 20-60
  // points in a week from source churn). See acceptAudienceGrade().
  const aud = acceptAudienceGrade(prev, cur);
  if (aud.changed) {
    changes.push(aud.from
      ? { type: 'audience-grade', from: aud.from, to: aud.grade, message: `Audience grade went from ${aud.from} to ${aud.grade}` }
      : { type: 'audience-grade', from: null, to: aud.grade, message: `Audience grade is in: ${aud.grade}` });
  }

  // Last two weeks, once per closing date.
  if (cur.closingDate && cur.status !== 'closed') {
    const d = daysUntil(cur.closingDate, now);
    if (d >= FINAL_WEEKS_MIN_DAYS && d <= FINAL_WEEKS_DAYS && finalWeeksFor !== cur.closingDate) {
      changes.push({ type: 'final-weeks', closingDate: cur.closingDate, message: `Final two weeks: last performance ${formatDay(cur.closingDate)}` });
      finalWeeksFor = cur.closingDate;
    }
  }

  // Awards: more nominations or more wins for a body, from a recent ceremony.
  if (prev.awards) {
    for (const [key, label] of AWARD_BODIES) {
      const c = (cur.awards || {})[key];
      if (!c || !isRecentAward(key, c.y, now)) continue;
      const p = prev.awards[key] || { n: 0, w: 0 };
      const total = c.t ?? c.n;
      if (c.w > p.w) {
        changes.push({ type: `award-win:${key}`, body: key, count: c.w, message: `Won ${plural(c.w, label)}` });
      } else if (p.t === undefined ? c.n > p.n : total > p.t) {
        // A snapshot from before t existed can only be compared on n: a new way of counting is not news.
        changes.push({ type: `award-nom:${key}`, body: key, count: total, message: `Nominated for ${plural(total, label)}` });
      }
    }
  }

  return { changes, finalWeeksFor, audience: { audienceGrade: aud.grade, audienceGradeScore: aud.scoreAt, audiencePending: aud.pending } };
}

/**
 * Fold a newly detected change into a pending one of the same type, so a reader
 * who gets this week's email sees one line per kind of news ("score 70 to 74",
 * not two lines). Returns the merged change, or null when it cancels out.
 */
function mergeSameType(pending, fresh) {
  if (!pending) return fresh;
  if (fresh.type === 'new-reviews') {
    const count = (pending.count || 0) + (fresh.count || 0);
    const outlets = [...(pending.outlets || []), ...(fresh.outlets || []).filter(o => !(pending.outlets || []).includes(o))];
    return { ...fresh, count, outlets, message: newReviewsMessage(count, outlets), detectedAt: pending.detectedAt || fresh.detectedAt };
  }
  if (fresh.type === 'score-change') {
    // A pending line from before BRO-9318 has no whole-number `from`.
    if (typeof pending.from !== 'number') return fresh;
    if (pending.from === fresh.to) return null;
    const recentReview = !!(pending.recentReview || fresh.recentReview);
    return { ...fresh, recentReview, from: pending.from, message: `Critic score ${fresh.to > pending.from ? 'up' : 'down'} from ${pending.from} to ${fresh.to}`, detectedAt: pending.detectedAt || fresh.detectedAt };
  }
  if (fresh.type === 'audience-grade') {
    if (pending.from && pending.from === fresh.to) return null;
    const message = pending.from ? `Audience grade went from ${pending.from} to ${fresh.to}` : `Audience grade is in: ${fresh.to}`;
    return { ...fresh, from: pending.from, message, detectedAt: pending.detectedAt || fresh.detectedAt };
  }
  return fresh;
}

/** Order lines in an email: biggest news first. */
const TYPE_ORDER = ['opening-night', 'previews-start', 'final-weeks', 'closing-announced', 'closing-shortened', 'closing-extended', 'award-win', 'award-nom', 'new-reviews', 'score-change', 'audience-grade', 'lottery-added', 'status-change'];
function changeRank(c) {
  const base = String(c.type || '').split(':')[0];
  const i = TYPE_ORDER.indexOf(base);
  return i === -1 ? TYPE_ORDER.length : i;
}

// Types readers are told about. Anything else in an old digest stays out.
function isReaderNews(c) {
  return changeRank(c) < TYPE_ORDER.length;
}

/**
 * The lines a reader sees for one show. A critic score move is news only
 * when a review published in the last 45 days came with it. Without
 * one, the move comes from housekeeping: a review removed, rescored,
 * relabeled, or an old one found late (Tom, Dec 14: Maybe Happy Ending went
 * 85 to 86 two years after opening from a 2026 revisit and a relabeled 2024
 * review). Tours still report moves, since new tour stops bring new reviews.
 */
function readerNews(changes) {
  const news = (changes || []).filter(isReaderNews);
  if (news.some(c => c.type === 'new-reviews')) return news;
  return news.filter(c => c.type !== 'score-change' || c.recentReview);
}

/**
 * Per-reader grouping. followersByShow: { showId: [email] } (follow form);
 * watchlist: [{ email, showId }] (accounts). Returns Map email -> Set(showId).
 * Emails are compared lowercased; the first spelling seen is kept for sending.
 */
function groupShowsByReader(followersByShow, watchlist) {
  const byKey = new Map();
  const add = (email, showId, source) => {
    if (!email || !showId) return;
    const k = String(email).trim().toLowerCase();
    if (!k.includes('@')) return;
    if (!byKey.has(k)) byKey.set(k, { email: String(email).trim(), shows: new Map() });
    const shows = byKey.get(k).shows;
    const prev = shows.get(showId);
    shows.set(showId, prev && prev !== source ? 'both' : source);
  };
  for (const [showId, list] of Object.entries(followersByShow || {})) {
    for (const email of list || []) add(email, showId, 'follow');
  }
  for (const row of watchlist || []) add(row.email, row.showId, 'saved');
  return byKey;
}

module.exports = {
  readerNews,
  FINAL_WEEKS_DAYS,
  AWARD_BODIES,
  audienceLetter,
  reviewKey,
  reviewUrlKey,
  reviewIdentity,
  newlyPublishedReviews,
  sendGate,
  recordSend,
  awardCounts,
  diffShowUpdates,
  acceptAudienceGrade,
  mergeSameType,
  changeRank,
  isReaderNews,
  groupShowsByReader,
  newReviewsMessage,
};
