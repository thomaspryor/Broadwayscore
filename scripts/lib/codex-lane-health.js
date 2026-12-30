'use strict';
// BRO-6134 stage 1: ONE pure health function for the Codex lanes, read from OUTSIDE signals.
// Seven regressions in 18 days (2026-10-10..10-23) were each found by a person 2-36h late;
// the only alarm (runnerHealth: "zero landed in 24h") caught none. Inputs, all read by the
// caller (scripts/codex-lane-alarm.js) so this file stays I/O-free and unit-testable:
//  - landed: Codex-runner landings on origin/main (git log), { ms }[]
//  - summaries: the runner's "## Codex runner" comments on BRO-4745 (all pages), { createdAt, body }[]
//  - ghRuns: codex-runner.yml run list, { startMs, endMs, durationMin, conclusion }[]
//  - lockAgeH: age of the cloud lane's lock holder in hours; when null it is read from the newest
//    cloud "lock-held" stand-down note in summaries (BRO-6139: the note carries the holder's start)
//  - login: the stored login's public stamps on BRO-4799 (parseAuthMeta), { lastRefreshMs, savedMs, accessExpiresMs }
//  - handBacks: the runner's hand-back notes with the check failures each one names (BRO-10027),
//    { ms, card, names }[]; optional and advisory: null (unreadable) is a fact, never "unknown"
// summaries also carry the runner's stand-down notes ("## Codex runner did not start ... (reason X)"),
// so a lane that exits without working says why (BRO-6139 stage 2).
// A source passed as null is "health unknown", never a breach and never a crash.
// The summary parser and lane attribution come from the protected grading file itself (BRO-6303).
const { runnerSummaryFacts, parseSummaryHeading, laneOfSummary } = require('./codex-runner-grading.js');
const { landedPerLane, parseStandDownNote, DISK_STOP_RE } = require('./codex-runner.js');
const { foldDiacritics } = require('./url-slug');

const HOUR = 3600_000;

// Human-set floors from the 30-day history (BRO-6134). No rolling median until 14 clean days.
// Healthy days 10-19..10-21 landed 25-37 Codex cards/day, never fewer than 2 in any 6h block
// and never fewer than 7 in any 12h block; the cloud lane posts a summary every ~2h.
const FLOORS = Object.freeze({
  landedWindowH: 12,
  landedMin: 3,            // 30% of the ~10 landings a healthy 12h brings
  cloudSilentH: 4.5,        // cloud lane fires every 2h; tolerate ONE dropped firing (healthy gap peaked at 4.0h, 10-19 23:40..10-20 03:41, BRO-6134)
  cloudLandWindowH: 6,     // cloud lane landed nothing in 6h while working 3+ cards (healthy 6h blocks never had zero)
  cloudLandMinWorked: 3,
  cloudLandFreshH: 3,      // the newest run behind a landed-none judgment must be this recent
  ghaSilentH: 10,          // gha crons 01/06/11/16/21 (:13 UTC); GitHub drops the 16:13 slot most days, so healthy gaps reach 8.5h
  ghaStandDownMin: 6,      // a run that did work takes 100+ min; stand-downs take 2-3
  lockStaleH: 6,           // hard stop is 290 min; a lock older than 6h is a dead run's
  stopStreakOf: 3, stopStreakMin: 2,
  // The CLI refreshes the login only at access-token expiry; the run that refreshed saves it at its
  // end (gha hard stop 290 min), so a refresh not saved 6h after expiry is lost (the E6 class).
  loginSaveGraceH: 6,
  // Until a save records access_expires, expiry is estimated from last_refresh: the one observed
  // token life was 10 days (2026-10-05 -> 10-15).
  loginLifeH: 240,
  // A gha run stands aside when the login expires within its run (hard stop 290 min) plus 30 min margin.
  ghaRefreshWindowH: 5.5,
  // BRO-10027: one named check turning back 3+ different cards in a day is the check (or a rule
  // Codex was never told), not the cards. Dec 5-26 2026, 333 real notes: true on Dec 23 and Dec 26
  // only (a test that failed only in the runner's own worktree; an undeclared live-data test rule).
  repeatRejectWindowH: 24,
  repeatRejectMinCards: 3,
  repeatRejectFreshH: 6,      // the newest such note must be this recent, so the alarm clears after a fix
  repeatRejectMaxOpenCards: 3, // at most this many cards of this class open at once (cards, not ledger conditions: BRO-10361), most cards first
  // BRO-10361: what a repeat card's own VERIFY needs before it passes. The alarm's count clears by
  // itself as notes age, so the card's check asks for more: no card turned back by the check across
  // the whole window the alarm reads, while the runner kept landing cards. Measured on the runner's
  // summaries, Dec 2026: 12 to 20 different cards landed in any 48h of Dec 27-30, 6 to 9 across Dec
  // 25-26 when two checks were refusing most cards. The three real offenders each turned back 1.5
  // to 2.3 cards a day, so 48 clean hours of normal running happen by chance about 1 time in 30.
  repeatCleanWindowH: 48,
  repeatCleanMinLanded: 10,
  // BRO-10361: a card that stays open after its condition cleared keeps one of the three slots for
  // this long, then stops blocking new checks: three forgotten cards must not silence the alarm
  // for good. A worker is started at filing, so three days is ample for a fix to land.
  repeatRetainedSlotH: 72,
  // Before this time it is reported as a fact only: the two checks behind BRO-10027 were fixed in
  // the same change, and their last pre-fix notes must age out before the alarm may file a card.
  repeatRejectLiveFromMs: Date.parse('2026-12-28T00:00:00Z'),
});

// "Stopped early" reasons that mean the lane cannot work (lock, disk, Done gate, REJECT streak, crash, limit).
// A stop for lack of disk (R.stopReason, R.isDiskFailure): reported by its own class on the first
// occurrence, because a full disk repeats until someone frees it (BRO-6304).
// BRO-7133: the runner's own disk phrasings (R.DISK_FULL_RE) and its 'out of disk:' stop, from one source.
const DISK_STOP = DISK_STOP_RE;
const BLOCKING_STOP = /\block\b|disk|Done gate refused|REJECTs? in a row|Codex exited|usage limit|limit reached|login|did not start/i;
// Stand-down classes that are not a fault: another run is working (lock-held) or the lane steps
// aside on purpose while the login may refresh (login-refresh). Every other class blocks the lane.
const BENIGN_STAND_DOWN = new Set(['lock-held', 'login-refresh']);

/** A stable, short key for a check name: readable start plus a hash of the whole name. */
const REPEAT_REJECTION = 'repeat-rejection:';
const isRepeatRejection = (b) => String(b && b.cls).startsWith(REPEAT_REJECTION);
/** PURE. Is this alert-ledger key a repeat-rejection condition (`<prefix><lane>:repeat-rejection:<slug>`)? */
const isRepeatRejectionKey = (key) => String(key).includes(`:${REPEAT_REJECTION}`);

/**
 * PURE. Which confirmed breaches the alarm may card this run. Every other class: all of them. A
 * repeat rejection whose card is already open is always kept (routeAlert finds that card). A new
 * one is filed only while fewer than `max` cards of this class are open (openCount: every check
 * with an open ledger condition or a card still open after its condition cleared, alertPlan),
 * most cards first (the order codexLaneHealth emits). So a runner-wide breakage that fails dozens
 * of checks at once files three cards, not dozens, and the rest get theirs as those close.
 */
function repeatRejectionCardCap(confirmed, isOpen, openCount = 0, max = FLOORS.repeatRejectMaxOpenCards) {
  let slots = Math.max(0, max - openCount);
  return confirmed.filter((b) => !isRepeatRejection(b) || isOpen(b) || slots-- > 0);
}

/**
 * PURE. May the alarm close an open card for this ledger key now? Only when the source that raised
 * it was readable (and, the caller checks, clean). A repeat-rejection condition has one source,
 * the hand-back notes, and clears on them alone. Clearing closes the ledger condition only: the
 * card stays open and keeps its slot until someone closes it (BRO-10361).
 */
function conditionSourceReadable(key, { unknown = [], handBacksReadable = false } = {}) {
  return isRepeatRejectionKey(key) ? !!handBacksReadable : unknown.length === 0;
}

/**
 * PURE. The alarm's exit under --strict (the cards' VERIFY): 1 for a confirmed breach, for an
 * unreadable source unless --unknown-ok excuses it (a shallow checkout's git), and for unreadable
 * hand-back notes whatever the flag: a repeat-rejection card must not verify on notes nobody read.
 * repeatOnly (BRO-10173, a repeat-rejection card's own VERIFY): only that class and its one
 * source count, so a fixed check verifies while a watch-only class is breached for other reasons.
 * It reads repeatOpen (codexLaneHealth: checks still at the card count inside the window, however
 * old their newest note), not the breaches: a check that merely went quiet for a few hours has
 * not been shown fixed. repeatCheck (a slug) narrows it to one card's own check, so check A's
 * card verifies while check B is still refusing cards. For one check, leaving repeatOpen is not
 * enough either (BRO-10361: that happens by itself as notes age): repeatClean must be true
 * (repeatShownClean), and anything else, missing included, is a failure.
 */
/**
 * BRO-10184. The two ways a --strict run says it could not look, as the exact lines the alarm prints.
 * Without Linear the alarm reads neither the hand-back notes nor the run summaries, and a breach it
 * 'confirms' from GitHub alone can be false (a deliberate stand-down whose reason sits in a Linear
 * note). So a run that printed either line is 'cannot tell', whatever else it printed.
 */
const NO_SOURCE_READABLE = 'codex-lane-alarm: no source readable (git, Linear, GitHub runs)';
const HAND_BACKS_UNREADABLE = 'codex-lane-alarm: --strict: the hand-back notes could not be read';
/** True when a finished --strict run could not judge (a check built on it must skip, never pass or fail). Pure. */
function strictRunCannotTell({ status, stderr = '' } = {}) {
  const err = String(stderr || '');
  if (status === 2 && err.includes(NO_SOURCE_READABLE)) return true;
  return status !== 0 && err.includes(HAND_BACKS_UNREADABLE);
}

function strictExitCode({ confirmed = [], unknown = [], handBacksReadable = false, unknownOk = false, repeatOnly = false, repeatOpen = [], repeatCheck = null, repeatClean = null } = {}) {
  if (repeatOnly) {
    if (!handBacksReadable) return 1;
    if (repeatCheck) return repeatOpen.includes(repeatCheck) || repeatClean !== true ? 1 : 0;
    return confirmed.some(isRepeatRejection) || repeatOpen.length ? 1 : 0;
  }
  return confirmed.length || !handBacksReadable || (unknown.length && !unknownOk) ? 1 : 0;
}

/**
 * BRO-10173. Which breach classes file a card on the scheduled run. Until Dec 29 2026 none did:
 * the whole alarm ran watch-only (repo variable CODEX_LANE_ALARM_LIVE was never set), so on Dec 28
 * it confirmed a third check turning back Codex cards and told nobody.
 * A class is armed when its confirmed breaches name one cause a worker can fix. Measured on the
 * alarm's own reports, Dec 15 to 28 2026 (126 runs): repeat-rejection named three real offenders
 * in three weeks and nothing else. Every other class the alarm can emit is listed in
 * WATCH_ONLY_CLASSES with the reason; a filed card starts a fix worker, so a class moves here only
 * after its record is read. tests/unit/codex-runner-second-wave.test.mjs fails for a class in neither.
 */
const ARMED_CLASSES = Object.freeze([REPEAT_REJECTION]);
const WATCH_ONLY_CLASSES = Object.freeze({
  'landed-none': '12 confirmed episodes in 14 days: nothing landed for 6 hours, each time for a mix of reasons (out of time, blocked cards, real rejections), so a card names no single cause',
  'landed-low': '6 confirmed episodes in 14 days, the same low-yield stretches seen from the landings side',
  'no-run': '6 confirmed episodes in 14 days on the GitHub lane (cron gaps of 11 to 23 hours); not yet told apart from GitHub dropping scheduled runs',
  stopped: '1 confirmed episode in 14 days; too few to judge',
  'disk-low': 'no confirmed episode in the 14 days read; not judged',
  'lock-stale': 'no confirmed episode in the 14 days read; not judged',
  'login-not-saved': 'no confirmed episode in the 14 days read; not judged',
  failing: 'no confirmed episode in the 14 days read; not judged',
  'stand-down': 'no confirmed episode in the 14 days read; false alarms on deliberate stand-downs were fixed on Dec 9 (BRO-6134)',
});
const isArmedClass = (cls) => ARMED_CLASSES.some((p) => String(cls || '').startsWith(p));

/**
 * PURE. What one alarm run may do: 'shadow' (report only), 'armed' (file ARMED_CLASSES, resolve
 * any open lane card), 'all' (file every class), 'resolve-only' (file nothing, still close cards
 * whose check went quiet, so an off switch never strands an open card), 'all-but-armed' (the
 * every-class variable is on and the armed classes are switched off: the off switch always wins
 * on a scheduled run; only a person's explicit alert run overrides it).
 * A bare run (no flag) is always shadow: only the scheduled job (--armed) and an explicit --alert
 * can file. env: the job passes repo variables CODEX_LANE_ALARM_LIVE (every class),
 * CODEX_LANE_REPEAT_ALARM_DISABLED (the off switch for the armed classes, settable from a cloud
 * session through repo-variable-toggle.yml) and its manual `alert` input.
 */
function alarmMode({ armed = false, alert = false, env = {} } = {}) {
  if (alert) return 'all';
  if (!armed) return 'shadow';
  if (env.CODEX_LANE_ALARM_INPUT_ALERT === 'true') return 'all';
  const off = env.CODEX_LANE_REPEAT_ALARM_DISABLED === 'true';
  if (env.CODEX_LANE_ALARM_LIVE === 'true') return off ? 'all-but-armed' : 'all';
  return off ? 'resolve-only' : 'armed';
}

/**
 * PURE. The alarm's card work for one run, from its mode and the alert ledger as loaded.
 *  toResolve: open lane cards whose condition is no longer live and whose source was readable, in
 *    every filing mode and whatever their class (a card filed by an all-classes run is closed by
 *    the next scheduled run; nothing is stranded).
 *  toFile: confirmed breaches this mode files, after the repeat-rejection open-card cap (counted
 *    on the ledger before this run's resolves).  watchOnly: confirmed, not filed in this mode.
 *  deferred: repeat rejections held back by the cap.
 *  retainedOpenKeys (BRO-10361): repeat-rejection keys whose condition has cleared but whose card
 *    is still open (the card is not cancelled when the count ages out). Such a check already has
 *    its card, and the card still holds one of the three slots; without this the limit counted
 *    ledger conditions, which clear by themselves, and six cards could sit open. The caller
 *    passes the cards cleared inside repeatRetainedSlotH and those of checks breaching now
 *    (clearedRepeatCards), so a forgotten card stops blocking new checks after that time.
 */
function alertPlan({ mode, confirmed = [], liveKeys = new Set(), conditions = {}, keyPrefix, sourceReadable = () => false, retainedOpenKeys = new Set(), closedCardKeys = new Set() }) {
  if (mode === 'shadow') return { toResolve: [], toFile: [], watchOnly: [...confirmed], deferred: 0 };
  const keyOf = (b) => `${keyPrefix}${b.lane}:${b.cls}`;
  const isOpen = (key) => !!conditions[key] && conditions[key].status === 'open';
  const hasCard = (key) => isOpen(key) || retainedOpenKeys.has(key);
  const toResolve = Object.keys(conditions).filter((key) => key.startsWith(keyPrefix) && isOpen(key) && !liveKeys.has(key) && sourceReadable(key));
  const fileable = mode === 'all' ? [...confirmed]
    : mode === 'armed' ? confirmed.filter((b) => isArmedClass(b.cls))
      : mode === 'all-but-armed' ? confirmed.filter((b) => !isArmedClass(b.cls)) : [];
  const openRepeats = new Set([
    // An open condition whose card someone already closed (the fix landed, the count has not aged out yet) holds no place.
    ...Object.keys(conditions).filter((k) => k.startsWith(keyPrefix) && isRepeatRejectionKey(k) && isOpen(k) && !closedCardKeys.has(k)),
    ...[...retainedOpenKeys].filter((k) => k.startsWith(keyPrefix) && isRepeatRejectionKey(k)),
  ]).size;
  const toFile = repeatRejectionCardCap(fileable, (b) => hasCard(keyOf(b)), openRepeats);
  return { toResolve, toFile, watchOnly: confirmed.filter((b) => !fileable.includes(b)), deferred: fileable.length - toFile.length };
}

/** PURE. Ledger keys that must stay open this run: breached now or an hour ago, plus every repeat check still at the card count. */
function liveConditionKeys({ now, prev = [], keyPrefix }) {
  const live = new Set([...now.breaches, ...prev.flatMap((p) => p.breaches)].map((b) => `${keyPrefix}${b.lane}:${b.cls}`));
  // A few quiet hours (usage limit, empty queue) are not a fix: the condition stays open while the check is still at the count.
  for (const slug of now.repeatOpen || []) live.add(`${keyPrefix}codex:${REPEAT_REJECTION}${slug}`);
  return live;
}

/**
 * BRO-10361. PURE. Repeat-rejection conditions that have cleared and name a card, whose card
 * state the alarm must read (alertPlan retainedOpenKeys): those cleared inside holdH (an open
 * card holds a slot that long), and any in alsoKeys (a check breaching again must find its own
 * open card however old). Newest cleared first, at most `max`. -> [{ key, identifier }]
 */
function clearedRepeatCards(conditions = {}, keyPrefix, { nowMs = Date.now(), holdH = FLOORS.repeatRetainedSlotH, alsoKeys = new Set(), max = 20 } = {}) {
  const all = Object.keys(conditions || {})
    .filter((k) => k.startsWith(keyPrefix) && isRepeatRejectionKey(k) && conditions[k] && conditions[k].status !== 'open' && conditions[k].linearIdentifier)
    .map((k) => ({ key: k, identifier: String(conditions[k].linearIdentifier), at: Date.parse(conditions[k].resolvedAt) }))
    .sort((a, b) => (b.at || 0) - (a.at || 0) || (a.key < b.key ? -1 : 1));
  // A check breaching now is never cut by `max`: its card must be found, however many there are.
  const breaching = all.filter((c) => alsoKeys.has(c.key));
  const held = all.filter((c) => !alsoKeys.has(c.key) && Number.isFinite(c.at) && nowMs - c.at <= holdH * HOUR);
  return [...breaching, ...held.slice(0, Math.max(0, max - breaching.length))].map(({ key, identifier }) => ({ key, identifier }));
}

/** PURE. Repeat-rejection conditions that are open in the ledger and name a card -> [{ key, identifier }]. */
function openRepeatCards(conditions = {}, keyPrefix) {
  return Object.keys(conditions || {})
    .filter((k) => k.startsWith(keyPrefix) && isRepeatRejectionKey(k) && conditions[k] && conditions[k].status === 'open' && conditions[k].linearIdentifier)
    .map((k) => ({ key: k, identifier: String(conditions[k].linearIdentifier) }));
}

/**
 * BRO-10361. PURE. The comment for a card that stayed open after its condition cleared, when its
 * check turns cards back again. The router finds the open card and files nothing, so without this
 * the card would still describe the earlier burst only. -> string | null (not a repeat rejection)
 */
function recurrenceNote(breach) {
  if (!breach || !isRepeatRejection(breach)) return null;
  return `The alarm had cleared for this check (fewer than three cards inside 24 hours) and this card stayed open. The check is turning Codex cards back again. Now: ${breach.why}.`;
}

/**
 * PURE. How many different Codex cards landed (in full or in part) inside the window, by the
 * runner's own run summaries: the one source a card's VERIFY can read wherever it runs (a cloud
 * checkout is shallow, so git landings are unreadable there). null when the summaries are.
 */
function runnerLandedCards({ nowMs, windowH, summaries = null }) {
  if (!Array.isArray(summaries)) return null;
  const ids = new Set();
  for (const c of summaries) {
    const ms = c && Date.parse(c.createdAt);
    if (!Number.isFinite(ms) || ms > nowMs || nowMs - ms > windowH * HOUR || !parseSummaryHeading(c.body)) continue;
    for (const id of runnerSummaryFacts(c.body).landedIds) ids.add(id);
  }
  return ids.size;
}

/**
 * BRO-10361. PURE. Has one check (a slug from checkSlug(checkGroup(name))) been shown clean? Not
 * being at three cards inside 24 hours is not that: the count drops by itself as notes age. Clean
 * means no card turned back by any test of the check across repeatCleanWindowH, while at least
 * repeatCleanMinLanded Codex cards landed in that time (a stopped runner turns nothing back).
 * This is evidence, not proof: the landings are not known to have run this check (a check that
 * only runs for some paths can stay broken while other work lands). It is as strong as the alarm
 * itself, which fires on a check that refused three unrelated cards in a day. The card says so,
 * and a landed fix with its own test is the better way to close.
 * handBacks: the notes of at least that window. landedCount: runnerLandedCards. -> { clean, why }
 */
function repeatShownClean({ nowMs, handBacks, landedCount = null, slug, floors = FLOORS }) {
  const H = floors.repeatCleanWindowH;
  if (!Array.isArray(handBacks)) return { clean: false, why: 'the hand-back notes could not be read' };
  const hits = handBacks.filter((h) => h && Number.isFinite(h.ms) && h.ms <= nowMs && nowMs - h.ms <= H * HOUR
    && (h.names || []).some((n) => checkSlug(checkGroup(String(n))) === slug));
  if (hits.length) {
    const newest = hits.reduce((a, b) => (b.ms > a.ms ? b : a));
    return { clean: false, why: `it turned back ${new Set(hits.map((h) => h.card)).size} card(s) in the last ${H}h, most recently ${newest.card} ${((nowMs - newest.ms) / HOUR).toFixed(1)}h ago; it is shown clean after ${H}h without one` };
  }
  if (!Number.isFinite(landedCount)) return { clean: false, why: 'Codex landings could not be counted (the runner summaries were unreadable), so a quiet runner cannot be told from a fixed check' };
  if (landedCount < floors.repeatCleanMinLanded) return { clean: false, why: `only ${landedCount} Codex card(s) landed in the last ${H}h (${floors.repeatCleanMinLanded} needed): too little running to show the check is clean` };
  return { clean: true, why: `no card turned back by it in ${H}h while ${landedCount} Codex cards landed` };
}

/**
 * PURE. What the trust ladder reads from the alarm's saved report: null (unknown, not clean) when
 * the report is missing or a source was unreadable, else the confirmed breaches that restart its
 * clean clock. A repeat rejection is left out: one land check keeps refusing cards while the lane
 * runs (a broken check, or a rule Codex was not told). It has its own card and is no verdict on
 * Codex's work.
 */
function breachesForTrustLadder(report) {
  if (!report || (report.unknown && report.unknown.length)) return null;
  return (report.confirmed || []).filter((b) => !isRepeatRejection(b));
}

function checkSlug(name) {
  // Accents are folded first (a test named after "Café" slugs as cafe, not caf), the repo rule for
  // any name-to-slug strip (tests/unit/sibling-matchers-diacritics.test.mjs).
  const head = foldDiacritics(String(name)).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/, '');
  return `${head}-${require('crypto').createHash('sha1').update(String(name)).digest('hex').slice(0, 8)}`;
}

/**
 * PURE. Which check a hand-back name is filed under. Tests of one FILE share a card
 * ("tests/unit/x.test.mjs::a" and "::b"): on Dec 28 2026 one guard file refused three cards
 * through two of its tests, which as two checks is two cards and two fix workers for one cause
 * (BRO-10173). Each test must still reach the card count on its own (repeatRejections): three
 * cards failing three unrelated tests of one big file are not one check. A gate's findings
 * ("lint-workflows::live-data-lane") stay separate: one gate holds many unrelated rules.
 */
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
function checkGroup(name) {
  const s = String(name);
  const at = s.indexOf('::');
  return at > 0 && TEST_FILE.test(s.slice(0, at)) ? s.slice(0, at) : s;
}

/**
 * BRO-10027. PURE. Checks that turned back several different cards inside the window, newest note
 * recent enough. handBacks: [{ ms, card, names }] (names from codex-runner.js landFailureNames).
 * -> [{ name, slug, cards: [ids], newestMs, names: [full names] }], most cards first; name is the
 * check's group (checkGroup), names the tests in it that each reached the card count. Every one
 * is a breach: the cap on cards is the alarm's (repeatRejectionCardCap), so a filed card is never
 * closed by a busier check. fresh:false drops the newest-note age test: what is still counting
 * inside the window, which is what keeps the ledger condition open and the card's VERIFY red.
 * That count drops by itself when the oldest note leaves the window, with nothing fixed (replay,
 * Dec 27 2026: filed 23:37Z, cleared 08:37Z, cause fixed a day later), so clearing only lets a new
 * burst file again; the card itself is never cancelled on it (resolved-alert-card-sweep.js
 * clearsByAgeing, BRO-10361).
 */
function repeatRejections({ nowMs, handBacks, floors = FLOORS, fresh = true }) {
  const by = new Map();
  for (const h of handBacks || []) {
    if (!h || !Number.isFinite(h.ms) || h.ms > nowMs || nowMs - h.ms > floors.repeatRejectWindowH * HOUR) continue;
    for (const full of new Set((h.names || []).map(String))) {
      const e = by.get(full) || { cards: new Set(), newestMs: -Infinity };
      e.cards.add(h.card); e.newestMs = Math.max(e.newestMs, h.ms);
      by.set(full, e);
    }
  }
  const groups = new Map();
  for (const [full, e] of by) {
    if (e.cards.size < floors.repeatRejectMinCards || (fresh && nowMs - e.newestMs > floors.repeatRejectFreshH * HOUR)) continue;
    const name = checkGroup(full);
    const g = groups.get(name) || { name, cards: new Set(), newestMs: -Infinity, names: new Set() };
    for (const c of e.cards) g.cards.add(c);
    g.newestMs = Math.max(g.newestMs, e.newestMs); g.names.add(full);
    groups.set(name, g);
  }
  return [...groups.values()]
    .sort((a, b) => b.cards.size - a.cards.size || b.newestMs - a.newestMs || (a.name < b.name ? -1 : 1))
    .map((e) => ({ name: e.name, slug: checkSlug(e.name), cards: [...e.cards].sort(), newestMs: e.newestMs, names: [...e.names].sort() }));
}

/** Codex-runner landings from `git log` text in LANDED_LOG_FORMAT prefixed with the commit time: "<ms>\t<log line>". */
function codexLandedEvents(logLines) {
  const out = [];
  for (const raw of String(logLines || '').split('\n')) {
    const i = raw.indexOf('\t');
    if (i < 0) continue;
    const ms = Number(raw.slice(0, i));
    if (Number.isFinite(ms) && landedPerLane(raw.slice(i + 1)).codex > 0) out.push({ ms });
  }
  return out;
}

/**
 * -> { status: 'pass'|'breach'|'unknown', breaches: [{ lane, cls, why }], unknown: [string], facts }
 * `unknown` lists unreadable sources; status is 'unknown' only when nothing was breached and a
 * source was unreadable.
 */
function codexLaneHealth({ nowMs, landed = null, summaries = null, ghRuns = null, lockAgeH = null, login = undefined, handBacks = undefined, floors = FLOORS } = {}) {
  const breaches = []; const unknown = []; const facts = {}; const stand = {};
  const breach = (lane, cls, why) => breaches.push({ lane, cls, why });

  let expMs = NaN; // the stored login's access-token expiry
  // login not passed at all (the backtest: BRO-4799 keeps no history) is skipped; null is unreadable.
  if (login === null) unknown.push('BRO-4799 login stamps');
  else if (login !== undefined) {
    const est = !Number.isFinite(login.accessExpiresMs);
    expMs = est ? login.lastRefreshMs + floors.loginLifeH * HOUR : login.accessExpiresMs;
    if (Number.isFinite(expMs)) {
      facts.loginExpires = `${new Date(expMs).toISOString().slice(0, 16)}Z${est ? ' (estimated from last_refresh)' : ''}`;
      // A saved refresh moves last_refresh (and access_expires) forward, so a stored expiry this far
      // in the past means the refresh at expiry never reached BRO-4799.
      if (nowMs > expMs + floors.loginSaveGraceH * HOUR) {
        breach('codex', 'login-not-saved', `the stored Codex login expired ${facts.loginExpires} and no refreshed login was saved to BRO-4799 in the ${floors.loginSaveGraceH}h since (last_refresh ${Number.isFinite(login.lastRefreshMs) ? `${new Date(login.lastRefreshMs).toISOString().slice(0, 16)}Z` : 'unknown'})`);
      }
    } else unknown.push('BRO-4799 login expiry');
  }

  if (landed === null) unknown.push('git landings');
  else {
    const n = landed.filter((e) => e.ms <= nowMs && nowMs - e.ms <= floors.landedWindowH * HOUR).length;
    facts.landedWindow = n;
    if (n < floors.landedMin) breach('codex', 'landed-low', `${n} Codex card(s) landed on main in the last ${floors.landedWindowH}h (a healthy half-day lands about 10; floor ${floors.landedMin})`);
  }

  if (summaries === null) unknown.push('BRO-4745 summaries');
  else {
    const seen = summaries.filter((c) => c && Number.isFinite(Date.parse(c.createdAt)) && Date.parse(c.createdAt) <= nowMs);
    const runs = seen
      .map((c) => ({ c, ms: Date.parse(c.createdAt), h: parseSummaryHeading(c.body) }))
      .filter((r) => r.h)
      .map(({ c, ms, h }) => ({ ms, lane: laneOfSummary(c.body, ms, ghRuns), f: runnerSummaryFacts(c.body), worked: h.worked }))
      .sort((a, b) => b.ms - a.ms);
    const notes = seen.map((c) => ({ ms: Date.parse(c.createdAt), n: parseStandDownNote(c.body) })).filter((x) => x.n)
      .map(({ ms, n }) => ({ ms, ...n })).sort((a, b) => b.ms - a.ms);
    stand.notes = notes;
    const cloud = runs.filter((r) => r.lane === 'cloud');
    facts.cloudSummaries = cloud.length;
    facts.ghaSummaries12h = runs.filter((r) => r.lane === 'gha' && nowMs - r.ms <= 12 * HOUR).length;
    const cloudNotes = notes.filter((x) => x.lane === 'cloud');
    if (cloudNotes.length && nowMs - cloudNotes[0].ms <= 12 * HOUR) facts.cloudLastStandDown = cloudNotes[0].cls;
    const newestNote = cloudNotes[0] && (!cloud.length || cloudNotes[0].ms > cloud[0].ms) ? cloudNotes[0] : null;
    // A held lock means a run is still working; how long it has held it feeds lock-stale. Any lane's
    // later summary ends that (a gha fallback on slot 0 holds the cloud lane's slot-0 lock).
    if (lockAgeH === null && newestNote && newestNote.cls === 'lock-held' && (!runs.length || newestNote.ms > runs[0].ms) && Number.isFinite(newestNote.holderStartedMs) && nowMs - newestNote.ms <= 3 * HOUR) {
      lockAgeH = (nowMs - newestNote.holderStartedMs) / HOUR;
    }
    if (!cloud.length || nowMs - cloud[0].ms > floors.cloudSilentH * HOUR) {
      const said = newestNote ? `; its last word was a stand-down (${newestNote.cls}): ${newestNote.why.split('\n')[0].slice(0, 90)}` : '';
      breach('cloud', 'no-run', (cloud.length
        ? `no cloud-lane summary for ${((nowMs - cloud[0].ms) / HOUR).toFixed(1)}h (it posts about every 2h)`
        : 'no cloud-lane summary on BRO-4745 at all') + said);
    } else {
      // A stand-down for a blocking reason (login, sandbox, tools, picker, crash) is a run that stopped.
      // The slots of one launch each post the same failure within minutes: count it once per launch.
      const blockedNotes = cloudNotes.filter((x) => !BENIGN_STAND_DOWN.has(x.cls))
        .filter((x, i, a) => !a.slice(i + 1).some((y) => y.cls === x.cls && x.ms - y.ms <= 15 * 60_000))
        .map((x) => ({ ms: x.ms, worked: 0, f: { landed: 0, stop: `did not start (${x.cls}): ${x.why.split('\n')[0]}` } }));
      const recent = [...cloud, ...blockedNotes].sort((a, b) => b.ms - a.ms).filter((r) => nowMs - r.ms <= 12 * HOUR).slice(0, floors.stopStreakOf);
      const blocked = recent.filter((r) => BLOCKING_STOP.test(r.f.stop));
      // The newest summary must itself be blocked, so the breach clears at the first healthy run.
      if (recent.length >= floors.stopStreakMin && blocked.length >= floors.stopStreakMin && BLOCKING_STOP.test(recent[0].f.stop)) {
        breach('cloud', 'stopped', `${blocked.length} of the last ${recent.length} cloud summaries stopped early: ${blocked[0].f.stop.slice(0, 90)}`);
      }
    }
    // Judged on the parsed stop reason, never the summary body: bodies quote card titles and check output.
    const diskStops = cloud.filter((r) => nowMs - r.ms <= 12 * HOUR && DISK_STOP.test(r.f.stop || ''));
    if (diskStops.length && cloud.length && DISK_STOP.test(cloud[0].f.stop || '')) {
      breach('cloud', 'disk-low', `${diskStops.length} cloud summary(ies) in 12h stopped on disk: ${diskStops[0].f.stop.slice(0, 90)}`);
    }
    const win = cloud.filter((r) => nowMs - r.ms <= floors.cloudLandWindowH * HOUR);
    const worked = win.reduce((a, r) => a + r.worked, 0);
    // "Working but landing nothing" needs a lane that is working NOW: when its newest run is old the lane is
    // quiet, which cloud:no-run judges (the 10-20 03:37 false alarm judged 4h-old runs, BRO-6134).
    const activeNow = win.length > 0 && nowMs - win[0].ms <= floors.cloudLandFreshH * HOUR;
    if (cloud.length && activeNow && win.length >= 2 && worked >= floors.cloudLandMinWorked && win.every((r) => r.f.landed === 0)) {
      breach('cloud', 'landed-none', `the cloud lane worked ${worked} card(s) in ${win.length} runs over ${floors.cloudLandWindowH}h and landed none`);
    }
  }

  if (ghRuns === null) unknown.push('codex-runner.yml run list');
  else {
    // A run that had not ended at nowMs is unfinished then, even if it has a conclusion now (hour-earlier replay).
    const runs = ghRuns.filter((r) => Number.isFinite(r.startMs) && r.startMs <= nowMs)
      .map((r) => (Number.isFinite(r.endMs) && r.endMs > nowMs ? { ...r, conclusion: null } : r))
      .sort((a, b) => b.startMs - a.startMs);
    facts.ghaRuns = runs.length;
    if (runs.length) {
      if (nowMs - runs[0].startMs > floors.ghaSilentH * HOUR) {
        breach('gha', 'no-run', `no codex-runner.yml run for ${((nowMs - runs[0].startMs) / HOUR).toFixed(1)}h (cron 01/06/11/16/21 UTC)`);
      } else {
        const done = runs.filter((r) => r.conclusion).slice(0, 2);
        // A newest run still going past the stand-down length is the lane working right now, whatever
        // the two finished runs before it did (BRO-6134: the 10-20 00:17 run resumed work mid-stand-down).
        const workingNow = !runs[0].conclusion && nowMs - runs[0].startMs >= floors.ghaStandDownMin * 60_000;
        if (workingNow) facts.ghaWorkingNow = true;
        // Only the stand-down verdict yields to it: two finished failures stay a failing lane until a run succeeds.
        if (!workingNow && done.length === 2 && done.every((r) => r.conclusion === 'success' && r.durationMin < floors.ghaStandDownMin)) {
          // The run's own stand-down note says why (BRO-6139). Deliberate (the login may refresh during
          // the run, so the gha lane steps aside) only while the stored login's expiry is within one run
          // of that firing: E6 was this very stand-down stuck on for days by a gate that never cleared.
          // The login check above covers a refresh that never comes.
          const why = done.map((r) => (stand.notes || []).find((x) => x.lane === 'gha' && x.ms >= r.startMs - 60_000 && x.ms <= (Number.isFinite(r.endMs) ? r.endMs : nowMs) + 5 * 60_000));
          // Judged against the expiry the stand-down itself saw (its note's stamp), else the stored one now.
          const nearExpiry = (r, x) => {
            const e = Number.isFinite(x.loginExpiresMs) ? x.loginExpiresMs : expMs;
            return Number.isFinite(e) && r.startMs >= e - floors.ghaRefreshWindowH * HOUR && r.startMs <= e + floors.loginSaveGraceH * HOUR;
          };
          if (why.every((x, i) => x && x.cls === 'login-refresh' && nearExpiry(done[i], x))) facts.ghaStandDown = 'login-refresh (deliberate, login expiry near)';
          else {
            const said = why.find((x) => x && x.cls !== 'login-refresh');
            const stuck = !said && why.some((x) => x && x.cls === 'login-refresh');
            const detail = said ? ` (${said.cls}: ${said.why.split('\n')[0].slice(0, 90)})`
              : stuck ? ` (login-refresh, but the stored login expires ${facts.loginExpires || 'at an unreadable time'}, not within a run of these firings: the stand-down is stuck on)`
                : ' and said nothing';
            breach('gha', 'stand-down', `the last 2 codex-runner.yml runs ended green in ${done.map((r) => Math.round(r.durationMin)).join(' and ')} min: the lane did no work${detail}`);
          }
        } else if (done.length === 2 && done.every((r) => r.conclusion === 'failure')) {
          breach('gha', 'failing', 'the last 2 codex-runner.yml runs failed');
        }
      }
    }
  }

  // Advisory source: not passed (the backtest) is skipped, unreadable is a fact. It never makes
  // health "unknown", because that would stop every other condition from resolving.
  // Slugs of the checks still at the card count inside the window, however old their newest note.
  let repeatOpen = [];
  if (handBacks === null) facts.repeatRejections = 'hand-back notes unreadable';
  else if (handBacks !== undefined) {
    const repeats = repeatRejections({ nowMs, handBacks, floors });
    repeatOpen = repeatRejections({ nowMs, handBacks, floors, fresh: false }).map((r) => r.slug);
    facts.repeatRejections = repeats.slice(0, 10).map((r) => `${r.cards.length} cards: ${r.name.slice(0, 100)}`);
    if (nowMs >= floors.repeatRejectLiveFromMs) {
      for (const r of repeats) {
        // The tests inside a grouped file, so the card names what failed and not only where.
        const within = r.names.filter((n) => n !== r.name).map((n) => n.slice(r.name.length + 2)).join('; ').slice(0, 200);
        breach('codex', `${REPEAT_REJECTION}${r.slug}`, `${r.cards.length} different cards in the last ${floors.repeatRejectWindowH}h were turned back by the same check, ${r.name}${within ? ` [${within}]` : ''} (cards ${r.cards.slice(0, 8).join(', ')}; newest ${((nowMs - r.newestMs) / HOUR).toFixed(1)}h ago)`);
      }
    }
  }

  if (lockAgeH !== null && Number.isFinite(lockAgeH)) {
    facts.lockAgeH = lockAgeH;
    if (lockAgeH > floors.lockStaleH) breach('cloud', 'lock-stale', `the runner lock stamp is ${lockAgeH.toFixed(1)}h old (a run ends within ~5h)`);
  }

  return { status: breaches.length ? 'breach' : (unknown.length ? 'unknown' : 'pass'), breaches, unknown, facts, repeatOpen };
}

/**
 * Two consecutive hourly evaluations (now and an hour ago, from the same inputs) must breach
 * the same lane:class before a card is filed. -> breaches confirmed [{ lane, cls, why }]
 */
function confirmedBreaches(inputs, { consecutive = 2 } = {}) {
  const now = codexLaneHealth(inputs);
  if (consecutive <= 1) return { now, prev: [], confirmed: now.breaches };
  const prev = [];
  for (let k = 1; k < consecutive; k++) prev.push(codexLaneHealth({ ...inputs, nowMs: inputs.nowMs - k * HOUR }));
  const confirmed = now.breaches.filter((b) => prev.every((p) => p.breaches.some((x) => x.lane === b.lane && x.cls === b.cls)));
  return { now, prev, confirmed };
}

module.exports = { DISK_STOP, FLOORS, BLOCKING_STOP, BENIGN_STAND_DOWN, codexLandedEvents, codexLaneHealth, confirmedBreaches, repeatRejections, checkSlug, checkGroup, REPEAT_REJECTION, isRepeatRejectionKey, isRepeatRejection, repeatRejectionCardCap, breachesForTrustLadder, conditionSourceReadable, strictExitCode, strictRunCannotTell, NO_SOURCE_READABLE, HAND_BACKS_UNREADABLE, ARMED_CLASSES, WATCH_ONLY_CLASSES, isArmedClass, alarmMode, alertPlan, liveConditionKeys, clearedRepeatCards, openRepeatCards, recurrenceNote, runnerLandedCards, repeatShownClean };
