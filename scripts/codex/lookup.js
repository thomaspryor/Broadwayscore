#!/usr/bin/env node
'use strict';
/**
 * BRO-9566: read-only live look-ups for an unattended Codex run (Linear, PostHog, Sentry, GitHub
 * Actions). Holds no keys: it asks the runner's look-up server through CODEX_LOOKUP_DIR.
 *
 *   node scripts/codex/lookup.js                 list the look-ups
 *   node scripts/codex/lookup.js linear issue BRO-123
 *
 * Exit 0 answered, 1 refused or failed (the reason is printed), 3 the helper is not running here.
 */
const path = require('path');
const L = require(path.join(__dirname, '../lib/codex-lookup.js'));
const Q = require(path.join(__dirname, '../lib/codex-lookup-queue.js'));

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log(`Read-only live look-ups (every call is recorded for the reviewer):\n${L.verbList()}`);
    return 0;
  }
  const r = await Q.ask(process.env.CODEX_LOOKUP_DIR, argv);
  if (r.unavailable) {
    console.log('UNAVAILABLE: the look-up helper is not running in this run. Report the live step as REMAINING.');
    return 3;
  }
  if (!r.ok) { console.log(`REFUSED/FAILED: ${r.error}`); return 1; }
  console.log(r.text);
  return 0;
}

main().then((c) => process.exit(c), (e) => { console.error(`lookup: ${e.message}`); process.exit(1); });
