/**
 * Decide which score posts are due. Pure functions over loaded data, so the
 * rules are unit-tested without network or a browser (social-autopost.test.mjs).
 *
 * A show's post goes out at SCORE_POST_LOCAL_HOUR local the morning after opening
 * night, or, if the score settles later, at the next daytime slot. It is created
 * in Buffer only when it is due within CREATE_LEAD_MINUTES, so the numbers on it
 * are read at most about an hour before followers see them.
 */

const { evaluateScoreConfidence } = require('../lib/score-confidence-gate');
const { hasEnoughReviews } = require('../lib/min-reviews');
const { scoreGateArg } = require('../lib/should-hide-reviews');
const { priorRunClassifier } = require('../lib/prior-run-sibling');
const { findLondonRun } = require('../lib/transfer-detection');
const C = require('./config');
const { getRegionalCountry } = require('../lib/market-label');
const { isLocalOnlyShow } = require('../lib/local-market');
const { titleKey } = require('./routing');
const { homeSet, targetSets, operaConfigured, postsToOwnSet } = require('./routing');

const DAY_MS = 864e5;
const MIN_MS = 60e3;

/** Wall-clock parts of `date` in `tz`. */
function localParts(date, tz) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  const p = Object.fromEntries(f.formatToParts(date).map(x => [x.type, x.value]));
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: +p.hour, minute: +p.minute };
}

/** UTC Date for local `ymd` at `hour`:00 in `tz` (DST-safe: corrects by the zone's offset at that instant). */
function zonedTime(ymd, hour, tz) {
  const guess = new Date(`${ymd}T${String(hour).padStart(2, '0')}:00:00Z`);
  for (let i = 0; i < 2; i++) {
    const lp = localParts(guess, tz);
    const asUtc = Date.UTC(+lp.ymd.slice(0, 4), +lp.ymd.slice(5, 7) - 1, +lp.ymd.slice(8, 10), lp.hour, lp.minute);
    const want = Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10), hour, 0);
    guess.setTime(guess.getTime() + (want - asUtc));
  }
  return guess;
}

function addDaysYmd(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const TOURING_CATEGORIES = new Set(['regional', 'tour']);

/**
 * Touring and out-of-town shows that may post a score (BRO-6935). Regional: a US tryout
 * (the Pre-Broadway shelf rule: not a UK flagship house, not local-only, not one leg of a
 * multi-venue tour). Tour: the first national tour launch of a production, with launch
 * evidence, never a later city stop or relaunch. `shows` (all shows) finds the earlier tour.
 */
function touringEligible(show, shows) {
  if (show.tourParent) return false;
  if (show.category === 'regional') return getRegionalCountry(show.venue) === 'US' && !isLocalOnlyShow(show);
  if (show.category !== 'tour' || !show.tourLaunchEvidence) return false;
  if (!Array.isArray(shows)) return false; // cannot prove it is the first launch
  const at = Date.parse(show.openingDate), key = titleKey(show.title);
  // An earlier tour of the same production: same tourOf, or the same title (a second tour has a new tourOf).
  const earlier = o => Date.parse(o.openingDate) < at || (Date.parse(o.openingDate) === at && o.id < show.id);
  return !shows.some(o => o.id !== show.id && o.category === 'tour' && !o.tourParent && o.tourLaunchEvidence
    && ((show.tourOf && o.tourOf === show.tourOf) || titleKey(o.title) === key) && earlier(o));
}

/** allowTouring: the score lane only. Roundups, closing-soon and the quiet-day backfill never pick touring shows. */
function isEligibleShow(show, { allowOpera = false, allowTouring = false, shows = null, slim } = {}) {
  if (!show || !show.id || !show.openingDate) return false;
  if (!C.ELIGIBLE_CATEGORIES.includes(show.category)) return false;
  if (TOURING_CATEGORIES.has(show.category) && !(allowTouring && touringEligible(show, shows))) return false;
  // No accounts to post to (Off-West End before the West End accounts exist, BRO-6932).
  if (C.marketOf(show) !== 'opera' && !targetSets(show, [], C.CHANNEL_SETS, null, slim).length) return false;
  const operaOk = allowOpera && C.marketOf(show) === 'opera' && operaConfigured();
  if (show.type && C.SKIP_TYPES.has(String(show.type).toLowerCase()) && !operaOk) return false;
  if (show.provisional && show.category !== 'tour') return false; // tours are created automatically from a roundup and stay provisional; the score gate decides (isTourListed)
  if (['cancelled', 'canceled', 'postponed'].includes(show.status)) return false;
  return true;
}

/** The morning-after slot: SCORE_POST_LOCAL_HOUR on the day after opening, local time. */
function morningAfter(show) {
  const tz = C.MARKETS[show.category].tz;
  return zonedTime(addDaysYmd(String(show.openingDate).slice(0, 10), 1), C.SCORE_POST_LOCAL_HOUR, tz).getTime();
}

function inWindow(t, tz) {
  const h = localParts(new Date(t), tz).hour;
  return h >= C.SCORE_POST_WINDOW.start && h < C.SCORE_POST_WINDOW.end;
}

/** First instant >= t inside the daytime posting window. */
function nextWindowSlot(t, tz) {
  if (inWindow(t, tz)) return t;
  const lp = localParts(new Date(t), tz);
  const ymd = lp.hour >= C.SCORE_POST_WINDOW.end ? addDaysYmd(lp.ymd, 1) : lp.ymd;
  return zonedTime(ymd, C.SCORE_POST_WINDOW.start, tz).getTime();
}

// Post types that already gave a show its own card, so the backfill does not repeat it.
const COVERS_SHOW = new Set(['brief', 'closing-soon', 'london-compare']);

/**
 * doneKeys for the quiet-day backfill: a show skipped only because it opened before
 * automatic posting went live was never posted on merit, so it stays owed; a show that
 * already had a brief, closing-soon or London-compare card is covered (BRO-6932).
 */
function backfillDoneKeys(ledger) {
  const posts = (ledger && ledger.posts) || [];
  const keys = doneKeys({ ...ledger, posts: posts.filter(p => p.skipped !== 'backlog at go-live') });
  for (const p of posts) {
    if (p.skipped || !COVERS_SHOW.has(p.type)) continue;
    for (const id of [p.showId, ...(p.showIds || [])]) if (id) keys.add(`score:${id}`);
  }
  return keys;
}

function doneKeys(ledger) {
  const keys = new Set();
  for (const p of (ledger && ledger.posts) || []) {
    if (p.showId) keys.add(`${p.type || 'score'}:${p.showId}`);
    if (p.type === 'weekly-roundup' && p.id) keys.add(p.id); // weekly-roundup:<set>:<post day>
  }
  return keys;
}

/** Reviews of this run for a returning production (BRO-4954); null when there is no prior run. */
function newReviewCountFor(show, shows, showReviews) {
  if (!Array.isArray(show.priorRuns) || !show.priorRuns.length) return null;
  const runs = priorRunClassifier(show, shows);
  if (!runs.windows.length) return null;
  return showReviews.filter(r => Number.isFinite(r.assignedScore)).filter(runs.isCurrent).length;
}

/**
 * The checks every post type shares before it states a show's Critic Score: the site shows
 * a score, the confidence gate passes and the show has enough reviews. {ok: true, gate} or
 * {ok: false, why, gate?} with why one of no-score, not-confident, too-few-reviews.
 */
function scoreSettled(show, { reviewsByShow, slim, getOutletTier, shows, now = Date.now() }) {
  const pub = slim[show.id];
  if (!pub || !Number.isFinite(pub.cs) || !pub.rc) return { ok: false, why: 'no-score' };
  const showReviews = reviewsByShow[show.id] || [];
  const gateWith = floors => evaluateScoreConfidence({
    showReviews, category: show.category, getOutletTier,
    newReviewCount: newReviewCountFor(show, shows, showReviews),
    floors,
  });
  let gate = gateWith(C.SCORE_FLOORS[show.category] || null);
  // BRO-6932: fewer reviews will do once every known review is in (COMPLETE_COVERAGE_FLOORS).
  const alt = C.COMPLETE_COVERAGE_FLOORS && C.COMPLETE_COVERAGE_FLOORS[show.category];
  if (!gate.ok && alt && pub.cov && pub.cov.state === 'complete'
    && now - Date.parse(String(show.openingDate).slice(0, 10)) >= alt.minDays * DAY_MS) {
    const { minDays, ...floors } = alt;
    const g = gateWith(floors);
    if (g.ok) gate = { ...g, coverageComplete: true };
  }
  if (!gate.ok) return { ok: false, why: 'not-confident', gate };
  if (!hasEnoughReviews(pub.rc, show.category, gate.counts.t1 + gate.counts.t2, scoreGateArg(show))) return { ok: false, why: 'too-few-reviews', gate };
  return { ok: true, gate };
}

/**
 * Why one show's score post is or is not due now. {due: true, slot, gate} or
 * {due: false, why, slot, gate?}; why is one of ineligible, done, not-yet,
 * too-old, no-score, not-confident, too-few-reviews. The checks run in this
 * order, and findScoreEvents posts exactly the shows this calls due.
 * ignoreAge skips the too-old check, so the weekly email can say what was
 * still missing when a show aged out (scripts/lib/social-report.js).
 */
function scoreDecision(show, ctx, { ignoreAge = false } = {}) {
  const { done, now } = ctx;
  if (!isEligibleShow(show, { allowOpera: true, allowTouring: true, shows: ctx.shows, slim: ctx.slim })) return { due: false, why: 'ineligible' };
  if (done.has(`score:${show.id}`)) return { due: false, why: 'done' };
  const slot = morningAfter(show);
  if (now < slot - C.CREATE_LEAD_MINUTES * MIN_MS) return { due: false, why: 'not-yet', slot };
  if (!ignoreAge && now - slot > C.SCORE_LOOKBACK_DAYS * DAY_MS) return { due: false, why: 'too-old', slot };
  const settled = scoreSettled(show, ctx);
  if (!settled.ok) return { due: false, why: settled.why, slot, ...(settled.gate ? { gate: settled.gate } : {}) };
  return { due: true, slot, gate: settled.gate };
}

/**
 * Score posts whose slot is reached (or within the creation lead) and whose score is settled.
 * slim: { [showId]: { cs, rc } } from public/data/shows/{id}.json (the site's own numbers).
 */
function findScoreEvents({ shows, ledger, now, reviewsByShow, slim, getOutletTier }) {
  const ctx = { done: doneKeys(ledger), now, reviewsByShow, slim, getOutletTier, shows };
  const out = [];
  for (const show of shows) {
    const d = scoreDecision(show, ctx);
    if (!d.due) continue;
    const tz = C.MARKETS[show.category].tz;
    out.push({ type: 'score', show, gate: d.gate, dueAt: new Date(nextWindowSlot(Math.max(d.slot, now + 10 * MIN_MS), tz)) });
  }
  return out;
}

/**
 * True when a show can take a quiet-day backfill post (BRO-6932): still open, not closing
 * within cfg.minDaysLeft New York days, opened within cfg.lookbackDays, aged out of
 * SCORE_LOOKBACK_DAYS with no score post, and its score passes every other check now.
 * ctx is scoreDecision's ({done, now, reviewsByShow, slim, getOutletTier, shows}).
 * Shared with the weekly email (scripts/lib/social-report.js), so it says "will post on a
 * quiet day" for exactly these shows.
 */
function backfillCandidate(show, ctx, cfg = C.BACKFILL) {
  return backfillWindow(show, ctx, cfg) && scoreDecision(show, ctx, { ignoreAge: true }).due;
}

/** backfillCandidate without the score check: the show would post on a quiet day once its score settles. */
function backfillWindow(show, ctx, cfg = C.BACKFILL) {
  if (!cfg || !cfg.enabled || !isEligibleShow(show, { allowOpera: true, slim: ctx.slim }) || show.status !== 'open') return false;
  // Filler stays on the show's own accounts (a London show never posts to the Broadway ones).
  if (!postsToOwnSet(show)) return false;
  const today = localParts(new Date(ctx.now), C.MARKETS.broadway.tz).ymd;
  const closing = String(show.closingDate || '').slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(closing) && closing < addDaysYmd(today, cfg.minDaysLeft)) return false;
  if (ctx.now - morningAfter(show) > cfg.lookbackDays * DAY_MS) return false;
  return scoreDecision(show, ctx).why === 'too-old';
}

/**
 * Quiet-day backfill (BRO-6932): score posts for shows that aged out of SCORE_LOOKBACK_DAYS
 * before their score settled. Empty unless today (New York) is quiet: it is cfg.fromHour or
 * later, `busy` is false (the caller found no other post due this run), and no live ledger
 * post other than a backfill one is due on today's New York day. Candidates are the shows
 * backfillCandidate accepts. Newest opening first, at most
 * cfg.maxPerDay a day counting backfill posts already made today. blocked(id) drops a show
 * (run.js passes the shows that failed MAX_SHOW_ATTEMPTS times).
 */
function findBackfillEvents({ shows, ledger, now, reviewsByShow, slim, getOutletTier, busy = false, blocked = () => false, cfg = C.BACKFILL }) {
  if (!cfg || !cfg.enabled || busy) return [];
  const tz = C.MARKETS.broadway.tz;
  const today = localParts(new Date(now), tz);
  if (today.hour < cfg.fromHour) return [];
  const live = p => !p.skipped && Object.values(p.channels || {}).some(c => c.postId && !['cancelled', 'missing', 'error'].includes(c.result));
  const todays = (ledger && ledger.posts || []).filter(p => p.dueAt && live(p) && localParts(new Date(Date.parse(p.dueAt)), tz).ymd === today.ymd);
  if (todays.some(p => !p.backfill)) return [];
  const room = cfg.maxPerDay - todays.length;
  if (room <= 0) return [];
  const ctx = { done: backfillDoneKeys(ledger), now, reviewsByShow, slim, getOutletTier, shows };
  const out = [];
  for (const show of shows) {
    if (blocked(show.id) || !backfillCandidate(show, ctx, cfg)) continue;
    const d = scoreDecision(show, ctx, { ignoreAge: true });
    out.push({ type: 'score', backfill: true, show, gate: d.gate });
  }
  out.sort((a, b) => String(b.show.openingDate).localeCompare(String(a.show.openingDate)) || a.show.id.localeCompare(b.show.id));
  // One stagger apart in this order, so scheduleEvents (which sorts by dueAt) keeps the newest first.
  const first = nextWindowSlot(now + 10 * MIN_MS, tz);
  return out.slice(0, room).map((ev, i) => ({ ...ev, dueAt: new Date(first + i * C.STAGGER_MINUTES * MIN_MS) }));
}

/** True when the site shows a Critic Score for this show (the number a post would state). */
function hasSiteScore(slim, id) {
  const pub = slim[id];
  return !!pub && Number.isFinite(pub.cs) && !!pub.rc;
}

/** The ledger entry of a score post that actually went to Buffer (not a go-live backlog skip), or null. */
function sentScoreEntry(ledger, showId) {
  return (ledger && ledger.posts || []).find(p => (p.type || 'score') === 'score' && p.showId === showId && !p.skipped
    && Object.values(p.channels || {}).some(c => c && c.postId)) || null;
}

/** True when a brief compare post already covers this pair of shows (any time). */
function briefCoversPair(ledger, ids) {
  const key = [...ids].sort().join('+');
  return (ledger && ledger.posts || []).some(p => p.type === 'brief' && p.pair === key);
}

/**
 * Why one show's London comparison post (BRO-6373) is or is not due now. {due: true, london, slot}
 * or {due: false, why, ...}; why is one of ineligible, done, no-london-run (reason says why),
 * brief-exists, no-score-post, not-yet, too-old. The post goes out at SCORE_POST_LOCAL_HOUR on the
 * day after the show's score post went out, so the score post always comes first.
 * The video lane's finite recovery backlog may bypass the text ledger and age
 * limit with backfill; its own ledger and daily cap still control posting.
 */
function londonCompareDecision(show, { shows, ledger, now, slim, done }, { backfill = false } = {}) {
  if (!isEligibleShow(show, { slim })) return { due: false, why: 'ineligible' };
  if (done.has(`london-compare:${show.id}`)) return { due: false, why: 'done' };
  const { london, reason } = findLondonRun(show, shows, { hasScore: id => hasSiteScore(slim, id) });
  if (!london) return { due: false, why: 'no-london-run', reason };
  if (!backfill && briefCoversPair(ledger, [show.id, london.id])) return { due: false, why: 'brief-exists', london };
  const score = sentScoreEntry(ledger, show.id);
  if (!score && !backfill) return { due: false, why: 'no-score-post', london };
  const tz = C.MARKETS[show.category].tz;
  // Video recovery may predate the text lane's ledger. It still waits until
  // the morning after opening, even if an early score post is already present.
  const scoreSlot = score ? zonedTime(addDaysYmd(localParts(new Date(score.dueAt), tz).ymd, 1), C.SCORE_POST_LOCAL_HOUR, tz).getTime() : 0;
  const slot = backfill ? Math.max(scoreSlot, morningAfter(show)) : scoreSlot;
  if (now < slot - C.CREATE_LEAD_MINUTES * MIN_MS) return { due: false, why: 'not-yet', london, slot };
  if (!backfill && now - slot > C.LONDON_COMPARE_LOOKBACK_DAYS * DAY_MS) return { due: false, why: 'too-old', london, slot };
  return { due: true, london, slot };
}

/**
 * London comparison posts whose slot is reached (or within the creation lead): a Broadway or
 * Off-Broadway show whose score post went out and that has a resolved London run
 * (transfer-detection.js findLondonRun). The post carries the Phase A compare card.
 */
function findLondonCompareEvents({ shows, ledger, now, slim }) {
  const done = doneKeys(ledger);
  const out = [];
  for (const show of shows) {
    const d = londonCompareDecision(show, { shows, ledger, now, slim, done });
    if (d.due) out.push({ type: 'london-compare', show, london: d.london, slot: d.slot, dueAt: new Date(d.slot) });
  }
  return out;
}

/**
 * Dry-run look back: every eligible show that opened in the last `days` days and has a London
 * run, with what the live rules would do about it. wouldFire: its score post went out, it is not
 * done and no brief covers the pair. Shows without a sent score post are still listed, so a
 * go-live backlog skip is visible.
 */
function londonCompareLookback({ shows, ledger, now, slim, days }) {
  const done = doneKeys(ledger);
  const out = [];
  for (const show of shows) {
    if (!isEligibleShow(show, { slim })) continue;
    const opened = Date.parse(`${String(show.openingDate).slice(0, 10)}T00:00:00Z`);
    if (!(now - opened <= days * DAY_MS && opened <= now)) continue;
    const { london } = findLondonRun(show, shows, { hasScore: id => hasSiteScore(slim, id) });
    if (!london) continue;
    const score = sentScoreEntry(ledger, show.id);
    const scoreRow = (ledger.posts || []).find(p => (p.type || 'score') === 'score' && p.showId === show.id);
    out.push({
      show, london,
      scorePost: score ? 'sent' : scoreRow && scoreRow.skipped ? `skipped (${scoreRow.skipped})` : 'none',
      brief: briefCoversPair(ledger, [show.id, london.id]), done: done.has(`london-compare:${show.id}`),
      wouldFire: !!score && !done.has(`london-compare:${show.id}`) && !briefCoversPair(ledger, [show.id, london.id]),
    });
  }
  return out.sort((a, b) => String(b.show.openingDate).localeCompare(String(a.show.openingDate)));
}

/**
 * Space posts STAGGER_MINUTES apart (counting posts already scheduled in the
 * ledger), keep each in the daytime window, and return only the ones due within
 * the creation lead; the rest are picked up by a later run.
 */
function scheduleEvents(events, ledger, now) {
  const gap = C.STAGGER_MINUTES * MIN_MS;
  const taken = (ledger && ledger.posts || []).map(p => Date.parse(p.dueAt || '')).filter(t => Number.isFinite(t) && t > now - gap);
  events.sort((a, b) => a.dueAt - b.dueAt || a.show.id.localeCompare(b.show.id));
  const ready = [];
  for (const ev of events) {
    const tz = C.MARKETS[ev.show.category].tz;
    let t = ev.dueAt.getTime();
    for (let guard = 0; guard < 50 && (!inWindow(t, tz) || taken.some(x => Math.abs(x - t) < gap)); guard++) {
      // Move past the post it clashes with (not t + gap): a late post due now+10min would
      // otherwise land a full gap after now on every run and never come within the lead.
      const clash = taken.filter(x => Math.abs(x - t) < gap);
      t = !inWindow(t, tz) ? nextWindowSlot(t, tz) : Math.max(Math.max(...clash) + gap, now + 10 * MIN_MS);
    }
    taken.push(t);
    ev.dueAt = new Date(t);
    if (t - now <= C.CREATE_LEAD_MINUTES * MIN_MS) ready.push(ev);
  }
  return ready;
}

/**
 * First live run (nothing in the ledger yet): shows that opened more than
 * FIRST_RUN_FRESH_DAYS ago are recorded as skipped instead of posted, so switching
 * the system on does not flood every network with weeks of backlog.
 */
function splitBacklog(events, ledger, now) {
  if ((ledger && ledger.posts || []).length) return { post: events, skip: [] };
  const cutoff = now - C.FIRST_RUN_FRESH_DAYS * DAY_MS;
  const post = [], skip = [];
  for (const ev of events) (morningAfter(ev.show) < cutoff ? skip : post).push(ev);
  return { post, skip };
}

// ---------------------------------------------------------------------------
// Weekly roundup and closing soon (BRO-6413). Pure like the rest of this file.

const ymdDays = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / DAY_MS);
const weekdayOf = ymd => new Date(`${ymd}T12:00:00Z`).getUTCDay();
const setTz = set => C.MARKETS[set === 'west-end' ? 'west-end' : 'broadway'].tz;

/**
 * The roundup day for a set: the latest local day with the configured weekday whose
 * post time (SCORE_POST_LOCAL_HOUR) is within the creation lead of `now`. {ymd, slot} or null.
 */
function roundupDay(now, set, cfg = C.WEEKLY_ROUNDUP) {
  const tz = setTz(set);
  const today = localParts(new Date(now), tz).ymd;
  for (let back = -1; back <= 7; back++) {
    const ymd = addDaysYmd(today, -back);
    if (weekdayOf(ymd) !== cfg.weekday) continue;
    const slot = zonedTime(ymd, C.SCORE_POST_LOCAL_HOUR, tz).getTime();
    if (slot - C.CREATE_LEAD_MINUTES * MIN_MS <= now) return { ymd, slot };
  }
  return null;
}

/** First and last opening day (YYYY-MM-DD) a roundup posted on `ymd` covers. */
function roundupWindow(ymd, cfg = C.WEEKLY_ROUNDUP) {
  const last = addDaysYmd(ymd, -cfg.lagDays);
  return { first: addDaysYmd(last, -(cfg.windowDays - 1)), last };
}

/**
 * Shows a roundup posted on `ymd` for `set` ('broadway' | 'west-end', the show's home market)
 * can list: opened in the window, a settled score, best score first. Whether each has a
 * poster is run.js's business (art.js), not decided here.
 */
function roundupCandidates(ymd, set, { shows, reviewsByShow, slim, getOutletTier }, cfg = C.WEEKLY_ROUNDUP) {
  const { first, last } = roundupWindow(ymd, cfg);
  const ctx = { reviewsByShow, slim, getOutletTier, shows, now: Date.parse(`${ymd}T12:00:00Z`) }; // the post day, for COMPLETE_COVERAGE_FLOORS.minDays
  return shows.filter(s => isEligibleShow(s, { slim }) && homeSet(s) === set)
    .filter(s => { const o = String(s.openingDate).slice(0, 10); return o >= first && o <= last; })
    .filter(s => scoreSettled(s, ctx).ok)
    .sort((a, b) => slim[b.id].cs - slim[a.id].cs || String(a.openingDate).localeCompare(String(b.openingDate)) || a.id.localeCompare(b.id));
}

/**
 * The order a roundup fills its capped rows in (BRO-6920): the set's main-stage openings
 * (Broadway for 'broadway', West End for 'west-end') before Off shows, each group best score
 * first. With looser Off-Broadway/Off-West End floors a busy week can have more scored Off
 * shows than rows, and a main-stage opening must not be pushed off the card by them.
 * The card itself still lists the chosen rows best score first (buildRoundup re-sorts).
 */
function roundupFillOrder(candidates, set) {
  const main = s => (s.category === set ? 0 : 1);
  return candidates.map((s, i) => ({ s, i })).sort((a, b) => main(a.s) - main(b.s) || a.i - b.i).map(x => x.s);
}

/**
 * Roundup posts due now, one per set with at least cfg.minShows candidates.
 * {type: 'weekly-roundup', id, set, ymd, first, last, candidates, show (best-scored), slot, dueAt}.
 */
function findRoundupEvents({ shows, ledger, now, reviewsByShow, slim, getOutletTier, cfg = C.WEEKLY_ROUNDUP }) {
  const done = doneKeys(ledger);
  const out = [];
  for (const set of ['broadway', 'west-end']) {
    const day = roundupDay(now, set, cfg);
    if (!day || now - day.slot > cfg.lookbackDays * DAY_MS) continue;
    const id = `weekly-roundup:${set}:${day.ymd}`;
    if (done.has(id)) continue;
    const candidates = roundupCandidates(day.ymd, set, { shows, reviewsByShow, slim, getOutletTier }, cfg);
    if (candidates.length < cfg.minShows) continue;
    const tz = setTz(set);
    out.push({ type: 'weekly-roundup', id, set, ymd: day.ymd, ...roundupWindow(day.ymd, cfg), candidates, show: candidates[0], slot: day.slot, dueAt: new Date(nextWindowSlot(Math.max(day.slot, now + 10 * MIN_MS), tz)) });
  }
  return out;
}

/** Dry-run look back: every roundup day of the last `days` days, per set, with what the rules would do. */
function roundupLookback({ shows, ledger, now, reviewsByShow, slim, getOutletTier, days, cfg = C.WEEKLY_ROUNDUP }) {
  const done = doneKeys(ledger);
  const out = [];
  for (const set of ['broadway', 'west-end']) {
    const tz = setTz(set);
    const today = localParts(new Date(now), tz).ymd;
    for (let back = 0; back <= days; back++) {
      const ymd = addDaysYmd(today, -back);
      if (weekdayOf(ymd) !== cfg.weekday || zonedTime(ymd, C.SCORE_POST_LOCAL_HOUR, tz).getTime() > now || back > days) continue;
      const candidates = roundupCandidates(ymd, set, { shows, reviewsByShow, slim, getOutletTier }, cfg);
      out.push({ set, ymd, ...roundupWindow(ymd, cfg), candidates, done: done.has(`weekly-roundup:${set}:${ymd}`), wouldFire: candidates.length >= cfg.minShows });
    }
  }
  return out.sort((a, b) => b.ymd.localeCompare(a.ymd) || a.set.localeCompare(b.set));
}

/**
 * Why one show's closing-soon post is or is not due now. {due: true, days, score, gate, slot}
 * or {due: false, why, ...}; why is one of ineligible, done, not-open, no-closing-date,
 * out-of-range (days says how far), no-score, not-confident, too-few-reviews, below-score, not-yet.
 * Days are local days in the show's market, from today to the closing date.
 */
function closingDecision(show, ctx, cfg = C.CLOSING_SOON) {
  if (!isEligibleShow(show, { slim: ctx.slim })) return { due: false, why: 'ineligible' };
  if (ctx.done.has(`closing-soon:${show.id}`)) return { due: false, why: 'done' };
  if (show.status !== 'open') return { due: false, why: 'not-open' };
  const closing = String(show.closingDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(closing)) return { due: false, why: 'no-closing-date' };
  const tz = C.MARKETS[show.category].tz;
  const today = localParts(new Date(ctx.now), tz).ymd;
  const days = ymdDays(closing, today);
  if (days < cfg.minDays || days > cfg.maxDays) return { due: false, why: 'out-of-range', days };
  const settled = scoreSettled(show, ctx);
  if (!settled.ok) return { due: false, why: settled.why, days };
  const score = Math.round(ctx.slim[show.id].cs);
  if (score < cfg.minScore) return { due: false, why: 'below-score', days, score };
  const slot = zonedTime(today, C.SCORE_POST_LOCAL_HOUR, tz).getTime();
  if (ctx.now < slot - C.CREATE_LEAD_MINUTES * MIN_MS) return { due: false, why: 'not-yet', days, score, slot };
  return { due: true, days, score, closing, gate: settled.gate, slot };
}

/** Closing-soon posts due now: {type: 'closing-soon', show, closing, days, score, slot, dueAt}. */
function findClosingSoonEvents({ shows, ledger, now, reviewsByShow, slim, getOutletTier, cfg = C.CLOSING_SOON }) {
  const ctx = { done: doneKeys(ledger), now, reviewsByShow, slim, getOutletTier, shows };
  const out = [];
  for (const show of shows) {
    const d = closingDecision(show, ctx, cfg);
    if (!d.due) continue;
    const tz = C.MARKETS[show.category].tz;
    out.push({ type: 'closing-soon', show, closing: d.closing, days: d.days, score: d.score, gate: d.gate, slot: d.slot, dueAt: new Date(nextWindowSlot(Math.max(d.slot, now + 10 * MIN_MS), tz)) });
  }
  out.sort((a, b) => a.closing.localeCompare(b.closing) || a.show.id.localeCompare(b.show.id));
  // A season's worth of closings never floods the accounts: soonest first, at most maxPerDay a day (the rest stay in range and go out on later days).
  const today = new Date(now).toISOString().slice(0, 10);
  const sent = (ledger.posts || []).filter(p => p.type === 'closing-soon' && p.date === today).length;
  return cfg.maxPerDay ? out.slice(0, Math.max(0, cfg.maxPerDay - sent)) : out;
}

/**
 * Dry-run look back: shows whose closing date put them in the closing-soon range at some
 * point in the last `days` days (or does now). Uses today's score and closing date, so it
 * is an approximation for shows that have closed since. firstDay: the first day of the range
 * inside the look-back; wouldFire: scored high enough and open or since closed on schedule.
 */
function closingSoonLookback({ shows, ledger, now, reviewsByShow, slim, getOutletTier, days, cfg = C.CLOSING_SOON }) {
  const done = doneKeys(ledger);
  const out = [];
  for (const show of shows) {
    if (!isEligibleShow(show, { slim })) continue;
    const closing = String(show.closingDate || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(closing)) continue;
    const tz = C.MARKETS[show.category].tz;
    const today = localParts(new Date(now), tz).ymd;
    const first = addDaysYmd(closing, -cfg.maxDays);
    const last = addDaysYmd(closing, -cfg.minDays);
    if (last < addDaysYmd(today, -days) || first > addDaysYmd(today, cfg.maxDays)) continue;
    if (!['open', 'closed'].includes(show.status)) continue;
    const settled = scoreSettled(show, { reviewsByShow, slim, getOutletTier, shows, now });
    const score = slim[show.id] && Number.isFinite(slim[show.id].cs) ? Math.round(slim[show.id].cs) : null;
    const firstDay = first < addDaysYmd(today, -days) ? addDaysYmd(today, -days) : first;
    out.push({ show, closing, firstDay, score, settled: settled.ok, done: done.has(`closing-soon:${show.id}`), wouldFire: settled.ok && score !== null && score >= cfg.minScore });
  }
  return out.sort((a, b) => a.firstDay.localeCompare(b.firstDay) || a.show.id.localeCompare(b.show.id));
}

module.exports = { touringEligible, backfillCandidate, backfillDoneKeys, backfillWindow, findBackfillEvents, scoreSettled, roundupDay, roundupFillOrder, roundupWindow, roundupCandidates, findRoundupEvents, roundupLookback, closingDecision, findClosingSoonEvents, closingSoonLookback, ymdDays, addDaysYmd, findLondonCompareEvents, londonCompareDecision, londonCompareLookback, hasSiteScore, sentScoreEntry, briefCoversPair, findScoreEvents, scoreDecision, doneKeys, scheduleEvents, splitBacklog, morningAfter, nextWindowSlot, inWindow, zonedTime, localParts, isEligibleShow, newReviewCountFor };
