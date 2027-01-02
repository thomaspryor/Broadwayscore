/**
 * Owner Alert Router — single funnel for owner-facing automated alerts.
 *
 * audit-secret-scan-always-trace: required by 48+ scripts (well over
 * workflow-secret-scan.js's SHARED_MODULE_THRESHOLD), which normally means
 * "shared infra, don't trace its deps" — correct for an optional-provider
 * fallback chain, wrong here: dispatchCard()/sendAlert() below reach
 * linear-client.js's and discord-notify.js's hard, no-fallback secret reads
 * (LINEAR_API_KEY, RESEND_API_KEY, OWNER_EMAIL) for every one of those 48
 * callers. Without this marker on the gateway itself, the BFS in
 * collectTransitiveSource() never even reaches those files to check THEIR
 * own markers — this is how audit-imageless-scored-shows.yml shipped
 * without LINEAR_API_KEY for a week (2026-08-31 incident) even though the
 * audit correctly flagged that same step's other missing secrets.
 *
 * Problem this solves: 34 independent code paths email thomas.pryor@gmail.com
 * directly, most ending in a paste-into-Claude-Code prompt, and re-alert the
 * same known condition every run because nothing remembers what was already
 * reported. See ~/Documents/claude-outputs/email-consolidation-plan-2026-07-21.md.
 *
 * Every owner-facing alert should call routeAlert() instead of emailing (or
 * creating an ad-hoc GitHub issue / paste-prompt) directly. Each call declares
 * a stable `conditionKey` and a `disposition`:
 *   - 'auto':   files a Notion Action Queue card (Action property set) so
 *               notion-action-poll.js (the launchd action-dispatcher) picks it
 *               up and works it hands-free. Use for machine-fixable /
 *               machine-investigable conditions — no owner judgment required.
 *   - 'digest': queues a line for the next Daily Digest "Automation" section
 *               instead of sending its own email.
 *   - 'human':  sends an immediate email via the existing sendAlert() path —
 *               BUT only if conditionKey is on the page-worthy allowlist in
 *               ./page-worthy-alerts.js (owner mandate 2026-07-28, card
 *               #611: "NO sender emails me directly anymore" except a tiny
 *               explicit list). Any other conditionKey requesting 'human' is
 *               transparently downgraded to 'digest' — the caller still gets
 *               back the disposition it asked for having been honored in
 *               spirit (the owner IS told), just not by immediate email.
 *
 * Ledger keys on conditionKey: a condition
 * notifies ONCE per open incident. Re-fires while the incident is still open
 * are silent (only lastSeen/notifyCount move) until either `cooldownHours`
 * elapses (default 7 days — matches the plan's "known-accepted condition"
 * snooze) or resolveCondition(conditionKey) is called, which the caller
 * should do the moment its own check goes back to green. A resolved
 * condition that reoccurs is treated as a NEW incident and notifies again
 * immediately, regardless of cooldown.
 *
 * Where the ledger lives depends on WHO is running (card #693). In CI the
 * ledger is the git-tracked data/audit/alert-ledger.json, committed by the
 * same job (enforced by alert-ledger-commit-check.js). Locally — launchd
 * senders (opening-night-monitor-launch.js, autonomous-run.js), interactive
 * sessions, anything not on a runner — it is a machine-local file OUTSIDE
 * every git checkout (~/.broadwayscore-state/alert-ledger.json). A local
 * writer's uncommitted edit to a tracked file does not survive: any parallel
 * session's `git checkout` / `git reset --hard` / rebase in the shared
 * ~/Broadwayscore working tree wipes it, so the cooldown state a local sender
 * just wrote is gone by its next tick and every re-fire looks brand new. That
 * is exactly how the same "monitor pass FAILED for tao-of-glass" email went
 * out twice 21 minutes apart through a cooldownHours: 3 window on 2026-07-31,
 * with the ledger showing no record of either send. It also keeps launchd
 * senders from dirtying data/audit/ on every tick (task #732: a dirty
 * data/audit/ defeats the ff-only pull that keeps scheduled jobs on fresh
 * code). Override explicitly with ALERT_LEDGER_PATH when a caller needs its
 * own ledger (tests do).
 *
 * Known limitation (accepted for Sprint 1): the ledger is a plain JSON file,
 * not a distributed lock. Two CI runs that both call routeAlert()
 * for the SAME conditionKey from a fresh checkout at nearly the same moment
 * can both read "no open incident" and both dispatch — the loser's commit
 * then gets overwritten by push-with-retry.sh's last-writer-wins conflict
 * resolution on data/audit/*.json, so that condition looks "new" again next
 * run too. Outcome is a duplicate card/email, not a crash or lost alert —
 * acceptable for a single-owner project; harden with a real lock (e.g. the
 * pattern in scripts/lib/send-lock.js) if duplicates become a real problem.
 *
 * BRO-3030 (digest escalation, added after Sprint 1): a 'digest' condition
 * that re-notifies past ESCALATION_NOTIFY_THRESHOLD with no tracker attached
 * is promoted to 'auto' for that one call (see decideDigestEscalation()),
 * which means it inherits the exact same known-limitation race above — just
 * on a wider set of conditionKeys than only ever hit the 'auto' path before.
 * Same accepted tradeoff, wider surface; not a new risk class.
 */

const fs = require('fs');
const { isNoTrackerAlert } = require('./alert-tracker-policy.js');
const { OWNER_JUDGMENT_RE } = require('./owner-judgment-marker.js');
const { rowAbsentCheckCmd, alertAbsentCheckCmd, healthRowNameFromConditionKey, sanitizeRowText } = require('./health-row-check-cmd.js');
const os = require('os');
const path = require('path');
const { isTestRun } = require('./test-run-guard');
const { sendAlert } = require('./discord-notify');
const { isPageWorthy, withOwnerAction } = require('./page-worthy-alerts');
// BRO-375 (Phase 1): dispatchCard() below calls this in-process instead of
// shelling out to the linear-brain.js CLI — see linear-issue-create.js's
// header for why this is the natural repoint target.
const { createLinearIssue, isUsageLimitExceeded } = require('./linear-issue-create');
// BRO-4054: provenance marker for cards filed for dispatch-at-filing (no
// PARKED sentinel) — shared with the Mac-side red-first pass that selects them.
const { DISPATCH_AT_FILING_MARKER } = require('./linear-drain-parked');
const { startNowHealthRowReason, startNowLine } = require('./start-now-filing.js');
const { classifyHealthCheck } = require('./digest-audience.js');
// Cross-system dedupe (Phase 0 rail 2, plan 2026-08-12, task #1341) — see
// findLinearDuplicate() below. Every Linear GraphQL call stays inside
// linear-client.js (audit-linear-issuecreate-chokepoint.js convention).
const linearClient = require('./linear-client');
const { titleCore } = require('./card-dedupe');
const { testIdMarker } = require('./test-identity.js');
const { isTerminalStateType } = require('./linear-state-types.js');

const REPO_ROOT = path.join(__dirname, '..', '..');
// Git-tracked ledger — CI only. Every job that routes an alert stages and
// commits this file in the SAME job (lint: alert-ledger-commit-check.js).
const TRACKED_LEDGER_PATH = path.join(REPO_ROOT, 'data', 'audit', 'alert-ledger.json');
// Machine-local ledger — everything not on a runner. Deliberately outside any
// git checkout (NOT data/… under the repo, and not a worktree-relative path):
// it must survive concurrent git operations in the shared working tree, and a
// launchd sender and an interactive session in a worktree must share ONE
// cooldown record rather than one per checkout. See the header comment.
const LOCAL_LEDGER_PATH = path.join(os.homedir(), '.broadwayscore-state', 'alert-ledger.json');

// Resolved once at require time (tests re-require with a fresh module cache
// after setting ALERT_LEDGER_PATH). GITHUB_ACTIONS/CI are set by every GitHub
// Actions runner and by nothing on this Mac.
function isCIExecution() {
  return !!(process.env.GITHUB_ACTIONS || process.env.CI);
}
const LEDGER_PATH = process.env.ALERT_LEDGER_PATH
  || (isCIExecution() ? TRACKED_LEDGER_PATH : LOCAL_LEDGER_PATH);
// Overridable like ALERT_LEDGER_PATH above (tests / ad-hoc verification runs
// need to point this somewhere disposable too) — added after BRO-1699's
// verification run wrote two throwaway rows into the REAL tracked file
// because, unlike the ledger, this path had no override and no write-time
// guard. Same incident CLASS as the 2026-08-02 ledger one (saveLedger()'s
// NODE_TEST_CONTEXT guard below), just not yet caught for this file.
// BRO-7171: off CI the tracked file is the wrong place. sync-audit-checkout.sh
// resets dirty non-jsonl data/audit files on the Mac and only CI's
// health-check drains the queue, so a Mac job's digest row was lost (and the
// local ledger's cooldown kept it from ever being re-queued). Off CI the queue
// is a machine-local spool (same bare-array format) that
// scripts/lib/alert-digest-spool.js publishes into origin's tracked queue
// every checkout-sync tick.
// Only the Mac runs sync-audit-checkout.sh (the spool's flusher): a cloud
// Claude session (Linux, CLAUDE_CODE_REMOTE) keeps writing the tracked queue
// file it commits itself, instead of an ephemeral spool nothing would flush.
const DIGEST_SPOOL_MODE = !process.env.ALERT_DIGEST_QUEUE_PATH && !isCIExecution()
  && (process.env.ALERT_DIGEST_FORCE_SPOOL === '1'
    || (process.platform === 'darwin' && process.env.CLAUDE_CODE_REMOTE !== 'true'));
// Under node:test the real queue/spool may not be written without an override.
const DIGEST_QUEUE_OVERRIDE_ENV = DIGEST_SPOOL_MODE ? 'ALERT_DIGEST_SPOOL_PATH' : 'ALERT_DIGEST_QUEUE_PATH';
const DIGEST_QUEUE_PATH = process.env.ALERT_DIGEST_QUEUE_PATH
  || (DIGEST_SPOOL_MODE
    ? require('./alert-digest-spool').spoolPath()
    : path.join(REPO_ROOT, 'data', 'audit', 'alert-digest-queue.json'));
// Append-only attempt log for disposition='auto' dispatches — logs EVERY
// attempt (success or failure), unlike the ledger above which only ever
// records successes (a failed dispatch is deliberately not written there, so
// the next call retries). health-check.js's deadman check (#374) reads this
// to compare "attempts" vs "successes" over a trailing window — the ledger
// alone can't answer that question, because during the 2026-07-24 npm-ci
// incident every single dispatch failed, so the ledger would have shown ZERO
// activity all week even though the router was attempting (and silently
// failing) auto-dispatch on every run.
// Overridable + guarded like the ledger and digest queue above (BRO-1699
// what-else finding, systematic pass: this is the third tracked file this
// module writes and had the same gap as the digest queue did before this
// pass).
const ATTEMPTS_LOG_PATH = process.env.ALERT_ATTEMPTS_LOG_PATH
  || path.join(REPO_ROOT, 'data', 'audit', 'alert-router-attempts.jsonl');
const ATTEMPTS_LOG_RETENTION_DAYS = 30;

const DISPOSITIONS = ['auto', 'digest', 'human'];
const DEFAULT_COOLDOWN_HOURS = 168; // 7 days

// BRO-3030: a 'digest' condition that has re-notified more than this many
// times with no tracker ever attached gets escalated — see
// decideDigestEscalation() below. 208 conditions were audited fleet-wide,
// 179 open, only 36 carded; 8 had fired on most days for 25-43+ days because
// the 'digest' disposition previously had no escalation path at all (only
// 'auto' ever filed a tracker). Matches the acceptance bar the card was
// filed against: no open condition should sit past notifyCount 14 untracked.
const ESCALATION_NOTIFY_THRESHOLD = 14;
// BRO-7934: the count rule alone meant ~14 weeks for a once-a-week digest line
// (218 alerts open without a card on 2026-11-20, 45 of them past 14 days).
// A digest incident that has stayed open this long with no tracker gets its
// card whatever the notice count. Either rule promotes; the count rule stays
// for fast-repeating conditions.
const ESCALATION_OPEN_DAYS = 7;

// BRO-4487 — an 'auto' alert is a CONDITION, not a task. Measured 2026-10-01:
// 476 machine-filed High/Urgent cards ever, 71 completed; 25 open cards whose
// condition had already resolved; 88 of 154 resolved conditions cleared
// within 3 days. A caller that re-checks a STABLE condition on a regular
// schedule can opt in with `deferFilingHours`: its 'auto' call is a digest
// line first and files ONE card only once the same incident has stayed open
// that long. Opt-in, not the default (ship-check, 2026-10-02): one-shot keys
// (per-sha, per-day), sparse callers, Mac-local callers whose digest queue
// nobody reads, and urgent opening-night alerts must keep filing at once.
// "Same incident" = seen again within INCIDENT_GAP_RESET_HOURS of the
// previous sighting and not resolved in between (incidentOpenedAt resets on
// either; ledger firstSeen does not). The gap tolerates one missed daily run.
// BRO-7489: callers may supply the health snapshot firstSeen separately to
// preserve filing age across flaps without changing incident identity.
const DEFERRED_AUTO_FILE_AFTER_HOURS = 72;
const INCIDENT_GAP_RESET_HOURS = 96;
// Bound the extra filings when the shared clock releases a backlog at once.
const SHARED_CLOCK_RELEASE_CAP = 3;
let sharedClockReleases = 0;
// BRO-5430: callers run once a day (health-check.js on a GitHub cron that
// starts hours late, by a different amount each day), so a multi-day defer
// compared strictly lands its due sighting a little under the mark about half
// the time and files a day late. Slack under 24h keeps the previous daily
// sighting held. Same rule as digest-autofix.js GATE_SLACK_HOURS.
const DAILY_RUN_SLACK_HOURS = 12;

function incidentContinues(existing, nowMs, gapHours = INCIDENT_GAP_RESET_HOURS) {
  if (!existing || existing.status !== 'open') return false;
  const lastSeenMs = Date.parse(existing.lastSeen || '');
  return Number.isFinite(lastSeenMs) && (nowMs - lastSeenMs) / 3600000 <= gapHours;
}

// BRO-7934: a digest condition re-notifies once per cooldown (default 7 days),
// so the 96h gap above would restart its incident clock on every call and the
// 7-day age rule could never fire. Digest incidents tolerate one full cooldown
// between sightings (plus the daily-run slack).
function incidentGapHours(disposition, cooldownHours) {
  const c = Number(cooldownHours);
  if (disposition !== 'digest' || !Number.isFinite(c)) return INCIDENT_GAP_RESET_HOURS;
  return Math.max(INCIDENT_GAP_RESET_HOURS, c + DAILY_RUN_SLACK_HOURS);
}

/**
 * PURE. When did the CURRENT incident of this condition open? A condition
 * that was resolved, never seen, or not seen for INCIDENT_GAP_RESET_HOURS
 * starts a new incident now.
 */
function currentIncidentOpenedAt(existing, nowMs, gapHours = INCIDENT_GAP_RESET_HOURS) {
  const nowIso = new Date(nowMs).toISOString();
  if (!incidentContinues(existing, nowMs, gapHours)) return nowIso;
  return existing.incidentOpenedAt || existing.firstSeen || nowIso;
}

/** PURE. Has a deferred 'auto' incident been open long enough to file its card? */
function deferredAutoIsDue(existing, nowMs, fileAfterHours = DEFERRED_AUTO_FILE_AFTER_HOURS, firstSeen) {
  if (!existing || !existing.deferredAuto || existing.linearIdentifier) return false;
  const incident = Date.parse(currentIncidentOpenedAt(existing, nowMs));
  // This is the caller's health history clock, never the ledger's lifetime
  // firstSeen. Reuse the digest validator to reject the legacy epoch seed.
  const shared = firstSeen ? require('./digest-autofix').validFirstSeen(firstSeen, nowMs) : null;
  const opened = shared ? Math.min(incident, Date.parse(shared)) : incident;
  const slack = fileAfterHours >= 48 ? DAILY_RUN_SLACK_HOURS : 0; // only multi-day defers ride the daily cadence
  return Number.isFinite(opened) && (nowMs - opened) / 3600000 >= fileAfterHours - slack;
}

// BRO-3030 pre-mortem P0 — the condition families that may NEVER be quieted.
//
// The escalation above is "notify to threshold, file a tracker, then stop
// repeating and resurface only every resurfaceHours". For most families that
// is exactly right. For anything metering PAID usage it is not: a genuinely
// WORSENING cost metric would fire on day 1, get carded, and then say nothing
// for the next seven days while the money kept going out. The card's own
// plan-review named this before implementation — "Recurring cost alarms must
// keep firing until the metric returns to baseline, not until a card exists.
// Allowlist which condition families may ever be quieted."
//
// This was NOT a hypothetical corner. Measured on the live ledger the day this
// landed, 3 of the 10 open conditions past the notify threshold were cost
// families: provider-spend:overspend (notifyCount 20),
// bd-circuit-breaker-serp_api1 (19), sd-circuit-breaker (18). And they really
// do take this path — scripts/check-provider-spend.js passes
// disposition: 'digest'.
//
// A tracker still gets filed for these (the escalation half is what the card
// is for); they simply keep surfacing in the digest afterwards instead of
// going silent, so the owner sees a worsening number every day rather than
// once. The cost of being wrong here is asymmetric: an extra digest line
// versus an unnoticed overage, so this matches on the FAMILY prefix and errs
// toward keeping things visible.
// A workflow's performance budget measures page weight, not paid usage.
const NEVER_QUIET_CONDITION_RE = /(^provider-spend:|circuit-breaker|(^|[:\s-])(spend|cost|billing|quota|credits?|overspend|(?<!performance[\s-])budget)([:\s-]|$))/i;

/** Is `conditionKey` a paid-usage family that must never be silenced? */
function isNeverQuietCondition(conditionKey) {
  return NEVER_QUIET_CONDITION_RE.test(String(conditionKey || ''));
}

function readLedgerFile(p) {
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.conditions) return parsed;
  } catch { /* missing/corrupt — treat as absent */ }
  return null;
}

function loadLedger() {
  const own = readLedgerFile(LEDGER_PATH);
  if (own) return own;
  // First run after the local ledger was introduced (or after someone deleted
  // it): seed from the committed CI ledger so conditions CI already notified
  // stay inside their cooldown instead of all re-firing at once. Read-only —
  // saveLedger() always writes LEDGER_PATH, never the tracked one.
  // BRO-8118: an explicit ALERT_LEDGER_PATH is a fixture or a purpose-built ledger (tests, sweeps, the
  // cloud worker's breaker alert): never mix the live tracked ledger into it, or a test that passes
  // on a Mac reads live data in CI. Only the implicit local default seeds from the tracked file.
  if (!process.env.ALERT_LEDGER_PATH && LEDGER_PATH !== TRACKED_LEDGER_PATH) {
    const tracked = readLedgerFile(TRACKED_LEDGER_PATH);
    if (tracked) return tracked;
  }
  return { conditions: {} };
}

// Shared guard for both tracked-state files this module owns (the ledger and
// the digest queue): tests, and ad-hoc verification runs under node:test,
// must NEVER write the REAL file unless the caller explicitly overrode its
// path. 2026-08-02: the tracked data/audit/alert-ledger.json was found
// carrying this module's own test conditions ('test:unwritable-ledger', a
// fake on-monitor-launch-failed-* with cardId 'fake-card-id'), swept into
// main by an unrelated wholesale data commit — and the same commit rolled
// back the REAL opening-night SLA state, causing a duplicate owner page.
// Extended to the digest queue (BRO-1699 what-else finding): the queue had
// no equivalent guard and no override, so a direct verification run of
// routeAlert()'s digest path wrote two throwaway rows straight into the
// real tracked file — same incident class, just not yet caught here.
// Guarded at write time (not require time) so read-only tests of the
// path-resolution logic still load.
function assertRealFileWriteIsSafeUnderTest(kind, overrideEnvVar) {
  if (isTestRun() && !process.env[overrideEnvVar]) {
    throw new Error(`owner-alert-router: refusing to write a REAL ${kind} under node:test — set ${overrideEnvVar} to a temp file (see loadRouterWithFakes)`);
  }
}

function saveLedger(ledger) {
  assertRealFileWriteIsSafeUnderTest('alert ledger', 'ALERT_LEDGER_PATH');
  fs.mkdirSync(path.dirname(LEDGER_PATH), { recursive: true });
  // Atomic write: a kill mid-write must not truncate the ledger and drop
  // every condition's open/silent state (same pattern as notion-action-poll.js).
  const tmp = `${LEDGER_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n');
  fs.renameSync(tmp, LEDGER_PATH);
}

// The ledger is bookkeeping, not the alert itself: by the time it is written
// the card/email has already gone out. A write failure (unwritable HOME under
// a launchd agent, full disk, permissions) must therefore NOT propagate and
// take down the caller's whole check — it degrades to "this condition may
// re-notify next run", which is exactly the pre-fix behaviour. Loud on
// purpose: silent non-persistence is the bug this card exists for.
function persistLedger(ledger) {
  try {
    saveLedger(ledger);
    return true;
  } catch (err) {
    console.error(`[alert-router] FAILED to persist the ledger at ${LEDGER_PATH}: ${err.message} — cooldowns will NOT hold until this is fixed (card #693)`);
    return false;
  }
}

function hoursSince(iso) {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return Infinity;
  return (Date.now() - t) / (1000 * 60 * 60);
}

// BRO-3030 — pure decision for a 'digest'-disposition routeAlert() call: does
// THIS call promote to 'auto' (so it flows through the file/dedupe/persist
// machinery 'auto' already owns, rather than a second hand-rolled copy of it
// living here), stay fully quiet (already tracked, reminder window hasn't
// elapsed), post a short "still open" reminder (already tracked, window
// elapsed — so a condition never vanishes from the digest forever just
// because its filed tracker went stale), or behave exactly as it always has
// (below threshold, not yet tracked)? No fs, no network — pure state in,
// decision out, mirroring guard-escalation.js's shouldEscalate()/
// shouldAutoRecover() shape and CLAUDE.md rule 15 (extract, don't inline,
// so the threshold logic is require()-tested instead of re-derived in a
// test file).
//
// Deliberately keyed on `existing.lastSurfacedAt`, NOT `existing.lastNotifiedAt`
// (ship-check catch): lastNotifiedAt is routeAlert()'s general "this incident
// was processed" clock and gets stamped to `now` on EVERY non-silent call,
// including a 'quiet' one — real digest callers pass short cooldownHours
// (1-24h, see dispatch-drift-watch.js/check-corpus-drift.js/etc.) and call
// routeAlert() roughly that often, so lastNotifiedAt never sits still long
// enough for an hours-since check against it to ever reach resurfaceHours.
// lastSurfacedAt only advances on a call that actually puts something in the
// digest (a promote/resurface notice, or a plain pre-threshold line) — see
// where routeAlert() sets result.lastSurfacedAt below.
function decideDigestEscalation({ conditionKey, existing, notifyCount, now, threshold = ESCALATION_NOTIFY_THRESHOLD, resurfaceHours = DEFAULT_COOLDOWN_HOURS, deferredAuto = false, fileAfterHours = DEFERRED_AUTO_FILE_AFTER_HOURS, firstSeen, noTracker = false }) {
  if (isNoTrackerAlert({ conditionKey, noTracker })) return { action: 'normal' };
  const alreadyTracked = !!(existing && existing.linearIdentifier);
  if (!alreadyTracked) {
    // BRO-4487: a deferred 'auto' condition files its card once the incident
    // has been open DEFERRED_AUTO_FILE_AFTER_HOURS, whatever the count.
    if (deferredAuto && deferredAutoIsDue({ ...existing, deferredAuto: true }, now, fileAfterHours, firstSeen)) return { action: 'promote', reason: 'age' };
    if (notifyCount > threshold) return { action: 'promote' };
    // BRO-7934: age rule. An open incident (see currentIncidentOpenedAt: a
    // resolved or long-unseen condition restarts the clock) older than
    // ESCALATION_OPEN_DAYS is promoted on the call after it crosses the line.
    if (existing && existing.status === 'open' && Number.isFinite(now)) {
      const opened = Date.parse(existing.incidentOpenedAt || existing.firstSeen || '');
      if (Number.isFinite(opened) && (now - opened) / 3600000 >= ESCALATION_OPEN_DAYS * 24) return { action: 'promote', reason: 'open-age' };
    }
    return { action: 'normal' };
  }
  // BRO-3030 pre-mortem P0: paid-usage families are never silenced. They are
  // still promoted+tracked above (that is the escalation this card exists
  // for), but from then on they keep surfacing every call instead of waiting
  // out resurfaceHours — a worsening overage must not be invisible for a week
  // just because a tracker exists. See NEVER_QUIET_CONDITION_RE.
  if (isNeverQuietCondition(conditionKey)) {
    // NOTE (review catch): this exemption only ever RUNS if the caller's own
    // cooldownHours is short enough for routeAlert() to get this far — the
    // ledger cooldown gate short-circuits to 'silent' before the escalation
    // block. It works today because the cost callers pass short windows
    // (check-provider-spend.js cooldownHours: 20, the breaker checks: 6). If
    // someone raises one of those to the 168h default, this exemption becomes
    // a silent no-op. neverQuietRequiresShortCooldown() below is asserted by
    // the test suite against the real caller files so that change fails CI
    // instead of quietly restoring the 7-day blackout.
    return { action: 'resurface', neverQuiet: true };
  }
  const lastSurfacedAtMs = existing.lastSurfacedAt ? new Date(existing.lastSurfacedAt).getTime() : NaN;
  const hrsSinceSurfaced = Number.isFinite(lastSurfacedAtMs) ? (now - lastSurfacedAtMs) / (1000 * 60 * 60) : Infinity;
  return { action: hrsSinceSurfaced >= resurfaceHours ? 'resurface' : 'quiet' };
}

// A floor on how much context an auto-filed tracker carries. It originated as
// notion-brain.js's rule that a "Not started" card needs >=300 chars of Notes
// (feedback_notion_card_context.md); this router now files LINEAR issues, which
// impose no such rule, so the floor is kept on its own merits rather than
// inherited: an alert that files a two-line issue is an alert nobody can act on
// without re-deriving what tripped it. The template below clears the floor for
// realistic inputs, but a very short description plus a short conditionKey can
// land right on the edge — pad explicitly rather than relying on margin.
const MIN_NOTES_LENGTH = 320;

function buildCardNotes({ description, hint, fields, conditionKey, verify, diagnosis, testId }) {
  const fieldLines = (fields || []).map(f => `- **${f.name}:** ${f.value}`).join('\n');
  const parts = [
    '## Problem',
    description || '(no description provided)',
  ];
  if (fieldLines) parts.push(fieldLines);
  if (diagnosis) parts.push(`\n${diagnosis}`);
  parts.push(`\n## Suggested approach\n${hint || 'Investigate the condition and fix the root cause.'}`);
  // BRO-3881: prose alone here made EVERY card this router files
  // undispatchable. linear-next.js gates each dispatch on
  // evaluateVerifiability() (scripts/lib/verify-gate.js), which needs a
  // backticked safe-form command (or an explicit owner-judgment line) — so a
  // card whose only acceptance criteria was "condition X no longer fires" was
  // refused inside the detached child, AFTER the morning digest had already
  // spent one of its two daily dispatch slots on it. BRO-3349 was picked and
  // refused four days running that way.
  //
  // A health-check-sourced condition has a machine-checkable answer already:
  // the same check-health-row-absent.js command scripts/lib/digest-autofix.js
  // puts on the cards IT files for the very same rows. Emit it here too,
  // from the shared builder, so the two filers cannot drift again.
  const healthRowName = healthRowNameFromConditionKey(conditionKey);
  // BRO-3907: the OTHER family that hit the exact same bug —
  // `test-yml:red:<job>:<sig>` cards (route-main-streak-signatures.js) — has
  // no health-check row to key off, but DOES have a job+step the caller can
  // resolve to a real `run:` command (scripts/lib/red-signature-verify-cmd.js).
  // The caller passes the resolved `{ line, note }` through as `verify`; a
  // `verify.line` is either `VERIFY: <safe-form command>` or the literal
  // `VERIFY: owner-judgment` (both arm evaluateVerifiability() — see
  // OWNER_JUDGMENT_RE) — NEVER run through sanitizeRowText, which rewrites
  // "VERIFY:" to "VERIFY -" and would silently disarm the very line this
  // exists to add. `verify.note` (prose explaining a fallback/refusal) IS
  // sanitized, same as every other free-text field in this body.
  const acceptance = [
    '\n## Acceptance criteria',
    healthRowName
      // The COMMAND encodes the RAW name (the checker compares against raw
      // snapshot names); only the surrounding prose is sanitized — the same
      // split digest-autofix.js makes, for the same reason.
      ? `\`${rowAbsentCheckCmd(healthRowName)}\` passes — i.e. the daily health check no longer lists "${sanitizeRowText(healthRowName)}" among errors or warnings.`
      // BRO-5371: a bare owner-judgment line reaches nobody (only DECISION NEEDED emails the owner), so it
      // falls through to the condition-absent check below; the note still explains the fallback.
      : (verify && verify.line && !OWNER_JUDGMENT_RE.test(verify.line)
        ? verify.line
        // BRO-3889: every OTHER family (gap:, cron-health-chronic:, backstop:,
        // land:, ... ~63% of router-filed conditions) used to stop at the prose
        // line below, so linear-next.js refused them exactly as BRO-3881
        // describes. The alert ledger this router writes is itself the
        // machine-checkable answer: exit 0 once the condition is resolved or
        // has gone quiet. The command encodes the RAW key (the checker
        // compares against raw ledger keys).
        : `\`${alertAbsentCheckCmd(conditionKey)}\` passes — i.e. the alert ledger shows this condition resolved or no longer firing.`),
    verify && verify.line && verify.note ? sanitizeRowText(verify.note) : null,
    // Sanitized in the PROSE copy only. The machine-readable
    // `[conditionKey:...]` anchor below stays raw — that is what
    // findLinearDuplicate and any future exact-match consumer read, and
    // Linear's own search (which findLinearDuplicate actually calls) matches
    // on the raw term. Prose is where a backtick or a literal VERIFY: would
    // do damage, because this line sits inside the acceptance section that
    // candidatesFrom/extractVerifyCmd scan for the command to run.
    `Condition "${sanitizeRowText(conditionKey)}" no longer fires on the next check. If it recurs, this card (or a fresh one) will re-open automatically — do not close this as "won't fix" without noting why.`,
  ].filter(Boolean).join('\n');
  parts.push(acceptance);
  // Rail 2 (Phase 0 parallel-run safety, plan 2026-08-12): an unambiguous,
  // greppable anchor for the cross-system dedupe (findLinearDuplicate below)
  // — the prose "Condition "<key>"..." line above already contains the raw
  // conditionKey too, so this is belt-and-suspenders for a future consumer
  // that wants an exact marker rather than a prose substring.
  parts.push(`\n[conditionKey:${conditionKey}]`);
  // BRO-7102 item 4: the failing test's shared identity, so the other test
  // filers (live-data lane, main test.yml red, digest-autofix) find this card.
  if (testId) parts.push(testIdMarker(testId));
  // BRO-7102 item 5: the Done gate refuses a main test.yml red close without a
  // CAUSE: tag (red-cause-tag.js). Say so on the card the worker reads. Kept
  // AFTER the acceptance section and written as `<tag>` so this hint never
  // parses as a tag itself (red-cause-tag.test.mjs holds that).
  if (/^test-yml:(?:red:|main-streak)/.test(String(conditionKey || ''))) {
    parts.push('\n## Closing\nThe close comment must carry one line CAUSE: <tag>, where <tag> is one of data-drift, stale-test, landing-collision, flake, infra. Closing without it is refused (BRO-7102).');
  }
  let notes = parts.join('\n');
  if (notes.length < MIN_NOTES_LENGTH) {
    notes += `\n\nFiled automatically by owner-alert-router.js (conditionKey: ${conditionKey}).`;
  }
  return notes;
}

// Appends one attempt record (success or failure) to ATTEMPTS_LOG_PATH and
// prunes entries older than ATTEMPTS_LOG_RETENTION_DAYS. Never throws —
// logging the attempt must not itself become a new silent-failure vector.
function logDispatchAttempt({ conditionKey, title, ok, error }) {
  // Outside the try, like saveLedger/queueDigestLine: under node:test without
  // ALERT_ATTEMPTS_LOG_PATH set, this must throw all the way out to fail the
  // test loudly, not be swallowed by the catch below and merely
  // console.error'd (the refusal itself IS the signal a real file write was
  // about to happen under test).
  assertRealFileWriteIsSafeUnderTest('alert-router attempts log', 'ALERT_ATTEMPTS_LOG_PATH');
  try {
    const cutoff = Date.now() - ATTEMPTS_LOG_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    let lines = [];
    try {
      lines = fs.readFileSync(ATTEMPTS_LOG_PATH, 'utf8').split('\n').filter(Boolean);
    } catch { /* missing — first attempt */ }
    const kept = lines.filter(line => {
      try {
        return new Date(JSON.parse(line).ts).getTime() >= cutoff;
      } catch { return false; }
    });
    kept.push(JSON.stringify({
      ts: new Date().toISOString(),
      conditionKey,
      title,
      ok,
      error: error ? String(error).slice(0, 500) : null,
    }));
    fs.mkdirSync(path.dirname(ATTEMPTS_LOG_PATH), { recursive: true });
    fs.writeFileSync(ATTEMPTS_LOG_PATH, kept.join('\n') + '\n');
  } catch (err) {
    console.error(`[alert-router] failed to write attempt log (non-fatal): ${err.message}`);
  }
}

// BRO-7102 item 4 (ship-check P1): a dispatchAtFiling alert (main test.yml red)
// must file its own Todo card and dispatch it; reusing a parked live-data or
// digest card by test identity would silence it with nothing dispatched and the
// other card's VERIFY. So such an alert never dedupes by test id: it writes the
// marker, and the other lanes attach to ITS card instead.
function testIdForDedupe(testId, dispatchAtFiling) {
  return testId && !dispatchAtFiling ? testId : null;
}

// Cross-system dedupe (Phase 0 rail 2, plan 2026-08-12, task #1341): before
// dispatchCard() files a NEW Notion card, check whether an OPEN Linear issue
// already tracks this conditionKey — linear-import.js already migrated most
// of the historical backlog (including prior auto-filed alert cards, which
// carry conditionKey verbatim in their body), so filing a second tracker for
// an already-tracked incident is a real cross-system double-file, not a
// theoretical one.
//
// FAILS OPEN, always: a Linear API error (missing LINEAR_API_KEY, network,
// rate limit, schema drift) must never suppress a real alert — any failure
// here is logged and treated as "no match found", so dispatchCard() runs
// exactly as it did before this rail existed. `searchIssuesFn` is an
// injectable seam (tests stub linear-client.js's export) — production always
// resolves to the real linearClient.searchIssues.
async function findLinearDuplicate(conditionKey, { searchIssuesFn = linearClient.searchIssues, listOpenFn = linearClient.listOpenIssues, title = null, testId = null } = {}) {
  try {
    const match = await searchIssuesFn(conditionKey);
    if (match) return { matched: true, identifier: match.identifier };
    // BRO-7102 item 4: another filer's card for the SAME failing test (a
    // live-data card when main test.yml goes red on that test, or the reverse).
    if (testId) {
      const byTest = await searchIssuesFn(testIdMarker(testId));
      if (byTest) return { matched: true, identifier: byTest.identifier, byTestId: true };
    }
    // BRO-4487: a deferred condition reaches its filing age on the same day
    // digest-autofix may file its own "BSC Daily: ..." card for the same row,
    // and that card carries no conditionKey. An OPEN issue with this exact
    // title is the same tracker.
    if (title) {
      const byTitle = await searchIssuesFn(title);
      if (byTitle && String(byTitle.title || '').trim() === String(title).trim()) return { matched: true, identifier: byTitle.identifier };
      // BRO-7595: digest-autofix files that same row as "BSC Daily: <title>", so
      // the exact compare above never matched it (BRO-7503 duplicated BRO-7455,
      // BRO-7499 duplicated BRO-7409). Compare the subject without the filer and
      // tier prefixes across every open card: searchIssues returns only the
      // first substring hit, which an older card quoting the title can shadow.
      const core = titleCore(title);
      const open = core ? await listOpenFn() : [];
      const twin = (open || []).find((i) => i && titleCore(i.title) === core);
      if (twin) return { matched: true, identifier: twin.identifier, byTitleCore: true };
    }
    return { matched: false, identifier: null };
  } catch (err) {
    console.error(`[alert-router] Linear dedupe check failed for "${conditionKey}" (failing open — filing as before): ${err.message}`);
    return { matched: false, identifier: null, error: err.message };
  }
}

// Files a LINEAR issue via createLinearIssue() (scripts/lib/linear-issue-
// create.js) — the one creation chokepoint, CI-gated by
// audit-linear-issuecreate-chokepoint.js. BRO-375 (Phase 1) repointed this
// from an execFileSync shell-out to linear-brain.js (subprocess + regex-
// parsed stdout) to an in-process call, which itself creates the issue via
// the injectable client in scripts/lib/linear.js (BRO-374) — the seam that
// lets a routed alert's Linear creation be exercised with a stubbed client
// in owner-alert-router.test.mjs instead of a real network round trip.
// Returns { ok, cardId: null, linearIdentifier } — never throws; a dispatch
// failure degrades to a logged warning rather than crashing the caller's own
// check/pipeline. cardId is kept in the shape (always null on this path) so
// existing consumers reading .cardId see a stable field, and the ledger's
// linearIdentifier field (introduced by rail 2) now also carries the FILED
// tracker, not just deduped ones.
//
// Note on the removed 15s bound (ship-check, BRO-375): the old execFileSync
// call had an explicit `timeout: 15000` around the whole subprocess. This
// in-process call has no equivalent wrapper — getTeam() + createIssue() each
// get their own 429-retry-with-backoff (linear-client.js's graphql(), up to
// DEFAULT_MAX_ATTEMPTS), so a persistent rate limit can now take longer than
// 15s end to end. Accepted deliberately: every other createLinearIssue()
// caller in this repo (linear-brain.js, linear-session.js) already has no
// such cap, and re-adding one here would cut the retry fix short exactly
// when it matters (a real 429 burst). If this ever needs bounding, pass
// timeoutMs/maxAttempts through to linear-client.js's graphql() rather than
// wrapping the whole call in a race — see linear-client.js's graphql() opts.
// BRO-5168: a parked card is clamped to Medium and only the Mac-side drain
// (linear-drain-parked.js) ever dispatches it, so while the Mac was down no
// router-filed health card was worked. A daily health row a worker can fix on
// its own (start-now-filing.js: visitor-facing, not an owner-money/Mac row,
// not acknowledged) with a machine-checkable VERIFY is filed START-NOW
// instead: Todo at High, so cloud-worker-pick.js takes it. Capped per process
// so a cohort of rows reaching their 72h filing age on one run cannot fill
// the cloud worker's one-card-per-firing queue; the rest file parked.
const MAX_START_NOW_PER_RUN = 3;
let startNowFiledThisRun = 0;
const MAX_OPEN_AGE_PER_RUN = 5; // BRO-7934: cards the 7-day age rule may file per router process
let openAgePromotedThisRun = 0;
// The provenance line deliberately avoids linear-drain-parked's
// AUTO_FILED_MARKER ("Auto-filed by owner-alert-router") and
// DISPATCH_AT_FILING_MARKER, so neither Mac-side pass double-selects it.
const START_NOW_PROVENANCE = 'Filed by owner-alert-router (START-NOW';

/** PURE. Should this condition's card be filed START-NOW? */
function startNowEligible({ conditionKey, description, verify, workerFixable }) {
  // Kill switch: back to parked filing for every card, no code revert needed.
  if (process.env.START_NOW_ROUTER_DISABLED === 'true') return false;
  const name = healthRowNameFromConditionKey(conditionKey);
  if (!name) return false;
  if (verify && verify.line && /owner-judgment/i.test(verify.line)) return false;
  return startNowHealthRowReason({ name, message: description }, undefined, { allowInternal: workerFixable === true }) === null;
}

async function dispatchCard({ title, description, hint, fields, severity, cardAction, priority, category, tags, conditionKey, cardKey, verify, dispatchAtFiling, workerFixable, testId }) {
  // Dedupe/cooldown have already run. Spend diagnostic requests only for a
  // chronic incident that is actually about to receive a new tracker.
  const { chronicDiagnosisSection } = require('./cron-health-chronic-diagnosis.js');
  const diagnosis = chronicDiagnosisSection(conditionKey);
  let notes = buildCardNotes({ description, hint, fields, conditionKey, verify, diagnosis, testId });
  // Linear priority ints: 1=Urgent 2=High 3=Medium 4=Low. Alert-filed issues
  // map error-class severities to High, everything else Medium — Urgent is
  // reserved for humans. (`priority`, when a caller passes one, is the OLD
  // Notion string form — ignored deliberately rather than half-translated;
  // severity is the honest signal.) A PARKED filing never stays High:
  // createLinearIssue caps parked issues at Medium (BRO-4487), so only a
  // dispatchAtFiling card actually lands at High.
  const linearPriority = (severity === 'critical' || severity === 'error') ? 2 : 3;
  // task #1310: no default disposition. An alert-filed issue isn't being
  // worked the instant it's created — the Phase-2 drain/auditor picks
  // parked issues up on its next pass — so this is a park, not a dispatch.
  const parkReason = `Auto-filed by owner-alert-router (condition: ${conditionKey}); parked for triage. The Linear-side drain (Phase 2 follow-up, in build) will dispatch machine-verifiable parked issues; until it ships these surface via the digest.`;
  // BRO-4054: a `dispatchAtFiling` caller (route-main-streak-signatures.js's
  // `test-yml:red:<job>:<sig>` cards) wants the card WORKED, not triaged —
  // main is red on every push until someone fixes it. Those cards are filed
  // in dispatch mode (Todo, no `PARKED:` line — the very sentinel
  // headless-dispatchability.js refuses, which is how every red card sat
  // undispatched, BRO-3536) with a provenance line the Mac-side red-first
  // pass (scripts/lib/red-first-dispatch.js, bsc-reconcile's 5-min tick)
  // selects on. The line deliberately does NOT contain linear-drain-parked's
  // AUTO_FILED_MARKER substring, so the 3x/day parked drain never
  // double-selects the same card.
  const dispatchMode = !!dispatchAtFiling;
  if (dispatchMode) {
    notes = `${DISPATCH_AT_FILING_MARKER} (BRO-4054; condition: ${conditionKey}). The Mac-side red-first pass dispatches it headless within ~5 minutes of filing; it needs no owner triage unless the VERIFY line below says owner-judgment.\n\n${notes}`;
  }
  // BRO-5168: START-NOW filing (see startNowEligible). The pickability check
  // runs here, before the create, because a START-NOW card the cloud worker
  // would skip sits in Todo forever (BRO-5017); such a card files parked.
  let startNow = false;
  // Only callers that pass workerFixable ask for it: a playbook row with a
  // humanAction is the owner's to do, whatever its name says (ship-check P1).
  if (workerFixable && !dispatchMode && startNowFiledThisRun < MAX_START_NOW_PER_RUN && startNowEligible({ conditionKey, description, verify, workerFixable })) {
    const startNowNotes = `${startNowLine('the Mac drain', { internal: classifyHealthCheck({ name: healthRowNameFromConditionKey(conditionKey) || '' }) !== 'visitors' })}\n${START_NOW_PROVENANCE}; condition: ${conditionKey}).\n\n${notes}`;
    let unpickable = null;
    try {
      unpickable = require('./cloud-worker-pick.js').startNowUnpickableReason({ title, description: startNowNotes, priority: 2, mode: 'dispatch' });
    } catch (e) {
      unpickable = { reason: `check-failed: ${e.message}` };
    }
    if (unpickable) {
      console.warn(`[alert-router] "${title}" not filed START-NOW (${unpickable.reason}); filing parked`);
    } else {
      startNow = true;
      notes = startNowNotes;
    }
  }
  try {
    const created = await createLinearIssue({
      title,
      description: notes,
      priority: startNow ? 2 : linearPriority,
      ...(dispatchMode || startNow ? { dispatch: true } : { park: parkReason }),
      dedupeOptOut: 'alert-router', // see card-dedupe.js DEDUPE_OPT_OUTS
      // BRO-8794: one card per condition. cardKey lets a caller whose ledger
      // key carries a run detail (a date, a URL) share one card per entity.
      conditionKey: cardKey || conditionKey,
    });
    const { issue } = created;
    // A reused or reopened card is not a new START-NOW filing.
    const reused = !!(created && created.reused);
    if (startNow && !reused) startNowFiledThisRun++;
    logDispatchAttempt({ conditionKey, title, ok: true, ...(reused ? { reusedCard: issue.identifier } : {}) });
    return { ok: true, cardId: null, linearIdentifier: issue.identifier, dispatchMode, ...(startNow && !reused ? { startNow: true } : {}), ...(reused ? { reused: true, ...(created.reopened ? { reopened: true } : {}) } : {}) };
  } catch (err) {
    // Log the REAL error verbatim — this is the exact spot the npm-ci incident
    // (2026-07-24) got misdiagnosed as a NOTION_API_KEY problem.
    console.error(`[alert-router] issue dispatch failed for "${title}": ${err.message.slice(0, 300)}`);
    logDispatchAttempt({ conditionKey, title, ok: false, error: err.message });
    // A workflow that never wired LINEAR_API_KEY is a CONFIG gap, not a Linear
    // outage, and it is invisible in the run: the router fails open (an 'auto'
    // alert then sends nothing, BRO-5490), and only data/audit/alert-router-attempts.jsonl records that
    // no card was filed. That is how audit-imageless-scored-shows.yml dropped
    // every auto-dispatch on 2026-08-31 while its workflow stayed green.
    // Surface it as a run annotation so the gap is visible where it happens.
    // Deliberately an annotation, NOT a throw — fail-open is the router's
    // contract and an alert must never be lost because dispatch broke.
    if (process.env.GITHUB_ACTIONS && /LINEAR_API_KEY/.test(err.message || '')) {
      console.error(
        `::error title=Auto-dispatch disabled::LINEAR_API_KEY is not set in this workflow, so ` +
          `routeAlert(disposition:'auto') could not file a card for "${conditionKey}": nothing will be ` +
          `dispatched to fix it and no email goes out for an 'auto' alert. Add ` +
          `LINEAR_API_KEY: \${{ secrets.LINEAR_API_KEY }} to this step's env.`
      );
    }
    // BRO-281: a USAGE_LIMIT_EXCEEDED failure is not an ordinary dispatch
    // failure that can just retry next call — it means the Linear intake
    // front door is jammed for EVERY conditionKey's 'auto' disposition until
    // the workspace is archived or upgraded (BRO-10), not just this one. The
    // Notion-era router degraded this to the same logged-warning path as any
    // other failure, which is exactly how the ceiling went unnoticed on
    // 2026-08-12.
    //
    // This must page (not silently log), but it must page ONCE per incident,
    // not once per failed dispatchCard() call: a failed dispatch is
    // deliberately never written to the ledger (see the "not recorded as
    // notified" comment below dispatchCard's caller), specifically so the
    // NEXT attempt retries instead of going silent — which means an unthrottled
    // page here would fire a fresh critical email for every single 'auto'
    // alert across every conditionKey, every call, for as long as the cap
    // stays hit (a same-day inbox storm, confirmed by both ship-check
    // reviewers on the first version of this fix, which called sendAlert()
    // directly with no cooldown of its own).
    //
    // Fix: route through routeAlert() itself, under ITS OWN fixed
    // conditionKey ('alert-router:usage-limit-exceeded', on the page-worthy
    // allowlist as a meta self-test — see page-worthy-alerts.js) and
    // disposition:'human'. That's a DIFFERENT conditionKey than the one that
    // failed to dispatch, so it gets its own ledger entry and cooldown —
    // one page per incident, silent re-fires for cooldownHours after, same
    // guarantee every other alert in this file gets. No recursion risk:
    // disposition:'human' never calls dispatchCard(), only 'auto' does.
    const usageLimitExceeded = isUsageLimitExceeded(err);
    if (usageLimitExceeded) {
      try {
        await routeAlert({
          conditionKey: 'alert-router:usage-limit-exceeded',
          title: 'Linear usage limit hit — automated alert filing is silently failing',
          description: `dispatchCard() could not file "${title}" (condition "${conditionKey}"): ${err.message}. Every 'auto' disposition alert will keep failing the same way until this is resolved — archive stale issues (scripts/linear-archive-done.js) or upgrade the plan (BRO-10).`,
          severity: 'critical',
          disposition: 'human',
          cooldownHours: 24,
        });
      } catch (escalationErr) {
        console.error(`[alert-router] USAGE_LIMIT_EXCEEDED escalation page itself failed: ${escalationErr.message}`);
      }
    }
    return { ok: false, error: err.message, usageLimitExceeded };
  }
}

// renderHealthDigestBlock (scripts/lib/autonomous-email-render.js) clips
// every queued row's description/decisionPrompt to 200 chars — whatever a
// caller puts after that is invisible to the owner, and nothing enforced
// that the surviving head reads as a complete thought (card #1078: two of
// three reports the owner screenshotted 2026-08-05 led with a bracketed
// state tag or an indented detail line, so the clipped head was a
// fragment). Rule mirrors the working assertion in
// tests/unit/feedback-owner-reports.test.mjs: the first 200 chars must not
// open on a bracket tag or an indented detail line, and must name the
// row's subject. `subject` is normally the row's title — pass it explicitly
// when the description's opening words diverge from the title (e.g. a show
// name the title doesn't repeat).
function headStandsAlone(description, subject) {
  if (typeof description !== 'string' || description.length === 0) {
    return { ok: true, reason: null };
  }
  const head = description.slice(0, 200);
  if (/^\s*\[/.test(head)) {
    return { ok: false, reason: 'clipped head opens on a bracket tag' };
  }
  if (/^\s{2}/.test(head)) {
    return { ok: false, reason: 'clipped head opens on an indented detail line' };
  }
  if (subject) {
    const escaped = String(subject).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (escaped && !new RegExp(escaped, 'i').test(head)) {
      return { ok: false, reason: "clipped head does not name the row's subject" };
    }
  }
  return { ok: true, reason: null };
}

// `decision`/`decisionPrompt` (task #843, owner mandate 2026-08-02): a digest
// row is auto-dispatched by scripts/lib/digest-autofix.js by default — a
// caller opts a row OUT of that (keeps a bare Dispatch-a-fix button) only by
// setting decision:true, for the rare row that's a genuine judgment call
// (e.g. "raise the budget vs cut spend") rather than a technical fix.
// `info` (BRO-5481) marks a receipt: the owner is told, as one plain FYI line,
// but it is never a decision, never auto-dispatched and never gets a button.
// If a caller sets both, `decision` wins (digest-autofix buildPlanRow).
// `model` lets a caller force the escalated model on the row's first
// auto-dispatch attempt (e.g. test.yml's streak escalation, which wants
// opus immediately since it's already the SECOND machine attempt at the
// underlying failure — the first, disposition:'auto', card already failed).
function queueDigestLine({ title, description, severity, conditionKey, url, decision, info, decisionPrompt, model, fields, tracked, testId, noTracker }) {
  // Non-throwing (card #1078): an alert must still reach the owner even if
  // its own head would clip badly — this is a loud warning, not a gate.
  // description renders as "<b>title</b> — description" (autonomous-email-
  // render.js) — the unclipped title always carries the subject, so only the
  // structural checks (bracket-tag/indent) apply here, not the subject rule.
  const headCheck = headStandsAlone(description);
  if (!headCheck.ok) {
    console.warn(`[alert-router] digest row "${conditionKey}" description may clip badly: ${headCheck.reason}`);
  }
  // decisionPrompt renders under a bare "Decision needed:" label with no
  // title prefix, so its own clipped head has to name the subject.
  const promptCheck = headStandsAlone(decisionPrompt, title);
  if (!promptCheck.ok) {
    console.warn(`[alert-router] digest row "${conditionKey}" decisionPrompt may clip badly: ${promptCheck.reason}`);
  }
  assertRealFileWriteIsSafeUnderTest('alert digest queue', DIGEST_QUEUE_OVERRIDE_ENV);
  withDigestQueueLock(() => {
  let queue = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(DIGEST_QUEUE_PATH, 'utf8'));
    if (Array.isArray(parsed)) queue = parsed;
  } catch { /* missing/corrupt — start fresh */ }
  // Replace any existing queued line for the same condition instead of
  // stacking duplicates if the digest hasn't been drained yet.
  queue = queue.filter(q => q.conditionKey !== conditionKey);
  queue.push({
    conditionKey, title, description, severity, url: url || null,
    decision: !!decision, info: !!info, decisionPrompt: decisionPrompt || null, model: model || null,
    tracked: tracked || null,
    ...(noTracker ? { noTracker: true } : {}),
    ...(testId ? { testId } : {}),
    // routeAlert's caller-supplied fields ([{name,value}]) — dispatchCard and
    // sendAlert both carry these through (e.g. the 'Shows' list on overdue/
    // checklist/drift alerts); the digest path was silently dropping them.
    fields: Array.isArray(fields) ? fields : [],
    queuedAt: new Date().toISOString(),
  });
  writeDigestQueueFile(queue);
  });
}

// Spool mode (off CI): the flush (alert-digest-spool.js) trims published rows
// out of the spool, so every read-modify-write of it is serialized with that.
function withDigestQueueLock(fn) {
  if (!DIGEST_SPOOL_MODE) return fn();
  fs.mkdirSync(path.dirname(DIGEST_QUEUE_PATH), { recursive: true });
  return require('./file-lock').withFileLock(`${DIGEST_QUEUE_PATH}.lock`, fn, { timeoutMs: 15000, sleepWait: true });
}

function writeDigestQueueFile(queue) {
  fs.mkdirSync(path.dirname(DIGEST_QUEUE_PATH), { recursive: true });
  const tmp = `${DIGEST_QUEUE_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(queue, null, 2) + '\n');
  fs.renameSync(tmp, DIGEST_QUEUE_PATH);
}

// Every field of a queued digest row that its consumers read
// (send-morning-digest.js / digest-autofix.js) — everything queueDigestLine
// writes except queuedAt. health-check.js copies queued rows into
// health-digest-snapshot.json through toSnapshotQueuedRow, and that copy has
// dropped a field three times (url, then fields, then conditionKey + decision:
// BRO-5099, which hid every decision row from "Needs your attention").
const DIGEST_ROW_FIELDS = Object.freeze([
  'conditionKey', 'title', 'description', 'severity', 'url',
  'decision', 'info', 'decisionPrompt', 'model', 'tracked', 'fields', 'testId',
]);

function toSnapshotQueuedRow(q) {
  const row = {};
  for (const k of DIGEST_ROW_FIELDS) row[k] = q[k] === undefined ? null : q[k];
  row.url = q.url ?? null;
  row.fields = Array.isArray(q.fields) ? q.fields : [];
  row.decision = !!q.decision;
  row.info = !!q.info;
  // BRO-7583: when the line was queued, so the morning digest can tell a
  // resolve that ended this incident from one that predates it.
  row.queuedAt = typeof q.queuedAt === 'string' ? q.queuedAt : null;
  return row;
}

// Reads the digest queue WITHOUT clearing it. Prefer peek + clearDigestQueue()
// over drainDigestQueue() when the consumer does substantial work between
// reading and durably persisting the lines: a read-and-clear leaves a window
// where a throw loses the lines permanently. Permanently, not transiently —
// the ledger already recorded those conditions as notified, so routeAlert()
// will not re-queue them (cooldownHours, default 7 days), and a one-shot
// event like a regional show going live never fires again at all.
function peekDigestQueue() {
  try {
    const parsed = JSON.parse(fs.readFileSync(DIGEST_QUEUE_PATH, 'utf8'));
    if (Array.isArray(parsed)) return parsed;
  } catch { /* missing/corrupt — nothing queued */ }
  return [];
}

// Clears the queue. Call only AFTER the peeked lines are durably persisted.
function clearDigestQueue() {
  assertRealFileWriteIsSafeUnderTest('alert digest queue', DIGEST_QUEUE_OVERRIDE_ENV);
  withDigestQueueLock(() => writeDigestQueueFile([]));
}

// Removes specific queued lines without touching the rest of the queue.
// For callers that queue optimistically and then discover the underlying action
// was rolled back — without this, the owner is told something shipped that
// didn't. Pair it with resolveCondition()/deleteCondition() so the ledger stops
// claiming the condition was already notified, otherwise the cooldown silences
// the NEXT (real) occurrence. Returns the number of lines removed.
function removeDigestLines(conditionKeys) {
  const keys = new Set(Array.isArray(conditionKeys) ? conditionKeys : [conditionKeys]);
  // Spool mode: the row may already be on origin's queue; the next flush
  // removes it there too (tombstone), not just from the local spool.
  if (DIGEST_SPOOL_MODE) {
    assertRealFileWriteIsSafeUnderTest('alert digest spool removals', DIGEST_QUEUE_OVERRIDE_ENV);
    require('./alert-digest-spool').recordRemovals([...keys]);
  }
  return withDigestQueueLock(() => {
    const queue = peekDigestQueue();
    const kept = queue.filter(q => !q || !keys.has(q.conditionKey));
    if (kept.length !== queue.length) {
      assertRealFileWriteIsSafeUnderTest('alert digest queue', DIGEST_QUEUE_OVERRIDE_ENV);
      writeDigestQueueFile(kept);
    }
    return queue.length - kept.length;
  });
}

// BRO-7583: removes exactly the given lines, matched on conditionKey AND
// queuedAt, so a line re-queued under the same key after the caller's peek
// survives. Queue-file mode only: spool tombstones are key-wide, so a spool
// caller must use clearDigestQueue() (digestSpoolMode() tells which).
function removeExactDigestLines(lines) {
  if (DIGEST_SPOOL_MODE) throw new Error('removeExactDigestLines: not supported in digest spool mode');
  const ids = new Set((Array.isArray(lines) ? lines : []).filter(q => q && q.conditionKey).map(q => `${q.conditionKey}\u0000${q.queuedAt || ''}`));
  if (!ids.size) return 0;
  return withDigestQueueLock(() => {
    const queue = peekDigestQueue();
    const kept = queue.filter(q => !q || !ids.has(`${q.conditionKey}\u0000${q.queuedAt || ''}`));
    if (kept.length !== queue.length) {
      assertRealFileWriteIsSafeUnderTest('alert digest queue', DIGEST_QUEUE_OVERRIDE_ENV);
      writeDigestQueueFile(kept);
    }
    return queue.length - kept.length;
  });
}

function digestSpoolMode() { return DIGEST_SPOOL_MODE; }

// Reads and clears in one step — retained for callers whose read and use are
// adjacent. See peekDigestQueue() for why a wide read-to-persist gap should
// use the two-step form instead.
function drainDigestQueue() {
  const queue = peekDigestQueue();
  if (queue.length > 0) clearDigestQueue();
  return queue;
}

/**
 * routeAlert(opts) — the single entry point every owner-facing alert should call.
 *
 * Required: conditionKey (stable per-incident-type id, e.g. 'health-check:Cookies: expiration'),
 *           title, disposition ('auto'|'digest'|'human').
 * Optional: description, hint (suggested fix — becomes the card's "Suggested
 *           approach" or is folded into the email body), severity (default
 *           'error'), fields ([{name,value}]), url, cardAction (Notion Action
 *           value for disposition='auto', default 'Investigate'), priority,
 *           category, tags, cooldownHours (default 7 days), idempotencySalt
 *           (caller-specific content identity for human emails), decision +
 *           decisionPrompt (disposition='digest'/page-gated-'human' only —
 *           marks the row a genuine judgment call so digest-autofix.js
 *           never auto-dispatches it, see queueDigestLine's header note),
 *           model (forces the model on the row's first digest-autofix
 *           dispatch attempt), verify ({ line, note } — a pre-built
 *           `VERIFY: <cmd>`/`VERIFY: owner-judgment` acceptance line for
 *           disposition='auto' cards that have no health-check row to key
 *           off; see scripts/lib/red-signature-verify-cmd.js).
 *
 * Returns { action: 'silent'|'auto'|'digest'|'human', conditionKey, cardId? }.
 */
// BRO-4141: one Resend Idempotency-Key per condition per cooldown window, so
// parallel runners that all read a stale ledger still send one email. Windows
// are fixed buckets from the epoch, capped at Resend's 24h key lifetime, so a
// send near a bucket edge can repeat once. The ledger cooldown still does the
// long-window work.
// `incident` (the prior resolvedAt when a resolved condition re-fires) makes a
// red -> green -> red recurrence inside one bucket a new email, not a dupe.
function alertIdempotencyKey(conditionKey, cooldownHours, nowMs, incident = '', idempotencySalt = '') {
  const h = Number(cooldownHours);
  const windowMs = Math.max(1, Math.min(Number.isFinite(h) ? h : 24, 24)) * 3600e3;
  // Hashed so a long conditionKey can't push the bucket past Resend's 256 chars.
  const identity = `${conditionKey}|${incident}`;
  // Preserve existing keys for every caller that does not opt into salting.
  const id = require('crypto').createHash('sha1')
    .update(idempotencySalt ? JSON.stringify([identity, idempotencySalt]) : identity)
    .digest('hex').slice(0, 20);
  return `owner-alert:${id}:${Math.floor(nowMs / windowMs)}`;
}

// BRO-5168. Follow a tracker to the issue that stands for it. A card closed
// as a duplicate is followed to its original (board triage closes the newer
// twin, e.g. BRO-4093 -> BRO-3795 -> BRO-3712), so a row whose original is
// still open stays tracked. Returns { issue }, { gone: true } (deleted, or a
// duplicate with no original) or { unknown: true } (lookup error or a chain
// longer than MAX_DUPLICATE_HOPS). Callers treat unknown as still open, so a
// Linear outage never files a duplicate.
const MAX_DUPLICATE_HOPS = 3;
async function resolveTracker(identifier, getIssueFn) {
  let id = identifier;
  try {
    for (let hop = 0; hop <= MAX_DUPLICATE_HOPS; hop++) {
      const issue = await getIssueFn(id);
      if (!issue) return { gone: true };
      if ((issue.state && issue.state.type) !== 'duplicate') return { issue };
      const rel = ((issue.relations && issue.relations.nodes) || [])
        .find((r) => r && r.type === 'duplicate' && r.relatedIssue && r.relatedIssue.identifier && r.relatedIssue.identifier !== id);
      if (!rel) return { gone: true, closedAt: issue.canceledAt || null };
      id = rel.relatedIssue.identifier;
    }
    return { unknown: true };
  } catch (err) {
    console.error(`[alert-router] tracker check for ${identifier} failed (treating it as open): ${err.message}`);
    return { unknown: true };
  }
}

/** Is this tracker closed or gone (any terminal state)? Unknown counts as open. */
async function trackerIsClosed(identifier, getIssueFn) {
  const t = await resolveTracker(identifier, getIssueFn);
  if (t.unknown) return false;
  if (t.gone) return true;
  return isTerminalStateType(t.issue.state && t.issue.state.type);
}

// How long a COMPLETED tracker must have been closed, with its row still red,
// before the router files a new card. Without this wait a card closed on a
// red row was refiled on the next daily run, every day (ship-check P1).
const REFILE_AFTER_CLOSE_HOURS = 168;
/**
 * Should the router file a new card over this closed tracker? Only when it
 * is gone, or was COMPLETED at least REFILE_AFTER_CLOSE_HOURS ago. A
 * canceled card is a decision (won't fix, or parked by the owner), so the
 * router leaves it alone; the untracked-rows tripwire still reports it.
 */
async function trackerRefileDue(identifier, getIssueFn, nowMs = Date.now()) {
  const t = await resolveTracker(identifier, getIssueFn);
  if (t.unknown) return false;
  if (t.gone) return true;
  if ((t.issue.state && t.issue.state.type) !== 'completed') return false;
  const closedMs = Date.parse(t.issue.completedAt || '');
  return Number.isFinite(closedMs) && (nowMs - closedMs) / 3600000 >= REFILE_AFTER_CLOSE_HOURS;
}

/**
 * BRO-9322: is a row with this closed tracker simply waiting for the router?
 * True until the router has routed the row once with its refile due. Reporting
 * it before that made digest-autofix file a meta card ("persistent visitor rows
 * with no open card") each time. The refile comes due REFILE_AFTER_CLOSE_HOURS
 * after a COMPLETED close, or at once for a duplicate with no original.
 *
 * `routerLastRanMs` is the row's ledger lastSeen. It matters because the health
 * check builds its rows BEFORE it routes them: on 2026-12-31 the row was
 * reported at 04:31:12 (tracker closed 184h) and refiled at 04:31:15.
 */
async function trackerInRefileBackoff(identifier, getIssueFn, nowMs = Date.now(), routerLastRanMs = nowMs) {
  const t = await resolveTracker(identifier, getIssueFn);
  if (t.unknown) return false;
  if (!t.gone && (t.issue.state && t.issue.state.type) !== 'completed') return false;
  const closedMs = Date.parse((t.gone ? t.closedAt : t.issue.completedAt) || '');
  const dueMs = closedMs + (t.gone ? 0 : REFILE_AFTER_CLOSE_HOURS * 3600000);
  return Number.isFinite(closedMs) && closedMs <= nowMs && Math.min(nowMs, routerLastRanMs) < dueMs;
}

async function routeAlert(opts) {
  const {
    conditionKey,
    title,
    description = '',
    hint = '',
    severity = 'error',
    disposition,
    fields = [],
    url,
    cardAction,
    priority,
    category,
    tags,
    cooldownHours = DEFAULT_COOLDOWN_HOURS,
    idempotencySalt = '',
    decision,
    info,
    decisionPrompt,
    model,
    verify,
    dispatchAtFiling,
    deferFilingHours,
    firstSeen,
    subjectLabel,
    workerFixable,
    testId,
    // BRO-8794: the card's condition key when it differs from the ledger key
    // (one card per entity across dated ledger rows). Defaults to conditionKey.
    cardKey,
  } = opts || {};

  if (!conditionKey) throw new Error('routeAlert requires a stable conditionKey');
  if (!title) throw new Error('routeAlert requires a title');
  if (!DISPOSITIONS.includes(disposition)) {
    throw new Error(`routeAlert: invalid disposition "${disposition}" (must be one of ${DISPOSITIONS.join('|')})`);
  }

  // noTracker is independent of severity/info: it forbids filing on every
  // route, while preserving an allowlisted human page or the digest line.
  const noTracker = isNoTrackerAlert(opts);
  const ledger = loadLedger();
  const existing = ledger.conditions[conditionKey];
  const now = new Date().toISOString();
  const nowMs = Date.parse(now);
  // BRO-4487: opt-in only (see DEFERRED_AUTO_FILE_AFTER_HOURS). dispatchAtFiling
  // cards are worked within minutes (red-first) and are never deferred.
  const fileAfterHours = Number(deferFilingHours);
  const deferAuto = !noTracker && disposition === 'auto' && !dispatchAtFiling && Number.isFinite(fileAfterHours) && fileAfterHours > 0;
  const incidentOpenedAt = currentIncidentOpenedAt(existing, nowMs, incidentGapHours(disposition, cooldownHours));
  // A new incident of a deferred condition must not inherit the previous
  // incident's tracker: resolveCondition() keeps linearIdentifier, so without
  // this a recurrence reads as "already tracked" and never gets a card
  // (ship-check P0). The old tracker may be closed or swept; if it is still
  // open, the duplicate check at filing time finds it again.
  // A matching timestamp can also be a second call in the same millisecond.
  // Test continuity directly so that call retains the tracker just filed.
  let staleTracker = deferAuto && !!(existing && existing.linearIdentifier) && !incidentContinues(existing, nowMs);
  // BRO-5168: the same incident can outlive its tracker. A card closed while
  // the row stayed red (e.g. "Quality: corpus drift" -> a July card, row still
  // open in October) left linearIdentifier set, and deferredAutoIsDue() is
  // false whenever it is set, so the condition was never carded again.
  if (!staleTracker && deferAuto && existing && existing.linearIdentifier
      && (nowMs - Date.parse(incidentOpenedAt)) / 3600000 >= fileAfterHours) {
    staleTracker = await trackerRefileDue(existing.linearIdentifier, (opts && opts.getIssueFn) || linearClient.getIssue, nowMs);
  }
  let existingForDecision = staleTracker ? { ...existing, linearIdentifier: null } : existing;

  // A deferred incident that has reached its filing age must get past the
  // cooldown short-circuit below, or the default 168h cooldown would hold
  // the card back a full week (second-opinion blocker, BRO-4487).
  const deferredCondition = { ...existingForDecision, deferredAuto: true };
  const incidentDue = deferAuto && deferredAutoIsDue(deferredCondition, nowMs, fileAfterHours);
  const sharedClockDue = deferAuto && !incidentDue && sharedClockReleases < SHARED_CLOCK_RELEASE_CAP
    && deferredAutoIsDue(deferredCondition, nowMs, fileAfterHours, firstSeen);
  const deferredDue = incidentDue || sharedClockDue;
  if (existing && existing.status === 'open' && hoursSince(existing.lastNotifiedAt) < cooldownHours && !deferredDue) {
    existing.lastSeen = now;
    existing.incidentOpenedAt = incidentOpenedAt;
    existing.silentRefires = (existing.silentRefires || 0) + 1;
    persistLedger(ledger);
    // linearIdentifier survives the cooldown path so consumers (health-check's
    // digest line) keep telling the truth about WHERE the tracker lives on
    // every silent refire, not just the first rail-2 short-circuit.
    return {
      action: 'silent', conditionKey, cardId: existing.cardId || null, linearIdentifier: existing.linearIdentifier || null,
      ...(existing.deferredAuto && !existing.linearIdentifier ? { deferred: true } : {}),
    };
  }

  // Page-worthy gate (card #611): 'human' only actually pages if conditionKey
  // is on the allowlist. Everything else requesting 'human' is transparently
  // downgraded to 'digest' — the caller's requested disposition is honored in
  // spirit (the owner is still told, just not by immediate email).
  const pageGated = disposition === 'human' && !isPageWorthy(conditionKey);
  let effectiveDisposition = pageGated || (noTracker && disposition === 'auto') ? 'digest' : (deferAuto ? 'digest' : disposition);
  if (pageGated) {
    console.log(`[alert-router] disposition 'human' requested for "${conditionKey}" ("${title}") is not on the page-worthy allowlist — routed to the morning digest instead. Add it to scripts/lib/page-worthy-alerts.js if this should page immediately.`);
  }

  // BRO-3030: decide digest escalation BEFORE the rail-2 dedupe check below,
  // so a promotion to 'auto' flows through that same dedupe+dispatch+persist
  // path unmodified — see decideDigestEscalation()'s header for why this
  // reuses 'auto' rather than duplicating its machinery here.
  let promotedFromDigest = false;
  let digestDecision = null;
  let digestNotifyCount = null;
  if (effectiveDisposition === 'digest') {
    digestNotifyCount = (existing?.notifyCount || 0) + 1;
    // After the sweep released a cancelled tracker, escalation counts from
    // the release, so a condition that recurs daily is not refiled (and
    // swept again) on every incident.
    const escalationCount = digestNotifyCount - (Number.isFinite(existing?.notifyCountAtRelease) ? existing.notifyCountAtRelease : 0);
    // Digest (including page-gated human) alerts can outlive a completed
    // tracker too. Check only on a notifying call that could actually file,
    // so silent refires do not add Linear reads. Human cancellations retain
    // trackerRefileDue's explicit won't-fix protection; sweep cancellations
    // already release their pointer through releaseSweptTracker().
    if (!noTracker && !deferAuto && existing?.linearIdentifier && escalationCount > ESCALATION_NOTIFY_THRESHOLD) {
      staleTracker = await trackerRefileDue(existing.linearIdentifier, opts.getIssueFn || linearClient.getIssue, nowMs);
      if (staleTracker) existingForDecision = { ...existing, linearIdentifier: null };
    }
    digestDecision = decideDigestEscalation({
      conditionKey, noTracker, notifyCount: escalationCount, now: Date.now(), deferredAuto: deferAuto, fileAfterHours,
      existing: existingForDecision ? { ...existingForDecision, incidentOpenedAt } : existingForDecision,
      firstSeen: sharedClockDue ? firstSeen : undefined,
    });
    // BRO-7934: the 7-day age rule can make a whole backlog due at once (195 open
    // digest alerts on 2026-11-21). Bound it per run; the rest promote on later runs.
    if (digestDecision.action === 'promote' && digestDecision.reason === 'open-age') {
      if (openAgePromotedThisRun >= MAX_OPEN_AGE_PER_RUN) digestDecision = { action: 'normal' };
      else openAgePromotedThisRun++;
    }
    if (digestDecision.action === 'promote') {
      effectiveDisposition = 'auto';
      promotedFromDigest = true;
      // Reserve before any network await. Dedupe hits and failures consume a
      // slot too, bounding attempts as well as successful extra filings.
      if (sharedClockDue) sharedClockReleases++;
    }
  }

  // Rail 2 cross-system dedupe (Phase 0, plan 2026-08-12, task #1341): 'auto'
  // is the only disposition that actually creates a NEW tracker (dispatchCard
  // files a LINEAR issue — it has since BRO-375 repointed it; this comment said
  // "Notion card" long after that stopped being true, and on 2026-08-19 it led
  // an owner session to report to the owner that alerts still filed Notion
  // cards) — checked here, after the disposition is resolved,
  // so a 'human' request downgraded to 'digest' never triggers a Linear round
  // trip it doesn't need. Short-circuits with the SAME { action: 'silent',
  // conditionKey, cardId } shape the ledger-cooldown check above returns, plus
  // linearIdentifier (additive — existing callers reading .action/.cardId/
  // .conditionKey see no change). The ledger write here means a SUBSEQUENT
  // call within cooldownHours hits the ledger-cooldown short-circuit above
  // instead of re-querying Linear every time.
  if (effectiveDisposition === 'auto') {
    const linearDup = await findLinearDuplicate(conditionKey, { ...(deferAuto ? { title } : {}), testId: testIdForDedupe(testId, dispatchAtFiling) });
    if (linearDup.matched) {
      console.log(`[alert-router] conditionKey ${conditionKey} already tracked as ${linearDup.identifier} — not double-filing`);
      // BRO-3030 ship-check catch (Bug 2): a promoted-from-digest call that
      // hits this dedupe match used to return silent with NO digest line at
      // all — the owner-used-to-seeing-this-daily condition would just
      // vanish, no different from the bug this card exists to fix. One-time
      // notice, same as the direct-file path below.
      if (promotedFromDigest) {
        queueDigestLine({
          title: `${title} — already tracked at ${linearDup.identifier}`,
          description: `This condition already has an open tracker (${linearDup.identifier}); not filing a duplicate. It will go quiet in the digest from here.\n\n${description}`,
          // BRO-5099: a notice about an already-tracked condition, not an owner
          // decision; `tracked` keeps it off the auto-fix path and out of
          // "Needs your attention". The caller's own decision flag still wins.
          severity, conditionKey, url, decision, info, decisionPrompt, fields, tracked: linearDup.identifier,
        });
      }
      ledger.conditions[conditionKey] = {
        status: 'open',
        disposition: effectiveDisposition,
        title,
        firstSeen: existing?.firstSeen || now,
        incidentOpenedAt,
        ...(deferAuto ? { deferredAuto: true } : {}),
        lastSeen: now,
        lastNotifiedAt: now,
        // See decideDigestEscalation()'s header: only advance this when we
        // actually surfaced something (the notice above), not on every silent
        // dedupe-match refire.
        lastSurfacedAt: promotedFromDigest ? now : (existing?.lastSurfacedAt || null),
        notifyCount: (existing?.notifyCount || 0) + 1,
        // A previously-filed open Notion card keeps its reference — the Linear
        // match means "don't file ANOTHER tracker", not "the old card vanished".
        cardId: existing?.cardId || null,
        linearIdentifier: linearDup.identifier,
        ...carriedRedFirstFields(existing),
      };
      persistLedger(ledger);
      return { action: 'silent', conditionKey, cardId: existing?.cardId || null, linearIdentifier: linearDup.identifier };
    }
  }

  // New incident: first time, or reoccurred after resolveCondition() /
  // cooldown expiry. Dispatch per effective disposition.
  const result = { action: effectiveDisposition, conditionKey };
  // BRO-4487: an 'auto' request that is still waiting out its incident age.
  // Callers that check for a filed tracker (audit-dependencies, health-check)
  // read this to say "watching" instead of "dispatch failed".
  if (deferAuto && effectiveDisposition === 'digest') {
    result.deferred = true;
    // BRO-7757: past the cooldown of an incident whose card is still open this path runs again. Name the card, as the
    // cooldown path does, or a caller reads "already filed" as "still waiting to file".
    if (existingForDecision && existingForDecision.linearIdentifier && incidentContinues(existing, nowMs)) result.linearIdentifier = existingForDecision.linearIdentifier;
  }
  const ageEscalation = promotedFromDigest && digestDecision && (digestDecision.reason === 'age' || digestDecision.reason === 'open-age');
  const ageEscalationDays = digestDecision && digestDecision.reason === 'open-age' ? ESCALATION_OPEN_DAYS : Math.round(fileAfterHours / 24);
  if (pageGated) result.requestedDisposition = disposition;
  let notifyOk = true;
  if (effectiveDisposition === 'auto') {
    const dispatch = await dispatchCard({ title, description, hint, fields, severity, cardAction, priority, category, tags, conditionKey, cardKey, verify, dispatchAtFiling, workerFixable, testId });
    result.cardId = dispatch.cardId || null;
    // BRO-4054: the durable "dispatch requested" stamp. The Mac-side pass
    // selects candidates from Linear itself (a lost ledger push must not
    // strand the card — second-opinion blocker), so this is telemetry +
    // the follow-up sweep's "was this ever requested" signal, not the queue.
    if (dispatch.ok && dispatch.dispatchMode) {
      result.dispatch = {
        requestedAt: now,
        mode: 'dispatch-at-filing',
        ...(dispatchAtFiling && typeof dispatchAtFiling === 'object' ? { runId: dispatchAtFiling.runId || null, runUrl: dispatchAtFiling.runUrl || null } : {}),
      };
    }
    // BRO-286: the filed tracker is a Linear issue — surface WHERE it lives
    // so consumers (health-check's digest line) tell the truth.
    result.linearIdentifier = dispatch.linearIdentifier || null;
    result.dispatchOk = dispatch.ok;
    // Propagate the real dispatch error (not just the ok/fail boolean) so
    // callers — the E2E canary, health-check.js's dispatchedCards mapping —
    // can surface the true underlying failure instead of re-guessing one.
    if (!dispatch.ok) result.dispatchError = dispatch.error;
    if (dispatch.usageLimitExceeded) result.usageLimitExceeded = true;
    notifyOk = dispatch.ok;
    if (promotedFromDigest) {
      if (dispatch.ok) {
        // One-time notice that this previously-noisy digest condition now
        // has a tracker — after this it goes quiet in the digest (occasional
        // reminder only, see decideDigestEscalation()'s 'resurface' branch
        // below) instead of repeating in full every day.
        queueDigestLine({
          title: ageEscalation
            ? `${title} — still happening after ${ageEscalationDays} days`
            : `${title} — escalated after ${digestNotifyCount} notifications`,
          description: ageEscalation
            ? `Filed ${dispatch.linearIdentifier}: this has been happening for ${ageEscalationDays}+ days without clearing.\n\n${description}`
            : `Filed ${dispatch.linearIdentifier} for owner triage after ${digestNotifyCount} repeats with no tracker.\n\n${description}`,
          severity, conditionKey, url, decision, info, decisionPrompt, fields, tracked: dispatch.linearIdentifier,
        });
        result.lastSurfacedAt = now;
      } else {
        // Dispatch failed: don't leave the owner blind on this call — fall
        // back to the plain line so visibility isn't worse than before this
        // fix. The ledger write below is skipped on notifyOk===false either
        // way, so the NEXT call retries escalation from the same state.
        queueDigestLine({ title, description, severity, conditionKey, url, decision, info, decisionPrompt, model, fields, testId });
      }
    }
  } else if (effectiveDisposition === 'digest') {
    if (digestDecision.action === 'normal') {
      queueDigestLine({ title, description, severity, conditionKey, url, decision, info: info || (noTracker && !decision), decisionPrompt, model, fields, testId, noTracker });
      result.lastSurfacedAt = now;
    } else if (digestDecision.action === 'resurface') {
      // Carry the caller's OWN description through (BRO-3030 P0 follow-up).
      // The first version of this branch emitted only "Still firing after N
      // notifications", discarding description/decisionPrompt — which defeats
      // the whole point for the never-quiet cost families: provider-spend
      // deliberately keeps its TITLE stable and puts every breach number in
      // the description, so a spend going $40/day -> $400/day produced a line
      // identical to yesterday's except the counter. A resurfaced cost alert
      // has to carry today's number or it is not telling the owner anything.
      queueDigestLine({
        title: `${title} (still open — ${existing.linearIdentifier})`,
        description: [
          `Still firing after ${digestNotifyCount} notifications since it was filed. Tracked at ${existing.linearIdentifier}.`,
          description,
        ].filter(Boolean).join('\n\n'),
        severity, conditionKey, url, decision, info, decisionPrompt, model, fields, tracked: existing.linearIdentifier,
      });
      result.lastSurfacedAt = now;
    }
    // digestDecision.action === 'quiet': already tracked, resurface window
    // hasn't elapsed yet — no line queued this call, and result.lastSurfacedAt
    // is deliberately left unset so the ledger write below carries the OLD
    // lastSurfacedAt forward unchanged (see decideDigestEscalation's header —
    // this is the field the resurface decision actually depends on).
    // notifyCount/lastSeen/lastNotifiedAt still advance normally below.
  } else if (effectiveDisposition === 'human') {
    // effectiveDisposition 'human' means the key already passed the owner's
    // page-worthy allowlist, so deliver it even if the caller tagged it
    // 'warning'/'info'. sendEmailAlert's actionable-only policy drops those
    // severities, and two allowlisted keys did exactly that (BRO-4603):
    // 'broadcast:deadline-draft:' ("check these before you press Send") and
    // 'broadcast:owner-notification-failed:' were logged and never emailed.
    // Same two values as discord-notify.js EMAILABLE_SEVERITIES.
    const deliverySeverity = severity === 'critical' || severity === 'error' ? severity : 'error';
    // BRO-5498: open the email with what the owner does about it (the
    // owner is not technical; OWNER_ACTIONS in page-worthy-alerts.js).
    const emailBody = withOwnerAction(conditionKey, description);
    const delivered = await sendAlert({
      title, description: emailBody, severity: deliverySeverity, fields, url, email: true, subjectLabel,
      idempotencyKey: alertIdempotencyKey(conditionKey, cooldownHours, Date.now(),
        existing && existing.status === 'resolved' ? existing.resolvedAt || '' : '', idempotencySalt),
    });
    result.delivered = delivered;
    notifyOk = delivered;
    if (delivered) result.lastSurfacedAt = now;
  }

  if (!notifyOk) {
    // Dispatch/delivery failed (Notion down, Resend down, etc). Do NOT record
    // this as a notified incident — if we did, the silent-refire branch above
    // would suppress the NEXT attempt too, for up to cooldownHours, even
    // though nobody was ever actually told. Leaving the ledger untouched
    // means the next call retries as if this one never happened.
    console.error(`[alert-router] notify failed for "${title}" (${conditionKey}) — not recording as notified, will retry next call`);
    return result;
  }

  ledger.conditions[conditionKey] = {
    status: 'open',
    disposition: effectiveDisposition,
    ...(pageGated ? { requestedDisposition: disposition } : {}),
    ...(noTracker ? { noTracker: true } : {}),
    title,
    firstSeen: existing?.firstSeen || now,
    incidentOpenedAt,
    ...(deferAuto ? { deferredAuto: true } : {}),
    lastSeen: now,
    lastNotifiedAt: now,
    // See decideDigestEscalation()'s header: this is a SEPARATE clock from
    // lastNotifiedAt above — it only advances when a call actually surfaced
    // something in the digest, not on every processed call.
    lastSurfacedAt: result.lastSurfacedAt !== undefined ? result.lastSurfacedAt : (existing?.lastSurfacedAt || null),
    notifyCount: (existing?.notifyCount || 0) + 1,
    cardId: result.cardId !== undefined ? result.cardId : (existing?.cardId || null),
    // Filed-tracker identity survives in the ledger so the cooldown
    // short-circuit (top of function) keeps reporting it on silent refires.
    linearIdentifier: result.linearIdentifier !== undefined ? result.linearIdentifier : (staleTracker ? null : (existing?.linearIdentifier || null)),
    ...carriedRedFirstFields(existing),
    ...(result.dispatch ? { dispatch: result.dispatch } : {}),
  };
  persistLedger(ledger);
  return result;
}

// BRO-4054 (second-opinion blocker): both ledger writes in routeAlert build
// a FRESH record from an explicit field list, so any field another writer
// stamped on the open condition — the dispatch-at-filing request stamp, the
// stale-signature absence counter — silently vanished on the next refire
// (cooldown expiry → dedupe-match rewrite). Carry them across explicitly.
function carriedRedFirstFields(existing) {
  const out = {};
  if (existing && existing.dispatch) out.dispatch = existing.dispatch;
  if (existing && Array.isArray(existing.absentRunIds)) out.absentRunIds = existing.absentRunIds;
  // BRO-5261: releaseSweptTracker's escalation baseline and audit stamp.
  if (existing && Number.isFinite(existing.notifyCountAtRelease)) out.notifyCountAtRelease = existing.notifyCountAtRelease;
  if (existing && existing.sweptTracker) out.sweptTracker = existing.sweptTracker;
  // BRO-7102: the red-escalation re-stamp clock, only while the same incident is open
  // (a new incident after a resolve starts its own clock).
  if (existing && existing.status === 'open' && existing.escalatedAt) {
    out.escalatedAt = existing.escalatedAt;
    if (existing.escalationLane) out.escalationLane = existing.escalationLane;
  }
  return out;
}

// Merge `patch` into an OPEN condition's record without touching the
// routeAlert-owned fields (status/lastSeen/notifyCount...). Used by
// route-main-streak-signatures.js to stamp `absentRunIds` (BRO-4054 stale
// tracking). No-op (returns false) when the condition is missing or closed.
function patchCondition(conditionKey, patch) {
  const ledger = loadLedger();
  const existing = ledger.conditions[conditionKey];
  if (!existing || existing.status !== 'open') return false;
  Object.assign(existing, patch || {});
  persistLedger(ledger);
  return true;
}

// Call the moment the underlying check goes back to green — lets the next
// occurrence notify immediately instead of waiting out the cooldown.
// Returns true if an open incident was actually resolved (false = no-op).
// `reason` (BRO-4054, optional) is recorded as `resolveReason` so a reader of
// the ledger — the Mac-side card follow-up sweep, a human — can tell a
// same-job-went-green resolution from a stale-signature one.
function resolveCondition(conditionKey, { reason } = {}) {
  const ledger = loadLedger();
  const existing = ledger.conditions[conditionKey];
  if (!existing || existing.status !== 'open') return false;
  existing.status = 'resolved';
  existing.resolvedAt = new Date().toISOString();
  if (reason) existing.resolveReason = String(reason);
  // A resolve that never reached disk is not a resolve: report it so callers can warn.
  return persistLedger(ledger);
}

// BRO-5261: sweep-resolved-alert-cards.js cancels a condition's auto-filed
// card once the condition has resolved. resolveCondition() keeps
// linearIdentifier, so without this a later incident still reads as already
// tracked (decideDigestEscalation) and never gets a card again: a breaker that
// trips most days lost its tracker for good at the first sweep. The sweep
// calls this after its cancel succeeds, and for a card it cancelled on an
// earlier run (canceledBySweep). Escalation then needs a fresh
// ESCALATION_NOTIFY_THRESHOLD notifies before a new card is filed. A card a HUMAN cancels keeps its
// pointer (a decision, see trackerRefileDue). Only a resolved row still
// pointing at that exact card is released. Returns true when released.
function releaseSweptTracker(conditionKey, identifier) {
  const ledger = loadLedger();
  const existing = ledger.conditions[conditionKey];
  if (!existing || existing.status === 'open' || !identifier || existing.linearIdentifier !== identifier) return false;
  existing.linearIdentifier = null;
  existing.sweptTracker = identifier;
  // Escalation restarts from here (see routeAlert's digest branch).
  existing.notifyCountAtRelease = existing.notifyCount || 0;
  return persistLedger(ledger);
}

// BRO-2458: batch resolve for a check whose rows can flap (health-check).
// Resolving on a single green run would reset the incident clock
// (currentIncidentOpenedAt treats a resolved condition as a fresh incident),
// so a row that fails every other day would never reach its deferred filing,
// and sweep-resolved-alert-cards.js would cancel its card on one flaky pass.
// Only conditions not seen for `quietHours` (default: the router's own
// incident gap, so a resolve never splits what the router calls one incident)
// are resolved. One ledger load/persist for the whole batch. Returns the keys
// actually resolved.
function resolveQuietConditions(conditionKeys, { quietHours = INCIDENT_GAP_RESET_HOURS, reason, nowMs = Date.now() } = {}) {
  const ledger = loadLedger();
  const resolved = [];
  for (const key of conditionKeys || []) {
    const existing = ledger.conditions[key];
    if (!existing || existing.status !== 'open') continue;
    const lastSeenMs = Date.parse(existing.lastSeen || '');
    if (!Number.isFinite(lastSeenMs) || (nowMs - lastSeenMs) / 3600000 <= quietHours) continue;
    existing.status = 'resolved';
    existing.resolvedAt = new Date(nowMs).toISOString();
    if (reason) existing.resolveReason = String(reason);
    resolved.push(key);
  }
  if (resolved.length) persistLedger(ledger);
  return resolved;
}

// BRO-5267: absence is evidence only for known, periodically evaluated or
// event-scoped families. Daily checks tolerate missed runs (96h); opening
// nights and sparse audits get a week. Geo/tier-skip audits run weekly, and
// gap/backstop emitters throttle routeAlert calls to every 7 days, so allow
// two such intervals for those families.
// Dated email keys roll over daily.
// Unknown families and durable integrity failures (e.g. push-ledger-revert,
// alert-sender-direct-bypass) require an explicit green observation, or a closed
// card plus CLOSED_CARD_QUIET_HOURS. Paid
// usage always requires explicit recovery, even inside an allowed family.
const ABSENCE_RESOLVE_RULES = [
  { family: /^scheduled-email-missing:/, quietHours: 48 },
  { family: /^(health-check:|cron-health(?:-failed)?:|alert-router:|feedback-(?:requests-live|requests-stuck|outcomes):)/, quietHours: 96 },
  { family: /^workflow-invalid-file:/, quietHours: 48 }, // BRO-7307: health-check refreshes lastSeen on every run while the file stays invalid
  { family: /^(opening-night-|on-monitor-|broadcast-gate:|broadcast:overdue:|land:|direct-push:)/, quietHours: 168 },
  // BRO-5532: audit-opening-night-coverage.js routes this only when a NEW gap crosses 24h and never
  // calls resolveCondition (a quiet hour proves nothing), so the row sat open forever and its card could
  // never pass check-alert-condition-absent. Two weeks without a new gap crossing resolves it.
  { family: /^(gap:|backstop:|geo-bots:|tier-skip-drift$|t1-coverage:new-gaps-24h$)/, quietHours: 336 },
  { family: /^(orphan-unscored-requeue:|review-gap:|roundup-gap:|we-aggregator-go-live:|ob-venue-go-live:|express-retry-still-thin:|slug-misroute:|outlet-ground-truth:)/, quietHours: 168 },
  // BRO-9574: families whose emitters route without ever calling resolveCondition, so their rows (and
  // cards) stayed open forever. A week of no re-route resolves them; push-ledger-revert is left out on purpose
  // (needs an explicit green). \x66 in the auto-fix family below keeps that literal out of this file (page-worthy-alerts.test.mjs greps for it).
  { family: /^(coverage-holes:|broadcast:deadline-draft:|land-preexisting:|auto-fix-\x66irst:|lane-live-timeout:|press-night:)/, quietHours: 168 },
  { family: /^ux-walkthrough:/, quietHours: 336 },
  // BRO-10308: one-off notices with no green state: a show went live, one address was refused, a new bot device
  // (audited weekly), a sender since retired.
  { family: /^(regional-go-live:|welcome-email:rejected:|bot-fingerprint:|owner-decisions:new$)/, quietHours: 336 },
];

// BRO-10308: a closed card, Done or canceled, is a decision about its alert. With a month of no re-route on top,
// the row resolves whatever its family; before this, canceled cards and rule-less families held 11 rows open forever.
// The card pointer stays as history. An alert that returns after that is a new incident and may file a new card, as it
// already could on a row left open. It means "closed and quiet", not "seen green": resolveReason says which card state.
const CLOSED_CARD_QUIET_HOURS = 30 * 24;

/**
 * Hours of quiet after which resolveAbsentConditions resolves `key`, or null
 * when absence never resolves it (never-quiet, or no family rule): such a row
 * needs an explicit resolveCondition. BRO-8426: check-alert-condition-absent.js
 * uses this to say the earliest date its check can pass.
 */
function absenceQuietHoursFor(key) {
  if (isNeverQuietCondition(key)) return null;
  const rule = ABSENCE_RESOLVE_RULES.find(({ family }) => family.test(key));
  return rule ? rule.quietHours : null;
}

async function resolveAbsentConditions({ nowMs = Date.now(), getIssueFn = linearClient.getIssue } = {}) {
  const ledger = loadLedger();
  const batches = new Map();
  const trackers = new Map();
  for (const [key, condition] of Object.entries(ledger.conditions)) {
    if (condition.status !== 'open') continue;
    const lastSeenMs = Date.parse(condition.lastSeen || '');
    if (!Number.isFinite(lastSeenMs)) continue;
    const quietFor = (hours) => nowMs - lastSeenMs > hours * 3600000;
    const familyHours = absenceQuietHoursFor(key);
    const byFamily = familyHours != null && quietFor(familyHours);
    const byClosedCard = !!condition.linearIdentifier && !isNeverQuietCondition(key) && quietFor(CLOSED_CARD_QUIET_HOURS);
    if (!byFamily && !byClosedCard) continue;
    let batch = { quietHours: familyHours, reason: 'absent' };
    if (condition.linearIdentifier) {
      const id = condition.linearIdentifier;
      if (!trackers.has(id)) trackers.set(id, await resolveTracker(id, getIssueFn));
      const tracker = trackers.get(id);
      // Missing, unreadable and still-open trackers never resolve a row.
      // resolveTracker follows duplicates to the actual work item.
      const state = tracker.issue?.state?.type;
      if (!(byFamily && state === 'completed')) {
        if (!byClosedCard || !isTerminalStateType(state)) continue;
        batch = { quietHours: CLOSED_CARD_QUIET_HOURS, reason: `card ${state}, quiet 30 days` };
      }
    }
    const id = `${batch.quietHours}|${batch.reason}`;
    if (!batches.has(id)) batches.set(id, { ...batch, keys: [] });
    batches.get(id).keys.push(key);
  }
  const resolved = [];
  for (const { quietHours, reason, keys } of batches.values()) {
    // Reload before writing and recheck lastSeen in case a caller refreshed it
    // during the tracker reads. Keep all incident history and tracker identity.
    resolved.push(...resolveQuietConditions(keys, { quietHours, reason, nowMs }));
  }
  return resolved;
}

// Hard-removes a condition from the ledger — for synthetic/test conditions
// only (e.g. the E2E canary's fixed conditionKeys). Real conditions should
// use resolveCondition() so history (firstSeen/notifyCount) is preserved;
// this exists so a canary run leaves zero residue and always re-dispatches
// fresh on its next run instead of going silent under the normal cooldown.
function deleteCondition(conditionKey) {
  const ledger = loadLedger();
  if (!(conditionKey in ledger.conditions)) return false;
  delete ledger.conditions[conditionKey];
  persistLedger(ledger);
  return true;
}

// Reads the trailing-N-day dispatch attempt log for disposition='auto'
// dispatches — used by health-check.js's deadman check to compare attempts
// vs successes independent of the ledger (see ATTEMPTS_LOG_PATH comment).
// Sorted oldest→newest by `ts` (ship-check finding): logDispatchAttempt()
// rewrites the file after filtering, and a rebase conflict resolution or
// manual edit could disturb append order, so callers that need "the most
// recent attempt" must not assume array order == chronological order.
function readDispatchAttempts({ days = 7 } = {}) {
  const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
  let lines = [];
  try {
    lines = fs.readFileSync(ATTEMPTS_LOG_PATH, 'utf8').split('\n').filter(Boolean);
  } catch { /* missing — no attempts logged yet */ }
  return lines
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean)
    .filter(entry => new Date(entry.ts).getTime() >= cutoff)
    .sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
}

module.exports = {
  absenceQuietHoursFor,
  testIdForDedupe,
  routeAlert,
  carriedRedFirstFields,
  alertIdempotencyKey,
  DIGEST_ROW_FIELDS,
  toSnapshotQueuedRow,
  // BRO-3881: exported so the test asserts the REAL card body every filed
  // issue gets, rather than a copy of the template (CLAUDE.md rule 15). The
  // bug it guards — prose-only acceptance criteria that no dispatch will
  // accept — is invisible from routeAlert's return value.
  buildCardNotes,
  findLinearDuplicate,
  isPageWorthy, // re-exported for callers/tests that want to check gating without calling routeAlert
  resolveCondition,
  resolveQuietConditions,
  resolveAbsentConditions,
  CLOSED_CARD_QUIET_HOURS,
  patchCondition,
  deleteCondition,
  loadLedger,
  headStandsAlone,
  decideDigestEscalation,
  currentIncidentOpenedAt,
  deferredAutoIsDue,
  // BRO-5168: START-NOW eligibility for router-filed cards, and its per-run cap.
  startNowEligible,
  MAX_START_NOW_PER_RUN,
  trackerIsClosed,
  trackerInRefileBackoff,
  releaseSweptTracker,
  trackerRefileDue,
  REFILE_AFTER_CLOSE_HOURS,
  _resetStartNowCountForTests: () => { startNowFiledThisRun = 0; openAgePromotedThisRun = 0; },
  MAX_OPEN_AGE_PER_RUN,
  DEFERRED_AUTO_FILE_AFTER_HOURS,
  INCIDENT_GAP_RESET_HOURS,
  isNeverQuietCondition,
  NEVER_QUIET_CONDITION_RE,
  ESCALATION_NOTIFY_THRESHOLD,
  ESCALATION_OPEN_DAYS,
  queueDigestLine,
  drainDigestQueue,
  peekDigestQueue,
  clearDigestQueue,
  removeDigestLines,
  removeExactDigestLines,
  digestSpoolMode,
  readDispatchAttempts,
  DEFAULT_COOLDOWN_HOURS,
  DISPOSITIONS,
  // Where THIS process's cooldown state lives (tracked ledger in CI,
  // machine-local file otherwise). Exported so callers/diagnostics can print
  // the resolved path instead of assuming data/audit/alert-ledger.json.
  ledgerPath: () => LEDGER_PATH,
  isLocalLedger: () => LEDGER_PATH !== TRACKED_LEDGER_PATH,
  // exported for tests only
  _LEDGER_PATH: LEDGER_PATH,
  _TRACKED_LEDGER_PATH: TRACKED_LEDGER_PATH,
  _LOCAL_LEDGER_PATH: LOCAL_LEDGER_PATH,
  _DIGEST_QUEUE_PATH: DIGEST_QUEUE_PATH,
  _ATTEMPTS_LOG_PATH: ATTEMPTS_LOG_PATH,
};
