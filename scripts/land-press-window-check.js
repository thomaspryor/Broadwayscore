#!/usr/bin/env node
'use strict';
/**
 * BRO-8903: the landing hold decision for land.yml (checks job) and for dry-run replays. Always exits 0; prints one JSON
 * line and, with --github, ::notice/::warning plus GITHUB_OUTPUT lines (status, hold, until_ms). Never mutates anything.
 *   node scripts/land-press-window-check.js --base <ref> --head <ref> [--branch land/x] [--now ISO] [--shows data/shows.json]
 *        [--mode advisory|enforce|off] [--files a,b] [--message "..."] [--github]
 * --files/--message replace the git inputs (replays and tests). Mode defaults to LAND_PRESS_HOLD, else advisory.
 * Decision rules: scripts/lib/land-press-window.js. The window itself: press-night-clock.js WINDOWS.protect.
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { decideLandHold } = require('./lib/land-press-window');

const ROOT = path.resolve(__dirname, '..');
const arg = (k, d = '') => {
  const eq = process.argv.find((x) => x.startsWith(`--${k}=`));
  if (eq) return eq.slice(k.length + 3);
  const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : d;
};
const git = (args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });

function main() {
  const base = arg('base', 'origin/main');
  const head = arg('head', 'HEAD');
  const nowMs = arg('now') ? Date.parse(arg('now')) : Date.now();
  let changedFiles = []; let commitMessages = [];
  if (arg('files') || arg('message')) {
    changedFiles = arg('files').split(',').map((s) => s.trim()).filter(Boolean);
    commitMessages = arg('message') ? [arg('message')] : [];
  } else {
    try {
      changedFiles = git(['diff', '--no-renames', '--name-only', `${base}...${head}`]).split('\n').filter(Boolean);
      commitMessages = git(['log', '--format=%B%x00', `${base}..${head}`]).split('\0');
    } catch (e) {
      // Unreadable git inputs: fail OPEN (land), never hold on an input error.
      return finish({ status: 'allow', mode: 'advisory', hold: false, wouldHold: false, reason: `git failed, not holding: ${String(e.message).split('\n')[0]}`, until: null, untilMs: null, urgent: null, nights: [], skipped: [] });
    }
  }
  let shows = null;
  try {
    const raw = JSON.parse(fs.readFileSync(path.resolve(ROOT, arg('shows', 'data/shows.json')), 'utf8'));
    shows = Array.isArray(raw) ? raw : raw.shows;
  } catch { shows = null; }
  // The opening-night lane's own code set (same source as lane-code-freeze-check.js); unreadable = no extra exemption.
  let laneFiles = [];
  try { laneFiles = require('./lib/opening-night-lane/rehearsal').laneCodeFiles().map((f) => path.relative(ROOT, f)); } catch { laneFiles = []; }
  const mode = arg('mode') || process.env.LAND_PRESS_HOLD || 'advisory';
  return finish(decideLandHold({ shows, nowMs, branch: arg('branch', process.env.BRANCH || ''), changedFiles, commitMessages, laneFiles, mode }));
}

function finish(r) {
  const gh = process.argv.includes('--github');
  console.log(JSON.stringify({ status: r.status, mode: r.mode, hold: r.hold, wouldHold: r.wouldHold, until: r.until, reason: r.reason, urgent: r.urgent, nights: r.nights.map((n) => n.showId), skipped: r.skipped }));
  if (r.wouldHold) {
    const tail = r.hold ? 'This landing is parked until the hold ends.' : `Advisory (LAND_PRESS_HOLD=${r.mode}): nothing is held.`;
    const msg = `Press-window landing hold: ${r.reason}. ${tail} Urgent fix: add a "PRESS-WINDOW-BYPASS: <reason, 15+ chars>" line to a commit message.`;
    console.log(gh ? `::warning::${msg}` : msg);
  } else if (gh && r.urgent) console.log(`::notice::Press-window hold skipped: ${r.reason}`);
  if (gh && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `status=${r.status}\nhold=${r.hold ? 'true' : 'false'}\nuntil_ms=${r.untilMs || ''}\n`);
  return 0;
}

if (require.main === module) require('./lib/exit-flushed.js').exitFlushed(main());
module.exports = { main };
