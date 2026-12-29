#!/usr/bin/env node
/**
 * check-jackals-off-upcoming.js — exit 0 when "Jackals" is absent from the live upcoming Off-Broadway page.
 * Exit 1 when the term is present, 2 when the page does not exist (404/410), 3 when it could
 * not be read (network, timeout, 403/5xx): no verdict (BRO-10167). Read-only.
 * BRO-9596: acceptance command for "Jackals drops off the upcoming Off-Broadway page after its window ends".
 * Bare invocation only (no args), so it can be a safe-form acceptance command. Read-only: one GET, no writes.
 * Usage: node scripts/check-jackals-off-upcoming.js
 */
'use strict';

const { hasHelpFlag } = require('./lib/cli-help.js');
const { exitFlushed } = require('./lib/exit-flushed.js');

const URL = 'https://broadwayscorecard.com/browse/upcoming-off-broadway-shows';
const TERM = 'jackals';

async function main(argv = []) {
  if (hasHelpFlag(argv)) { console.log('Usage: node scripts/check-jackals-off-upcoming.js (no arguments; exit 0 when Jackals is absent from the live upcoming Off-Broadway page)'); return 0; }
  const res = await fetch(URL, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
  if (!res.ok) { console.error(`fetch failed: HTTP ${res.status}`); return res.status === 404 || res.status === 410 ? 2 : 3; }
  const html = await res.text();
  const n = html.toLowerCase().split(TERM).length - 1;
  console.log(`${TERM}: ${n} match(es) on ${URL}`);
  return n === 0 ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then((c) => exitFlushed(c), (e) => { console.error(e.message); exitFlushed(3); });
module.exports = { main };
