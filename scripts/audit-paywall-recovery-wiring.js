#!/usr/bin/env node
'use strict';
/**
 * audit-paywall-recovery-wiring.js (BRO-7143): every recover-*-browser.js has a scheduled caller.
 *   node scripts/audit-paywall-recovery-wiring.js --check   # exit 1 listing gaps
 * Logic: scripts/lib/paywall-recovery-wiring.js (tested).
 */
require('./lib/cli-help').exitOnHelp(module);
const { check } = require('./lib/paywall-recovery-wiring');
const r = check();
for (const c of r.checked) console.log(`ok   ${c.file}: ${c.via}`);
for (const p of r.problems) console.log(`FAIL ${p}`);
console.log(r.ok ? `paywall recovery wiring OK (${r.checked.length} scripts)` : `${r.problems.length} wiring gap(s)`);
process.exit(r.ok || !process.argv.includes('--check') ? 0 : 1);
