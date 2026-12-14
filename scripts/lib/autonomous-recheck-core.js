/**
 * autonomous-recheck-core.js — pure decisions for the nightly acceptance
 * recheck (Sprint 3, S3-T2/T5; widened by task #695). I/O lives in
 * scripts/autonomous-acceptance-recheck.js; everything judgeable lives here so
 * it can be unit-tested without Notion, git, or a subprocess.
 *
 * The problem it exists for: "Done" is currently a claim. A session (human or
 * autonomous) marks a card Done and nothing ever re-checks it. The recheck
 * re-runs the card's OWN acceptance-criteria command against a fresh checkout
 * of main, days after the branch that produced it is gone, and reports what it
 * finds. In SHADOW mode it only reports — it never reopens a card — because a
 * recheck that reopens work on a false positive burns owner trust faster than
 * an unverified Done ever did.
 *
 * Task #695 widened this for deferred-effect fixes (a fix whose result is
 * only observable days out — next cron, next day's billing data, next
 * opening night): a card can carry an explicit `RECHECK-AFTER: YYYY-MM-DD`
 * stamp in its notes instead of relying on the 24h Done-window. Per the
 * process rule in /wrap-up, such a card is left in Paused (not Done) until
 * its stamp is reached, at which point this recheck is what has anything to
 * say about it at all.
 */

'use strict';

const { evaluateVerifiability, isSafeCheckCommand } = require('./verify-gate.js');
// BRO-3551: the OPEN-backlog sweep (selectOpenBacklogSweepCandidates, near
// the bottom of this file) reuses the exact same dispatch-time gates
// bsc-next.js/linear-next.js already enforce, rather than inventing a
// second "is this card real work" predicate — CLAUDE.md §15.
const { autofixFiledIssueGuard, dispatchCommentMode } = require('./linear-dispatch.js');
const { classifyHeadlessDispatchability } = require('./headless-dispatchability.js');
// Dispatch extraction and comment corrections share one specificity policy.
const { compareVerifyCommands, preservesVerifyCoverage, rawCandidates } = require('./autonomous-verify-cmd.js');
// Stamp parsing lives in a zero-dependency leaf so stuck-work.js (daily
// health digest) can share the exact predicate without dragging in this
// module's verify-gate dependency chain. Re-exported below unchanged.
const { RECHECK_AFTER_RE, parseRecheckAfter, parseRecheckAfterFromCard } = require('./recheck-stamp.js');
// Also a zero-dependency leaf. Lets this module say "the notes you handed me
// are a TRUNCATED PREVIEW" instead of silently judging a card on 1800 chars
// of it — see needsOverflowHydration below.
const { cardHasOverflow } = require('./overflow-marker.js');
const { plainEnvCause, recheckVerdict } = require('./check-env-cause.js');
const { isFilerRefreshComment } = require('./filer-refresh-marker.js');

/**
 * Corrections must postdate the winning dispatch and preserve its coverage.
 * Prefer the best specificity, then the newest comment. Within a comment,
 * the last equally specific candidate wins for legacy old-then-new wording
 * (BRO-3382). Missing timestamps cannot prove a correction is fresh.
 * @param {{body:string,createdAt:string}[]|undefined} comments
 * @param {string} snapshotCmd
 * @param {string} launchTs
 * @returns {string|null}
 */
function findCommentCorrection(comments, snapshotCmd, launchTs) {
  const dispatchedAt = Date.parse(launchTs);
  if (!Number.isFinite(dispatchedAt)) return null;
  const list = Array.isArray(comments) ? comments : [];
  let best = null;
  let bestAt = -Infinity;
  for (const comment of list) {
    const createdAt = Date.parse(comment && comment.createdAt);
    if (!Number.isFinite(createdAt) || createdAt <= dispatchedAt) continue;
    for (const c of rawCandidates(comment.body)) {
      if (!isSafeCheckCommand(c) || !preservesVerifyCoverage(c, snapshotCmd)) continue;
      const comparison = best ? compareVerifyCommands(c, best) : -1;
      if (comparison < 0 || (comparison === 0 && createdAt >= bestAt)) {
        best = c;
        bestAt = createdAt;
      }
    }
  }
  return best;
}

// A card only recently marked Done is worth re-checking; anything older was
// either already re-checked or has been true for long enough that a nightly
// re-run adds nothing. Superseded per-card by an explicit RECHECK-AFTER stamp
// (see parseRecheckAfter/doneWithinWindow below).
const DEFAULT_WINDOW_HOURS = 24;

// Was the card marked Done inside the window? Keyed on explicit completion
// signals: completedDate (date-only, parses as midnight UTC) and lastEditedAt
// (real timestamp of the Done flip) — freshest of the two decides. The old
// filter used ageDays, which notion-brain derives from last_edited_time, so
// it was a fuzzier proxy for the same thing; the 2026-07-26 incident's
// primary killer was the Priority-sorted Done LISTING never containing
// recently-completed cards at all (see notion-brain --sort edited). Explicit
// stamps also survive future changes to how ageDays is derived.
/**
 * BRO-8797: true for a card stamped `LEVEL: L1` whose words agree (recheck-level.js), so the
 * nightly recheck may check and close it before its RECHECK-AFTER date. Every other guard in
 * decideAutoClose still applies. Off with RECHECK_L1_EARLY_DISABLED=true.
 */
function isEarlyL1(card, cmd) {
  if (!card) return false;
  const { earlyCloseAllowed } = require('./recheck-level.js');
  const c = cmd !== undefined ? cmd : (verifiabilityForCard(card).cmd || null);
  return earlyCloseAllowed(card, { cmd: c, isSafe: isSafeCheckCommand });
}

// True while the card's newest RECHECK-AFTER date is still ahead: an early (L1) check may close
// it, but a failing or missing check must not hand it off or reopen it before its date.
function stampStillAhead(card, now = Date.now()) {
  const t = parseRecheckAfterFromCard(card);
  return t != null && t > now;
}

function doneWithinWindow(card, windowHours, now) {
  // An explicit per-card stamp always wins over the generic window — that's
  // the whole point of RECHECK-AFTER: the card's own author decided when its
  // deferred effect becomes checkable, which the blanket 24h Done-window
  // cannot know. Due the instant `now` reaches the stamped day; stays due
  // indefinitely after (same "still due" semantics the window itself has —
  // a card is never un-selected just because a run was missed). Scans
  // notes AND outcome (task 3b06: sessions naturally write the stamp into
  // Outcome at wrap-up, and those stamps were invisible here — 3 of 5 live
  // stamped cards could never trigger their own recheck).
  const recheckAfter = parseRecheckAfterFromCard(card);
  if (recheckAfter != null) return now >= recheckAfter || isEarlyL1(card);

  // Without a stamp, only a Done card can be window-eligible — a Paused card
  // (the status /wrap-up uses for a deferred-effect fix awaiting its stamp)
  // has nothing "done" to verify yet and must never be picked up by the
  // generic ageDays/completedDate fallback below.
  if (card.status && card.status !== 'Done') return false;

  const cutoff = now - windowHours * 3600 * 1000;
  const stamps = [];
  // completedDate is date-only, so Date.parse gives midnight UTC — the START
  // of the completion day. Treat it as end-of-day (+24h) so a card completed
  // late in the day is not aged out early, especially under sub-24h windows
  // (Codex finding, 2026-07-26).
  const cd = Date.parse(card.completedDate);
  if (Number.isFinite(cd)) stamps.push(cd + 24 * 3600 * 1000);
  const le = Date.parse(card.lastEditedAt);
  if (Number.isFinite(le)) stamps.push(le);
  if (stamps.length) return Math.max(...stamps) >= cutoff;
  // No completion signal at all: fall back to creation age, still requiring an
  // actual number (Number(null) coerces to 0, which is finite and would put an
  // unknown-age card inside EVERY window — the very hole the old guard's
  // comment described but didn't close).
  return typeof card.ageDays === 'number' && Number.isFinite(card.ageDays) && card.ageDays <= windowHours / 24;
}

/**
 * Does this card have to be re-read through notion-brain's `get` (loadCard)
 * before its acceptance criteria can be trusted?
 *
 * THE bug this whole path had (2026-08-14). `notion-brain.js list
 * --include-notes` returns the raw Notion property, and notion-brain caps a
 * property at 1800 chars: longer notes are stored as a preview plus an
 * overflow marker, with the tail in the page body. `## Acceptance criteria`
 * is written LAST on this repo's cards, so on a long card it is exactly what
 * falls past the cut. The recheck then read a preview, found no runnable
 * command, and dropped the card silently — 14 of 18 RECHECK-AFTER-stamped
 * cards on the live board were truncated this way.
 *
 * The stamp itself survives (notion-brain hoists it to the front on write —
 * see hoistRecheckAfterStamp), which is precisely why this predicate works:
 * the caller can still tell a stamped card from an unstamped one off the
 * preview, and only has to pay for a `get` on the stamped, truncated few
 * rather than on every long card in the listing.
 * @param {{notes?:string,outcome?:string,keyFiles?:string}|null} card
 */
function needsOverflowHydration(card) {
  if (!card) return false;
  if (parseRecheckAfterFromCard(card) == null) return false;
  return cardHasOverflow(card);
}

/**
 * The card's own runnable acceptance command, from notes OR outcome.
 *
 * Notes first (the author-controlled acceptance-criteria field), then
 * outcome. Outcome is scanned because sessions naturally write their wrap-up
 * — stamp AND acceptance command — into Outcome, which is already why
 * parseRecheckAfterFromCard scans it for the DATE. Scanning it for the date
 * but never for the COMMAND made that whole class inert by construction: the
 * card was correctly selected as due and then immediately dropped for having
 * no command, with the command sitting in the very field the date came from.
 *
 * Safe to widen because extractVerifyCmd is not a backtick scraper: it only
 * looks inside an `## Acceptance criteria` section or a `VERIFY:` line, and
 * every candidate still has to pass isSafeCheckCommand. Prose in an Outcome
 * cannot become an executed command by being long.
 *
 * card.comments (oldest-first, BRO-3373) is threaded into both calls so a
 * Linear card's acceptance command — usually posted in a comment, since the
 * description is rarely edited after filing — is considered alongside
 * notes/outcome, newest-first, per evaluateVerifiability's own contract.
 * undefined for every pre-BRO-3373 (Notion) caller, so this is a no-op there.
 */
function verifiabilityForCard(card) {
  const comments = card && Array.isArray(card.comments) ? card.comments : undefined;
  const fromNotes = evaluateVerifiability((card && card.notes) || '', comments);
  if (fromNotes.kind === 'retracted') return { ...fromNotes, source: 'notes' };
  const fromOutcome = evaluateVerifiability((card && card.outcome) || '', comments);
  // Either field can explicitly retract verification. A newer comment is
  // evaluated by both gates, so it can still restore a runnable command.
  if (fromOutcome.kind === 'retracted') return { ...fromOutcome, source: 'outcome' };
  if (fromNotes.cmd) return { ...fromNotes, source: 'notes' };
  if (fromOutcome.cmd) return { ...fromOutcome, source: 'outcome' };
  return { ...fromNotes, source: null };
}

/**
 * Which Done (or Paused-with-RECHECK-AFTER) cards should be re-checked
 * tonight, and with what.
 *
 * @param {object} o
 * @param {{id:string,name:string,status?:string,notes?:string,outcome?:string,ageDays:number,completedDate?:string|null,lastEditedAt?:string|null}[]} o.doneCards - notion-brain list --status Done,Paused --sort edited --include-notes
 * @param {{event:string,taskId:string,notionId?:string,verifyCmd?:string|null,verifyReason?:string|null,subject?:string,ts?:string}[]} o.launchEntries - dispatch-ledger
 * @param {number} [o.windowHours]
 * @param {(cardId:string)=>boolean} [o.isClaimed] - a card someone is actively working RIGHT NOW is skipped
 * @param {number} [o.now] - injectable clock for tests
 * @param {(drop:{cardId:string,name:string,reason:string})=>void} [o.onDrop] - see the drop branch below
 * @returns {{cardId:string,name:string,verifyCmd:string|null,reason:string|null,skip:string|null}[]}
 */
function selectRecheckTargets({ doneCards, launchEntries, windowHours = DEFAULT_WINDOW_HOURS, isClaimed = () => false, now = Date.now(), lastRecheckedAt = () => null, onDrop = () => {} }) {
  // Latest launch per card wins: a card dispatched twice should be re-checked
  // with the command from its most recent dispatch, not a stale earlier one.
  //
  // Keyed on notionId OR linearId: bsc-next writes `notionId: null, linearId:
  // <id>` for a Linear-sourced dispatch (48 such launches in the live ledger),
  // so a notionId-only key can never match one however the cards are sourced.
  // Inert until a caller feeds this Linear-sourced cards — every card in the
  // nightly path comes from notion-brain and carries a Notion UUID — but the
  // map is now correct by construction rather than correct by accident of who
  // happens to call it. (The 58 launches with no id field at all are
  // unmatchable in principle: there is nothing to key them on. They predate
  // the notionId stamp.)
  const byCard = new Map();
  for (const e of launchEntries || []) {
    if (e.event !== 'launch') continue;
    const key = e.notionId || e.linearId;
    if (!key) continue;
    const prev = byCard.get(key);
    if (!prev || String(e.ts || '') >= String(prev.ts || '')) byCard.set(key, e);
  }

  const out = [];
  for (const card of doneCards || []) {
    if (!card || !card.id) continue;
    if (!doneWithinWindow(card, windowHours, now)) continue;
    const launch = byCard.get(card.id);

    // No dispatch-ledger entry — most often a HUMAN session's card, which
    // bsc-next never touched, so nothing was ever captured to re-run. Fall
    // back to the card's OWN acceptance-criteria command (the same canonical
    // predicate bsc-next's dispatch gate and notion-brain's arming warning
    // already use) instead of leaving every human-shipped fix invisible to
    // this recheck. Still never invents a command: a card with no runnable
    // criteria in its notes is left alone exactly as before.
    if (!launch) {
      const gate = verifiabilityForCard(card);
      if (!gate.cmd) {
        // THE SILENT DROP, ended (2026-08-14). This used to be a bare
        // `continue`: no result row, no ledger entry, no line in the morning
        // email, not even counted as "unverifiable". A card carrying a
        // RECHECK-AFTER stamp is a written promise that someone would check
        // back later that the fix held — dropping it without a word is the
        // one outcome the stamp exists to make impossible, and it is what
        // made 10+ stamped cards (two of them P0s about main being red)
        // completely invisible for weeks.
        //
        // Stamped cards therefore become a REPORTED row (status
        // 'unverifiable' downstream, rendered by the morning digest as "no
        // way to check this automatically") rather than a disappearance.
        // They cost no checkout and no run time — the runner never executes
        // an unverifiable target — so this is a reporting change, not a
        // workload one.
        //
        // Cards WITHOUT a stamp stay quiet on purpose: they got here through
        // the blanket 24h Done-window, this brain closes 80-90 cards a day,
        // and most of them never had machine-runnable criteria to begin with.
        // Emitting a row each would flood the digest and — because rows
        // consume the nightly 10-card budget — starve the real rechecks. They
        // are handed to onDrop instead, so the caller can COUNT the class in
        // the summary even though it does not name each card. Invisible was
        // the bug; uncounted is not acceptable either.
        const reason = gate.reason || 'card has no runnable acceptance criteria';
        if (parseRecheckAfterFromCard(card) == null) {
          onDrop({ cardId: card.id, name: card.name || '(untitled)', reason });
          continue;
        }
        if (isClaimed(card.id)) {
          out.push({ cardId: card.id, name: card.name || '(untitled)', verifyCmd: null, reason: null, skip: 'someone is working this card right now' });
          continue;
        }
        out.push({
          cardId: card.id,
          name: card.name || '(untitled)',
          verifyCmd: null,
          reason: `RECHECK-AFTER stamp is due but ${reason}`,
          skip: null,
        });
        continue;
      }
      if (isClaimed(card.id)) {
        out.push({ cardId: card.id, name: card.name || '(untitled)', verifyCmd: null, reason: null, skip: 'someone is working this card right now' });
        continue;
      }
      out.push({ cardId: card.id, name: card.name || '(untitled)', verifyCmd: gate.cmd, reason: null, skip: null });
      continue;
    }

    if (isClaimed(card.id)) {
      out.push({ cardId: card.id, name: card.name || launch.subject || '(untitled)', verifyCmd: null, reason: null, skip: 'someone is working this card right now' });
      continue;
    }
    // A dispatch-ledger verifyCmd is a SNAPSHOT taken when the card was
    // dispatched, and this branch used to treat it as the final word: a null
    // snapshot became `reason: launch.verifyReason` and the card's own
    // criteria were never consulted again. That makes every post-dispatch
    // correction inert here — the exact defect verify-gate.js:30-42 already
    // records and fixed for the DISPATCH gate under BRO-2796 ("a Linear
    // card's description cannot be edited by linear-brain.js's update
    // command, so the ONLY way to correct a broken or wrong VERIFY command
    // after dispatch is a comment"). The dispatch gate learned to read
    // comments; this path stayed pinned to the snapshot, so a session that
    // discovers its real acceptance command mid-flight and posts it — which
    // is what /wrap-up tells sessions to do — could never arm the nightly
    // recheck. Measured on the live board 2026-09-15 for the 2026-09-16
    // 06:45Z run: 3 of the 31 due cards (BRO-3030, BRO-2983, BRO-2795) were
    // armed on the card and dead here.
    //
    // Null-snapshot fallback: consulted whenever the snapshot is empty, so a
    // card that is unverifiable both ways reports exactly as it did before
    // and no working card can be downgraded.
    //
    // Non-null snapshot: BRO-3446. `--allow-phantom-path` lets a snapshot
    // freeze a path the dispatching session only guessed (BRO-3382: the
    // ledger named a test file its session never wrote; the real test landed
    // elsewhere and the real fix is correct and live on main), so the
    // nightly run would execute the phantom and report `fail` for working
    // code. Notes can't be edited after dispatch on a Linear card (BRO-2796
    // again), so a same-or-BETTER-specificity command posted in a COMMENT is
    // the one signal worth trusting over the snapshot — ranked via rank()
    // above (findCommentCorrection), not raw precedence, so a comment naming
    // a GENERIC command (`npx next lint`, rank 2) can never displace a
    // SPECIFIC snapshot (`node --test ...`, rank 0). That is exactly the
    // degradation "a dispatch-ledger launch entry still takes priority over
    // the notes fallback" pins by name below, and why plain notes (not a
    // comment) are deliberately NOT compared this way here — see "the
    // fallback is additive only" below, still pinned.
    //
    // BRO-3461: dated corrections must follow this winning launch and
    // preserve multi-file coverage; safe audit scripts outrank test -f.
    // BRO-3157: an explicit retraction retires the captured snapshot and all
    // older corrections. Only the current card gate can restore a command
    // after that, including a less-specific replacement posted intentionally.
    const currentGate = verifiabilityForCard(card);
    // BRO-7333: a newest "VERIFY: owner-judgment" (no command beside it) retires the
    // snapshot too: the card now says no command can prove it, so re-running the
    // dispatch-time one (often a vacuous `test -f` it was parked on) would close it falsely.
    const ownerJudgmentOnly = !!(currentGate.ownerJudgment && !currentGate.cmd);
    const retiredSnapshot = ownerJudgmentOnly || [card.notes, card.outcome, ...(Array.isArray(card.comments) ? card.comments : [])]
      .some((text) => evaluateVerifiability(text).kind === 'retracted');
    let verifyCmd = retiredSnapshot ? currentGate.cmd : (launch.verifyCmd || null);
    if (verifyCmd && !retiredSnapshot) {
      const correction = findCommentCorrection(card.commentRecords, verifyCmd, launch.ts);
      if (correction) verifyCmd = correction;
    }
    const fallback = verifyCmd ? null : currentGate;
    verifyCmd = verifyCmd || (fallback && fallback.cmd) || null;
    out.push({
      cardId: card.id,
      name: card.name || launch.subject || '(untitled)',
      verifyCmd,
      // "not machine-verifiable" is an honest, reportable outcome — the recheck
      // never invents a command for a card whose criteria was prose.
      // Reason precedence is unchanged from before this fix: the
      // dispatch-captured verifyReason still wins whenever nothing new armed
      // unless an explicit retraction retired that snapshot,
      // so a card that was unverifiable before and is unverifiable now reports
      // the identical string it always did. The gate's own reason is only a
      // backstop for a launch row that recorded neither a command nor a reason.
      reason: verifyCmd
        ? null
        : ((retiredSnapshot && currentGate.reason) || (ownerJudgmentOnly && 'owner-judgment: not machine-verifiable') || launch.verifyReason || (fallback && fallback.reason) || 'no verify command was captured at dispatch'),
      skip: null,
    });
  }
  // Starvation guard (Codex ship-check finding, task #695): a RECHECK-AFTER
  // stamp stays due forever once its date passes, and with a fixed run limit
  // the same permanently-due cards would win the slot every single night —
  // any card newly due AFTER the limit fills up would never get a turn.
  // Never-yet-rechecked cards (including brand-new ones) sort first; among
  // already-rechecked cards, the longest-stale one goes next. A stable sort
  // preserves doneCards order as the tiebreak, so single-card callers (every
  // existing test) are unaffected.
  out.sort((a, b) => (lastRecheckedAt(a.cardId) ?? -Infinity) - (lastRecheckedAt(b.cardId) ?? -Infinity));
  return out;
}

// pass  — the card's own check still passes against fresh main
// fail  — it does not (SHADOW: reported only, the card is not reopened)
// unverifiable — no runnable command was ever captured
// noCriteria — in the window, but never became a target at all: no stamp AND
//   no runnable criteria (selectRecheckTargets' onDrop). Counted rather than
//   listed — see the drop branch there for why these stay unnamed — but
//   counted is the point: a whole class of card silently vanishing between
//   "selected" and "reported" is exactly the failure that hid the truncation
//   bug for weeks. `0` when the caller passes nothing, so every existing
//   caller's counts object is unchanged in shape and value.
function summarize(results, { noCriteria = 0 } = {}) {
  const c = { pass: 0, fail: 0, unverifiable: 0, skipped: 0, noCriteria: Number(noCriteria) || 0 };
  for (const r of results || []) {
    if (r.skip) c.skipped++;
    else if (r.status === 'pass') c.pass++;
    else if (r.status === 'fail') c.fail++;
    else c.unverifiable++;
  }
  return c;
}

// ── Shadow-mode exit (S3-T5) ────────────────────────────────────────────────
//
// Enforcement (reopening a card automatically) turns on only when the shadow
// record justifies it — an OBJECTIVE bar, not "it felt right". All three must
// hold, and a single false reopen resets the case entirely: the failure mode
// that matters is the loop reopening finished work on a bad signal, which
// costs the owner more trust than a stale Done ever costs them time.
const SHADOW_EXIT = Object.freeze({ minDays: 7, minRechecks: 10, maxFalsePositives: 0 });

function shouldExitShadow({ days, rechecks, falsePositives } = {}, bar = SHADOW_EXIT) {
  const d = Number(days), r = Number(rechecks), f = Number(falsePositives);
  if (!Number.isFinite(d) || !Number.isFinite(r) || !Number.isFinite(f)) return false;
  return d >= bar.minDays && r >= bar.minRechecks && f <= bar.maxFalsePositives;
}

// One line per card for the morning email's recheck section, in the owner's
// language (no command strings, no card ids — those live in the ledger).
function describeResult(r) {
  if (r.skip) return `${r.name}: skipped, ${r.skip}`;
  if (r.status === 'pass') return `${r.name}: still works`;
  if (r.status === 'fail') return `${r.name}: its own check does not pass any more`;
  if (r.envCause) return `${r.name}: could not be checked, ${plainEnvCause(r.envCause)}`;
  return `${r.name}: no way to check this automatically`;
}

// ── Honest verdicts (BRO-7138) ──────────────────────────────────────────────
// recheckVerdict (check-env-cause.js) is the ONE reader of a ledger row's
// verdict: rows written before runVerify learned envCause say 'fail'.

/**
 * "Done claims that held": among Done claims the nightly recheck could
 * actually test in the window, the share whose own check still passes.
 * Latest verdict per card; skipped rows and could-not-run rows are left out
 * of the share (they are counted, not hidden). share is null when nothing
 * was testable, never NaN.
 */
function heldShare(entries, { now = Date.now(), days = 30, tsxTests, which = 'latest' } = {}) {
  const since = now - days * 86400000;
  const latest = new Map();
  for (const e of entries || []) {
    if (!e || e.event !== 'recheck' || !e.cardId || !e.status || e.skip) continue;
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t) || t < since || t > now) continue;
    // first-check share counts the first REAL verdict (pass or fail); a missing-path / could-not-run row is not one.
    if (which === 'first' && !['pass', 'fail'].includes(recheckVerdict(e, { tsxTests }).status)) continue;
    const prev = latest.get(e.cardId);
    // which:'first' keeps each card's FIRST verdict in the window, so a card that failed, was reopened and
    // later re-closed still counts as the miss it was (BRO-7697): the number measures how honest the Done claim was.
    if (!prev || (which === 'first' ? Date.parse(prev.ts) > t : Date.parse(prev.ts) <= t)) latest.set(e.cardId, e);
  }
  const c = { cards: latest.size, pass: 0, fail: 0, couldNotRun: 0, unverifiable: 0 };
  for (const row of latest.values()) {
    const v = recheckVerdict(row, { tsxTests });
    if (v.status === 'pass') c.pass++;
    else if (v.status === 'fail') c.fail++;
    else if (v.envCause) c.couldNotRun++;
    else c.unverifiable++;
  }
  const tested = c.pass + c.fail;
  return { ...c, days, share: tested ? c.pass / tested : null };
}

/**
 * The 'Improvement: done claims that held' health row (BRO-7138). Pass carries
 * the metric; warn only when the nightly recheck stopped writing summaries
 * (its own dead-man), so a dead recheck files a card like any monitor.
 * PURE: entries are the recheck ledger rows.
 */
function doneClaimsHeldRow(entries, { now = Date.now(), tsxTests } = {}) {
  let lastSummary = -Infinity;
  for (const e of entries || []) {
    if (e && e.event === 'recheck-summary') { const t = Date.parse(e.ts); if (Number.isFinite(t) && t > lastSummary) lastSummary = t; }
  }
  const ageH = (now - lastSummary) / 3600000;
  if (!(ageH <= 48)) {
    return { status: 'warn', message: lastSummary === -Infinity ? 'The nightly acceptance recheck has never written a summary' : `The nightly acceptance recheck last wrote a summary ${Math.round(ageH)}h ago (>48h)` };
  }
  return { status: 'pass', message: heldShareLine(heldShare(entries, { now, days: 30, tsxTests }), heldShare(entries, { now, days: 7, tsxTests }), heldShare(entries, { now, days: 30, tsxTests, which: 'first' })) };
}

/** Plain line for the digest's internal section and the health row. */
function heldShareLine(h30, h7, first30 = null) {
  const pct = (h) => (h.share == null ? 'nothing testable' : `${Math.round(h.share * 100)}% (${h.pass} of ${h.pass + h.fail})`);
  return `Done cards whose own test still passes: ${pct(h30)} over 30 days, ${pct(h7)} over 7 days`
    + `; ${h30.couldNotRun} more could not be checked on the recheck machine.`
    + (first30 ? ` On the first independent check: ${pct(first30)}.` : '');
}

// ── Open-backlog acceptance sweep (BRO-3551) ────────────────────────────────
//
// selectRecheckTargets above answers "did a CLAIMED fix hold" — Done/Paused
// cards a session already closed. This answers a cheaper, upstream question:
// among cards NEVER dispatched at all, which ones are already fixed on main,
// by other work, and just never got closed? BRO-2511 is the motivating
// case — hand-dispatched, closed in 1m53s having written zero code, because
// both cited failures were already fixed. Its own acceptance command would
// have answered that in 0.5s.
//
// The funnel is deliberately the SAME gate bsc-next.js/linear-next.js apply
// before spending a session on a card (autofixFiledIssueGuard, then
// classifyHeadlessDispatchability's six blockers) — not a new, looser
// "looks abandoned" heuristic. A card this predicate selects is one a human
// or headless dispatch would otherwise have paid a full session to discover
// was already done.
//
// Priority numbers per linear-import-rules.js's TIER_TO_LINEAR (P0:1, P1:2,
// P2:3, P3:4) — one mapping, not re-guessed here (CLAUDE.md §15).
const OPEN_BACKLOG_SWEEP_PRIORITIES = Object.freeze([2, 3]); // P1, P2
// Linear's non-started workflow-state types — "Backlog" and "Todo" in this
// team's UI. Deliberately excludes 'started' (In Progress/In Review): a card
// someone already has hands on is not this sweep's population.
const OPEN_BACKLOG_SWEEP_STATE_TYPES = Object.freeze(['backlog', 'unstarted']);

/**
 * Which OPEN P1/P2 Backlog/Todo issues are candidates for "run its own
 * acceptance command — it may already pass".
 *
 * SHADOW/report-only by construction: this never mutates a card, it only
 * decides who is a candidate FOR the runner (scripts/sweep-open-backlog-
 * acceptance.js) to execute a command for and report on.
 *
 * @param {object} o
 * @param {{id:string,name:string,priority:number,stateType:string,notes?:string,comments?:string[]}[]} o.issues
 *   - shape produced by linear-open-backlog-source.js's mapIssueToCandidate
 * @param {(issueId:string)=>boolean} [o.isClaimed] - a card someone is
 *   actively working right now is excluded — reporting "already done" on a
 *   card mid-fix is confusing, and this sweep never dispatches anyway, so
 *   there is no cost to leaving it out.
 * @param {number[]} [o.priorities]
 * @param {string[]} [o.stateTypes]
 * @returns {{cardId:string,name:string,verifyCmd:string}[]}
 */
function selectOpenBacklogSweepCandidates({
  issues,
  isClaimed = () => false,
  priorities = OPEN_BACKLOG_SWEEP_PRIORITIES,
  stateTypes = OPEN_BACKLOG_SWEEP_STATE_TYPES,
} = {}) {
  const out = [];
  for (const issue of issues || []) {
    if (!issue || !issue.id) continue;
    if (!priorities.includes(Number(issue.priority))) continue;
    if (!stateTypes.includes(issue.stateType)) continue;
    if (isClaimed(issue.id)) continue;
    // autofixFiledIssueGuard: the pipeline that filed this issue already
    // owns dispatching it — a sweep reporting on it either duplicates a live
    // dispatch's own verdict or describes a rolling health snapshot as "a
    // backlog card", neither of which this sweep exists to do.
    if (autofixFiledIssueGuard({ identifier: issue.id, title: issue.name, description: issue.notes }, {})) continue;

    const comments = Array.isArray(issue.comments) ? issue.comments : [];
    const gate = evaluateVerifiability(issue.notes || '', comments);
    if (!gate.cmd) continue; // no safe-form acceptance command — nothing to run

    const headless = classifyHeadlessDispatchability(
      { subject: issue.name, notes: issue.notes },
      { verifyCmd: gate.cmd }
    );
    if (!headless.dispatchable) continue;

    out.push({ cardId: issue.id, name: issue.name || '(untitled)', verifyCmd: gate.cmd });
  }
  return out;
}

// ── Auto-close of passed cards (BRO-6240, owner decision 2026-10-25) ────────
//
// Until BRO-6240 this recheck only reported. 14 cards passed in one week and
// stayed open, because nothing closed them. The owner approved closing a card
// whose own acceptance check passes, under these conditions, all enforced here
// by one pure function so a test can pin each one:
//   - the check is a real test that RAN green against fresh origin/main, never
//     a file-exists probe (`test -f`, marker-file checks): AUTOCLOSE_STRONG_FORMS
//     is an explicit allowlist, so a future safe-form is not strong by default;
//   - a pass that needed the flake retry stays open (a flaky green is not proof);
//   - only a card the author stamped RECHECK-AFTER ("check back on this") and
//     that is still OPEN by Linear state TYPE (backlog/unstarted). A started
//     card is someone's live work; findClaimedTask cannot see claims in CI;
//   - failures keep only being reported (no auto-reopen).
// This deliberately bypasses the S3 shadow-exit bar (shouldExitShadow): that bar
// guards REOPENING a finished card on a bad signal, a different risk from closing
// an open card on a green test, and the owner approved this path explicitly.
const AUTOCLOSE_STATE_TYPES = Object.freeze(['backlog', 'unstarted']);
const AUTOCLOSE_STRONG_FORMS = Object.freeze([
  /^node --test\b/,
  /^npx tsx --test\b/,
  /^bash scripts\/lib\/[A-Za-z0-9_.-]+\.test\.sh$/,
  /^node scripts\/lib\/verify-data-backfill\.js\b/,
  // Card-specific live-state probes: exit 0 only when the named row/alert/gap is gone; exit 3 (stale evidence) is 'unverifiable', never a pass.
  /^node scripts\/check-health-row-absent\.js\b/,
  /^node scripts\/check-alert-condition-absent\.js\b/,
  /^node scripts\/check-attribution-gap-clear\.js\b/,
  // BRO-7654: the root-cause card's own acceptance, written by the detector ("passes once 21 quiet days go by").
  // Exit 0 only when the class had no new card for its quiet days; exit 3 (stale snapshot, no opening yet) is
  // 'unverifiable'. Never L1-early (recheck-level SCHEDULED_CMD_RES), so it only closes on or after RECHECK-AFTER.
  // Without it, 9 root-cause cards passed and were still handed to a worker as a "weak test" (2026-11-23..12-08).
  /^node scripts\/recurrence-detector\.js --check-class \S+(?: --quiet)?$/,
]);

// BRO-6853: the recheck's own hand-off comment starts with this marker.
const { RECHECK_HANDOFF_MARKER } = require('./recheck-stamp.js');
// Script-written comments that say nothing about the card being worked.
// Exact markers only (BRO-6853 review): a generic [tag-with-hyphen] pattern also matches
// reopen/park/follow-up notes that mean the card was worked.
// BRO-8995: the one-off dated-card batch's "left it open" note is a check report, not work.
const IGNORABLE_COMMENT_RE = /^(?:\*\*Re-arm \(auto\b|Auto-closed by the nightly acceptance re-check|\[auto-fix-attempted:|Giant dated-card batch \(BRO-8995\) ran this card's check)/;
function isRecheckIgnorableComment(body) {
  const text = String(body || '').trimStart();
  return text.startsWith(RECHECK_HANDOFF_MARKER) || IGNORABLE_COMMENT_RE.test(text) || isFilerRefreshComment(text);
}

// BRO-7595: linear-next.js posts a HEADLESS dispatch receipt only after that
// job finished (linear-next.js "only posted after that job finished"), so it
// lands right after the worker's own pause report that carries the stamp. It
// is the receipt of the run that wrote the stamp, not a later pickup. Before
// this, every headless-worked recheck card stayed open forever. Only a LONE
// headless receipt is excused: two dispatches after the stamp mean a real
// re-dispatch, and a claim, report or any other comment still blocks.
const DISPATCH_RECEIPT_RE = /^Dispatched\s+(?:[0-9a-f]+\s+)?to\b/;
function commentsAfterStampBlockClose(after) {
  const list = Array.isArray(after) ? after : [];
  const receipts = list.filter((c) => DISPATCH_RECEIPT_RE.test(String(c || '').trimStart()));
  const ownReceipt = receipts.length === 1 && dispatchCommentMode({ body: receipts[0] }) === 'headless' ? receipts[0] : null;
  return list.some((c) => c !== ownReceipt && !isRecheckIgnorableComment(c));
}

// BRO-8966: claim and dispatch receipts after the stamp mean someone took the card, so they block
// (above). Except when every run they started ended with no work done: the session's claim was
// reclaimed as abandoned, the headless worker ended without a report, or the Codex runner bounced
// it as "blocked, nothing changed". Then nothing after the stamp touched the work, and a passing real
// test still vouches for it. Everything else blocks: owner or session text, a recurrence ("Filed
// again on"), a land that failed or stranded, a Codex bounce that held changes. Machine noise
// (stall nudges, auto-resets, [tag-x] markers) reuses cloud-worker-pick's isMachineComment, the one
// machine-comment list, so the two never drift.
const RUN_START_RE = /^(?:Dispatched\s+(?:[0-9a-f]+\s+)?to\b|Claimed by )/;
const NO_WORK_END_RE = /^(?:RECLAIMED-ABANDONED:|Headless worker ended without its own session report)/;
const CODEX_RUNNER_RE = /^(?:<!-- codex-runner|## Codex runner\b)/;
const CODEX_NO_CHANGE_RE = /<!--\s*codex-bounce-class:\s*blocked-no-change\s*-->/;
const WORK_SIGNAL_RE = /^(?:LAND-FAILED-UNSEEN:|LAND-STRANDED:|Filed again on )/;
/** PURE. True when the comments after the stamp are machine receipts of runs that did no work. */
function afterStampShowsNoWork(after) {
  const { isMachineComment } = require('./cloud-worker-pick.js');
  // A count, not a flag (ship-check): with two overlapping runs, the first one's end must not close the second.
  let openRuns = 0;
  for (const c of Array.isArray(after) ? after : []) {
    const t = String(c || '').trimStart();
    if (WORK_SIGNAL_RE.test(t)) return false;
    if (isRecheckIgnorableComment(t)) continue;
    if (RUN_START_RE.test(t)) { openRuns++; continue; }
    if (CODEX_RUNNER_RE.test(t)) { if (!CODEX_NO_CHANGE_RE.test(t)) return false; openRuns = Math.max(0, openRuns - 1); continue; }
    if (NO_WORK_END_RE.test(t)) { openRuns = Math.max(0, openRuns - 1); continue; }
    if (isMachineComment(t)) continue;
    return false;
  }
  return openRuns === 0;
}
const BOT_RECEIPT_MODES = Object.freeze(['off', 'shadow', 'on']);
/** RECHECK_BOT_RECEIPTS: off | shadow (default: log only, BRO-8966 §19) | on. */
function botReceiptMode(env = process.env) {
  const v = String(env.RECHECK_BOT_RECEIPTS || '').trim().toLowerCase();
  return BOT_RECEIPT_MODES.includes(v) ? v : 'shadow';
}

/**
 * BRO-9301: `--check-class` passes once the class has had no case for its quiet days, counted
 * from the class's last CASE. A fix that lands after a quiet spell therefore "passes" days after
 * it lands: BRO-7574 (landed Dec 6) and BRO-7356 (Dec 2) were auto-closed Dec 8 and both came
 * back days later (4 of 4 closed root cards whose fix came back, measured 2026-12-14). Wait for
 * the quiet days to pass since the card's NEWEST fix too. -> refusal reason, or null.
 * Detector loaded lazily (recheck-earliest-pass.js pattern): this module is required widely.
 */
const path = require('path');
const RECHECK_REPO_ROOT = path.join(__dirname, '..', '..');
function checkClassFixTooRecent(card, verifyCmd, nowMs) {
  const m = /recurrence-detector\.js\b.*--check-class[= ](\S+)/.exec(String(verifyCmd || ''));
  if (!m || !card) return null;
  const slug = m[1].replace(/^['"]|['"]$/g, '');
  let det;
  try { det = require(path.join(RECHECK_REPO_ROOT, 'scripts/recurrence-detector.js')); } catch { return null; }
  const times = det.fixAttemptTimes({ comments: card.commentRecords || [], state: { type: card.stateType || null }, completedAt: null });
  if (!times.length) return null;
  const landed = times[times.length - 1];
  const need = det.quietDaysForSlug(slug);
  const days = Math.floor((nowMs - landed) / 864e5);
  return days < need ? `fix landed ${days} day(s) ago; its class needs ${need} quiet days after the fix, not just after the last case` : null;
}

function isStrongAutoCloseCommand(cmd) {
  const c = String(cmd || '').trim();
  // BRO-8525: a whole-suite `node --test` is not tied to this card's problem.
  return !!c && isSafeCheckCommand(c) && AUTOCLOSE_STRONG_FORMS.some((re) => re.test(c)) && !require('./verify-prepass-guard.js').isWholeSuiteNodeTest(c);
}

/**
 * @param {{card?:{stateType?:string,notes?:string,comments?:string[]}, target?:{skip?:string|null,verifyCmd?:string|null}, result?:{status?:string,detail?:string|null}}} o
 * @returns {{close:boolean, reason:string}}
 */
// BRO-8803: levelRule = { mode, lv } from the nightly (recheck-level-rules.js decideLevelRule). Absent
// (other callers, older tests) = no level rule. Checked LAST so every older refusal keeps its reason
// (recheck-handoff.js matches on those reasons).
function decideAutoClose({ card, target, result, now = new Date(), botReceipts = 'off', levelRule = null } = {}) {
  const no = (reason) => ({ close: false, reason });
  if (!card || !target || !result) return no('missing card, target or result');
  if (target.skip) return no(`skipped: ${target.skip}`);
  if (result.status !== 'pass') return no(`check did not pass (${result.status || 'no status'})`);
  if (/retry/i.test(String(result.detail || ''))) return no('passed only on the flake retry, not proof');
  // BRO-7559: a pass on a re-pointed (moved) test is evidence from a file the card never named.
  if (result.staleCheck) return no('stale check: passed on a re-pointed test, not the command the card names');
  const stamp = parseRecheckAfterFromCard(card);
  if (stamp == null) return no('no RECHECK-AFTER stamp: the author never asked for a re-check');
  // BRO-8797: an L1 card (its own safe check is the whole proof) closes before its date.
  if (stamp > now.getTime() && !isEarlyL1(card, (target && target.verifyCmd) || null)) return no('RECHECK-AFTER date has not arrived yet');
  // A stamp comment followed by newer comments means the card was worked or
  // reopened after the pause, so the old stamp no longer vouches for it.
  // BRO-6853: comments that only a script writes (filer refresh, re-arm, tag
  // markers, the recheck's own handoff) are not work. Dispatch and claim
  // receipts stay out of the allowlist on purpose: they mean someone took it.
  if (Array.isArray(card.comments)) {
    let last = -1;
    for (let i = card.comments.length - 1; i >= 0; i--) { if (parseRecheckAfter(card.comments[i]) != null) { last = i; break; } }
    const after = last >= 0 ? card.comments.slice(last + 1) : [];
    if (last >= 0 && commentsAfterStampBlockClose(after)) {
      // BRO-8966: receipts of runs that did no work. 'on' excuses them; 'shadow' records what 'on' would do.
      const noWork = botReceipts !== 'off' && afterStampShowsNoWork(after);
      if (!(noWork && botReceipts === 'on')) {
        const v = no('comments were added after the RECHECK-AFTER stamp comment');
        if (noWork) {
          const alt = decideAutoClose({ card, target, result, now, botReceipts: 'on', levelRule });
          v.botReceiptsWouldClose = alt.close;
          if (!alt.close) v.botReceiptsReason = alt.reason;
        }
        return v;
      }
    }
  }
  if (!AUTOCLOSE_STATE_TYPES.includes(card.stateType)) return no(`card state type is ${card.stateType || 'unknown'}, not an open backlog/unstarted card`);
  if (!isStrongAutoCloseCommand(target.verifyCmd)) return no('command is not a real test (file-exists or generic check)');
  // BRO-8525: filed already passing (VERIFY-PREPASSED), so this pass is not proof the work was done.
  if (process.env.VERIFY_PREPASS_DONE_GATE !== 'advisory' && require('./verify-prepass-guard.js').isPrepassed(target.verifyCmd, [card.notes, ...(Array.isArray(card.comments) ? card.comments : [])])) {
    return no('VERIFY-PREPASSED: the command already passed before the work, so it is not evidence of the fix');
  }
  // BRO-9301: after the older refusals, so recheck-handoff.js still sees their reasons first.
  const tooSoon = checkClassFixTooRecent(card, target.verifyCmd, now.getTime());
  if (tooSoon) return no(tooSoon);
  if (levelRule && levelRule.mode === 'on') {
    const { levelCloseBlock, levelHandoff } = require('./recheck-level-rules.js');
    const block = levelCloseBlock({ card, cmd: target.verifyCmd, lv: levelRule.lv || null, now: now.getTime() });
    if (block) {
      const v = no(block);
      const h = levelHandoff({ card, lv: levelRule.lv || null, now: now.getTime() });
      if (h) v.levelHandoff = h;
      return v;
    }
  }
  return { close: true, reason: 'real test passed on fresh origin/main' };
}

/** The evidence comment: exact command, commit, run URL, and the VERIFY line the Done gate reads. */
function buildAutoCloseComment({ cmd, sha, runUrl, now = new Date() } = {}) {
  return [
    `Auto-closed by the nightly acceptance re-check (BRO-6240, owner-approved 2026-10-25) on ${now.toISOString().slice(0, 10)}.`,
    `Command: \`${cmd}\``,
    `Commit: ${sha || 'unknown'} (fresh origin/main checkout)`,
    `Run: ${runUrl || 'local run, no CI URL'}`,
    'Result: passed on the first attempt. Reopen this card if the check is not a fair proof of the work.',
    '',
    `VERIFY: ${cmd}`,
  ].join('\n');
}

module.exports = {
  checkClassFixTooRecent,
  isEarlyL1,
  stampStillAhead,
  DEFAULT_WINDOW_HOURS,
  AUTOCLOSE_STATE_TYPES,
  RECHECK_HANDOFF_MARKER,
  isRecheckIgnorableComment,
  isStrongAutoCloseCommand,
  decideAutoClose,
  commentsAfterStampBlockClose,
  afterStampShowsNoWork,
  botReceiptMode,
  BOT_RECEIPT_MODES,
  buildAutoCloseComment,
  RECHECK_AFTER_RE,
  SHADOW_EXIT,
  parseRecheckAfter,
  parseRecheckAfterFromCard,
  needsOverflowHydration,
  verifiabilityForCard,
  doneWithinWindow,
  selectRecheckTargets,
  summarize,
  shouldExitShadow,
  describeResult,
  recheckVerdict,
  heldShare,
  heldShareLine,
  doneClaimsHeldRow,
  OPEN_BACKLOG_SWEEP_PRIORITIES,
  OPEN_BACKLOG_SWEEP_STATE_TYPES,
  selectOpenBacklogSweepCandidates,
};
