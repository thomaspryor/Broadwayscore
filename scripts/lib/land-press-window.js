'use strict';
// BRO-8903: hold NON-URGENT code landings during a Broadway press-night window.
// Every land pushed to main starts a full Test Suite fan-out (about 13 jobs x 50 runner-minutes) plus ~5 other workflows;
// 15 landings in two hours on Galileo night queued 83 jobs behind the opening-night work. Pure decision here; the CLI
// (scripts/land-press-window-check.js) gathers git and shows.json inputs, land.yml's Land job parks a held run, and the
// land-retry sweep (scripts/land-retry-cancelled.js) skips a held run until its hold ends.
//
// The window is NOT defined here: it is WINDOWS.protect from scripts/lib/press-night-clock.js (BRO-8907), Broadway scope,
// so there is one definition of "a press night is on". This file adds only the decision around it.
//
// Safety rules (CLAUDE.md rule 19: a new gate must never be able to make main unlandable):
//   * Advisory first. mode 'advisory' (default) reports what it WOULD hold and holds nothing; 'enforce' holds; 'off' skips.
//   * A hold always expires: until = min(window end, now + MAX_HOLD_MS). An unreadable calendar holds only UNKNOWN_HOLD_MS.
//   * Urgent landings are never held: a PRESS-WINDOW-BYPASS trailer, a LANE-FREEZE-BYPASS trailer (a deliberate lane fix),
//     the main-red and go-live lanes, a diff that touches only opening-night/press-night files, and a diff of inert files
//     only (data, docs) which starts no code fan-out.
const { WINDOWS, pressNightWindow } = require('./press-night-clock');
const { findOverride: findLaneBypass } = require('./lane-code-freeze');

const MIN_REASON = 15;
// Line-anchored, no leading whitespace or quote marker (a quoted revert body does not count); the reason needs words.
const BYPASS_RE = /^PRESS-WINDOW-BYPASS:[ \t]*(.{15,}?)[ \t]*$/im;
const HOLD_WINDOW = 'protect';
const HOLD_SCOPE = 'broadway';
const MIN = 60000;
const MAX_HOLD_MS = 10 * 3600000; // longer than protect (-3h..+6h = 9h) plus slack, so an overlapping night can extend a hold
const UNKNOWN_HOLD_MS = 60 * MIN; // calendar unreadable: fail safe for one hour, then land (never hold forever)
const DRAIN_MS = 3 * 3600000; // after a hold ends, resume held landings one per sweep for this long (no burst at window end)
const STUCK_GRACE_MS = DRAIN_MS + 90 * MIN; // a run still parked this far past its hold end was never released by the drain: alert
const PRUNE_AGE_MS = 6 * 3600000; // the Land job's admit step deletes hold refs this far past their end (it has contents: write)
const HOLD_REF_PREFIX = 'refs/land-hold/';

// Branch lanes that are urgent by name (land/<name>): the main-red lane and the go-live lane.
const URGENT_BRANCH_RE = /(^|[\/-])(main-red|go-live|golive|hotfix|press-night-fix)([\/-]|$)/i;
// Files that ARE the opening-night pipeline: a fix to them during the window is the work the window protects.
const PRESS_NIGHT_FILE_RE = /^(scripts\/lib\/opening-night-lane\/|scripts\/(opening-night|press-night)[^/]*$|scripts\/lib\/(opening-night|press-night)[^/]*$|\.github\/workflows\/(opening-night|press-night)[^/]*\.yml$|tests\/unit\/(opening-night|press-night)[^/]*$)/;
// Files that start no code fan-out (kept in step with land-branch.js INERT_FOR_VERIFICATION_RE; a test pins the sample).
const INERT_RE = /^(data\/|public\/data\/|public\/images\/shows\/|cloud-memory\/|memory\/|docs\/)|^public\/opening-night-status\.json$|\.(md|jsonl|log|txt)$/;

/** First PRESS-WINDOW-BYPASS reason (>= 15 chars, with words) in the commit messages, else null. */
function findBypass(commitMessages = []) {
  for (const m of commitMessages) {
    const hit = BYPASS_RE.exec(String(m || ''));
    if (hit && /[A-Za-z]{3}/.test(hit[1])) return hit[1];
  }
  return null;
}

function normMode(m) {
  const v = String(m == null ? '' : m).trim().toLowerCase();
  if (v === 'enforce' || v === '1' || v === 'true') return 'enforce';
  if (v === 'off' || v === '0' || v === 'false' || v === 'disabled') return 'off';
  return 'advisory';
}

/**
 * Which urgent exemption applies to this landing, else null. Order is the reporting order.
 * @param {{branch?:string, changedFiles?:string[], commitMessages?:string[]}} a
 */
function urgentReason({ branch = '', changedFiles = [], commitMessages = [] } = {}) {
  const bypass = findBypass(commitMessages);
  if (bypass) return { kind: 'bypass', detail: bypass };
  const lane = findLaneBypass(commitMessages);
  if (lane) return { kind: 'lane-bypass', detail: lane };
  const b = String(branch).replace(/^refs\/heads\//, '');
  if (URGENT_BRANCH_RE.test(b)) return { kind: 'urgent-lane', detail: b };
  const files = changedFiles.map(String).filter(Boolean);
  if (files.length && files.every((f) => INERT_RE.test(f))) return { kind: 'inert-only', detail: `${files.length} inert file(s)` };
  if (files.length && files.every((f) => PRESS_NIGHT_FILE_RE.test(f) || INERT_RE.test(f))) return { kind: 'press-night-fix', detail: `${files.length} opening-night file(s)` };
  return null;
}

/**
 * The hold decision for one landing.
 * @param {object} a  shows (array, or null when shows.json is unreadable), nowMs, branch, changedFiles[], commitMessages[],
 *   mode ('advisory' | 'enforce' | 'off', default advisory)
 * @returns {{status:'allow'|'hold'|'unknown-hold'|'off', mode, wouldHold:boolean, hold:boolean, reason:string, untilMs:number|null,
 *   until:string|null, urgent:object|null, nights:object[], skipped:string[]}}
 *   hold: true only when the landing must be parked NOW (enforce mode and status hold/unknown-hold).
 */
function decideLandHold({ shows = null, nowMs = Date.now(), branch = '', changedFiles = [], commitMessages = [], mode } = {}) {
  const m = normMode(mode);
  const base = { mode: m, wouldHold: false, hold: false, untilMs: null, until: null, urgent: null, nights: [], skipped: [] };
  if (m === 'off') return { ...base, status: 'off', reason: 'LAND_PRESS_HOLD=off' };
  if (!Number.isFinite(nowMs)) return { ...base, status: 'allow', reason: 'invalid current time: not holding (a hold must never block on bad input)' };
  const urgent = urgentReason({ branch, changedFiles, commitMessages });
  if (urgent) return { ...base, status: 'allow', urgent, reason: `urgent landing allowed: ${urgent.kind} (${urgent.detail})` };
  const w = pressNightWindow(shows, nowMs, { window: HOLD_WINDOW, scope: HOLD_SCOPE });
  const finish = (status, reason, untilMs) => {
    const wouldHold = status !== 'allow';
    return { ...base, status, reason, wouldHold, hold: wouldHold && m === 'enforce', untilMs, until: untilMs ? new Date(untilMs).toISOString() : null, nights: w.nights, skipped: w.skipped };
  };
  if (w.state === 'active') {
    // Overlapping nights are already merged into spans by the shared window, so a hold extends across them.
    const span = w.spans.find((s) => nowMs >= s.startMs && nowMs <= s.endMs) || w.spans[0];
    const untilMs = Math.min(span.endMs, nowMs + MAX_HOLD_MS);
    return finish('hold', `Broadway press night in window: ${span.showIds.join(', ')}; hold until ${new Date(untilMs).toISOString()}`, untilMs);
  }
  if (w.state === 'unknown') {
    const why = Array.isArray(shows) ? `embargo unusable for ${w.skipped.join(', ')}` : 'shows.json unavailable';
    return finish('unknown-hold', `press-night calendar unknown (${why}): fail safe, hold for ${UNKNOWN_HOLD_MS / MIN} min only`, nowMs + UNKNOWN_HOLD_MS);
  }
  return finish('allow', 'no Broadway press night in the protect window', null);
}

// ---- hold refs (shared state between the parked Land run and the retry sweep) ------------------------------------------
// refs/land-hold/<runId>-<untilMs>: written by the Land job when it parks for a hold, read by the sweep, which skips the
// run until untilMs. A ref past its end is released by the sweep. State lives in refs, like land-mutex.js.
function holdRefName(runId, untilMs) { return `${HOLD_REF_PREFIX}${runId}-${Math.floor(untilMs)}`; }

/** `git ls-remote origin 'refs/land-hold/*'` text -> [{ref, runId, untilMs}]. Malformed refs are ignored. */
function parseHoldRefs(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const ref = line.trim().split(/\s+/)[1];
    const m = ref && /^refs\/land-hold\/(\d+)-(\d{10,})$/.exec(ref);
    if (m) out.push({ ref, runId: m[1], untilMs: Number(m[2]) });
  }
  return out;
}

/**
 * The sweep's view of the holds.
 * @returns {{holdUntil: Map<string,number>, active:boolean, draining:boolean, stuck:object[], prune:object[]}}
 *   holdUntil: runId -> untilMs for holds still in force; draining: a hold ended recently, resume one run per sweep;
 *   stuck: refs past STUCK_GRACE (the caller alerts only when that run is STILL parked); prune: refs old enough to delete
 *   (done by the Land job's admit step, not the sweep).
 */
function holdState(refs, nowMs = Date.now()) {
  const holdUntil = new Map();
  let draining = false;
  const stuck = []; const prune = [];
  for (const r of refs || []) {
    if (r.untilMs > nowMs) { holdUntil.set(r.runId, r.untilMs); continue; }
    if (nowMs - r.untilMs <= DRAIN_MS) draining = true;
    if (nowMs - r.untilMs > STUCK_GRACE_MS) stuck.push(r);
    if (nowMs - r.untilMs > PRUNE_AGE_MS) prune.push(r);
  }
  return { holdUntil, active: holdUntil.size > 0, draining, stuck, prune };
}

/** Should the sweep leave this parked run alone? (hold still in force) */
function sweepShouldSkip(runId, state) {
  const until = state && state.holdUntil && state.holdUntil.get(String(runId));
  return until ? { skip: true, untilMs: until } : { skip: false };
}

module.exports = {
  decideLandHold, urgentReason, findBypass, normMode, holdRefName, parseHoldRefs, holdState, sweepShouldSkip,
  BYPASS_RE, MIN_REASON, HOLD_WINDOW, HOLD_SCOPE, MAX_HOLD_MS, UNKNOWN_HOLD_MS, STUCK_GRACE_MS, DRAIN_MS, PRUNE_AGE_MS, HOLD_REF_PREFIX,
  URGENT_BRANCH_RE, PRESS_NIGHT_FILE_RE, INERT_RE, WINDOWS,
};
