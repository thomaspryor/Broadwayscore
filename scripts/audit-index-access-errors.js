#!/usr/bin/env node
// BRO-8808: how many URL_FIND ledger rows carry WAYBACK_CDX / COMMON_CRAWL errors that are ACCESS problems
// (IA auth wall, Common Crawl IP block) rather than archive outages? Read-only. Usage: node scripts/audit-index-access-errors.js [--json]
'use strict';
const L = require('./lib/gap-recovery-ledger');
const RE = require('./lib/gap-route-exhaustion');
const rows = L.readRows(L.ledgerPathDefault()).filter((r) => r && r.strategy === 'URL_FIND');
const out = { rows: rows.length, byMethod: {} };
for (const m of ['WAYBACK_CDX', 'COMMON_CRAWL']) {
  const o = out.byMethod[m] = { failed: 0, access_blocked: 0, breaker_skip: 0, other: 0 };
  for (const r of rows) {
    const st = r.detail && r.detail.methods && r.detail.methods[m];
    const err = r.detail && r.detail.methodErrors && r.detail.methodErrors[m];
    if (!st) continue;
    if (RE.ACCESS_BLOCKED_STATUSES.has(st) || RE.ACCESS_BLOCKED_ERR_RE.test(String(err || ''))) { o.failed++; o.access_blocked++; }
    else if (st === 'error') { o.failed++; if (/index_down_this_run/.test(String(err || ''))) o.breaker_skip++; else o.other++; }
  }
}
console.log(process.argv.includes('--json') ? JSON.stringify(out) : `URL_FIND rows ${out.rows}\n` + Object.entries(out.byMethod).map(([m, o]) => `${m}: ${o.failed} failed lookups: ${o.access_blocked} access-blocked (never count now), ${o.breaker_skip} breaker skips, ${o.other} other errors`).join('\n'));
