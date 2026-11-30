#!/usr/bin/env node
'use strict';
/**
 * disk-headroom-tiers.js (BRO-8526): the self-healing disk floor's escalation.
 *
 * gc-merged-worktrees.sh runs this AFTER its worktree pass (landed job
 * worktrees are the first, biggest tier). If free space is still under the
 * headroom floor (WORKTREE_GC_HEADROOM_FLOOR_GB, default 40), it clears
 * regenerable caches tier by tier, re-measuring after each, and stops as soon
 * as the floor is met. On 2026-11-28 the Mac sat at 17-19GB free, job admission
 * deferred every reservation, and the hourly GC freed 1.9GB while the owner
 * cleared npm/CocoaPods/Codex caches by hand. Those are tiers here.
 *
 * Safety: every target must pass isSafeCacheTarget() (a fixed allowlist under
 * ~/Library/Caches, ~/.npm/_cacache and a few tool caches). Credentials,
 * cookies, browser profiles (BroadwayScorecard/browser-profiles holds scraper
 * logins) and anything outside the allowlist are refused even if a tier
 * names them. Worktrees and unmerged work are never touched here.
 *
 * CLI: disk-headroom-tiers.js --floor-gb=40 [--dry-run] [--free-gb=N]
 * stdout: log lines, then a final `RESULT freed_kb=<n> before_gb=<a> after_gb=<b> below_floor=<0|1>`.
 * --free-gb only fakes the starting measurement (tests); later re-measures use df.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** Tiers in escalation order: cheapest-to-regenerate first. */
function defaultTiers(home = os.homedir()) {
  const c = (p) => path.join(home, 'Library/Caches', p);
  return [
    { id: 'package-caches', targets: [path.join(home, '.npm/_cacache'), c('Yarn'), c('pip'), c('node-gyp'), c('CocoaPods')] },
    { id: 'playwright-old-browsers', playwrightRoots: [c('ms-playwright'), c('ms-playwright-mcp')] },
    { id: 'codex-caches', targets: [c('com.openai.codex'), c('Codex')] },
  ];
}

const SAFE_CACHE_RE = [
  /\/\.npm\/_cacache$/,
  /\/Library\/Caches\/(Yarn|pip|node-gyp|CocoaPods|com\.openai\.codex|Codex)$/,
  /\/Library\/Caches\/ms-playwright(-mcp)?\/[A-Za-z0-9_]+-\d+$/,
];
const FORBIDDEN_RE = /(\/\.ssh|\/\.aws|\/\.gnupg|\/\.keys|\/Keychains|\/Cookies|browser-profiles|\/\.config\/gh|\/\.netrc|\.claude\/worktrees)/;

/** Pure: may this exact path be deleted by the floor? */
function isSafeCacheTarget(p, home = os.homedir()) {
  const s = path.resolve(String(p || ''));
  if (!s.startsWith(path.resolve(home) + path.sep)) return false;
  if (s.includes('..') || FORBIDDEN_RE.test(s)) return false;
  return SAFE_CACHE_RE.some((re) => re.test(s));
}

/** Pure: in a Playwright browser cache, every `<name>-<rev>` dir except the
 *  newest revision of each name (an older one is only kept by a pinned
 *  playwright, which re-downloads it on demand). */
function oldPlaywrightRevisions(entries) {
  const newest = new Map();
  const parsed = [];
  for (const e of entries) {
    const m = /^([A-Za-z0-9_]+)-(\d+)$/.exec(e);
    if (!m) continue;
    const rev = Number(m[2]);
    parsed.push({ e, name: m[1], rev });
    if (!newest.has(m[1]) || rev > newest.get(m[1])) newest.set(m[1], rev);
  }
  return parsed.filter((x) => x.rev < newest.get(x.name)).map((x) => x.e);
}

/** Pure: which tiers to run. Below the floor, tiers run in order until the
 *  projected free space (start + sizes of the tiers so far) reaches the floor.
 *  At/above the floor nothing runs. Tiers with nothing to free are skipped. */
function selectTiers({ freeGb, floorGb, tierSizesKb }) {
  if (!Number.isFinite(freeGb) || !Number.isFinite(floorGb) || freeGb >= floorGb) return [];
  const picked = [];
  let projected = freeGb;
  for (const t of tierSizesKb) {
    if (projected >= floorGb) break;
    if (!(t.kb > 0)) continue;
    picked.push(t.id);
    projected += t.kb / 1024 / 1024;
  }
  return picked;
}

function duKb(p) {
  try {
    const out = execFileSync('du', ['-sk', p], { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'ignore'] });
    return Number(out.split('\t')[0]) || 0;
  } catch (err) {
    const out = err && typeof err.stdout === 'string' ? err.stdout : '';
    return Number(out.split('\t')[0]) || 0;
  }
}

function freeGbOf(p) {
  try {
    const df = execFileSync('df', ['-Pk', p], { encoding: 'utf8', timeout: 10000 });
    return Math.floor(Number(df.trim().split('\n')[1].split(/\s+/)[3]) / 1024 / 1024);
  } catch { return NaN; }
}

/** I/O: concrete existing, allowlisted paths for one tier. */
function resolveTierTargets(tier, home) {
  const out = [...(tier.targets || [])];
  for (const root of tier.playwrightRoots || []) {
    let entries = [];
    try { entries = fs.readdirSync(root); } catch { continue; }
    out.push(...oldPlaywrightRevisions(entries).map((e) => path.join(root, e)));
  }
  return out.filter((p) => fs.existsSync(p) && isSafeCacheTarget(p, home));
}

function fmt(kb) { const gb = kb / 1048576; return gb >= 1 ? `${gb.toFixed(1)}GB` : `${Math.round(kb / 1024)}MB`; }

function run({ floorGb, dryRun, freeGbOverride, home = os.homedir(), measurePath = home, log = console.log }) {
  const before = Number.isFinite(freeGbOverride) ? freeGbOverride : freeGbOf(measurePath);
  const tiers = defaultTiers(home).map((t) => {
    const targets = resolveTierTargets(t, home).map((p) => ({ p, kb: duKb(p) }));
    return { id: t.id, targets, kb: targets.reduce((s, x) => s + x.kb, 0) };
  });
  const picked = selectTiers({ freeGb: before, floorGb, tierSizesKb: tiers });
  let freed = 0;
  let after = before;
  for (const id of picked) {
    const t = tiers.find((x) => x.id === id);
    for (const { p, kb } of t.targets) {
      if (!isSafeCacheTarget(p, home)) continue; // re-check right before delete
      if (dryRun) { log(`WOULD-CLEAN  headroom tier=${id} ${p} — ${fmt(kb)}`); freed += kb; continue; }
      try { fs.rmSync(p, { recursive: true, force: true }); freed += kb; log(`CLEAN  headroom tier=${id} ${p} — freed ${fmt(kb)}`); } catch (e) { log(`WARN  headroom tier=${id} ${p} — ${e.message}`); }
    }
    if (!dryRun) {
      after = Number.isFinite(freeGbOverride) ? before + Math.floor(freed / 1048576) : freeGbOf(measurePath);
      if (after >= floorGb) break;
    } else after = before + Math.floor(freed / 1048576);
  }
  const below = Number.isFinite(after) && after < floorGb ? 1 : 0;
  if (picked.length) log(`ESCALATE  headroom floor ${floorGb}GB: tiers=${picked.join(',')} freed ${fmt(freed)} — free ${before}GB -> ${after}GB${dryRun ? ' (dry-run)' : ''}`);
  log(`RESULT freed_kb=${freed} before_gb=${before} after_gb=${after} below_floor=${below}`);
  return { freed, before, after, below, picked };
}

module.exports = { defaultTiers, isSafeCacheTarget, oldPlaywrightRevisions, selectTiers, run };

if (require.main === module) {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const floorGb = Number(arg('floor-gb') || 40);
  const fg = arg('free-gb');
  // --home is a test seam: accepted only under a temp dir (same posture as
  // WORKTREE_GC_LOCK_DIR / WORKTREE_GC_SALVAGE_DIR), so no override can point
  // the deletes at a real home.
  const h = arg('home');
  if (h && (h.includes('..') || !/^(\/tmp\/|\/private\/tmp\/|\/var\/folders\/|\/private\/var\/folders\/)/.test(h))) {
    console.log(`WARN  headroom --home rejected (not a temp dir): ${h}`);
    console.log('RESULT freed_kb=0 before_gb=? after_gb=? below_floor=0');
    process.exit(0);
  }
  run({ home: h || os.homedir(), floorGb, dryRun: process.argv.includes('--dry-run'), freeGbOverride: fg === '' ? NaN : Number(fg), measurePath: arg('measure-path') || os.homedir() });
}
