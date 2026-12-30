/**
 * digest-autofix — the morning digest FIXES issues instead of asking the owner.
 *
 * Owner mandate 2026-08-02 (fifth escalation on this email, verbatim): "Why do
 * I need to hit 'Fix this'. I'm obvi going to hit it for everything here. So
 * why EVEN ASK ME? … Just have a Claude session fix them."
 *
 * The Fix-this button (card #634) was a human finger in front of an already
 * automated pipeline: the button's endpoint files a "BSC Daily: <name>" card
 * and the backlog drain / bsc-next --headless dispatches cards as fix
 * sessions. This module removes the finger: at digest-build time every named
 * health issue gets its card filed (deduped against the shared task list) and
 * the oldest few are dispatched through the EXACT same detached
 * `bsc-next.js --id N --headless` spawn the backlog drain uses
 * (scripts/backlog-drain.js) — one code path, same guards (duplicate lease,
 * dead-dispatch, verify gate), no new dispatch machinery.
 *
 * Safety rails:
 *  - DISPATCH_CAP per digest run (a 14-warning morning queues, never fans out
 *    14 sessions; the drain's own 3 ticks/day keep draining the rest).
 *  - Dedup: an open task whose subject contains "BSC Daily: <name>" (or the
 *    email-worker's "Fix: BSC Daily: <name>" variant) is NEVER re-filed —
 *    same conditionKey idea as api/autonomous-action handleDispatch.
 *  - bsc-next's own refusal guards still apply to every dispatch (this module
 *    deliberately spawns the CLI, never re-implements its checks — the same
 *    reasoning as backlog-drain.js's header comment).
 *  - Everything is fail-soft: a broken create/dispatch degrades that ONE row
 *    to 'card-failed'/'dispatch-attempted', never blocks the email.
 *
 * Digest v3.1 (task #843, owner escalation 2026-08-02, verbatim: "why do I
 * need to hit 'Fix this'... I'm obvi going to hit it for everything here"):
 * the "Needs your attention" bucket (owner-alert-router's disposition:'digest'
 * queue — scripts/lib/owner-alert-router.js's queueDigestLine) got ZERO
 * autofix coverage — every row rendered as a bare Dispatch-a-fix button,
 * forever, because planAutofix only ever read health.errors/warns/
 * extraIssues. planAutofix now also accepts `queued` (health.queued, same
 * {conditionKey,title,description,severity,url} shape) and folds each row
 * into the SAME plan/dispatch pipeline as a health row — UNLESS the caller
 * marked it `decision: true` (a genuine judgment call, e.g. "raise the
 * budget vs cut spend"), which renders a button and NEVER auto-dispatches.
 * Default (no `decision` flag) is auto-dispatch — matches the owner's own
 * read that both examples that prompted this card (scraping spend over
 * budget, main test.yml still red) are technical investigations, not
 * decisions.
 *
 * Attempt-memory (reusing #635's scripts/lib/attempt-memory.js, same
 * pattern as scripts/lib/backlog-drain.js's header comment: attempt-memory
 * was built for the paused nightly loop's own ledger, so THIS module feeds
 * it entries from its OWN ledger, data/audit/digest-autofix-ledger.jsonl,
 * shape-compatible: {cardId, contentHash, event: 'card-pass'|'card-fail'}).
 * A row that fails twice unchanged is 'parked', never redispatched blind.
 * A row's SECOND dispatch attempt (same content, first attempt failed)
 * escalates to --model opus — the loop's own "hard enough to escalate"
 * policy (scripts/lib/bsc-next-model.js), applied here explicitly since
 * these headless dispatches carry no triage-queue entry for bsc-next's own
 * model resolution to key off.
 */

'use strict';

const fs = require('fs');
const { FILER_REFRESH_MARKER } = require('./filer-refresh-marker.js');
const path = require('path');
const { isTestRun } = require('./test-run-guard');
const { numberFreeTitle, titleCore } = require('./card-dedupe');
const { spawn, execFileSync } = require('child_process');
const dispatchLedger = require('./dispatch-ledger.js');
const dispatchReconcile = require('./dispatch-reconcile.js');
const { withFileLock } = require('./file-lock.js');
const { checkPark, computeContentHash, isNoStartOutcome } = require('./attempt-memory.js');
// BRO-3412: this path had neither of the two guards the sibling backlog
// drain has (spend circuit breaker, concurrency ceiling) — verified by grep,
// not assumed: this module's require list previously had no path to either
// primitive. Imported, not re-derived (CLAUDE.md rule 15) — same functions
// scripts/backlog-drain.js:468-471 calls, fed THIS module's own ledger
// (digest-autofix-ledger.jsonl) the same way backlog-drain.js feeds them its
// own (backlog-drain-ledger.jsonl). Each drain's ceiling stays independently
// scoped to the taskIds IT dispatched — the same pattern
// dispatch-watchdog-core.js's openHeadlessJobTasks already uses against the
// same shared dispatch-ledger.jsonl — so this does NOT introduce a shared
// cross-drain budget; that would be new infrastructure, out of scope here
// (plan review, BRO-3412). Spend threshold stays the shared default.
// BRO-3438 (owner-approved 2026-09-15) raised the DIGEST's concurrency ceiling
// from that shared default of 2 to 3 — at the CALLER, not here, so every other
// drain importing these same defaults is unaffected.
const {
  computeSpendCircuitBreaker, computeConcurrency,
  DEFAULT_CONCURRENCY_CAP, DEFAULT_SPEND_THRESHOLD_USD,
} = require('./backlog-drain.js');
// BRO-2499: the marker this module stamps onto every issue it files (via the
// --park reason, which linear-issue-create.js prepends to the description as
// `PARKED: <reason>`) and which linear-dispatch.js's autofixFiledIssueGuard
// recognises. Defined in the leaf so the writer and the recogniser cannot
// drift apart.
const { AUTOFIX_FILED_MARKER, BSC_DAILY_TITLE_PREFIX } = require('./autofix-filed-marker.js');
const { LINEAR_TASK_ID_RE, LINEAR_IDENTIFIER_RE } = require('./task-id-namespace.js');
// BRO-3923: never file/reattach a "BSC Daily: Watchdog parked #<bare
// numeric>" tracker for the frozen Notion mirror — see that module's header
// for the incident (31 hand-canceled trackers, 2026-09-21).
const { isWatchdogParkedMirrorTracker } = require('./digest-autofix-mirror-park-guard.js');
const { startNowHealthRowReason, startNowLine, START_NOW_REFUSED_RE } = require('./start-now-filing.js');

// Pulling a Linear identifier out of linear-issue-create.js's JSON output.
// Built from the shared identifier shape rather than a third hand-written
// `[A-Z]+-\d+` — ship-check (Codex) caught these two parsers still rejecting
// the digit-bearing team keys that LINEAR_TASK_ID_RE above now accepts, which
// would have left a card created-but-unparseable.
const LINEAR_IDENTIFIER_IN_JSON_RE = new RegExp(`"identifier":\\s*"(${LINEAR_IDENTIFIER_RE.source})"`);

const REPO = path.join(__dirname, '..', '..');
// Under node:test the logs go to a per-process temp dir, removed on exit.
const LOG_DIR = process.env.DIGEST_AUTOFIX_LOG_DIR || (isTestRun()
  ? (() => {
    const dir = path.join(require('os').tmpdir(), `digest-autofix-test-logs-${process.pid}`);
    // Tests re-require this module per case; register the cleanup once per process.
    const flag = Symbol.for('digest-autofix-log-cleanup');
    if (!process[flag]) {
      process[flag] = true;
      process.once('exit', () => { try { require('fs').rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
    }
    return dir;
  })()
  : path.join(REPO, 'data', 'audit', 'digest-autofix-logs'));
const DIGEST_LEDGER_PATH = path.join(REPO, 'data', 'audit', 'digest-autofix-ledger.jsonl');
const DISPATCH_CAP = 3;
// A dispatched row's bsc-runner job-spawned event never arrives (refused
// before it ever reached bsc-runner — same failure modes backlog-drain.js
// documents: runner disabled, live cmux duplicate, lease already held).
// Without a timeout the row would sit unresolved forever, permanently
// occupying attempt-memory's "in flight" slot.
// Single source of truth: scripts/lib/dispatch-reconcile.js, the module this
// value is handed straight back to as classifyDispatches' `orphanTimeoutH`.
// All three reconcilers used to declare their own `= 3` (BRO-3321).
const ORPHAN_TIMEOUT_H = dispatchReconcile.ORPHAN_TIMEOUT_H;
const VALID_MODELS = new Set(['opus', 'sonnet', 'haiku']);

// Canonical row-family key (BRO-232 S4): different checks sometimes name the
// SAME underlying condition two different ways — health-check.js's own
// last-run-failure scan emits "Cron failed: X" while its repeat-failure scan
// emits "Workflow repeat-failure: X" for the identical workflow. Without a
// shared key, card filing / matchOpenTask / ledger grouping treated them as
// two unrelated rows, splitting attempt-memory across two cards that could
// never individually resolve (fixing the workflow clears BOTH names at once).
const ROW_FAMILY_PREFIXES = [
  /^Cron failed:\s*/i,
  /^Workflow repeat-failure:\s*/i,
];

// Strips ONE matching family prefix and repeat-failure job/step details.
// Card identity stays per workflow; the original row retains step details.
// Returns the name unchanged when no prefix matches — the common case, byte-
// identical to today's behavior for the vast majority of rows.
function familyDisplayName(name) {
  const s = String(name || '').trim();
  for (const re of ROW_FAMILY_PREFIXES) {
    const stripped = s.replace(re, '');
    if (stripped !== s) {
      return (/^Workflow repeat-failure:/i.test(s)
        ? stripped.replace(/ \/ .+ \/ .+$/, '')
        : stripped).trim();
    }
  }
  return s;
}

// Match key: family display name, case/whitespace-normalized.
function rowFamilyKey(name) {
  return familyDisplayName(name).toLowerCase().replace(/\s+/g, ' ');
}

// BRO-3427: mirror-image of the prefix rule above — every one of this repo's
// per-show opening-night checks self-declares its remediation title as
// "<condition> on ${show.title || show.id}" (scripts/lib/opening-night-
// checks/*.check.js, grepped: stale-upcoming-tag, placeholder-synopsis,
// cv-wrongproduction-unhandled, publish-date-pre-opening, fulltext-mentions-
// show, etc. — all the SAME literal separator). Splitting on the FIRST
// " on " is correct even when a show title itself contains " on " (e.g.
// "Once on This Island"): the condition text is a fixed phrase that never
// contains " on ", so the first occurrence is always the condition/show
// boundary. Operates on the prefix-stripped name so a row carrying BOTH a
// known prefix and an "on show" suffix still resolves to the right
// condition. Rows with no " on " at all (most non-per-show conditions)
// return null and are never folded — see planAutofix's foldable check below.
const ON_SHOW_SUFFIX_RE = /^(.+?) on (.+)$/;

// KNOWN LANDMINE (ship-check finding — accepted, not fixed, see rationale):
// this applies to EVERY row this module sees, not just per-show opening-
// night-check remediations — anything whose raw name happens to contain
// literal " on " gets split the same way. Grepped repo-wide (2026-09-15):
// today's non-per-show producers each emit a FIXED, unique string containing
// " on " (health-check.js:3761 "...zero critic reviews on site",
// claude-auth-health.js's "...unusable on the Mac" /"...running on pay-per-
// token, not the subscription") — none collide with each other or with a
// real per-show condition, so folding just gives them a slightly blunter
// title, never a wrong merge. The unguarded risk is a FUTURE addition: two
// unrelated conditions that happen to share an identical prefix before
// " on " (e.g. "Failure on deploy" / "Failure on scoring") WOULD fold
// together incorrectly — there is no producer-identity signal (no
// isPerShow flag) for this function to check. Restricting folding to known
// per-show producers would need that signal threaded through
// normalizeQueuedRows/queueDigestLine — a real architecture change, left
// for if/when a real collision is observed rather than spent on a landmine
// that has never actually gone off.
// BRO-5486: per-show rows that do NOT use the " on <show>" shape. Measured
// 2026-10-16: audit-show-review-gap.js queues `Review gap — "<show>" missing N
// cited review(s)` once per show (13 cards in one pass) and audit-coverage-
// holes.js queues `<show-id>: N review(s) the automatic settler cannot settle` (before BRO-9070: `... need a decision (...)`). Each embeds
// the show AND a count in the title, so the exact-title dedup could never
// reattach them and every show minted its own card. These patterns fold them
// onto ONE stable-titled card per kind exactly like the " on " rows (cap and
// batch spill included). Add a row here when a new audit emits one row per
// show; the title must stay free of counts so the card identity is stable.
const PER_SHOW_KIND_PATTERNS = [
  { re: /^Review gap — "(.+)" missing \d+ cited review\(s\)$/, condition: 'Review gaps (cited reviews not yet collected)' },
  // BRO-9070: the settler took over these rows; only a stuck settler is reported now. The old title stays matched so
  // rows queued before the change fold onto the same card until they clear.
  { re: /^([a-z0-9][a-z0-9-]*): \d+ review\(s\) the automatic settler cannot settle$/, condition: 'Review settler stuck (model votes not answering)' },
  { re: /^([a-z0-9][a-z0-9-]*): \d+ review\(s\) need a decision\b/, condition: 'Reviews need a decision (rejected real review or score outside rating)' },
  // BRO-6338: replay-pending-bylines.js files one card per show (conditionKey pending-unrecoverable:<show>); 4 of 23 digest cards in 72h.
  { re: /^\d+ review\(s\) for ([a-z0-9][a-z0-9-]*) stuck in _pending with no text and no byline$/, condition: 'Reviews stuck in _pending with no text and no byline' },
];

// BRO-9989: "Test red on main: <test>" (land-alert.js) names a different broken test each time, not one condition on
// many shows. Folded, every new red test joined one card, and on Dec 29 2026 six of them sat on a card paused to
// Jan 3 for tests already fixed. Each test keeps its own card; its shared testId finds one filed elsewhere.
const NEVER_FOLD_RE = /^Test red on main: /;

function splitOnShowSuffix(name) {
  const display = familyDisplayName(name);
  if (NEVER_FOLD_RE.test(display)) return null;
  for (const { re, condition } of PER_SHOW_KIND_PATTERNS) {
    const k = re.exec(display);
    if (k) return { condition, show: k[1].trim() };
  }
  const m = ON_SHOW_SUFFIX_RE.exec(display);
  return m ? { condition: m[1].trim(), show: m[2].trim() } : null;
}

// "a condition matching 60 shows should not produce one card with 60 shows
// in it" (BRO-3427 suggested approach) — real-world max observed is 14
// (Stale 'upcoming' tag), so this comfortably covers today's data while
// still bounding a single card's blast radius. A condition exceeding the cap
// spills into additional cards ("BSC Daily: <condition> (batch 2)", etc.),
// each independently filed/dispatched/verified.
const MAX_FOLD_PER_CONDITION = 20;

const OPEN_TASK_SUBJECT_RE = /^(?:Fix: )?BSC Daily: (.+)$/;

// BRO-4487: a digest row is filed as a card only after it has been present for
// PERSIST_BEFORE_FILING_HOURS. Measured 2026-10-01: 320 digest-autofix cards
// filed, 15 ever completed, 271 open across 243 distinct conditions; most
// conditions clear by themselves within days. Rows younger than that render
// as 'watching'. First/last sightings live in a machine-local file (this runs
// from the Mac's morning digest; a tracked file there dirties the shared
// checkout), keyed by the row's conditionKey when it has one, else its title
// with count tokens normalized so "(438/250 reqs)" and "(1048/250 reqs)" are
// one condition while "web_unlocker2" vs "serp_api1" stay distinct.
const PERSIST_BEFORE_FILING_HOURS = 72;
// BRO-5430: the digest runs once a day, so the 4th sighting lands at 72h plus
// or minus launchd drift (a Mac asleep at 07:30 runs late). A strict 72h
// compare held Oct 12 rows on Oct 15 by seconds. Any slack under 24h keeps
// the 3rd sighting (~48h) held.
const GATE_SLACK_HOURS = 12;
const SEEN_GAP_RESET_HOURS = 96; // tolerates one missed daily digest run
const SEEN_PRUNE_AFTER_DAYS = 14;
const DIGEST_SEEN_PATH = process.env.DIGEST_AUTOFIX_SEEN_PATH
  || path.join(require('os').homedir(), '.broadwayscore-state', 'digest-autofix-seen.json');

// BRO-7488: the persistence clock must not live only in a machine-local file.
// Every health-check row in the tracked snapshot carries `firstSeen`
// (health-first-seen.js), which survives a row clearing for up to 7 days, so
// the sender and the Mac pass read the same clock. Used to compute a row's AGE
// only; it is never written into the local seen file. health-first-seen.js
// seeds rows with 1970-01-01 when its history file is missing or unreadable,
// so anything before 2000 counts as unknown, never as "very old".
const REAL_FIRSTSEEN_AFTER_MS = Date.parse('2000-01-01T00:00:00Z');
// A row released ONLY by the shared clock (the local clock still says young)
// is capped per run so a reset local file cannot file a burst of cards at once.
const SHARED_CLOCK_RELEASE_CAP = 3;

/** PURE. ISO string when `v` is a believable first-seen time at or before `nowMs`, else null. */
function validFirstSeen(v, nowMs = Date.now()) {
  const t = Date.parse(v);
  return Number.isFinite(t) && t > REAL_FIRSTSEEN_AFTER_MS && t <= nowMs + 3600000 ? new Date(t).toISOString() : null;
}

/** PURE. The earlier of two optional first-seen values (null when neither is believable). */
function earlierFirstSeen(a, b) {
  const x = validFirstSeen(a), y = validFirstSeen(b);
  if (x && y) return Date.parse(x) <= Date.parse(y) ? x : y;
  return x || y;
}

/** PURE. Stable identity for a plan row across days. */
function persistenceKey(row) {
  // BRO-5486: a folded row's conditionKey is its FIRST show's, which changes as
  // shows clear or the queue reorders; keying on it restarted the 72h hold.
  // Skip the ck: branch for folded rows; the normalized-title path below keeps
  // the digit-to-N handling every title key already had.
  if (row && row.conditionKey && !Array.isArray(row.affected)) return `ck:${row.conditionKey}`;
  const title = String((row && (row.title || row.name)) || '');
  const batch = (title.match(/\(batch \d+\)\s*$/) || [''])[0];
  const body = batch ? title.slice(0, -batch.length) : title;
  return `t:${body.replace(/(?<![\w])\d+(?:[.,]\d+)*(?![\w])/g, 'N').replace(/\s+/g, ' ').trim().toLowerCase()}${batch ? ` ${batch.trim()}` : ''}`;
}

/**
 * PURE (no mutation). Records today's sightings and picks the 'needs-card'
 * rows whose condition is younger than PERSIST_BEFORE_FILING_HOURS. A row
 * unseen for SEEN_GAP_RESET_HOURS starts over. Returns { seen, hold }: the
 * updated sightings map (old entries pruned) and the rows to hold back.
 * BRO-5168: runAutofix applies `hold` only after `seen` was written, so a
 * failed write files as before instead of holding every row forever.
 * BRO-5430: `openTitles` (exact titles of open Linear issues, or null when
 * Linear was unreadable) exempts a row whose card already exists. The gate
 * only stops NEW cards, and fileCard's exact-title dedup reattaches such a
 * row instead of filing, so holding it just mislabelled it 'watching'.
 * Visitor-facing errors a worker can fix (isVisitorFacingRow) are exempt too.
 */
/**
 * Report-only autofix (BRO-6230, digest built off the Mac with --no-autofix):
 * no cards filed, no sessions dispatched. A 'needs-card' row whose card is
 * already open (same exact or number-free title match as the persistence
 * gate and fileCard's reattach) reads 'tracked'; everything else keeps its
 * plan state, so the email never claims a fix nobody started. Mutates and
 * returns `plan`. Pure apart from that.
 */
function markTrackedReportOnly(plan, openTitles, coveredTitles = null) {
  if (!Array.isArray(plan)) return [];
  const hasOpen = !!(openTitles && openTitles.size);
  const hasCovered = !!(coveredTitles && coveredTitles.size);
  if (!hasOpen && !hasCovered) return plan;
  const free = new Set(hasOpen ? [...openTitles].map((t) => numberFreeTitle(t)) : []);
  for (const row of plan) {
    if (row.state !== 'needs-card') continue;
    if ((hasOpen && (openTitles.has(row.title) || free.has(numberFreeTitle(row.title)))) || rowIsCovered(row, coveredTitles)) row.state = 'tracked';
  }
  return plan;
}

/**
 * BRO-6839: a work card can declare which digest row it covers with a
 * description line `covers-digest-row: <row title>` (linear-brain.js create
 * --covers-row writes it), so a row whose fix lives on a differently titled
 * card still reads 'tracked'. Returns a Set of number-free row titles from
 * open-issue descriptions; several lines per card are allowed. Pure.
 */
const COVERS_ROW_RE = /^[ \t]*covers-digest-row:[ \t]*(.+?)[ \t]*$/gim;
function coveredRowTitles(issues) {
  const out = new Set();
  if (!Array.isArray(issues)) return out;
  for (const i of issues) {
    // Linear stores * _ [ ] escaped; a row title with one of them never matched its own covers line (BRO-10187).
    const d = i && typeof i.description === 'string' ? require('./dead-end-card-handler.js').unescapeMd(i.description) : '';
    if (!d) continue;
    for (const m of d.matchAll(COVERS_ROW_RE)) out.add(numberFreeTitle(m[1]));
  }
  return out;
}

function rowIsCovered(row, coveredTitles) {
  if (!row || !coveredTitles || !coveredTitles.size) return false;
  // The email shows the plain name; plan titles carry the "BSC Daily: " prefix.
  const stripped = typeof row.title === 'string' && row.title.startsWith(BSC_DAILY_TITLE_PREFIX) ? row.title.slice(BSC_DAILY_TITLE_PREFIX.length) : row.title;
  return [row.title, stripped, row.name].some((t) => typeof t === 'string' && coveredTitles.has(numberFreeTitle(t)));
}

function computePersistenceGate(plan, seen, nowMs, { openTitles = null } = {}) {
  const next = {};
  for (const [k, v] of Object.entries(seen || {})) {
    const last = Date.parse(v && v.lastSeen);
    if (Number.isFinite(last) && (nowMs - last) / 86400000 <= SEEN_PRUNE_AFTER_DAYS) next[k] = v;
  }
  const nowIso = new Date(nowMs).toISOString();
  const hold = [];
  const sharedReleased = []; // { row, ageHours }: old by the shared clock only
  for (const row of plan || []) {
    const key = persistenceKey(row);
    const prev = next[key];
    const prevLast = Date.parse(prev && prev.lastSeen);
    const continuing = prev && Number.isFinite(prevLast) && (nowMs - prevLast) / 3600000 <= SEEN_GAP_RESET_HOURS;
    const firstSeen = continuing ? prev.firstSeen : nowIso;
    next[key] = { firstSeen, lastSeen: nowIso };
    const localAge = (nowMs - Date.parse(firstSeen)) / 3600000;
    // BRO-7488: the shared snapshot clock can only make a row older, and is
    // never written into `next`.
    const sharedFirst = validFirstSeen(row.firstSeen, nowMs);
    const sharedAge = sharedFirst ? (nowMs - Date.parse(sharedFirst)) / 3600000 : 0;
    const threshold = PERSIST_BEFORE_FILING_HOURS - GATE_SLACK_HOURS;
    if (row.state !== 'needs-card' || localAge >= threshold) continue;
    // Number-free too (BRO-6081), matching fileCard's reattach: a row whose
    // live count moved still has its open card.
    if (openTitles && (openTitles.has(row.title) || [...openTitles].some((t) => numberFreeTitle(t) === numberFreeTitle(row.title)))) continue;
    // A visitor-facing error a worker can fix files START-NOW on its first
    // sighting: waiting 3 days in case it clears leaves visitors facing it
    // with nothing working on it. Low volume (1-2 a day). A card whose row
    // clears first is closed by its worker's check-health-row-absent check.
    if (row.healthError && isVisitorFacingRow(row)) continue;
    if (sharedAge >= threshold) { sharedReleased.push({ row, ageHours: sharedAge }); continue; }
    hold.push(row);
  }
  // Oldest first; the rest wait for tomorrow's run (their shared clock keeps running).
  sharedReleased.sort((a, b) => b.ageHours - a.ageHours);
  for (const { row } of sharedReleased.slice(SHARED_CLOCK_RELEASE_CAP)) hold.push(row);
  return { seen: next, hold };
}

/**
 * computePersistenceGate + hold in one step (state -> 'watching'). Mutates
 * plan row states; returns the updated sightings map.
 */
function applyPersistenceGate(plan, seen, nowMs, opts = {}) {
  const { seen: next, hold } = computePersistenceGate(plan, seen, nowMs, opts);
  for (const row of hold) row.state = 'watching';
  return next;
}

// Which open task (pending/in_progress) already covers this health issue?
// Family-key compared (BRO-232 S4), not literal substring: a task filed
// under one prefix variant ("BSC Daily: Cron failed: X") now also covers a
// row that arrives under the sibling variant ("Workflow repeat-failure: X")
// once both compute the same canonical title (see planAutofix below) — this
// keeps matchOpenTask consistent with fileCard's own title collapse instead
// of a second row-family-blind copy of the same "already tracked?" check.
function matchOpenTask(tasks, name) {
  const wantFamily = rowFamilyKey(name);
  return (tasks || []).find(t => {
    if (!t || (t.status !== 'pending' && t.status !== 'in_progress')) return false;
    const m = OPEN_TASK_SUBJECT_RE.exec(String(t.subject || ''));
    if (!m) return false;
    return rowFamilyKey(m[1]) === wantFamily;
  }) || null;
}

// Some health rows self-document that they're already tracked, owner-accepted,
// and expected to clear on their own by a known date — the shared suffix shape
// emitted by scripts/lib/scrapingbee-ack.js / scrapingdog-ack.js:
// " — acknowledged: <reason> [expires YYYY-MM-DD]". Those rows stay 'warn'
// (by design — see task #367/#353) until the stamped date, so a P1 "fix this"
// card filed against them can never mechanically resolve before then; it's
// pure noise on top of the acknowledgment that already exists (task #804
// duplicated the already-closed #224 this exact way; #803 is the ScrapingDog
// cousin). Skip card-filing for these while the ack is still live.
const ACKNOWLEDGED_ROW_RE = /acknowledged:.*\[expires\s+(\d{4}-\d{2}-\d{2})\]/i;

function isRowAcknowledged(message, today) {
  const m = ACKNOWLEDGED_ROW_RE.exec(String(message || ''));
  if (!m) return false;
  const todayDate = today || new Date().toISOString().slice(0, 10);
  return m[1] > todayDate;
}

// Normalizes health.errors/warns/extraIssues rows and health.queued (digest-
// queue) rows into ONE shape planAutofix can iterate uniformly. Queued rows
// carry conditionKey/decision/decisionPrompt/model — health rows don't, so
// those come back null/false for them (harmless: nothing reads them there).
function normalizeQueuedRows(queued) {
  return (Array.isArray(queued) ? queued : []).filter(q => q && q.title).map(q => ({
    // A router line for a health-check condition is already titled
    // "BSC Daily: <row>"; keep buildPlanRow from prefixing it twice (BRO-5168).
    name: String(q.title).replace(/^(?:Fix: )?BSC Daily: /, ''),
    message: q.description || q.title,
    decision: !!q.decision,
    info: !!q.info,
    decisionPrompt: q.decisionPrompt || null,
    model: q.model && VALID_MODELS.has(q.model) ? q.model : null,
    conditionKey: q.conditionKey || null,
    tracked: q.tracked || null,
    // BRO-7102 item 4: the failing test's shared identity (router-queued test rows).
    testId: q.testId || null,
  }));
}

// Builds one plan row for a single raw health/queued row `r`. Extracted from
// planAutofix (BRO-3427) so the same row-shaping logic works for an unfolded
// row and for a folded group's ANCHOR row — `titleOverride` lets the caller
// substitute the condition-only title ("BSC Daily: <condition>") and key
// matchOpenTask off the condition text instead of the raw per-show name, so
// one open "BSC Daily: <condition>" task/issue is recognised as already
// covering EVERY show under that condition, the same way a prefix-family
// match already covers every prefix variant (matchOpenTask's own doc comment).
function buildPlanRow(r, { tasks, today, titleOverride = null } = {}) {
  const rawMessage = String(r.message || '');
  const message = rawMessage.slice(0, 400);
  // Family-collapsed (BRO-232 S4): two rows naming the SAME condition two
  // ways ("Cron failed: X" / "Workflow repeat-failure: X") now compute the
  // identical title, so fileCard's exact-title Linear dedup — and, for any
  // residual Notion-mirror task, matchOpenTask below — converge them onto
  // ONE card instead of filing/tracking a duplicate per name variant. The
  // raw r.name (never family-collapsed) still drives buildCardNotes' prose
  // and its check-health-row-absent.js verify command, which must keep
  // checking the SPECIFIC health-check row that was actually seen.
  // Built from the shared constant (code-review finding, BRO-2499) so this
  // producer and autofix-filed-marker.js's title matcher cannot drift.
  const title = titleOverride || `${BSC_DAILY_TITLE_PREFIX}${familyDisplayName(r.name)}`;
  const conditionKey = r.conditionKey || null;

  // Decision items (owner-alert-router callers that opted in via
  // `decision: true`) are a genuine judgment call, not a fix — they never
  // get a card filed or a session dispatched by this module. The digest
  // renders these with a button instead (send-morning-digest.js keeps
  // them in sections.health.queued by matching on conditionKey).
  if (r.decision) {
    return { name: r.name, message, title, state: 'decision', taskId: null, conditionKey, model: null, decisionPrompt: r.decisionPrompt || null };
  }
  // BRO-5481: a receipt (`info: true`) is told to the owner as one FYI line;
  // like a decision it never gets a card or a dispatch, and unlike one it is
  // never counted as something the owner must act on.
  if (r.info) {
    return { name: r.name, message, title, state: 'info', taskId: null, conditionKey, model: null };
  }
  // BRO-5099: owner-alert-router's notice about a condition that already has a
  // Linear tracker (escalated / still open). Nothing to file or dispatch.
  if (r.tracked) {
    const taskId = String(r.tracked).startsWith('linear:') ? String(r.tracked) : `linear:${r.tracked}`;
    return { name: r.name, message, title, state: 'tracked', taskId, conditionKey, model: null, wasNew: false };
  }

  const existing = matchOpenTask(tasks, titleOverride ? titleOverride.slice(BSC_DAILY_TITLE_PREFIX.length) : r.name);
  // Check the ack marker against the FULL text first — 400-char truncation
  // could otherwise sever a long reason's trailing "[expires ...]" token
  // and silently revert an acknowledged row to needs-card (ship-check P2).
  const acknowledged = !existing && isRowAcknowledged(rawMessage, today);
  if (acknowledged) {
    return { name: r.name, message, title, state: 'acknowledged', taskId: null, conditionKey, model: null, wasNew: false };
  }
  const state = existing ? (existing.status === 'in_progress' ? 'in-progress' : 'queued') : 'needs-card';
  return {
    name: r.name,
    message,
    title,
    state,
    taskId: existing ? existing.id : null,
    conditionKey,
    ...(r.testId ? { testId: r.testId } : {}),
    model: r.model || null,
    // Plan-time guess (BRO-232 S4 digest-subject split, send-morning-
    // digest.js's buildSubject): true only when NOTHING already tracked
    // this row's family. runAutofix overrides this for 'needs-card' rows
    // once it knows the REAL answer from fileCard's live Linear lookup —
    // matchOpenTask only sees the Notion-mirror task list, which
    // digest-autofix's own Linear-filed cards never populate post-BRO-286
    // (no mirror-sync path exists for them), so this default is a fallback
    // for dry-run/degraded runs where fileCard never executes, not the
    // final answer for a real send.
    wasNew: state === 'needs-card',
  };
}

/**
 * Pure planner (CLAUDE.md §15): health rows + extra issues + queued
 * "Needs your attention" rows + current tasks → per-issue action plan. No
 * I/O so the digest tests can exercise the real decision table.
 *
 * BRO-3427: every "<condition> on <show>" row folds onto ONE plan row per
 * condition (capped at MAX_FOLD_PER_CONDITION, overflow spills to "(batch
 * N)") instead of emitting one row per show — measured at 35 of 88 daily
 * health rows, 40% of the digest queue, each independently minting its own
 * card AND dispatch for a fix that one remediation run typically clears for
 * every affected show at once.
 *
 * UNCONDITIONAL, not "fold only when 2+ rows share a condition today" (the
 * first version of this fix, reverted in review): a condition's occurrence
 * count varies day to day as shows open/close/get fixed, so gating folding
 * on TODAY's count made the card TITLE itself flip between "BSC Daily:
 * <condition>" and "BSC Daily: <condition> on <show>" depending on how many
 * shows happened to have the issue that morning. matchOpenTask/fileCard's
 * dedup is an EXACT title match — a flipping title breaks it across the
 * exact day boundary that matters (a condition shrinking from 2 shows to 1,
 * or growing from 1 to 2), silently filing a genuine duplicate card instead
 * of reattaching to the one already open (ship-check finding, 2026-09-15).
 * Folding unconditionally — mirroring familyDisplayName's prefix rule above,
 * which ALWAYS strips a matching prefix regardless of whether a sibling
 * variant exists today — keeps the title, and therefore the card identity,
 * stable across every day regardless of how many shows currently share it.
 * A single-show occurrence still gets an `affected` array of length 1; that
 * degenerates to buildCardNotes' single-row rendering (row.affected.length
 * <= 1), so nothing downstream needs to special-case "was this ever folded".
 *
 * A row that never matches the "<condition> on <show>" shape is completely
 * unaffected — same title, same rendering as before this change. Every
 * folded row carries `affected`: the raw {name, message} of every show it
 * stands in for, so buildCardNotes can list (and emit a verify check for)
 * each one — see that function's own comment for why only folding, never
 * the verify semantics, can be solved generically here (SAFE_CHECK_FORMS'
 * check-health-row-absent.js form takes exactly one row).
 * @returns {Array<{name, message, title, state, taskId, conditionKey, model, affected}>}
 *   state: 'in-progress' | 'queued' | 'needs-card' | 'acknowledged' | 'decision' | 'info' | 'tracked' | 'parked'
 *   | 'launch-refused'
 *   ('parked' is only ever set by runAutofix, never by planAutofix.)
 *   ('launch-refused' likewise, BRO-6632.)
 */
function planAutofix({ health, extraIssues = [], tasks = [], today, queued } = {}) {
  // BRO-5669: expired owner logins (lib/login-sources.js) can only be renewed
  // by the owner; an agent dispatched on one has nothing to fix.
  const notOwnerLogin = (r) => !(r && (r.loginSource === true || /^Login expired:/.test(String(r.name))));
  const healthRows = [
    ...(Array.isArray(health?.errors) ? health.errors : []),
    ...(Array.isArray(health?.warns) ? health.warns : []),
  ].filter(notOwnerLogin);
  // BRO-5168: only daily-health-check rows can be visitor-facing START-NOW
  // cards (isVisitorFacingRow). extraIssues and queued router lines don't go
  // through digest-audience.js, whose default for an unknown name is 'visitors'.
  const fromHealth = new Set(healthRows);
  // BRO-5430: visitor-facing ERRORS skip the persistence gate (computePersistenceGate).
  const healthErrors = new Set((Array.isArray(health?.errors) ? health.errors : []).filter(notOwnerLogin));
  // health-check.js also routes unrouted health rows through the router,
  // whose queued "BSC Daily: <row>" line would repeat the row (ship-check).
  const healthNames = new Set(healthRows.map((r) => r && r.name));
  const rows = [
    ...healthRows,
    ...extraIssues,
    ...normalizeQueuedRows(queued).filter((q) => !healthNames.has(q.name)),
  ].filter(r => r && r.name && !isWatchdogParkedMirrorTracker(r.name, r.conditionKey));

  // Every "<condition> on <show>" row's ANCHOR is the plan row at the
  // position of its first occurrence in this batch — a later same-condition
  // row appends to the anchor's `affected` list instead of pushing a new
  // plan entry, which is the actual mechanism that turns 35 rows into 7
  // (runAutofix iterates `plan`, so fewer plan rows is fewer cards filed AND
  // fewer dispatches spent, with no changes needed there). Once an anchor's
  // `affected` hits MAX_FOLD_PER_CONDITION, the next row for that condition
  // starts a NEW anchor ("... (batch 2)") instead of growing the first past
  // the cap. Decision rows are never candidates — they're a judgment call,
  // not a fix — and never match the suffix pattern's fold path.
  const openAnchor = new Map(); // condition key -> {row, batch}
  const planRows = [];
  for (const r of rows) {
    const split = (r.decision || r.tracked || r.info) ? null : splitOnShowSuffix(r.name);
    if (!split) {
      const row = buildPlanRow(r, { tasks, today });
      row.firstSeen = validFirstSeen(r.firstSeen);
      if (fromHealth.has(r)) row.fromHealth = true;
      if (healthErrors.has(r)) row.healthError = true;
      row.record = rowRecord(health && health.rowHistory, r.name); // BRO-9840
      planRows.push(row);
      continue;
    }
    const key = split.condition.toLowerCase();

    const open = openAnchor.get(key);
    if (open && open.row.affected.length < MAX_FOLD_PER_CONDITION) {
      open.row.firstSeen = earlierFirstSeen(open.row.firstSeen, r.firstSeen);
      // ship-check: an untrusted member date (1970 seed, missing) means "shown now" in the email,
      // so the folded row must not read as young just because another member is.
      if (!validFirstSeen(r.firstSeen)) open.row.ageUnknown = true;
      open.row.affected.push({ name: r.name, message: String(r.message || '').slice(0, 400), ...(r.conditionKey ? { conditionKey: r.conditionKey } : {}) });
      // BRO-3427 ship-check finding: isRowAcknowledged only ever runs on the
      // ANCHOR (inside buildPlanRow) — a later-joining member here never
      // goes through that check at all. If the anchor happened to be
      // acknowledged (its own message carried a live "acknowledged: ...
      // [expires ...]" marker) but THIS member is not, silently leaving the
      // group 'acknowledged' would suppress real, actionable work for this
      // show. Flip back to active whenever a non-acknowledged member joins
      // an acknowledged group — biased toward filing the card, the same
      // fail-safe direction isRowAcknowledged's own header comment argues
      // for (skip-filing is the exception, not the default). The reverse
      // (an acknowledged member joining an active group) needs no special
      // handling: the group is already active and correctly stays that way.
      if (open.row.state === 'acknowledged' && !isRowAcknowledged(String(r.message || ''), today)) {
        const existing = matchOpenTask(tasks, open.row.title.slice(BSC_DAILY_TITLE_PREFIX.length));
        open.row.state = existing ? (existing.status === 'in_progress' ? 'in-progress' : 'queued') : 'needs-card';
        open.row.taskId = existing ? existing.id : null;
        open.row.wasNew = open.row.state === 'needs-card';
        // Codex finding: buildPlanRow's 'acknowledged' branch always returns
        // model:null (acknowledged rows never dispatch, so there was never a
        // reason to carry one) — by the time we're here, open.row.model is
        // already that discarded null, not the anchor's real hint. Recover
        // it from openAnchor's own anchorModel (captured at anchor-creation
        // time below, before buildPlanRow could drop it), falling back to
        // this newly-active member's own hint.
        open.row.model = open.anchorModel || r.model || null;
      }
      continue;
    }
    const batch = open ? open.batch + 1 : 1;
    const titleOverride = `${BSC_DAILY_TITLE_PREFIX}${split.condition}${batch > 1 ? ` (batch ${batch})` : ''}`;
    const row = buildPlanRow(r, { tasks, today, titleOverride });
    row.firstSeen = validFirstSeen(r.firstSeen);
    if (!row.firstSeen) row.ageUnknown = true;
    if (fromHealth.has(r)) row.fromHealth = true;
    if (healthErrors.has(r)) row.healthError = true;
    row.affected = [{ name: r.name, message: String(r.message || '').slice(0, 400), ...(r.conditionKey ? { conditionKey: r.conditionKey } : {}) }];
    // anchorModel: the anchor's raw model hint, captured HERE (not read back
    // off `row` later) because buildPlanRow's 'acknowledged' branch discards
    // it to null — see the reactivation branch above for why this matters.
    openAnchor.set(key, { row, batch, anchorModel: r.model || null });
    planRows.push(row);
  }
  for (const row of planRows) if (Array.isArray(row.affected)) row.affectedNoun = affectedNoun(row.affected);
  return planRows;
}

// Row text comes from health-check output (semi-trusted: workflow names and
// scraped strings can leak in). extractVerifyCmd treats the FIRST
// "## Acceptance criteria" section / any "VERIFY:" line / backticked span in
// the notes as the card's executable proof, so hostile row text could inject
// its own safe-but-unrelated command (Codex finding, 2026-08-02). Neutralize
// the three carriers before interpolating.
// sanitizeRowText now lives in ./health-row-check-cmd.js — owner-alert-router.js
// needs the identical treatment for the identical reason (BRO-3881).

// Encodes one row's raw name into the check-health-row-absent.js safe-form
// token — shared by the single-row and folded-row buildCardNotes branches so
// they can never diverge on the encoding (round-tripped by the existing
// "acceptance command passes the REAL safe-form gate" test).
//
// BRO-3881 moved it to its own leaf so scripts/lib/owner-alert-router.js — the
// OTHER auto-filer, whose cards the digest also dispatches — can emit the same
// command instead of the prose that got every one of its cards refused at
// dispatch. See that module's header for the incident.
const { rowAbsentCheckCmd, alertAbsentCheckCmd, sanitizeRowText } = require('./health-row-check-cmd.js');
const { CONDITION_PREFIX: LAND_CONDITION_PREFIX } = require('./land-alert.js');
const { testIdMarker } = require('./test-identity.js');
const { rowRecord, QUIET_DAYS } = require('./health-row-history.js');
const { CLOSE_TODAY } = require('./quiet-wait.js');
const { COMES_BACK_HEADING, CASES_COVERED_BRIEF } = require('./root-cause-cases-covered.js');

// BRO-6475: what a folded row's affected items are. The "<condition> on <X>"
// fold is shape-based, so land.yml's "Landing blocked: <gate> red on <land ref>"
// rows fold too, and the digest called the refs "shows". Decided from the
// producer's own conditionKey prefix, not from how the names look (show titles
// such as "Frost/Nixon" contain a slash).
function affectedNoun(affected) {
  const list = Array.isArray(affected) ? affected : [];
  return list.length && list.every((a) => String((a && a.conditionKey) || '').startsWith(LAND_CONDITION_PREFIX))
    ? 'branches' : 'shows';
}

// Card notes must pass notion-brain's card-quality gate for "Not started"
// cards: ## Problem + ## Suggested approach + ## Acceptance criteria sections
// and >=300 chars (the gate rejected the first live send's shorter format).
//
// BRO-3427: a FOLDED row (row.affected.length > 1, set by planAutofix) gets a
// different body — one Problem/Evidence/Acceptance entry per affected show
// instead of one row's worth. The raw per-show name/message for every folded
// show flows in via `row.affected`, unchanged from planAutofix, so nothing
// here re-derives or truncates the show list. Acceptance criteria lists a
// `check-health-row-absent.js --row-b64` line PER affected show — every line
// is a real backticked safe-form command, so ALL of them arm as candidates
// (autonomous-verify-cmd.js's candidatesFrom is a `matchAll` over every
// backticked span in the section), but extractVerifyCmd's rank-then-first
// selection only ever RUNS the first one automatically — SAFE_CHECK_FORMS'
// check-health-row-absent.js form takes exactly one row, and widening it to
// take N rows is a `scripts/lib/` review-gate change (CLAUDE.md §18), out of
// scope here. The prose says so explicitly, so a card is never read as
// "Done" once the first show clears while the rest are still flagged — the
// single-row branch below (row.affected absent/length<=1) is BYTE-IDENTICAL
// to before this change.
/** BRO-9840: what a worker must know about a problem earlier fixes did not stop. [] for a first appearance. */
function returnHistoryLines(row) {
  const rec = row.record;
  if (!rec || rec.times < 2) return [];
  const spans = rec.episodes.slice(-8).map(([a, b]) => (a.slice(0, 10) === b.slice(0, 10) ? a.slice(0, 10) : `${a.slice(0, 10)} to ${b.slice(0, 10)}`));
  return [
    COMES_BACK_HEADING,
    `It has appeared ${rec.times} separate times since ${rec.firstEver.slice(0, 10)}: ${spans.join('; ')}. Earlier cards closed when it went quiet for a day.`,
    `Clearing today's rows by hand is not a fix. Find the earlier cards (\`node scripts/linear-brain.js find "${row.title.replace(/["`$\\]/g, '')}"\`), say why their fix missed this return, and fix what lets new cases appear.`,
    CASES_COVERED_BRIEF,
    '',
  ];
}

function buildCardNotes(row) {
  const affected = Array.isArray(row.affected) && row.affected.length > 1 ? row.affected : null;
  const name = sanitizeRowText(row.name);
  const message = sanitizeRowText(row.message);

  if (!affected) {
    // BRO-6475: a single red land branch folds to a one-item row too.
    const landing = Array.isArray(row.affected) && affectedNoun(row.affected) === 'branches';
    return [
      // BRO-8840: rows whose files live only on the owner's Mac carry the
      // mac-only-marker.js line first, so no cloud worker picks the card.
      ...(row.macOnly ? [`MAC-ONLY: ${sanitizeRowText(row.macOnly)}`, ''] : []),
      '## Problem',
      landing
        ? `land.yml's landing alert (\`scripts/lib/land-alert.js\`) reports "${name}": ${message || '(no detail message)'}`
        : `The daily health check (\`node scripts/health-check.js\`) reports an issue named "${name}": ${message || '(no detail message — reproduce locally for specifics)'}`,
      '',
      ...returnHistoryLines(row),
      '## Evidence',
      landing
        ? `Auto-filed by the morning digest (Digest v3, owner mandate 2026-08-02: fix automatically, never ask) from land.yml's alert; the message above is the alert's own text.`
        : `Auto-filed by the morning digest (Digest v3, owner mandate 2026-08-02: fix automatically, never ask). The row appeared in today's health-check errors/warnings; the message above is the check's own output.`,
      '',
      '## Suggested approach',
      landing
        ? `Read the branch's latest land.yml run for the failing gate, fix the cause on the branch (or on main if main itself is red), and push the same ref so land.yml retries (a "does not rebase cleanly" refusal is the exception: squash onto fresh origin/main and push a NEW -v2 ref). Fix the root cause (not the gate), and include prevention per CLAUDE.md.`
        : `Run \`node scripts/health-check.js\` to reproduce, then grep scripts/health-check.js for the check that emits "${row.name}" to find the underlying data source or workflow. Fix the root cause (not the check), and include prevention per CLAUDE.md.`,
      '',
      '## Acceptance criteria',
      // The backticked command is the machine-checkable proof bsc-next's verify
      // gate arms and the nightly acceptance recheck re-runs. base64url keeps
      // the row name a single token (SAFE_CHECK_FORMS + quote-free argv split).
      // Encode the RAW name (the checker compares against raw snapshot names);
      // only prose gets sanitized. Slice matches the checker's own bound.
      // BRO-5486: a one-show fold of a queued row still verifies by conditionKey.
      row.verifyCmd
        ? `\`${row.verifyCmd}\` passes.`
        : row.affected && row.affected[0] && row.affected[0].conditionKey
        ? `\`${alertAbsentCheckCmd(row.affected[0].conditionKey)}\` passes — i.e. the alert condition for "${name}" is no longer open.`
        : `\`${rowAbsentCheckCmd(row.name)}\` passes — i.e. the daily health check no longer lists "${name}" among errors or warnings${isVisitorFacingRow(row) ? `. It exits 3 ("TOO EARLY") while the row is gone but younger than ${QUIET_DAYS} quiet days: that is not a failure. ${CLOSE_TODAY}` : '.'}`,
      // BRO-7102 item 4: lets the alert router's test filers find this card.
      // Never on a fold (affected[], even a one-item fold): a fold card can grow to
      // many tests, and runAutofix never searches the marker for one.
      ...(row.testId && !Array.isArray(row.affected) ? ['', testIdMarker(row.testId)] : []),
    ].join('\n');
  }

  const condition = sanitizeRowText(row.title.startsWith(BSC_DAILY_TITLE_PREFIX) ? row.title.slice(BSC_DAILY_TITLE_PREFIX.length) : row.title);
  const noun = affectedNoun(affected);
  const landing = noun === 'branches';
  return [
    '## Problem',
    landing
      ? `land.yml's landing alert (\`scripts/lib/land-alert.js\`) reports "${condition}" on ${affected.length} land branches:`
      : `The daily health check (\`node scripts/health-check.js\`) reports "${condition}" on ${affected.length} shows:`,
    ...affected.map(a => `- ${sanitizeRowText(a.name)}: ${sanitizeRowText(a.message) || '(no detail message)'}`),
    '',
    '## Evidence',
    `Auto-filed by the morning digest (Digest v3, owner mandate 2026-08-02: fix automatically, never ask; BRO-3427 row-family fold). These ${affected.length} rows shared one condition and were folded onto this ONE card instead of ${affected.length} near-duplicate cards.`,
    '',
    '## Suggested approach',
    landing
      ? `Each branch above is a land/ ref whose land.yml gate is red. Read that ref's latest land.yml run for the failing gate, fix the cause on the branch (or on main if main itself is red), and push the same ref so land.yml retries (a "does not rebase cleanly" refusal is the exception: squash onto fresh origin/main and push a NEW -v2 ref). Fix the root cause (not the gate), and include prevention per CLAUDE.md.`
      : `Run \`node scripts/health-check.js\` to reproduce, then grep scripts/health-check.js (or scripts/lib/opening-night-checks/) for the check that emits "${condition}" to find the underlying data source or workflow. Several of these checks self-document a BULK remediation command (one run, no --show=, fixes every affected show) in their message above — prefer that over fixing one show at a time. Fix the root cause (not the check), and include prevention per CLAUDE.md.`,
    '',
    '## Acceptance criteria',
    `ALL of the following must pass — this card is NOT done while any ${landing ? 'branch' : 'show'} below is still flagged (only the first line is auto-verified by the dispatch gate; confirm the rest by hand or via --live before closing):`,
    // BRO-5486: a queued per-show row's name carries a count ("missing 3"), so a
    // drop to 2 would make a name-based check pass falsely; its conditionKey is
    // the stable identity (check-alert-condition-absent.js reads the ledger).
    ...affected.map(a => a.conditionKey
      ? `\`${alertAbsentCheckCmd(a.conditionKey)}\` passes — i.e. the alert condition for "${sanitizeRowText(a.name)}" is no longer open.`
      : `\`${rowAbsentCheckCmd(a.name)}\` passes — i.e. the daily health check no longer lists "${sanitizeRowText(a.name)}" among errors or warnings.`),
  ].join('\n');
}

// File one Notion card. Extracted (task #1225) so the digest-autofix canary
// (scripts/lib/autofix-canary.js) reuses the EXACT same create call instead
// of a second copy that would drift the next time this one is fixed
// (CLAUDE.md §15). Callers that file several cards in one pass (runAutofix
// below) call this per-row, then ONE syncTasks() at the end — deliberately
// NOT folded into a single fileCardAndSync helper, since batching the sync
// after N creates (not N syncs) is the whole point of that shape.
//
// Phase 0 rail 2 (plan 2026-08-12, task #1341) deliberately does NOT wire the
// owner-alert-router.js Linear dedupe (findLinearDuplicate) in here. It would
// need to `await` before this call, and runAutofix()/fileCard() are
// synchronous top to bottom — 1 production call site (send-morning-digest.js)
// but 9 synchronous call sites in this file's own test suite
// (digest-autofix.test.mjs) would all need converting to async alongside it.
// That's a real refactor of a critical-tier dispatch file, not the "cheap to
// reach" case the rail's plan explicitly carved out — left for a follow-up
// rather than rushed in here. Health-check-sourced rows rarely share a
// conditionKey with a hand-filed Linear issue in practice (they're filed by
// name, not conditionKey, prior to this rail), so the exposure this leaves
// open is narrow.
// BRO-286 Phase 2 intake repoint (2026-08-12): files a LINEAR issue via the
// linear-brain.js CLI (single createLinearIssue() chokepoint underneath,
// CI-gated) instead of a Notion card. Returns { ok, identifier } — identifier
// is the human id ("BRO-287") the caller threads straight onto its row as
// `linear:BRO-287`, REPLACING the old file→syncTasks→matchOpenTask numeric-
// task resolution dance (there is no Notion mirror card to resolve anymore).
// BRO-5168: a parked card was clamped to Medium (linear-issue-create's
// effectiveCreatePriority) and only the Mac's same-pass dispatch ever ran it,
// so when the Mac dispatcher was down nothing did. `startNow` (visitor-facing
// health rows, isVisitorFacingRow) files with --dispatch instead: Todo at
// High, a START-NOW line so the cloud worker takes it after its 10-minute
// grace if no Mac dispatch has claimed it, and a non-PARKED provenance line so
// autofix-filed-marker.js still knows who filed it. A row the cloud worker
// could not run (linear-issue-create refuses the START-NOW) files parked.
function startNowNotes(notes, { cloudFiled = false } = {}) {
  return [
    startNowLine(cloudFiled ? 'an earlier worker' : 'a Mac dispatch'),
    cloudFiled
      ? `${AUTOFIX_FILED_MARKER} (START-NOW): filed by the morning digest Action (BRO-7520); the cloud worker takes it, no Mac dispatch is involved.`
      : `${AUTOFIX_FILED_MARKER} (START-NOW): runAutofix also dispatches it via linear-next in the same pass.`,
    '',
    notes,
  ].join('\n');
}

// BRO-6081: 'tracked' (owner-handled, not dispatched) for a reattached card
// already being worked (started: In Progress / In Review), which
// linear-dispatch.js startedStateGuard would refuse after the spawn; null
// keeps the row dispatchable. Paused stays dispatchable on purpose
// (dispatch-guards.js "previously litigated"). Not 'in-progress': the
// liveness gate only sees local cmux/headless jobs, so an In Review or
// cloud-worked card would surface to the owner as "no live session".
function reattachedLiveState(filed) {
  if (!filed || !filed.existing) return null;
  // BRO-8158: a Paused card waiting on an owner decision absorbed this filing; nothing to dispatch.
  if (filed.decisionHeld) return 'tracked';
  return filed.stateType === 'started' ? 'tracked' : null;
}

// BRO-8158: linear-client backs off 60s per 429 (5 attempts); a 30s kill made the
// dedup lookup fail open and file a duplicate. Must outlast one backoff.
const FIND_TIMEOUT_MS = Number(process.env.DIGEST_AUTOFIX_FIND_TIMEOUT_MS) || 100000;

// BRO-8794: the condition key a digest row files under, so a row seen again
// (any day, any count, Paused or Todo twin) reaches the same card instead of a
// copy. titleCore drops the "BSC Daily:" prefix the alert router does not use;
// numberFreeTitle drops live counts.
function digestRowConditionKey(title) {
  return `digest-row:${numberFreeTitle(titleCore(title))}`;
}

function fileCard(title, notes, { log = () => {}, refreshNotesOnReattach = false, startNow = false, parkOnly = false, cloudFiled = false, ignoreNumbers = false, testId = null, execFn = execFileSync } = {}) {
  // Dedup BEFORE filing (BRO-286 merge-review P0): a persistent health row
  // hits this every morning, and the Notion-mirror dedup (matchOpenTask in
  // planAutofix) can't see Linear issues — without this check the same row
  // mints one duplicate issue per day, each fresh identifier resetting
  // attempt-memory (park/opus-escalation never trigger) and pressuring the
  // 250-issue cap. Matching the existing OPEN issue by exact title keeps the
  // row's taskId stable across days, so checkPark/priorAttempts keep
  // working. Fail-open: a find error just means we file (worst case one
  // duplicate, same as a transient Linear outage).
  try {
    const findBy = (term, extra) => execFn('node', [path.join(REPO, 'scripts', 'linear-brain.js'), 'find', term, ...extra],
      { cwd: REPO, encoding: 'utf8', timeout: FIND_TIMEOUT_MS });
    // BRO-7102 item 4: an open card for the SAME failing test, filed by the alert
    // router's live-data or main test.yml filer under another title, is this row's card.
    // A failed marker lookup falls through to the title lookup (one Linear blip
    // must not skip the exact-title dedupe and file a duplicate).
    let found = '';
    if (testId) { try { found = findBy(testIdMarker(testId), []); } catch { found = ''; } }
    if (!LINEAR_IDENTIFIER_IN_JSON_RE.test(found || '')) found = findBy(title, ['--exact-title', ...(ignoreNumbers ? ['--ignore-numbers'] : [])]);
    const fm = found.match(LINEAR_IDENTIFIER_IN_JSON_RE);
    if (fm) {
      log(`[digest-autofix] row already tracked as ${fm[1]} — reattaching instead of filing a duplicate`);
      // BRO-3427 ship-check finding: a folded row's affected-show SET can
      // change day to day (one show fixed, a new one joins) while the title
      // (and therefore this dedup match) stays the same — the issue's
      // DESCRIPTION is fixed at creation and never rewritten by a plain
      // reattach, so a stale card would keep listing yesterday's shows and
      // never mention today's. Posting the freshly-built notes as a COMMENT
      // fixes this without touching the description: verify-gate.js's
      // evaluateVerifiability already reads comments newest-first and lets
      // the latest one supersede the original acceptance criteria (built for
      // exactly this "correct a stale VERIFY command after dispatch"
      // problem, BRO-2796) — so the auto-armed check always tracks the
      // CURRENT membership, not day-1's. Only opted into by folded-row
      // callers (runAutofix below); a plain single-issue row's notes never
      // change day to day, so refreshing here would just be daily spam.
      if (refreshNotesOnReattach) {
        try {
          execFileSync('node', [path.join(REPO, 'scripts', 'linear-brain.js'), 'update', fm[1], '--comment', `${FILER_REFRESH_MARKER}\n${notes}`],
            { cwd: REPO, encoding: 'utf8', timeout: 30000 });
          log(`[digest-autofix] refreshed ${fm[1]}'s acceptance criteria via comment (fold membership may have changed)`);
        } catch (err) {
          log(`[digest-autofix] WARN could not refresh ${fm[1]}'s notes comment (fold membership may be stale): ${String(err.message).slice(0, 120)}`);
        }
      }
      let state = {};
      try {
        const j = JSON.parse(found);
        if (j && j.stateType) state = { stateType: j.stateType, stateName: j.stateName };
      } catch { /* older find output without state: dispatch as before */ }
      return { ok: true, identifier: fm[1], existing: true, ...state };
    }
  } catch (err) {
    log(`[digest-autofix] WARN Linear dedup lookup failed (filing anyway): ${String(err.message).slice(0, 120)}`);
  }
  const createArgs = (body, disposition) => [path.join(REPO, 'scripts', 'linear-brain.js'), 'create', title,
    // Linear priority 2 = High (scale: 1 Urgent / 2 High / 3 Medium / 4
    // Low) — same intent as the old 'P1' Notion priority: auto-fix rows
    // are dispatch-eligible immediately. A --park create is clamped to
    // Medium by linear-issue-create; a --dispatch one keeps High.
    '--priority', '2',
    '--notes', body,
    '--dedupe-opt-out', 'digest-autofix', // see card-dedupe.js DEDUPE_OPT_OUTS
    '--condition-key', digestRowConditionKey(title),
    ...disposition,
  ];
  // task #1310: filing and dispatching are deliberately separate steps
  // here (see header comment above) — this call only ever files; the
  // caller's own dispatchDetached() (below) is the real dispatch.
  // BRO-8794: a worker-fixable row files in Todo at High; only an owner/Mac or
  // acknowledged row (parkOnly) still files parked. Parked "dispatches
  // separately" cards sat at Medium where no board worker took them.
  const parkArgs = ['--park', `${AUTOFIX_FILED_MARKER}; an owner or Mac row, so it waits for that; runAutofix dispatches it via linear-next in the same pass.`];
  const todoNotes = (body) => `${AUTOFIX_FILED_MARKER}: runAutofix also dispatches it via linear-next in the same pass.\n\n${body}`;
  const run = (args) => execFn('node', args, { cwd: REPO, encoding: 'utf8', timeout: 120000 });
  try {
    let out;
    if (startNow) {
      const body = startNowNotes(notes, { cloudFiled });
      try {
        out = run(createArgs(body, ['--dispatch']));
      } catch (err) {
        // Retry only on the pickability refusal, which files nothing. Any
        // other failure (a timeout above all) may have filed the issue, and a
        // retry would mint a duplicate.
        if (!START_NOW_REFUSED_RE.test(`${err.message}\n${err.stderr || ''}`)) throw err;
        // Refused means the cloud worker could not run it headless either, so
        // file it the old way: parked, owned by runAutofix's own dispatch and
        // the stale-automation drain. A Todo card nobody owns would be worse.
        log(`[digest-autofix] WARN START-NOW refused for "${title}"; filing parked as before`);
        out = run(createArgs(notes, parkArgs));
      }
    } else if (parkOnly) {
      out = run(createArgs(notes, parkArgs));
    } else {
      out = run(createArgs(todoNotes(notes), ['--dispatch']));
    }
    // linear-brain prints the issue JSON (then a PARKED: line when parked) —
    // the field is `.identifier` (NOT `.id`, which is the opaque UUID).
    const m = out.match(LINEAR_IDENTIFIER_IN_JSON_RE);
    if (!m) {
      log(`[digest-autofix] WARN issue created but identifier not found in output for "${title}"`);
      return { ok: false, identifier: null };
    }
    // BRO-8158: linear-issue-create noted this filing on an open twin instead of
    // opening a card (linear-brain prints REUSED:). It is an existing card, so
    // it must read as tracked/Paused, never as new work to dispatch.
    const reused = out.match(/^REUSED: (BRO-\d+) state=(\w*)/m);
    if (reused) {
      log(`[digest-autofix] "${title}" was noted on open ${reused[1]} instead of a new card`);
      return { ok: true, identifier: reused[1], existing: true, ...(reused[2] ? { stateType: reused[2] } : {}), ...(reused[2] === 'backlog' ? { decisionHeld: true } : {}) };
    }
    log(`[digest-autofix] filed issue ${m[1]}${startNow ? ' (START-NOW)' : ''}: ${title}`);
    return { ok: true, identifier: m[1] };
  } catch (err) {
    log(`[digest-autofix] WARN issue create failed for "${title}": ${String(err.message).slice(0, 120)}`);
    return { ok: false, identifier: null };
  }
}

/**
 * BRO-5168: a daily-health row a worker can fix on its own (visitor-facing,
 * not an owner-money/Mac row, not acknowledged) — start-now-filing.js.
 */
function isVisitorFacingRow(row) {
  return !!(row && row.fromHealth) && startNowHealthRowReason(row) === null;
}

/** BRO-8794: a health row only the owner or the Mac can act on, or one acknowledged until a later date. */
function isOwnerHeldRow(row) {
  return !!(row && row.fromHealth) && ['owner-or-mac', 'acknowledged'].includes(startNowHealthRowReason(row));
}

// Detached headless dispatch — byte-for-byte the backlog drain's pattern
// (stdio to a log file so a refusal is debuggable, unref so the digest exits).
// `model`, when set, escalates the dispatch past bsc-next's own resolution
// (these headless dispatches carry no triage-queue entry to key off) — used
// for a row's 2nd+ attempt on unchanged content, or a caller-supplied hint
// (e.g. test.yml's streak escalation, which wants opus on its first try here
// since it's already the SECOND machine attempt at the underlying failure).
// `opts.allowAutofixFiled` (BRO-2499) appends --allow-autofix-filed on the
// linear-next path, waiving linear-dispatch.js's autofixFiledIssueGuard for
// THIS dispatch. Opt-in per call site, not defaulted on, so a future caller
// never inherits a bypass it never asked for (second-opinion review,
// BRO-2499). All three of today's callers legitimately own their population
// and pass it: runAutofix below, autofix-canary.js's two sites, and
// scripts/linear-drain-parked.js — that last one is NOT redundant, see its
// call site: health-check.js routes alert-router trackers under the same
// "BSC Daily:" title, so the guard refuses them too. Never appended on the
// bsc-next.js branch: that CLI has no such flag and no such guard.
/** PURE. True when `spawnFn` is node's own spawn and this is a test run. */
function isRealSpawnUnderTest(spawnFn, testRun = isTestRun()) {
  return Boolean(testRun) && typeof spawnFn === 'function' && spawnFn.name === 'spawn';
}

function dispatchDetached(taskId, log, delaySec = 0, model = null, opts = {}) {
  // Validate BEFORE opening the log fd — throwing after openSync leaked a
  // file descriptor per rejected dispatch (Codex review, 2026-08-02).
  //
  // Two id shapes (BRO-286): 'linear:BRO-287' rows (the repointed fileCard
  // path) spawn linear-next.js with the bare Linear identifier; legacy
  // numeric ids keep the bsc-next.js path (rows resolved against the old
  // Notion mirror during the parallel run). Both regexes make the sh -c
  // interpolation injection-safe — anything else throws.
  // BRO-3423: was a private /^linear:([A-Z]+-\d+)$/ here, which rejected any
  // Linear team key containing a digit while linear-watchdog-source.js's copy
  // accepted it — two divergent answers to "is this a live-board id?", one of
  // them guarding this sh -c interpolation. Both now come from the shared
  // declaration. LINEAR_TASK_ID_RE is anchored and alphanumeric-plus-hyphen
  // only, so the injection-safety property this line depends on is preserved.
  const linearMatch = LINEAR_TASK_ID_RE.exec(String(taskId));
  const idNumEarly = Number(taskId);
  if (!linearMatch && (!Number.isSafeInteger(idNumEarly) || idNumEarly <= 0)) {
    throw new Error(`invalid taskId for dispatch: ${String(taskId).slice(0, 40)}`);
  }
  // BRO-9725: a test process must never launch a real headless job. Tests
  // stub child_process.spawn with an anonymous function; node's real one is
  // named "spawn". Reverting a module under test to pre-seam code once let a
  // node --test run dispatch the real BRO-9719 canary from a worktree.
  if (isRealSpawnUnderTest(spawn)) {
    throw new Error(`refusing real dispatch of ${String(taskId).slice(0, 40)} from a test process (stub child_process.spawn or inject a dispatch fn)`);
  }
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const logPath = path.join(LOG_DIR, `${String(taskId).replace(/[^A-Za-z0-9_-]/g, '_')}-${Date.now()}.log`);
  const logFd = fs.openSync(logPath, 'a');
  // Staggered start: simultaneous detached spawns race on the main repo's
  // `git worktree add` lock and all but one die 'worktree-error' (live-run
  // finding 2026-08-02: 3 same-instant dispatches → 2 failed). Both id forms
  // are regex-validated above and delaySec is internal, so the sh -c line is
  // injection-safe. Codex hardening (2026-08-02): pass the script path as a
  // positional shell arg instead of interpolating it (JSON.stringify is NOT
  // shell quoting — $() would survive inside double quotes).
  const id = linearMatch ? linearMatch[1] : String(idNumEarly);
  const scriptPath = linearMatch
    ? path.join(REPO, 'scripts', 'linear-next.js')
    : path.join(REPO, 'scripts', 'bsc-next.js');
  const safeModel = model && VALID_MODELS.has(model) ? model : null;
  const modelArg = safeModel ? ` --model ${safeModel}` : '';
  const autofixArg = linearMatch && opts && opts.allowAutofixFiled ? ' --allow-autofix-filed' : '';
  // opts.allowAutomationParked (BRO-3060): every issue digest-autofix.js/
  // autofix-canary.js/linear-drain-parked.js dispatches through this
  // function was parked by THAT SAME pipeline (via fileCard's --park), so
  // it also carries the PARKED_SENTINEL headless-dispatchability.js refuses
  // by default — a second, independent guard from the autofixFiledIssueGuard
  // autofixArg above waives. Without this every one of those dispatches was
  // spawned only to be refused inside the detached child (see linear-next.js's
  // --allow-automation-parked doc comment for why --force/--allow-human-gated
  // are each too broad to use here instead).
  const parkedArg = linearMatch && opts && opts.allowAutomationParked ? ' --allow-automation-parked' : '';
  // opts.allowSessionParked (BRO-4535): the parked drain's session-parked
  // cards; linear-next.js re-verifies it with isDrainableSessionParked.
  const sessionParkedArg = linearMatch && opts && opts.allowSessionParked ? ' --allow-session-parked' : '';
  // --no-detach (BRO-3652, Codex review): this helper already detaches via
  // `sh -c … exec node` with stdio on the advertised log. linear-next.js now
  // detaches by DEFAULT, which would make that node re-exec a grandchild and
  // move the whole run's output (and its job-done/job-stranded verdict) into
  // a detached-linear-next-*.log the drain's troubleshooting notes never
  // point at (linear-drain-parked.js promises the outcome in THIS log). The
  // explicit flag keeps the contract exactly as it was. bsc-next.js does not
  // take the flag, so it is Linear-lane only.
  // opts.macHeadless (BRO-6080): the parked drain's mac-only Todo cards run
  // headless on this Mac (decideRouting would otherwise force a tab).
  const macHeadlessArg = linearMatch && opts && opts.macHeadless ? ' --mac-headless' : '';
  const detachArg = linearMatch ? ' --no-detach' : '';
  const cmd = `sleep ${Math.max(0, Math.floor(delaySec))} && exec node "$1" --id ${id} --headless${detachArg}${modelArg}${autofixArg}${parkedArg}${sessionParkedArg}${macHeadlessArg}`;
  const child = spawn('sh', ['-c', cmd, 'sh', scriptPath],
    { cwd: REPO, detached: true, stdio: ['ignore', logFd, logFd] });
  child.unref();
  fs.closeSync(logFd);
  log(`[digest-autofix] dispatch attempted for ${linearMatch ? id : `#${id}`} (${linearMatch ? 'linear-next' : 'bsc-next'} headless, detached${safeModel ? `, model ${safeModel}` : ''}, +${delaySec}s stagger; log: ${logPath})`);
}

// ── attempt-memory plumbing (own ledger, shared dispatch-ledger for job outcomes) ──

// Exact-line dedupe (BRO-3868, same pattern as linear-drain-parked.js's
// readLedger — this file's own merge=union .gitattributes comment names it
// as a separate condition from ordering-safety): a union merge can leave the
// SAME row twice (sync-audit-checkout.sh's recovery re-appends locally-saved
// rows over origin's committed ones verbatim), and checkPark/priorAttempts
// below count every matching row with no dedupe of their own — one
// duplicated row would turn a single failure into a park, or a first
// dispatch into a false opus-escalating "second attempt". Safe against true
// collisions: appendJsonlLedger stamps every row with a fresh
// `new Date().toISOString()` at write time, so two genuinely distinct
// attempts never serialize identically.
function readJsonlLedger(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); } catch { return []; }
  const out = [];
  const seen = new Set();
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    try { out.push(JSON.parse(t)); } catch { /* skip corrupt line */ }
  }
  return out;
}

// Strict variant (BRO-3412, Codex adversarial-review finding) — used ONLY by
// the spend/concurrency guard below. readJsonlLedger above (and
// dispatch-ledger.js's readEntries) swallow EVERY filesystem error into [],
// indistinguishable from "the ledger genuinely has nothing in it yet" — the
// common, healthy state on a fresh install. Reusing that fail-soft read for
// a money guard means the ONE failure mode most likely to happen (a
// corrupt/inaccessible ledger file, or — in tests — a throwing injected
// reader) silently computes "$0 spent, 0 alive" and lets dispatch through
// with ZERO protection: exactly backwards for a guard whose whole job is to
// fail closed. ENOENT is NOT a failure here — no ledger file yet is the
// normal first-run state and must not permanently halt dispatch — but any
// OTHER read error propagates, so the guard's own try/catch can act on it.
function readJsonlLedgerStrict(p) {
  let raw;
  try { raw = fs.readFileSync(p, 'utf8'); }
  catch (err) { if (err && err.code === 'ENOENT') return []; throw err; }
  const out = [];
  const seen = new Set(); // dedupe rationale: see readJsonlLedger above
  for (const line of raw.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    if (seen.has(t)) continue;
    seen.add(t);
    try { out.push(JSON.parse(t)); } catch { /* skip corrupt line — matches readJsonlLedger */ }
  }
  return out;
}
// "Strict" above is deliberately scoped to FILE-level failure (unreadable,
// EACCES, a throwing injected test reader) — a single malformed LINE within
// an otherwise-healthy ledger is silently dropped, same as readJsonlLedger
// and dispatch-ledger.js's own readEntries. That's not an oversight (BRO-3412
// follow-up review, BRO-3453): a truncated line from a crash mid-append is a
// routine, expected event in an append-only JSONL log — every ledger reader
// in this codebase treats it that way. Escalating single-line corruption to
// "fail the whole guard closed" would be a NEW, stricter policy than the rest
// of the dispatch-ledger ecosystem uses, and its failure mode is worse: one
// bit-flipped historical row could permanently wedge all future dispatch
// until a human manually repairs the file, versus today's bounded, small
// undercount from one dropped row. See BRO-3453 for the fuller tradeoff.

// Same strict/ENOENT-tolerant contract as readJsonlLedgerStrict, for the
// SHARED dispatch-ledger.jsonl (dispatch-ledger.js's own readEntries also
// swallows every fs error into []). Reads dispatchLedger.LEDGER_PATH
// directly rather than calling readEntries() — the module boundary is worth
// keeping (this file doesn't own that ledger's format), but readEntries()
// itself offers no way to distinguish "empty" from "unreadable".
function readSharedDispatchLedgerStrict() {
  return readJsonlLedgerStrict(dispatchLedger.LEDGER_PATH);
}

function appendJsonlLedger(p, entry) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
}

// Correlation logic shared with scripts/backlog-drain.js and
// scripts/linear-drain-parked.js since BRO-2542 — see
// dispatch-reconcile.findMyJob for why "latest ts for this taskId" is unsafe,
// and why job-retried chains are followed (task #1184 S1) so a live resume is
// never scored card-fail. Re-exported, not re-implemented: all three files
// previously carried a byte-for-byte copy.
const findMyJob = dispatchReconcile.findMyJob;

// A dispatch is resolved by an outcome recorded AT OR AFTER it, not by "this
// cardId+contentHash has an outcome somewhere in history" (BRO-2506, same bug
// class as BRO-2434's scripts/linear-drain-parked.js fix — see 1f0daa1100b,
// and BRO-2508's scripts/backlog-drain.js fix). The content-hash-keyed
// resolvedKeys Set this used to use collapses two dispatches of the SAME
// unchanged content onto one key — exactly the repeated-failure case
// attempt-memory's park mechanism exists to detect (the digest hashes a
// row's canonical family title alone, stable run over run for the same
// recurring condition — see runAutofix's own contentHash comment below) — so
// a card auto-dispatched, failed, and auto-dispatched again the next morning
// on unchanged content would never produce a SECOND card-fail at all, and
// checkPark could never see two failures to park on.
const RESOLVING_EVENTS = new Set(['card-pass', 'card-fail']);
// Arity-3 wrapper binding this module's own outcome vocabulary — the shared
// implementation takes the event set as a 4th argument, since
// scripts/backlog-drain.js resolves on a richer set (card-stranded,
// completion-unattributed) than this module's plain pass/fail.
function isDispatchResolved(digestLedgerEntries, cardId, dispatchTs) {
  return dispatchReconcile.isDispatchResolved(digestLedgerEntries, cardId, dispatchTs, RESOLVING_EVENTS);
}

// Resolves prior 'auto-dispatch' breadcrumbs (this module's own ledger) into
// card-pass/card-fail by cross-referencing the SHARED dispatch-ledger's job
// lifecycle. The correlation, resolution and same-pass jobId race guard are
// scripts/lib/dispatch-reconcile.js's since BRO-2542 — including the
// Number.isFinite(ts) filter and the "check only the IMMUTABLE pre-pass
// entries" rule, whose postmortems live in that file's header. Applied here to
// this module's own ledger file; what stays below is only this module's own
// per-tracker completion criterion and note text.
function reconcileDigestOutcomes(digestLedgerEntries, tasksById, dispatchLedgerEntries, now = new Date()) {
  const decisions = dispatchReconcile.classifyDispatches({
    ledgerEntries: digestLedgerEntries,
    dispatchLedgerEntries,
    isDispatchRow: e => e.event === 'auto-dispatch',
    resolvingEvents: RESOLVING_EVENTS,
    orphanTimeoutH: ORPHAN_TIMEOUT_H,
    cardIdOf: d => String(d.taskId),
    taskIdOf: d => String(d.taskId),
    now,
  });
  const newEntries = [];
  for (const { dispatch: d, cardId, job, kind } of decisions) {
    if (kind === dispatchReconcile.DECISION_KINDS.ORPHAN) {
      newEntries.push({
      // ts (BRO-3868 regression fix, 2026-09-20): stamp the outcome at the
      // moment it is DECIDED, not only when a copy of it is serialized to
      // disk. These rows are handed straight to attempt-memory's checkPark
      // in memory (ledgerEntries.concat(newOutcomes)), and BRO-3868's new
      // finite-ts guard drops any row it cannot place chronologically — so
      // an unstamped row silently vanished from the very fail-streak it was
      // created to record, and nothing ever parked. Verified: the park
      // end-to-end test went red on main the moment that guard landed.
      // appendLedger's own `{ ts: <now>, ...entry }` spread preserves this
      // value, so the persisted ts now equals the in-memory one.
      ts: now.toISOString(),
        // usd: 0 (BRO-3412) — no job ever spawned, so no cost was incurred.
        // Mirrors scripts/backlog-drain.js's reconcileOutcomes ORPHAN branch.
        event: 'card-fail', cardId, contentHash: d.contentHash, judgedDispatchTs: d.ts, usd: 0,
        // BRO-2518: fileCard()'s exact-title dedup can reattach a row to an
        // issue a PRIOR dispatch already moved to a started Linear state (In
        // Progress/In Review) — linear-next.js's startedStateGuard refuses
        // that cleanly (correctly: it's the guard closing exactly this class
        // of stray double-dispatch), so it belongs in this likely-cause list.
        outcomeKind: 'no-start', // BRO-6632: attempt-memory steps over these (isNoStartOutcome)
        note: `spawn never observed within ${ORPHAN_TIMEOUT_H}h of dispatch (likely refused: runner disabled, live cmux duplicate, already-started issue, or lease already held)`,
      });
      continue;
    }
    if (kind === dispatchReconcile.DECISION_KINDS.RETRY_TIMEOUT) {
      // The retry chain ended at 'job-retried' and no successor spawned inside
      // the orphan bound: the resume child died before spawning, so it fails.
      newEntries.push({
      // ts (BRO-3868 regression fix, 2026-09-20): stamp the outcome at the
      // moment it is DECIDED, not only when a copy of it is serialized to
      // disk. These rows are handed straight to attempt-memory's checkPark
      // in memory (ledgerEntries.concat(newOutcomes)), and BRO-3868's new
      // finite-ts guard drops any row it cannot place chronologically — so
      // an unstamped row silently vanished from the very fail-streak it was
      // created to record, and nothing ever parked. Verified: the park
      // end-to-end test went red on main the moment that guard landed.
      // appendLedger's own `{ ts: <now>, ...entry }` spread preserves this
      // value, so the persisted ts now equals the in-memory one.
      ts: now.toISOString(),
        // usd (BRO-3412): the timed-out attempt's own cost, same field
        // backlog-drain.js's RETRY_TIMEOUT branch records.
        event: 'card-fail', cardId, contentHash: d.contentHash, judgedDispatchTs: d.ts, usd: Number(job.costUSD) || 0,
        note: `resume recorded (job ${job.jobId}) but no successor session spawned within ${ORPHAN_TIMEOUT_H}h`,
      });
      continue;
    }
    // Explicit, not fall-through (ship-check finding) — see the same guard in
    // scripts/backlog-drain.js's reconcileOutcomes: a new `kind` from the
    // shared lib must stop the pass rather than be silently treated as
    // terminal and dereference a job that may be null.
    if (kind !== dispatchReconcile.DECISION_KINDS.TERMINAL) throw new Error(`reconcileDigestOutcomes: unhandled dispatch kind '${kind}'`);
    const sessionOk = job.event === dispatchLedger.JOB_EVENTS.DONE;
    const isLinear = /^linear:/.test(String(d.taskId));
    // Completion criterion differs by tracker (BRO-286): Notion-mirror rows
    // check the mirror task's status; Linear rows have no mirror — session
    // DONE is the pass signal here, and the board-level Done audit (Phase 3
    // teeth) is the independent check that the issue actually closed.
    const task = isLinear ? null : tasksById.get(cardId);
    const completed = isLinear ? sessionOk : !!(task && task.status === 'completed');
    const outcome = (sessionOk && completed) ? 'card-pass' : 'card-fail';
    // KNOWN LIMITATION surfaced by BRO-3412 (Codex adversarial review): for
    // Linear-tracked rows, `completed` above is just `sessionOk` — the
    // session exited cleanly, NOT that the issue actually closed (the board
    // Done-audit checks that separately, later, out-of-band). Before this
    // card, a false 'card-pass' here only under-parked a chronically-failing
    // row (attempt-memory noise). Now it ALSO counts as a `completions`
    // credit for computeSpendCircuitBreaker (autonomous-budget.js:294) — so a
    // session that exits cleanly without resolving anything can mask real
    // ongoing spend from OTHER dispatches and keep the breaker from
    // tripping. Tightening this (e.g. requiring the board Done-audit before
    // crediting a completion) is a real fix but a deeper, owner-scoped
    // change to shared completion semantics that attempt-memory/park also
    // depends on — out of scope for BRO-3412's "wiring, not new thresholds"
    // mandate. Tracked as a follow-up: BRO-3445.
    newEntries.push({
      // ts (BRO-3868 regression fix, 2026-09-20): stamp the outcome at the
      // moment it is DECIDED, not only when a copy of it is serialized to
      // disk. These rows are handed straight to attempt-memory's checkPark
      // in memory (ledgerEntries.concat(newOutcomes)), and BRO-3868's new
      // finite-ts guard drops any row it cannot place chronologically — so
      // an unstamped row silently vanished from the very fail-streak it was
      // created to record, and nothing ever parked. Verified: the park
      // end-to-end test went red on main the moment that guard landed.
      // appendLedger's own `{ ts: <now>, ...entry }` spread preserves this
      // value, so the persisted ts now equals the in-memory one.
      ts: now.toISOString(),
      event: outcome,
      cardId,
      // usd (BRO-3412): what this dispatch actually cost, so
      // computeSpendCircuitBreaker (called from runAutofix below) has
      // something to sum — this module's own ledger never recorded cost
      // before. Same field backlog-drain.js's TERMINAL branch records.
      contentHash: d.contentHash, judgedDispatchTs: d.ts, usd: Number(job.costUSD) || 0,
      note: outcome === 'card-pass'
        ? (isLinear ? 'session finished (Linear-tracked; board Done-audit verifies closure separately)' : 'session finished, task marked completed')
        : (sessionOk ? 'session finished but task still not completed' : `job ${job.event}${job.stage ? `: ${job.stage}` : ''}`),
    });
  }
  return newEntries;
}

// BRO-6003: read, reconcile and append under one cross-process lock, reading
// INSIDE the lock. Unlocked, two overlapping digest runs both saw the same
// unresolved dispatch and both appended its card-pass/card-fail, double-counting
// the attempt-memory streaks checkPark parks on. Same shape as BRO-2513's
// scripts/backlog-drain.js reconcileAndAppend. Lock busy: skip the reconcile
// (the next run retries). These synchronous writes take milliseconds, so a
// holder older than DIGEST_ABANDONED_LOCK_MS is abandoned even with a recycled
// live PID. The shared helper recovers it before running the locked body.
const DIGEST_ABANDONED_LOCK_MS = 15 * 60 * 1000;
function reconcileAndAppendDigest(ledgerPath, tasksById, dispatchLedgerEntries, now = new Date(), log = () => {}, opts = {}) {
  const { lockOpts = {}, beforeAppend } = opts;
  const body = () => {
    const entries = readJsonlLedger(ledgerPath);
    const keyOf = o => `${o.cardId}|${o.judgedDispatchTs}|${o.event}`;
    const seen = new Set(entries.filter(e => e && e.judgedDispatchTs !== undefined).map(keyOf));
    const newOutcomes = reconcileDigestOutcomes(entries, tasksById, dispatchLedgerEntries, now)
      .filter(o => !seen.has(keyOf(o)));
    if (typeof beforeAppend === 'function') beforeAppend(newOutcomes);
    for (const o of newOutcomes) appendJsonlLedger(ledgerPath, o);
    return { newOutcomes, ledgerEntries: newOutcomes.length ? entries.concat(newOutcomes) : entries };
  };
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  const result = withFileLock(`${ledgerPath}.lock`, held => (held ? body() : null), {
    abandonedMs: DIGEST_ABANDONED_LOCK_MS, ...lockOpts,
  });
  if (result !== null) return result;
  console.error('[digest-autofix] reconcile lock busy; skipping reconcile this run (next run retries)');
  return { newOutcomes: [], ledgerEntries: readJsonlLedger(ledgerPath), skipped: true };
}

/**
 * File missing cards, refresh the task list, dispatch up to `cap`.
 * Mutates each plan row's state to one of:
 *   'in-progress' | 'dispatched' | 'queued' | 'card-filed' | 'card-failed'
 *   | 'acknowledged' | 'decision' | 'tracked' | 'info' (left untouched — no card, no dispatch;
 *     'tracked' is also set on a reattached card already started or Paused, BRO-6081)
 *   | 'parked' (dispatch skipped — failed twice unchanged, see attempt-memory)
 *   | 'launch-refused' (dispatch skipped — 3 dispatches in a row never started a job, BRO-6632)
 * and returns the same array (annotated) for the email renderer.
 */
function runAutofix({
  plan, cap = DISPATCH_CAP, dryRun = false, log = () => {}, loadTasksFn = null,
  ledgerPath = DIGEST_LEDGER_PATH, dispatchLedgerEntriesFn = null, now = new Date(),
  seenPath = DIGEST_SEEN_PATH,
  // BRO-5430: exact titles of open Linear issues (Set), or null when Linear
  // could not be read. Rows whose card already exists skip the persistence gate.
  openLinearTitles = null,
  coveredLinearTitles = null,
  dispatchFn = dispatchDetached,
  fileCardFn = fileCard,
  freeJobSlotsFn = require('./mac-job-limit.js').freeJobSlots,
  // BRO-3412: shared defaults imported from scripts/backlog-drain.js
  // (DEFAULT_CONCURRENCY_CAP=2, DEFAULT_SPEND_THRESHOLD_USD=12) rather than
  // re-declared here. BRO-3438: the DEFAULT stays 2 so backlog-drain.js's own
  // drain is untouched — the morning digest opts into a higher ceiling by
  // PASSING concurrencyCap (send-morning-digest.js's DIGEST_CONCURRENCY_CAP),
  // because per-dispatcher throughput policy belongs to the dispatcher, not to
  // this shared library (second-opinion design finding, 2026-09-20).
  concurrencyCap = DEFAULT_CONCURRENCY_CAP,
  spendThresholdUSD = DEFAULT_SPEND_THRESHOLD_USD,
} = {}) {
  if (!Array.isArray(plan) || !plan.length) return [];
  // BRO-6839: a row whose fix lives on a differently titled card (covers-digest-row marker) is
  // tracked, not filed again.
  for (const row of plan) if (row.state === 'needs-card' && rowIsCovered(row, coveredLinearTitles)) row.state = 'tracked';
  if (dryRun) {
    // Never file cards or spawn sessions on --dry-run — but show what WOULD
    // happen so the preview is honest about the new behavior. Does NOT model
    // the spend/concurrency guards below (BRO-3412): dry-run was already an
    // approximation (no real fileCard/dispatch calls either), so it can show
    // up to this ceiling simulated dispatches even where a live run would cap
    // lower (jobs already alive) or halt entirely on a tripped breaker.
    //
    // BRO-3438: the ceiling is min(cap, concurrencyCap), not `cap`. A live run
    // can never exceed concurrency headroom, so a dry-run that ignores the
    // concurrency cap entirely overstates the preview by exactly the gap
    // between the two numbers — harmless while they were 3 and 2, misleading
    // the moment a caller raises one without the other.
    for (const row of plan) if (row.state === 'needs-card') row.state = 'card-filed';
    let budget = Math.max(0, Math.min(cap, concurrencyCap));
    for (const row of plan) if (row.state === 'queued' && budget > 0) { row.state = 'dispatched'; budget--; }
    return plan;
  }

  // 0. BRO-4487 persistence gate: a condition gets a card only once it has
  //    been present PERSIST_BEFORE_FILING_HOURS. Fail-soft: an unreadable or
  //    unwritable sightings file degrades to "file as before", never blocks
  //    the digest. Under node:test the REAL sightings file is never touched
  //    (same rule as owner-alert-router's saveLedger guard): tests that want
  //    the gate pass their own seenPath.
  const gateUsesRealFile = seenPath === DIGEST_SEEN_PATH;
  if (!(gateUsesRealFile && isTestRun())) try {
    let seen = {};
    try { seen = JSON.parse(require('fs').readFileSync(seenPath, 'utf8')); } catch { seen = {}; }
    const { seen: updated, hold } = computePersistenceGate(plan, seen, now.getTime(), { openTitles: openLinearTitles });
    require('fs').mkdirSync(path.dirname(seenPath), { recursive: true });
    require('fs').writeFileSync(seenPath, JSON.stringify(updated, null, 1));
    // BRO-5168: hold only once the sightings are on disk. Holding first and
    // then failing the write meant every run saw a "first sighting" again,
    // so no row was ever old enough to file.
    for (const row of hold) row.state = 'watching';
  } catch (err) {
    log(`[digest-autofix] WARN persistence gate skipped: ${String(err.message).slice(0, 120)}`);
  }

  // 1. File missing trackers (dedup already done in planAutofix). BRO-286:
  //    fileCard files a LINEAR issue and returns its identifier, which is
  //    threaded straight onto the row as `linear:BRO-N` — no task-mirror
  //    sync/resolution step exists for these rows (the old notion-brain →
  //    syncTasks → matchOpenTask dance applied only to Notion cards). The
  //    "## Acceptance criteria" backticked command in buildCardNotes keeps
  //    the issue dispatchable through linear-next's verify gate, same
  //    contract the Notion verify gate had (#480).
  for (const row of plan) {
    if (row.state !== 'needs-card') continue;
    // BRO-3427: a folded row's affected-show list can change day to day
    // while the (now-unconditional) condition-only title stays the same —
    // refresh the reattached card's acceptance criteria via comment so a
    // membership change is never silently invisible. See fileCard's own
    // comment for why this is scoped to folded rows only.
    const filed = fileCardFn(row.title, buildCardNotes(row), {
      log, refreshNotesOnReattach: Array.isArray(row.affected), startNow: isVisitorFacingRow(row), parkOnly: isOwnerHeldRow(row), ignoreNumbers: true,
      testId: Array.isArray(row.affected) ? null : (row.testId || null),
    });
    if (filed.ok) {
      row.state = 'card-filed';
      row.taskId = `linear:${filed.identifier}`;
      row.linearIdentifier = filed.identifier;
      // Overrides planAutofix's plan-time guess with the REAL answer (BRO-232
      // S4): fileCard's live exact-title Linear lookup is the only place that
      // actually knows whether this row's family was already tracked —
      // including a sibling-prefix row from THIS SAME run that filed a fresh
      // issue a moment earlier (e.g. "Cron failed: X" then "Workflow
      // repeat-failure: X" both reattaching to one issue). `existing` is only
      // set true on a dedup hit, so a brand-new issue correctly stays "new".
      row.wasNew = !filed.existing;
      // BRO-6081: a reattached card someone is already working (In Progress /
      // In Review) or that is Paused awaiting its RECHECK-AFTER must not be
      // dispatched. linear-next refuses the first (startedStateGuard) after
      // the spawn, so each one burned a DISPATCH_CAP slot and scored a
      // "spawn never observed" card-fail (8 of 18 October dispatches).
      const live = reattachedLiveState(filed);
      if (live) row.state = live;
    } else {
      row.state = 'card-failed';
      row.wasNew = true;
    }
  }

  // 3. Re-resolve task ids. Rows whose card just got filed pick up their
  //    fresh task id here.
  let tasks = [];
  try {
    if (loadTasksFn) tasks = loadTasksFn();
    else {
      // loadTasks REQUIRES the shared task directory — calling it bare returns
      // [] silently (readdirSync(undefined) is swallowed), which killed both
      // dedup and dispatch on the first live run (Codex finding, 2026-08-02).
      const bn = require('../bsc-next.js');
      tasks = bn.loadTasks(bn.TASKS_DIR);
    }
  } catch { /* dispatch skipped below */ }
  const tasksById = new Map(tasks.map(t => [String(t.id), t]));

  // 4. Attempt-memory: reconcile prior dispatches from THIS module's own
  //    ledger, then compute a park check per row before spending dispatch
  //    budget on it. Fail-soft throughout — a broken ledger degrades to "no
  //    park state known", never blocks the digest.
  let digestLedgerEntries = [];
  try {
    const dispatchEntries = dispatchLedgerEntriesFn ? dispatchLedgerEntriesFn() : dispatchLedger.readEntries();
    const rec = reconcileAndAppendDigest(ledgerPath, tasksById, dispatchEntries, now, log, { lockOpts: { timeoutMs: 5000 } });
    digestLedgerEntries = rec.ledgerEntries;
    for (const o of rec.newOutcomes) log(`[digest-autofix] attempt-memory: #${o.cardId} ${o.event} (${o.note})`);
  } catch (err) {
    log(`[digest-autofix] WARN attempt-memory reconcile failed (park checks skipped this run): ${String(err.message).slice(0, 120)}`);
  }

  // 4.5. Spend circuit breaker + concurrency ceiling (BRO-3412) — same
  // primitives and the same evaluate-before-spend-budget order as
  // scripts/backlog-drain.js:468-471. Deliberately fails CLOSED (zero
  // budget) if this computation itself throws, unlike the attempt-memory
  // reconcile above (which fails open/soft): a broken park check only risks
  // one redundant dispatch, but a broken spend/concurrency guard failing
  // OPEN would silently remove the money/fleet-storm protection this card
  // exists to add (same "a spend breaker that under-counts fails OPEN, the
  // one direction a money guard must never fail" doctrine as
  // scripts/lib/backlog-drain.js's own computeSpendCircuitBreaker header).
  // Scoped to taskIds THIS module dispatched (digestDispatchedTaskIds), same
  // as backlog-drain.js scopes to its own drainDispatchedTaskIds and
  // dispatch-watchdog-core.js scopes to its own claimed taskIds — each
  // engine's ceiling is independent, not a shared cross-drain budget (that
  // would be new infrastructure, out of scope for this wiring-only card).
  //
  // KNOWN LIMITATIONS (BRO-3412 post-ship review, tracked as BRO-3453, owner
  // triage): this is a SNAPSHOT read, not a reservation — two overlapping
  // runAutofix invocations could both see the same headroom. Rows are also
  // only excluded by plan state ('in-progress'), not by concurrency.
  // aliveTaskIds the way scripts/backlog-drain.js:497-500 excludes its own
  // live candidates — a stale pending task could re-dispatch while its own
  // prior job is still alive (downstream dispatch-time guards likely refuse
  // the duplicate, but this budget slot still gets consumed reporting
  // "dispatched"). Neither is new: both are properties of this module's
  // existing fire-and-forget dispatch architecture, now inherited by a
  // stricter consumer than attempt-memory ever needed.
  //
  // Deliberately does its OWN independent reads (readJsonlLedgerStrict /
  // readSharedDispatchLedgerStrict, or the injected dispatchLedgerEntriesFn
  // called fresh) rather than reusing step 4's `digestLedgerEntries` /
  // `dispatchEntries` — two Codex adversarial-review findings, both fixed by
  // this:
  //   1. reconcileDigestOutcomes' newOutcomes carry no `ts` of their own
  //      (appendJsonlLedger stamps it only in the copy serialized to disk),
  //      and computeSpendCircuitBreaker's 24h window drops any entry with no
  //      `ts` — so reusing step 4's in-memory `digestLedgerEntries.concat(
  //      newOutcomes)` would make dollars just reconciled THIS run invisible
  //      to the breaker for the rest of THIS run. Re-reading from disk after
  //      the writes picks up the real `ts`. Same read-after-write shape
  //      scripts/backlog-drain.js:463 already uses for the identical reason.
  //   2. step 4's reads are fail-soft by design (readJsonlLedger/
  //      dispatchLedger.readEntries swallow every fs error into [], and step
  //      4's own try/catch swallows a throwing injected reader too) — reusing
  //      their result here would mean the guard's fail-closed catch below
  //      never actually fires on the failure mode most likely to happen (a
  //      corrupt/inaccessible ledger). The strict readers throw on anything
  //      but ENOENT, so a genuine read failure reaches THIS try/catch.
  let concurrency = { atCap: true, alive: null, cap: concurrencyCap, aliveTaskIds: [] };
  let breaker = { halt: true, reason: 'guard computation failed — failing closed, no dispatch this run', spentUSD: null, completions: null, thresholdUSD: spendThresholdUSD };
  try {
    const freshDigestLedgerEntries = readJsonlLedgerStrict(ledgerPath);
    const freshDispatchLedgerEntries = dispatchLedgerEntriesFn ? dispatchLedgerEntriesFn() : readSharedDispatchLedgerStrict();
    // Freshen the outer digestLedgerEntries too (only on success) so the
    // dispatch loop's checkPark/priorAttempts below also see this run's own
    // just-reconciled rows, not the stale pre-reconcile snapshot.
    digestLedgerEntries = freshDigestLedgerEntries;
    const digestDispatchedTaskIds = new Set(
      digestLedgerEntries.filter(e => e && e.event === 'auto-dispatch').map(e => String(e.taskId)));
    concurrency = computeConcurrency(digestDispatchedTaskIds, freshDispatchLedgerEntries, concurrencyCap);
    breaker = computeSpendCircuitBreaker(digestLedgerEntries, { thresholdUSD: spendThresholdUSD });
  } catch (err) {
    log(`[digest-autofix] WARN spend/concurrency guard computation failed (failing CLOSED — no dispatch this run): ${String(err.message).slice(0, 120)}`);
  }
  if (concurrency.atCap) {
    log(`[digest-autofix] concurrency cap reached (${concurrency.alive}/${concurrencyCap} digest jobs alive: ${(concurrency.aliveTaskIds || []).join(', ')}) — dispatch budget reduced this run`);
  }
  if (breaker.halt) {
    log(`[digest-autofix] ${breaker.reason}`);
  }

  // 5. Dispatch the first `cap` queued rows, bounded by remaining
  //    concurrency headroom and halted entirely by the spend breaker.
  //    BRO-3438: the caller now picks concurrencyCap (send-morning-digest.js
  //    passes DIGEST_CONCURRENCY_CAP=3, raised from the shared default of 2 on
  //    owner approval 2026-09-15). DISPATCH_CAP (3) and that cap are equal on
  //    purpose — an idle morning dispatches 3, and neither number is a dead
  //    constant that silently caps the other. Raising throughput further is a
  //    machine-pressure decision (swap, not disk — see the card), not a digit.
  //
  //    concurrency.alive is null on the guard-computation-failure path above.
  //    `concurrencyCap - null` evaluates to concurrencyCap (a FULL budget), so
  //    the only thing standing between a failed guard and an unbounded run is
  //    breaker.halt happening to be true in the same catch. Fail closed here
  //    explicitly instead of relying on that coincidence (second-opinion
  //    blocker, 2026-09-20): a non-finite alive count means "assume no
  //    headroom", which floors the budget at 0.
  const aliveForBudget = Number.isFinite(concurrency.alive) ? concurrency.alive : concurrencyCap;
  // BRO-9649: the Mac-wide job limit also caps the run; the rest stay queued.
  let budget = breaker.halt ? 0 : Math.min(cap, Math.max(0, concurrencyCap - aliveForBudget), freeJobSlotsFn());
  // The stagger below is "how many have I dispatched so far", which is
  // (starting budget - remaining budget). It used to read (cap - budget), which
  // is only the same thing while budget STARTS at cap — i.e. only while
  // concurrencyCap >= cap. The moment concurrency headroom binds (2 alive jobs,
  // say), every dispatch in the run inherits a phantom offset: at cap=3 with
  // budget starting at 1, the first dispatch would sleep 90s instead of 45s.
  const startBudget = budget;
  for (const row of plan) {
    if (row.state === 'in-progress' || row.state === 'card-failed' || row.state === 'acknowledged' || row.state === 'decision' || row.state === 'tracked' || row.state === 'info') continue;
    if (!row.taskId) {
      const t = matchOpenTask(tasks, row.name);
      if (t) row.taskId = t.id;
    }
    if (!row.taskId) continue; // sync lag — the drain picks it up on its next tick

    // Hash the canonical family title ALONE (BRO-232 S4) — row.message stays
    // per-variant raw text (different prefixes describing the same condition
    // carry different detail text), so folding it in here would defeat the
    // whole point of collapsing family variants onto one taskId: two
    // variants would still diverge in contentHash and reset each other's
    // attempt-memory/park state. title is already family-collapsed (see
    // planAutofix) and stable run over run for the same condition — the same
    // stability assumption fileCard's own exact-title dedup already relies on.
    // BRO-3427: this ALSO means a folded row's contentHash never reflects
    // WHICH shows are in row.affected — two consecutive failures on
    // completely disjoint show sets (day 1: A/B/C fail; day 3, A/B/C fixed
    // elsewhere, D/E/F newly broken) still park as "the same content",
    // blocking D/E/F from a fresh attempt. That's the same title-only-hash
    // policy this module already shipped for prefix-collapsed conditions
    // (BRO-232 S4, comment above) — accepted here rather than widened,
    // deliberately: hashing in the affected-show set would make ANY
    // day-to-day membership drift reset the failure streak, which defeats
    // park's actual purpose (catching a remediation that is structurally
    // broken, not show-specific). A condition that's genuinely parked this
    // way is visible in the digest email ("kept failing the same way —
    // parked, needs a manual look") — a human looking at the card's comment
    // history (see fileCard's refreshNotesOnReattach) sees which shows are
    // CURRENTLY affected and can unpark by hand if the new shows warrant it.
    // BRO-6081: number-free, matching fileCard's reattach, so a live count in
    // the title ("(2194/1750 reqs)") no longer resets attempt-memory daily.
    const contentHash = computeContentHash({ name: numberFreeTitle(row.title) });
    const park = checkPark(digestLedgerEntries, String(row.taskId), contentHash);
    if (park.parked) {
      // BRO-6632: launch-refused (dispatches that never started a job) is told
      // apart from parked (fixes that ran and failed): different owner label.
      row.state = park.kind === 'launch-refused' ? 'launch-refused' : 'parked';
      row.parkReason = park.reason;
      continue;
    }

    if (budget <= 0) { row.state = 'queued'; continue; }
    // Attempt N = how many times this exact content has already been
    // dispatched by this module (regardless of outcome) + this attempt.
    // BRO-6632: a dispatch that never started a job is not an attempt, so it
    // must not escalate the first real try to opus.
    const sameContent = e => String(e.taskId || e.cardId) === String(row.taskId) && e.contentHash === contentHash;
    const priorAttempts = Math.max(0,
      digestLedgerEntries.filter(e => e.event === 'auto-dispatch' && sameContent(e)).length
      - digestLedgerEntries.filter(e => isNoStartOutcome(e) && sameContent(e)).length);
    const attempt = priorAttempts + 1;
    const model = row.model || (attempt >= 2 ? 'opus' : null);
    try {
      // allowAutofixFiled (BRO-2499): every row dispatched here is an issue
      // THIS module filed moments ago (fileCard, above), so it is exactly the
      // population autofixFiledIssueGuard refuses — waived at the one call
      // site that legitimately owns it.
      // allowAutomationParked (BRO-3060): fileCard's --park also means every
      // one of these rows carries PARKED_SENTINEL — a second, independent
      // guard from autofixFiledIssueGuard. Without this every dispatch here
      // was spawned only to be refused inside the detached child.
      dispatchFn(row.taskId, log, (startBudget - budget) * 45, model, { allowAutofixFiled: true, allowAutomationParked: true });
      row.state = 'dispatched';
      row.attempt = attempt;
      if (model) row.model = model;
      budget--;
      try {
        appendJsonlLedger(ledgerPath, { event: 'auto-dispatch', taskId: String(row.taskId), contentHash });
      } catch (err) {
        log(`[digest-autofix] WARN attempt-memory ledger write failed for #${row.taskId} (park tracking degraded): ${String(err.message).slice(0, 120)}`);
      }
    } catch (err) {
      row.state = 'queued';
      log(`[digest-autofix] WARN dispatch spawn failed for #${row.taskId}: ${String(err.message).slice(0, 120)}`);
    }
  }
  return plan;
}

// The queued digest rows that stay in "Needs your attention": those whose plan
// row came back state 'decision'. Every other queued row is shown through its
// autofix row instead. Matched on conditionKey, so a queued row must carry it
// (BRO-5099: the health snapshot used to drop it, emptying this list daily).
// BRO-7520: the Action's own filing step. The email is built off the Mac with
// report-only autofix, so a visitor row read "no automatic fix confirmed"
// until the Mac pass filed it 3 days later. This files START-NOW Todo cards
// the cloud worker takes (no cmux, no local state, no dispatch spawn) and
// marks the rows so the email says so. Timing follows the email itself
// (health-first-seen.js isSettling): a visitor row is filed on the run where
// the email first shows it, so an ERROR files at once and a warning once it
// has lasted SETTLE_HOURS (48h; unknown age files, the same fail-safe the
// email uses). Before that it reads 'watching' and the email holds it back.
// Every other row is left to the Mac pass ('watching' while young, else
// needs-card). Past the cap or budget a row reads 'file-next-run'. Dedup by
// "BSC Daily: <row>" title is fileCard's own lookup. A card whose row clears
// before a worker starts is closed by that worker's acceptance check
// (check-health-row-absent.js); the resolved-alert sweep only covers router
// cards. Mutates and returns `plan`. Fail-soft per row.
const CLOUD_FILE_BUDGET_MS = 150000;
const SETTLE_LOOKAHEAD_MS = 30 * 60 * 1000;
// Same number as uncarded-digest-rows.js UNCARDED_AFTER_DAYS (a test pins them equal): the day the tripwire fires.
const UNCARDED_BACKSTOP_DAYS = 4;
function runCloudFile({
  plan, cap = DISPATCH_CAP, log = () => {}, fileCardFn = fileCard, openLinearTitles = null,
  now = new Date(), budgetMs = CLOUD_FILE_BUDGET_MS, nowMsFn = Date.now,
} = {}) {
  if (!Array.isArray(plan) || !plan.length) return plan || [];
  const { isSettling } = require('./health-first-seen.js');
  // The Mac gate still decides non-visitor rows: young ones read 'watching', as on the Mac.
  const { hold } = computePersistenceGate(plan, {}, now.getTime(), { openTitles: openLinearTitles });
  const held = new Set(hold);
  const startMs = nowMsFn();
  let filed = 0;
  // Visitor-facing rows take the cap first; the stuck-internal backstop below only uses what is left (stable sort).
  const order = [...plan].sort((a, b) => Number(isVisitorFacingRow(b)) - Number(isVisitorFacingRow(a)));
  for (const row of order) {
    if (row.state !== 'needs-card') continue;
    // BRO-8986: an internal row (queue/backlog/autofix health, not owner-held) is the Mac pass's to file, but
    // when the Mac pass is down it sat 5-22 days with no card (the uncarded-rows tripwire listed itself for
    // 22d). Past UNCARDED_BACKSTOP_DAYS the Action files it too, as a plain Todo card (no START-NOW claim). The 72h hold
    // (SHARED_CLOCK_RELEASE_CAP) is already past at 4 days, and it starved this row on the real snapshot, so it is ignored here.
    const stuckInternal = !isVisitorFacingRow(row) && !isOwnerHeldRow(row) && !!row.fromHealth
      && row.firstSeen && (now.getTime() - Date.parse(row.firstSeen)) / 86400000 >= UNCARDED_BACKSTOP_DAYS;
    if (!isVisitorFacingRow(row) && !stuckInternal) { if (held.has(row)) row.state = 'watching'; continue; }
    // Settling is judged a little ahead (the email renders minutes after this runs), and a row with any
    // untrusted member date is shown at once by the email, so it files at once too.
    if (!row.ageUnknown && isSettling(row, row.healthError ? 'error' : 'warn', now.getTime() + SETTLE_LOOKAHEAD_MS)) { row.state = 'watching'; continue; }
    // No card yet; the next run files it. Never 'queued' (that state means a card exists).
    if (filed >= cap) { row.state = 'file-next-run'; log(`[digest-autofix] cloud-file cap ${cap} reached; "${row.title}" left for the next run`); continue; }
    if (nowMsFn() - startMs > budgetMs) { row.state = 'file-next-run'; log(`[digest-autofix] cloud-file budget ${budgetMs}ms spent; "${row.title}" left for the next run`); continue; }
    const res = fileCardFn(row.title, buildCardNotes(row), {
      log, refreshNotesOnReattach: Array.isArray(row.affected), startNow: !stuckInternal, cloudFiled: true, ignoreNumbers: true,
      testId: Array.isArray(row.affected) ? null : (row.testId || null),
    });
    if (res && res.ok) {
      row.taskId = `linear:${res.identifier}`;
      row.linearIdentifier = res.identifier;
      row.wasNew = !res.existing;
      row.state = reattachedLiveState(res) || 'card-filed';
      if (!res.existing) filed++;
    } else {
      row.state = 'card-failed';
      row.wasNew = true;
    }
  }
  return plan;
}

function keepDecisionQueued(queued, autofixRows) {
  // 'info' rows (BRO-5481 receipts) stay too: the renderer shows them as one FYI line.
  const keys = new Set((autofixRows || []).filter(r => r && (r.state === 'decision' || r.state === 'info') && r.conditionKey).map(r => r.conditionKey));
  return (Array.isArray(queued) ? queued : []).filter(q => q && keys.has(q.conditionKey));
}

// BRO-3697: the freshness / stuck rollups are core health-check.js rows, so the
// CI snapshot normally carries them and they reach planAutofix through
// health.warns. The digest still computes both counts locally, and the stuck
// count sees Mac-only signals (worktrees, cmux, headless jobs) CI cannot. Fold
// a local rollup in ONLY when the snapshot lacks a row of that name: never a
// duplicate, and the row name always matches the core row so a card filed from
// it can be verified by check-health-row-absent.js --live.
const ROLLUP_ROW_NAMES = {
  freshness: 'Data freshness: shows missing poster/synopsis/tickets',
  stuck: 'Stuck pipeline items',
  memory: 'Memory sync: saved conflict copies to merge',
};
// BRO-269 (task #689): name WHICH shows are affected so the fix session is not blind.
function freshnessShowDetail(items) {
  const rows = (Array.isArray(items) ? items : []).filter((r) => r && r.id)
    .map((r) => `${r.id}${Array.isArray(r.highTypes) && r.highTypes.length ? ` (${r.highTypes.join(', ')})` : ''}`);
  return rows.length ? ` Shows: ${rows.join('; ')}.` : '';
}

// BRO-7276: 5 of 6 "Stuck pipeline items" cards were filed with only a count
// ("2 pipeline signal(s) ...") and no signal text, so the fix session had
// nothing to act on and closed them; the signals are Mac-only (worktrees,
// cmux, headless jobs) so it could not reproduce them either. Name them.
function stuckSignalDetail(signals) {
  // buildPlanRow cuts every message to 400 chars (~95 are the fixed prefix), so
  // cap each signal to keep ALL of them visible, Mac-only ones (listed last) included.
  const rows = (Array.isArray(signals) ? signals : [])
    .map((s) => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!rows.length) return '';
  const per = Math.max(40, Math.floor(290 / rows.length) - 3);
  return ` Signals: ${rows.map((r) => (r.length > per ? `${r.slice(0, per - 1)}…` : r)).join(' | ')}`;
}

function localRollupIssues({ health, freshnessCount = 0, stuckCount = 0, freshnessItems = [], stuckSignals = [], memoryConflicts = null } = {}) {
  const present = new Set([...(health?.errors || []), ...(health?.warns || [])]
    .filter(Boolean).map((e) => (typeof e === 'string' ? e : e.name)));
  const out = [];
  if (freshnessCount > 0 && !present.has(ROLLUP_ROW_NAMES.freshness)) {
    out.push({ name: ROLLUP_ROW_NAMES.freshness,
      message: `${freshnessCount} open show(s) missing critical data — auto-fill from the standard image/synopsis/ticket pipelines.${freshnessShowDetail(freshnessItems)}` });
  }
  if (stuckCount > 0 && !present.has(ROLLUP_ROW_NAMES.stuck)) {
    out.push({ name: ROLLUP_ROW_NAMES.stuck,
      message: `${stuckCount} pipeline signal(s) flagged possibly-stuck by the overnight digest — investigate and unstick.${stuckSignalDetail(stuckSignals)}` });
  }
  // BRO-8840: a saved memory copy that differs from its memo, or a settle step
  // that failed, is agent work. It used to be listed to the owner with local
  // paths; now it becomes a fix card like the rollups above.
  const memPaths = Array.isArray(memoryConflicts?.openPaths) ? memoryConflicts.openPaths : [];
  if ((memPaths.length || memoryConflicts?.settleError) && !present.has(ROLLUP_ROW_NAMES.memory)) {
    out.push({ name: ROLLUP_ROW_NAMES.memory,
      // Not a health-check row, so the default row-absent check would pass at
      // once; this one reads the Mac's committed report.
      verifyCmd: 'node --test scripts/verify-memory-copies-settled.test.mjs',
      macOnly: 'saved memory copies live in the local Claude memory dir on the Mac',
      message: `Needs a session on the owner's Mac (files live in the local Claude memory dir, not the repo). `
        + (memPaths.length ? `${memPaths.length} saved copy(ies) differ from their memo: ${memPaths.slice(0, 5).join(', ')}. For each, merge any new facts into the memo, then move the copy to _conflicts/_resolved/. ` : '')
        + (memoryConflicts?.settleError ? `The automatic settle step failed: ${memoryConflicts.settleError}. ` : '')
        + 'Verify: cloud-memory/sync-conflicts.json lists none after the next session-stop sync.' });
  }
  return out;
}

module.exports = {
  keepDecisionQueued, localRollupIssues, stuckSignalDetail, ROLLUP_ROW_NAMES,
  isRealSpawnUnderTest,
  planAutofix, runAutofix, runCloudFile, CLOUD_FILE_BUDGET_MS, UNCARDED_BACKSTOP_DAYS, matchOpenTask, buildCardNotes, isRowAcknowledged, DISPATCH_CAP,
  DIGEST_LEDGER_PATH, reconcileDigestOutcomes, reconcileAndAppendDigest, isDispatchResolved, findMyJob, readJsonlLedger, appendJsonlLedger,
  persistenceKey, computePersistenceGate, validFirstSeen, earlierFirstSeen, SHARED_CLOCK_RELEASE_CAP, markTrackedReportOnly, coveredRowTitles, applyPersistenceGate, PERSIST_BEFORE_FILING_HOURS, GATE_SLACK_HOURS, DIGEST_SEEN_PATH,
  fileCard, digestRowConditionKey, isOwnerHeldRow, reattachedLiveState, startNowNotes, START_NOW_REFUSED_RE, isVisitorFacingRow, dispatchDetached, familyDisplayName, rowFamilyKey,
  splitOnShowSuffix, MAX_FOLD_PER_CONDITION, affectedNoun, numberFreeTitle,
};
