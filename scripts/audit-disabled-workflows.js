#!/usr/bin/env node
/**
 * Advisory audit (BRO-8902): fail when a workflow is disabled by hand and no live automation-freeze ledger entry (or
 * .github/freeze-audit-exempt.txt line) explains it. A disabled workflow nobody owns is how Galileo night's hand-disabled
 * jobs could have stayed off. Logic: auditDisabled in scripts/lib/automation-freeze.js.
 *   node scripts/audit-disabled-workflows.js [--strict] [--ledger=PATH] [--states=PATH]   (--states: JSON {file: state}, for tests)
 * Advisory: exits 0 unless --strict. Needs GH_TOKEN + GITHUB_REPOSITORY (or --states).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const lib = require('./lib/automation-freeze.js');
const store = require('./lib/freeze-ledger-store.js');
const { hasHelpFlag } = require('./lib/cli-help.js');

const arg = (n, d) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=') || d;
const ROOT = path.join(__dirname, '..');

function main() {
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('usage: node scripts/audit-disabled-workflows.js [--strict] [--ledger=PATH] [--states=PATH]\nAdvisory audit: lists workflows that are disabled with no freeze ledger entry. Needs GH_TOKEN (or --states).');
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
  let states;
  if (arg('states', '')) states = new Map(Object.entries(JSON.parse(fs.readFileSync(arg('states', ''), 'utf8'))));
  else {
    const out = execFileSync('gh', ['api', `repos/${repo}/actions/workflows`, '--paginate', '--jq', '.workflows[] | "\\(.path)\\t\\(.state)"'], { encoding: 'utf8' });
    states = new Map(out.split('\n').filter(Boolean).map((l) => { const [p, st] = l.split('\t'); return [path.basename(p), st]; }));
  }
  let ledger = null; let ledgerKnown = true;
  try { ledger = (arg('ledger', '') ? store.fileStore(arg('ledger', '')) : store.branchStore({ repoDir: ROOT })).read(); } catch (e) { ledgerKnown = false; console.error(`ledger unreadable: ${String(e.message).split('\n')[0]}`); }
  const exemptFile = path.join(ROOT, '.github', 'freeze-audit-exempt.txt');
  const exempt = new Set(fs.existsSync(exemptFile) ? fs.readFileSync(exemptFile, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean) : []);
  const r = lib.auditDisabled({ states, ledger, exempt, ledgerKnown });
  if (r.unknown) { console.log('audit: ledger unknown, nothing concluded'); process.exitCode = process.argv.includes('--strict') ? 1 : 0; return; }
  console.log(`audit: ${r.unexplained.length} disabled workflow(s) with no freeze ledger entry; ${r.explained.length} explained`);
  for (const f of r.unexplained) console.log(`::warning::${f} is disabled and no live freeze ledger entry or .github/freeze-audit-exempt.txt line explains it`);
  if (r.unexplained.length && process.argv.includes('--strict')) process.exitCode = 1;
}
if (require.main === module) main();
