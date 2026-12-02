#!/usr/bin/env node
/**
 * session-model.js — the model a cloud worker session started with
 * create_session should run on (BRO-5228). create_session defaults to the
 * calling session's model, so without an explicit `model` every child ran on
 * the parent's Opus. This applies the board worker's per-card policy
 * (scripts/lib/cloud-worker-pick.js modelPicker: Sonnet; Opus for P0, a
 * "Model: Opus" card line or a retry) and the batch rule (sessionModelFor:
 * Sonnet unless every card needs Opus; Opus cards go to an Opus subagent).
 *
 * Usage: node scripts/session-model.js BRO-N [BRO-M ...]   (or --no-card)
 * Prints JSON { model, modelReason, cards: [{identifier, model, modelReason}] }.
 * The card's own "Model: Opus" line spends the daily Opus budget (BRO-6684, scripts/opus-budget.js;
 * record the weekly limit with --record-usage first). The create_session hook re-runs this policy.
 * Pass `model` to create_session and put `MODEL-REASON: <modelReason>` in the
 * prompt, plus a `BUDGET: <hours>h` line (1-12) and a `REPORT-BACK:` line for a
 * Broadwayscore session (BRO-5673, BRO-5781). Exit 1 when Linear can't be read or a card is missing.
 * Exit 3 (JSON has `refused`, no `model`) when a card's description carries a NO-DISPATCH line (BRO-6502).
 * Codex route (BRO-7627, advisory): the JSON also has `route` ('codex'|'claude') and `routeReason`
 * (per card in `cards[].routeReason`). On 'codex' it carries `dispatch`, the exact
 * `node scripts/cloud-dispatch.js codex-runner.yml -f ids=BRO-A,BRO-B -f limit=N` to run instead of
 * create_session, and `dispatchNote` (leave the card Todo, check for a queued run first). Rules:
 * scripts/lib/codex-route.js. --no-card, exit 3 (NO-DISPATCH) and exit 5 (held by a live session, BRO-8670) print no route.
 * --create-args (BRO-8239): print instead the whole create_session payload (full model id, source_url,
 * title, tags, prompt with BUDGET within that model's cap, MODEL-REASON on Opus, REPORT-BACK), built by
 * scripts/lib/create-session-gate.js buildCreateArgs, so it passes the create_session gate as printed.
 * One card only (exit 2 otherwise, and with --no-card). On a Codex route it prints nothing and exits 4,
 * naming the codex-runner dispatch; --force-claude prints the payload anyway.
 */

'use strict';

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/session-model.js BRO-N [BRO-M ...] [--create-args [--force-claude]] | --no-card\n--create-args (one card) prints a ready-to-paste create_session payload that passes the create_session gate (BRO-8239); exit 4 when the card routes to Codex.\nPrints the create_session model for a worker session on these cards (--no-card: work with no card), with the reason, and the route: codex (with the codex-runner.yml dispatch command to run instead) or claude. Read-only.';

if (hasHelpFlag(process.argv)) {
  console.log(USAGE);
  process.exit(0);
}

require('./lib/load-env').loadEnv();

async function main() {
  const { modelPicker, sessionModelFor, noDispatchHold } = require('./lib/cloud-worker-pick.js');
  const createArgs = process.argv.includes('--create-args');
  if (createArgs && process.argv.includes('--no-card')) {
    console.error('[session-model] --create-args needs a card: a worker session with no card has no claim, title or REPORT-BACK target. Run `--no-card` alone for the model.');
    process.exit(2);
  }
  if (process.argv.includes('--no-card')) {
    console.log(JSON.stringify({ model: sessionModelFor([]).model, modelReason: 'no card', cards: [] }, null, 2));
    return;
  }
  const ids = [...new Set(process.argv.slice(2).filter((a) => !a.startsWith('-')).map((a) => a.trim().toUpperCase()))];
  if (!ids.length || ids.some((id) => !/^BRO-\d+$/.test(id))) {
    console.error(USAGE);
    process.exit(2);
  }
  if (createArgs && ids.length !== 1) {
    console.error('[session-model] --create-args takes exactly one card: one worker per card (the create_session fanout guard checks one claimed card). Run it once per card.');
    process.exit(2);
  }
  const { getIssue } = require('./lib/linear-client.js');
  const modelOf = modelPicker({ opusBudget: await require('./lib/opus-budget.js').loadOpusBudget() });
  const issues = await Promise.all(ids.map((id) => getIssue(id)));
  // BRO-6502: a card held with a NO-DISPATCH line gets no model at all, so a create_session
  // that follows this output has nothing to pass. Exit 3.
  const held = issues.filter((issue) => issue && noDispatchHold(issue)).map((issue) => issue.identifier);
  if (held.length) {
    console.log(JSON.stringify({ refused: held, refusedReason: `${held.join(', ')} carry a NO-DISPATCH line in the description: do not start a worker on them (remove the line to lift the hold)` }, null, 2));
    process.exit(3);
  }
  // BRO-8670: a card a live session already holds gets no route and no payload: dispatching it wastes a run
  // (both Codex slots skip an In Progress card) and the create_session hook refuses the worker anyway. Exit 5.
  const { liveHolderOf, refusalMessage } = require('./lib/claim-holder-guard.js');
  const heldBy = issues.map((issue) => (issue ? { id: issue.identifier, d: liveHolderOf(issue) } : null)).filter((h) => h && h.d);
  if (heldBy.length) {
    const reason = heldBy.map((h) => `${h.id} held by ${h.d.holder} (claimed ${h.d.claimedAt}, ${h.d.reason})`).join('; ');
    console.log(JSON.stringify({ held: heldBy.map((h) => h.id), heldReason: `${reason}: do not dispatch or start a worker on it` }, null, 2));
    console.error(`[session-model] ${heldBy.map((h) => refusalMessage(h.id, h.d)).join('\n')}`);
    process.exit(5);
  }
  const cards = issues.map((issue, i) => {
    if (!issue) throw new Error(`${ids[i]} not found`);
    // getIssue reads 50 comments; past that a retry may be missed (as in cloud-worker-pick.js).
    if (issue.comments && issue.comments.nodes.length >= 50) console.error(`[session-model] ${issue.identifier}: 50+ comments, retry history may be incomplete`);
    const { model, reason } = modelOf(issue);
    return { identifier: issue.identifier, model, modelReason: reason };
  });
  const { model, opusCards } = sessionModelFor(cards);
  const opusIds = cards.filter((c) => c.model === 'opus').map((c) => c.identifier);
  let modelReason;
  if (cards.length === 1) modelReason = cards[0].modelReason;
  else if (!opusCards) modelReason = 'no card needs Opus';
  else if (opusCards === cards.length) modelReason = 'every card needs Opus';
  else modelReason = `batch on Sonnet; hand ${opusIds.join(', ')} to an Opus subagent (Agent tool, model "opus")`;
  // BRO-7627: advisory Codex route. Read through the module object so tests can stub the lane read
  // with a preload. A routing error never costs the model: it routes to Claude and says why.
  const codexRoute = require('./lib/codex-route.js');
  let route;
  try {
    route = await codexRoute.decideRoute(issues, { nowMs: Date.now(), laneHealth: () => codexRoute.readGhaLaneHealth() });
  } catch (err) {
    route = { route: 'claude', routeReason: `Codex route unreadable (${err && err.message ? err.message : err})`, cards: [] };
  }
  const reasonOf = new Map(route.cards.map((c) => [c.identifier, c.routeReason]));
  for (const c of cards) c.routeReason = reasonOf.has(c.identifier) ? reasonOf.get(c.identifier) : route.routeReason;
  if (createArgs) {
    const { buildCreateArgs } = require('./lib/create-session-gate.js');
    if (route.route === 'codex' && !process.argv.includes('--force-claude')) {
      console.error(`[session-model] route is codex, so no create_session payload: run \`${route.dispatch || 'node scripts/cloud-dispatch.js codex-runner.yml'}\` instead (${route.dispatchNote || route.routeReason || ''}). Add --force-claude to print the payload anyway.`);
      process.exit(4);
    }
    console.log(JSON.stringify(buildCreateArgs({ issues, model, modelReason }), null, 2));
    return;
  }
  const out = { model, modelReason, route: route.route, routeReason: route.routeReason };
  if (route.dispatch) Object.assign(out, { dispatch: route.dispatch, dispatchNote: route.dispatchNote });
  console.log(JSON.stringify({ ...out, cards }, null, 2));
}

main().catch((err) => {
  console.error(`[session-model] ${err && err.message ? err.message : err}`);
  process.exit(1);
});
