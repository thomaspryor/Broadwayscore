#!/usr/bin/env node
/**
 * Snapshot Site Award Scores for all open shows.
 *
 * Writes data/award-score-history/YYYY-MM-DD.json so the newsletter generator
 * can diff week-over-week and surface the biggest "Award Score Movers".
 *
 * Pure-JS port of src/lib/awards-scoring.ts → computeSiteAwardScore().
 * MUST stay in sync with the TS source. If you change weights/buckets there,
 * change them here. (See `memory/feedback_dual_repo_data_files.md` style of
 * parity warning; same idea applied to TS ↔ JS.)
 *
 * Usage:
 *   node scripts/snapshot-award-scores.js                  # writes both markets today
 *   node scripts/snapshot-award-scores.js --date=2026-05-23
 *   node scripts/snapshot-award-scores.js --markets=broadway,west-end
 *   node scripts/snapshot-award-scores.js --stdout         # Broadway dry-run, no write
 */

const fs = require('fs');
const path = require('path');
const { snapshotFilename } = require('./lib/award-score-movers');

const ROOT = path.resolve(__dirname, '..');
const AWARDS_PATH = path.join(ROOT, 'data', 'awards.json');
const SHOWS_PATH = path.join(ROOT, 'data', 'shows.json');
// Override for tests: an isolated temp directory keeps fixture writes out of
// the real data/award-score-history/ (BRO-1226 ship-check finding — a fixed
// filename in the real dir risks colliding with a future real snapshot).
const OUT_DIR = process.env.AWARD_SCORE_HISTORY_DIR || path.join(ROOT, 'data', 'award-score-history');

const { computeSiteAwardScore } = require('./lib/award-score');

// ----- Main -----

function parseArgs(argv) {
  const args = { date: null, markets: null, stdout: false };
  for (const a of argv.slice(2)) {
    if (a.startsWith('--date=')) args.date = a.slice('--date='.length);
    else if (a.startsWith('--markets=')) args.markets = a.slice('--markets='.length).split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--stdout') args.stdout = true;
    else if (a === '--all-markets') args.markets = ['broadway', 'west-end'];
    else if (a === '-h' || a === '--help') {
      console.log('Usage: snapshot-award-scores.js [--date=YYYY-MM-DD] [--markets=broadway,west-end] [--stdout]');
      console.log('Default: write Broadway and West End. --stdout defaults to a single Broadway snapshot.');
      process.exit(0);
    }
  }
  // The scheduled workflow passes no market input. Snapshot both editions,
  // preserving the single-JSON Broadway contract of an unqualified --stdout.
  if (!args.markets) args.markets = args.stdout ? ['broadway'] : ['broadway', 'west-end'];
  if (!args.date) args.date = new Date().toISOString().slice(0, 10);
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  const awards = JSON.parse(fs.readFileSync(AWARDS_PATH, 'utf8'));
  const showsRaw = JSON.parse(fs.readFileSync(SHOWS_PATH, 'utf8'));
  const showsArr = Array.isArray(showsRaw) ? showsRaw : (showsRaw.shows || []);
  const showById = new Map();
  for (const s of showsArr) showById.set(s.id, s);

  const awardsShows = awards.shows || {};
  const today = new Date(args.date + 'T12:00:00Z');

  fs.mkdirSync(OUT_DIR, { recursive: true });

  const results = [];
  for (const market of args.markets) {
    const openShows = showsArr.filter((s) => s.status === 'open' && s.category === market);
    const shows = {};
    for (const s of openShows) {
      const result = computeSiteAwardScore(s.id, awardsShows, market, today);
      shows[s.id] = {
        title: s.title,
        displayScore: result.displayScore,
        rawPoints: Math.round(result.rawPoints * 100) / 100,
        badge: result.badge,
        inProgress: result.inProgress,
        tonyWins: result.tonyWins,
        tonyNoms: result.tonyNoms,
        tonySeason: result.tonySeason || null,
      };
    }
    const snapshot = {
      snapshotDate: args.date,
      market,
      generatedAt: new Date().toISOString(),
      showCount: Object.keys(shows).length,
      shows,
    };
    if (args.stdout) {
      console.log(JSON.stringify(snapshot, null, 2));
    } else {
      const fname = snapshotFilename(args.date, market);
      const outPath = path.join(OUT_DIR, fname);
      fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2) + '\n');
      results.push({ market, path: outPath, count: snapshot.showCount });
    }
  }

  if (!args.stdout) {
    for (const r of results) {
      console.log(`wrote ${r.count} ${r.market} shows → ${path.relative(ROOT, r.path)}`);
    }
  }
}

if (require.main === module) {
  main();
}

// Reusable export — generate-mobile-show-details.js consumes the same
// computation so the mobile Awards Scorecard matches the site (task: card parity).
module.exports = { computeSiteAwardScore };
