#!/usr/bin/env node
/**
 * mac-lane-sweep.js (BRO-8966) — the board's mac-lane row, sorted.
 *   node scripts/mac-lane-sweep.js [--json]
 * Report only: prints the Mac drain's order (priority, then oldest) and flags cards whose MAC-ONLY
 * reason names nothing only the Mac has (cloud-fit: a cloud worker should look first). Writes nothing.
 * Runs nightly in data-health-check.yml (advisory, continue-on-error) so the hit count is on record
 * before any routing is armed (CLAUDE.md §19). Decisions: scripts/lib/mac-only-marker.js.
 */
'use strict';
require('./lib/cli-help').exitOnHelp(module);
const bc = require('./lib/board-categories.js');
const M = require('./lib/mac-only-marker.js');

/** PURE. issues = raw open board, categoryOf = Map id -> category. */
function planMacLane(issues, categoryOf, nowMs) {
  const lane = M.orderMacQueue((issues || []).filter((i) => categoryOf.get(i.identifier) === 'mac-lane'));
  const rows = lane.map((i) => ({ identifier: i.identifier, priority: i.priority, title: String(i.title || '').slice(0, 80), ...M.macLaneVerdict(i) }));
  // BRO-9993: every open card, not just the 'mac-lane' category: some refused cards are filed elsewhere.
  const D = require('./lib/linear-drain-parked.js');
  const refused = (issues || []).map((i) => ({ identifier: i.identifier, title: String(i.title || '').slice(0, 80), reason: D.macOnlyRefusalReason(i, nowMs) })).filter((r) => r.reason);
  return { refused, total: rows.length, macQueue: rows.filter((r) => r.verdict === 'mac-queue'), cloudFit: rows.filter((r) => r.verdict === 'cloud-fit') };
}

function render(plan, nowMs) {
  const L = [`# Mac lane sweep ${new Date(nowMs).toISOString().slice(0, 10)} (report only)`, '',
    `${plan.total} cards wait for the Mac. ${plan.macQueue.length} name something only the Mac has; ${plan.cloudFit.length} do not and should get a cloud look first.`, '',
    '## Mac drain order', ...plan.macQueue.map((r, n) => `${n + 1}. ${r.identifier} P${r.priority} ${r.title}`), '',
    '## Cloud-fit (no Mac-only thing named)', ...plan.cloudFit.map((r) => `- ${r.identifier} P${r.priority} ${r.title} (${r.reason})`), '',
    `## Todo Mac cards the Mac drain will not take (${plan.refused.length})`, ...plan.refused.map((r) => `- ${r.identifier} ${r.title}: ${r.reason}`)];
  return L.join('\n');
}

async function main() {
  const { graphql } = require('./lib/linear-client.js');
  const now = new Date();
  const issues = await bc.fetchOpenBoard({ graphql });
  const board = bc.categorizeBoard(issues, { now, secret: process.env.APPROVAL_HMAC_SECRET || null });
  const plan = planMacLane(issues, new Map(board.cards.map((c) => [c.identifier, c.category])), now.getTime());
  if (process.argv.includes('--json')) { console.log(JSON.stringify(plan, null, 2)); return; }
  const text = render(plan, now.getTime());
  console.log(text);
  if (process.env.GITHUB_STEP_SUMMARY) require('fs').appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

if (require.main === module) main().catch((e) => { console.error(`mac-lane-sweep: ${e && e.message}`); process.exit(1); });
module.exports = { planMacLane, render };
