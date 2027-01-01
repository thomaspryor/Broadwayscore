/**
 * linear-done-gate.js — the enforcement point for BRO-457: may THIS
 * `linear-brain.js update --state <name>` call actually land a
 * completed-type state?
 *
 * Pure glue, no I/O. scripts/linear-brain.js's update command supplies the
 * target state's `type` (from Linear's own team.states, already fetched
 * during resolveState) plus the issue's description and any --comment text
 * being posted in the same call, and this file wires them through
 * done-semantics-gate.js's evaluateDoneTransition() — the module BRO-379
 * built and unit-tested but never called from anywhere (that's the drift
 * risk this ticket exists to close).
 *
 * Only gates a transition INTO a `type: 'completed'` state. Linear's state
 * types are per-team but stable across renames (linear-cap-policy.js and
 * linear-dispatch.js already key on `stateType === 'completed'` for the same
 * reason) — matching on the literal name "Done" would silently stop gating
 * the moment a team renamed that column, same trap linear-state-resolve.js's
 * header explains for the state-name lookup itself.
 *
 * commentText is folded in because the established close flow (both
 * notion-brain.js and this file's own caller) posts the closing comment and
 * THEN moves the state, in the same CLI invocation — a closer recording
 * `--comment "PR-EVIDENCE: merged deployed checked (url)"` together with
 * `--state Done` must have that comment count as evidence in the same call,
 * not require a second round-trip that reads it back from Linear first.
 *
 * existingComments is separate from commentText for the same reason: evidence
 * recorded on the issue in an EARLIER call (e.g. an operator posts
 * "PR-EVIDENCE: ..." today, comes back tomorrow to move the state with no
 * --comment at all) must still count. linear-client.js's getIssue() already
 * fetches `comments(first: 50) { nodes { body } }` on every call (20 before
 * BRO-2543 widened the shared query; note this gate got slightly MORE
 * permissive as a side effect, since it now scans 30 more comments of the
 * same issue for the evidence it is looking for) (ship-check
 * finding on the first version of this gate, which read description +
 * in-flight commentText only and would silently re-refuse a close whose
 * evidence was sitting right there in issue history) — the caller MUST pass
 * those bodies pre-sorted OLDEST FIRST by createdAt (e.g. via
 * linear-dispatch.js's sortedCommentBodies(issue) — Linear's comments
 * connection is not createdAt-ascending by default, same gotcha
 * sortedCommentBodies's own header documents), this file does no I/O of its
 * own.
 *
 * BRO-3155: description+comments used to be flattened into one string and
 * handed to evaluateDoneTransition as `notes`, which pooled every acceptance
 * candidate from every document instead of letting a later comment supersede
 * an earlier broken one. Kept separate now (`notes` vs `comments`) so
 * evaluateDoneTransition can apply evaluateVerifiability's newest-first
 * precedence — the same one the dispatch gate (linear-next.js) already gets.
 * extractPrRef still scans the flattened, chronologically-ordered text: its
 * own "last marker wins" rule already gives newest-wins semantics as long as
 * the documents it sees are in true chronological order, which they are now
 * that existingComments is contractually sorted.
 *
 * BRO-3885: evaluateDoneTransition's VERIFY_CMD_RECORDED verdict only proves
 * the command's SHAPE is safe (evaluateVerifiability never runs anything) —
 * the Notion→Linear migration carried that shape check but dropped Notion's
 * execution half (scripts/lib/close-time-verify.js, wired into
 * notion-brain.js's `update --status Done`), so a Linear card closed Done on
 * a VERIFY: line naming a file that had never been created (BRO-3471, twice).
 * applyCmdExecution() closes that gap the same way verifyEvidence already
 * closes it for PR claims: this file stays pure and calls whatever
 * verifyCmdEvidence(cmd) it's handed, real I/O built by
 * linear-cmd-execution.js's makeVerifyCmdEvidence() and wired in by both
 * CLIs. No verifier injected => refused, not trusted (same fail-closed
 * default as verifyEvidence).
 */

'use strict';

const { evaluateDoneTransition, isMergedDeployedChecked, VERDICTS } = require('./done-semantics-gate.js');
const { extractPrRef } = require('./linear-pr-evidence.js');
const uxResolution = require('./ux-walkthrough-resolution.js');
const inboxResolution = require('./inbox-review-resolution.js');
const frictionResolution = require('./friction-card-resolution.js');

const { releaseOnlySha, releaseRunId } = require('./release-run-evidence');

/**
 * A VERIFY_CMD_RECORDED verdict from evaluateDoneTransition only proves the
 * command's SHAPE is safe and runnable-looking — it never runs it (BRO-3885:
 * that execution gap is exactly what let BRO-3471 close Done twice on a
 * command naming a file that didn't exist). Anything else (PR evidence,
 * BLOCKED_NO_EVIDENCE) is returned unchanged; only this verdict names a `cmd`
 * that this file can still act on.
 *
 * @param {ReturnType<typeof evaluateDoneTransition>} result
 * @param {((cmd:string) => {allowed:boolean, verdict?:string, reason?:string})|undefined} verifyCmdEvidence
 *   Built by linear-cmd-execution.js makeVerifyCmdEvidence() and wired in by
 *   both CLIs, mirroring verifyEvidence below. With none injected, the claim
 *   is refused rather than trusted on shape alone — same fail-closed default
 *   as the PR-evidence branch.
 * @returns {ReturnType<typeof evaluateDoneTransition>&{cmdExecution?:object}}
 */
function applyCmdExecution(result, verifyCmdEvidence) {
  if (!result || result.verdict !== VERDICTS.VERIFY_CMD_RECORDED || !result.cmd) return result;
  if (typeof verifyCmdEvidence !== 'function') {
    return {
      ...result,
      allowed: false,
      verdict: 'verify-cmd-unexecuted',
      reason:
        `a VERIFY command is recorded (\`${result.cmd}\`) but no execution verifier was wired into this call, ` +
        'so it was never run against origin/main — a recorded command\'s shape alone is not done-evidence.',
    };
  }
  const execResult = verifyCmdEvidence(result.cmd);
  if (execResult && execResult.allowed === true) {
    return { ...result, cmdExecution: execResult };
  }
  // BRO-5837: an infra timeout never ran the command, so "was executed ... and
  // did not pass" would contradict the reason it carries.
  const neverRan = execResult && execResult.verdict === 'verify-cmd-infra-timeout';
  return {
    ...result,
    allowed: false,
    verdict: (execResult && execResult.verdict) || 'verify-cmd-failed',
    reason: neverRan || (execResult && execResult.verdict && (/^(?:ux|inbox|friction)-resolution-/.test(execResult.verdict)))
      ? execResult.reason
      : `recorded acceptance command \`${result.cmd}\` was executed against a fresh origin/main checkout and did not pass: ` +
        `${(execResult && execResult.reason) || 'no result from the execution verifier'}`,
    cmdExecution: execResult || null,
  };
}

/**
 * @param {{targetStateType:string, description?:string, commentText?:string, existingComments?:string[],
 *          verifyEvidence?: (prRef:object) => {verified:boolean|null, reason:string},
 *          verifyCmdEvidence?: (cmd:string) => {allowed:boolean, verdict?:string, reason?:string}}} args
 *   existingComments must be oldest-first (see file header).
 *   verifyEvidence: does the cited commit/PR actually sit on origin/main?
 *   Built by done-evidence-verify.js makeVerifyEvidence() and wired in by
 *   BOTH CLIs (linear-brain.js update, linear-session.js report). This file
 *   stays pure: with no verifier injected, a full PR-EVIDENCE claim is
 *   UNVERIFIED and refused — never silently trusted. Before this existed the
 *   three words "merged deployed checked" closed an issue on their own, and
 *   dozens of Done cards whose work never landed were found by hand (2026-09).
 *   verifyCmdEvidence: does the issue's recorded VERIFY command actually PASS
 *   when run against a fresh origin/main checkout? Built by
 *   linear-cmd-execution.js makeVerifyCmdEvidence() and wired in by both
 *   CLIs (BRO-3885) — see applyCmdExecution above.
 * @returns {{gated:false}|({gated:true}&ReturnType<typeof evaluateDoneTransition>&{verification?:object,cmdExecution?:object})}
 *   gated:false means this call is not moving into a completed-type state at
 *   all, so the gate has nothing to say — evaluateDoneTransition is not even
 *   called. When gated:true, the rest of the object is exactly
 *   evaluateDoneTransition's return shape (allowed/verdict/cmd/reason), plus
 *   `verification` (the verifier's own result) when PR evidence was checked,
 *   and/or `cmdExecution` when a recorded command was actually run.
 */
function checkDoneEvidence({ targetStateType, title = '', description = '', commentText = '', existingComments = [], verifyEvidence, verifyCmdEvidence } = {}) {
  if (targetStateType !== 'completed') return { gated: false };

  const comments = [...(Array.isArray(existingComments) ? existingComments : []), commentText].filter(Boolean);
  // BRO-9059: an iPhone-app card (app-repo PR-EVIDENCE commit, the BRO-8796 signal) runs its
  // recorded check in the app clone; its VERIFY names app-repo tests absent from web main.
  // THIS close comment only, same scope as recordedCheckCloseCheck: an old app PR-EVIDENCE line
  // elsewhere on a web card must not send its web VERIFY to the app clone (ship-check finding).
  if (typeof verifyCmdEvidence === 'function' && APP_REPO_EVIDENCE_RE.test(commentText || '')) {
    const runVerifyCmd = verifyCmdEvidence;
    // BRO-9883: the parity check is a web script that reads the app repo itself.
    verifyCmdEvidence = (cmd) => runVerifyCmd(cmd, WEB_SIDE_APP_CHECK_RE.test(cmd) ? undefined : { repo: 'app' });
  }
  const checks = [
    { re: /^node scripts\/lib\/ux-walkthrough-resolution\.js --key=([a-f0-9]{32})$/, name: 'ux',
      valid: key => /^UX audit:/.test(title) && description.split('\n').includes(`UX-FINDING: ${key}`),
      invalid: 'the finding key is not on this UX walkthrough card', resolve: uxResolution.resolutionForIssue },
    { re: /^node scripts\/lib\/inbox-review-resolution\.js --key=([a-z0-9][a-z0-9-]{0,159})$/, name: 'inbox',
      valid: key => { try { return /^From the inbox:/.test(title) && description.split('\n').includes(inboxResolution.keyFromSlug(key)); } catch { return false; } },
      invalid: 'the finding key is not on this inbox card', resolve: inboxResolution.resolutionForIssue },
    { re: /^node scripts\/lib\/friction-card-resolution\.js --key=([a-f0-9]{32})$/, name: 'friction',
      valid: key => description.split('\n').includes(`FRICTION-FINDING: ${key}`) && /^Tags: friction,.*\bfhash:[a-f0-9]{8}\b/m.test(description),
      invalid: 'the finding key is not on this PostHog friction card', resolve: frictionResolution.resolutionForIssue },
  ];
  const verifyWithIssue = (cmd) => {
    for (const check of checks) {
      const match = check.re.exec(cmd);
      if (!match) continue;
      if (!check.valid(match[1])) return { allowed: false, verdict: `${check.name}-resolution-invalid-card`, reason: check.invalid };
      const resolution = check.resolve({ description, comments: { nodes: comments.map((body, i) => ({ body, createdAt: new Date(i).toISOString() })) } });
      return { allowed: resolution.ok, verdict: `${check.name}-resolution-${resolution.ok ? 'passed' : 'missing'}`, reason: resolution.reason };
    }
    return typeof verifyCmdEvidence === 'function' ? verifyCmdEvidence(cmd) : null;
  };
  const execute = (result) => applyCmdExecution(result,
    checks.some(check => check.re.test(result.cmd || '')) ? verifyWithIssue : verifyCmdEvidence);
  const combinedText = [description, ...comments].filter(Boolean).join('\n');
  const prRef = extractPrRef(combinedText);

  if (isMergedDeployedChecked(prRef)) {
    const verification = typeof verifyEvidence === 'function'
      ? verifyEvidence(prRef)
      : { verified: null, reason: 'no evidence verifier wired into this call, so the cited commit/PR cannot be checked against origin/main' };
    if (!verification || verification.verified !== true) {
      // The PR claim is out. A runnable acceptance command is still real
      // evidence in its own right (the nightly recheck re-runs it against a
      // fresh main), so evaluate that path with the rejected claim EXCLUDED —
      // otherwise the refusal below would tell the operator to add a VERIFY:
      // line that this same branch would then never look at.
      const viaCmd = execute(evaluateDoneTransition({ prRef: null, notes: description, comments }));
      if (viaCmd.allowed) {
        // Allowed on the command's strength — but a PROVEN-false PR claim
        // sitting next to it is worth saying out loud, not swallowing.
        // Warn on ANY ref proven not-on-main, not only when the overall verdict
        // is false — one unresolvable sibling token would otherwise turn a
        // proven-false claim into a silent unknown.
        const provenFalse = verification && (verification.verified === false
          || (Array.isArray(verification.checked) && verification.checked.some(c => c && c.onMain === false)));
        const warning = provenFalse
          ? `PR-EVIDENCE on this issue cites a commit/PR that is NOT on origin/main (${verification.reason}); Done is allowed only because a VERIFY: command is recorded (${viaCmd.cmd}).`
          : null;
        return { gated: true, ...viaCmd, verification, ...(warning ? { warning } : {}) };
      }
      const definite = verification && verification.verified === false;
      // viaCmd.cmd being set (even though viaCmd.allowed is false here) means
      // a command WAS found and applyCmdExecution rejected it — either it
      // failed execution, or no verifier was wired in — a materially
      // different problem than "no command was ever recorded", and the
      // generic "add a VERIFY: line" suggestion below would mislead an
      // operator who already did exactly that. Lead with viaCmd's own reason.
      const cmdReason = viaCmd.cmd ? viaCmd.reason : null;
      return {
        gated: true,
        allowed: false,
        verdict: cmdReason ? viaCmd.verdict : (definite ? 'pr-evidence-not-on-main' : 'pr-evidence-unverified'),
        cmd: viaCmd.cmd || null,
        // BRO-10469: the command's failure must not hide that the PR claim was rejected too. A verified
        // PR-EVIDENCE line closes a card whose own check only counts quiet days; workers citing a sibling
        // card's commit saw just the red check and parked four finished fixes as unclosable.
        reason: (cmdReason && `${cmdReason}\n\nThe PR-EVIDENCE line on this card was NOT accepted either: ` +
          `${verification ? verification.reason : 'verifier returned nothing'}. An accepted PR-EVIDENCE line does not need ` +
          'that command to pass (the other close checks still apply): cite the landed commit on origin/main whose message ' +
          'names this issue. If the commit could only not be looked up, run the close again.') ||
          (`PR-EVIDENCE was not confirmed on origin/main: ${verification ? verification.reason : 'verifier returned nothing'}. ` +
          'Post a new comment citing the commit that is actually on origin/main, exactly like this: ' +
          'PR-EVIDENCE: merged deployed checked (https://github.com/<owner>/<repo>/commit/<sha>) ' +
          '— a bare SHA of at least 11 hex characters (`git log --abbrev=11`) or a merged PR URL also works; 7-char SHAs are not accepted bare. ' +
          'Or add a line `VERIFY: node --test <the test file this work added>`. ' +
          'Or, as the owner, --force "<reason>".'),
        verification,
        ...(viaCmd.cmdExecution ? { cmdExecution: viaCmd.cmdExecution } : {}),
      };
    }
    const result = evaluateDoneTransition({ prRef, notes: description, comments });
    return { gated: true, ...result, verification };
  }

  const result = execute(evaluateDoneTransition({ prRef, notes: description, comments }));
  // BRO-10469 cousin: a partial claim (say, no "checked") must be named next to the red check too.
  if (prRef && result.cmd && result.allowed === false) {
    result.reason += '\n\nThe PR-EVIDENCE line on this card was NOT accepted either: it must say merged, deployed and checked.';
  }
  return { gated: true, ...result };
}

// BRO-7103: closing one more case of a problem that keeps coming back.
// ADVISORY until recurrence-classes.js CLOSE_GATE_BLOCKING_FROM (adds a
// `warning`), then it refuses while the snapshot is fresh;
// RECURRENCE_CLOSE_GATE=advisory rolls that back. Linked = the root-cause card's id
// is named in the description, an earlier comment or the close comment.
// Reads the detector's committed snapshot; any read error fails open.
function loadRecurrenceSnapshot() {
  try {
    // RECURRENCE_CLASSES_PATH: tests point this at a fixture so they never read the bot ledger (live-data-lane).
    const p = process.env.RECURRENCE_CLASSES_PATH || require('path').join(__dirname, '../../data/audit/recurrence-classes.json');
    return JSON.parse(require('fs').readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function recurrenceWarning({ identifier, description = '', commentText = '', existingComments = [], recurrenceSnapshot, nowMs = Date.now() }) {
  if (!identifier) return null;
  try {
    const rc = require('./recurrence-classes.js');
    const snap = recurrenceSnapshot === undefined ? loadRecurrenceSnapshot() : recurrenceSnapshot;
    const text = [description, ...(Array.isArray(existingComments) ? existingComments : []), commentText].join('\n');
    const named = text.match(/\bBRO-\d+\b/g) || [];
    const blocking = rc.recurrenceCloseBlocking(snap, nowMs);
    const message = rc.recurrenceCloseWarning(identifier, snap, named, blocking);
    return message ? { message, blocking } : null;
  } catch {
    return null;
  }
}

// BRO-7103 item 8: a fix card's close should name its root cause, the guard
// in the landed diff that covers the class, red-then-green proof and the
// cousins searched (lib/root-cause-close.js). Advisory until its blocking
// date, then it refuses; ROOT_CAUSE_CLOSE_GATE=advisory rolls that back.
// Needs the card title from the caller; any error fails open.
function rootCauseCloseCheck({ identifier, title, description = '', commentText = '', existingComments = [], landedFiles = null, nowMs = Date.now() } = {}) {
  if (!title) return null;
  try {
    const rcc = require('./root-cause-close.js');
    const texts = [description, ...(Array.isArray(existingComments) ? existingComments : []), commentText];
    const r = rcc.checkRootCauseClose({ title, texts, landedFiles });
    // BRO-9895: a closer that only re-runs the card's check warns, never strands the card open.
    const blocking = rcc.rootCauseCloseBlocking(nowMs, process.env, r) && !require('./red-cause-tag.js').isCheckOnlyClose(commentText);
    const message = rcc.rootCauseCloseMessage(identifier, r, blocking);
    return message ? { message, blocking, summary: rcc.rootCauseCloseSummary(identifier, r, blocking), missing: r.missing } : null;
  } catch {
    return null;
  }
}

// BRO-7102 item 5: a main test.yml red card's close must say why main went
// red (CAUSE: data-drift | stale-test | landing-collision | flake | infra), so
// ci-green-rate.js --cause-mix can count it. Advisory until
// RED_CAUSE_BLOCKING_FROM (red-cause-tag.js), then it refuses;
// RED_CAUSE_CLOSE_GATE=advisory rolls that back. Automated closers only warn.
// Any error fails open. Returns { message, blocking } or null.
function redCauseCloseCheck({ identifier, title, description = '', commentText = '', existingComments = [], nowMs = Date.now(), env = process.env } = {}) {
  if (!title) return null;
  try {
    const { checkRedCauseClose } = require('./red-cause-tag.js');
    // existingComments come oldest first (sortedCommentBodies); the close comment is newest of all.
    const texts = [description, ...(Array.isArray(existingComments) ? existingComments : []), commentText];
    const r = checkRedCauseClose({ identifier, title, description, texts, commentText, nowMs, env });
    return r.message ? { message: r.message, blocking: r.blocking } : null;
  } catch {
    return null;
  }
}

function addWarning(result, w) {
  return { ...result, warning: result.warning ? `${result.warning}\n${w}` : w };
}

// BRO-7697: a card closed on verified PR-EVIDENCE never has its recorded check RUN, so it could close
// naming a test that never reached main (33 of the 37 missing-path "unverifiable" recheck rows were
// absent on their FIRST nightly recheck). Cheap guard: the paths the recorded check names must exist
// on origin/main. ADVISORY until CHECK_ON_MAIN_BLOCKING_FROM, then it refuses; CLOSE_CHECK_ON_MAIN_GATE=advisory
// rolls that back. Fails open: no verifier wired, a git error or no recorded check means no finding.
const CHECK_ON_MAIN_BLOCKING_FROM = '2026-11-25';

const WEB_SIDE_APP_CHECK_RE = /^node scripts\/check-app-parity-resolved\.js(?:\s|$)/;
const APP_REPO_EVIDENCE_RE = /PR-EVIDENCE:[^\n]*github\.com\/thomaspryor\/broadwayscorecard-app\/commit\/[0-9a-f]{7,40}/i;

function recordedCheckCloseCheck({ description = '', commentText = '', existingComments = [], pathsOnMain, nowMs = Date.now(), env = process.env } = {}) {
  if (typeof pathsOnMain !== 'function') return null;
  try {
    const comments = [...(Array.isArray(existingComments) ? existingComments : []), commentText].filter(Boolean);
    const rec = evaluateDoneTransition({ prRef: null, notes: description, comments });
    if (!rec || rec.verdict !== VERDICTS.VERIFY_CMD_RECORDED || !rec.cmd) return null;
    // BRO-8796: an iPhone-app card closes on an app-repo commit; its check names app paths, never on Broadwayscore main.
    if (APP_REPO_EVIDENCE_RE.test(commentText)) return null;
    const found = pathsOnMain(rec.cmd);
    const missing = found && Array.isArray(found.missing) ? found.missing : [];
    if (!missing.length) return null;
    const blocking = env.CLOSE_CHECK_ON_MAIN_GATE !== 'advisory' && nowMs >= Date.parse(`${CHECK_ON_MAIN_BLOCKING_FROM}T00:00:00Z`);
    return {
      blocking,
      message: `The check recorded on this card (\`${rec.cmd}\`) names ${missing.map((m) => `\`${m}\``).join(', ')}, which is not on origin/main. ` +
        'A card closed like this can never be re-verified (the nightly recheck reports it as unverifiable). ' +
        'Land the test first, or change the VERIFY line to a test that exists on main.' +
        (blocking ? '' : ` Advisory now; refused from ${CHECK_ON_MAIN_BLOCKING_FROM}.`),
    };
  } catch {
    return null;
  }
}

// BRO-7994: a card that declares its launch depends on a setting outside the repo (an OUTSIDE-SETTING: line, which the
// Stop check asks for) may close only once that setting is seen working: a LIVE-CHECK: line citing 2+ successes (the
// Stop check matched its numbers against a live read) or a real acceptance command this gate executed (not test -f /
// ls). A RECHECK-AFTER does not clear it: that card belongs in Paused until the recheck passes. Incident: BRO-6917 Part 5 (Google One Tap)
// carried RECHECK-AFTER 30 days out with `test -f`; 14 of 14 real attempts were refused that day.
// ADVISORY until OUTSIDE_SETTING_BLOCKING_FROM, then it refuses; OUTSIDE_SETTING_DONE_GATE=advisory rolls that back.
const OUTSIDE_SETTING_BLOCKING_FROM = '2026-11-28';

function outsideSettingCloseCheck({ description = '', commentText = '', existingComments = [], nowMs = Date.now(), env = process.env } = {}, result = {}) {
  try {
    const os = require('./outside-setting.js');
    const text = [description, ...(Array.isArray(existingComments) ? existingComments : []), commentText].filter(Boolean).join('\n');
    const declared = os.declaration(text);
    if (!declared) return null;
    if (os.bypass(text)) return null;
    if (os.liveCheckClaims(text).length) return null;
    if (result.cmdExecution && os.acceptanceIsReal(result.cmd)) return null;
    // A future RECHECK-AFTER is a reason to PAUSE the card, not proof at Done time (ship-check, Codex): it never
    // clears this check; the recheck reason is only reported.
    const recheck = os.recheckAcceptanceOk(text, new Date(nowMs));
    const blocking = env.OUTSIDE_SETTING_DONE_GATE !== 'advisory' && nowMs >= Date.parse(`${OUTSIDE_SETTING_BLOCKING_FROM}T00:00:00Z`);
    return {
      blocking,
      message: `This card says the launch depends on an outside setting ("${declared.slice(0, 100)}") and nothing on it shows that setting working for real users. ` +
        'Add a LIVE-CHECK: line with 2+ real successes read from live data after the land, or leave the card Paused (not Done) with RECHECK-AFTER within 7 days and a VERIFY command that checks the live effect ' +
        `(recheck: ${recheck.reason}).` + (blocking ? '' : ` Advisory now; refused from ${OUTSIDE_SETTING_BLOCKING_FROM}.`),
    };
  } catch {
    return null;
  }
}

// BRO-8079: a data-count card (title or acceptance names a queue size, gap count, % coverage,
// "promotes N") closed Done on a unit-test VERIFY while its count never moved (BRO-7930: 6,838 waiting,
// Done, then 6,786 a day later). Such a card needs a measured `EFFECT: <before> -> <after>` line naming
// the command, or it stays Paused with RECHECK-AFTER. BLOCKING now; DATA_EFFECT_DONE_GATE=advisory rolls
// it back. A worker Outcome that reports a rate on real data needs a SAMPLE-AUDIT: block of 20+ urls
// (BRO-8065's "98% settled" sample found wrong settles). ADVISORY until SAMPLE_AUDIT_BLOCKING_FROM;
// SAMPLE_AUDIT_DONE_GATE=advisory rolls that back. Any error fails open.
const SAMPLE_AUDIT_BLOCKING_FROM = '2026-11-29';

// A check that only runs unit tests cannot measure a data count (the BRO-7930 loop: the nightly recheck
// re-ran `node --test ...`, passed, and the queue never moved).
// Gemini ship-check: also the other safe-form checks that measure code, not data.
const UNIT_TEST_CMD_RE = /\bnode\s+--test\b|\.test\.(?:m?[jt]s|tsx?|sh)\b|\b(?:vitest|jest|mocha)\b|\bplaywright\s+test\b|\bnpm\s+(?:run\s+)?(?:test|lint)\b|\brun-unit-tests\.js\b|^\s*test\s+-[efd]\b|\btsc\b|\bvalidate-data\.js\b/;

function dataEffectCloseCheck({ identifier, title = '', description = '', commentText = '', existingComments = [], nowMs = Date.now(), env = process.env } = {}, result = {}) {
  const out = [];
  try {
    const dec = require('./data-effect-close.js');
    const comments = [...(Array.isArray(existingComments) ? existingComments : []), commentText].filter(Boolean);
    const de = dec.checkDataEffect({ title, description, texts: comments });
    // Machine closers (the nightly acceptance recheck closing a Paused RECHECK-AFTER card on its
    // passing measurement command, the stuck-card closer) close on an EXECUTED check, which is the
    // path the refusal itself recommends, so they are warned, not refused (ship-check finding).
    // Weak count phrases ("12 reviews") warn too: they are common in ordinary titles.
    let automated = false;
    try { automated = require('./red-cause-tag.js').isAutomatedClose(commentText); } catch { /* not automated */ }
    // BRO-8079 reopen (Codex ship-check): a machine close on a unit-test-only check is not a measurement.
    // Only a command THIS gate executed counts (PR-EVIDENCE sweeps and stuck/board closers run nothing).
    const automatedOnMeasurement = automated && Boolean(result && result.cmdExecution && result.cmd) && !UNIT_TEST_CMD_RE.test(String(result.cmd));
    // DATA_EFFECT_COUNT_NOUN_GATE=advisory rolls back only the reopen's inferred rules (EFFECT: in the
    // description, number >= 10 next to a data noun), leaving the original strong phrases blocking.
    const inferredAdvisory = de && de.inferred && env.DATA_EFFECT_COUNT_NOUN_GATE === 'advisory';
    if (de && !de.ok) {
      out.push({ verdict: 'data-effect-unmeasured', blocking: de.strong && !automatedOnMeasurement && !inferredAdvisory && env.DATA_EFFECT_DONE_GATE !== 'advisory', message: dec.dataEffectMessage(identifier, de) });
    }
    const sa = dec.checkSampleAudit({ texts: comments });
    if (sa && !sa.ok) {
      const blocking = !automated && env.SAMPLE_AUDIT_DONE_GATE !== 'advisory' && nowMs >= Date.parse(`${SAMPLE_AUDIT_BLOCKING_FROM}T00:00:00Z`);
      out.push({ verdict: 'sample-audit-missing', blocking, message: dec.sampleAuditMessage(identifier, sa) + (blocking ? '' : ` Advisory now; refused from ${SAMPLE_AUDIT_BLOCKING_FROM}.`) });
    }
  } catch {
    return [];
  }
  return out;
}

// BRO-8525: a card carrying a VERIFY-PREPASSED marker for command X was filed with X already passing on
// origin/main, so a close that rides on X (executed green by this gate) proves nothing about the card's
// problem. Needs a different proof: verified PR-EVIDENCE, or a newer VERIFY that differs from X.
// BLOCKING now: it only fires on a card that explicitly recorded the marker. VERIFY_PREPASS_DONE_GATE=advisory
// rolls it back to a warning. Any error fails open.
function verifyPrepassCloseCheck({ description = '', commentText = '', existingComments = [], env = process.env } = {}, result = {}) {
  try {
    if (!result || result.allowed === false || !result.cmdExecution || !result.cmd) return null;
    const texts = [description, ...(Array.isArray(existingComments) ? existingComments : []), commentText];
    if (!require('./verify-prepass-guard.js').isPrepassed(result.cmd, texts)) return null;
    // BRO-8879: when PR-EVIDENCE WAS cited but did not verify, say why instead of telling the operator
    // to cite PR-EVIDENCE again (the usual cause: the landed commit does not name this card).
    let cited = '';
    try {
      if ('verification' in result && !(result.verification && result.verification.verified === true)) {
        const v = result.verification;
        const why = String((v && v.reason) || (v ? 'unverified' : 'verifier returned nothing')).slice(0, 300);
        cited = v && v.verified === false
          ? `PR-EVIDENCE was cited but not accepted (${why}); fix that evidence or post a newer VERIFY: line. `
          : `PR-EVIDENCE was cited but could not be checked (${why}); retry once the verifier works or post a newer VERIFY: line. `;
      }
    } catch { cited = ''; } // message detail only: never let it disable the refusal
    return {
      blocking: env.VERIFY_PREPASS_DONE_GATE !== 'advisory',
      message: `This card's VERIFY (\`${result.cmd}\`) was recorded as already passing before the work (VERIFY-PREPASSED), so its green result is not proof the card's problem is fixed. ` +
        cited +
        'Cite PR-EVIDENCE: merged deployed checked (<commit url>) for the landed fix, or post a newer VERIFY: line with a check that failed before the work.',
    };
  } catch {
    return null;
  }
}

/**
 * BRO-10359: a card for a problem that keeps coming back closes the day its fix is replayed on every past case, not after
 * 21 quiet days. So the replay is asked for here, where the close happens. The nightly recheck's own closes are exempt.
 */
function casesCoveredCloseCheck({ description = '', commentText = '', existingComments = [] } = {}) {
  try {
    if (require('./red-cause-tag.js').isCheckOnlyClose(commentText)) return null; // Codex did the fix, so it owes the replay
    const cc = require('./root-cause-cases-covered.js');
    const owed = cc.checkCasesCovered({ description, comments: existingComments, report: commentText, closing: true });
    return owed ? { blocking: cc.casesCoveredBlocking(), message: `${owed.reason} ${cc.CASES_COVERED_BRIEF}` } : null;
  } catch { return null; }
}

// BRO-10151: consulted only when there is NO evidence of any kind. A failed
// PR claim or a red/recorded check keeps its own refusal. The later close
// checks still apply to a card accepted here.
function releaseRunEvidence({ title = '', description = '', commentText = '', verifyReleaseRun } = {}, result = {}) {
  // A partial PR claim (merged, not checked) is also an offered claim that failed.
  if (result.verdict !== 'no-done-evidence' || result.cmd || /PR-EVIDENCE:/i.test(commentText || '')) return result;
  const sha = releaseOnlySha({ title, description });
  if (!sha) return result;
  const runId = releaseRunId(commentText);
  const refuse = (why) => ({ ...result, reason: `${result.reason}. This is a release-only card: ${why}` });
  if (!runId) {
    return refuse('cite the run that shipped it on its own line: RELEASE-EVIDENCE: https://github.com/thomaspryor/BroadwayScorecard-app/actions/runs/<id>');
  }
  if (typeof verifyReleaseRun !== 'function') return refuse('no release-run verifier is wired into this call');
  const checked = verifyReleaseRun({ sha, runId });
  if (!checked || checked.allowed !== true) return refuse((checked && checked.reason) || 'the verifier returned nothing');
  return { gated: true, allowed: true, verdict: 'release-run-evidence', reason: checked.reason, cmd: null };
}

/**
 * Every kind of proof this gate accepts, and nothing else: no close-hygiene checks. A new kind of evidence
 * belongs in here, because dead-end-card-handler.js asks this function whether a Done card carried proof
 * (BRO-9087: its own list of accepted kinds fell behind this gate twice).
 */
function evidenceForDone(args = {}) {
  return releaseRunEvidence(args, checkDoneEvidence(args));
}

function checkLinearDoneTransition(args = {}) {
  let result = evidenceForDone(args);
  if (args.targetStateType !== 'completed') return result;
  // Only when the recorded check was NOT executed by this very gate (the PR-EVIDENCE route).
  if (result.allowed !== false && !result.cmdExecution) {
    const cc = recordedCheckCloseCheck(args);
    if (cc) {
      result = cc.blocking
        ? { ...result, gated: true, allowed: false, verdict: 'recorded-check-not-on-main', reason: cc.message }
        : addWarning(result, cc.message);
    }
  }
  const vpp = verifyPrepassCloseCheck(args, result);
  if (vpp) {
    result = vpp.blocking
      ? { ...result, gated: true, allowed: false, verdict: 'verify-prepassed', reason: vpp.message }
      : addWarning(result, vpp.message);
  }
  // BRO-9010: the check in force must be the one locked at filing, or carry a VERIFY-CHANGE reason.
  const lv = require('./locked-verify.js').lockedVerifyCloseCheck(args);
  if (lv) {
    result = lv.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: 'locked-verify-changed', reason: lv.message }
      : addWarning(result, lv.message);
  }
  const osc = outsideSettingCloseCheck(args, result);
  if (osc) {
    result = osc.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: 'outside-setting-unseen', reason: osc.message }
      : addWarning(result, osc.message);
  }
  for (const de of dataEffectCloseCheck(args, result)) {
    result = de.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: de.verdict, reason: de.message }
      : addWarning(result, de.message);
  }
  // BRO-8774: a rolling alert card that already came back waits out 48 quiet hours.
  const flap = require('./alert-flap-close.js').flapCloseCheck(args);
  if (flap) {
    result = flap.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: require('./alert-flap-close.js').VERDICT, reason: flap.message }
      : addWarning(result, flap.message);
  }
  const rw = recurrenceWarning(args);
  if (rw) {
    if (rw.blocking && result.allowed !== false) {
      result = { ...result, gated: true, allowed: false, verdict: 'root-cause-not-named', reason: rw.message };
    } else {
      result = addWarning(result, rw.message);
    }
  }
  const cause = redCauseCloseCheck(args);
  if (cause) {
    result = cause.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: 'red-cause-missing', reason: cause.message }
      : addWarning(result, cause.message);
  }
  const cases = casesCoveredCloseCheck(args);
  if (cases) {
    result = cases.blocking && result.allowed !== false
      ? { ...result, gated: true, allowed: false, verdict: 'cases-not-covered', reason: cases.message }
      : addWarning(result, cases.message);
  }
  const rcc = rootCauseCloseCheck(args);
  if (rcc) {
    if (rcc.blocking && result.allowed !== false) {
      result = { ...result, gated: true, allowed: false, verdict: 'root-cause-missing', reason: rcc.message };
    } else {
      // rootCauseSummary: one line the caller repeats last (BRO-7132).
      result = { ...addWarning(result, rcc.message), rootCauseSummary: rcc.summary, rootCauseMissing: rcc.missing };
    }
  }
  return result;
}

module.exports = { checkLinearDoneTransition, evidenceForDone, casesCoveredCloseCheck, verifyPrepassCloseCheck, dataEffectCloseCheck, SAMPLE_AUDIT_BLOCKING_FROM, recordedCheckCloseCheck, CHECK_ON_MAIN_BLOCKING_FROM, outsideSettingCloseCheck, OUTSIDE_SETTING_BLOCKING_FROM, applyCmdExecution, recurrenceWarning, rootCauseCloseCheck, redCauseCloseCheck };
