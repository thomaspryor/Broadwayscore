#!/usr/bin/env node
/**
 * handle-dead-end-cards.js (BRO-8498): give the two board dead ends a next step.
 * Rules and why: scripts/lib/dead-end-card-handler.js.
 *
 *   node scripts/handle-dead-end-cards.js --census   counts only (before/after numbers)
 *   node scripts/handle-dead-end-cards.js            plan, print counts only, write nothing
 *   node scripts/handle-dead-end-cards.js --apply    park/re-scope paused-repeatedly cards, comment derived
 *                                                    VERIFY lines, file one close-out batch (capped per run)
 *                                                    and hand back cards parked on a date that fixes nothing
 *                                                    (BRO-10187, scripts/lib/parked-work-judge.js, max 10)
 *   --only BRO-N   consider one card (a by-hand first run)
 *
 * Kill switch: DEAD_END_HANDLER_DISABLED=1|true. Runs from data-health-check.yml after the stuck-card
 * closer (same env, no new secret). Exit 0 unless Linear could not be read (3).
 */

'use strict';

// Board clients can echo private titles, comments and raw errors. Reserve a
// separate console for the public report before loading them. The batch router
// still wraps console.error to read its private marker. Never change an importer.
const output = new console.Console(process.stdout, process.stderr);
if (require.main === module) {
  require('./lib/linear-usage-ledger.js').setDiagnosticSink(output.error.bind(output));
  const hidden = () => output.error('[dead-end] dependency diagnostic withheld');
  for (const method of ['log', 'info', 'debug', 'warn', 'error']) console[method] = hidden;
}

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const H = require('./lib/dead-end-card-handler.js');

const REPO = path.join(__dirname, '..');
const USAGE = 'Usage: node scripts/handle-dead-end-cards.js [--census] [--apply] [--only BRO-N]';

const PAUSED_QUERY = `query($after:String){ issues(first:50, after:$after, filter:{team:{key:{eq:"BRO"}}, state:{type:{in:["backlog","unstarted"]}}, comments:{some:{body:{startsWith:"**Session report (paused"}}}}){ pageInfo{hasNextPage endCursor} nodes{ id identifier title priority updatedAt description state{name type} comments(first:250){nodes{body createdAt}} } } }`;
const WAITING_QUERY = `query($after:String){ issues(first:50, after:$after, filter:{team:{key:{eq:"BRO"}}, state:{name:{in:["Paused","Backlog"]}}, or:[{comments:{some:{body:{contains:"RECHECK-AFTER"}}}},{description:{contains:"Paused again after a re-scope"}}]}){ pageInfo{hasNextPage endCursor} nodes{ id identifier title description state{name type} comments(first:250){nodes{body createdAt}} } } }`;
const IN_REVIEW_QUERY = `query($after:String){ issues(first:50, after:$after, filter:{team:{key:{eq:"BRO"}}, state:{name:{eq:"In Review"}}}){ pageInfo{hasNextPage endCursor} nodes{ id identifier title priority updatedAt createdAt description labels{nodes{name}} state{name type} comments(first:250){nodes{body createdAt}} } } }`;
const BY_IDENTIFIER_QUERY = `query($id:String!){ issue(id:$id){ id identifier title priority updatedAt createdAt completedAt description state{name type} comments(first:250){nodes{body createdAt}} } }`;

async function pages(graphql, query) {
  const all = [];
  let after = null;
  for (let i = 0; i < 20; i++) {
    const d = (await graphql(query, { after })).issues;
    all.push(...d.nodes);
    if (!d.pageInfo.hasNextPage) break;
    after = d.pageInfo.endCursor;
  }
  return all;
}

// A derived VERIFY must run a real node:test file: `node --test` exits 0 on a file with no tests in it.
const fileExistsOnMain = (rel) => {
  try { return /node:test/.test(fs.readFileSync(path.join(REPO, rel), 'utf8')); } catch { return false; }
};

/** Cards completed in the last 24h with no runnable check and no RECHECK-AFTER (the recheck's DROPPED rows). */
async function findDroppedDone(graphql) {
  const { fetchRecentlyCompletedLinearCandidates } = require('./lib/linear-recheck-source.js');
  const { verifiabilityForCard } = require('./lib/autonomous-recheck-core.js');
  const { parseRecheckAfterFromCard } = require('./lib/recheck-stamp.js');
  const res = await fetchRecentlyCompletedLinearCandidates(null, { windowHours: 24 });
  if (res.error) throw new Error(`completed-card fetch: ${res.error}`);
  const dropped = (res.cards || []).filter((c) => !verifiabilityForCard(c).cmd && parseRecheckAfterFromCard(c) == null);
  const full = [];
  for (const c of dropped) {
    const r = await graphql(BY_IDENTIFIER_QUERY, { id: c.id });
    if (r.issue) full.push({ ...r.issue, comments: r.issue.comments.nodes });
  }
  return full;
}

async function main(argv = process.argv.slice(2)) {
  if (hasHelpFlag(argv)) { output.log(USAGE); return 0; }
  if (['1', 'true'].includes(process.env.DEAD_END_HANDLER_DISABLED)) {
    output.log('[dead-end] DEAD_END_HANDLER_DISABLED set, skipping');
    return 0;
  }
  const apply = argv.includes('--apply');
  const census = argv.includes('--census');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;
  const linear = require('./lib/linear-client.js');
  const { decideSweep } = require('./lib/stuck-card-closer.js');
  const nowMs = Date.now();
  const out = {
    generatedAt: new Date(nowMs).toISOString(), apply, census,
    applied: { park: 0, surface: 0, rescope: 0, verify: 0, batch: 0, batchExists: 0, changed: 0 },
    failed: 0, partialParks: 0, labelWarnings: 0, batchErrors: 0, batchUncertain: 0,
  };

  let paused; let inReview; let dropped;
  try {
    paused = await pages(linear.graphql, PAUSED_QUERY);
    inReview = await pages(linear.graphql, IN_REVIEW_QUERY);
    dropped = await findDroppedDone(linear.graphql);
  } catch {
    output.error('[dead-end] could not read Linear');
    return 3;
  }
  if (only) { paused = paused.filter((i) => i.identifier === only); inReview = inReview.filter((i) => i.identifier === only); dropped = dropped.filter((i) => i.identifier === only); }

  // Population 1.
  const plan = H.planPaused(paused, nowMs);
  const planned = action => plan.actions.filter(a => a.action === action).length;
  out.paused = {
    open: paused.length, planned: plan.actions.length, deferred: plan.deferred,
    park: planned('park'), rescope: planned('rescope'), surface: planned('surface'),
  };

  // Population 2: In Review cards the closer leaves as 'no-evidence', plus the recheck's DROPPED Done cards.
  const reviewIssues = inReview.map((i) => ({ ...i, comments: i.comments.nodes, labels: i.labels.nodes }));
  const noEvidence = reviewIssues.filter((i) => { const d = decideSweep({ issue: i, nowMs }); return d.action === 'leave' && d.reason === 'no-evidence'; });
  const reviewPlan = H.planCloseOut(noEvidence, fileExistsOnMain);
  const donePlan = H.planCloseOut(dropped, fileExistsOnMain, { maxVerify: Math.max(0, H.MAX_VERIFY_PER_RUN - reviewPlan.derive.length), skipProven: true });
  out.inReview = { total: inReview.length, noEvidence: noEvidence.length, derivable: reviewPlan.derive.length, underivable: reviewPlan.underivable.length };
  out.done = { dropped: dropped.length, derivable: donePlan.derive.length, closedWithProof: donePlan.hasEvidence, underivable: donePlan.underivable.length };

  if (apply && !census) {
    const fail = (operation) => {
      out.failed++;
      output.error('::warning::dead-end ' + operation + ' failed');
    };
    let todoStateId = null; let teamId = null;
    for (const a of plan.actions) {
      let parked = false;
      try {
        // Re-read right before writing: another actor (owner-hold-sweep, unpark drain, recheck handoff) may have
        // changed the card since the snapshot, and a stale description write would undo it.
        const fresh = await linear.getIssue(a.issue.identifier);
        const type = fresh && fresh.state && fresh.state.type;
        const wasParked = H.hasParkMarker(fresh && fresh.description);
        if (!fresh || !['backlog', 'unstarted'].includes(type) || (wasParked && a.action !== 'surface')) { out.applied.changed++; continue; }
        if (a.action === 'surface') {
          const next = H.surfacedDescription(fresh.description, a.block);
          if (next === fresh.description) { out.applied.changed++; continue; }
          await linear.updateIssue(fresh.id, { description: next });
        } else if (a.action === 'park') {
          const input = { description: H.parkedDescription(fresh.description, a.kind, a.block, a.macTerm) };
          // BRO-8925: a Mac card goes to Todo with the mac-only label, where the Mac lane takes it.
          if (H.parkGoesToMacLane(a.kind)) {
            if (!todoStateId) {
              const team = await linear.getTeam();
              const todo = team.states.nodes.find((st) => st.type === 'unstarted' && /^todo$/i.test(st.name)) || team.states.nodes.find((st) => st.type === 'unstarted');
              if (!todo) throw new Error('no unstarted (Todo) state on the team');
              todoStateId = todo.id; teamId = team.id;
            }
            input.stateId = todoStateId;
          }
          await linear.updateIssue(fresh.id, input);
          parked = true;
          if (H.parkGoesToMacLane(a.kind)) {
            // Best effort: the MAC-ONLY line alone already keeps the cloud picker off it (mac-only-marker.js).
            try { const label = await linear.findOrCreateLabel(teamId, 'mac-only'); await linear.addLabelToIssue(fresh.id, label.id || label); }
            catch {
              out.labelWarnings++;
              output.error('::warning::dead-end mac-only label failed');
            }
          }
          await linear.createComment(fresh.id, H.buildParkComment({ kind: a.kind, pauses: a.pauses, lastPauseBody: a.lastPauseBody }));
        } else {
          await linear.createComment(fresh.id, H.buildRescopeComment({ pauses: a.pauses, lastPauseBody: a.lastPauseBody }));
        }
        if (a.action === 'surface') out.applied.surface++;
        else if (a.action === 'park') out.applied.park++;
        else out.applied.rescope++;
      } catch {
        if (parked) out.partialParks++;
        fail(parked ? 'park comment' : 'paused task');
      }
    }
    for (const d of [...reviewPlan.derive, ...donePlan.derive]) {
      try { await linear.createComment(d.card.id, H.buildVerifyComment({ cmd: d.cmd })); out.applied.verify++; }
      catch { fail('verify'); }
    }
    const underivable = [...reviewPlan.underivable, ...donePlan.underivable];
    if (underivable.length) {
      try {
        const open = await linear.searchIssues(H.BATCH_TITLE_PREFIX);
        if (open) out.applied.batchExists++;
        else {
          const { fileRouteBatch } = require('./lib/recheck-route.js');
          const b = H.buildCloseOutBatch(underivable);
          const r = await fileRouteBatch({ ...b, source: 'dead-end-handler', newAnywayReason: 'cards already listed in an earlier batch carry a marker comment and are skipped' });
          if (r.maybeFiled || (!r.error && (r.filed !== true || !r.identifier))) {
            // The next run checks for an existing batch before filing.
            out.batchUncertain++;
            output.error('::warning::dead-end batch result uncertain');
          } else if (r.error) {
            out.batchErrors++;
            fail('batch');
          } else {
            out.applied.batch++;
            // Once marked, a card is never listed again, even after the batch closes.
            for (const c of underivable) {
              try { await linear.createComment(c.id, H.BATCHED_MARKER + ': ' + r.identifier + '.'); }
              catch { fail('batch marker'); }
            }
          }
        }
      } catch { out.batchErrors++; fail('batch'); }
    }
  }

  // Population 3 (BRO-10187): cards waiting on a date although work is left, or an outside service is the only reason.
  // After the parks above, on a fresh read, so a card parked a moment ago is judged as it stands now.
  const parkedWork = require('./lib/parked-work-judge.js');
  if (!census && parkedWork.enabled()) {
    try {
      let cards = await pages(linear.graphql, WAITING_QUERY);
      if (only) cards = cards.filter((i) => i.identifier === only);
      let rowHistory = null;
      try { rowHistory = JSON.parse(fs.readFileSync(path.join(REPO, 'data/audit/health-digest-snapshot.json'), 'utf8')).rowHistory; } catch { /* no fact line then */ }
      const { ids: _ids, ...counts } = await parkedWork.sweep({
        cards: cards.map((i) => ({ ...i, comments: i.comments.nodes })), rowHistory, linear, apply, nowMs,
      });
      out.waiting = counts; // ids stay out of the public log
    } catch {
      out.failed++;
      output.error('::warning::dead-end parked-work check failed');
    }
  }

  const report = JSON.stringify(out, null, 1);
  output.log(report);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Dead-end card handler\n\`\`\`json\n${report}\n\`\`\`\n`); } catch { /* summary is best effort */ }
  }
  return 0;
}

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed');
  const exit = process.exit;
  const finish = (code) => {
    if (process.exit === exit) return exitFlushed(code);
    // A timed-out batch still traps process.exit until the client settles.
    // Let the report flush without invoking that trap from a stream callback.
    process.exitCode = code;
    setTimeout(() => exit(code), 10_000).unref();
  };
  main().then(finish, () => { output.error('[dead-end] handler failed'); finish(3); });
}
module.exports = { main };
