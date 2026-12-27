#!/usr/bin/env node
'use strict';
/**
 * Read-only research check. Keep the evidence file and result outside git.
 * Reads the local data/shows.json and data/commercial.json after parsing stdin.
 * Cite a specific HTTPS article without query, fragment, port or credentials.
 * Check the text and attribution separately. No URLs are fetched.
 * node scripts/report-return-evidence.js --known-on=YYYY-MM-DD [--through=YYYY-MM-DD] < ledger.json
 * Separately, --credit-issues --known-on=YYYY-MM-DD accepts only the reviewed
 * private NY credit ledger. Use the exact snapshot it names. The signed
 * difference in cents is certificate face value less the model input.
 * No cash distributions are inferred. See lib/ny-credit-evidence.js.
 * Input is { schemaVersion: 1, productions: [{ id, slug, category, openingDate }], observations: [...] }.
 * Each observation identifies a production, source, publication day and period
 * (YYYY, YYYY-MM, YYYY-MM-DD or null). Use opaque IDs, never personal names.
 * Set denominator to paid-capital, budget or unknown. Percentages are
 * cumulative, including principal. Only reports of cash to all original
 * investors, measured against paid capital, can set a dated floor. An
 * estimate, a credit or a recoupment announcement cannot set that floor.
 * See scripts/lib/return-evidence.test.mjs for synthetic observations.
 * A linked article needs a human check. A gap never sets a public label.
 */
const fs = require('node:fs');
const path = require('node:path');
const { reviewReturns } = require('./lib/return-evidence');
const { hasHelpFlag } = require('./lib/cli-help');

async function main(args) {
  if (hasHelpFlag(args)) {
    if (args.includes('--credit-issues')) {
      console.log('Usage: node scripts/report-return-evidence.js --credit-issues --known-on=YYYY-MM-DD < issues.json');
      console.log('Match the reviewed NY ledger to its exact snapshot. Difference in cents = certificate less counted amount. No investor payments inferred.');
    } else {
      console.log('Usage: node scripts/report-return-evidence.js --known-on=YYYY-MM-DD [--through=YYYY-MM-DD] < ledger.json');
    }
    console.log('Private research. Reads data/shows.json and data/commercial.json. Never publish the input or result.');
    return;
  }
  const dates = {};
  let issues = false;
  for (const arg of args) {
    if (arg === '--credit-issues' && !issues) { issues = true; continue; }
    const match = /^--(known-on|through)=(\d{4}-\d\d-\d\d)$/.exec(arg);
    if (!match || dates[match[1]]) throw new Error('Invalid date option');
    dates[match[1]] = match[2];
  }
  if (!dates['known-on'] || process.stdin.isTTY) throw new Error('Missing date or ledger');
  if (issues && dates.through) throw new Error('Use the exact credit snapshot');
  const bytesOf = name => fs.readFileSync(path.join(__dirname, '..', 'data', name + '.json'));
  const read = name => JSON.parse(bytesOf(name).toString('utf8')).shows;
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error('Ledger too large');
    chunks.push(chunk);
  }
  const ledger = JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)));
  if (issues) {
    const { compareIssues, FOCUS } = require('./lib/ny-credit-evidence');
    const report = compareIssues({ ledger, edition: FOCUS, knownOn: dates['known-on'],
      shows: bytesOf('shows'), commercial: bytesOf('commercial') });
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
    return;
  }
  const report = reviewReturns({ ledger, shows: read('shows'), commercial: read('commercial'),
    knownOn: dates['known-on'], through: dates.through });
  process.stdout.write(JSON.stringify(report, null, 2) + '\n');
}

if (require.main === module) main(process.argv.slice(2)).catch(() => {
  // Parse errors can quote private source material.
  console.error('Return check stopped. Check --help, ledger dates, identities, sources and local data.');
  process.exitCode = 1;
});
