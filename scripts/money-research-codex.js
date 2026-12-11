#!/usr/bin/env node
/**
 * Free first-pass money research on the owner's ChatGPT plan (BRO-9171).
 *   node scripts/money-research-codex.js --show=slug[,slug] [--dry-run] [--timeout-min=12]
 *   node scripts/money-research-codex.js --queue [--limit=5]     # shows in data/commercial-research-queue.json
 * Needs the Codex CLI and login (bash scripts/codex/ensure-cli.sh). New facts go to the pending file only.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { MAIN_REPO_ROOT } = require('./lib/repo-root');
const { buildResearchPrompt, parseResearchOutput, buildResearchRow } = require('./lib/money-research');
const { runMain } = require('./lib/run-main');
const { carryHumanReviewHold } = require('./lib/commercial-apply-gate');
require('./lib/cli-help').exitOnHelp(module);

const arg = (k) => { const a = process.argv.find(x => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : null; };
const flag = (k) => process.argv.includes(`--${k}`);
const dataFile = (f, writable) => {
  const local = path.join(__dirname, '..', 'data', f);
  return writable || fs.existsSync(local) ? local : path.join(MAIN_REPO_ROOT, 'data', f);
};
const readJson = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return d; } };

function runCodex(prompt, timeoutMs) {
  const out = path.join(os.tmpdir(), `codex-money-${process.pid}-${Date.now()}.txt`);
  const r = spawnSync('codex', ['exec', '--skip-git-repo-check', '-s', 'read-only', '-c', 'tools.web_search=true', '-c', 'web_search="live"', '--output-last-message', out, prompt],
    { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  let text = '';
  try { text = fs.readFileSync(out, 'utf8'); fs.unlinkSync(out); } catch { /* no output */ }
  return { status: r.status, text, stderr: ((r.error && r.error.message) || r.stderr || '').slice(-300) };
}

async function main() {
  const shows = readJson(dataFile('shows.json'), { shows: [] }); const showArr = shows.shows || shows;
  const commercial = readJson(dataFile('commercial.json'), { shows: {} }).shows || {};
  let slugs = (arg('show') || '').split(',').filter(Boolean);
  if (flag('queue')) slugs = (readJson(dataFile('commercial-research-queue.json'), { shows: [] }).shows || []).slice(0, Number(arg('limit') || 5));
  if (!slugs.length) { console.error('no shows (use --show=slug or --queue)'); return 2; }
  const timeoutMs = Number(arg('timeout-min') || 12) * 60000;
  const pendingPath = dataFile('commercial-pending-review.json', true);
  const pending = readJson(pendingPath, { shows: {}, lastUpdated: null }); pending.shows = pending.shows || {};
  const now = new Date().toISOString(); let wrote = 0;
  for (const slug of slugs) {
    const show = showArr.find(s => (s.slug || s.id) === slug);
    if (!show) { console.log(`${slug}: not in shows.json, skipped`); continue; }
    const t0 = Date.now();
    const r = runCodex(buildResearchPrompt(show, commercial[slug]), timeoutMs);
    const row = buildResearchRow(parseResearchOutput(r.text).claims, { now });
    console.log(`${slug}: codex exit ${r.status} in ${Math.round((Date.now() - t0) / 1000)}s, ${row ? `${row.moneyClaims.length} fact(s): ${row.moneyClaims.map(c => `${c.field}=${c.value}`).join(', ')}` : 'no sourced facts'}${r.status ? ` ${r.stderr}` : ''}`);
    if (row && !flag('dry-run')) {
      const ex = pending.shows[slug] || {};
      pending.shows[slug] = carryHumanReviewHold(ex, ex.detectedBy && ex.detectedBy !== row.detectedBy
        ? { ...ex, ...Object.fromEntries(Object.entries(row).filter(([k]) => !['detectedBy', 'confidence', 'sourceHost'].includes(k) && ex[k] == null)) }
        : { ...ex, ...row });
      wrote++;
    }
  }
  if (wrote) { pending.lastUpdated = now; fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n'); }
  console.log(`wrote ${wrote} pending row(s)${flag('dry-run') ? ' (dry run)' : ''}`);
  return 0;
}
module.exports = { main };
if (require.main === module) runMain(main);
