#!/usr/bin/env node
'use strict';
/**
 * stuck-cards.js (BRO-10028): open cards that nothing will ever pick up, with the reason. Reads Linear, writes nothing.
 *
 *   node scripts/stuck-cards.js                      the list, longest quiet first
 *   node scripts/stuck-cards.js --json               the same as JSON
 *   node scripts/stuck-cards.js --check BRO-1,BRO-2  is each of these off the list now? No credit for a fresh
 *                                                    comment. Exit 1 when any is still stuck.
 * Rules: scripts/lib/card-next-step.js. Worked by docs/cloud-routines/stalled-cards.md.
 */
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = 'Usage: node scripts/stuck-cards.js [--json] [--check BRO-1,BRO-2]';

async function main(argv = process.argv.slice(2), { graphql = null, now = new Date(), log = console.log } = {}) {
  if (hasHelpFlag(argv)) { log(USAGE); return 0; }
  const at = argv.indexOf('--check');
  const ids = at < 0 ? null : String(argv[at + 1] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const rest = argv.filter((a, i) => a !== '--json' && !(at >= 0 && (i === at || i === at + 1)));
  if (rest.length || (ids && (!ids.length || ids.some((i) => !/^BRO-\d+$/.test(i))))) { console.error(USAGE); return 2; }

  const bc = require('./lib/board-categories.js');
  const N = require('./lib/card-next-step.js');
  const issues = await bc.fetchOpenBoard({ graphql: graphql || require('./lib/linear-client.js').graphql });
  const report = bc.categorizeBoard(issues, { now, secret: process.env.APPROVAL_HMAC_SECRET || null, lastRecheckStatusById: bc.readRecheckLedgerStatuses() });
  let stuck = N.strandedCards(issues, report, { nowMs: now.getTime(), recurrence: N.readRecurrence(), grace: !ids });
  if (ids) {
    stuck = stuck.filter((c) => ids.includes(c.identifier));
    const open = new Set(issues.map((i) => i.identifier));
    for (const id of ids) if (!stuck.some((c) => c.identifier === id)) log(open.has(id) ? `${id}: has a next step` : `${id}: not on the open board (closed, or a wrong id)`);
  }
  if (argv.includes('--json')) log(JSON.stringify(stuck, null, 2));
  else {
    for (const c of stuck) log(`${c.identifier} | ${Number(c.priority) ? `P${c.priority - 1}` : 'no priority'} | quiet ${c.quietDays}d | ${c.category} | ${c.why} | ${String(c.title).slice(0, 90)}`);
    if (!ids) log(`${stuck.length} of ${issues.length} open cards have nothing lined up to move them`);
  }
  return ids && stuck.length ? 1 : 0;
}

if (require.main === module) main().then((code) => { process.exitCode = code; }, (err) => { console.error(`[stuck-cards] ${err.stack || err.message}`); process.exitCode = 3; });

module.exports = { main };
