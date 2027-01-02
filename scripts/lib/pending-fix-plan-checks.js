'use strict';
// What execute-approved-fix.js refuses in a pending data/pending-fixes plan,
// checked before the plan lands, in two places that must agree:
//   - tests/unit/pending-fix-plans.test.mjs: every bro-* plan, in land.yml.
//   - scripts/lib/land-preflight.mjs: the plans a land push adds or changes,
//     in about a second instead of a refused ~40-minute land (BRO-5520: plans
//     of 41 and 49 actions against a cap of 25; BRO-4492: 41).
// Add new plan checks here, never inline in the test, so the push hook keeps up.
const path = require('path');
const { MAX_PLAN_ACTIONS } = require('./pending-fix-limits.js');
const { internalWordingIn, PUBLIC_TEXT_FIELDS } = require('./commercial-record-checks.js');
const { planStatusAction, DONE_STATUSES } = require('./plan-status.js');
const { runScriptAllowProblem } = require('./run-script-allowlist.js');
const { runScriptArgs } = require('./run-script-args.js');

const REVIEW_FILE_OPS = new Set(['delete', 'move', 'rename', 'restore']);
const isPending = (plan) => Boolean(plan) && plan.status === 'pending';

/** Shape problems the executor refuses a pending plan for. [] for a plan that is not pending. */
const STAMPED_SOURCE_FIELDS = {
  openingDate: { field: 'openingDateSource', value: 'human-correction' },
  synopsis: { field: 'synopsisSource', value: 'manual' },
};

/**
 * BRO-5886: ingest-html-handoff envelopes the executor would refuse (shape,
 * a key other than the committed one, total size).
 */
function handoffPlanProblems(name, actions, { publicKeyPath } = {}) {
  const handoff = require('./html-handoff.js');
  if (!actions.some((a) => a && a.type === handoff.ACTION_TYPE && !handoff.isScrubbed(a))) return [];
  const fs = require('fs');
  const file = publicKeyPath || handoff.PUBLIC_KEY_PATH;
  if (!fs.existsSync(file)) return [`${name}: ${handoff.ACTION_TYPE}: no committed public key; dispatch html-handoff-key.yml`];
  return handoff.planHandoffProblems(actions, { publicKeyPem: fs.readFileSync(file, 'utf8') }).map((p) => `${name}: ${p}`);
}

function planShapeProblems(name, plan) {
  if (!isPending(plan)) return [];
  const problems = [];
  if (!plan.planId) problems.push(`${name}: missing planId`);
  const actions = plan.plan && plan.plan.actions;
  if (!Array.isArray(actions)) return [...problems, `${name}: plan.actions is not an array`];
  // The executor loads data/pending-fixes/<issue_number>.json, and authors
  // dispatch with the plan's issueNumber; a split plan that kept its parent's
  // issueNumber re-ran the parent (BRO-5853). Same id both ways (BRO-5892).
  const base = path.basename(name, '.json');
  if (plan.issueNumber != null && String(plan.issueNumber) !== base) {
    problems.push(`${name}: issueNumber ${JSON.stringify(plan.issueNumber)} is not the file name; set it to "${base}" (the executor loads <issue_number>.json)`);
  }
  if (actions.length > MAX_PLAN_ACTIONS) {
    problems.push(`${name}: ${actions.length} actions (max ${MAX_PLAN_ACTIONS}); split it into ${path.basename(name, '.json')}-b.json with "afterPlan": "${path.basename(name, '.json')}"`);
  }
  // Some applied edits stamp a companion source field (execute-approved-fix:
  // openingDate -> openingDateSource 'human-correction' via
  // stampHumanCorrectedOpeningDate; synopsis -> synopsisSource 'manual' via
  // setSynopsis). A later edit of that source field on the same show must
  // expect the stamped value, or its compare-and-set fails and the plan ends
  // 'partial' (BRO-5843).
  const stamped = new Map(); // `${showId}|${sourceField}` -> stamped value
  for (const a of actions) {
    if (a && a.type === 'data-edit') {
      const { dataEditAllowProblem } = require('./data-edit-action.js');
      const notAllowed = dataEditAllowProblem(a);
      if (notAllowed) problems.push(`${name}: data-edit ${notAllowed}`);
    }
    // The executor refuses a run-script it does not allowlist by bare name; a
    // "scripts/x.js" name landed and was refused only at apply time (BRO-6744).
    if (a && a.type === 'run-script') {
      const notAllowed = runScriptAllowProblem(a.script);
      const args = notAllowed ? null : runScriptArgs(a);
      if (notAllowed) problems.push(`${name}: run-script ${notAllowed}`);
      else if (!args.ok) problems.push(`${name}: run-script ${a.script}: ${args.reason}`);
    }
    // review-file-op paths are relative to the review-texts tree; the
    // data/review-texts/ prefix is refused as "Source not found" (BRO-5853).
    if (a && a.type === 'review-file-op') {
      for (const k of ['sourcePath', 'destPath']) {
        if (typeof a[k] === 'string' && /^(\.\/)?data\/review-texts\//.test(a[k])) {
          problems.push(`${name}: review-file-op ${k} "${a[k]}" must be relative to the review-texts tree; drop the data/review-texts/ prefix`);
        }
      }
      // The executor knows these four operations and reads the move target from
      // destPath only; anything else fails at apply time, after land (BRO-6481).
      if (!REVIEW_FILE_OPS.has(a.operation)) {
        problems.push(`${name}: review-file-op operation "${a.operation}" is not one of ${[...REVIEW_FILE_OPS].join(', ')}`);
      } else if ((a.operation === 'move' || a.operation === 'rename') && (typeof a.destPath !== 'string' || !a.destPath.trim())) {
        problems.push(`${name}: review-file-op ${a.operation} needs destPath${a.destinationPath ? ' (rename destinationPath to destPath)' : ''}`);
      }
    }
    if (!a || a.type !== 'data-edit' || a.file !== 'shows.json') continue;
    const stamp = STAMPED_SOURCE_FIELDS[a.field];
    if (stamp && a.newValue) { stamped.set(`${a.showId}|${stamp.field}`, stamp.value); continue; }
    const key = `${a.showId}|${a.field}`;
    if (stamped.has(key) && a.oldValue !== stamped.get(key)) {
      problems.push(`${name}: ${a.showId}.${a.field} expects ${JSON.stringify(a.oldValue)} but the earlier edit sets it to "${stamped.get(key)}"`);
    }
  }
  problems.push(...handoffPlanProblems(name, actions));
  return problems;
}

/**
 * BRO-5007: the commercial rules validator rolls back a public-text edit that
 * carries internal wording ("[Plausibility warning: ...]"). [] for a plan that is not pending.
 */
function planWordingProblems(name, plan) {
  const actions = isPending(plan) && plan.plan && plan.plan.actions;
  if (!Array.isArray(actions)) return [];
  const problems = [];
  for (const a of actions) {
    if (!a || a.file !== 'commercial.json' || !PUBLIC_TEXT_FIELDS.includes(a.field) || typeof a.newValue !== 'string') continue;
    const wording = internalWordingIn(a.newValue);
    if (wording) problems.push(`${name}: ${a.showSlug}.${a.field} contains "${wording}" (the validator rolls this back; keep research notes in Linear)`);
  }
  return problems;
}

const ID_FILLER = new Set(['the', 'a', 'an', 'and', 'of', 'in', 'at', 'on', 'to', 'off', 'west', 'end', 'broadway', 'regional', 'tour', 'musical', 'play']);

/**
 * BRO-8432: a plan's synopsis that validate-data.js errors on lands and applies, then every data job that
 * validates before committing is refused. Runs the same shared checks. An edit carries no title, so
 * there the opening passes when it holds any word of the show id; validate-data.js, with the title, still catches it.
 */
function planSynopsisProblems(name, plan) {
  const actions = isPending(plan) && plan.plan && plan.plan.actions;
  if (!Array.isArray(actions)) return [];
  const { ledeTitleMismatch, synopsisTextProblems } = require('./synopsis-fact-check.js');
  const problems = [];
  for (const a of actions) {
    const isEdit = a && a.type === 'data-edit' && a.file === 'shows.json' && a.field === 'synopsis';
    const show = a && a.type === 'add-show' && a.show ? a.show : null;
    const id = isEdit ? a.showId : show && show.id;
    const synopsis = isEdit ? a.newValue : show && show.synopsis;
    if (!id || typeof synopsis !== 'string' || !synopsis) continue;
    for (const problem of synopsisTextProblems(synopsis)) problems.push(`${name}: ${id} synopsis ${problem}`);
    const known = show && show.title;
    const words = String(id).split('-').filter((w, i) => w && !(i && /^\d{4}$/.test(w)) && !ID_FILLER.has(w));
    const subject = ledeTitleMismatch({ id, title: known || words.join(' '), synopsis });
    const inconclusive = !known && subject
      && subject.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => words.includes(w));
    if (subject && !inconclusive) problems.push(`${name}: ${id} synopsis is about "${subject.slice(0, 60)}", not this show`);
  }
  return problems;
}

/**
 * BRO-10073: orphan-cluster plans added resident shows at Hope Mill and Chichester with no `city`, so they were
 * missing from their city hub and scripts/uk-regional-coverage.test.mjs went red hours later. Refuse the plan
 * instead. A UK tour has no single town, so it may omit city.
 */
function planCityProblems(name, plan) {
  const actions = isPending(plan) && plan.plan && plan.plan.actions;
  if (!Array.isArray(actions)) return [];
  const { isUkRegionalVenue, isUkTourVenue } = require('./market-label');
  const { resolveMetro } = require('./venue-metro');
  const problems = [];
  for (const a of actions) {
    const show = a && a.type === 'add-show' && a.show;
    if (!show || show.city || show.category !== 'regional') continue;
    if (!isUkRegionalVenue(show.venue) || isUkTourVenue(show.venue)) continue;
    const slug = resolveMetro(show.venue);
    problems.push(`${name}: ${show.id} is at a UK regional house but has no city${slug ? ` (use "${slug}")` : ''}`);
  }
  return problems;
}

/** A UK tour's links as a plan leaves them: the add-show row, then each later edit of the field, in order. */
function plannedValue(actions, from, field) {
  let value = actions[from].show[field];
  for (const b of actions.slice(from + 1)) {
    if (b && b.type === 'data-edit' && b.file === 'shows.json' && b.showId === actions[from].show.id && b.field === field) value = b.newValue;
  }
  return value;
}

/**
 * BRO-7976: 12 running UK tours were added with no `officialUrl`, so their pages had no ticket button. The TodayTix
 * tour file covers US tours only and no fill job had reached them, so refuse the plan until it names a link the page
 * will show (StubHub alone never renders, src/lib/ticket-utils.ts). A tour only announced may have no site yet.
 */
function planTourLinkProblems(name, plan) {
  const actions = isPending(plan) && plan.plan && plan.plan.actions;
  if (!Array.isArray(actions)) return [];
  const { isUkTourVenue } = require('./market-label');
  const { officialUrlValueProblem } = require('./feedback-pipeline-fields');
  const problems = [];
  actions.forEach((a, i) => {
    const show = a && a.type === 'add-show' && a.show;
    if (!show || ['closed', 'announced'].includes(show.status) || !isUkTourVenue(show.venue)) return;
    const url = plannedValue(actions, i, 'officialUrl');
    const why = url ? officialUrlValueProblem(url) : 'no officialUrl';
    if (!why) return;
    const links = plannedValue(actions, i, 'ticketLinks');
    if (Array.isArray(links) && links.some((l) => l && l.url && l.platform && l.platform !== 'StubHub')) return;
    problems.push(`${name}: ${show.id} is a running UK tour with no usable ticket link (${why}), so its page gets no ticket button; add the tour's own site as officialUrl`);
  });
  return problems;
}

/** Every problem that would stop a pending plan applying. */
function pendingPlanProblems(name, plan) {
  return [...planShapeProblems(name, plan), ...planWordingProblems(name, plan), ...planSynopsisProblems(name, plan), ...planCityProblems(name, plan), ...planTourLinkProblems(name, plan)];
}

/**
 * Not a land refusal (the test skips a plan that is not pending), but the
 * executor errors on a status it does not know (BRO-5015 typed "approved"). null when fine.
 */
function planStatusWarning(name, plan) {
  if (planStatusAction(plan && plan.status) !== 'error') return null;
  return `${name}: status ${JSON.stringify(plan && plan.status)} will not run; execute-approved-fix.js runs only a "pending" plan`;
}

/**
 * BRO-5647: only execute-approved-fix.yml finishes a session plan, and it
 * commits that status straight to main. So a land branch that adds a plan
 * already finished, or moves one off "pending", carries a local executor run
 * (or a hand edit), and the CI apply would skip it as done while changing
 * nothing. basePlan is the plan on main, null when the branch adds the file.
 */
function finishedOnBranchProblems(name, basePlan, plan) {
  // BRO-5935: withdrawing an obsolete plan is allowed without pretending it
  // ran in CI. Keep its identity and actions as evidence of what was dropped.
  if (plan && plan.status === 'superseded') {
    const problems = [];
    if (!basePlan || !['pending', 'partial', 'validation-failed', 'superseded'].includes(basePlan.status)) {
      problems.push(`${name}: superseded must withdraw an existing unresolved plan`);
    }
    if (typeof plan.supersededReason !== 'string' || !plan.supersededReason.trim() ||
        typeof plan.supersededAt !== 'string' || Number.isNaN(Date.parse(plan.supersededAt))) {
      problems.push(`${name}: superseded needs a dated supersededAt and a nonempty supersededReason explaining the current-data evidence`);
    }
    if (basePlan && (basePlan.planId !== plan.planId || basePlan.issueNumber !== plan.issueNumber ||
        JSON.stringify(basePlan.plan) !== JSON.stringify(plan.plan))) {
      problems.push(`${name}: superseding must preserve the original plan identity and actions`);
    }
    return problems;
  }
  if (!plan || !DONE_STATUSES.has(plan.status)) return [];
  if (basePlan && !isPending(basePlan)) return [];
  const how = basePlan ? 'moves it from "pending" to' : 'adds it as';
  return [`${name}: this branch ${how} "${plan.status}", which only a CI run of execute-approved-fix.yml writes (a local executor run does it too), so the CI apply would skip it as done and change nothing; set status back to "pending" and drop executedAt, results, rejectedAt and executedIn, or delete the file to withdraw the plan`];
}

/** A plan whose status a local executor run wrote (it tags executedIn since BRO-5647). [] otherwise. */
function localRunProblems(name, plan) {
  if (!plan || plan.executedIn !== 'local') return [];
  return [`${name}: status "${plan.status}" was written by a local execute-approved-fix run (executedIn: local), so the CI apply would skip it as done; set status back to "pending" and drop executedAt, results, rejectedAt and executedIn`];
}

module.exports = { handoffPlanProblems, pendingPlanProblems, planShapeProblems, planWordingProblems, planSynopsisProblems, planStatusWarning, finishedOnBranchProblems, localRunProblems };
