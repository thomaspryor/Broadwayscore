#!/usr/bin/env node
'use strict';
/**
 * gap-backlog-report.js — regenerate the owner's "Review Text Backlog" page (BRO-8529).
 * Run by gap-recovery-nightly.js after each night's plan; safe to run by hand any time.
 * Reads only; writes the page + csv atomically (tmp file + rename), so a crash leaves the
 * previous page in place.
 *
 * Usage:
 *   node scripts/gap-backlog-report.js [--plan=PATH] [--ledger=PATH] [--nightly=PATH] [--out-dir=DIR]
 * Defaults: ~/.broadwayscore-state/gap-recovery/{plan.json,attempts.jsonl},
 *           data/audit/gap-recovery-nightly.jsonl, ~/Documents/claude-outputs/text-backlog/
 */
require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const os = require('os');
const path = require('path');
const R = require('./lib/gap-backlog-report');

const arg = (n) => { const h = process.argv.slice(2).find((a) => a.startsWith(`--${n}=`)); return h ? h.slice(n.length + 3) : null; };
const STATE = path.join(os.homedir(), '.broadwayscore-state', 'gap-recovery');
const planPath = arg('plan') || path.join(STATE, 'plan.json');
const ledgerPath = arg('ledger') || path.join(STATE, 'attempts.jsonl');
const nightlyPath = arg('nightly') || path.join(__dirname, '..', 'data', 'audit', 'gap-recovery-nightly.jsonl');
const outDir = arg('out-dir') || path.join(os.homedir(), 'Documents', 'claude-outputs', 'text-backlog');

const readJsonl = (p) => { try { return fs.readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
const writeAtomic = (p, text) => { const tmp = `${p}.tmp-${process.pid}`; fs.writeFileSync(tmp, text); fs.renameSync(tmp, p); };

function main() {
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  if (!plan || !Array.isArray(plan.candidates)) throw new Error(`${planPath}: no candidates array`);
  const items = R.buildItems({ plan, ledgerRows: require('./lib/gap-recovery-ledger').readRows(ledgerPath) });
  const html = R.renderHtml({ items, nightlyRows: require('./lib/gap-recovery-nightly').readNightlyRows(nightlyPath), generatedAt: new Date().toISOString(), planRunId: plan.runId || '', terminal: Number.isFinite(plan.terminal) ? plan.terminal : null });
  fs.mkdirSync(outDir, { recursive: true });
  writeAtomic(path.join(outDir, 'review-text-backlog.html'), html);
  writeAtomic(path.join(outDir, 'all-items.csv'), R.toCsv(items));
  const s = R.summarize(items);
  console.log(`wrote ${path.join(outDir, 'review-text-backlog.html')}: ${s.total} reviews, openLive ${s.openLive}, openRecentRecheck ${s.openRecentRecheck}, openAwaitingOwner ${s.openAwaitingOwner}, ${s.parked} parked; ${JSON.stringify(s.byStatus)}`);
}

try { main(); } catch (e) { console.error(`gap-backlog-report: ${e.message}`); process.exitCode = 1; }
