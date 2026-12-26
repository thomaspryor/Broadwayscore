#!/usr/bin/env node
'use strict';
/**
 * Report the same-title transfer pairs scripts/lib/transfer-detection.js finds. Writes nothing.
 *
 * Until Dec 2026 this script linked a regional tryout to a later Broadway row on the title alone (wrong for 11 of
 * 30 links, e.g. an RSC Othello linked to the 2025 Broadway Othello), printed London "add priorRuns by hand" lines
 * every run and emailed "needs a human" for the rest. scripts/settle-transfers.js now decides every pair (director
 * rule, else a model vote) and writes the links; update-show-status.yml runs that instead (BRO-9550).
 *
 * Usage: node scripts/detect-regional-transfers.js
 */

const { detectTransferPairs, detectLondonTransferPairs } = require('./lib/transfer-detection');
const { loadShows } = require('./lib/shows-write-guard');
const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `detect-regional-transfers.js — report same-title transfer pairs (writes nothing; settle-transfers.js decides them).

Usage:
  node scripts/detect-regional-transfers.js
  node scripts/detect-regional-transfers.js --help, -h    print this usage and exit
`;

function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  const data = loadShows();
  const shows = data.shows || data;
  const regional = detectTransferPairs(shows);
  const london = detectLondonTransferPairs(shows);
  for (const p of regional) {
    console.log(p.claimedBy
      ? `regional ${p.regionalId}: ${p.reason}`
      : `regional ${p.regionalId}: candidates ${p.candidateIds.join(', ')} (settle-transfers.js decides)`);
  }
  for (const p of london) console.log(`london ${p.laterId}: earlier ${p.candidateIds.join(', ')} (settle-transfers.js decides)`);
  if (!regional.length && !london.length) console.log('No open transfer pairs.');
}

if (require.main === module) main();
