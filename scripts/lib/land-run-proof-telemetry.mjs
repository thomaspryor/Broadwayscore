#!/usr/bin/env node
// BRO-9157: how often lands carry a run record, so the advisory land-time run-proof check (BRO-9138,
// scripts/lib/land-run-proof.mjs) can be armed on data, not a guess (CLAUDE.md rule 19).
//
// land.yml writes the Checks job's run_proof verdict onto each data/audit/landings.jsonl row as `runProof`
// (none | ok | missing | unknown). This tallies a trailing window:
//   judged     ok + missing (lands that edited a runnable script)
//   missing    lands whose edited runnable script had no EXECUTED:/NO-LIVE-RUN: record
//   missingShare = missing / judged; the number to watch before arming
//   unrecorded rows with no runProof: merge-train riders (the holder wrote their row, BRO-5282), lands from a tree
//              whose ledger lib predates this field, or a skipped step (LAND_RUN_PROOF_DISABLED). Structural, not a bug.
//
// Usage: node scripts/lib/land-run-proof-telemetry.mjs [--days=7] [--json] [--file=data/audit/landings.jsonl]
// Read-only; always exits 0 except on bad usage (2). Writes a step summary when $GITHUB_STEP_SUMMARY is set.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { isMainModule } from './is-main-module.mjs';

const require = createRequire(import.meta.url);
const { parseLandings, LANDINGS_REL, RUN_PROOF_VALUES } = require('./landings-ledger.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * PURE. Tally landings rows by runProof inside [sinceMs, untilMs).
 * -> { lands, byStatus: { none, ok, missing, unknown }, unrecorded, judged, missingShare (null when judged = 0) }
 */
export function tallyRunProof(rows, { sinceMs = -Infinity, untilMs = Infinity } = {}) {
  const byStatus = Object.fromEntries(RUN_PROOF_VALUES.map((v) => [v, 0]));
  let lands = 0;
  let unrecorded = 0;
  for (const r of rows || []) {
    const t = Date.parse(r && r.ts);
    if (!Number.isFinite(t) || t < sinceMs || t >= untilMs) continue;
    lands += 1;
    if (RUN_PROOF_VALUES.includes(r.runProof)) byStatus[r.runProof] += 1; else unrecorded += 1;
  }
  const judged = byStatus.ok + byStatus.missing;
  return { lands, byStatus, unrecorded, judged, missingShare: judged ? byStatus.missing / judged : null };
}

/** PURE. One-paragraph report lines. */
export function formatTally(t, { days }) {
  const pct = t.missingShare == null ? 'n/a' : `${Math.round(t.missingShare * 100)}%`;
  return [
    `land-run-proof telemetry, last ${days} day(s): ${t.lands} land(s); run proof ok ${t.byStatus.ok}, missing ${t.byStatus.missing} (${pct} of ${t.judged} judged), none ${t.byStatus.none}, unknown ${t.byStatus.unknown}, unrecorded ${t.unrecorded}.`,
    '  judged = lands that edited a runnable script; unrecorded = merge-train riders, older ledger lib, or the step skipped (not a bug).',
  ];
}

function main(argv = process.argv.slice(2)) {
  const o = { days: 7, json: false, file: path.join(ROOT, LANDINGS_REL) };
  for (const a of argv) {
    let m;
    if (a === '--help' || a === '-h') { console.log('usage: node scripts/lib/land-run-proof-telemetry.mjs [--days=7] [--json] [--file=<landings.jsonl>]'); return 0; }
    if ((m = a.match(/^--days=(\d+(?:\.\d+)?)$/)) && Number(m[1]) > 0) o.days = Number(m[1]);
    else if (a === '--json') o.json = true;
    else if ((m = a.match(/^--file=(.+)$/))) o.file = path.resolve(m[1]);
    else { console.error(`unknown or bad argument: ${a}`); return 2; }
  }
  const text = fs.existsSync(o.file) ? fs.readFileSync(o.file, 'utf8') : '';
  const now = Date.now();
  const t = tallyRunProof(parseLandings(text), { sinceMs: now - o.days * DAY_MS, untilMs: now + 1 });
  if (o.json) { console.log(JSON.stringify({ days: o.days, ...t })); return 0; }
  const lines = formatTally(t, o);
  console.log(lines.join('\n'));
  if (process.env.GITHUB_STEP_SUMMARY) {
    try { fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, ['### Land run proof (advisory, BRO-9157)', ...lines, ''].join('\n') + '\n'); } catch { /* summary is cosmetic */ }
  }
  return 0;
}

if (isMainModule(import.meta.url)) process.exitCode = main();
