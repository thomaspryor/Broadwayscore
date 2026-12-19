/**
 * Playwright launch fallback for cloud sessions (BRO-6258).
 *
 * The repo pins playwright ^1.58, which looks for chromium build 1234 under
 * PLAYWRIGHT_BROWSERS_PATH. The cloud image ships a different build
 * (/opt/pw-browsers/chromium-1243, symlinked as /opt/pw-browsers/chromium) and
 * sets PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD, so chromium.launch() died with
 * "Executable doesn't exist" and every Playwright tier fell through to paid
 * providers. launchExtras() returns { executablePath } only when Playwright's
 * own binary is missing and the image's chromium exists; otherwise {}, so Mac
 * and GitHub Actions launch exactly as before.
 */
const fs = require('fs');

const CLOUD_CHROMIUM = '/opt/pw-browsers/chromium';

/**
 * Pure: decide the executablePath override.
 * @param {{ bundled: string|null, exists: (p:string)=>boolean, fallback?: string }} o
 */
function pickExecutable({ bundled, exists, fallback = CLOUD_CHROMIUM }) {
  if (bundled && exists(bundled)) return null;
  return exists(fallback) ? fallback : null;
}

function launchExtras(chromium) {
  let bundled = null;
  try { bundled = chromium && chromium.executablePath(); } catch { /* browser build not resolvable */ }
  const exe = pickExecutable({ bundled, exists: (p) => fs.existsSync(p) });
  return exe ? { executablePath: exe } : {};
}

/**
 * Pure (BRO-8841): should we install Playwright's own chromium before launching?
 * Only when its pinned build is missing, there is no cloud fallback binary, and
 * we are on a Mac (the gap-recovery nightly's browser route). The 2026-12-06
 * nightly lost 4 subscriber reviews to "Executable doesn't exist ...
 * chromium-1234": a playwright bump moved the pinned build and nothing
 * installed it. CI installs browsers in its own setup step and cloud has the
 * image binary, so neither ever installs here.
 */
function needsBrowserInstall({ bundled, exists, platform, fallback = CLOUD_CHROMIUM, env = {} }) {
  if (platform !== 'darwin' || env.CI || env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD) return false;
  if (!bundled || exists(bundled)) return false;
  return !exists(fallback);
}

let installTried = false;
/** Install the pinned chromium once per process when needsBrowserInstall says so. */
function ensureBundledChromium(chromium, { run = require('child_process').spawnSync, log = console.log } = {}) {
  let bundled = null;
  try { bundled = chromium && chromium.executablePath(); } catch { /* unresolvable */ }
  if (installTried || !needsBrowserInstall({ bundled, exists: (p) => fs.existsSync(p), platform: process.platform, env: process.env })) return { installed: false };
  installTried = true;
  log(`  -> Playwright chromium missing (${bundled}); installing it once (BRO-8841)`);
  // The repo's own playwright CLI (not whatever npx resolves from the cwd), so the pinned build is installed.
  let cli = null;
  try { const c = require('path').join(require('path').dirname(require.resolve('playwright/package.json')), 'cli.js'); if (fs.existsSync(c)) cli = c; } catch { /* fall back to npx */ }
  const r = cli
    ? run(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit', timeout: 10 * 60 * 1000 })
    : run('npx', ['playwright', 'install', 'chromium'], { stdio: 'inherit', timeout: 10 * 60 * 1000, cwd: require('path').join(__dirname, '..', '..') });
  const ok = r && r.status === 0 && fs.existsSync(bundled);
  return { installed: ok, reason: ok ? null : `install exit ${r && r.status}` };
}

module.exports = { launchExtras, pickExecutable, needsBrowserInstall, ensureBundledChromium, CLOUD_CHROMIUM };
