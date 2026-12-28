#!/usr/bin/env node
// Reads live GitHub Actions cache occupancy and reports budget violations
// (BRO-3902). Decision logic: scripts/lib/actions-cache-budget.js.
// Non-blocking by design: exits 0 unless --strict. Needs `gh` + GH_TOKEN.
// Usage: node scripts/check-actions-cache-budget.js [--strict] [--json]
'use strict';

const { execFileSync } = require('node:child_process');
const { auditCacheEntries, selectEntriesToEvict, selectDeadSearchCaches } = require('./lib/actions-cache-budget');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/check-actions-cache-budget.js [--strict] [--json] [--heal] [--dry-run]';

function main() {
  const args = process.argv.slice(2);
  if (hasHelpFlag(args)) {
    console.log(USAGE);
    return;
  }
  let entries;
  try {
    entries = JSON.parse(
      execFileSync('gh', ['cache', 'list', '--json', 'id,key,ref,sizeInBytes,createdAt,lastAccessedAt', '--limit', '5000'], {
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
  } catch (e) {
    console.log(`- error: gh cache list failed: ${e.message.split('\n')[0]}`);
    process.exit(args.includes('--strict') ? 2 : 0);
  }
  let { totalBytes: listedBytes, violations } = auditCacheEntries(entries);
  // 5000, not 1000: the listing comes most recently used first, so a short one hid the oldest
  // entries, the very ones to drop (BRO-8432). It can still undercount; the usage endpoint is what the probe reads.
  let totalBytes = listedBytes;
  try {
    const u = JSON.parse(execFileSync('gh', ['api', `repos/${process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore'}/actions/cache/usage`], { encoding: 'utf8' }));
    if (Number.isFinite(Number(u.active_caches_size_in_bytes))) totalBytes = Number(u.active_caches_size_in_bytes);
  } catch { console.error('heal: usage endpoint unavailable, using the listed total'); }
  // BRO-7506: --heal evicts rebuildable caches down to the target so GitHub never
  // LRU-wipes the SERP cache. Output lines avoid the leading "- " the workflow warns on.
  if (args.includes('--heal')) {
    const dry = args.includes('--dry-run');
    const dead = selectDeadSearchCaches(entries);
    const deadIds = new Set(dead.map((e) => e.id));
    const deadBytes = dead.reduce((n, e) => n + (Number(e.sizeInBytes) || 0), 0);
    // Big build caches first: if the step's time limit cuts this short, the next run finishes the small ones.
    const evict = [...selectEntriesToEvict(entries.filter((e) => !deadIds.has(e.id)), { totalBytes: totalBytes - deadBytes }), ...dead];
    if (dead.length) console.log(`heal: ${dead.length} search cache(s) past their 24h lifetime, ${(deadBytes / 1024 ** 2).toFixed(0)} MiB`);
    const failed = new Set();
    for (const e of evict) {
      if (dry || !deadIds.has(e.id)) console.log(`heal: ${dry ? 'would evict' : 'evicting'} ${e.key} (${e.ref}, ${(e.sizeInBytes / 1024 ** 2).toFixed(0)} MiB)`);
      if (dry) continue;
      try {
        execFileSync('gh', ['cache', 'delete', String(e.id)], { encoding: 'utf8' });
      } catch (err) {
        console.log(`::warning::could not delete cache ${e.id}: ${err.message.split('\n')[0]}`);
        failed.add(e.id);
      }
    }
    if (!dry) {
      // Report the post-heal state so a healed run does not warn about the pre-heal total.
      const gone = new Set(evict.map((e) => e.id).filter((id) => !failed.has(id)));
      const left = entries.filter((e) => !gone.has(e.id));
      const after = auditCacheEntries(left);
      totalBytes = Math.max(0, totalBytes - evict.filter((e) => gone.has(e.id)).reduce((n, e) => n + e.sizeInBytes, 0));
      violations = after.violations.filter((v) => v.kind !== 'total' || totalBytes > 8 * 1024 ** 3);
    }
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify({ entries: entries.length, totalBytes, violations }, null, 2));
  } else {
    console.log(`Actions cache: ${entries.length} entries, ${(totalBytes / 1024 ** 3).toFixed(2)} GiB of 10 GiB`);
    for (const v of violations) console.log(`- ${v.kind}: ${v.message}`);
    if (!violations.length) console.log('OK: within budget');
  }
  if (violations.length && args.includes('--strict')) process.exit(1);
}

main();
