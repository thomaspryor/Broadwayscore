/**
 * attempt-memory.js — durable per-card failure memory for the autonomous
 * nightly loop (owner mandate 2026-07-30, task #635: "fix the system so
 * that [it doesn't allow] things to be re-attempted and fail and burn
 * money"). The loop was paused 2026-07-27 (task #599, "groundhog day")
 * because a card that failed overnight had no memory the next night — it
 * looked brand-new and got re-attempted, burning spend on a provably broken
 * card indefinitely.
 *
 * This is a PURE decision layer over the loop's existing append-only ledger
 * (scripts/lib/autonomous-ledger.js) — no new store, no new machinery. It
 * reads `card-fail`/`card-pass`/`auto-approve` entries that carry a
 * `contentHash` (stamped by the executor at write time, see
 * autonomous-run.js's fail()/pass paths) and decides whether a card has
 * failed the same content too many times to keep retrying blind.
 *
 * Policy: a card that failed `maxFailures` times (default 2) IN A ROW with
 * an UNCHANGED content hash is parked. It re-enters the pool the moment
 * either signal says "something changed":
 *   - the card's own content hash changes (the owner edited notes/title —
 *     a different card text deserves a fresh attempt)
 *   - an explicit owner override newer than the last recorded failure (a
 *     manual "clear the park, try again" without editing the text)
 * A `pass`/`auto-approve` in between always resets the streak to zero.
 *
 * Entries written before this feature shipped carry no `contentHash` and are
 * silently excluded from every count — old history can never seed a false
 * park.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO = path.join(__dirname, '..', '..');
const OVERRIDES_PATH = path.join(REPO, 'data', 'audit', 'attempt-memory-overrides.json');

const DEFAULT_MAX_FAILURES = 2;
// BRO-6632: a dispatch whose job never spawned is not a failed fix. It never
// counts toward DEFAULT_MAX_FAILURES (two no-starts used to park a row as
// "automatic fixes kept failing"), but a card refused at every launch must not
// be relaunched forever either, so this many no-starts in a row park it with
// the distinct LAUNCH_REFUSED_PREFIX reason.
const DEFAULT_MAX_NO_STARTS = 3;
const LAUNCH_REFUSED_PREFIX = 'launch-refused:';
// BRO-10086: for checkPark's noStartRetryMs. What refused the launches (a branch since landed, a claim since
// released) is often gone by the next day, and nothing else would offer the card again.
const LAUNCH_REFUSED_RETRY_MS = 24 * 60 * 60 * 1000;
// The reconcilers' ORPHAN rows (digest-autofix, backlog-drain,
// linear-drain-parked) carry outcomeKind 'no-start'; older rows only the note.
const NO_START_NOTE_PREFIX = 'spawn never observed';
// BRO-10086: the runner refused the launch for this Mac's sake (disk, memory, login, job limit). A no-start that
// counts toward nothing at all: another card would have been refused too.
const MACHINE_REFUSED_KIND = 'machine-refused';
const isMachineRefusedOutcome = (e) => !!e && e.event === 'card-fail' && e.outcomeKind === MACHINE_REFUSED_KIND;
function isNoStartOutcome(e) {
  if (!e || e.event !== 'card-fail') return false;
  return isMachineRefusedOutcome(e) || e.outcomeKind === 'no-start' || String(e.note || '').startsWith(NO_START_NOTE_PREFIX);
}

// Stable hash of the content that actually determines what the loop would
// attempt — title + notes. Anything else on the card (priority, tags,
// status) can churn without changing the work itself. 16 hex chars is
// plenty of collision resistance for a few thousand backlog cards and keeps
// ledger lines short.
function computeContentHash(card) {
  const basis = `${(card && card.name) || ''}\n${(card && card.notes) || ''}`;
  return crypto.createHash('sha256').update(basis, 'utf8').digest('hex').slice(0, 16);
}

// This card's chronological attempt outcomes, derived from the shared
// ledger. Only ledger lines carrying a `contentHash` count.
//
// `recovery` events (a crashed run's stranded card, un-wedged at the start
// of the next run — see autonomous-run.js's runRecovery()) count as a `fail`
// too when their action was 'fail': a card that repeatedly crashes the
// executor is exactly the "burn money forever" case attempt-memory exists to
// stop, not a different category from a normal checks-failed card-fail.
function attemptOutcomesForCard(ledgerEntries, cardId) {
  const outcomes = [];
  for (const e of ledgerEntries || []) {
    if (!e || e.cardId !== cardId || !e.contentHash) continue;
    // Guard malformed ts (BRO-3868, same posture as dispatch-reconcile.js's
    // outcomeWindowTs callers): an entry we can't place chronologically must
    // not enter the sort below with a NaN sort key — the sort comparator
    // would degrade to unstable/arbitrary placement for it, which is exactly
    // the file-order-as-chronology bug this sort exists to prevent, just
    // reintroduced for one row instead of all of them.
    if (!Number.isFinite(new Date(e.ts).getTime())) continue;
    if (isMachineRefusedOutcome(e)) continue;
    if (isNoStartOutcome(e)) {
      outcomes.push({ ts: e.ts, contentHash: e.contentHash, outcome: 'no-start', reason: e.note || null });
    } else if (e.event === 'card-fail' || (e.event === 'recovery' && /^fail:/.test(e.note || ''))) {
      outcomes.push({ ts: e.ts, contentHash: e.contentHash, outcome: 'fail', reason: e.note || null });
    } else if (e.event === 'card-pass' || e.event === 'auto-approve') {
      outcomes.push({ ts: e.ts, contentHash: e.contentHash, outcome: 'pass', reason: null });
    }
  }
  outcomes.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  return outcomes;
}

// ── Manual park overrides (owner "clear the park, try again" without an edit) ──

function loadParkOverrides(overridesPath = OVERRIDES_PATH) {
  try { return JSON.parse(fs.readFileSync(overridesPath, 'utf8')); }
  catch { return {}; }
}

function saveParkOverride(cardId, overridesPath = OVERRIDES_PATH) {
  const overrides = loadParkOverrides(overridesPath);
  overrides[cardId] = new Date().toISOString();
  fs.mkdirSync(path.dirname(overridesPath), { recursive: true });
  const tmp = `${overridesPath}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(overrides, null, 2) + '\n');
  fs.renameSync(tmp, overridesPath);
  return overrides[cardId];
}

/**
 * Should this card be skipped as "parked: failed twice unchanged"?
 * @param {Array} ledgerEntries - full ledger (readEntries().entries), any order.
 * @param {string} cardId
 * @param {string} currentContentHash - computeContentHash() of the FRESH card.
 * @param {object} [opts]
 * @param {number} [opts.maxFailures] - default 2.
 * @param {number} [opts.noStartRetryMs] - a launch-refused park lasts this long after the newest no-start, then one
 *   more try is allowed. Default: until the card is edited.
 * @param {number} [opts.nowMs]
 * @param {object} [opts.overrides] - { [cardId]: isoTimestamp } — cardId → when the
 *   owner cleared the park. Failures at or before that timestamp never count.
 * @returns {{parked: boolean, failureStreak: number, reason: string|null}}
 */
function checkPark(ledgerEntries, cardId, currentContentHash, opts = {}) {
  const maxFailures = Number.isInteger(opts.maxFailures) ? opts.maxFailures : DEFAULT_MAX_FAILURES;
  const maxNoStarts = Number.isInteger(opts.maxNoStarts) ? opts.maxNoStarts : DEFAULT_MAX_NO_STARTS;
  const overrides = opts.overrides || {};
  const outcomes = attemptOutcomesForCard(ledgerEntries, cardId);
  if (!outcomes.length) return { parked: false, failureStreak: 0, reason: null };

  const overrideAt = overrides[cardId] ? new Date(overrides[cardId]).getTime() : null;

  // Walk newest → oldest, counting a consecutive run of failures on the
  // CURRENT hash. Stop at the first pass, the first hash mismatch (the card
  // was edited), or the first entry that predates an owner override.
  // No-starts are stepped over (they neither count nor break the streak);
  // noStartRun counts only the no-starts newer than any real outcome.
  const streak = [];
  let noStartRun = 0;
  let newestNoStartMs = null;
  let sawRealOutcome = false;
  for (let i = outcomes.length - 1; i >= 0; i--) {
    const o = outcomes[i];
    if (overrideAt !== null && new Date(o.ts).getTime() < overrideAt) break;
    if (o.contentHash !== currentContentHash) break;
    if (o.outcome === 'no-start') {
      if (!sawRealOutcome) noStartRun++;
      if (newestNoStartMs === null) newestNoStartMs = new Date(o.ts).getTime();
      continue;
    }
    sawRealOutcome = true;
    if (o.outcome !== 'fail') break;
    streak.push(o);
  }

  if (streak.length < maxFailures) {
    const retryDue = Number.isFinite(opts.noStartRetryMs) && newestNoStartMs !== null
      && (opts.nowMs ?? Date.now()) - newestNoStartMs >= opts.noStartRetryMs;
    if (noStartRun >= maxNoStarts && !retryDue) {
      return {
        parked: true,
        kind: 'launch-refused',
        failureStreak: streak.length,
        noStartStreak: noStartRun,
        reason: `${LAUNCH_REFUSED_PREFIX} ${noStartRun} dispatches in a row never started a job (refused at launch) — fix the launch refusal or clear the park to retry`,
      };
    }
    return { parked: false, failureStreak: streak.length, noStartStreak: noStartRun, reason: null };
  }

  // The "parked: " prefix is a load-bearing contract — scripts/autonomous-email.js
  // matches it via /^parked:/ to surface this in the owner's morning digest
  // (task #635/#637). Don't change the prefix here without updating that regex,
  // and don't reuse "parked:" for any other preFilter reason elsewhere.
  const reasons = streak.slice(0, 2).reverse().map(o => o.reason).filter(Boolean);
  const reason = `parked: failed ${streak.length}x unchanged${reasons.length ? ` (${reasons.join(' | ')})` : ''} — edit the card or clear the park to retry`;
  return { parked: true, kind: 'failed', failureStreak: streak.length, noStartStreak: noStartRun, reason };
}

module.exports = {
  DEFAULT_MAX_FAILURES,
  DEFAULT_MAX_NO_STARTS,
  LAUNCH_REFUSED_PREFIX,
  LAUNCH_REFUSED_RETRY_MS,
  NO_START_NOTE_PREFIX,
  isNoStartOutcome,
  MACHINE_REFUSED_KIND,
  isMachineRefusedOutcome,
  OVERRIDES_PATH,
  computeContentHash,
  attemptOutcomesForCard,
  loadParkOverrides,
  saveParkOverride,
  checkPark,
};
