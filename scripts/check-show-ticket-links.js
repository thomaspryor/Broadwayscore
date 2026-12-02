#!/usr/bin/env node
'use strict';
/**
 * check-show-ticket-links.js: read-only acceptance check that named shows
 * carry (or no longer carry) a ticket link for one platform in shows.json.
 *
 * Link jobs run on a schedule (TodayTix daily in update-show-status.yml,
 * SeatPlan monthly in fix-platform-ticket-links.yml), so a fix to one of them
 * shows its effect only after the next run. A card stamps this as its
 * RECHECK-AFTER command (BRO-8682, BRO-8684).
 *
 *   node scripts/check-show-ticket-links.js --show=ID[,ID] --platform=NAME [--absent]
 *
 * Exit 0 when every show matches, 1 when any does not, 2 on bad input
 * (unknown show id, missing flag).
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
const { loadShows } = require('./lib/shows-write-guard');

const USAGE = `check-show-ticket-links.js: check named shows have (or, with --absent, lack) a platform's ticket link.

Usage:
  node scripts/check-show-ticket-links.js --show=ID[,ID] --platform=NAME [--absent]
  node scripts/check-show-ticket-links.js --help, -h
`;

function checkTicketLinks(shows, ids, platform, absent) {
  const want = String(platform).toLowerCase();
  return ids.map(id => {
    const show = shows.find(s => s.id === id);
    if (!show) return { id, ok: false, unknown: true, detail: 'unknown show id' };
    const link = (show.ticketLinks || []).find(l => String(l.platform || '').toLowerCase() === want);
    const ok = absent ? !link : !!(link && link.url);
    return { id, ok, detail: link ? `has ${link.platform}: ${link.url}` : `no ${platform} link` };
  });
}

function main(argv) {
  if (hasHelpFlag(argv)) { console.log(USAGE); return 0; }
  const val = name => { const a = argv.find(x => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : ''; };
  const ids = val('show').split(',').map(s => s.trim()).filter(Boolean);
  const platform = val('platform');
  const absent = argv.includes('--absent');
  if (!ids.length || !platform) { console.error(USAGE); return 2; }
  const results = checkTicketLinks(loadShows().shows, ids, platform, absent);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.id}: ${r.detail}`);
  if (results.some(r => r.unknown)) return 2;
  const bad = results.filter(r => !r.ok).length;
  console.log(`${results.length - bad}/${results.length} show(s) ${absent ? 'without' : 'with'} a ${platform} link`);
  return bad ? 1 : 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { checkTicketLinks };
