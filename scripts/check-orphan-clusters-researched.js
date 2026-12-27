#!/usr/bin/env node
/**
 * BRO-7959: exit 0 only when every named orphan-production cluster has a research outcome in
 * data/audit/orphan-production-parked-clusters.json: its row's status is no longer
 * "pending-research" (a-planned / a-done / b / c / conflict, or "parked-no-source" with the
 * sources tried in its reason). An id with no row fails (no script removes rows, so a missing
 * row is a typo, not a finished cluster). An empty --ids list is a usage error (exit 2).
 *
 * Usage: node scripts/check-orphan-clusters-researched.js --ids=a,b,c
 */
const fs = require('fs');
const path = require('path');

// ORPHAN_CLUSTERS_FILE: test-only override so tests read a fixture, never the live bot ledger.
const FILE = process.env.ORPHAN_CLUSTERS_FILE || path.join(__dirname, '..', 'data', 'audit', 'orphan-production-parked-clusters.json');

/** Pure: ids still unresearched (no row, or a row still pending-research). */
function unresearched(rows, ids) {
  const statuses = new Map();
  for (const r of rows) {
    if (!statuses.has(r.proposedId)) statuses.set(r.proposedId, []);
    statuses.get(r.proposedId).push(r.status);
  }
  return ids.filter((id) => { const s = statuses.get(id); return !s || s.includes('pending-research'); });
}

function loadRows(file = FILE) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(raw) ? raw : (raw.clusters || Object.values(raw));
}

if (require.main === module) {
  const arg = process.argv.find((a) => a.startsWith('--ids='));
  const ids = arg ? arg.slice(6).split(',').map((s) => s.trim()).filter(Boolean) : [];
  if (!ids.length) { console.error('usage: --ids=a,b,c (at least one cluster id)'); process.exit(2); }
  const left = unresearched(loadRows(), ids);
  if (left.length) { console.log(`FAIL: ${left.length}/${ids.length} cluster(s) not yet researched: ${left.join(', ')}`); process.exit(1); }
  console.log(`PASS: all ${ids.length} cluster(s) have a research outcome`);
}

module.exports = { unresearched, loadRows };
