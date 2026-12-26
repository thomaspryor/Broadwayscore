#!/usr/bin/env node
/**
 * bsc-prune — close finished Cmux workspaces.
 *
 * A finished session's wrap-up retitles its workspace with a leading ✅
 * (and self-closes; this tool is the manual sweep for sessions that died
 * before doing either). Un-marked workspaces are NEVER closed — idle ones
 * (no running claude_code process) are listed for at-a-glance review.
 *
 * Task #334 (2026-07-22): idle-unmarked workspaces are also cross-referenced
 * against the dispatch ledger (scripts/lib/dispatch-ledger.js) — a workspace
 * bsc-next.js launched that later shows up here with no live claude and no
 * ✅ died silently (the #289 >30min timeout kills a session before its Stop
 * hook can self-mark). That's the missing failure breadcrumb: this sweep
 * records it, and bsc-next.js's deadDispatchGuard refuses a further blind
 * dispatch once a task has 2 recorded deaths. The breadcrumb write is a
 * local jsonl append only — it happens even under --dry-run, since it never
 * touches cmux state (the same reason bsc-conductor's habitual
 * `bsc-prune --dry-run` orientation sweep still captures it).
 *
 * Card #856 (Session-system overhaul S3, 4b): a narrow, owner-approved
 * exception to "un-marked workspaces are NEVER closed" — a 🤖 auto-dispatched
 * (never owner-opened) workspace whose claude process is alive but stuck on
 * an auth-dead screen ("Not logged in") is neither idle (process alive) nor
 * ever going to self-mark ✅, so it would otherwise sit open forever. Two
 * consecutive sightings quarantine it (reported, not closed); the third
 * closes it and pages the owner via the digest. Kill switch:
 * NO_PAYLOAD_REAPER_DISABLED=1. See scripts/lib/no-payload-reaper.js.
 *
 * BRO-2586: a second narrow exception — a 🤖 auto-dispatched workspace that
 * is dead (no claude process at all, the idle-unmarked case above) AND has no
 * dispatch-ledger launch record and no task file ("unmapped" in
 * scripts/lib/zombie-tab-sweep.js) is reclaimed (closed, never re-dispatched)
 * instead of sitting open forever holding a cmux terminal-runtime slot. Tab
 * provenance alone (never owner-opened, never selected, confirmed dead) is
 * the basis — see scripts/lib/prune-dead-autodispatch-tabs.js. Kill switch:
 * RECLAIM_UNMAPPED_DISABLED=1.
 *
 *   bsc-prune            close every ✅-marked workspace, list idle un-marked
 *   bsc-prune --dry-run  show what would close, close nothing
 *   bsc-prune --help, -h show this message, do nothing else
 */

const {
  cmuxAvailable, listWorkspaces, listWorkspacesWithCwd, isDoneTitle, claudeAliveIn, terminalSurfaceAliveIn, checkLiveness, pruneDone,
  closeWorkspace, run: cmuxRun,
} = require('./lib/cmux-workspaces.js');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const dispatchLedger = require('./lib/dispatch-ledger.js');
const { hasAutoDispatchMarker, isCrownTab } = require('./lib/prune-closeable.js');
const { detectDuplicateCrownTabs } = require('./lib/crown-duplicate-detector.js');
// code-review catch (2026-09-07): a bare `path.join(__dirname, '..')`
// resolves to whichever CHECKOUT's copy of this file is executing —
// including a worktree's, since every worktree carries its own copy of
// scripts/. Live Crown tabs always report the bare main checkout as their
// cwd, so running this from a worktree (this repo's own mandatory workflow
// for any tracked code edit) silently zeroed the crown-duplicate report:
// `w.cwd === repoRoot` never matched. Same canonical-root resolver bsc-next.js
// already uses for exactly this reason (BRO-2668).
const { resolveCanonicalRepoRoot } = require('./lib/dispatch-guards.js');
const { MAC_REPO } = require('./lib/repo-root');
const REPO = resolveCanonicalRepoRoot(MAC_REPO, __dirname);
const { isReclaimable } = require('./lib/prune-dead-autodispatch-tabs.js');
const { screenLooksNoPayload, noPayloadReaperTick, QUARANTINE_LIMIT } = require('./lib/no-payload-reaper.js');
const { classifyZombieTabs, REVIVE_CAP_PER_TICK } = require('./lib/zombie-tab-sweep.js');
// BRO-2575: the OS process table is the only liveness signal not read through
// cmux, so it is the only one that still tells the truth when cmux's tag
// registry and terminal surface go quiet together. See
// dispatch-ledger.deadBreadcrumbs' header for the incident and the mechanism.
const { makeSeedProcessProbe } = require('./lib/cmux-launch.js');

const USAGE = `bsc-prune — close finished Cmux workspaces.

Usage:
  bsc-prune            close every ✅-marked workspace, list idle un-marked
  bsc-prune --dry-run  show what would close, close nothing
  bsc-prune --help, -h show this message, do nothing else
`;

// argv + deps are test seams (defaults are the real argv + real cmux calls).
// --help/-h is checked BEFORE any cmux call (2026-07-14 incident class:
// --help must never execute the tool's real action). deps are injectable
// (not just argv) so a test can prove zero cmux calls happen for --help by
// making every dep throw, rather than trusting the guard is still correctly
// placed.
function main(argv = process.argv.slice(2), deps = {}) {
  const {
    cmuxAvailable: cmuxAvailableFn = cmuxAvailable,
    listWorkspaces: listWorkspacesFn = listWorkspaces,
    // Card #1938: only ever called lazily, and only when there is >1 crown
    // candidate in `all` — a no-op sweep (the common case, every 5 min) must
    // not pay for the extra `cmux workspace list --json` call.
    listWorkspacesWithCwd: listWorkspacesWithCwdFn = listWorkspacesWithCwd,
    pruneDone: pruneDoneFn = pruneDone,
    isDoneTitle: isDoneTitleFn = isDoneTitle,
    claudeAliveIn: claudeAliveInFn = claudeAliveIn,
    terminalSurfaceAliveIn: surfaceAliveInFn = terminalSurfaceAliveIn,
    readLedgerEntries: readLedgerEntriesFn = dispatchLedger.readEntries,
    appendLedgerEntry: appendLedgerEntryFn = dispatchLedger.appendEntry,
    parkCard: parkCardFn = parkCard,
    parkLinearCard: parkLinearCardFn = parkLinearCard,
    acquireRunLock: acquireRunLockFn = acquireRunLock,
    releaseRunLock: releaseRunLockFn = releaseRunLock,
    readScreen: readScreenFn = (ref) => cmuxRun(['read-screen', '--workspace', ref]),
    closeWorkspace: closeWorkspaceFn = closeWorkspace,
    loadNoPayloadState: loadNoPayloadStateFn = loadNoPayloadState,
    saveNoPayloadState: saveNoPayloadStateFn = saveNoPayloadState,
    pageNoPayloadClose: pageNoPayloadCloseFn = pageNoPayloadClose,
    // BRO-2575. Built lazily, once per sweep, only when there is actually an
    // idle candidate to test — a no-op sweep (the overwhelming majority, every
    // 5 minutes) must not pay for a full `ps -e` dump.
    makeWrapperAliveProbe: makeWrapperAliveProbeFn = makeSeedProcessProbe,
  } = deps;

  if (hasHelpFlag(argv)) { console.log(USAGE); return; }

  const dryRun = argv.includes('--dry-run');
  if (!cmuxAvailableFn()) {
    console.error('[bsc-prune] cmux CLI not found — is cmux.app installed?');
    process.exit(1);
  }

  // Single-writer lock for REAL sweeps (adversarial review, 2026-08-02): the
  // scheduled 5-min tick can now overlap an owner-run sweep, and two
  // concurrent read-decide-append passes duplicate ledger breadcrumbs and
  // Notion parks. Dry-run sweeps (bsc-conductor orientation) never take the
  // lock — they close nothing and their only write (dead breadcrumbs) is
  // idempotent per ref. Fail-open on lock I/O errors: a broken lock dir must
  // not permanently disable pruning.
  let lockHeld = false;
  if (!dryRun) {
    const acquired = acquireRunLockFn();
    if (acquired === false) { console.log('[bsc-prune] another real sweep is running — skipping this tick.'); return; }
    lockHeld = acquired === true;
  }
  try {
    mainLocked({ dryRun, deps: { listWorkspacesFn, listWorkspacesWithCwdFn, pruneDoneFn, isDoneTitleFn, claudeAliveInFn, surfaceAliveInFn, readLedgerEntriesFn, appendLedgerEntryFn, parkCardFn, parkLinearCardFn, readScreenFn, closeWorkspaceFn, loadNoPayloadStateFn, saveNoPayloadStateFn, pageNoPayloadCloseFn, makeWrapperAliveProbeFn } });
  } finally {
    if (lockHeld) releaseRunLockFn();
  }
}

const LOCK_DIR = path.join(__dirname, '..', 'data', 'audit', 'bsc-prune.lock');
const LOCK_STALE_MS = 4 * 60 * 1000; // < the 5-min tick, so a crashed run self-heals by the next one

// Returns true (acquired), false (fresh lock held elsewhere), or 'error'
// (lock machinery broken — proceed unlocked rather than never pruning).
function acquireRunLock(lockDir = LOCK_DIR, staleMs = LOCK_STALE_MS) {
  try {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'meta.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }));
    return true;
  } catch (e) {
    if (e.code !== 'EEXIST') return 'error';
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(lockDir, 'meta.json'), 'utf8'));
      if (Date.now() - meta.ts < staleMs) return false;
      // Stale: previous run crashed without releasing. Take over.
      fs.writeFileSync(path.join(lockDir, 'meta.json'), JSON.stringify({ pid: process.pid, ts: Date.now() }));
      return true;
    } catch { return 'error'; }
  }
}

function releaseRunLock(lockDir = LOCK_DIR) {
  try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch { /* next run's staleness check recovers */ }
}

function mainLocked({ dryRun, deps }) {
  const { listWorkspacesFn, listWorkspacesWithCwdFn, pruneDoneFn, isDoneTitleFn, claudeAliveInFn, surfaceAliveInFn, readLedgerEntriesFn, appendLedgerEntryFn, parkCardFn, parkLinearCardFn, readScreenFn, closeWorkspaceFn, loadNoPayloadStateFn, saveNoPayloadStateFn, pageNoPayloadCloseFn, makeWrapperAliveProbeFn } = deps;

  const all = listWorkspacesFn();

  // Task #578: journal a per-ref terminal entry for every ✅-marked workspace
  // BEFORE pruneDone closes it. The aggregate {event:'prune', taskId:'sweep'}
  // line below records only a COUNT, so a closed-because-finished workspace
  // was indistinguishable from one the owner closed by hand — and the
  // vanished sweep would have parked its card. Ordering matches
  // failedLaunchEntries' doctrine: terminal first, so a concurrent sweep
  // landing between this write and the close still sees a reconciled ref.
  // Entries are written for ✅ workspaces pruneDone may go on to SKIP (live
  // claude); that is the safe direction — a ✅ workspace must never park.
  //
  // ACCEPTED TRADEOFF (ship-check, Codex): writing before the close means a
  // ✅ workspace that pruneDone skips is marked reconciled for its CURRENT
  // launch. If its ✅ were later removed and work resumed under that same
  // launch, an owner close would not park it. Narrow (requires un-✅-ing a
  // marked-done tab) and self-correcting on the next dispatch, since the
  // terminal check compares against the LAST launch's ts — a re-dispatch
  // makes the ref parkable again. Writing after the close instead would
  // reopen the wider race this ordering exists to prevent: a concurrent
  // sweep seeing a closed, absent, unreconciled ref and parking finished work.
  let entriesBeforePrune;
  try { entriesBeforePrune = readLedgerEntriesFn(); } catch { entriesBeforePrune = []; }
  // BRO-3094: 'prune-closed' above is only an ATTEMPT marker (written before
  // pruneDone decides to skip). Remember who got one so the close that really
  // happened can be journaled as 'prune-close-confirmed' below.
  if (!dryRun) {
    for (const w of all.filter(w => isDoneTitleFn(w.title))) {
      const entry = dispatchLedger.pruneClosedEntry(w, entriesBeforePrune);
      if (!entry) continue;
      try { appendLedgerEntryFn(entry); }
      catch (e) { console.error(`[bsc-prune] WARN prune-closed write failed for ${w.ref} (non-fatal): ${e.message}`); }
    }
  }

  // readLedgerEntries threaded through (Codex adversarial review, 2026-08-03,
  // card #971): pruneDone's own ledger-trust check (isLedgerAutoDispatched)
  // needs the SAME injectable read this file already uses for the
  // prune-closed pre-write above — leaving it defaulted meant a real run read
  // the ledger file twice (harmless but wasteful) and a test injecting a fake
  // readLedgerEntriesFn here silently would NOT reach pruneDone's own check.
  const { closed, skipped, disagreements = [] } = pruneDoneFn({ dryRun, readLedgerEntries: readLedgerEntriesFn });
  if (!dryRun) {
    for (const w of closed) {
      // Resolve from the ledger, not from this tick's attempt: a tab skipped on
      // an earlier tick already has its prune-closed row, so pruneClosedEntry
      // returned null for it now (ship-check: reviewers 1, 3, 4).
      const attempted = dispatchLedger.launchByRef(w.ref, entriesBeforePrune);
      if (!attempted) continue; // not a bsc-next dispatch, nothing to confirm
      try { appendLedgerEntryFn({ event: 'prune-close-confirmed', taskId: attempted.taskId, subject: attempted.subject, workspaceRef: w.ref, title: w.title || null }); }
      catch (e) { console.error(`[bsc-prune] WARN prune-close-confirmed write failed for ${w.ref} (non-fatal): ${e.message}`); }
    }
  }
  if (closed.length) {
    console.log(`${dryRun ? '[dry-run] would close' : 'Closed'} ${closed.length} ✅ workspace(s):`);
    closed.forEach(w => console.log(`  ${w.ref}  ${w.title}`));
  } else {
    console.log('No ✅-marked workspaces to close.');
  }
  if (skipped.length) {
    // Owner rule 2026-08-02: skipped now mixes two hands-off classes — live
    // (mid-turn/selected) tabs AND owner-opened non-🤖 ✅ tabs (even fully
    // dead). Don't claim liveness for all of them; that misled the owner
    // about which tabs were safe to hand-close.
    console.log(`Skipped ${skipped.length} ✅ workspace(s) (mid-turn, selected, or owner-opened — hands-off by design; close by hand if done):`);
    skipped.forEach(w => console.log(`  ${w.ref}  ${w.title}`));
  }
  // Card #564 follow-up: a non-empty disagreements list is direct evidence of
  // the cmux tag/process registry desyncing from the terminal-surface
  // registry in PRODUCTION (#548/#559), not just a hypothetical this fix
  // guards against — worth flagging loudly, not just silently skipping.
  if (disagreements.length) {
    console.log(`\n⚠ Registry desync detected: ${disagreements.length} workspace(s) where claudeAliveIn() said dead but the terminal-surface signal said alive (would have been WRONGLY closed without the #559 fix):`);
    disagreements.forEach(w => console.log(`  ${w.ref}  ${w.title}`));
  }

  // Card #1938 (2026-09-07 incident: 55 concurrent live duplicate Crown
  // successors on the bare checkout, 323% CPU / 22.8GB RAM). Crown tabs are
  // deliberately exempt from every close path in this file (isCrownTab), on
  // the theory that closing an owner-loop tab needs a "periodic
  // owner-approved manual sweep" — but nothing ever said a sweep was
  // overdue, so they piled up silently for ~6 weeks. Report-only: this NEVER
  // closes anything, it just makes the problem loud on every sweep instead
  // of letting it reaccumulate unnoticed. Only pays for the extra
  // `cmux workspace list --json` call when there's more than one crown
  // candidate to begin with — the common case (0-1 crown tabs) is a no-op.
  const crownCandidateCount = all.filter(w => isCrownTab(w.title)).length;
  if (crownCandidateCount > 1) {
    let crownWithCwd = [];
    try { crownWithCwd = listWorkspacesWithCwdFn(); }
    catch (e) { console.error(`[bsc-prune] WARN crown-duplicate cwd lookup failed (non-fatal, report skipped): ${e.message}`); }
    // code-review catch (2026-09-07): parseWorkspacesJson fails safe to []
    // on any malformed/truncated payload — correct for its OTHER caller
    // (selfCloseAfterSuccession, where "can't confirm" must mean "don't
    // close"), but here it would let the report go silently blank on the
    // exact load conditions (cmux socket busy under a real pileup) most
    // likely to produce a genuine duplicate. `all` already proved crown
    // tabs exist via the plain-text listing moments ago — a zero-length
    // JSON listing despite that is a signal worth surfacing, not silence.
    if (!crownWithCwd.length) {
      console.error(`[bsc-prune] WARN crown-duplicate report: 'cmux workspace list --json' returned no usable workspaces despite ${crownCandidateCount} crown tab(s) in the plain-text listing — duplicate report skipped, not confirmed clean`);
    }
    if (crownWithCwd.length) {
      let crownEntries = [];
      try { crownEntries = readLedgerEntriesFn(); } catch { crownEntries = []; }
      const { duplicateGroups } = detectDuplicateCrownTabs({
        workspaces: crownWithCwd, entries: crownEntries, repoRoot: REPO,
        isCrownTab, launchByRef: dispatchLedger.launchByRef,
        checkLivenessFn: checkLiveness, aliveFn: claudeAliveInFn, surfaceAliveFn: surfaceAliveInFn,
      });
      if (duplicateGroups.length) {
        const totalStale = duplicateGroups.reduce((n, g) => n + g.stale.length, 0);
        console.log(`\n👑⚠ ${totalStale} live duplicate Crown-family tab(s) across ${duplicateGroups.length} group(s) on the bare checkout — same mandate, multiple concurrent instances (never auto-closed; owner call, run by hand):`);
        duplicateGroups.forEach(g => {
          console.log(`  keep  ${g.keep.ref}  ${g.keep.title}`);
          g.stale.forEach(s => {
            if (s.selected) console.log(`  stale ${s.ref}  ${s.title}  [SELECTED — not suggesting a close command; close it yourself once you're done here]`);
            else console.log(`  stale ${s.ref}  ${s.title}  ->  CMUX_CLOSE_OK=1 cmux workspace close ${s.ref}`);
          });
        });
      }
    }
  }

  // Journal the sweep (S4-T3) so the morning email can say "Closed N finished
  // tabs" — the owner sees the workspace count drop overnight and otherwise
  // has no record of who closed what. Never fatal: a ledger write failure must
  // not fail a sweep that already did its real work.
  // Skip the write when the sweep was a NO-OP (nothing closed or skipped):
  // the scheduled auto-prune tick (owner escalation 2026-08-02) runs every
  // 5 min, and an unconditional write would add ~288 empty lines/day to the
  // ledger for zero digest value (autonomous-email sums `closed`, so no-op
  // entries contribute nothing).
  if (!dryRun && (closed.length || skipped.length)) {
    try { appendLedgerEntryFn({ event: 'prune', taskId: 'sweep', closed: closed.length, skipped: skipped.length }); }
    catch (e) { console.error(`[bsc-prune] WARN dispatch-ledger prune write failed (non-fatal): ${e.message}`); }
  }

  const closedRefs = new Set(closed.map(w => w.ref));
  // Card #564 follow-up (adversarial ship-check catch): this idle-unmarked
  // listing feeds dispatchLedger.deadBreadcrumbs() below, which writes 'dead'
  // ledger entries that bsc-next's deadDispatchGuard reads — the EXACT same
  // duplicate-dispatch guard checkDeadDispatch feeds. Trusting claudeAliveInFn
  // alone here would reopen the #559/#564 registry-desync false-negative in a
  // fourth call site right next to the three already fixed. Both signals must
  // agree before a workspace counts as dead here too.
  const idleDisagreements = [];
  const cmuxDead = all
    .filter(w => !closedRefs.has(w.ref) && !isDoneTitleFn(w.title))
    .filter(w => {
      const { dead, disagreement } = checkLiveness(w.ref, claudeAliveInFn, surfaceAliveInFn);
      if (disagreement) idleDisagreements.push(w);
      return dead;
    });
  if (idleDisagreements.length) {
    console.log(`\n⚠ Registry desync detected: ${idleDisagreements.length} idle-unmarked workspace(s) where claudeAliveIn() said dead but the terminal-surface signal said alive (would have gotten a WRONG dead-dispatch breadcrumb without the #564 fix):`);
    idleDisagreements.forEach(w => console.log(`  ${w.ref}  ${w.title}`));
  }

  // The ledger is read once here (it was previously read inside the listing
  // below) because the BRO-2575 wrapper cross-check needs each candidate's
  // launch marker BEFORE `idle` is settled. Still gated on there being a
  // candidate at all: the scheduled tick runs every 5 minutes and the great
  // majority are no-ops that must not re-read the whole jsonl (ship-check P2).
  let ledgerEntries = [];
  if (cmuxDead.length) {
    try { ledgerEntries = readLedgerEntriesFn(); } catch { ledgerEntries = []; }
  }

  // BRO-2575 — THIRD SIGNAL. Everything downstream of `idle` treats membership
  // as proof of death: the breadcrumb write, and sweepZombieTabs, which will
  // CLOSE a 🤖 tab (and re-dispatch its task headless) when the task store says
  // pending. So the cross-check has to run here, on the bucket itself, not just
  // at the breadcrumb write — a live session mis-bucketed as idle risks losing
  // its tab, which is strictly worse than a false ledger row.
  //
  // cmux's two liveness signals share a socket and a daemon, so they fail
  // together; the launch wrapper in the OS process table does not. See
  // dispatch-ledger.deadBreadcrumbs' header for the 2026-08-31 incident.
  // The `ps` sample is taken once, and only when there is a candidate to test.
  const wrapperAliveSuppressed = [];
  let idle = cmuxDead;
  if (cmuxDead.length) {
    let isWrapperAlive = null;
    try { isWrapperAlive = makeWrapperAliveProbeFn(); }
    catch (e) { console.error(`[bsc-prune] WARN wrapper-process probe unavailable (${e.message}) — falling back to cmux-only liveness for this sweep`); }
    if (isWrapperAlive) {
      idle = cmuxDead.filter(w => {
        // unreconciledLaunchForRef, not launchByRef: a recycled ref whose old
        // launch was already reconciled (cmux renumber, owner close, prior
        // death) must NOT have that stale launch's still-live wrapper vouch for
        // its new occupant — that would spare a husk from both the breadcrumb
        // and sweepZombieTabs forever. Same ownership rule deadBreadcrumbs uses.
        const launch = dispatchLedger.unreconciledLaunchForRef(w.ref, ledgerEntries);
        // wrapperVouchesAlive owns every fail direction (no launch, a launch
        // predating the `marker` field, a throwing probe, the kill switch) —
        // all of them answer "no positive evidence of life", which leaves the
        // pre-BRO-2575 verdict standing. Shared with bsc-reconcile so the two
        // sweeps can never disagree about what the wrapper proves.
        if (!dispatchLedger.wrapperVouchesAlive(launch, isWrapperAlive)) return true;
        wrapperAliveSuppressed.push({ workspaceRef: w.ref, taskId: launch.taskId, subject: launch.subject, marker: launch.marker, title: w.title });
        return false;
      });
    }
  }
  if (wrapperAliveSuppressed.length) {
    // Never silent: cmux reported BOTH signals dead for a workspace whose
    // wrapper process is demonstrably still running — direct evidence of the
    // registry/surface desync happening in production right now, and the exact
    // shape that buried five live dispatches in one 2ms batch on 2026-08-31.
    console.log(`\n⚠ cmux said dead, the OS process table says ALIVE — ${wrapperAliveSuppressed.length} workspace(s) spared (no dead breadcrumb, no zombie close):`);
    wrapperAliveSuppressed.forEach(s => console.log(`  ${s.workspaceRef}  task #${s.taskId} "${s.subject}" — wrapper ${s.marker} still running`));
  }

  if (idle.length) {
    console.log(`\nDead but un-marked (no claude process at all — NOT closed, review yourself):`);
    idle.forEach(w => {
      const launch = dispatchLedger.launchByRef(w.ref, ledgerEntries);
      const label = launch ? ` — died mid task #${launch.taskId} "${launch.subject}"` : '';
      console.log(`  ${w.ref}  ${w.title}${label}`);
    });

    // Journal the failure breadcrumb (task #334): the ONLY thing this writes
    // is a local jsonl line — it never closes or touches the workspace, so
    // it's safe to record even under --dry-run (bsc-conductor's orientation
    // sweep only ever runs --dry-run, and it should still see this).
    // No isWrapperAlive here: `idle` was already cross-checked above, so every
    // ref reaching this point is dead by all THREE signals. deadBreadcrumbs
    // still accepts the probe for checkDeadDispatch, which builds its idle
    // bucket itself and has no equivalent earlier filter.
    const breadcrumbs = dispatchLedger.deadBreadcrumbs(idle, ledgerEntries);
    if (breadcrumbs.length) {
      breadcrumbs.forEach(b => { try { appendLedgerEntryFn(b); } catch (e) { console.error(`[bsc-prune] WARN dispatch-ledger write failed for ${b.workspaceRef}: ${e.message}`); } });
      console.log(`\nRecorded ${breadcrumbs.length} new dead-dispatch breadcrumb(s) in dispatch-ledger.jsonl:`);
      breadcrumbs.forEach(b => console.log(`  ${b.workspaceRef}  task #${b.taskId} "${b.subject}"`));
    }
  }

  // Zombie-tab sweep (owner escalations 2026-08-02/03 — "tabs stuck not
  // started until I click into them"): cmux sometimes creates a workspace
  // whose surface never attaches to a window (in_window=false), so the
  // launch command never executes. Acts ONLY on the `idle` bucket (dead by
  // BOTH liveness signals) further filtered to 🤖 auto-dispatched tabs, and
  // only when the task store gives a decisive answer: completed/duplicate →
  // corpse (close), pending → never booted (close + re-dispatch headless,
  // where surface attachment cannot bite). in_progress stays with the #883
  // reconciler; unmapped tabs with no task/ledger mapping at all are
  // RECLAIMED (closed, never re-dispatched — see prune-dead-autodispatch-tabs.js:
  // BRO-2586, cmux's terminal-runtime ceiling was throttled by these
  // accumulating with nothing ever allowed to touch them). The idle bucket's
  // dead breadcrumbs above are terminal ledger entries, so these closes can
  // never be mistaken for owner closes by sweepVanished; revival recurrence
  // is capped by an explicit deadAttemptsForTask check inside the sweep (the
  // --headless path never reaches bsc-next's own deadDispatchGuard).
  sweepZombieTabs({
    all, idle, dryRun,
    closeWorkspaceFn, appendLedgerEntryFn, readLedgerEntriesFn, listWorkspacesFn,
    claudeAliveInFn, surfaceAliveInFn,
  });

  // No-payload reaper (card #856, Session-system overhaul S3, 4b): distinct
  // from the idle-unmarked listing above (which only ever catches a DEAD
  // claude process) — this catches an ALIVE 🤖 auto-dispatched workspace
  // stuck on an auth-dead screen ("Not logged in") that will otherwise sit
  // open forever, since it's neither idle nor ever going to self-mark ✅.
  // idle's refs are dead-process by definition and never candidates here.
  //
  // BRO-2575 (ship-check, Codex P1): the wrapper-alive suppressions above LEFT
  // the idle bucket, so without adding them back here they would become
  // no-payload CANDIDATES for the first time — and that reaper closes a tab
  // after 3 consecutive sightings. A workspace we just proved is running its
  // real wrapper process must not become newly eligible for a close path it
  // was never exposed to before this change. (A total read-screen failure
  // happens to read as empty text, which screenLooksNoPayload does not flag,
  // but relying on that accident is exactly the kind of silent coupling this
  // whole issue is about.)
  const idleRefs = new Set([...idle.map(w => w.ref), ...wrapperAliveSuppressed.map(s => s.workspaceRef)]);
  sweepNoPayload({
    all, closedRefs, idleRefs, dryRun,
    isDoneTitleFn, readScreenFn, closeWorkspaceFn,
    loadNoPayloadStateFn, saveNoPayloadStateFn, pageNoPayloadCloseFn,
    readLedgerEntriesFn, appendLedgerEntryFn,
  });

  sweepVanished({ all, dryRun, readLedgerEntriesFn, appendLedgerEntryFn, parkCardFn, parkLinearCardFn, makeWrapperAliveProbeFn });
}

// Machine-local state (never git-tracked — same convention as
// context-budget-nudge.sh's ~/.claude/state/statusline/ files): per-ref
// consecutive no-payload sighting counts, persisted across sweep ticks.
const NO_PAYLOAD_STATE_PATH = path.join(os.homedir(), '.claude', 'state', 'no-payload-reaper.json');

function loadNoPayloadState(p = NO_PAYLOAD_STATE_PATH) {
  try {
    const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; } // missing/corrupt — fail open to "nothing quarantined yet"
}

function saveNoPayloadState(state, p = NO_PAYLOAD_STATE_PATH) {
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(state, null, 2) + '\n');
  } catch (e) { console.error(`[no-payload] WARN state write failed (non-fatal, next tick re-quarantines from 0): ${e.message}`); }
}

// Best-effort digest page when the reaper actually closes a workspace (card
// #856) — a real behavior change from "nothing auto-closes an unmarked tab"
// (feedback_never_close_unmarked_cmux_workspaces.md), so every close must be
// loud and auditable, never silent. Never lets an alerting failure mask the
// close already performed.
function pageNoPayloadClose(observation, launch) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router.js');
    const taskLabel = launch ? ` (task #${launch.taskId} "${launch.subject}")` : '';
    routeAlert({
      conditionKey: `bsc-prune:no-payload-close:${observation.ref}`,
      title: `Closed a no-payload workspace — ${observation.ref}`,
      description: `${observation.title}${taskLabel} sat on an auth-dead screen for ${QUARANTINE_LIMIT + 1} consecutive sweeps with no output, then was closed by bsc-prune's no-payload reaper. If this was real work, re-check claude auth and re-dispatch${launch ? `: node scripts/bsc-next.js --id ${launch.taskId} --force` : ''}.`,
      severity: 'warning',
      disposition: 'digest',
      cooldownHours: 1,
    }).catch(() => {});
  } catch { /* alerting must never block the close already performed */ }
}

// Card #856, 4b. Owner rule 2026-08-02 ("auto-close is limited to 🤖
// auto-dispatched tabs, full stop" — prune-closeable.js's isCloseable)
// governs the candidate filter here too: never the selected tab, never a
// ✅-marked or already-closed-this-sweep ref, never a dead-process ref
// (that's the pre-existing idle-unmarked bucket's job), and never a tab
// without the 🤖 marker — an owner-opened tab is NEVER a candidate,
// regardless of what its screen shows. Kill switch matches the
// DEPLOY_GATE_DISABLED pattern (default OFF — reaper active — until this
// soaks).
function sweepNoPayload({ all, closedRefs, idleRefs, dryRun, isDoneTitleFn, readScreenFn, closeWorkspaceFn, loadNoPayloadStateFn, saveNoPayloadStateFn, pageNoPayloadCloseFn, readLedgerEntriesFn, appendLedgerEntryFn }) {
  if (process.env.NO_PAYLOAD_REAPER_DISABLED === '1') return;

  // …and never a crown (owner-loop) tab, task #1751. This is the THIRD close
  // path in this file — pruneDone's isCloseable and sweepZombieTabs's
  // classifyZombieTabs are the other two, and both got the crown veto first.
  // This one is reached by a DIFFERENT route (screen CONTENTS, not process
  // liveness), so it needs its own check: an owner loop parked at an empty
  // prompt reads exactly like a no-payload husk.
  const candidates = all.filter(w =>
    !closedRefs.has(w.ref) && !idleRefs.has(w.ref) && !isDoneTitleFn(w.title) && !w.selected
    && hasAutoDispatchMarker(w.title) && !isCrownTab(w.title)
  );
  if (!candidates.length) return;

  const observations = candidates.map(w => {
    let screenText = '';
    try { screenText = readScreenFn(w.ref); } catch { /* read failure — never flag on uncertainty */ }
    return { ref: w.ref, title: w.title, noPayload: screenLooksNoPayload(screenText) };
  });

  const priorState = loadNoPayloadStateFn();
  const { toClose, toQuarantine, state } = noPayloadReaperTick(observations, priorState);

  if (toQuarantine.length) {
    console.log(`\n[no-payload] ${toQuarantine.length} 🤖 workspace(s) showing no payload (auth-dead pane), quarantined:`);
    toQuarantine.forEach(o => console.log(`  ${o.ref}  ${o.title}  (sighting ${o.count}/${QUARANTINE_LIMIT})`));
  }

  if (dryRun) {
    if (toClose.length) {
      console.log(`\n[dry-run] would close ${toClose.length} no-payload workspace(s) (${QUARANTINE_LIMIT + 1} consecutive sightings):`);
      toClose.forEach(o => console.log(`  ${o.ref}  ${o.title}`));
    }
    return; // never persist state or touch cmux under --dry-run
  }

  saveNoPayloadStateFn(state);
  if (!toClose.length) return;

  console.log(`\n[no-payload] closing ${toClose.length} workspace(s) that never produced output (${QUARANTINE_LIMIT + 1} consecutive auth-dead sightings):`);
  let ledgerEntries;
  try { ledgerEntries = readLedgerEntriesFn(); } catch { ledgerEntries = []; }
  for (const o of toClose) {
    // Hard safety at the close SITE, not just the candidate filter (reviewer
    // catch, task #1751): the filter above stops crown tabs being observed at
    // all today, but toClose is also fed from `priorState`, and a future
    // refactor or a new observation source could route one here. A crown tab
    // is never closed by this reaper, whatever it looks like on screen.
    if (isCrownTab(o.title)) { console.log(`  ${o.ref}  ${o.title}  — crown tab, left alone`); continue; }
    console.log(`  ${o.ref}  ${o.title}`);
    try { closeWorkspaceFn(o.ref); } catch (e) { console.error(`[no-payload] WARN close failed for ${o.ref}: ${e.message}`); }
    const launch = dispatchLedger.launchByRef(o.ref, ledgerEntries);
    try { appendLedgerEntryFn({ event: 'dead', taskId: (launch && launch.taskId) || 'unknown', workspaceRef: o.ref, reason: 'no-payload' }); }
    catch (e) { console.error(`[no-payload] WARN ledger write failed for ${o.ref}: ${e.message}`); }
    pageNoPayloadCloseFn(o, launch);
  }
}

// Zombie-tab sweep I/O half (decision logic lives in lib/zombie-tab-sweep.js).
// Kill switch: ZOMBIE_TAB_SWEEP_DISABLED=1 (DEPLOY_GATE_DISABLED pattern).
const ZOMBIE_TASKS_DIR = path.join(os.homedir(), '.claude', 'tasks', process.env.CLAUDE_CODE_TASK_LIST_ID || 'broadwayscore');

// Live dir first, archive/ fallback — completed tasks get archived (task
// #854), and without the fallback an archived-completed corpse would read as
// "unmapped" and sit in the sidebar forever (Codex catch).
function taskStatusById(taskId, dir = ZOMBIE_TASKS_DIR) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, `${taskId}.json`), 'utf8')).status || null; }
  catch { /* fall through to archive */ }
  const { readArchivedTask } = require('./lib/task-store-archive.js');
  const archived = readArchivedTask(dir, taskId);
  return (archived && archived.status) || null;
}

// BRO-5712: sync Linear lookup for the zombie sweep, only ever called for a dead tab whose
// local task is still pending (rare). One `linear-brain get`; a failure is {error}, which the
// sweep treats as unverified (reported, not revived).
// Capped per sweep: each call can wait 20s and the prune lock goes stale at 4 minutes; past the cap
// the answer is {error}, so the tab is reported rather than revived.
const LINEAR_LOOKUP_CAP_PER_SWEEP = 5;
function makeLinearStateByKeySync(exec = (...a) => require('child_process').execFileSync(...a)) {
  let calls = 0;
  return (key) => {
    if (++calls > LINEAR_LOOKUP_CAP_PER_SWEEP) return { error: 'linear lookup cap reached this sweep' };
    try {
      const out = exec(process.execPath, [path.join(__dirname, 'linear-brain.js'), 'get', key], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] });
      const j = JSON.parse(out.slice(out.indexOf('{')));
      return j && j.state ? { type: j.state.type, name: j.state.name } : { error: 'no state in linear-brain get output' };
    } catch (e) {
      // Exit 2 is NOT "issue missing": linear-brain get also exits 2 on auth/network/API errors, so
      // every failure is {error} (the sweep reports the tab instead of reviving it).
      return { error: e.message || String(e) };
    }
  };
}

function sweepZombieTabs({ all, idle, dryRun, closeWorkspaceFn, appendLedgerEntryFn, readLedgerEntriesFn, listWorkspacesFn = listWorkspaces, claudeAliveInFn = claudeAliveIn, surfaceAliveInFn = terminalSurfaceAliveIn, taskStatusByIdFn = taskStatusById, redispatchFn = redispatchHeadless, pageFn = pageZombieSweep, linearStateByKeyFn = makeLinearStateByKeySync() }) {
  if (process.env.ZOMBIE_TAB_SWEEP_DISABLED === '1') return;

  const idleRefs = new Set(idle.map(w => w.ref));
  const deadAutoTabs = idle.filter(w => hasAutoDispatchMarker(w.title));
  if (!deadAutoTabs.length) return;

  // Ship-check catch (Codex adversarial review, BRO-2586): a ledger-read
  // failure already fell back to entries=[] for classifyZombieTabs, which
  // pre-existing corpses/revive treat as "no launch found for anyone" — safe,
  // because that just means MORE tabs land in report/'unmapped' (harmless,
  // reported not closed). The new reclaim path below turns that same failure
  // mode destructive (mass-closes 'unmapped' tabs instead of mass-reporting
  // them) unless it explicitly fails closed on a bad read — reclaimActive
  // below is gated on ledgerReadOk staying true.
  let entries;
  let ledgerReadOk = true;
  try { entries = readLedgerEntriesFn(); } catch { entries = []; ledgerReadOk = false; }
  // dispatchLedger.launchByRef is last-match (card #960) — cmux recycles
  // workspace refs across restarts, so first-match could close/redispatch
  // the wrong, long-gone task's tab.
  const { corpses, revive, report } = classifyZombieTabs({
    deadAutoTabs,
    liveWorkspaces: all.filter(w => !idleRefs.has(w.ref)),
    launchByRef: (ref) => dispatchLedger.launchByRef(ref, entries),
    taskStatusById: taskStatusByIdFn,
    hasAutoDispatchMarker,
    linearStateByKey: linearStateByKeyFn,
  });

  // BRO-2586: 'unmapped' report entries (no ledger launch record, no task
  // file) are the case that accumulates — classifyZombieTabs is right to
  // decline them (no task-STATUS evidence), but tab PROVENANCE is a separate,
  // sufficient question (prune-dead-autodispatch-tabs.js's isReclaimable):
  // never owner-opened (🤖 is never stamped on an owner tab), never selected,
  // never a crown tab, and confirmed dead — already guaranteed for every
  // 'unmapped' entry by classifyZombieTabs's own upstream filtering (it never
  // reports a selected/crown/non-🤖 tab), so the split here is just a name
  // filter. The real safety check is the FRESH re-list immediately before
  // close, below — RECLAIM_UNMAPPED_DISABLED=1 kill switch, same convention
  // as ZOMBIE_TAB_SWEEP_DISABLED / NO_PAYLOAD_REAPER_DISABLED.
  const reclaimCandidates = report.filter(r => r.reason === 'unmapped');
  const stillReported = report.filter(r => r.reason !== 'unmapped');
  const reclaimDisabled = process.env.RECLAIM_UNMAPPED_DISABLED === '1';

  if (stillReported.length) {
    console.log(`\n[zombie-sweep] ${stillReported.length} dead 🤖 tab(s) left alone (${stillReported.map(r => `${r.ref} ${r.reason}`).join(', ')})`);
  }
  if (reclaimCandidates.length && reclaimDisabled) {
    console.log(`\n[zombie-sweep] ${reclaimCandidates.length} unmapped dead 🤖 tab(s) eligible to reclaim but RECLAIM_UNMAPPED_DISABLED=1 (${reclaimCandidates.map(r => r.ref).join(', ')})`);
  }
  if (reclaimCandidates.length && !reclaimDisabled && !ledgerReadOk) {
    console.log(`\n[zombie-sweep] ${reclaimCandidates.length} unmapped dead 🤖 tab(s) left alone this tick — ledger read failed, reclaim fails closed on uncertainty (${reclaimCandidates.map(r => r.ref).join(', ')})`);
  }
  const reclaimActive = reclaimCandidates.length && !reclaimDisabled && ledgerReadOk;

  if (!corpses.length && !revive.length && !reclaimActive) return;

  // Recurrence guard BEFORE the fan-out cap (ship-check catch: a guarded
  // task in a cap slot starved a revivable one for a tick). The guard must
  // live HERE: bsc-next's --headless branch returns before its own
  // deadDispatchGuard ever runs (second-opinion catch — the guard is only
  // wired into the cmux dispatch path). The idle bucket wrote this tick's
  // 'dead' breadcrumbs before this point, so the fresh count already
  // includes this death: a tab that zombies twice stops being revived.
  const freshEntries = entriesAfterBreadcrumbs(readLedgerEntriesFn, entries);
  const guarded = [];
  const revivable = [];
  for (const r of revive) {
    // Card #1233: this path bypasses bsc-next's deadDispatchGuard entirely
    // (headless dispatch never reaches it — see the comment above), so it
    // needs its own correct infra-vs-substantive cap, not just a count of
    // every dead-class entry.
    const cap = dispatchLedger.dispatchCapDecision(r.taskId, freshEntries);
    (cap.blocked ? guarded : revivable).push({
      ...r,
      deaths: cap.reason === 'infra' ? cap.infra.length : cap.substantive.length,
      reason: cap.reason,
    });
  }
  const toRevive = revivable.slice(0, REVIVE_CAP_PER_TICK);
  const deferred = revivable.slice(REVIVE_CAP_PER_TICK);

  if (dryRun) {
    corpses.forEach(c => console.log(`[dry-run][zombie-sweep] would close corpse ${c.ref} "${c.title}" (${c.reason})`));
    guarded.forEach(g => console.log(`[dry-run][zombie-sweep] would close guarded husk ${g.ref} task #${g.taskId} (${g.reason === 'infra' ? `failed to boot ${g.deaths}x in a row` : `died ${g.deaths}x`}, no re-dispatch)`));
    toRevive.forEach(r => console.log(`[dry-run][zombie-sweep] would close + re-dispatch headless ${r.ref} task #${r.taskId}`));
    if (reclaimActive) reclaimCandidates.forEach(r => console.log(`[dry-run][zombie-sweep] would reclaim unmapped dead 🤖 tab ${r.ref} "${r.title}" (no ledger/task mapping)`));
    return;
  }

  for (const c of corpses) {
    console.log(`[zombie-sweep] closing corpse ${c.ref} "${c.title}" (${c.reason})`);
    try { closeWorkspaceFn(c.ref); } catch (e) { console.error(`[zombie-sweep] WARN close failed for ${c.ref}: ${e.message}`); continue; }
    try { appendLedgerEntryFn({ event: 'prune-closed', taskId: c.taskId || 'unknown', subject: c.subject || null, title: c.title, workspaceRef: c.ref, reason: `zombie-${c.reason}` }); }
    catch (e) { console.error(`[zombie-sweep] WARN ledger write failed for ${c.ref}: ${e.message}`); }
  }

  const guardedClosed = [];
  for (const g of guarded) {
    console.log(`[zombie-sweep] task #${g.taskId} has ${g.reason === 'infra' ? `failed to boot ${g.deaths}x in a row` : `died ${g.deaths}x`} — closing husk ${g.ref} but NOT re-dispatching (deadDispatchGuard threshold); paged to digest`);
    try { closeWorkspaceFn(g.ref); } catch (e) { console.error(`[zombie-sweep] WARN close failed for ${g.ref}: ${e.message}`); continue; }
    guardedClosed.push(g);
  }

  const revived = [];
  for (const r of toRevive) {
    console.log(`[zombie-sweep] never-booted launch ${r.ref} task #${r.taskId} — closing husk and re-dispatching headless`);
    // Close must succeed BEFORE the re-dispatch: a transient close failure
    // with a dispatch anyway runs the task twice concurrently (QA + Codex
    // catch — the exact failure class this feature routes around).
    try { closeWorkspaceFn(r.ref); }
    catch (e) { console.error(`[zombie-sweep] WARN close failed for ${r.ref} — NOT re-dispatching this tick: ${e.message}`); continue; }
    redispatchFn(r.taskId);
    revived.push(r);
  }
  if (deferred.length) console.log(`[zombie-sweep] ${deferred.length} more never-booted tab(s) deferred to the next tick (per-tick cap)`);

  // Reclaim unmapped dead 🤖 tabs (BRO-2586). This is the ONE close path in
  // this file with zero task-status evidence (no ledger launch record, or a
  // launch record whose task file/status is unresolvable), so unlike
  // corpses/guarded/revive above it gets a genuine TOCTOU re-list AND a fresh
  // two-signal liveness re-probe (cmux-workspaces.js checkLiveness — the same
  // claudeAliveIn + terminalSurfaceAliveIn pair the `idle` bucket itself was
  // built from) right before the destructive call, using FRESH title/
  // selected/liveness — not the classify-time snapshot, which by
  // construction already reads reclaimable-except-liveness for every
  // candidate here (ship-check catch, Codex adversarial review: hardcoding
  // hasLiveClaude:false at close time would prove nothing about the window
  // between classification and this loop, the exact TOCTOU gap this re-check
  // exists to close). Never re-dispatched: there is no known task to revive,
  // only a dead husk to free the cmux slot from.
  const reclaimed = [];
  if (reclaimActive) {
    for (const r of reclaimCandidates) {
      let fresh;
      try { fresh = listWorkspacesFn().find(x => x.ref === r.ref); }
      catch (e) { console.error(`[zombie-sweep] WARN re-list failed for ${r.ref}, skipping reclaim this tick: ${e.message}`); continue; }
      if (!fresh) {
        console.log(`[zombie-sweep] ${r.ref} no longer reclaimable at close time (already gone) — left alone`);
        continue;
      }
      const { dead: freshDead } = checkLiveness(fresh.ref, claudeAliveInFn, surfaceAliveInFn);
      if (!isReclaimable({ title: fresh.title, selected: fresh.selected, hasLiveClaude: !freshDead, isAutoDispatched: hasAutoDispatchMarker(fresh.title) })) {
        console.log(`[zombie-sweep] ${r.ref} no longer reclaimable at close time (selected, renamed, or a live claude process now) — left alone`);
        continue;
      }
      console.log(`[zombie-sweep] reclaiming unmapped dead 🤖 tab ${r.ref} "${r.title}" (no ledger/task mapping)`);
      try { closeWorkspaceFn(r.ref); } catch (e) { console.error(`[zombie-sweep] WARN close failed for ${r.ref}: ${e.message}`); continue; }
      try { appendLedgerEntryFn({ event: 'prune-closed', taskId: r.taskId || 'unknown', subject: r.subject || null, title: r.title, workspaceRef: r.ref, reason: `zombie-${r.reason}` }); }
      catch (e) { console.error(`[zombie-sweep] WARN ledger write failed for ${r.ref}: ${e.message}`); }
      reclaimed.push(r);
    }
  }

  pageFn({ corpses, revive: revived, guarded: guardedClosed, reclaimed });
}

// Fresh entries so the death count includes THIS tick's idle-bucket
// breadcrumbs; falls back to the sweep's earlier snapshot on read failure.
function entriesAfterBreadcrumbs(readLedgerEntriesFn, snapshot) {
  try { return readLedgerEntriesFn(); } catch { return snapshot; }
}

// Fire-and-forget: the sweep runs under the 4-min-stale run lock, so a
// synchronous wait here (2 revives x 120s worst case, second-opinion catch)
// could outlive the lock and let the next tick start a concurrent sweep.
// bsc-next --headless hands off to bsc-runner and exits on its own; output
// goes to a per-task log under data/audit/headless-logs/ for the audit trail.
function redispatchHeadless(taskId) {
  const { spawn } = require('child_process');
  const logDir = path.join(__dirname, '..', 'data', 'audit', 'headless-logs');
  let out = 'ignore';
  try { fs.mkdirSync(logDir, { recursive: true }); out = fs.openSync(path.join(logDir, `zombie-redispatch-${taskId}.log`), 'a'); } catch { /* log loss never blocks the dispatch */ }
  const child = spawn('node', [path.join(__dirname, 'bsc-next.js'), '--id', String(taskId), '--headless'], { detached: true, stdio: ['ignore', out, out] });
  child.on('error', (e) => console.error(`[zombie-sweep] re-dispatch #${taskId} spawn error: ${e.message} — task stays pending, surfaces via bsc-next --list`));
  child.unref();
  if (out !== 'ignore') { try { fs.closeSync(out); } catch { /* child holds its own fd */ } }
  console.log(`[zombie-sweep] re-dispatch #${taskId} spawned detached (log: data/audit/headless-logs/zombie-redispatch-${taskId}.log)`);
}

// Digest page — every auto-close of an unmarked tab must be loud and
// auditable, same doctrine as pageNoPayloadClose. Per-event conditionKeys
// (matching that sibling), NOT one static key: a static key's 1h cooldown
// would silently swallow the second batch of closes during exactly the
// mass-outage scenario this sweep exists for (second-opinion catch). The
// taskId is in the key because cmux recycles refs — a recycled ref's fresh
// incident within the cooldown must not be swallowed either (Codex catch).
function pageZombieSweep({ corpses, revive, guarded = [], reclaimed = [] }) {
  try {
    const { routeAlert } = require('./lib/owner-alert-router.js');
    const events = [
      ...corpses.map(c => ({ ref: c.ref, taskId: c.taskId, severity: 'info', line: `closed corpse ${c.ref} "${c.title}" (${c.reason})` })),
      ...revive.map(r => ({ ref: r.ref, taskId: r.taskId, severity: 'info', line: `closed never-booted ${r.ref}, re-dispatched task #${r.taskId} headless` })),
      // Guard-threshold closes are the one bucket that NEEDS a human — a
      // task that keeps dying with no more automatic retries (QA catch:
      // these were console-only before). Warning severity, not info.
      ...guarded.map(g => ({ ref: g.ref, taskId: g.taskId, severity: 'warning', line: `closed ${g.ref} for task #${g.taskId} which has ${g.reason === 'infra' ? `failed to boot ${g.deaths}x in a row (cmux itself looks wedged)` : `died ${g.deaths}x`} — automatic revival stopped (deadDispatchGuard threshold). Investigate, then re-dispatch with: node scripts/bsc-next.js --id ${g.taskId} --force` })),
      // Reclaimed 'unmapped' tabs (BRO-2586) are the LOWEST-evidence close
      // path here — no ledger launch record, no task file, so warning
      // severity even though nothing failed: if this ever closes a tab whose
      // real task was in-progress with a lost ledger write, this line is the
      // only place that surfaces it (no re-dispatch happens for these).
      ...reclaimed.map(r => ({ ref: r.ref, taskId: r.taskId, severity: 'warning', line: `closed ${r.ref} "${r.title}" — dead 🤖 tab with no dispatch-ledger record and no task file (RECLAIM_UNMAPPED_DISABLED=1 to disable). If a real task was in progress here, its ledger entry never got written; it will need re-dispatching by hand.` })),
    ];
    for (const e of events) {
      routeAlert({
        conditionKey: `bsc-prune:zombie-sweep:${e.ref}:${e.taskId || 'unknown'}`,
        title: `Zombie-tab sweep closed ${e.ref}`,
        description: e.line,
        severity: e.severity,
        disposition: 'digest',
        cooldownHours: 1,
      }).catch(() => {});
    }
  } catch { /* alerting must never block the sweep */ }
}

// Task #578: reconcile launches whose workspace the owner CLOSED. Split out
// of main() so the epoch/park rules are testable without a live cmux.
function sweepVanished({ all, dryRun, readLedgerEntriesFn, appendLedgerEntryFn, parkCardFn, parkLinearCardFn, makeWrapperAliveProbeFn = makeSeedProcessProbe, now = Date.now() }) {
  let entries;
  try { entries = readLedgerEntriesFn(); } catch { entries = []; }

  // BRO-2649 — THIRD SIGNAL, extended to the vanished path. A cmux blackout
  // (see deadBreadcrumbs' header, 2026-08-31) doesn't just make live
  // workspaces read as dead — it can drop them out of the live listing
  // entirely, which is vanishedBreadcrumbs' own trigger condition. Built once
  // per sweep, same lazy "only pay for `ps -e` when there's ledger history to
  // cross-check" rule the dead-path probe above already follows.
  let isWrapperAlive = null;
  try { isWrapperAlive = makeWrapperAliveProbeFn(); }
  catch (e) { console.error(`[bsc-prune] WARN wrapper-process probe unavailable (${e.message}) — falling back to cmux-only liveness for the vanished sweep`); }

  // First run on a machine records the epoch and parks nothing: every launch
  // already in the ledger predates it. Without this the first sweep would
  // park ~150 historical cards, most of which closed because they finished.
  let epochTs = dispatchLedger.vanishEpoch(entries);
  if (!epochTs) {
    if (dryRun) {
      console.log('\n[vanished] no epoch recorded yet — first non-dry-run sweep will set it and park nothing.');
      return;
    }
    try {
      const stamped = appendLedgerEntryFn(dispatchLedger.vanishEpochEntry());
      epochTs = stamped && stamped.ts;
      console.log(`\n[vanished] recorded tab-close epoch ${epochTs} — only launches after this can park.`);
    } catch (e) {
      console.error(`[bsc-prune] WARN vanish-epoch write failed (non-fatal): ${e.message}`);
      return;
    }
    entries = entries.concat([{ event: 'vanish-epoch', ts: epochTs, taskId: 'epoch' }]);
  }

  const liveRefs = new Set(all.map(w => w.ref));
  const vanishedWrapperAliveSuppressed = [];
  const candidates = dispatchLedger.vanishedBreadcrumbs(liveRefs, entries, {
    epochTs, now, isWrapperAlive,
    onSuppressed: s => vanishedWrapperAliveSuppressed.push(s),
  });
  if (vanishedWrapperAliveSuppressed.length) {
    // Never silent, same doctrine as the dead-path block above: cmux's live
    // listing omitted this ref, but its wrapper process is demonstrably still
    // running — direct evidence of a blackout, not an owner close.
    console.log(`\n⚠ cmux's live listing omitted a workspace whose wrapper is ALIVE — ${vanishedWrapperAliveSuppressed.length} spared (no vanished breadcrumb, no park):`);
    vanishedWrapperAliveSuppressed.forEach(s => console.log(`  ${s.workspaceRef}  task #${s.taskId} "${s.subject}" — wrapper ${s.marker} still running`));
  }
  if (!candidates.length) return;

  // Task #883: a cmux restart renumbers every open workspace ref at once, so
  // "not in the current listing" cannot by itself tell a renumbering apart
  // from the owner closing every one of those tabs by hand in the same
  // 5-minute tick (owner report 2026-08-03 — #853 was parked this way and
  // needed --force). First defense: the SAME session is often still listed,
  // just under a new ref — find it by title and remap instead of parking.
  const claimedRefs = new Set();
  const renumbered = [];
  const unmatched = [];
  for (const v of candidates) {
    const match = dispatchLedger.findRenumberedWorkspace(v, all, claimedRefs);
    if (match) { claimedRefs.add(match.ref); renumbered.push({ v, match }); }
    else unmatched.push(v);
  }

  if (renumbered.length) {
    console.log(`\nRenumbered (cmux restart, same session under a new ref) — remapping ${renumbered.length}, not parking:`);
    for (const { v, match } of renumbered) {
      console.log(`  ${v.workspaceRef} → ${match.ref}  task #${v.taskId} "${v.subject}"`);
      if (dryRun) continue;
      // Carry forward model/verifyCmd/verifyReason from the ORIGINAL launch
      // (ship-check catch, 2026-08-03) — vanishedBreadcrumbs' candidate
      // shape drops those fields, and without them the nightly acceptance
      // recheck silently treats a remapped card as unverifiable. Card #960:
      // launchByRef is last-match, and `entries` hasn't gained a newer launch
      // for this ref since vanishedBreadcrumbs computed `v` (also last-match)
      // above, so this resolves to the SAME launch record `v` came from —
      // not some earlier, recycled-ref occupant of v.workspaceRef.
      const orig = dispatchLedger.launchByRef(v.workspaceRef, entries);
      const [oldTerminal, newLaunch] = dispatchLedger.remapEntries({
        taskId: v.taskId, subject: v.subject, oldRef: v.workspaceRef, newRef: match.ref,
        notionId: v.notionId || null,
        model: (orig && orig.model) || null,
        verifyCmd: (orig && orig.verifyCmd) || null,
        verifyReason: (orig && orig.verifyReason) || null,
        // BRO-2575: same session, new ref — its wrapper process is unchanged,
        // so the marker must survive the renumber or the remapped ref silently
        // drops back to the cmux-only verdict.
        marker: (orig && orig.marker) || null,
      });
      // Old ref's terminal entry FIRST (see remapEntries' header comment for
      // why order matters here, same as failedLaunchEntries above).
      try { appendLedgerEntryFn(oldTerminal); appendLedgerEntryFn(newLaunch); }
      catch (e) { console.error(`[bsc-prune] WARN remap write failed for ${v.workspaceRef}→${match.ref}: ${e.message}`); }
    }
  }

  if (!unmatched.length) return;

  // Second defense: even with no title hit (a mid-render surface at the
  // exact sweep moment, a manual rename), a large fraction of currently-
  // tracked launches vanishing in the SAME sweep is a renumbering event
  // still stabilizing, never that many individual owner closes landing in
  // one 5-minute tick. Ratio uses the ORIGINAL candidate count (not the
  // post-remap remainder) — that's the true churn magnitude for this sweep.
  const totalOpen = dispatchLedger.openWorkspaceLaunchCount(entries, { epochTs, now });
  if (dispatchLedger.looksLikeRestart(candidates.length, totalOpen)) {
    // Bounded hold (ship-check P0 catch, 2026-08-03): a GENUINE mass-close
    // (the owner closes 3+ tabs in one pass, none renumbered) never shrinks
    // this ratio on its own — without a cap this branch would withhold
    // parking on every future sweep forever, regressing #578 for exactly
    // the cards it exists to park. "sameIncident" (any overlap with the
    // LAST hold's recorded refs) is what lets a fresh, unrelated restart
    // start its own 15-min clock instead of inheriting a stale timestamp
    // from an incident that resolved days ago; the hold entry is written
    // only ONCE per incident (age is measured from first detection, not
    // re-stamped every tick, or it would never expire).
    const unmatchedRefs = unmatched.map(v => v.workspaceRef);
    const hold = dispatchLedger.lastRestartHold(entries);
    const sameIncident = !!(hold && Array.isArray(hold.refs) && hold.refs.some(r => unmatchedRefs.includes(r)));
    const holdAgeMs = sameIncident && hold.ts ? Date.now() - Date.parse(hold.ts) : 0;
    if (!sameIncident || holdAgeMs < dispatchLedger.RESTART_HOLD_MAX_MS) {
      if (!sameIncident && !dryRun) {
        try { appendLedgerEntryFn(dispatchLedger.restartHoldEntry(unmatchedRefs)); }
        catch (e) { console.error(`[bsc-prune] WARN restart-hold write failed (non-fatal): ${e.message}`); }
      }
      console.log(`\n[vanished] ${candidates.length}/${totalOpen} tracked tab(s) vanished in one sweep — looks like a cmux restart, not ${candidates.length} individual closes. Holding off on parking ${unmatched.length} unmatched card(s) this tick (up to ${Math.round(dispatchLedger.RESTART_HOLD_MAX_MS / 60000)}min); will re-check next sweep.`);
      return;
    }
    console.log(`\n[vanished] restart-hold window (${Math.round(holdAgeMs / 60000)}min) elapsed with no resolution — proceeding to park ${unmatched.length} card(s) despite the mass-vanish ratio (likely a genuine mass-close, not a restart).`);
  }

  const vanished = unmatched;
  console.log(`\nClosed by you — parking ${vanished.length} card(s) so nothing re-dispatches them:`);
  vanished.forEach(v => console.log(`  ${v.workspaceRef}  task #${v.taskId} "${v.subject}"`));
  if (dryRun) { console.log('  [dry-run] no ledger write, no Notion update'); return; }

  for (const v of vanished) {
    // Re-read and re-validate immediately before the append (ship-check P0,
    // Codex). The candidate list above is a SNAPSHOT: between computing it and
    // appending, bsc-next can dispatch this same task and append its own
    // 'launch'. Our stale 'vanished' would then land AFTER that launch, and
    // parkedTasks() — which replays in file order — would park a workspace the
    // owner is actively working in. Re-deriving from fresh entries and keeping
    // only refs that are still candidates closes the window to the width of a
    // single appendFileSync. Also makes two concurrent prune runs idempotent:
    // the second sees the first's 'vanished' as a terminal entry and drops it.
    let stillVanished;
    try {
      const fresh = readLedgerEntriesFn();
      // isWrapperAlive, no onSuppressed: this call re-validates ONE already-
      // decided candidate against a fresh read, it does not need its own
      // suppression report — passing onSuppressed here would re-log every
      // OTHER still-alive ref in `fresh` once per iteration of this loop
      // (second-opinion review catch, BRO-2649).
      stillVanished = dispatchLedger
        .vanishedBreadcrumbs(liveRefs, fresh, { epochTs, now, isWrapperAlive })
        .some(f => f.workspaceRef === v.workspaceRef);
    } catch (e) {
      console.error(`[bsc-prune] WARN re-validate failed for ${v.workspaceRef}, skipping park: ${e.message}`);
      continue; // fail closed — never park on a stale read
    }
    if (!stillVanished) {
      console.log(`  ${v.workspaceRef} re-dispatched or already reconciled since the scan — not parking`);
      continue;
    }
    // Ledger first: the park must hold even if Notion is unreachable. The
    // ledger is what bsc-next actually gates on; the Notion status is the
    // owner-visible mirror of it.
    try { appendLedgerEntryFn(v); }
    catch (e) { console.error(`[bsc-prune] WARN vanished write failed for ${v.workspaceRef}: ${e.message}`); continue; }
    if (v.notionId) {
      try { parkCardFn(v); }
      catch (e) { console.error(`[bsc-prune] WARN Notion park failed for #${v.taskId} (ledger park still holds): ${e.message}`); }
    } else if (v.linearId) {
      // BRO-3431: a Linear-dispatched task has no notionId, but its 'launch'
      // ledger entry carries linearId (vanishedBreadcrumbs copies it through)
      // — without this branch the Linear issue stayed "In Progress" forever
      // with no comment explaining why, even though the ledger park above
      // already stops bsc-next from redispatching it.
      try { parkLinearCardFn(v); }
      catch (e) { console.error(`[bsc-prune] WARN Linear park failed for ${v.linearId} (ledger park still holds): ${e.message}`); }
    }
  }
  console.log(`\nTo resume any of them: node scripts/bsc-next.js --id <task#> --force`);
}

// Notion side-effect lives HERE, in the caller, never in the ledger lib —
// every other decision in this subsystem is a pure function with its I/O in
// bsc-prune/bsc-next (checkDeadDispatch returns breadcrumbs, main() appends).
// --outcome PREPENDS (notion-brain.js:691); --notes would overwrite the whole
// card body, and --note is silently dropped.
function parkCard(vanished) {
  const { spawnSync } = require('child_process');
  // The `## Parked <date>` header is a machine-parsed contract — stuck-work.js
  // keys its pausedParked bucket on it. Always build it via park-marker.js.
  const { formatParkOutcome } = require('./lib/park-marker.js');
  const res = spawnSync('node', [
    `${__dirname}/notion-brain.js`, 'update', vanished.notionId,
    '--status', 'Paused',
    '--outcome', formatParkOutcome({ dateStr: new Date().toISOString().slice(0, 10), workspaceRef: vanished.workspaceRef, taskId: vanished.taskId }),
  ], { encoding: 'utf8', timeout: 60_000 });
  if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'notion-brain update failed').trim().split('\n').slice(-1)[0]);
}

// Linear side-effect for a vanished Linear-dispatched task (BRO-3431). Not a
// straight reuse of parkCard()/formatParkOutcome(): this is a
// vanished-tab park, not a paused session, so it deliberately uses plain
// Backlog (a pause report lands in Paused when the team has that state, BRO-2857), and formatParkOutcome()'s
// resume command hardcodes bsc-next.js's `--id <notion-numeric-id>` syntax,
// which is wrong for a Linear id ("linear:BRO-123") — the real resume path is
// linear-next.js --id <BRO-N> --force. `--comment`, not `--state Done` gate
// territory: this only ever MOVES OUT of a completed-type state (or leaves it
// in Backlog), so linear-brain.js's done-evidence gate (state IN, not out)
// never applies here.
function parkLinearCard(vanished) {
  const { spawnSync } = require('child_process');
  const identifier = String(vanished.linearId).replace(/^linear:/, '');
  const dateStr = new Date().toISOString().slice(0, 10);
  const comment = `Parked ${dateStr}: its cmux tab (${vanished.workspaceRef}) vanished — treating as closed-by-you so nothing re-dispatches it. `
    + `Resume with: node scripts/linear-next.js --id ${identifier} --force`;
  const res = spawnSync('node', [
    `${__dirname}/linear-brain.js`, 'update', identifier,
    '--state', 'Backlog',
    '--comment', comment,
  ], { encoding: 'utf8', timeout: 60_000 });
  if (res.status !== 0) throw new Error((res.stderr || res.stdout || 'linear-brain update failed').trim().split('\n').slice(-1)[0]);
}

if (require.main === module) main();

module.exports = { main, USAGE, sweepVanished, parkCard, parkLinearCard, acquireRunLock, releaseRunLock, sweepNoPayload, loadNoPayloadState, saveNoPayloadState, pageNoPayloadClose, NO_PAYLOAD_STATE_PATH, sweepZombieTabs, taskStatusById, makeLinearStateByKeySync };
