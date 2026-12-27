#!/usr/bin/env node
'use strict';
/**
 * disk-headroom-tiers.js (BRO-8526): the self-healing disk floor's escalation.
 *
 * gc-merged-worktrees.sh runs this AFTER its worktree pass (landed job
 * worktrees are the first, biggest tier). If free space is still under the
 * headroom floor (WORKTREE_GC_HEADROOM_FLOOR_GB, default 45), it clears
 * regenerable caches tier by tier, re-measuring after each, and stops as soon
 * as the floor is met. On 2026-11-28 the Mac sat at 17-19GB free, job admission
 * deferred every reservation, and the hourly GC freed 1.9GB while the owner
 * cleared npm/CocoaPods/Codex caches by hand. Those are tiers here.
 *
 * Safety: every target must pass isSafeCacheTarget() (a fixed allowlist under
 * ~/Library/Caches, ~/.npm/_cacache and a few tool caches). Credentials,
 * cookies, browser profiles and anything outside the allowlist are refused
 * even if a tier names them. Worktrees and unmerged work are never touched.
 *
 * BRO-9646: the scraper logins live in ~/Library/Application Support/
 * BroadwayScorecard/browser-profiles/<outlet> (cookie-renew.js profileDir).
 * Chrome on macOS puts that profile's HTTP + JS caches under the mirrored
 * ~/Library/Caches/BroadwayScorecard/browser-profiles/<outlet>/<Profile>/
 * {Cache,Code Cache}: no cookies, no logins, regrown on the next visit. The
 * old blanket browser-profiles refusal kept those 3.9GB (and growing) out of
 * every tier while the Mac sat under 30GB free. Only those exact leaf cache
 * dirs under ~/Library/Caches are allowed; the Application Support profile
 * and every other browser-profiles path stay refused.
 *
 * CLI: disk-headroom-tiers.js [--floor-gb=45, default keeperFloorGiB()] [--dry-run] [--free-gb=N]
 * (Playwright browsers are deliberately not a tier; see defaultTiers.)
 * stdout: log lines, then a final `RESULT freed_kb=<n> before_gb=<a> after_gb=<b> below_floor=<0|1>`.
 * --free-gb only fakes the starting measurement (tests); later re-measures use df.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

/** Tiers in escalation order: cheapest-to-regenerate first. busy = process
 *  names that may be using the tier right now (cache-writing command lines for
 *  package managers, pgrep -x for Codex); a busy tier is skipped
 *  this run rather than pulled out from under a live `npm ci` or Codex.
 *  No Playwright tier: an older browser revision can still be pinned by a
 *  worktree, and a missing browser falls through to paid scrape providers. */
function defaultTiers(home = os.homedir()) {
  const c = (p) => path.join(home, 'Library/Caches', p);
  return [
    { id: 'package-caches', busy: ['npm', 'npx', 'yarn', 'pip', 'pip3', 'pod'], targets: [path.join(home, '.npm/_cacache'), c('Yarn'), c('pip'), c('node-gyp'), c('CocoaPods')] },
    { id: 'codex-caches', busy: ['Codex', 'codex'], targets: [c('com.openai.codex'), c('Codex')] },
    // 'scraper-chrome' is a BUSY_ARGS pseudo-name (command-line match, not pgrep).
    { id: 'scraper-browser-caches', busy: ['scraper-chrome'], targets: scraperBrowserCacheDirs(home) },
  ];
}

const BROWSER_CACHE_LEAVES = ['Cache', 'Code Cache', 'GPUCache'];
/** I/O: the HTTP/JS cache leaf dirs Chrome keeps for each scraper profile
 *  (<outlet>/<Profile>/{Cache,Code Cache,GPUCache}); never the profile itself. */
function scraperBrowserCacheDirs(home) {
  const root = path.join(home, 'Library/Caches/BroadwayScorecard/browser-profiles');
  const dirs = (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; } };
  const out = [];
  for (const outlet of dirs(root)) {
    for (const prof of dirs(path.join(root, outlet))) {
      for (const leaf of BROWSER_CACHE_LEAVES) out.push(path.join(root, outlet, prof, leaf));
    }
  }
  return out;
}

const SAFE_CACHE_RE = [
  /\/\.npm\/_cacache$/,
  /\/Library\/Caches\/(Yarn|pip|node-gyp|CocoaPods|com\.openai\.codex|Codex)$/,
];
const FORBIDDEN_RE = /(\/\.ssh|\/\.aws|\/\.gnupg|\/\.keys|\/Keychains|\/Cookies|browser-profiles|\/\.config\/gh|\/\.netrc|\.claude\/worktrees)/;
// Home-relative and fully anchored: exactly one outlet and one profile segment,
// then a cache leaf. Application Support (the logins) can never match.
const SCRAPER_BROWSER_CACHE_REL_RE = /^Library\/Caches\/BroadwayScorecard\/browser-profiles\/[^/]+\/[^/]+\/(Cache|Code Cache|GPUCache)$/;

/** Pure: may this exact path be deleted by the floor? */
function isSafeCacheTarget(p, home = os.homedir()) {
  const s = path.resolve(String(p || ''));
  if (!s.startsWith(path.resolve(home) + path.sep)) return false;
  if (s.includes('..')) return false;
  if (SCRAPER_BROWSER_CACHE_REL_RE.test(path.relative(path.resolve(home), s))) {
    return !FORBIDDEN_RE.test(s.replace(/\/browser-profiles\//, '/'));
  }
  if (FORBIDDEN_RE.test(s)) return false;
  return SAFE_CACHE_RE.some((re) => re.test(s));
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

/** I/O: the path's real location is exactly where its name says (no
 *  symlinked ancestor or leaf redirects the delete somewhere else). */
function notRedirected(p, home) {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return false;
    return fs.realpathSync(p) === path.join(fs.realpathSync(home), path.relative(home, p));
  } catch { return false; }
}

/** I/O: concrete existing, allowlisted, non-redirected paths for one tier. */
function resolveTierTargets(tier, home) {
  return (tier.targets || []).filter((p) => fs.existsSync(p) && isSafeCacheTarget(p, home) && notRedirected(p, home));
}

function busyProcess(names, isRunning) {
  return (names || []).find((n) => isRunning(n)) || null;
}
// BRO-8526 ship-check: `pgrep -x npm` never matched (npm's process name is
// node; its title is "npm ci" / "npm exec ..."), so a concurrent job's install
// could lose its cache mid-run. Match the full command line instead, and only
// the commands that WRITE the cache: a long-lived `npm exec @playwright/mcp`
// server (several always run on the Mac) must not pin the tier busy forever.
const BUSY_ARGS = {
  // (\s+\S+)*? lets global options sit before the subcommand (npm --prefix x ci).
  npm: /(^|\/)npm(-cli\.js)?(\s+\S+)*?\s+(ci|install|i|add|update|up|rebuild|cache)(\s|$)|(^|\/)npm(-cli\.js)?\s+exec\s+--yes\b/,
  npx: /(^|\/)npx(-cli\.js)?\s+(-y|--yes)\b/,
  yarn: /(^|\/)yarn(\.c?js)?(\s|$)/,
  pip: /(^|\/)pip3?(\s+\S+)*?\s+(install|download|wheel)(\s|$)|\s-m\s+pip(\s+\S+)*?\s+(install|download|wheel)(\s|$)/,
  pip3: /(^|\/)pip3(\s+\S+)*?\s+(install|download|wheel)(\s|$)/,
  pod: /(^|\/)pod\s+(install|update|repo|cache)\b/,
  // A scraper Chrome (paywall-browser-*, recover-*-browser, cookie renew) has a
  // --user-data-dir under the scraper profiles: leave its caches alone.
  'scraper-chrome': /--user-data-dir[= ].*BroadwayScorecard\/browser-profiles\//,
};
/** Pure: is a cache-writing `name` command among these `ps -axo args=` lines? */
function argsBusy(name, lines) {
  const re = BUSY_ARGS[name];
  return Boolean(re) && lines.some((l) => re.test(l));
}
let psCache = null;
function psLines() {
  if (psCache && Date.now() - psCache.at < 2000) return psCache.lines;
  let lines = null;
  try { lines = execFileSync('ps', ['-axo', 'args='], { encoding: 'utf8', timeout: 5000, maxBuffer: 16 << 20 }).split('\n'); } catch { /* below */ }
  psCache = { at: Date.now(), lines };
  return lines;
}
function pgrepRunning(name) {
  if (BUSY_ARGS[name]) {
    const lines = psLines();
    return lines === null ? true : argsBusy(name, lines); // ps failed: assume busy (safe side)
  }
  // pgrep exit 1 = no match; anything else (missing, timeout) = unknown = busy.
  try { execFileSync('pgrep', ['-x', name], { stdio: 'ignore', timeout: 5000 }); return true; } catch (e) { return !(e && e.status === 1); }
}

function fmt(kb) { const gb = kb / 1048576; return gb >= 1 ? `${gb.toFixed(1)}GB` : `${Math.round(kb / 1024)}MB`; }

function run({ floorGb, dryRun, freeGbOverride, home = os.homedir(), measurePath = home, log = console.log, isRunning = pgrepRunning }) {
  const measure = (freedKb) => (Number.isFinite(freeGbOverride) ? freeGbOverride + Math.floor(freedKb / 1048576) : freeGbOf(measurePath));
  const before = measure(0);
  // Sized only when below the floor: a healthy disk pays no du scans while the
  // caller holds the GC lock (ship-check/Codex).
  const below0 = Number.isFinite(before) && Number.isFinite(floorGb) && before < floorGb;
  const tiers = !below0 ? [] : defaultTiers(home).map((t) => {
    const targets = resolveTierTargets(t, home).map((p) => ({ p, kb: duKb(p) }));
    return { id: t.id, busy: t.busy, targets, kb: targets.reduce((s, x) => s + x.kb, 0) };
  });
  // Re-measured after each tier (not projected from du estimates): APFS
  // snapshots and concurrent writers mean freed bytes and free space differ.
  const picked = [];
  let freed = 0;
  let after = before;
  if (below0) {
    for (const t of tiers) {
      if (after >= floorGb) break;
      if (!(t.kb > 0)) continue;
      const busy = busyProcess(t.busy, isRunning);
      if (busy) { log(`SKIP  headroom tier=${t.id} — ${busy} is running`); continue; }
      picked.push(t.id);
      for (const { p, kb } of t.targets) {
        if (!isSafeCacheTarget(p, home) || !notRedirected(p, home)) continue; // re-check right before delete
        psCache = null; // busy re-checked per target: an install may have started during the last delete
        const late = busyProcess(t.busy, isRunning);
        if (late) { log(`SKIP  headroom tier=${t.id} ${p} — ${late} started`); continue; }
        if (dryRun) { log(`WOULD-CLEAN  headroom tier=${t.id} ${p} — ${fmt(kb)}`); freed += kb; continue; }
        try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); freed += kb; log(`CLEAN  headroom tier=${t.id} ${p} — freed ${fmt(kb)}`); } catch (e) { log(`WARN  headroom tier=${t.id} ${p} — ${e.message}`); }
      }
      after = dryRun ? before + Math.floor(freed / 1048576) : measure(freed);
    }
  }
  const below = Number.isFinite(after) && after < floorGb ? 1 : 0;
  if (picked.length) log(`ESCALATE  headroom floor ${floorGb}GB: tiers=${picked.join(',')} freed ${fmt(freed)} — free ${before}GB -> ${after}GB${dryRun ? ' (dry-run)' : ''}`);
  log(`RESULT freed_kb=${freed} before_gb=${before} after_gb=${after} below_floor=${below}`);
  return { freed, before, after, below, picked };
}

module.exports = { defaultTiers, isSafeCacheTarget, selectTiers, busyProcess, argsBusy, run };

if (require.main === module) {
  const arg = (n) => { const a = process.argv.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : ''; };
  const floorGb = Number(arg('floor-gb') || require('./mac-storage-budget.js').keeperFloorGiB());
  const fg = arg('free-gb');
  // --home is a test seam: accepted only under a temp dir (same posture as
  // WORKTREE_GC_LOCK_DIR / WORKTREE_GC_SALVAGE_DIR), so no override can point
  // the deletes at a real home.
  const h = arg('home');
  const tmpRoots = ['/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/'];
  for (const t of [os.tmpdir()]) { tmpRoots.push(t.endsWith('/') ? t : `${t}/`); try { tmpRoots.push(`${fs.realpathSync(t)}/`); } catch { /* none */ } }
  // The home's REAL location must be a temp dir too: a /tmp symlink to the real
  // home would otherwise pass the text check and enable IGNORE_BUSY on it.
  let hReal = h;
  if (h) { try { hReal = `${fs.realpathSync(h)}/`; } catch { hReal = ''; } }
  let realHome = '';
  try { realHome = `${fs.realpathSync(os.homedir())}/`; } catch { /* none */ }
  if (h && (h.includes('..') || !tmpRoots.some((r) => h.startsWith(r)) || !hReal || !tmpRoots.some((r) => hReal.startsWith(r)) || (realHome && (hReal === realHome || realHome.startsWith(hReal))))) {
    console.log(`WARN  headroom --home rejected (not a temp dir): ${h}`);
    console.log('RESULT freed_kb=0 before_gb=? after_gb=? below_floor=0');
    process.exit(0);
  }
  // Busy-process override: honoured only with the temp-home seam (a test runner
  // launched by `npm test` would otherwise always look like a busy npm).
  const testNoBusy = Boolean(h) && process.env.WORKTREE_GC_HEADROOM_IGNORE_BUSY === '1';
  run({ ...(testNoBusy ? { isRunning: () => false } : {}), home: h || os.homedir(), floorGb, dryRun: process.argv.includes('--dry-run'), freeGbOverride: fg === '' ? NaN : Number(fg), measurePath: arg('measure-path') || os.homedir() });
}
