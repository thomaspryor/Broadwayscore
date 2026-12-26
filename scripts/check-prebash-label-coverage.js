#!/usr/bin/env node
/**
 * BRO-8704 probe: after the pre:Bash classifier fix (rows ended 2026-12-10 or later), the unnamed `hook:pre:Bash` bucket must be
 * a minority of the sessions that hit any Bash PreToolUse block. Exit 0 when the unnamed share is <= MAX (default 0.25) or when
 * fewer than MIN_ROWS (default 10) qualifying rows exist yet; exit 1 when the share is still high (a hook wording the classifier
 * does not know: read the `pre:Bash:msg-*` signals (counted as unnamed) and add the hook to preBlockLabel in scripts/lib/session-retro.js).
 *   node scripts/check-prebash-label-coverage.js [--since=2026-12-10] [--max=0.25] [--min-rows=10]
 */
const { readLedger, preBashLabelCoverage, LEDGER } = require('./lib/session-retro');
const arg = (n, d) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a && a.split('=')[1] !== '' ? a.split('=')[1] : d; };
const since = arg('since', '2026-12-10'), max = Number(arg('max', '0.25')), minRows = Number(arg('min-rows', '10'));
if (!Number.isFinite(max) || !Number.isFinite(minRows)) { console.error('--max and --min-rows must be numbers'); process.exit(2); }
const c = preBashLabelCoverage(readLedger(process.env.SESSION_RETRO_LEDGER || LEDGER), since);
console.log(`pre:Bash label coverage since ${since}: ${c.withBash} Bash-blocked session(s), ${c.unnamed} unnamed (${(c.share * 100).toFixed(1)}%), limit ${(max * 100).toFixed(0)}%`);
if (c.withBash < minRows) { console.log(`not enough rows yet (need ${minRows})`); process.exit(0); }
process.exit(c.share <= max ? 0 : 1);
