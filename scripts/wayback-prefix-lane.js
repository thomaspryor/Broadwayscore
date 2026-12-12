#!/usr/bin/env node
'use strict';
/**
 * BRO-8827: the Wayback prefix slow lane. URL_FIND never runs a CDX prefix query inside a review's budget
 * (they take 9-60s+ and 503/504 under load); it queues them here. This drains the queue: per host one query
 * at a time, 120s timeout, through the shared archive limiter with IA auth, and caches each answer for every
 * review under that prefix. Failed queries stay queued for the next pass.
 *
 *   node --env-file=.env scripts/wayback-prefix-lane.js [--budget-min=30] [--concurrency=3]  [--via=direct|proxy] [--status] [--migrate [--dry-run]] [--priority=low|normal]
 * Run by gap-recovery-nightly.js after the driver; safe to run by hand any time (one file per prefix, atomic).
 */
const WQ = require('./lib/wayback-query-plan');

function arg(name, def) {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.split('=').slice(1).join('=') : def;
}

async function main() {
  const dir = WQ.laneDir();
  if (process.argv.includes('--migrate')) { console.log(`wayback-prefix-lane: migrate ${JSON.stringify(WQ.migrateQueue({ dir, dryRun: process.argv.includes('--dry-run') }))}`); return 0; }
  const q = WQ.listQueue({ dir });
  const oldest = q.reduce((m, x) => Math.min(m, x.queuedAt || Infinity), Infinity);
  const hosts = [...new Set(q.map((x) => x.host))];
  const memberQs = q.reduce((n, x) => n + WQ.memberQueries(WQ.membersOf(x)).length, 0);
  const waiting = q.reduce((n, x) => n + WQ.waitingOf(x).length, 0);
  console.log(`wayback-prefix-lane: ${q.length} queued prefix(es) (${memberQs} review queries, ${waiting} waiting reviews) on ${hosts.length} host(s); oldest ${Number.isFinite(oldest) ? `${((Date.now() - oldest) / 3600000).toFixed(1)}h` : '-'}; refused hosts: ${[...WQ.refusedHosts({ dir })].join(', ') || 'none'}`);
  if (process.argv.includes('--status') || !q.length) return 0;
  const budgetMs = Number(arg('budget-min', '30')) * 60000;
  const { defaultDeps } = require('./lib/gap-url-find');
  // BRO-8862: the lane's prefix scans take Wayback slots only when no driver's exact lookup is queued (priority 'low').
  const baseFetch = defaultDeps().fetchText;
  // --priority=normal: run in a gap where no sweep driver holds the archive (BRO-8866); default stays low.
  const prio = arg('priority', 'low');
  // --via=proxy (BRO-8949): every scan through the paid proxy, not the shared direct slot; pair with SB_CREDIT_BUDGET and a
  // higher --concurrency (one scan per host at a time either way).
  const via = arg('via', 'direct');
  if (!['direct', 'proxy'].includes(via)) { console.error(`wayback-prefix-lane: --via must be direct or proxy, got ${via}`); return 1; }
  const fetchText = via === 'proxy'
    ? WQ.proxyLaneFetchText((u, o) => require('./lib/scraper').fetchWithScrapingBee(u, o))
    : (u, o = {}) => baseFetch(u, { ...o, priority: prio });
  const verbose = process.argv.includes('--verbose');
  const stats = await WQ.drainPrefixQueue({ fetchText, dir, budgetMs, hostConcurrency: Number(arg('concurrency', '3')), log: verbose ? (m) => console.log(`  ${m}`) : () => {} });
  console.log(`wayback-prefix-lane: ran ${stats.ran}, cached ${stats.ok} (answering ${stats.answeredQueries || 0} review queries), host-refused ${stats.refused}, failed ${stats.failed} (dropped ${stats.dropped}), unblocked ${stats.unblocked} review(s), ${stats.left} left${stats.stopped ? `; stopped: ${stats.stopped}` : ''}`);
  return stats.stopped === 'archive_auth_required' ? 2 : 0;
}

if (require.main === module) {
  const { exitFlushed } = require('./lib/exit-flushed');
  main().then((c) => exitFlushed(c), (e) => { console.error(`wayback-prefix-lane: ${e.stack || e}`); exitFlushed(1); });
}
module.exports = { main };
