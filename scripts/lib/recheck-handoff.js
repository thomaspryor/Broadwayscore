'use strict';
/**
 * recheck-handoff.js (BRO-6853). A due RECHECK-AFTER card the nightly recheck
 * cannot close on its own (its test failed, there is no runnable test, the test
 * is not a real one, or a person commented after the stamp) used to sit Paused
 * forever. This hands it to a worker: ONE idempotent comment with the reason and
 * the card moves Paused/Backlog -> Todo, so the worker queue picks it up and
 * writes a real VERIFY or closes it with evidence.
 *
 * Idempotent: only a card still in Paused/Backlog is handed off, and one that
 * already carries the marker after its stamp is left alone. Once in Todo it is
 * no longer a handoff candidate. This is not a reopen of a Done card (Paused
 * is not Done), so the shadow-mode rule "failures are only reported" for Done
 * cards is untouched.
 *
 * decideHandoff is pure. handoffCard is the I/O half, shaped like
 * recheck-autoclose.js closeCardAfterPass (linear-brain update, exit trapped).
 */

const { RECHECK_HANDOFF_MARKER, stampStillAhead } = require('./autonomous-recheck-core.js');
const { parseRecheckAfterFromCard } = require('./recheck-stamp.js');
const { ExitTrap } = require('./recheck-autoclose.js');
const { plainEnvCause } = require('./check-env-cause.js');
const { HANDOFF_GRACE_DAYS, isHeldForHandoff, pastDateHold, lastStampIndex } = require('./recheck-past-date.js');

const HANDOFF_STATE_NAMES = Object.freeze(['Paused', 'Backlog']);

/**
 * @param {{card?:object, target?:object, result?:object, closeVerdict?:{close:boolean,reason:string}|null}} o
 * @returns {{handoff:boolean, reason:string, why?:string}} reason is a ledger-safe code; why is the plain sentence for the comment
 */
// BRO-8966: a card handed off for a failing test and parked again by its worker without a new stamp
// used to read "already handed off" forever (the board's dated-past-failed row). Once the last
// hand-off is HANDOFF_GRACE_DAYS old and the test still fails, it goes back to a worker, at most
// MAX_REHANDOFFS times per stamp. After that the dead-end handler (BRO-8498) owns it: it parks cards
// paused repeatedly, and a held park line stops every hand-off above.
const MAX_REHANDOFFS = 2;
const DAY_MS = 86_400_000;

/** PURE. Indexes of the recheck's hand-off comments after the newest stamp. */
function handoffIndexesAfterStamp(comments) {
  const out = [];
  for (let i = lastStampIndex(comments) + 1; i < comments.length; i++) {
    if (String(comments[i] || '').trimStart().startsWith(RECHECK_HANDOFF_MARKER)) out.push(i);
  }
  return out;
}

// BRO-8611: how far past the card's RECHECK-AFTER date a not-yet-over quiet window may run and
// still hold the hand-off. A worker stamped 21 days after the land while the check needs 28 quiet
// days from the last (pre-fix) case, so the check could not pass until hours later and a 2h worker
// was sent to a card that only needed to wait (21 such hand-offs in the ledger by 2026-12-22).
const EARLY_HOLD_MAX_DAYS = 7;

/**
 * PURE (BRO-8611). A failing check whose own probe says it cannot pass before `result.earliestPass.at`
 * (recheck-earliest-pass.js, set by the caller) was stamped a little early: hold the hand-off. Bounded
 * by the stamp, not by now: a refiring alert or a new case after the fix keeps moving earliestPass,
 * so it leaves the bound and the card goes to a worker (recurrence regressions are also handed back
 * by recurrence-detector.js failedFixHandbacks). Unknown windows (at null) never hold.
 * @returns {null | string} the hold reason, or null when the card should not be held
 */
function earlyWindowHold({ card, result, nowMs = Date.now() } = {}) {
  if (!result || result.status !== 'fail' || !result.earliestPass) return null;
  const at = Date.parse(result.earliestPass.at || '');
  if (!Number.isFinite(at) || at <= nowMs) return null;
  const stamp = parseRecheckAfterFromCard(card || {});
  if (stamp == null || at > stamp + EARLY_HOLD_MAX_DAYS * DAY_MS) return null;
  return `quiet window not over: its check cannot pass before ${new Date(at).toISOString().slice(0, 16)}Z (${String(result.earliestPass.why || '').slice(0, 160)})`;
}

// BRO-10042: this recheck runs on GitHub's Linux machines, where a Mac-only card's check can only answer
// "cannot tell" (exit 3). The Mac's own job reads Todo only, so such a card sat Paused for good once its
// date passed (BRO-9646). TOO EARLY is also exit 3 but means "wait", so it stays where it is.
const MAC_ASK = 'Mac session: run the check above on the Mac. If it passes, close the card with its output. If it fails, fix the cause. If it can only wait, pause it again with a new recheck date.';
/** PURE. A MAC-ONLY line naming something the Mac's drain accepts; one it would refuse must not be sent there. */
function isMacCard(card) {
  const M = require('./mac-only-marker.js');
  return !!card && M.hasMacOnlyLine(card.notes) && M.macLaneVerdict({ title: card.name, description: card.notes }).verdict === 'mac-queue';
}

/**
 * PURE. Did a Mac-only card's check run here and come back with no answer? Exit 3, something this machine
 * is not given (envCause), or tests that all skip off a Mac. A stale or timed-out check is not one of these.
 */
function needsTheMac(card, result) {
  if (!result || result.status !== 'unverifiable' || !isMacCard(card)) return false;
  const detail = String(result.detail || '');
  return (/^exit3(-no-ledger)?$/.test(String(result.cause || '')) && !/TOO EARLY/.test(detail))
    || !!result.envCause || /ran no passing tests/.test(detail);
}

function decideHandoff({ card, target, result, closeVerdict = null, closeRefused = null, nowMs = Date.now(), rehandoff = true, earlyHold = true } = {}) {
  const no = (reason) => ({ handoff: false, reason });
  // Its check is real, only not runnable here: the Mac session runs it instead of rewriting it.
  const ask = isMacCard(card) ? { ask: MAC_ASK } : {};
  if (!card || !target) return no('missing card or target');
  if (target.skip) return no('skipped: someone is working it');
  if (!HANDOFF_STATE_NAMES.includes(card.status)) return no(`card is ${card.status || 'unknown'}, not Paused/Backlog`);
  // BRO-8797: an L1 card is checked before its date; only a close may come of that early run.
  if (stampStillAhead(card)) return no('RECHECK-AFTER date has not arrived yet');
  // A card parked on a real block or waiting on the owner is not a worker's to take.
  // BRO-7595: the filer's own "PARKED: Auto-filed by ..." line is not a hold. Reading it as one
  // left every failing recheck on an auto-filed card Paused forever.
  if (isHeldForHandoff(card.notes)) return no('parked or waiting on the owner');
  // BRO-8611: before both the first hand-off and the re-hand-off below.
  // RECHECK_EARLY_HOLD_DISABLED=true (read by the caller, passed in as earlyHold=false) turns it off.
  const hold = earlyHold ? earlyWindowHold({ card, result, nowMs }) : null;
  if (hold) return { handoff: false, held: true, reason: hold };
  // BRO-8774: a close refused because the alert just came back is a wait, not work for a worker.
  if (closeRefused && String(closeRefused).includes('(alert-came-back)')) return { handoff: false, held: true, reason: 'alert came back under 48h ago: the next nightly run tries the close again' };
  const comments = Array.isArray(card.comments) ? card.comments : [];
  const handoffs = handoffIndexesAfterStamp(comments);
  if (handoffs.length) {
    // RECHECK_REHANDOFF_DISABLED=true (repo variable, passed in as rehandoff=false) turns off only this re-hand-off.
    const macOnly = needsTheMac(card, result);
    if (!rehandoff || !(macOnly || (result && result.status === 'fail')) || !target.verifyCmd) return no('already handed off');
    if (handoffs.length > MAX_REHANDOFFS) return no('already handed off: re-handoffs used up, the dead-end handler owns it');
    const records = Array.isArray(card.commentRecords) ? card.commentRecords : [];
    const lastAt = Date.parse((records[handoffs[handoffs.length - 1]] || {}).createdAt || '');
    if (!Number.isFinite(lastAt) || nowMs - lastAt < HANDOFF_GRACE_DAYS * DAY_MS) return no('already handed off');
    return { handoff: true, reason: macOnly ? 'needs-the-mac' : 'test-still-failing', why: `It was handed to a worker ${Math.floor((nowMs - lastAt) / DAY_MS)} days ago and parked again with no new RECHECK-AFTER stamp; its test ${macOnly ? 'can only be answered on the Mac' : 'still fails on fresh main'}: \`${target.verifyCmd}\`. Hand-off ${handoffs.length + 1} of ${MAX_REHANDOFFS + 1}.`, ...ask };
  }
  if (closeRefused) return { handoff: true, reason: 'close-refused', why: `Its test passed (\`${target.verifyCmd}\`) but the automatic close was refused (${closeRefused}).` };
  if (!target.verifyCmd) return { handoff: true, reason: 'no-runnable-test', why: `The RECHECK-AFTER date has passed and the card has no runnable test (${target.reason || 'no safe-form VERIFY command'}).` };
  const status = result && result.status;
  if (status === 'fail') return { handoff: true, reason: 'test-failed', why: `The RECHECK-AFTER date has passed and its test failed on fresh main: \`${target.verifyCmd}\`.`, ...ask };
  if (needsTheMac(card, result)) return { handoff: true, reason: 'needs-the-mac', why: `The RECHECK-AFTER date has passed and its test can only be answered on the Mac: \`${target.verifyCmd}\`.`, ...ask };
  // BRO-7138: the test cannot run on the recheck machine (a withheld token, the
  // private review texts). It will never pass here, so the card would sit
  // forever; a worker rewrites VERIFY into a check this machine can run.
  if (status === 'unverifiable' && result.envCause) return { handoff: true, reason: 'test-cannot-run-here', why: `The RECHECK-AFTER date has passed but its test cannot run on the recheck machine (${plainEnvCause(result.envCause)}): \`${target.verifyCmd}\`.` };
  // BRO-7559: the command names a test that is not on main, or the whole unit
  // suite. Neither can ever say whether THIS claim held; a worker repoints it.
  if (status === 'unverifiable' && (result.cause === 'missing-path' || result.cause === 'whole-suite' || result.cause === 'moved-fail')) return { handoff: true, reason: 'stale-check', why: `The RECHECK-AFTER date has passed but its check is stale (${String(result.detail || result.cause).slice(0, 200)}): \`${target.verifyCmd}\`.` };
  if (status === 'pass' && closeVerdict && !closeVerdict.close) {
    if (/not a real test/.test(closeVerdict.reason)) return { handoff: true, reason: 'weak-test', why: `Its test passed but is not a real test (file-exists or generic): \`${target.verifyCmd}\`.` };
    if (/^stale check/.test(closeVerdict.reason)) return { handoff: true, reason: 'stale-check', why: `Its test passed only after re-pointing a moved path (${String(result.detail || '').slice(0, 200)}); update the card's VERIFY to the new path: \`${target.verifyCmd}\`.` };
    // BRO-8803: the level rule blocked the close and the card can never close on its own.
    if (closeVerdict.levelHandoff) return { handoff: true, reason: closeVerdict.levelHandoff.reason, why: `Its test passed (\`${target.verifyCmd}\`). ${closeVerdict.levelHandoff.why}` };
    if (/comments were added after/.test(closeVerdict.reason)) return { handoff: true, reason: 'human-comment-after-stamp', why: `Its test passed (\`${target.verifyCmd}\`) but someone commented after the stamp, so the nightly run will not close it on its own.` };
  }
  return no('nothing to hand off');
}

const HANDOFF_ASK = 'Worker: write a real VERIFY command (a test, not a file-exists check) that proves the work held, or close the card with evidence that it did.';
function buildHandoffComment({ why, now = new Date(), by = 'the nightly acceptance re-check (BRO-6853)', ask = HANDOFF_ASK } = {}) {
  return [
    `${RECHECK_HANDOFF_MARKER}`,
    `Handed to a worker by ${by} on ${now.toISOString().slice(0, 10)}.`,
    why,
    ask,
  ].join('\n');
}

/** Best-effort: the hand-off already happened, so a failed unpark is reported, never thrown. */
async function runUnpark(unpark) {
  if (!unpark) return null;
  try { await unpark(); return null; } catch (e) { return String((e && e.message) || e).slice(0, 200); }
}

async function handoffCard({ identifier, why, by, ask, linearBrainMain, now, getIssue, updateIssue } = {}) {
  const comment = buildHandoffComment({ why, now, by, ask });
  const main = linearBrainMain || require('../linear-brain.js').main;
  const realExit = process.exit;
  let firstCode = null;
  let unpark = null;
  process.exit = (code) => {
    if (firstCode === null) firstCode = code == null ? 0 : code;
    throw new ExitTrap(firstCode);
  };
  try {
    // The run can take minutes after the fetch: do not move a card someone has since started or a parallel run already moved.
    if (getIssue !== null) {
      const issue = await (getIssue || require('./linear-client').getIssue)(identifier);
      const name = issue && issue.state && issue.state.name;
      if (!HANDOFF_STATE_NAMES.includes(name)) return { handedOff: false, error: `card is ${name || 'unknown'} now, not Paused/Backlog`, comment };
      // BRO-8966 (ship-check): a hold added while the recheck ran wins over the decision made on the old snapshot.
      if (issue && isHeldForHandoff(issue.description)) return { handedOff: false, error: 'card was parked or given an owner question since the board was read', comment };
      // BRO-7595: a Todo card still carrying the filer's PARKED line is blocked for every worker
      // (cloud-worker-pick PARKED_SENTINEL) for 3 days. Clear it the way filing straight into Todo
      // does (linear-issue-create.js unparkDescription), AFTER the move: if the move fails the card
      // keeps its line untouched, and if the unpark fails the card is still handed off.
      const hd = require('./headless-dispatchability.js');
      if (issue && issue.id && hd.hasOnlyMachinePark(issue.description)) {
        const read = getIssue || require('./linear-client').getIssue;
        const write = updateIssue || require('./linear-client').updateIssue;
        const tag = `BRO-7595 recheck handoff ${(now || new Date()).toISOString().slice(0, 10)}`;
        unpark = async () => {
          // Re-read so an edit made since the first read is not overwritten.
          const fresh = await read(identifier);
          if (!fresh || !hd.hasOnlyMachinePark(fresh.description)) return;
          const { unparkDescription } = require('./linear-drain-parked.js');
          await write(fresh.id || issue.id, { description: unparkDescription(fresh.description, tag) });
        };
      }
    }
    // Bounded: a stalled Linear call must not hold the CI step until the hard kill drops the summary row.
    await Promise.race([
      main(['update', identifier, '--state', 'Todo', '--comment', comment]),
      new Promise((_, rej) => setTimeout(() => rej(new Error('handoff timed out after 30s')), 30000).unref()),
    ]);
    return { handedOff: true, error: null, comment, unparkError: await runUnpark(unpark) };
  } catch (err) {
    if (err instanceof ExitTrap) {
      const ok = err.exitCode === 0;
      return { handedOff: ok, error: ok ? null : `linear-brain update exited ${err.exitCode}`, comment, unparkError: ok ? await runUnpark(unpark) : null };
    }
    return { handedOff: false, error: String((err && err.message) || err).slice(0, 200), comment };
  } finally {
    process.exit = realExit;
  }
}

module.exports = { EARLY_HOLD_MAX_DAYS, earlyWindowHold, HANDOFF_STATE_NAMES, HANDOFF_GRACE_DAYS, MAX_REHANDOFFS, handoffIndexesAfterStamp, pastDateHold, decideHandoff, buildHandoffComment, handoffCard };
