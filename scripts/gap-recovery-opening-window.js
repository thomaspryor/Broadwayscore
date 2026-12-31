#!/usr/bin/env node
/**
 * gap-recovery-opening-window.js (BRO-7389, BRO-8731): subscriber text recovery (every unattended
 * browser-adapter outlet of the show's market: NYT for New York; The Stage, Times, Sunday Times,
 * Telegraph and FT for London) for shows in their opening window, and for shows with such a review
 * found in the last few days and still without its text (BRO-8491), run every 20 min by launchd
 * (scripts/launchd/com.broadwayscore.gap-recovery-opening-window.plist).
 * Same driver, kill switch, run lock and ceilings as the nightly; it only
 * narrows to the market's subscriber outlet + shows opened in the last few days. Cheap when there is
 * nothing to do (no window shows, or no open subscriber gap: the driver exits fast).
 *
 * Usage: node scripts/gap-recovery-opening-window.js [--dry-run] [--list]
 */
'use strict';

require('./lib/cli-help').exitOnHelp(module);

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { selectOpeningWindowShows, selectTickShows, readOpenGaps, driverArgsFor, windowDriverEnv, inNightlyWindow, runWouldReachNightly } = require('./lib/gap-recovery-opening-window');

const ROOT = path.join(__dirname, '..');
const log = (m) => console.log(`[gap-opening ${new Date().toISOString()}] ${m}`);

function main() {
  const dry = process.argv.includes('--dry-run');
  if (inNightlyWindow() && !process.argv.includes('--list')) { log('nightly window (01:20-03:10): skipping so the nightly never finds the lock held'); return 0; }
  const raw = JSON.parse(fs.readFileSync(path.join(ROOT, 'data/shows.json'), 'utf8'));
  const all = Array.isArray(raw) ? raw : raw.shows;
  const inWindow = selectOpeningWindowShows(all);
  let gaps = [];
  // Unreadable review texts must not stop the opening-window shows.
  try { gaps = readOpenGaps({ dir: process.env.REVIEW_TEXTS_DIR || require('./lib/review-texts-dir').resolveReviewTextsDir(), shows: all }); } catch (e) { log(`recent-gap scan failed, opening-window shows only: ${e.message}`); }
  const ids = selectTickShows(all, gaps);
  const catOf = new Map(all.filter(Boolean).map((s) => [s.id, s.category]));
  log(`${inWindow.length} show(s) in opening window${inWindow.length ? ': ' + inWindow.join(', ') : ''}`);
  const late = ids.slice(inWindow.length);
  if (late.length) log(`${late.length} more with a subscriber review found in the last days and no text yet: ${late.join(', ')}`);
  if (process.argv.includes('--list')) return 0;
  let worst = 0;
  for (const id of ids) {
    if (!dry && runWouldReachNightly(new Date(), Number(process.env.TIME_BUDGET_MIN || 15))) { log('a run started now could still hold the lock at 01:20: stopping so the nightly never finds it held'); break; }
    let driverArgs;
    // One show's bad outlet list (a registry gap) must not stop the other shows' recovery (BRO-8731 review).
    try { driverArgs = driverArgsFor(id, catOf.get(id)); } catch (e) { log(`${id}: no driver run: ${e.message}`); worst = Math.max(worst, 1); continue; }
    const args = [path.join(__dirname, 'gap-recovery-driver.js'), ...driverArgs, ...(dry ? ['--dry-run'] : [])];
    const r = spawnSync(process.execPath, args, {
      // GAP_RECOVERY_DISABLE_PAID: no paid fetch from this 20-min lane (BRO-8731; paid cannot read subscriber pages).
      cwd: ROOT, env: windowDriverEnv(process.env), // per-run ceiling, not the shared daily one (BRO-8491)
      stdio: 'inherit', timeout: 20 * 60000, killSignal: 'SIGTERM',
    });
    if (r.error) log(`${id}: driver error: ${r.error.message}`);
    const code = r.status === null ? 1 : r.status;
    log(`${id}: driver exit ${code}`);
    if (code === 3) return worst; // another recovery run holds the lock: next tick retries; keep earlier failures
    worst = Math.max(worst, code); // 2 = shows.json unreadable (a real fault); no-GUI is exit 0 + browser_unavailable rows
  }
  return worst;
}

require('./lib/exit-flushed').exitFlushed(main());
