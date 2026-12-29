#!/usr/bin/env node
/**
 * Free first-pass money research on the owner's ChatGPT plan (BRO-9171).
 *   node scripts/money-research-codex.js --show=slug[,slug] [--dry-run] [--timeout-min=12]
 *   node scripts/money-research-codex.js --queue [--limit=5]     # shows in data/commercial-research-queue.json
 *   --rotate     with --queue, move the start point each UTC day so a daily run walks the whole queue
 * Needs the Codex CLI and login (bash scripts/codex/ensure-cli.sh). New facts go to the pending file only.
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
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

/**
 * Merge a Codex row into the show's pending row. Another detector's row keeps its provenance and filled fields,
 * but Codex's moneyClaims are appended (deduped on field+value) instead of being dropped (BRO-9171 review note).
 */
function mergeCodexRow(existing, row) {
  const ex = existing || {};
  // Only Codex's own earlier row (or no row) is replaced. deep-research-commercial.js rows carry no detectedBy,
  // so an empty detectedBy is another detector's row too (BRO-9171 review).
  if (!Object.keys(ex).length || ex.detectedBy === row.detectedBy) return { ...ex, ...row };
  // Row-level fields (capitalization, weekly running cost and their sources) are NOT filled in from Codex: the
  // apply gate reads them at the row's detectedBy/confidence, so a medium-confidence Codex figure would be
  // applied as the other detector's high-confidence one (BRO-9171 review). Codex facts ride as claims only.
  const merged = { ...ex };
  // Each claim keeps its own detector and source: the row's detectedBy/confidence/sourceUrl stay the other
  // detector's, so a Codex claim must not borrow them (BRO-9171 review).
  const key = (c) => `${c.field}|${JSON.stringify(c.value)}`;
  const claims = Array.isArray(ex.moneyClaims) ? ex.moneyClaims.map(c => ({ detectedBy: ex.detectedBy, ...(ex.sourceUrl && !c.sourceUrl ? { sourceUrl: ex.sourceUrl } : {}), ...c })) : [];
  const seen = new Set(claims.map(key));
  for (const c of row.moneyClaims || []) {
    if (seen.has(key(c))) continue;
    claims.push({ ...c, detectedBy: row.detectedBy, confidence: c.confidence || row.confidence, ...(row.sourceUrl && !c.sourceUrl ? { sourceUrl: row.sourceUrl } : {}) });
    seen.add(key(c));
  }
  if (claims.length) merged.moneyClaims = claims;
  return merged;
}

/** `limit` queued slugs; with a date, start at an offset that moves `limit` places a day so a daily run covers the whole queue. */
function queueSlice(queue, limit, nowIso) {
  const list = (queue || []).filter(Boolean);
  if (!nowIso || list.length <= limit) return list.slice(0, limit);
  const day = Math.floor(Date.parse(nowIso) / 86400000);
  const start = (day * limit) % list.length;
  return [...list.slice(start), ...list.slice(0, start)].slice(0, limit);
}

async function main() {
  const shows = readJson(dataFile('shows.json'), { shows: [] }); const showArr = shows.shows || shows;
  const commercial = readJson(dataFile('commercial.json'), { shows: {} }).shows || {};
  let slugs = (arg('show') || '').split(',').filter(Boolean);
  if (flag('queue')) slugs = queueSlice(readJson(dataFile('commercial-research-queue.json'), { shows: [] }).shows || [], Number(arg('limit') || 5), flag('rotate') ? new Date().toISOString() : null);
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
      pending.shows[slug] = carryHumanReviewHold(pending.shows[slug], mergeCodexRow(pending.shows[slug], row));
      wrote++;
    }
  }
  if (wrote) { pending.lastUpdated = now; fs.writeFileSync(pendingPath, JSON.stringify(pending, null, 2) + '\n'); }
  console.log(`wrote ${wrote} pending row(s)${flag('dry-run') ? ' (dry run)' : ''}`);
  return 0;
}
module.exports = { main, mergeCodexRow, queueSlice };
if (require.main === module) runMain(main);
