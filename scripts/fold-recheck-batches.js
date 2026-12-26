#!/usr/bin/env node
'use strict';
/**
 * BRO-8811: fold the open "Recheck YYYY-MM-DD: N done claims no longer hold on main" cards into one.
 * Dry run by default; --apply writes. The nightly recheck now appends instead of filing new
 * (scripts/lib/recheck-route-fold.js), so this is the one-time catch-up and a manual repair tool.
 * An item whose card the latest ledger recheck says passes is dropped as already fixed.
 */
const path = require('path');
const { spawnSync } = require('child_process');
const linear = require('./lib/linear-client.js');
const ledger = require('./lib/autonomous-ledger.js');
const { recheckVerdict } = require('./lib/check-env-cause.js');
const { foldExistingBatches, planFold } = require('./lib/recheck-route-fold.js');

const LEDGER = path.join(__dirname, '..', 'data', 'audit', 'autonomous-recheck-ledger.jsonl');

function latestStatus() {
  const m = new Map();
  for (const e of ledger.readEntries(LEDGER).entries || []) if (e && e.event === 'recheck' && e.cardId && !e.skip) m.set(e.cardId, e);
  return m;
}

async function main(argv = process.argv.slice(2)) {
  if (argv.includes('--help') || argv.includes('-h')) { console.log('Usage: node scripts/fold-recheck-batches.js [--apply]\nFolds open Recheck cards (N done claims no longer hold on main) into one. Dry run unless --apply.'); return null; }
  const apply = argv.includes('--apply');
  const latest = latestStatus();
  // Only a recheck row that PASSED counts as fixed; no row or an env-cause row keeps the item.
  // Only a pass row NEWER than the batch card counts as fixed; a stale pass never hides an item.
  const created = new Map();
  const stillFailing = (id, since) => { const r = latest.get(id); return !(r && recheckVerdict(r).status === 'pass' && (!since || String(r.ts) > String(since))); };
  const openIssues = await linear.listOpenIssuesWithDescriptions();
  const markDuplicate = async (dup, keep, comment) => {
    const r = spawnSync('node', [path.join(__dirname, 'linear-brain.js'), 'update', dup, '--state', 'Duplicate', '--duplicate-of', keep, '--comment', comment], { encoding: 'utf8', timeout: 90000 });
    if (r.status !== 0) throw new Error(`mark ${dup} duplicate failed: ${(r.stderr || '').trim().split('\n').pop()}`);
  };
  const plan = planFold({ openIssues, stillFailing });
  console.log(`survivor: ${plan.survivor ? plan.survivor.identifier : 'none'}; fold in: ${plan.dupes.map((d) => d.identifier).join(', ') || 'none'}`);
  console.log(`items moved: ${plan.moved.map((m) => `${m.cardId}(from ${m.from})`).join(', ') || 'none'}`);
  console.log(`dropped as already fixed: ${plan.fixed.map((m) => `${m.cardId}(from ${m.from})`).join(', ') || 'none'}`);
  if (!apply) { console.log('dry run; pass --apply to write'); return plan; }
  const out = await foldExistingBatches({ openIssues, deps: { createComment: linear.createComment, updateIssue: linear.updateIssue }, markDuplicate, stillFailing });
  console.log(`applied: ${out.applied}; marked duplicate: ${(out.done || []).join(', ') || 'none'}`);
  return out;
}

if (require.main === module) main().catch((e) => { console.error(e.message || e); process.exit(1); });
module.exports = { main };
