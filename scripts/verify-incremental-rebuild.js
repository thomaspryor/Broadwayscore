#!/usr/bin/env node
'use strict';

/**
 * verify-incremental-rebuild.js — real-data proof for the per-show row cache (BRO-8503).
 *
 * Simulates press night on the real corpus and checks the cached rebuild against a
 * full one:
 *   1. hold out the newest review file of two shows (X, Y), then run a full rebuild
 *      that saves the row cache (REBUILD_ROW_CACHE=write);
 *   2. restore X's file, run cached (=on): X arrives like a press-night review;
 *   3. restore Y's file, run cached again;
 *   4. run a full rebuild with the cache off;
 *   5. run cached once more with nothing changed.
 * From step 2 on, shows.json also carries one extra show linked to nothing (a copy of
 * the last entry under a new id and title), the way CI adds shows between runs: the
 * cached runs must still replay most shows (BRO-8503: a whole-list key replayed 0).
 * Right after the seed the critic registry is rewritten the way audit-critic-outlets does
 * (new _meta.lastUpdated, one critic's count bumped): BRO-8543, the whole-file hash used to
 * discard the cache on every such rewrite, so step 2 must still replay most shows.
 * failed-fetches.json, nyt-critics-picks.json and the opening-night lease file are churned the same
 * way (BRO-7766: a new failure entry, a fresh _meta stamp, an expired lease row, as CI runs and the
 * lane leave them; their whole-file hashes discarded the cache on ~50 of 60 production rebuild-fast
 * runs on 2026-12-05/06). None of them changes an answer a show uses, so step 2 must still replay.
 * Steps 3 and 5 must give a reviews array byte-identical to step 4, and _meta equal
 * apart from timestamps. Prints each run's wall time and the rebuild's own timing lines.
 *
 * Usage (needs data/review-texts; in a cloud session run it in Actions):
 *   node scripts/cloud-run-script.js --review-texts --timeout=55 scripts/verify-incremental-rebuild.js
 *   node scripts/verify-incremental-rebuild.js [--shows=X,Y]
 *
 * Writes data/reviews.json and the rebuild's audit files like any rebuild, so run it
 * only where those writes are thrown away (the Actions run discards them) or on a
 * scratch copy. Exit 0 = identical, 1 = differs, 2 = could not run.
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const { toDateMs } = require('./lib/date-utils'); // BRO-8865: ordinal-safe publishDate parse
const os = require('os');
const path = require('path');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { exitFlushed } = require('./lib/exit-flushed.js');

const ROOT = path.join(__dirname, '..');
const REVIEWS = path.join(ROOT, 'data', 'reviews.json');
const SHOWS = path.join(ROOT, 'data', 'shows.json');
const REGISTRY = path.join(ROOT, 'data', 'critic-registry.json');
const TEXTS = process.env.REBUILD_REVIEW_TEXTS_DIR || path.join(ROOT, 'data', 'review-texts');
const FAILED_FETCHES = path.join(TEXTS, 'failed-fetches.json');
// Every rebuild here reads a scratch copy of failed-fetches.json (REBUILD_FAILED_FETCHES_PATH), so the churn
// below never writes into the private review-texts checkout. Same path for all runs: env values are in the cache key.
const extraEnv = {};
const NYT_PICKS = path.join(ROOT, 'data', 'nyt-critics-picks.json');
const LEASES = process.env.OPENING_NIGHT_LEASES_FILE || path.join(ROOT, 'data', 'opening-night', 'leases.json');
const META_TIME_KEYS = new Set(['lastUpdated', 'generatedAt', 'reviewTextsScannedAt', 'builtAt', 'rebuiltAt', 'timestamp']);

function usage() {
  console.log('Usage: node scripts/verify-incremental-rebuild.js [--shows=X,Y]\n'
    + 'Real-data proof that REBUILD_ROW_CACHE=on gives the same reviews.json as a full rebuild (BRO-8503).\n'
    + 'Writes data/reviews.json: run it in Actions via cloud-run-script.js --review-texts, or on a scratch copy.');
}

/** Newest review file of a show, by publishDate in the JSON (git checkouts give every file the same mtime). */
function newestFile(showId) {
  const dir = path.join(TEXTS, showId);
  let best = null;
  for (const f of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
    try {
      const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!d.fullText || d.fullText.length < 300 || d.wrongShow || d.wrongProduction) continue;
      const t = toDateMs(d.publishDate);
      if (Number.isFinite(t) && (!best || t > best.t)) best = { file: f, t };
    } catch { /* skip unreadable */ }
  }
  return best && best.file;
}

/** Two shows with the most recent shipped review, from the current reviews.json. */
function pickShows() {
  const rows = JSON.parse(fs.readFileSync(REVIEWS, 'utf8')).reviews || [];
  const latest = new Map();
  for (const r of rows) {
    const t = toDateMs(r.publishDate);
    if (!Number.isFinite(t) || !r.showId) continue;
    if (!latest.has(r.showId) || t > latest.get(r.showId)) latest.set(r.showId, t);
  }
  return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
    .filter(id => fs.existsSync(path.join(TEXTS, id))).slice(0, 2);
}

function rebuild(label, mode, cachePath) {
  const t0 = Date.now();
  let out;
  try {
    out = execFileSync('node', [path.join(ROOT, 'scripts', 'rebuild-all-reviews.js'), '--force-write'], {
      cwd: ROOT, encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...extraEnv, REBUILD_ROW_CACHE: mode, REBUILD_ROW_CACHE_PATH: cachePath },
    });
  } catch (e) {
    console.log(`${label}: rebuild failed (exit ${e.status})\n${String(e.stdout || '').split('\n').slice(-30).join('\n')}\n${String(e.stderr || '').slice(-3000)}`);
    // Throw, never process.exit: main's finally must put the held-out review files back.
    throw Object.assign(new Error(`${label}: rebuild failed`), { exitCode: 2 });
  }
  const secs = (Date.now() - t0) / 1000;
  const lines = out.split('\n').filter(l => /\[row-cache\]|\[timing\]/.test(l)).map(l => `    ${l.trim()}`);
  console.log(`${label} (REBUILD_ROW_CACHE=${mode}): ${secs.toFixed(1)}s wall\n${lines.join('\n')}`);
  const m = out.match(/\[row-cache\][^\n]*replayed (\d+), rebuilt (\d+)/);
  return { secs, data: fs.readFileSync(REVIEWS, 'utf8'), replayed: m ? Number(m[1]) : 0, rebuilt: m ? Number(m[2]) : 0 };
}

function compare(label, a, b) {
  const A = JSON.parse(a); const B = JSON.parse(b);
  const ra = JSON.stringify(A.reviews); const rb = JSON.stringify(B.reviews);
  const strip = (m) => Object.fromEntries(Object.entries(m || {}).filter(([k]) => !META_TIME_KEYS.has(k)));
  const ma = strip(A._meta); const mb = strip(B._meta);
  const metaDiff = [...new Set([...Object.keys(ma), ...Object.keys(mb)])].filter(k => JSON.stringify(ma[k]) !== JSON.stringify(mb[k]));
  const otherDiff = [...new Set([...Object.keys(A), ...Object.keys(B)])].filter(k => k !== 'reviews' && k !== '_meta' && JSON.stringify(A[k]) !== JSON.stringify(B[k]));
  const same = ra === rb && !metaDiff.length && !otherDiff.length;
  console.log(`${label}: ${A.reviews.length} vs ${B.reviews.length} rows; reviews array ${ra === rb ? 'byte-identical' : 'DIFFERS'}; _meta ${metaDiff.length ? `differs in ${metaDiff.join(', ')}` : 'equal (timestamps aside)'}${otherDiff.length ? `; other keys differ: ${otherDiff.join(', ')}` : ''}`);
  if (ra !== rb) {
    const key = r => `${r.showId}|${r.outletId}|${r.criticName}|${r.url}`;
    const ka = new Map(A.reviews.map(r => [key(r), JSON.stringify(r)]));
    const kb = new Map(B.reviews.map(r => [key(r), JSON.stringify(r)]));
    const diffs = [...new Set([...ka.keys(), ...kb.keys()])].filter(k => ka.get(k) !== kb.get(k)).slice(0, 10);
    for (const k of diffs) console.log(`    ${k}: ${ka.has(k) ? (kb.has(k) ? 'changed' : 'only in cached') : 'only in full'}`);
  }
  for (const k of metaDiff.slice(0, 5)) console.log(`    _meta.${k}: ${JSON.stringify(ma[k]).slice(0, 300)} vs ${JSON.stringify(mb[k]).slice(0, 300)}`);
  return same;
}

function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) { usage(); return 0; }
  if (!fs.existsSync(TEXTS) || !fs.existsSync(REVIEWS)) { console.log(`needs ${TEXTS} and ${REVIEWS}`); return 2; }
  const showsArg = argv.find(a => a.startsWith('--shows='));
  const shows = showsArg ? showsArg.slice(8).split(',') : pickShows();
  if (shows.length < 2) { console.log('could not pick two shows'); return 2; }
  const held = shows.map(id => ({ id, file: newestFile(id) }));
  if (held.some(h => !h.file)) { console.log(`no review file to hold out for ${held.filter(h => !h.file).map(h => h.id).join(', ')}`); return 2; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-incr-'));
  const cachePath = path.join(tmp, 'rebuild-row-cache.json');
  console.log(`Fresh-review shows: ${held.map(h => `${h.id} (${h.file})`).join(', ')}`);
  const src = h => path.join(TEXTS, h.id, h.file);
  const parked = h => path.join(tmp, `${h.id}--${h.file}`);
  const restore = h => { if (fs.existsSync(parked(h))) fs.renameSync(parked(h), src(h)); };
  const showsBytes = fs.readFileSync(SHOWS);
  const registryBytes = fs.existsSync(REGISTRY) ? fs.readFileSync(REGISTRY) : null;
  const failedBytes = fs.existsSync(FAILED_FETCHES) ? fs.readFileSync(FAILED_FETCHES) : null;
  const failedCopy = path.join(tmp, 'failed-fetches.json');
  if (failedBytes) { fs.writeFileSync(failedCopy, failedBytes); extraEnv.REBUILD_FAILED_FETCHES_PATH = failedCopy; }
  const picksBytes = fs.existsSync(NYT_PICKS) ? fs.readFileSync(NYT_PICKS) : null;
  const leasesBytes = fs.existsSync(LEASES) ? fs.readFileSync(LEASES) : null;
  try {
    for (const h of held) fs.renameSync(src(h), parked(h));
    const seed = rebuild('1. full, seeds the cache, both reviews held out', 'write', cachePath);
    const showsData = JSON.parse(showsBytes.toString('utf8'));
    const last = showsData.shows[showsData.shows.length - 1];
    showsData.shows.push({ ...last, id: 'zz-row-cache-probe-bro-8503', slug: 'zz-row-cache-probe-bro-8503', title: 'Row Cache Probe Bro 8503' });
    fs.writeFileSync(SHOWS, JSON.stringify(showsData, null, 2) + '\n');
    // Registry churn that changes no answer a show relies on (BRO-8543): bump _meta and the count of
    // the least-used critic. A rebuilt show or two is fine; a discarded cache is not (checked as ok3).
    if (registryBytes) {
      const reg = JSON.parse(registryBytes.toString('utf8'));
      reg._meta = { ...(reg._meta || {}), lastUpdated: new Date().toISOString() };
      const names = Object.keys(reg.critics || {}).sort((a, b) => (reg.critics[a].totalReviews || 0) - (reg.critics[b].totalReviews || 0));
      if (names.length) reg.critics[names[0]].totalReviews = (reg.critics[names[0]].totalReviews || 0) + 1;
      fs.writeFileSync(REGISTRY, JSON.stringify(reg, null, 2) + '\n');
      console.log(`registry rewritten after the seed (_meta.lastUpdated bumped, ${names[0]} count +1)`);
    }
    // BRO-7766: the churn most CI runs leave in these two files. A failure entry for a review id no show
    // has, and a fresh _meta stamp on the pick list (its URL list unchanged).
    if (failedBytes) {
      const ff = JSON.parse(failedBytes.toString('utf8'));
      ff.push({ reviewId: 'zz-row-cache-probe-bro-7766/none--probe.json', showId: 'zz-row-cache-probe-bro-7766', failureReason: 'garbage_content', failureCount: 1, lastFailedAt: new Date().toISOString() });
      fs.writeFileSync(failedCopy, JSON.stringify(ff, null, 2) + '\n');
      console.log('failed-fetches.json (scratch copy) rewritten after the seed (one unrelated failure appended)');
    }
    if (picksBytes) {
      const picks = JSON.parse(picksBytes.toString('utf8'));
      picks._meta = { ...(picks._meta || {}), lastUpdated: new Date().toISOString() };
      fs.writeFileSync(NYT_PICKS, JSON.stringify(picks, null, 2) + '\n');
      console.log('nyt-critics-picks.json rewritten after the seed (_meta.lastUpdated bumped)');
    }
    // A lease row that expired an hour ago (the lane's renew/sweep churn): no show's leased answer changes.
    {
      let state = { leases: {} };
      try { if (leasesBytes) state = JSON.parse(leasesBytes.toString('utf8')); } catch { /* unreadable: start empty */ }
      if (state && state.leases && typeof state.leases === 'object' && state.unknown !== true) {
        const past = new Date(Date.now() - 3600 * 1000).toISOString();
        state.leases['zz-row-cache-probe-bro-7766|2026-01-01'] = { holder: 'verify-incremental-rebuild', acquiredAt: past, expiresAt: past };
        fs.mkdirSync(path.dirname(LEASES), { recursive: true });
        fs.writeFileSync(LEASES, JSON.stringify(state, null, 2) + '\n');
        console.log('lease file rewritten after the seed (one expired lease row added)');
      }
    }
    restore(held[0]);
    const x = rebuild(`2. cached, ${held[0].id} review arrives`, 'on', cachePath);
    restore(held[1]);
    const y = rebuild(`3. cached, ${held[1].id} review arrives`, 'on', cachePath);
    const full = rebuild('4. full, cache off', 'off', cachePath);
    const again = rebuild('5. cached, nothing changed', 'on', cachePath);
    const ok1 = compare('cached after both arrivals (3) vs full (4)', y.data, full.data);
    const ok2 = compare('cached with no change (5) vs full (4)', again.data, full.data);
    // An unlinked show was added after the seed: the cache must survive it, or the speed-up never happens.
    const ok3 = x.replayed > x.rebuilt;
    console.log(`cached run after an unlinked show was added (2): replayed ${x.replayed}, rebuilt ${x.rebuilt}: ${ok3 ? 'kept' : 'DISCARDED'}`);
    console.log(`\nTimings: full ${seed.secs.toFixed(0)}s / ${full.secs.toFixed(0)}s; cached one-show ${x.secs.toFixed(0)}s / ${y.secs.toFixed(0)}s; cached no-change ${again.secs.toFixed(0)}s`);
    console.log(ok1 && ok2 && ok3 ? 'RESULT: identical' : (ok1 && ok2 ? 'RESULT: identical but the cache was discarded' : 'RESULT: DIFFERS'));
    return ok1 && ok2 && ok3 ? 0 : 1;
  } catch (e) {
    if (e && e.exitCode) return e.exitCode;
    throw e;
  } finally {
    for (const h of held) restore(h);
    fs.writeFileSync(SHOWS, showsBytes);
    if (registryBytes) fs.writeFileSync(REGISTRY, registryBytes);
    if (picksBytes) fs.writeFileSync(NYT_PICKS, picksBytes);
    if (leasesBytes) fs.writeFileSync(LEASES, leasesBytes); else fs.rmSync(LEASES, { force: true });
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

if (require.main === module) exitFlushed(main());
