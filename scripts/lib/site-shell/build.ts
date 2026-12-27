/**
 * BRO-9809: writes data/site-shell-snapshot.json at prebuild (see snapshot.js).
 * Run through run-site-shell-snapshot.js, which removes the old snapshot first and never fails the build.
 */
import fs from 'fs';
import path from 'path';

/* eslint-disable @typescript-eslint/no-require-imports */
const { envNames, SNAPSHOT_FILE } = require('./snapshot');
const { writeSnapshot } = require('./write-snapshot');
const ROOT = path.resolve(__dirname, '..', '..', '..');

/** City-hub "playing now" counts depend on the date, so one set per day. A deploy is replaced within hours. */
const DAYS = 4;

const opened = new Set<string>();
function note(file: unknown, suffix = '') {
  if (typeof file !== 'string') return;
  const rel = path.relative(ROOT, path.resolve(file)).split(path.sep).join('/');
  if (rel.startsWith('..') || rel.startsWith('node_modules/') || rel.startsWith('.git/') || rel === SNAPSHOT_FILE) return;
  opened.add(rel + suffix);
}

/** Record every repo file opened (or looked for and not found) from here on. */
function recordReads() {
  for (const fn of ['readFileSync', 'existsSync', 'openSync'] as const) {
    const real = fs[fn] as (...a: unknown[]) => unknown;
    (fs as unknown as Record<string, unknown>)[fn] = function (this: unknown, ...args: unknown[]) {
      note(args[0]);
      return real.apply(this, args);
    };
  }
  const readdir = fs.readdirSync as (...a: unknown[]) => unknown;
  (fs as unknown as Record<string, unknown>).readdirSync = (...args: unknown[]) => { note(args[0], '/'); return readdir.apply(fs, args); };
}

function main() {
  // next.config.js rewrites this file at the start of the build; write it first so
  // the image map hashed here is the one the build sees.
  require('../site-image-versions').writeSiteImageVersions();
  recordReads();
  const core = require('../../../src/lib/data-core') as typeof import('../../../src/lib/data-core');
  const now = Date.now();
  const days = Array.from({ length: DAYS }, (_, i) => new Date(now + i * 86400000).toISOString().slice(0, 10));
  const values = {
    siteStats: core.getSiteStats(),
    navShowMarkets: core.getNavShowMarkets(),
    marketStatsByDay: Object.fromEntries(days.map(d => [d, core.getMarketStats(d)])),
  };
  for (const file of Object.keys(require.cache)) note(file);
  const isDir = (f: string) => { try { return fs.statSync(path.join(ROOT, f)).isDirectory(); } catch { return false; } };
  // A directory only checked for existence is not an input; one that was listed ends in '/'.
  const files = [...opened].filter(f => f && (f.endsWith('/') || !isDir(f))).sort();
  for (const must of ['data/reviews.json', 'data/shows.json', 'src/lib/data-core.ts']) {
    if (!files.includes(must)) throw new Error(`input recording is broken: ${must} was not seen`);
  }
  const env = [...new Set(files.filter(f => /\.[cm]?[jt]sx?$/.test(f) && fs.existsSync(path.join(ROOT, f)))
    .flatMap(f => envNames(fs.readFileSync(path.join(ROOT, f), 'utf8')) as string[]))].sort();
  writeSnapshot({ inputs: { files, env }, values });
  console.log(`[site-shell] ${values.siteStats.scoredShows} scored shows, ${values.siteStats.totalReviews} reviews; ${files.length} input files, ${env.length} env vars`);
}

main();
