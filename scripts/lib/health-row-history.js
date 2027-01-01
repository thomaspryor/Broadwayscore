/**
 * health-row-history.js: every time a health row came and went (BRO-9840).
 *
 * "BSC Daily: <row>" fix cards close on check-health-row-absent.js. It used to pass as soon as ONE
 * daily check did not list the row. Rows flap, so cards closed with nothing fixed: of 159 visitor-row
 * cards closed 2026-10-21..12-23, 98 came back or had never cleared. A visitor-facing row now has to
 * stay gone QUIET_DAYS before that check passes (replayed on those cards: 82 of the 98 stopped).
 *
 * This module is the pure bookkeeping, shared by:
 *   health-check.js              updates it once per CI run (health-check-history.json, copied to the snapshot)
 *   check-health-row-absent.js   the quiet rule
 *   recurrence-detector.js       a return on a still-open card is a new case even though no card is filed
 *   autonomous-email-render.js, digest-autofix.js   "back for the Nth time"
 *
 * Shape: { [number-free row key]: { name, ep: [[fromIso, toIso], ...], absentSince?, returnedAt?, reports?, silent? } }
 *   to           last run that listed the row
 *   absentSince  first run that MEASURED it gone; unset while it is open
 *   returnedAt   last time it came back after any measured absence, even one under a day (a fix failed)
 *   reports      it also emits a pass when healthy, so a run without the row at all did not measure it
 *   days         { 'YYYY-MM-DD': 'listed' | 'gone' | 'unmeasured' }: what that day's last run said, newest 3 days
 *   silent       the newest run did not measure it: neither present nor gone, so it cannot count as fixed
 * A row with no record was not listed in KEEP_MS, so nothing is owed.
 * Only CI writes it, so rows only the owner's Mac can fully measure (rowRequiresLive) are exempt, and --live reads one up to a
 * day old (safe: a live "present" fails first).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { rowMatchKey, rowRequiresLive } = require('./health-row-check-cmd.js');
const { numberFreeTitle } = require('./card-dedupe.js');
const { classifyHealthCheck } = require('./digest-audience.js');

const DAY_MS = 86400000;
const QUIET_DAYS = 21; // same bar as recurrence-detector's class quiet days
const NEW_EPISODE_GAP_MS = 36 * 3600000; // gone for less than this is one flapping appearance, not a return
const KEEP_MS = 120 * DAY_MS;
// Built from the 55 daily snapshots in git history; read only while no live history exists.
const SEED_FILE = path.join(__dirname, 'health-row-history-seed.json');

const historyKey = (name) => numberFreeTitle(rowMatchKey(name));
/** How an open row stood in the owner email that day, most visible first. */
const OPEN_RANK = ['listed', 'held', 'minor'];
const OPEN_STATES = new Set(OPEN_RANK);
const isOpen = (r) => r.status === 'warn' || r.status === 'error';
/** A check that did not measure anything says nothing about its row: neither present nor gone. */
const saysNothing = (r) => r.unmeasurable === true || (!isOpen(r) && /^\s*skipped\b/i.test(String(r.message || '')));
const measuredName = (name) => String(name).replace(/\s*\(unmeasurable here\)$/, '');

function readSeed() {
  try { return JSON.parse(fs.readFileSync(SEED_FILE, 'utf8')); } catch { return null; }
}

/** The history a snapshot carries, else the committed seed, else null. */
function historyOf(snapshot) {
  const h = snapshot && snapshot.rowHistory;
  return h && typeof h === 'object' && Object.keys(h).length ? h : readSeed();
}

/**
 * PURE. One run's results folded into the history. `dayState(row)` says how an open row stands in the owner email that
 * day: 'listed' (default), 'held' (a warning still too new for the list) or 'minor' (a low-urgency row it never lists).
 */
function updateRowHistory(prev, results, nowIso, { dayState = () => 'listed' } = {}) {
  const now = Date.parse(nowIso);
  const out = {};
  for (const [k, v] of Object.entries(prev || {})) if (v && Array.isArray(v.ep) && v.ep.length) out[k] = { ...v, ep: v.ep.map((e) => [...e]) };
  const rows = (Array.isArray(results) ? results : []).filter((r) => r && typeof r.name === 'string');
  const open = new Map();
  const states = new Map();
  const silent = new Set();
  const passed = new Set();
  for (const r of rows) {
    if (saysNothing(r)) silent.add(historyKey(measuredName(r.name)));
    else if (isOpen(r)) {
      const key = historyKey(r.name);
      open.set(key, r.name);
      // Two rows can share a key: the day keeps the more visible of the two.
      states.set(key, OPEN_RANK.find((s) => s === states.get(key) || s === dayState(r)));
    }
    else passed.add(historyKey(r.name));
  }
  for (const [key, name] of open) {
    const v = out[key] || (out[key] = { name, ep: [] });
    v.name = name;
    const last = v.ep[v.ep.length - 1];
    if (last && !(v.absentSince && now - Date.parse(v.absentSince) >= NEW_EPISODE_GAP_MS)) last[1] = nowIso;
    else v.ep.push([nowIso, nowIso]);
    if (v.absentSince) v.returnedAt = nowIso;
    delete v.absentSince;
  }
  for (const [key, v] of Object.entries(out)) {
    if (passed.has(key)) v.reports = true;
    const unmeasured = !open.has(key) && !passed.has(key) && (silent.has(key) || v.reports === true);
    if (unmeasured) v.silent = true; else delete v.silent;
    if (!open.has(key) && !unmeasured && !v.absentSince) v.absentSince = nowIso;
    v.days = { ...v.days, [nowIso.slice(0, 10)]: open.has(key) ? states.get(key) : unmeasured ? 'unmeasured' : 'gone' };
    for (const d of Object.keys(v.days).sort().slice(0, -3)) delete v.days[d];
    v.ep = v.ep.filter((e) => now - Date.parse(e[1]) <= KEEP_MS);
    if (!v.ep.length) delete out[key];
  }
  return out;
}

/**
 * PURE. The two rules that decide what the email lists, for updateRowHistory's `dayState`: the snapshot filter, and the
 * 48h hold as it will stand when the email is drawn (from 12:00 UTC; the check itself can run ten hours earlier).
 */
const emailDayState = (firstSeen, inSnapshot, nowIso) => {
  const drawnMs = Math.max(Date.parse(nowIso), Date.parse(`${nowIso.slice(0, 10)}T12:00:00Z`));
  const { isSettling } = require('./health-first-seen.js');
  return (r) => (!inSnapshot(r) ? 'minor' : isSettling({ ...r, firstSeen: (firstSeen || {})[r.name] }, r.status, drawnMs) ? 'held' : 'listed');
};

/** PURE. -> null when the row has no history, else its appearances and when the quiet rule is met. */
function rowRecord(history, name) {
  const v = history && history[historyKey(name)];
  if (!v || !Array.isArray(v.ep) || !v.ep.length) return null;
  const lastSeenMs = Date.parse(v.ep[v.ep.length - 1][1]);
  if (!Number.isFinite(lastSeenMs)) return null;
  return {
    times: v.ep.length,
    firstEver: v.ep[0][0],
    returnedAt: v.returnedAt || v.ep[v.ep.length - 1][0],
    measuredGone: !!v.absentSince && !v.silent,
    lastSeenMs,
    quietUntilMs: lastSeenMs + QUIET_DAYS * DAY_MS,
    episodes: v.ep,
  };
}

/**
 * PURE. The wait still owed by an absent row, or null when it may count as fixed.
 * Visitor-facing rows only, and only ones CI measures itself. HEALTH_ROW_QUIET_DISABLED=1 restores "absent once is enough".
 */
function quietWait(history, name, nowMs = Date.now(), env = process.env) {
  if (env.HEALTH_ROW_QUIET_DISABLED === '1' || !quietRuleApplies(name)) return null;
  const rec = rowRecord(history, name);
  if (!rec || (rec.quietUntilMs <= nowMs && rec.measuredGone)) return null;
  // Long enough, but nobody measured it gone: look again in a week.
  return rec.quietUntilMs > nowMs ? rec : { ...rec, quietUntilMs: nowMs + 7 * DAY_MS };
}

const quietRuleApplies = (name) => !rowRequiresLive(name) && classifyHealthCheck({ name }) === 'visitors';

/** PURE. True on the day a row finishes its quiet wait: the only time the email may say "fixed". */
function justConfirmed(history, name, nowMs = Date.now()) {
  const rec = quietRuleApplies(name) ? rowRecord(history, name) : null;
  return !!rec && rec.measuredGone && rec.quietUntilMs <= nowMs && nowMs - rec.quietUntilMs < DAY_MS;
}

/**
 * PURE (BRO-10187). The one number for "do problems keep coming back": how many visitor-facing problems listed in a
 * Monday-to-Sunday week were first seen 7 or more days earlier. A new problem is not counted, one that flaps is counted
 * once, and one that never clears is counted every week, so it falls only when old problems really stop.
 */
function oldProblemsInWeek(history, weekStartMs) {
  const end = weekStartMs + 7 * DAY_MS - 1;
  const names = [];
  for (const v of Object.values(history || {})) {
    if (!v || !Array.isArray(v.ep) || !v.ep.length || !quietRuleApplies(v.name)) continue;
    const first = Date.parse(v.ep[0][0]);
    if (v.ep.some(([a, b]) => { const to = Math.min(Date.parse(b), end); return Math.max(Date.parse(a), weekStartMs) <= to && to - first >= 7 * DAY_MS; })) names.push(v.name);
  }
  return names;
}
const mondayOf = (ms) => { const d = new Date(ms); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); };

/** The sentence the morning email shows: last full week, and the four before it. null without enough history. */
function oldProblemsLine(history, nowMs = Date.now()) {
  if (!history || !Object.keys(history).length) return null;
  const last = mondayOf(nowMs) - 7 * DAY_MS;
  // A week can only hold an "old" problem once the history itself is 7 days old; an earlier week would read as a false 0.
  const began = Math.min(...Object.values(history).filter((v) => v && Array.isArray(v.ep) && v.ep.length).map((v) => Date.parse(v.ep[0][0])));
  const weeks = [4, 3, 2, 1, 0].map((w) => last - w * 7 * DAY_MS).filter((ms) => ms >= began + 7 * DAY_MS);
  if (!weeks.length) return null;
  const counts = weeks.map((ms) => oldProblemsInWeek(history, ms).length);
  const now = counts.pop();
  return `Old problems still showing up: ${now} in the week of ${isoDay(last)}${counts.length ? ` (${counts.length === 1 ? 'the week' : `the ${counts.length} weeks`} before: ${counts.join(', ')})` : ''}. It should fall.`;
}

/**
 * PURE (BRO-10359, Tom: "why can't you test if it worked better today based on your changes from yesterday?"). Today's
 * newest run against the last run of the day before, visitor rows only. Only rows the email lists are counted: on Jan 1
 * 2027 it said "3 today" above an empty list, for one held and two minor rows. `settling` and `shown` are the row names
 * the email being drawn holds back and lists; they settle a row whose hold ran out between the check and the email.
 * null when either day has no recorded run (an email built on yesterday's checks must not say "today").
 */
function dayOverDay(history, nowMs = Date.now(), { settling = [], shown = [] } = {}) {
  const rows = Object.values(history || {}).filter((v) => v && v.days && Array.isArray(v.ep) && v.ep.length && quietRuleApplies(v.name))
    .map((v) => ({ key: historyKey(v.name), ...v }));
  const [today, yesterday] = [isoDay(nowMs), isoDay(nowMs - DAY_MS)];
  if (![today, yesterday].every((d) => rows.some((v) => v.days[d]))) return null;
  const names = (test) => rows.filter(test).map((v) => v.name);
  const [heldKeys, shownKeys] = [settling, shown].map((list) => new Set(list.map(historyKey)));
  const is = (v) => shownKeys.has(v.key) || (v.days[today] === 'listed' && !heldKeys.has(v.key));
  const open = (v) => OPEN_STATES.has(v.days[today]);
  const was = (v) => v.days[yesterday] === 'listed';
  const offList = (v) => ['held', 'minor'].includes(v.days[yesterday]); // open yesterday, only not on the list
  const unread = (v) => v.days[yesterday] === 'unmeasured'; // not gone yesterday, only not checked
  const isNew = (v) => v.ep[0][0].slice(0, 10) >= today;
  return {
    before: names(was).length, now: names(is).length,
    gone: names((v) => was(v) && v.days[today] === 'gone'),
    unmeasured: names((v) => was(v) && v.days[today] === 'unmeasured'),
    eased: names((v) => was(v) && open(v) && !is(v) && !heldKeys.has(v.key)),
    fresh: names((v) => is(v) && !was(v) && !offList(v) && !unread(v) && isNew(v)),
    back: names((v) => is(v) && !was(v) && !offList(v) && !unread(v) && !isNew(v)),
    joined: names((v) => is(v) && offList(v)),
    checkedAgain: names((v) => is(v) && unread(v)),
  };
}

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);
/** First stamp day (midnight UTC) on which the check can pass. */
const recheckDay = (rec) => isoDay(rec.quietUntilMs + DAY_MS);

module.exports = { QUIET_DAYS, NEW_EPISODE_GAP_MS, SEED_FILE, historyKey, historyOf, updateRowHistory, emailDayState, rowRecord, quietRuleApplies, quietWait, justConfirmed, recheckDay, isoDay, oldProblemsInWeek, oldProblemsLine, dayOverDay };
