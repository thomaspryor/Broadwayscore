#!/usr/bin/env node
// person-hold-ok-file decision-needed: usage text describing the ask format; asks nothing itself
/**
 * linear-session.js — session-level Linear reporting CLI (BRO-387 Phase 1).
 *
 * The Linear twin of scripts/notion-brain.js's create/update loop. Notion
 * enforces "every session has a card" with 13 hooks; Linear had nothing —
 * sessions could do real work and the board would never learn it happened.
 * This CLI is the I/O layer over scripts/lib/linear-session-reporting.js's
 * pure decision functions (planClaim/planCompletion/buildOutcomeCommentBody/
 * findIssueByExactTitle) and scripts/lib/linear-client.js's GraphQL calls —
 * same split as notion-brain.js (CLI + I/O) vs the pure guards it calls into.
 *
 * Usage:
 *   node scripts/linear-session.js claim --issue=BRO-123
 *   node scripts/linear-session.js claim --title="Ad hoc fix" --description="..." [--priority=2] [--project="Data"]
 *   node scripts/linear-session.js report --issue=<id-or-identifier> --status=<done|in-review|paused|blocked> \
 *     --summary="what changed" [--key-files="a.js,b.js"] [--verification="node --test ..."] \
 *     [--since=<ISO8601>]
 *   node scripts/linear-session.js ping
 *
 * `claim` prints a __LINEAR_ISSUE_ID__=<id> tagged marker (parsed by
 * ~/.claude/hooks/linear-issue-verify.sh to write the per-session "claimed"
 * sentinel); `report` prints the same marker to write the "reported"
 * sentinel — ~/.claude/hooks/linear-issue-required-stop.sh's refusal path
 * (evaluateSessionClose) gates on the REPORTED sentinel, not claimed, so a
 * session that claims and never reports still gets blocked at Stop.
 *
 * `report --since=<ISO8601 timestamp this session last knew the issue's
 * state>` runs scripts/lib/linear-staleness-check.js against the issue this
 * call already fetches (no extra round trip) and prints a loud stderr
 * warning — never blocks — when the card moved without this session seeing
 * it: reached a terminal state, or picked up comments after --since (BRO-3869,
 * filed after a sibling session concluded+shipped BRO-3456 while this session
 * was independently still investigating it and, on re-entry, proposed
 * reverting the already-shipped decision). Pass --since whenever this report
 * proposes or follows a production-impacting action (a flag change, a deploy,
 * an incident card) on a card you didn't just create — the warning is your
 * cue to re-read the issue's comments and surface any divergence to the
 * owner BEFORE that action lands, not after.
 *
 * Env: LINEAR_API_KEY in .env or environment (read lazily by linear-client.js).
 */

'use strict';

const linear = require('./lib/linear-client');
const { parseArgs: parseCliArgs } = require('./lib/cli-args.js');
const { createLinearIssue } = require('./lib/linear-issue-create');
const lsr = require('./lib/linear-session-reporting');
const { checkReportSummary } = require('./lib/report-summary-guard');
const chg = require('./lib/claim-holder-guard');
const { checkHiddenOwnerQuestion, checkReportAskJudged, promotedDecisionDescription } = require('./lib/report-owner-question-guard');
const { classifyPauseReport, ADVISORY_MARKER: PAUSE_GUARD_MARKER } = require('./lib/pause-report-guard');
const { checkLinearDoneTransition } = require('./lib/linear-done-gate');
const rootCauseClose = require('./lib/root-cause-close.js');
// Only a fix card pays for the git reads behind its landed-file list.
function landedFilesIfFix(issue) {
  if (!issue || !rootCauseClose.isFixCard({ title: issue.title })) return null;
  return rootCauseClose.landedFilesForCard(issue.identifier);
}
const { makeVerifyEvidence } = require('./lib/done-evidence-verify');
const { verifyReleaseRun } = require('./lib/release-run-evidence');
const { makeVerifyCmdEvidence } = require('./lib/linear-cmd-execution');
const { appendBypassRow, bypassCommentLine } = require('./lib/linear-gate-bypass-ledger');
const { sortedCommentBodies } = require('./lib/linear-dispatch.js');
const { checkIssueStaleness, newestComments } = require('./lib/linear-staleness-check');

const USAGE = `Usage:
  node scripts/linear-session.js claim --issue=BRO-123 [--worker-model=sonnet|opus|codex] [--force="<reason ≥10 chars>"]
    (claim on a card another live session holds is REFUSED, exit 8, naming the holder (BRO-7141); a holder idle 48h
     counts as dead (linear-reclaim-abandoned.js rule) and is claimable; --force overrides when you know it is dead)
  node scripts/linear-session.js claim --title="..." --description="..." [--priority=2] [--project="Name"] [--new-anyway="<reason ≥10 chars>"] [--verify-already-passes="<why ≥10 chars>"]
    (a --title claim that repeats an open card is refused with "already open: BRO-N";
     claim that card instead, or pass --new-anyway with why this is different work)
  node scripts/linear-session.js report --issue=<id-or-identifier> --status=<done|in-review|paused|blocked> --summary="..." [--key-files="a,b"] [--verification="..."] [--force="<reason ≥10 chars>"] [--since=<ISO8601>]
  node scripts/linear-session.js ping

  report --status=paused|blocked|in-review that says the owner must decide is REFUSED (exit 6, nothing posted)
  unless the summary or the card carries a real "DECISION NEEDED:" block (BRO-6402).

  report --status=paused|blocked|in-review that says the card waits on the owner after an OWNER-CLEARED: comment
  closed that question is REFUSED (exit 13, nothing posted) and prints the clearing (BRO-10568).

  report --status=paused|blocked on a Done or Canceled card is REFUSED (exit 11, nothing posted) unless --reopen=<why> is passed.
  report --status=paused|blocked that hands a step to "the next session/worker" without naming a block
  (owner decision, missing key or access, Mac-only hands, a RECHECK-AFTER wait on a named event,
  budget/spend) is flagged (BRO-6635): advisory now, PAUSE_GUARD_MODE=block refuses (exit 7).

  report --status=paused|in-review|blocked is REFUSED (exit 9, nothing posted) when its own VERIFY, or for
  paused|in-review the card's effective VERIFY after it, is a check that already passes on main
  (\`test -f\` on a file already there). Name a check that can still fail, "VERIFY: owner-judgment",
  or report done (BRO-7333). LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE=0 downgrades to a warning.

  report (or linear-brain.js update --comment) that parks proof behind a future RECHECK-AFTER stamp needs a
  "PROVE-NOW: \`<command this session ran>\` — <result>" line, or "PROVE-NOW-BLOCKED: <spend, real send, owner
  device, classifier, missing access, third party>", and a RECHECK date at most a day after "FIRST-REAL: YYYY-MM-DD"
  (BRO-9002). Advisory now; PROVE_NOW_GATE_MODE=block refuses (exit 10). PROVE_NOW_GATE_DISABLED=1 turns it off.

  report that names a new landed fix on a root-cause card (root-cause-class marker) is REFUSED (exit 12, nothing
  posted) from 2026-12-29 without "CASES-COVERED: N of M" (plus REMAINING: when N < M) or "ALARM-ONLY: <reason>".
  report --status=done is REFUSED (exit 5) unless the issue carries
  done-evidence: a "PR-EVIDENCE: merged deployed checked (<url>)" line, or a
  safe-form verification command in an "## Acceptance criteria" section /
  "VERIFY: <cmd>" line — read from the issue description, its existing
  comments, and this call's own outcome comment. Bypass with
  --force="<reason ≥10 chars>", or LINEAR_DONE_GATE_DISABLED=1 for automation
  that must not block (BRO-457).

  --since=<ISO8601>: when THIS session last knew the issue's state (its own
  claim time or last read/comment) — re-checked, never blocking, against the
  issue this call fetches. Warns on stderr and sets "staleness" in the
  printed JSON if the card reached a terminal state or picked up comments
  after that timestamp (BRO-3869) — pass it before a report that proposes a
  production-impacting action.`;

// Shared parser (BRO-2628). No boolean coercion here on purpose: this CLI's
// --force is a >=10-char bypass REASON string (length-gated in cmdReport),
// never an on/off switch, and every other flag takes a value.
// Flags each command reads (BRO-8506), checked in main() before any call.
const LINEAR_SESSION_FLAGS = {
  claim: ['issue', 'title', 'description', 'priority', 'project', 'new-anyway', 'verify-already-passes', 'worker-model', 'force'],
  report: ['issue', 'status', 'summary', 'key-files', 'verification', 'force', 'since', 'reopen'],
  ping: [],
};

function parseArgs(argv) {
  return parseCliArgs(argv, {});
}

async function resolveProjectId(name) {
  const projects = await linear.listProjects();
  const target = String(name).trim().toLowerCase();
  const match = projects.find((p) => p && String(p.name).trim().toLowerCase() === target);
  if (!match) {
    throw new Error(
      `No Linear project named "${name}" — known projects: ${projects.map((p) => p.name).join(', ') || '(none)'}`
    );
  }
  return match.id;
}

function splitKeyFiles(raw) {
  if (!raw) return [];
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function cmdClaim(args) {
  const team = await linear.getTeam();
  let issue = null;
  if (args.issue) {
    issue = await linear.getIssue(args.issue);
    if (!issue) throw new Error(`No Linear issue found for "${args.issue}"`);
  } else if (args.title) {
    // Exact-title dedup over ALL issues (open + closed) via linear.listIssues,
    // not linear-client.js's listOpenIssues() — that query filters OUT
    // completed/canceled issues AND its nodes don't even carry `id` (only
    // identifier/title/priority/url/updatedAt/state/labels — see
    // buildOpenIssuesQuery), so an "activate"/"noop" plan built from it would
    // pass `updateIssue(undefined, ...)`. Not linear-client.js's
    // searchIssues() either — that's built for the alert router's substring
    // conditionKey scan and would false-match a title that's merely a
    // substring of another.
    //
    // listIssues() itself returns `state` FLATTENED to a bare name string
    // plus a separate `stateType` field (see its mapping in linear-client.js)
    // — a different shape from getIssue()/listOpenIssues()'s `state:{name,
    // type}` object that planClaim expects. Verified live against BRO-387
    // (task notes: state comes back as "In Progress", stateType as
    // "started"). Re-nest before handing to findIssueByExactTitle/planClaim
    // so a Done/Canceled issue with a matching title is found and correctly
    // REOPENED, and an already-active one is correctly left as a noop
    // instead of every match being forced through 'activate'.
    const allIssues = (await linear.listIssues(team.id)).map((iss) => ({
      ...iss,
      state: { name: iss.state, type: iss.stateType },
    }));
    issue = lsr.findIssueByExactTitle(allIssues, args.title);
  } else {
    throw new Error(`claim requires --issue=BRO-N or --title="..."\n\n${USAGE}`);
  }

  // BRO-5730: --worker-model=sonnet|opus|codex adds a "Worker model:" line to the claim comment.
  const workerModel = typeof args['worker-model'] === 'string' ? args['worker-model'].toLowerCase() : null;
  if (workerModel && !lsr.WORKER_MODELS.includes(workerModel)) throw new Error(`--worker-model must be one of ${lsr.WORKER_MODELS.join('|')}`);

  const plan = lsr.planClaim({
    issue,
    states: team.states,
    requestedTitle: args.title,
    requestedDescription: args.description,
  });

  let result;
  let reclaimed = false;
  let takeoverNote = '';
  if (plan.action === 'create') {
    const projectId = args.project ? await resolveProjectId(args.project) : undefined;
    const priority = args.priority !== undefined ? Number(args.priority) : undefined;
    // createLinearIssue({dispatch:true}) always lands the new issue in the
    // 'unstarted' (Todo) state (linear-issue-create.js's pickStateForMode
    // contract — dispatch mode deliberately never picks 'started', see that
    // file's header). A claim means "start it now", so immediately move it
    // to the state planClaim already resolved (In Progress).
    // BRO-5488: a new card that repeats an open one is refused unless
    // --new-anyway says why it is different (same rule as linear-brain.js).
    const newAnyway = args['new-anyway'];
    if (newAnyway === true || (typeof newAnyway === 'string' && newAnyway.trim().length < 10)) {
      throw new Error('--new-anyway needs a reason of at least 10 characters (why this is not the open card it matched).');
    }
    const { issue: created } = await createLinearIssue({
      title: plan.title,
      description: newAnyway ? `${plan.description || ''}\n\nFiled with --new-anyway: ${newAnyway}`.trim() : plan.description,
      dispatch: true,
      source: 'session',
      claimed: true,
      priority,
      projectId,
      newAnyway: newAnyway || undefined,
      verifyAlreadyPasses: typeof args['verify-already-passes'] === 'string' ? args['verify-already-passes'] : undefined,
    });
    await linear.updateIssue(created.id, { stateId: plan.stateId });
    result = await linear.getIssue(created.identifier);
    if (!result) {
      // Read-after-write isn't guaranteed instant; the issue WAS created and
      // activated (both mutations above succeeded) — fall back to what
      // createIssue's own response gave us rather than crashing on
      // result.id below with an unhelpful TypeError.
      result = { id: created.id, identifier: created.identifier, url: null };
    }
  } else if (plan.action === 'activate') {
    if (plan.reopenedFromTerminal) {
      // BRO-3869: fires unconditionally on every claim of a previously-Done/
      // Canceled issue — no flag to remember, unlike report --since=. Print
      // BEFORE the mutation so the session reads why it was concluded
      // before doing anything else. issue.comments is only populated on the
      // --issue path (getIssue's query fetches it); the --title path's
      // listIssues() doesn't carry comments, so this degrades to the state
      // name + a pointer to the issue URL rather than silently saying nothing.
      console.error(`\n⚠️  ${issue.identifier} was "${plan.previousStateName}" (a concluded state) — you're reopening it.`);
      console.error('   Read why it was concluded before proceeding:');
      const comments = newestComments(issue, 3);
      if (comments.length > 0) {
        for (const c of comments) {
          const author = (c.user && c.user.name) || 'unknown';
          const snippet = String(c.body || '').replace(/\s+/g, ' ').slice(0, 200);
          console.error(`   [${c.createdAt}] ${author}: ${snippet}${snippet.length === 200 ? '…' : ''}`);
        }
      } else if (issue.url) {
        console.error(`   (no comment history fetched on this path — read ${issue.url} directly)`);
      }
      console.error('');
    }
    await linear.updateIssue(plan.issueId, { stateId: plan.stateId });
    result = issue;
  } else {
    result = issue;
    // BRO-5626: "noop" means the card was already started. Say who holds it, so a worker can tell
    // its parent's claim from another session's. The --title path's listIssues() carries no
    // comments, so re-read the card first. A noop posts nothing: the loser of a race must not
    // become the card's newest "Claimed by".
    let full = issue;
    if (!(issue.comments && (issue.comments.nodes || Array.isArray(issue.comments)))) {
      full = (await linear.getIssue(issue.identifier).catch(() => null)) || issue;
    }
    const holder = lsr.latestHolderComment(full);
    const ref = lsr.claimSessionRef();
    const own = !!holder && lsr.isSessionSpecificRef(ref) && String(holder.body).includes(ref);
    // BRO-7141: another live session holds it -> refuse (exit 8), naming the holder. Nothing is posted.
    const force = args.force;
    if (force === true || (typeof force === 'string' && force.trim().length < 10)) {
      throw new Error('--force needs a reason of at least 10 characters (why the holder is dead).');
    }
    const decision = chg.decideClaim({ issue: full, selfRef: ref, force: typeof force === 'string' });
    if (decision.action === 'refuse') {
      console.error(`\n❌ ${chg.refusalMessage(issue.identifier, decision)}\n`);
      process.exit(8);
    }
    if (decision.action === 'handoff' || decision.action === 'takeover') {
      // This session now holds it: post our claim so the next claimer sees us, not the dead or parent claim.
      takeoverNote = decision.action === 'takeover' && typeof force === 'string' ? `\nForced past ${decision.holder}'s claim: ${force.trim()}` : '';
      console.error(`[linear-session] ${issue.identifier}: ${decision.action} (${decision.reason}); previous holder ${decision.holder}.`);
      reclaimed = true;
    } else {
      console.error(holder
        ? `[linear-session] ${issue.identifier} is already "${plan.stateName}". Last holder${own ? ' (this session)' : ''}: [${holder.createdAt}] ${String(holder.body).slice(0, 200)}`
        : `[linear-session] ${issue.identifier} is already "${plan.stateName}" and no session left a claim comment. If your parent did not claim it for you, another session may hold it: check before working.`);
    }
  }
  // BRO-5626: leave a trace on the card so the next claimer sees who holds it. Never fails the claim.
  if (plan.action !== 'noop' || reclaimed) try {
    await linear.createComment(result.id, lsr.buildClaimComment({ sessionRef: lsr.claimSessionRef(), ts: new Date().toISOString(), workerModel }) + takeoverNote);
  } catch (e) {
    console.error(`[linear-session] WARN could not post the claim comment: ${e.message}`);
  }

  console.log(lsr.buildIssueIdMarker(result.id));
  console.log(
    JSON.stringify({
      id: result.id,
      identifier: result.identifier,
      url: result.url,
      action: plan.action,
      stateName: plan.stateName,
    })
  );
}

// deps.verifyEvidence / deps.verifyCmdEvidence: tests inject stubs; the CLI
// gets the real git/gh-backed verifier from done-evidence-verify.js and the
// real command executor from linear-cmd-execution.js (see the gate call
// below).
async function cmdReport(args, deps = {}) {
  if (!args.issue) throw new Error(`report requires --issue=<id-or-identifier>\n\n${USAGE}`);
  if (!args.status) throw new Error(`report requires --status=<done|in-review|paused|blocked>\n\n${USAGE}`);
  if (!args.summary) throw new Error(`report requires --summary="..."\n\n${USAGE}`);
  // Validate the STATUS VALUE (not just presence) before anything below runs
  // an I/O side effect — planCompletion() also validates, but only after
  // createComment() would already have posted. A typo'd --status previously
  // posted a real comment, then threw with no marker printed, leaving the
  // Stop-hook sentinel unwritten and a retry double-posting the comment.
  if (!lsr.VALID_STATUSES.has(args.status)) {
    throw new Error(
      `report: unknown --status "${args.status}" — expected one of ${[...lsr.VALID_STATUSES].join(', ')}\n\n${USAGE}`
    );
  }

  const summaryCheck = checkReportSummary({ status: args.status, summary: args.summary });
  if (!summaryCheck.valid) throw new Error(summaryCheck.reason);

  const issue = await linear.getIssue(args.issue);
  if (!issue) throw new Error(`No Linear issue found for "${args.issue}"`);

  // A paused/blocked report must not reopen a card another session already closed. Runs for machine
  // callers too (dispatch-watchdog): they skip the exit and get a refusal result instead.
  const closed = require('./lib/closed-card-report-guard').checkClosedCardReport({ status: args.status, issue, reopen: args.reopen });
  if (closed.refuse) {
    console.error(`\n❌ REFUSED (closed-card) — ${issue.identifier}: nothing was posted.\n\n${closed.reason}\n`);
    if (deps.skipOwnerQuestionGuard) return { refused: 'closed-card', issue: issue.identifier };
    process.exit(11);
  }

  // BRO-10568: "waiting on the owner" after someone cleared that question (skipped for machine callers, like the guards below).
  const cleared = deps.skipOwnerQuestionGuard ? { refuse: false } : require('./lib/cleared-ask-report-guard').checkClearedAskReport({
    status: args.status, summary: args.summary, verification: args.verification, comments: issue.comments && issue.comments.nodes,
  });
  if (cleared.refuse) {
    console.error(`\n❌ REFUSED (cleared-ask) — ${issue.identifier}: nothing was posted.\n\n${cleared.reason}\n`);
    process.exit(13);
  }

  // BRO-3869: re-check the issue this call JUST fetched (no extra round
  // trip) against when this session last knew its state, BEFORE the outcome
  // comment posts — so a session about to report a conclusion or a proposed
  // action sees the warning while it can still change what it's about to
  // post, not after. Opt-in (--since) rather than always-on: this needs the
  // session's own last-known timestamp, which report has no way to infer on
  // its own, and a session filing a brand-new card has nothing to compare
  // against yet. Never blocks — see linear-staleness-check.js's header.
  let staleness = null;
  if (args.since) {
    // checkIssueStaleness throws on a malformed/future --since (fail-closed
    // by design, so a typo doesn't silently report "clean") — but this
    // check is an optional, informational hint, not the point of this call.
    // Letting that throw propagate would abort the WHOLE report before the
    // outcome comment posts, taking down the mandatory Stop-hook-required
    // report over a bad flag on an optional add-on (code-review finding,
    // BRO-3869). Degrade to a warning instead; the report still goes out.
    try {
      staleness = checkIssueStaleness(issue, args.since);
      if (staleness.stale) {
        console.error(`\n⚠️  ${issue.identifier} changed since ${args.since} — re-read before proceeding:`);
        for (const s of staleness.signals) console.error(`   - ${s.detail}`);
        console.error('');
      }
    } catch (err) {
      console.error(`⚠️  --since=${args.since} could not be checked (${err.message}) — proceeding without the staleness check.`);
    }
  }

  // BRO-6402: refuse BEFORE the comment posts, so a retry with the block doesn't double-post.
  // deps.skipOwnerQuestionGuard: in-process machine callers (dispatch-watchdog safety net) must never exit here.
  let hidden = deps.skipOwnerQuestionGuard ? { hidden: false } : checkHiddenOwnerQuestion({
    status: args.status, summary: args.summary, verification: args.verification, description: issue.description,
  });
  // BRO-9896: a new question the rules let through is read by two models before it can reach the owner.
  if (!deps.skipOwnerQuestionGuard && !hidden.hidden && !hidden.advisory) {
    hidden = await (deps.checkReportAskJudged || checkReportAskJudged)({ status: args.status, summary: args.summary, verification: args.verification, description: issue.description });
  }
  if (hidden.advisory) console.error(`\n⚠️  ${hidden.advisory}\n`);
  if (hidden.hidden) {
    console.error(`\n❌ REFUSED (hidden-owner-question) — ${issue.identifier}: nothing was posted.\n\n${hidden.reason}\n`);
    process.exit(6);
  }

  // BRO-6635: a pause that hands a doable step to "the next session" without naming a block.
  // Advisory (CLAUDE.md §19): warn and tag the comment so would-refuse pauses are countable in
  // Linear; PAUSE_GUARD_MODE=block refuses before the post. The machine-caller skip covers it too.
  const pause = deps.skipOwnerQuestionGuard ? { wouldRefuse: false } : classifyPauseReport({
    status: args.status, summary: args.summary, verification: args.verification, description: issue.description,
  });
  if (pause.wouldRefuse && process.env.PAUSE_GUARD_MODE === 'block') {
    console.error(`\n❌ REFUSED (pause-handoff) — ${issue.identifier}: nothing was posted.\n\n${pause.reason}\n`);
    process.exit(7);
  }
  if (pause.wouldRefuse) console.error(`\n⚠️  pause-handoff (advisory) — ${issue.identifier}:\n${pause.reason}\n`);

  let body = lsr.buildOutcomeCommentBody({
    summary: args.summary,
    keyFiles: splitKeyFiles(args['key-files']),
    verification: args.verification,
    status: args.status,
    sessionRef: lsr.claimSessionRef(),
  });
  if (pause.wouldRefuse) body += `\n\n${PAUSE_GUARD_MARKER}`;
  // BRO-9002: proof parked behind a RECHECK-AFTER stamp needs a PROVE-NOW record or a named block.
  // Advisory tags the comment; block mode (fixable kinds, real session only) refuses before the post.
  if (!deps.skipOwnerQuestionGuard) {
    const pn = await (deps.checkDeferral || require('./lib/prove-now-gate').checkDeferral)({
      text: body, description: issue.description, label: `— ${issue.identifier}`,
    });
    if (pn.refuse) process.exit(10);
    if (pn.marker) body += `\n\n${pn.marker}`;
  }
  // BRO-7333: a report that leaves the card open must not leave it on a check that already passes
  // (`test -f` on a file already on main). Refused before the post, so a retry never double-posts.
  if (!deps.skipOwnerQuestionGuard && args.status !== 'done') {
    const vac = (deps.checkVacuousComment || require('./lib/vacuous-verify-comment-guard').checkVacuousComment)({
      newBody: body,
      description: issue.description,
      comments: sortedCommentBodies(issue),
      staysOpen: true,
      checkEffective: args.status === 'paused' || args.status === 'in-review',
    });
    if (vac.refuse) {
      console.error(`\n❌ REFUSED (vacuous-verify) — ${issue.identifier}: nothing was posted.\n\n${vac.reason}\n`
        + 'Override (logged as a warning): LINEAR_COMMENT_VACUOUS_VERIFY_REFUSE=0.\n');
      process.exit(9);
    }
    if (vac.reason) console.error(`\n⚠️  vacuous-verify (advisory) — ${issue.identifier}:\n${vac.reason}\n`);
  }
  // BRO-9605: an owner-judgment marker that asks nothing and names no date strands the card.
  if (!deps.skipOwnerQuestionGuard && args.status !== 'done') {
    const ojp = require('./lib/owner-judgment-park.js');
    if (ojp.ownerJudgmentCommentRefused({ comment: body, description: issue.description, comments: sortedCommentBodies(issue) })) {
      console.error(`\n❌ ${issue.identifier}: ${ojp.OWNER_JUDGMENT_COMMENT_REFUSAL}\n`);
      process.exit(9);
    }
  }
  // BRO-9728: a new fix on a root-cause card must say it covers every past case, not only the newest.
  if (!deps.skipOwnerQuestionGuard) {
    const cc = require('./lib/root-cause-cases-covered.js');
    const owed = cc.checkCasesCovered({ description: issue.description, comments: sortedCommentBodies(issue), report: body });
    if (owed) {
      const blocking = cc.casesCoveredBlocking();
      const text = `${owed.reason}\n${cc.CASES_COVERED_BRIEF}`;
      if (blocking) {
        console.error(`\n❌ REFUSED (cases-covered) — ${issue.identifier}: nothing was posted.\n\n${text}\nRollback: ROOT_CAUSE_CASES_GATE=advisory.\n`);
        process.exit(12);
      }
      console.error(`\n⚠️  cases-covered (advisory, refused from ${cc.CASES_COVERED_BLOCKING_FROM}) — ${issue.identifier}:\n${text}\n`);
    }
  }
  // BRO-7622: a RECHECK-AFTER stamp names the command the nightly recheck will
  // really run (advisory; a preview failure never blocks the report).
  try {
    const preview = require('./lib/recheck-report-preview').previewRecheckCommand({
      issue, reportBody: body, launchEntries: (deps.readLaunchEntries || (() => require('./lib/dispatch-ledger').readEntries()))(),
    });
    if (preview) console.error(`\n${preview.warn ? '⚠️  recheck-command (advisory)' : 'ℹ️  recheck-command'} — ${issue.identifier}:\n${preview.message}\n`);
  } catch (err) {
    console.error(`⚠️  recheck-command preview skipped: ${String(err && err.message).slice(0, 160)}`);
  }
  // BRO-4241: a Done-gate bypass is recorded in this outcome comment (the
  // only record in cloud sessions, where the ledger file is skipped). Same
  // validity rule as the gate below: a --force reason of 10+ characters, or
  // LINEAR_DONE_GATE_DISABLED=1.
  if (args.status === 'done') {
    const forceReason = args.force && typeof args.force === 'string' && args.force.length >= 10 ? args.force : null;
    if (forceReason || process.env.LINEAR_DONE_GATE_DISABLED === '1') {
      body += `\n\n${bypassCommentLine({ mechanism: forceReason ? 'force' : 'env-disabled', reason: forceReason, targetState: 'Done' })}`;
    }
  }
  await linear.createComment(issue.id, body);
  // Marker IMMEDIATELY after the comment lands — before getTeam()'s network
  // round-trip and before the (now git/gh-heavy) Done gate. The Stop-hook
  // sentinel keys on this marker to know the comment was posted; anything
  // that dies between the post and the marker forces a retry that would
  // double-post it. A later gate refusal or state-move failure is reported by
  // the JSON line / exit code, as before.
  console.log(lsr.buildIssueIdMarker(issue.id));
  // BRO-8152: a question in the report comment never reaches the owner email (it reads the
  // description only), so copy the block to the top of the description. Never fails the report.
  if (!deps.skipOwnerQuestionGuard) {
    let promoteErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // Re-read just before writing so an edit made since the first read is kept.
        const fresh = (await linear.getIssue(issue.identifier)) || issue;
        const promoted = promotedDecisionDescription({
          status: args.status, summary: args.summary, verification: args.verification, description: fresh.description,
        });
        if (promoted) {
          await linear.updateIssue(issue.id, { description: promoted });
          console.error(`ℹ️  ${issue.identifier}: DECISION NEEDED copied to the card description so the owner email carries it.`);
        }
        promoteErr = null;
        break;
      } catch (err) { promoteErr = err; }
    }
    if (promoteErr) {
      console.error(`⚠️  ${issue.identifier}: could not copy DECISION NEEDED to the description (${String(promoteErr && promoteErr.message).slice(0, 160)}). `
        + 'The owner email will miss it: put the DECISION NEEDED block at the top of the card description (linear-brain.js update).');
    }
  }

  const team = await linear.getTeam();
  const completion = lsr.planCompletion({ status: args.status, states: team.states });

  // BRO-457: this is the OTHER call site that ever moves a Linear issue to a
  // completed state (the one --status=done sessions actually use, not
  // linear-brain.js's `update`) — done-semantics-gate.js had zero real-world
  // effect until both were wired. Gated on the literal 'done' status, not a
  // resolved state `type`: planCompletion() only returns {stateId,
  // stateName}, and every completion this branch ever runs for was already
  // requested via status==='done', so the semantic intent is unambiguous
  // without adding a type field to that return shape.
  let stateMoved = false;
  let refusal = null;
  let rootCauseNote = null; // BRO-7132
  if (completion.stateId) {
    if (args.status === 'done') {
      const bypassReason =
        args.force && typeof args.force === 'string' && args.force.length >= 10 ? args.force : null;
      if (args.force && !bypassReason) {
        console.error('⚠️  --force ignored by done-semantics gate: the reason must be a string of ≥10 characters.');
      }
      // Ship-check finding (Codex adversarial review, 2026-09-21): this is
      // the OTHER call site that can bypass the Done gate — the one this
      // file's own comment above says is "the one --status=done sessions
      // actually use" — and linear-brain.js's bypass ledger only instrumented
      // its own `update` command. Logging only one of two live bypass paths
      // would make the ledger's counts wrong in the direction that matters:
      // undercounting the path actually used, i.e. the exact "unmeasured
      // premise" the ledger exists to fix.
      const sessionEnvDisabled = !bypassReason && process.env.LINEAR_DONE_GATE_DISABLED === '1';
      if (bypassReason || sessionEnvDisabled) {
        try {
          (deps.appendBypassRow || appendBypassRow)({
            identifier: issue.identifier,
            gate: 'done',
            mechanism: bypassReason ? 'force' : 'env-disabled',
            reason: bypassReason,
            targetState: completion.stateName,
          });
        } catch { /* diagnostic only — never block the report */ }
      }
      if (!bypassReason && process.env.LINEAR_DONE_GATE_DISABLED !== '1') {
        // Same three text sources linear-brain.js's update gate reads:
        // description, prior comments (already on `issue` from getIssue()'s
        // comments(first: 20)), and this call's own outcome comment — which
        // was already posted above, so it counts as commentText here too.
        // sortedCommentBodies (oldest-first by createdAt) — see
        // linear-done-gate.js's header (BRO-3155) for why raw connection
        // order is not safe to treat as chronological.
        // BRO-8525: a VERIFY-PREPASSED marker older than the newest 20 comments must still count (same read as linear-brain.js).
        const existingComments = await require('./lib/verify-prepass-guard.js').gateCommentBodies(
          issue, async (id) => (await linear.listIssueComments([id])).get(id));
        const verifyEvidence = deps.verifyEvidence
          || makeVerifyEvidence({ cwd: process.cwd(), issueIdentifier: issue.identifier, log: (m) => console.error(m) });
        // BRO-3885: actually RUNS a recorded VERIFY command against a fresh
        // origin/main checkout — see linear-cmd-execution.js's header.
        const verifyCmdEvidence = deps.verifyCmdEvidence || makeVerifyCmdEvidence({ log: (m) => console.error(m) });
        const gate = checkLinearDoneTransition({
          targetStateType: 'completed',
          description: issue.description || '',
          commentText: body,
          existingComments,
          verifyEvidence,
          verifyCmdEvidence,
          verifyReleaseRun: deps.verifyReleaseRun || verifyReleaseRun,
          identifier: issue.identifier, // BRO-7103 recurrence close warning (advisory)
          // BRO-7103 item 8: root-cause check for fix cards (advisory, then blocking)
          title: issue.title || '',
          landedFiles: deps.landedFiles !== undefined ? deps.landedFiles : landedFilesIfFix(issue),
        });
        if (gate.warning) console.error(`⚠️  ${gate.warning}`);
        if (gate.rootCauseSummary) rootCauseNote = { summary: gate.rootCauseSummary, missing: gate.rootCauseMissing || [] };
        if (gate.gated && !gate.allowed) refusal = gate;
        // BRO-9330: same follow-ups line as linear-brain.js's Done gate (the summary is this call's comment).
        if (!refusal) {
          const fu = require('./lib/follow-ups-line.js').evaluateFollowUps({ existingComments, commentText: body });
          if (!fu.ok && fu.block) refusal = { gated: true, allowed: false, verdict: 'no-follow-ups', reason: fu.message };
          else if (!fu.ok) console.error(`⚠️  ${fu.message}`);
        }
      }
    }
    if (!refusal) {
      await linear.updateIssue(issue.id, { stateId: completion.stateId });
      stateMoved = true;
    }
  }

  // (Marker was printed before the gate — see above.) A refused Done still
  // means this session communicated status honestly; it just didn't get to
  // change the issue's state.
  console.log(
    JSON.stringify({
      id: issue.id,
      identifier: issue.identifier,
      status: args.status,
      stateName: stateMoved ? completion.stateName : (issue.state && issue.state.name) || null,
      doneGateRefused: !!refusal,
      staleness,
      ...(rootCauseNote ? { rootCauseMissing: rootCauseNote.missing } : {}),
    })
  );
  // BRO-7132: the root-cause advisory again as the last line, where a tail sees it.
  if (rootCauseNote && stateMoved) console.error(`⚠️  ${rootCauseNote.summary}`);

  if (refusal) {
    console.error(
      `\n❌ REFUSED (${refusal.verdict}) — ${issue.identifier} stays in "${
        (issue.state && issue.state.name) || 'its current state'
      }", not moved to ${completion.stateName}\n`
    );
    console.error(refusal.reason);
    console.error(
      `\nTo move it anyway, pass --force="<reason ≥10 chars>", ` +
        `or set LINEAR_DONE_GATE_DISABLED=1 for automation that must not block.\n`
    );
    process.exit(5);
  }
}

async function cmdPing() {
  await linear.getTeam();
  console.log('OK');
}

async function main(argv = process.argv.slice(2)) {
  const [cmd, ...rest] = argv;
  const args = parseArgs(rest);
  if (!cmd || cmd === '--help' || cmd === '-h' || args.help || args.h) {
    console.log(USAGE);
    return;
  }
  // BRO-8506: refuse a flag the command does not read instead of dropping it silently.
  const allowed = (Object.prototype.hasOwnProperty.call(LINEAR_SESSION_FLAGS, cmd) ? LINEAR_SESSION_FLAGS[cmd] : undefined);
  if (allowed) require('./lib/cli-flag-check').rejectUnknownFlags(`linear-session ${cmd}`, args, allowed);
  if (cmd === 'claim') return cmdClaim(args);
  if (cmd === 'report') return cmdReport(args);
  if (cmd === 'ping') return cmdPing();
  throw new Error(`Unknown command "${cmd}".\n\n${USAGE}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { LINEAR_SESSION_FLAGS, parseArgs, resolveProjectId, splitKeyFiles, cmdClaim, cmdReport, cmdPing, main, USAGE };
