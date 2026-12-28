#!/usr/bin/env node
/**
 * handle-dead-end-cards.js (BRO-8498): give the two board dead ends a next step.
 * Rules and why: scripts/lib/dead-end-card-handler.js.
 *
 *   node scripts/handle-dead-end-cards.js --census   counts only (before/after numbers)
 *   node scripts/handle-dead-end-cards.js            plan, print what it WOULD do, write nothing
 *   node scripts/handle-dead-end-cards.js --apply    park/re-scope paused-repeatedly cards, comment derived
 *                                                    VERIFY lines, file one close-out batch (capped per run)
 *   --only BRO-N   consider one card (a by-hand first run)
 *
 * Kill switch: DEAD_END_HANDLER_DISABLED=1|true. Runs from data-health-check.yml after the stuck-card
 * closer (same env, no new secret). Exit 0 unless Linear could not be read (3).
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const H = require('./lib/dead-end-card-handler.js');

const REPO = path.join(__dirname, '..');
const USAGE = 'Usage: node scripts/handle-dead-end-cards.js [--census] [--apply] [--only BRO-N]';

const PAUSED_QUERY = `query($after:String){ issues(first:50, after:$after, filter:{team:{key:{eq:"BRO"}}, state:{type:{in:["backlog","unstarted"]}}, comments:{some:{body:{startsWith:"**Session report (paused"}}}}){ pageInfo{hasNextPage endCursor} nodes{ id identifier title priority updatedAt description state{name type} comments(first:250){nodes{body createdAt}} } } }`;
const IN_REVIEW_QUERY = `query($after:String){ issues(first:50, after:$after, filter:{team:{key:{eq:"BRO"}}, state:{name:{eq:"In Review"}}}){ pageInfo{hasNextPage endCursor} nodes{ id identifier title priority updatedAt createdAt description labels{nodes{name}} state{name type} comments(first:250){nodes{body createdAt}} } } }`;
const BY_IDENTIFIER_QUERY = `query($id:String!){ issue(id:$id){ id identifier title priority updatedAt createdAt description state{name type} comments(first:250){nodes{body createdAt}} } }`;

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
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  if (['1', 'true'].includes(process.env.DEAD_END_HANDLER_DISABLED)) {
    console.log('[dead-end] DEAD_END_HANDLER_DISABLED set, skipping');
    return 0;
  }
  const apply = argv.includes('--apply');
  const census = argv.includes('--census');
  const onlyIdx = argv.indexOf('--only');
  const only = onlyIdx >= 0 ? argv[onlyIdx + 1] : null;
  const linear = require('./lib/linear-client.js');
  const { decideSweep } = require('./lib/stuck-card-closer.js');
  const nowMs = Date.now();
  const out = { generatedAt: new Date(nowMs).toISOString(), apply, paused: {}, inReview: {}, done: {}, applied: [] };

  let paused; let inReview; let dropped;
  try {
    paused = await pages(linear.graphql, PAUSED_QUERY);
    inReview = await pages(linear.graphql, IN_REVIEW_QUERY);
    dropped = await findDroppedDone(linear.graphql);
  } catch (err) {
    console.error(`[dead-end] could not read Linear: ${String(err.message).slice(0, 200)}`);
    return 3;
  }
  if (only) { paused = paused.filter((i) => i.identifier === only); inReview = inReview.filter((i) => i.identifier === only); dropped = dropped.filter((i) => i.identifier === only); }

  // Population 1.
  const plan = H.planPaused(paused, nowMs);
  out.paused = { open: paused.length, counts: plan.counts, planned: plan.actions.length, deferred: plan.deferred };

  // Population 2: In Review cards the closer leaves as 'no-evidence', plus the recheck's DROPPED Done cards.
  const reviewIssues = inReview.map((i) => ({ ...i, comments: i.comments.nodes, labels: i.labels.nodes }));
  const noEvidence = reviewIssues.filter((i) => { const d = decideSweep({ issue: i, nowMs }); return d.action === 'leave' && d.reason === 'no-evidence'; });
  const reviewPlan = H.planCloseOut(noEvidence, fileExistsOnMain);
  const donePlan = H.planCloseOut(dropped, fileExistsOnMain, { maxVerify: Math.max(0, H.MAX_VERIFY_PER_RUN - reviewPlan.derive.length), skipPrEvidence: true });
  out.inReview = { total: inReview.length, noEvidence: noEvidence.length, derivable: reviewPlan.derive.length, underivable: reviewPlan.underivable.length };
  out.done = { dropped: dropped.length, derivable: donePlan.derive.length, hasPrEvidence: donePlan.hasEvidence, underivable: donePlan.underivable.length };

  for (const a of plan.actions) console.log(`  ${a.action.toUpperCase()} ${a.issue.identifier} (${a.kind}${a.pauses ? `, ${a.pauses} pauses` : ''}) ${String(a.issue.title).slice(0, 70)}`);
  for (const d of [...reviewPlan.derive, ...donePlan.derive]) console.log(`  VERIFY ${d.card.identifier} -> ${d.cmd}`);
  for (const u of [...reviewPlan.underivable, ...donePlan.underivable]) console.log(`  BATCH ${u.identifier} ${String(u.title).slice(0, 70)}`);

  if (apply && !census) {
    const note = (kind, id, extra = '') => out.applied.push({ kind, id, ...(extra ? { extra } : {}) });
    const fail = (what, err) => { out.failed = (out.failed || 0) + 1; console.error(`::warning::dead-end ${what} failed: ${String(err && err.message || err).slice(0, 160)}`); };
    let todoStateId = null; let teamId = null;
    for (const a of plan.actions) {
      try {
        // Re-read right before writing: another actor (owner-hold-sweep, unpark drain, recheck handoff) may have
        // changed the card since the snapshot, and a stale description write would undo it.
        const fresh = await linear.getIssue(a.issue.identifier);
        const type = fresh && fresh.state && fresh.state.type;
        const wasParked = H.hasParkMarker(fresh && fresh.description);
        if (!fresh || !['backlog', 'unstarted'].includes(type) || (wasParked && a.action !== 'surface')) { note('changed-since-plan', a.issue.identifier); continue; }
        if (a.action === 'surface') {
          const next = H.surfacedDescription(fresh.description, a.block);
          if (next === fresh.description) { note('changed-since-plan', a.issue.identifier); continue; }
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
          if (H.parkGoesToMacLane(a.kind)) {
            // Best effort: the MAC-ONLY line alone already keeps the cloud picker off it (mac-only-marker.js).
            try { const label = await linear.findOrCreateLabel(teamId, 'mac-only'); await linear.addLabelToIssue(fresh.id, label.id || label); }
            catch (err) { console.error(`::warning::dead-end mac-only label on ${a.issue.identifier} failed: ${String(err && err.message || err).slice(0, 160)}`); }
          }
          await linear.createComment(fresh.id, H.buildParkComment({ kind: a.kind, pauses: a.pauses, lastPauseBody: a.lastPauseBody }));
        } else {
          await linear.createComment(fresh.id, H.buildRescopeComment({ pauses: a.pauses, lastPauseBody: a.lastPauseBody }));
        }
        note(a.action, a.issue.identifier, a.kind);
      } catch (err) { fail(`${a.action} ${a.issue.identifier}`, err); }
    }
    for (const d of [...reviewPlan.derive, ...donePlan.derive]) {
      try { await linear.createComment(d.card.id, H.buildVerifyComment({ cmd: d.cmd })); note('verify', d.card.identifier, d.cmd); }
      catch (err) { fail(`verify ${d.card.identifier}`, err); }
    }
    const underivable = [...reviewPlan.underivable, ...donePlan.underivable];
    if (underivable.length) {
      try {
        const open = await linear.searchIssues(H.BATCH_TITLE_PREFIX);
        if (open) note('batch-exists', open.identifier);
        else {
          const { fileRouteBatch } = require('./lib/recheck-route.js');
          const b = H.buildCloseOutBatch(underivable);
          const r = await fileRouteBatch({ ...b, source: 'dead-end-handler', newAnywayReason: 'cards already listed in an earlier batch carry a marker comment and are skipped' });
          note('batch', r.identifier || 'none', r.error || '');
          // The per-card ledger: a card listed once is never listed again, even after the batch closes.
          if (!r.error) for (const c of underivable) { try { await linear.createComment(c.id, `${H.BATCHED_MARKER}: ${r.identifier || 'batch'}.`); } catch (err) { fail(`batch marker ${c.identifier}`, err); } }
        }
      } catch (err) { fail('batch', err); }
    }
  }

  console.log(JSON.stringify(out, null, 1));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Dead-end card handler\n\`\`\`json\n${JSON.stringify(out, null, 1)}\n\`\`\`\n`); } catch { /* summary is best effort */ }
  }
  return 0;
}

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed');
  main().then((c) => exitFlushed(c), (e) => { console.error(e); exitFlushed(3); });
}
module.exports = { main };
