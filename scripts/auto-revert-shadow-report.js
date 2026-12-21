#!/usr/bin/env node
'use strict';
/**
 * auto-revert-shadow-report.js — BRO-7114: read the auto-revert shadow logs
 * (the `auto-revert-shadow` artifacts main-infra-rerun.yml uploads, written by
 * scripts/auto-revert-shadow-log.js) and say whether 14+ days passed with zero
 * would-be false reverts. Advisory: no CI step runs it as a gate.
 *
 *   node scripts/auto-revert-shadow-report.js [--dir <folder of *.json logs>] [--min-days 14] [--json]
 *
 * Without --dir it lists and downloads the artifacts with `gh api` (needs GH_TOKEN).
 * Exit 0 ready, 1 any would-be false revert, 2 inconclusive (fewer than --min-days,
 * or an unread window / would-revert never seen resolved).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { summarizeShadow } = require('./auto-revert-shadow-log.js');

const REPO = process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore';
const ARTIFACT = 'auto-revert-shadow';

/** Every *.json under dir (recursive), parsed; unreadable files are skipped. */
function readLogsFromDir(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...readLogsFromDir(p));
    else if (e.name.endsWith('.json')) { try { out.push(JSON.parse(fs.readFileSync(p, 'utf8'))); } catch { /* skip a torn file */ } }
  }
  return out;
}

function downloadArtifacts(exec = execFileSync) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-shadow-'));
  const ids = [];
  for (let page = 1; page <= 20; page++) {
    const j = JSON.parse(exec('gh', ['api', `repos/${REPO}/actions/artifacts?name=${ARTIFACT}&per_page=100&page=${page}`,
      '--jq', '{total: .total_count, ids: [.artifacts[] | select(.expired | not) | .id]}'], { encoding: 'utf8' }));
    ids.push(...j.ids);
    if (j.ids.length < 100) break;
  }
  for (const id of ids) {
    const zip = path.join(dir, `${id}.zip`);
    fs.writeFileSync(zip, exec('gh', ['api', `repos/${REPO}/actions/artifacts/${id}/zip`], { maxBuffer: 64 * 1024 * 1024 }));
    exec('unzip', ['-o', '-q', zip, '-d', path.join(dir, String(id))]);
    fs.unlinkSync(zip);
  }
  return { dir, count: ids.length };
}

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

function main() {
  const { hasHelpFlag } = require('./lib/cli-help.js');
  if (hasHelpFlag(process.argv.slice(2))) {
    console.log('Usage: node scripts/auto-revert-shadow-report.js [--dir logs/] [--min-days 14] [--json]\nExit 0 ready, 1 any would-be false revert, 2 inconclusive (short window or unresolved rows).');
    return;
  }
  let dir = arg('--dir', null);
  if (!dir) { const d = downloadArtifacts(); dir = d.dir; console.error(`downloaded ${d.count} ${ARTIFACT} artifact(s)`); }
  const s = summarizeShadow(readLogsFromDir(dir), { minDays: Number(arg('--min-days', '14')) });
  if (process.argv.includes('--json')) console.log(JSON.stringify(s, null, 2));
  else {
    console.log(`shadow logs: ${s.snapshots} snapshot(s), ${s.firstAt || '-'} .. ${s.lastAt || '-'} (${s.daysCovered} day(s) covered)`);
    console.log(`transitions ${s.transitions}, would revert ${s.wouldRevert} (true ${s.trueBreakages}, other-fix ${s.otherFix}, unresolved ${s.unresolved}), awaiting confirm ${s.awaitingConfirm}, unknown ${s.unknown}`);
    console.log(`would-be false reverts: ${s.falseReverts} confirmed + ${s.ifConfirmedFalse} if-confirmed`);
    for (const r of s.falseRows) console.log(`  FALSE ${r.candidate} red@${r.redSha} ${r.at} ${r.subject || ''}`);
    console.log(s.exitCode === 0 ? 'READY: window long enough and clean' : s.exitCode === 1 ? 'NOT READY: would-be false revert(s)' : 'NOT READY: inconclusive (window shorter than required, or unread/unresolved rows)');
  }
  process.exitCode = s.exitCode;
}

if (require.main === module) main();

module.exports = { readLogsFromDir, downloadArtifacts };
