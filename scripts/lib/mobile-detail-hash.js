'use strict';
/**
 * mobile-detail-hash.js — the per-show skip gate of
 * scripts/generate-mobile-show-details.js (see the HASH-GATE comment there).
 *
 * A show's file is skipped only when its per-show hash is unchanged, so every
 * input its bytes depend on must reach the hash: global files (here), the
 * show's own data slices, and, for sections computed from cross-show data or
 * today's date, the derived section output itself (ctx.*For callbacks).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Files that affect ALL shows (folded into globalHash, not per-show)
const GLOBAL_INPUT_FILES = [
  'data/outlet-registry.json',          // outlet display names + tier overrides → every review entry
  'data/blog-reviews-for-scoring.json', // unioned with reviews.json via loadReviewsWithBlog
  'data/curated-historical-shows.json', // affects shouldHideReviews for every show
  'data/score-gate-overrides.json', // per-show minReviews overrides change cs for that show (BRO-7750)
  'src/config/outlet-tiers.json',       // authoritative tier resolution for every outlet
  'data/image-sources.json',            // recorded hero source, checked against rejectedImageUrls
  // fq/cu logic (BRO-9111): the TS modules mobile-show-extras.ts runs.
  'src/lib/mobile-show-extras.ts',
  'src/lib/seo.ts',
  'src/lib/cast-updates-display.ts',
  'src/lib/data-cast.ts',
  'src/lib/cast-changes-filters.ts',
  'data/tour-schedules.json',           // tour FAQ "where is it playing now"
  // v6 cast/person extras (BRO-9111): mobile-show-people.ts and what it reads.
  'src/lib/mobile-show-people.ts',
  'src/lib/data-actors.ts',
  'src/lib/data-creative.ts',
  'src/lib/data-cast-obc.ts',
  'src/lib/data-tony-noms.ts',
  'src/lib/cast-order.ts',
  'src/lib/cast-tony-label.ts',
  'src/lib/show-credits.ts',
  'src/config/comparisons.ts',
  'data/cast-manifest.json',
  'data/tony-nominations.json',
  // Retired-name map: data-actors/data-creative resolve person slugs through it.
  'data/slug-redirects-compact.json',
];

function hashFileIfExists(hash, root, relPath) {
  const full = path.join(root, relPath);
  if (fs.existsSync(full)) {
    hash.update(relPath);
    hash.update(fs.readFileSync(full));
  }
}

/**
 * @param {{ root: string, schemaVersion: number, scriptFile: string, libDir: string, inputFiles?: string[] }} o
 */
function computeGlobalHash({ root, schemaVersion, scriptFile, libDir, inputFiles = GLOBAL_INPUT_FILES }) {
  const hash = crypto.createHash('sha256');
  // Schema version + script source: editing the script or bumping the schema
  // version invalidates every show (correct — output format / logic changed).
  hash.update(`schema=${schemaVersion}`);
  hash.update(fs.readFileSync(scriptFile));
  // Global data files
  for (const rel of inputFiles) hashFileIfExists(hash, root, rel);
  // ALL scripts/lib/*.js and *.ts — catches transitive logic changes
  // (compute-critic-score.js, mobile-show-commercial.ts, etc.). Coarse but
  // correct: any lib edit could affect any show's output.
  if (fs.existsSync(libDir)) {
    const libFiles = fs.readdirSync(libDir).filter(f => /\.(js|ts)$/.test(f) && !f.endsWith('.d.ts')).sort();
    for (const f of libFiles) {
      hash.update(`lib/${f}`);
      hash.update(fs.readFileSync(path.join(libDir, f)));
    }
  }
  return hash.digest('hex');
}

// Per-show inputs: stable across runs because all sources come from
// JSON.parse of files (V8 preserves insertion order). Coerce undefined → null
// before stringify — `JSON.stringify(undefined)` returns the literal undefined,
// not a string, which would corrupt the hash chain on shows missing a slice.
function computePerShowHash(show, globalHash, ctx, { root }) {
  const hash = crypto.createHash('sha256');
  hash.update(globalHash);
  hash.update(JSON.stringify(show ?? null));
  hash.update(JSON.stringify(ctx.reviewsByShow[show.id] ?? null));
  hash.update(JSON.stringify(ctx.audienceBuzz[show.id] ?? null));
  hash.update(JSON.stringify(ctx.showScoreUrls[show.id] ?? null));
  hash.update(JSON.stringify(ctx.tonyByShow[show.id] ?? null));
  hash.update(JSON.stringify(ctx.awardsShows[show.id] ?? null));
  hash.update(JSON.stringify(ctx.criticConsensus[show.id] ?? null));
  hash.update(JSON.stringify(ctx.showtimesFor ? ctx.showtimesFor(show) : (ctx.showSchedules[show.id] ?? null)));
  hash.update(JSON.stringify(ctx.grossesData[show.slug] ?? null));
  hash.update(JSON.stringify(ctx.lotteryRush[show.id] ?? null));
  hash.update(JSON.stringify(ctx.theaterMeta[show.venue] ?? null));
  hash.update(JSON.stringify(ctx.videoReviewsByShow[show.id] ?? null));
  hash.update(JSON.stringify(ctx.coverageVerdictByShow[show.id] ?? null));
  // Cast Updates (BRO-9111): the public filter drops past events by date, so a
  // show with cast changes also re-generates once a day.
  const castChanges = ctx.castChangesByShow[show.id];
  hash.update(JSON.stringify(castChanges ?? null));
  if (castChanges) hash.update(`today=${new Date().toISOString().slice(0, 10)}`);
  // Derived cards (BRO-9111): rank/market share/sparkline depend on every
  // show's week and the profitability labels on commercial.json + today's
  // date, so the derived output itself is the hash input.
  hash.update(JSON.stringify(ctx.commercialExtrasFor ? ctx.commercialExtrasFor(show) : null));
  // Timeline rows read awards, grosses and the earlier run's own record (BRO-10430).
  hash.update(JSON.stringify(ctx.timelineFor ? ctx.timelineFor(show) : null));
  hash.update(JSON.stringify(ctx.siblingProductions ? ctx.siblingProductions(show) : null));
  // Cast/creative sections (v6): person slugs come from every show's creative
  // team (assignUniqueSlugs) and the About credits from today's date (opening
  // cast counts as current for 365 days), so the derived output is hashed too.
  hash.update(JSON.stringify(ctx.peopleExtrasFor ? ctx.peopleExtrasFor(show) : null));
  // Critic/outlet page links on review rows (v7, BRO-9116): critic slugs come
  // from every show's bylines, so the derived links are hashed.
  hash.update(JSON.stringify(ctx.criticLinksFor ? ctx.criticLinksFor(show) : null));
  // Cast file: hash content if present, label if absent — keeps "no cast"
  // distinguishable from "empty cast file."
  const castFile = path.join(root, 'data', 'cast', `${show.id}.json`);
  if (fs.existsSync(castFile)) {
    hash.update('cast=present');
    hash.update(fs.readFileSync(castFile));
  } else {
    hash.update('cast=absent');
  }
  // Hero bytes (BRO-5736): detail.hi carries ?v=<md5 of the file>, so replaced
  // art must change this show's hash or the skip gate keeps the stale suffix.
  // Hash every candidate file: the recorded path and the on-disk fallbacks.
  const heroDir = path.join(root, 'public', 'images', 'shows', String(show.id));
  const heroFiles = new Set(['webp', 'jpg', 'png'].map(ext => path.join(heroDir, `hero.${ext}`)));
  if (typeof show.images?.hero === 'string' && show.images.hero.startsWith('/images/') && !show.images.hero.includes('..')) {
    heroFiles.add(path.join(root, 'public', show.images.hero));
  }
  for (const hf of [...heroFiles].sort()) {
    if (fs.existsSync(hf)) {
      hash.update(`hero=${path.basename(hf)}`);
      hash.update(fs.readFileSync(hf));
    }
  }
  return hash.digest('hex');
}

module.exports = { GLOBAL_INPUT_FILES, computeGlobalHash, computePerShowHash };
