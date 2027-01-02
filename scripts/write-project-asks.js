#!/usr/bin/env node
'use strict';
/**
 * write-project-asks.js (BRO-10468): save which project-chat questions wait on Tom, for the morning digest to count and link.
 * Run by the 7:19 AM ET scheduled task, which can read the project's threads (GitHub cannot).
 */
const fs = require('fs');
const { hasHelpFlag } = require('./lib/cli-help.js');
const W = require('./lib/waiting-on-owner.js');

const USAGE = `write-project-asks.js: save the project-chat questions waiting on Tom for the morning digest.

Usage:
  node scripts/write-project-asks.js --file=asks.json             [{ "text": "...", "url": "https://claude.ai/...", "since": "ISO", "card": "BRO-N" }]
  node scripts/write-project-asks.js --file=asks.json --dry-run   check the file, save nothing
An empty array [] is a real answer: checked, nothing open.
`;

async function main() {
  const args = process.argv.slice(2);
  const file = (args.find((a) => a.startsWith('--file=')) || '').slice(7);
  if (hasHelpFlag(args) || !file) { console.log(USAGE); if (!hasHelpFlag(args)) process.exitCode = 2; return; }
  const data = W.buildProjectAsks(JSON.parse(fs.readFileSync(file, 'utf8')));
  if (args.includes('--dry-run')) { console.log(`Valid: ${data.asks.length} asks. Nothing saved.`); return; }
  const linear = require('./lib/linear-client.js');
  await W.writeProjectAsks(data, { graphql: linear.graphql, getTeam: linear.getTeam });
  console.log(`Saved ${data.asks.length} asks for the morning digest.`);
}

if (require.main === module) main().catch((e) => { console.error(`write-project-asks: ${e.message}`); process.exit(1); });
