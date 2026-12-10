#!/usr/bin/env node
// shared-art-guard-ok: writes JSON only (BRO-7390 coverage test)
/**
 * Generate per-show detail JSON files for the mobile app.
 *
 * Each file contains the full review list, score breakdown,
 * audience detail, and metadata that the mobile app loads
 * on-demand when a user taps into a show detail page.
 *
 * Generates: public/data/shows/{show-id}.json
 * Run: node scripts/generate-mobile-show-details.js
 *
 * Pairs with generate-mobile-data.js which produces the
 * browse-level mobile-shows.json. This script adds the
 * detail-level data that's too large for the browse file.
 */

const { isPreFirstPerformance, todayISO } = require('./lib/pre-first-performance');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { loadReviewsWithBlog } = require('./lib/load-reviews-with-blog');
const { formatOriginalRating } = require('./lib/format-original-rating');
const { getTier: getAuthoritativeTier } = require('./lib/outlet-tiers');
const { computeSlimCriticScore } = require('./lib/slim-critic-score');
const { consensusDisplayCount } = require('./lib/consensus-display-count');
const { publicCoverageVerdict } = require('./lib/public-coverage-verdict');
const { countReviewVerdicts } = require('./lib/review-breakdown');
const { isHiddenFromAppFeed } = require('./lib/markets');
const { mayServeDiskImage } = require('./lib/image-source-match');
const { versionedImagePath } = require('./lib/versioned-image-path');
const { computeSiteAwardScore } = require('./snapshot-award-scores');
const { categoryToAwardsMarket } = require('./lib/olivier-award-market');
const { hasHelpFlag } = require('./lib/cli-help.js');
const { sanitizeShowScoreUrl } = require('./lib/show-score-link');
const { mobileSeatNotes } = require('./lib/seat-notes-publish');
const { scoredShowIds, isDetailVisible } = require('./lib/mobile-detail-visibility');

const dataDir = path.join(__dirname, '../data');
const outputDir = path.join(__dirname, '../public/data/shows');

// Schema version — bump when per-show detail format changes
// v2 (task #906): added `cov` (Coverage Verdict public summary)
// v3 (card parity): added `aw` (award score/tier/Pulitzer/other ceremonies),
//   `vs.sum`, `acc`, `tlk`; vr thumbnails absolutized + numeric scores
//   v4 (BRO-8075): added `sn` (publishable seat notes, compact Where to Sit card)
//   v5 (BRO-9111): added `fq` (show-page FAQ), `cu` (Cast Updates card),
//   `lr.sl` (special lottery). fq/cu come from src/lib/mobile-show-extras.ts.
//   Also `pf` (Profitability Scorecard) and `bo.h` (Box Office history extras:
//   week, rank, market share, weeks played, sparkline) + `bo.tw` YoY/attendance.
//   v6 (BRO-9111 cast/person parity): cast rows gain `p` (person page slug),
//   `f` (flags), `tc`/`tw` (Tony chip); new `cc` (current cast; a number is
//   an index into `ca`), `ccu`, `rp` (first 4 notable replacements) + `rpn`
//   (their total), `ctp` (Creative Team principals, `p` = creative
//   slug), `abc` (About credit lines), `op` (Other Productions rows, tours
//   included), `cmp` (Compare links), `im` (intermissions). People data comes
//   from src/lib/mobile-show-people.ts. Cast/creative `p` is written only
//   when the app's personSlugGuess(name) is wrong (0 = no page). `fq` dropped
//   (the app no longer shows the FAQ). People data comes from there; without data/cast-manifest.json it
//   falls back to the v5 plain `ca` rows. Also `sh.ws` (current week + up to
//   3 ahead; `sh.wk` is now the current week, not the last stored one),
//   `ty` on lottery/rush options, and OBA / Critics Circle / Evening Standard /
//   WhatsOnStage in `aw.oth` (scripts/lib/mobile-feed-fields.js).
const DETAIL_SCHEMA_VERSION = 6;

// FAQ + Cast Updates are computed by the website's own TypeScript (the show
// page's getShowFAQs / CastUpdatesCard rules), loaded through tsx on first use
// so a fully cached run never pays the ~3s data-core load.
let mobileExtras = null;
function getMobileExtras() {
  if (!mobileExtras) mobileExtras = require('tsx/cjs/api').require('../src/lib/mobile-show-extras.ts', __filename);
  return mobileExtras;
}

// Cast/creative sections need data/cast-manifest.json, rebuilt here on every
// run (about 0.2s) from data/cast/: an existing manifest can be older than the
// cast files (a backfill since the last prebuild), and a stale one would put
// last week's cast in `ca`. If loading still fails the plain v5 cast list is
// written, so the rest still generates. Runs before the global hash reads it.
function ensureCastManifest() {
  try {
    require('child_process').execFileSync(process.execPath, [path.join(__dirname, 'build-cast-manifest.js')], { stdio: 'inherit' });
  } catch (e) {
    console.warn(`[mobile-show-details] cast manifest build failed: ${e.message}`);
  }
}

// Optional sections whose builder failed this run (module load or a throw).
// Their files are written without those sections, so the hash cache is not
// saved: the next run sees the changed bytes and regenerates them instead of
// skipping the degraded files for as long as the inputs stay the same.
const degradedSections = new Set();

let mobilePeople;
function getMobilePeople() {
  if (mobilePeople !== undefined) return mobilePeople;
  mobilePeople = null;
  try {
    mobilePeople = require('tsx/cjs/api').require('../src/lib/mobile-show-people.ts', __filename);
  } catch (e) {
    degradedSections.add('people');
    console.warn(`[mobile-show-details] cast/person extras skipped: ${e.message}`);
  }
  return mobilePeople;
}

// ===========================================
// HASH-GATE (two-layer, per-show)
// ===========================================
// Global Tier-2 hash-gate (one big hash, skip-everything-or-regen-everything)
// shipped 2026-05-23 (commit 521b63c567) but didn't deliver in practice: CI
// workflows commit data files between every deploy, so the global hash always
// mismatched and we always regenerated all 1,345 files.
//
// This per-show variant: every show gets its own fingerprint covering the
// specific slices of data that contribute to ITS output. CI commits that touch
// 1-50 shows of 1,345 invalidate just those — most files skip the regen path.
//
// Two-layer structure:
//   - globalHash: schema version, script source, scripts/lib/*.js, and global
//     data inputs that affect EVERY show (outlet-registry, outlet-tiers,
//     blog-reviews-for-scoring, curated-historical-shows). If globalHash
//     changes, every per-show hash is forced to mismatch (no stale entries
//     can survive).
//   - perShowHash: globalHash + that show's specific slices (its row in
//     shows.json, its reviews subset, its audience-buzz entry, etc.) +
//     its cast/<id>.json file.
//
// Cache file format:
//   { globalHash, schemaVersion, shows: { <show-id>: <hash>, ... },
//     fileCount, timestamp }
// Lives at data/cache/mobile-show-details/last-hash.json (gitignored;
// persisted across CI runs via the .github/workflows/vercel-deploy.yml
// "Cache Next.js build" step which includes data/cache/).
const { loadPriorIndexIds, planPrune, loadLedger, saveLedger } = require('./lib/mobile-detail-prune');
const PRUNE_LEDGER = path.join(__dirname, '../data/audit/mobile-detail-prune-candidates.json');
const HASH_CACHE_DIR = path.join(__dirname, '../data/cache/mobile-show-details');
const HASH_CACHE_FILE = path.join(HASH_CACHE_DIR, 'last-hash.json');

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
];

function hashFileIfExists(hash, relPath) {
  const full = path.join(__dirname, '..', relPath);
  if (fs.existsSync(full)) {
    hash.update(relPath);
    hash.update(fs.readFileSync(full));
  }
}

function computeGlobalHash() {
  const hash = crypto.createHash('sha256');
  // Schema version + script source: editing the script or bumping the schema
  // version invalidates every show (correct — output format / logic changed).
  hash.update(`schema=${DETAIL_SCHEMA_VERSION}`);
  hash.update(fs.readFileSync(__filename));
  // Global data files
  for (const rel of GLOBAL_INPUT_FILES) hashFileIfExists(hash, rel);
  // ALL scripts/lib/*.js — catches transitive logic changes
  // (compute-critic-score.js, outlet-tiers.js, etc.). Coarse but correct:
  // any lib edit could affect any show's output.
  const libDir = path.join(__dirname, 'lib');
  if (fs.existsSync(libDir)) {
    const libFiles = fs.readdirSync(libDir).filter(f => f.endsWith('.js')).sort();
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
function computePerShowHash(show, globalHash, ctx) {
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
  hash.update(JSON.stringify(ctx.siblingProductions ? ctx.siblingProductions(show) : null));
  // Cast file: hash content if present, label if absent — keeps "no cast"
  // distinguishable from "empty cast file."
  const castFile = path.join(dataDir, 'cast', `${show.id}.json`);
  if (fs.existsSync(castFile)) {
    hash.update('cast=present');
    hash.update(fs.readFileSync(castFile));
  } else {
    hash.update('cast=absent');
  }
  // Hero bytes (BRO-5736): detail.hi carries ?v=<md5 of the file>, so replaced
  // art must change this show's hash or the skip gate keeps the stale suffix.
  // Hash every candidate file: the recorded path and the on-disk fallbacks.
  const heroDir = path.join(__dirname, '..', 'public', 'images', 'shows', String(show.id));
  const heroFiles = new Set(['webp', 'jpg', 'png'].map(ext => path.join(heroDir, `hero.${ext}`)));
  if (typeof show.images?.hero === 'string' && show.images.hero.startsWith('/images/') && !show.images.hero.includes('..')) {
    heroFiles.add(path.join(__dirname, '..', 'public', show.images.hero));
  }
  for (const hf of [...heroFiles].sort()) {
    if (fs.existsSync(hf)) {
      hash.update(`hero=${path.basename(hf)}`);
      hash.update(fs.readFileSync(hf));
    }
  }
  return hash.digest('hex');
}

// sha256 of the exact bytes written to a show's output file. Stored
// alongside the input hash so the skip gate can detect cache/git desync:
// a CI run can compute+cache a hash and write the file locally, then have
// its git push fail (e.g. rebase/push-contention) so that write never lands
// on main — while the hash cache itself is a GH Actions cache, persisted
// independent of git history. The next run's checkout has the OLD file back,
// but the cached input-hash still matches (inputs haven't changed since), so
// the old skip gate treated it as "already correct" forever. Comparing the
// live on-disk bytes against the hash recorded at write time closes that gap
// — see task #1839 (carrie-1988 rv field / 92-show wrongProduction leak).
function hashContent(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function readCachedHash() {
  try { return JSON.parse(fs.readFileSync(HASH_CACHE_FILE, 'utf-8')); }
  catch { return null; }
}

function writeCachedHash(globalHash, showHashes, fileCount, pruneCandidates) {
  fs.mkdirSync(HASH_CACHE_DIR, { recursive: true });
  fs.writeFileSync(HASH_CACHE_FILE, JSON.stringify({
    globalHash,
    schemaVersion: DETAIL_SCHEMA_VERSION,
    shows: showHashes,
    fileCount,
    pruneCandidates: pruneCandidates || {},
    timestamp: new Date().toISOString(),
  }, null, 2));
}

const FORCE_REGEN = process.argv.includes('--force') || process.env.FORCE_REGENERATE === '1' || process.env.FORCE_REGENERATE === 'true';
// --show=<id>: regenerate just one show (debugging / verifying a single fix,
// e.g. Coverage Verdict task #906). Scoped runs never touch the shared
// per-show hash cache — writing a 1-entry cache would look like every other
// show's hash vanished and force a full-corpus regen on the next real run.
const SHOW_ARG = (process.argv.find((a) => a.startsWith('--show=')) || '').slice('--show='.length) || null;

if (hasHelpFlag(process.argv.slice(2))) {
  console.log(`Usage: node scripts/generate-mobile-show-details.js [--force] [--show=<id>]

Regenerates public/data/shows/{id}.json (mobile app detail files) from
reviews.json + shows.json + other core data. Also prunes {id}.json files for
shows no longer valid/visible (skipped on --show=<id> scoped runs).

  --force        Bypass the per-show hash cache — regenerate every show.
  --show=<id>    Regenerate only this show; leaves the hash cache untouched.
`);
  process.exit(0);
}

// ===========================================
// LOAD DATA
// ===========================================
if (!fs.existsSync(outputDir)) {
  fs.mkdirSync(outputDir, { recursive: true });
}

let shows = [];
let reviews = [];
let outletRegistry = {};
let audienceBuzz = {};
let showScoreUrls = {};
let imageSources = {};

try {
  imageSources = JSON.parse(fs.readFileSync(path.join(dataDir, 'image-sources.json'), 'utf-8'));
} catch { /* no recorded sources: disk heroes are served as before */ }

try {
  shows = require('./lib/show-row-guard').partitionShowRows(JSON.parse(fs.readFileSync(path.join(dataDir, 'shows.json'), 'utf-8')).shows || []).valid;
} catch (err) {
  console.warn('⚠ shows.json not found');
  process.exit(1);
}

// Uses shared loader so mobile/public show JSON scores exactly match the
// Next.js show page (src/lib/data-core.ts). See scripts/lib/load-reviews-with-blog.js.
reviews = loadReviewsWithBlog();
if (reviews.length === 0) {
  // Hard-exit like the shows.json guard above. This repo always has ~19-20k
  // reviews — an empty result means the load silently failed (loadReviewsWithBlog
  // swallows its own parse errors), not a real empty corpus. Left as a warning,
  // this emptied showsWithScores → visibleShows dropped EVERY closed show →
  // the orphan-prune pass below would have deleted their detail files in one
  // run on pure checkout/parse flakiness (task #1839 adversarial review).
  console.error('✗ reviews.json not found or empty (loadReviewsWithBlog failed) — aborting rather than risk mass-pruning visible shows');
  process.exit(1);
}

try {
  outletRegistry = JSON.parse(fs.readFileSync(path.join(dataDir, 'outlet-registry.json'), 'utf-8')).outlets || {};
} catch (err) {
  console.warn('⚠ outlet-registry.json not found');
}

try {
  audienceBuzz = JSON.parse(fs.readFileSync(path.join(dataDir, 'audience-buzz.json'), 'utf-8')).shows || {};
} catch (err) {
  console.warn('⚠ audience-buzz.json not found');
}

// Show Score page URLs, shipped as au.sources.ss.u so the app links the real
// page instead of guessing one (BRO-4821).
try {
  showScoreUrls = JSON.parse(fs.readFileSync(path.join(dataDir, 'show-score-urls.json'), 'utf-8')).shows || {};
} catch (err) {
  console.warn('⚠ show-score-urls.json not found');
}

// Tony Award nominations — keyed by showId
let tonyByShow = {};
try {
  const tonyData = JSON.parse(fs.readFileSync(path.join(dataDir, 'tony-nominations.json'), 'utf-8'));
  for (const nom of (tonyData.nominations || [])) {
    if (!nom.showId) continue;
    if (!tonyByShow[nom.showId]) tonyByShow[nom.showId] = [];
    tonyByShow[nom.showId].push({
      yr: nom.ceremony,
      cat: nom.category,
      n: nom.name === '(show-level)' ? null : nom.name,
      w: nom.won ? true : undefined,  // omit false to save bytes
    });
  }
  const tonyShows = Object.keys(tonyByShow).length;
  console.log(`✓ Tony nominations: ${tonyShows} shows`);
} catch (err) {
  console.warn('⚠ tony-nominations.json not found — Tony data will be skipped');
}

// Full awards data (all ceremonies) — feeds the mobile Awards Scorecard
// so it can match the site: award score, tier, Pulitzer, other ceremonies.
let awardsShows = {};
try {
  awardsShows = JSON.parse(fs.readFileSync(path.join(dataDir, 'awards.json'), 'utf-8')).shows || {};
  console.log(`✓ Awards data: ${Object.keys(awardsShows).length} shows`);
} catch (err) {
  console.warn('⚠ awards.json not found — award score will be skipped');
}

// Non-Tony ceremonies, the lottery/rush entry and the showtimes weeks are
// built by scripts/lib/mobile-feed-fields.js (unit-tested there).
const { mobileShowtimes, mobileLotteryRush, mobileOtherAwards } = require('./lib/mobile-feed-fields');

// Marquee-first sublabel, e.g. "Won Best Musical + 10 more".
function awardSublabel(entry) {
  const wins = entry?.tony?.wins ?? [];
  const noms = entry?.tony?.nominatedFor ?? [];
  if (wins.length > 0) {
    const marquee = wins.find(w => /best (musical|play|revival)/i.test(w)) || wins[0];
    const others = wins.length - 1;
    return `Won ${marquee}${others > 0 ? ` + ${others} more` : ''}`;
  }
  if (noms.length > 0) {
    return `${noms.length} Tony nomination${noms.length === 1 ? '' : 's'}`;
  }
  return null;
}

// Critic consensus — keyed by showId
let criticConsensus = {};
try {
  criticConsensus = JSON.parse(fs.readFileSync(path.join(dataDir, 'critic-consensus.json'), 'utf-8')).shows || {};
  console.log(`✓ Critic consensus: ${Object.keys(criticConsensus).length} shows`);
} catch (err) {
  console.warn('⚠ critic-consensus.json not found — Critics Take will be skipped');
}

// Show schedules — keyed by showId
let showSchedules = {};
let schedulesCurrentMonday = null;
try {
  const schedulesFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'show-schedules.json'), 'utf-8'));
  showSchedules = schedulesFile.shows || {};
  schedulesCurrentMonday = schedulesFile.currentMonday || null;
  console.log(`✓ Show schedules: ${Object.keys(showSchedules).length} shows`);
} catch (err) {
  console.warn('⚠ show-schedules.json not found — Showtimes will be skipped');
}

// Showtimes weeks sent for a show; also the per-show hash input, since the
// file's currentMonday moves the window without the show's row changing.
function showtimesFor(show) {
  return mobileShowtimes(showSchedules[show.id], schedulesCurrentMonday);
}

// Box office grosses — keyed by show slug
let grossesData = {};
let grossesWeekEnding = null;
try {
  const grossesFile = JSON.parse(fs.readFileSync(path.join(dataDir, 'grosses.json'), 'utf-8'));
  grossesData = grossesFile.shows || {};
  grossesWeekEnding = grossesFile.weekEnding || null;
  console.log(`✓ Grosses: ${Object.keys(grossesData).length} shows`);
} catch (err) {
  console.warn('⚠ grosses.json not found — Box Office will be skipped');
}

// Profitability Scorecard + Box Office history extras (BRO-9111), built by the
// website's own TypeScript helpers (scripts/lib/mobile-show-commercial.ts) so
// the app prints the same labels, hedges and confidence grades as the site.
let mobileCommercial = null;
try {
  mobileCommercial = require('tsx/cjs/api').require('./lib/mobile-show-commercial.ts', __filename);
  console.log('✓ Profitability + box office history helpers loaded');
} catch (err) {
  degradedSections.add('commercial');
  console.warn(`⚠ mobile-show-commercial.ts failed to load (${err.message.split('\n')[0]}) — pf / bo.h will be skipped`);
}
const commercialExtrasCache = new Map();
function commercialExtrasFor(show) {
  if (!mobileCommercial) return null;
  if (commercialExtrasCache.has(show.id)) return commercialExtrasCache.get(show.id);
  // Separate guards: a box office history failure must not drop the
  // Profitability card too (and the reverse).
  const extras = { pf: null, bh: null };
  try {
    extras.pf = mobileCommercial.buildMobileProfitability(show);
  } catch (err) {
    degradedSections.add('pf');
    console.warn(`⚠ ${show.id}: profitability extras failed (${err.message}) — skipped`);
  }
  try {
    extras.bh = grossesData[show.slug] ? mobileCommercial.buildMobileBoxOfficeHistory(show.slug, grossesWeekEnding) : null;
  } catch (err) {
    degradedSections.add('bo.h');
    console.warn(`⚠ ${show.id}: box office history extras failed (${err.message}) — skipped`);
  }
  commercialExtrasCache.set(show.id, extras);
  return extras;
}

// Lottery / Rush — keyed by showId
let lotteryRush = {};
try {
  lotteryRush = JSON.parse(fs.readFileSync(path.join(dataDir, 'lottery-rush.json'), 'utf-8')).shows || {};
  console.log(`✓ Lottery/Rush: ${Object.keys(lotteryRush).length} shows`);
} catch (err) {
  console.warn('⚠ lottery-rush.json not found — Lottery/Rush will be skipped');
}

// Theater metadata: venue name → { seatingSections, venueScores }
let theaterMeta = {};
try {
  const rawMeta = JSON.parse(fs.readFileSync(path.join(dataDir, 'theater-metadata.json'), 'utf-8'));
  for (const [name, data] of Object.entries(rawMeta)) {
    theaterMeta[name] = data;
  }
  const withSeating = Object.values(theaterMeta).filter(t => t.structuredTips?.seating?.sections?.length > 0).length;
  const withScores = Object.values(theaterMeta).filter(t => t.venueScores).length;
  console.log(`✓ Theater metadata: ${Object.keys(theaterMeta).length} theaters (${withSeating} seating, ${withScores} scores)`);
} catch (err) {
  console.warn('⚠ theater-metadata.json not found — seating/venue data will be skipped');
}

// Video reviews: keyed by show ID → array (indexed 0,1,2...) of review objects
let videoReviewsByShow = {};
try {
  const vr = JSON.parse(fs.readFileSync(path.join(dataDir, 'video-reviews.json'), 'utf-8'));
  for (const [key, val] of Object.entries(vr)) {
    if (key === '_meta' || !Array.isArray(val) && typeof val !== 'object') continue;
    // Each show entry is an object with numeric keys (0,1,2...) acting as array
    const reviews = Object.values(val).filter(r => r && r.videoUrl);
    if (reviews.length > 0) videoReviewsByShow[key] = reviews;
  }
  console.log(`✓ Video reviews: ${Object.keys(videoReviewsByShow).length} shows`);
} catch (err) {
  console.warn('⚠ video-reviews.json not found — video reviews will be skipped');
}

// Coverage Verdict (task #906): compact PUBLIC summary of each show's private
// censusVerdict (data/audit/show-review-gap.json, computed by
// audit-show-review-gap.js + scripts/lib/gap-audit-merge.js's censusVerdictFor).
// Only {state, liveCount, candidateCount} cross into public — never per-outlet
// candidates/missing/reasons (plan rule: verdicts private, public gets counts
// only). Fail-open + kill-switch respecting: a missing/unreadable audit file
// or COVERAGE_GATE_DISABLED just means every show gets no `cov` field.
let coverageVerdictByShow = {};
try {
  const { coverageGateDisabled } = require('./lib/coverage-gate');
  if (!coverageGateDisabled()) {
    const gapAudit = JSON.parse(fs.readFileSync(path.join(dataDir, 'audit', 'show-review-gap.json'), 'utf-8'));
    for (const r of (gapAudit.results || [])) {
      if (!r || !r.showId || !r.censusVerdict) continue;
      coverageVerdictByShow[r.showId] = {
        state: r.censusVerdict.verdict,
        liveCount: r.censusVerdict.liveCount,
        candidateCount: r.censusVerdict.candidateCount,
        computedAt: r.computedAt || null,
      };
    }
  }
  console.log(`✓ Coverage verdicts: ${Object.keys(coverageVerdictByShow).length} shows`);
} catch (err) {
  console.warn('⚠ show-review-gap.json not found — cov field will be skipped');
}

// Cast changes (BRO-9111) — only for the per-show hash; `cu` itself comes
// from the website's getCastChanges via mobile-show-extras.ts.
let castChangesByShow = {};
try {
  castChangesByShow = JSON.parse(fs.readFileSync(path.join(dataDir, 'cast-changes.json'), 'utf-8')).shows || {};
} catch (err) {
  console.warn('⚠ cast-changes.json not found');
}

// ===========================================
// INDEX DATA
// ===========================================
const reviewsByShow = {};
for (const review of reviews) {
  if (!reviewsByShow[review.showId]) reviewsByShow[review.showId] = [];
  reviewsByShow[review.showId].push(review);
}

// Exact-string set of CANONICAL display names — the spelling
// scripts/lib/critic-display-name.js displayCriticName() emits into
// reviews.json (S7-T2), which is why no typo/alias map is needed here and
// why every entry must be a fixed point of that helper
// (tests/unit/rebuild-display-critic-name-call-site.test.mjs checks it).
// Mirrors src/lib/engine.ts and scripts/lib/compute-critic-score.js.
const TOP_CRITICS = new Set([
  'Jesse Green', 'Ben Brantley', 'Charles Isherwood', 'David Rooney',
  'Hilton Als', 'Helen Shaw', 'Peter Marks', 'Elisabeth Vincentelli',
  'Adam Feldman', 'Linda Winer', 'Alexis Soloski', 'Sara Holdren',
  'Johnny Oleksinski', 'Chris Jones',
]);

// showCategory picks the regional tier (outlet-tiers.json `tiers: {nyc, london}`),
// matching engine.ts resolveTier. Without it West End reviews carried NYC tiers,
// which the app's tier chips would show (BRO-4881).
function getOutletTier(outletId, showCategory) {
  if (!outletId) return 3;
  // Use authoritative tier from outlet-tiers.js (outlet-tiers.json overrides → outlet-registry.json fallback)
  return getAuthoritativeTier(outletId, { showCategory });
}

function getOutletDisplayName(outletId, fallback) {
  if (!outletId) return fallback || 'Unknown';
  const entry = outletRegistry[outletId.toLowerCase().trim()];
  return entry?.displayName || fallback || outletId;
}

// ===========================================
// GENERATE PER-SHOW DETAIL FILES
// ===========================================

// Same score/status filter as generate-mobile-data.js, but gated on the WEBSITE
// category gate: these per-show files also back web surfaces (shared lists,
// My Shows, getCriticScore), so a launched category (tour, BRO-4211) needs them.
// The app only reaches a show through mobile-shows.json, which still withholds
// tours (isHiddenFromAppFeed there), so this does not put tours in the app.
const showsWithScores = scoredShowIds(reviews);
let visibleShows = shows.filter(show => isDetailVisible(show, showsWithScores));
if (SHOW_ARG) {
  visibleShows = shows.filter((show) => show.id === SHOW_ARG);
  if (visibleShows.length === 0) {
    console.error(`✗ --show=${SHOW_ARG}: no matching show in shows.json`);
    process.exit(1);
  }
}

// `op` (Other Productions) carries each sibling production's score and
// poster, so a show re-generates when a sibling's entry or reviews change.
// Same match as data-core getOtherProductions (title or transfer link); a
// looser match only costs an extra regeneration.
let siblingIndex = null;
function siblingProductions(show) {
  const norm = t => String(t || '').toLowerCase().replace(/[\u2018\u2019\u2032'']/g, "'").replace(/[^\w\s']/g, '').trim();
  if (!siblingIndex) {
    siblingIndex = new Map();
    for (const s of shows) {
      const k = norm(s.title);
      if (!siblingIndex.has(k)) siblingIndex.set(k, []);
      siblingIndex.get(k).push(s);
    }
  }
  const out = (siblingIndex.get(norm(show.title)) || []).filter(s => s.id !== show.id);
  for (const s of shows) {
    if (s.id !== show.id && (s.id === show.transferOf || s.transferOf === show.id) && !out.includes(s)) out.push(s);
  }
  return out.map(s => [s, reviewsByShow[s.id] ?? null]);
}

// Per-show hash gate setup. computePerShowHash() reads from these — bundle
// them into a context object so the helper doesn't depend on hoisted
// globals (and is unit-testable later if we want).
const HASH_CTX = {
  reviewsByShow, audienceBuzz, showScoreUrls, tonyByShow, awardsShows, criticConsensus,
  showSchedules, grossesData, lotteryRush, theaterMeta, videoReviewsByShow,
  coverageVerdictByShow, castChangesByShow, commercialExtrasFor, siblingProductions, showtimesFor,
};

// Always compute globalHash — needed both for skip decisions AND for writing
// a fresh cache after --force runs (otherwise --force leaves a stale cache
// that would skip-incorrectly on the next non-force run).
ensureCastManifest();
const globalHash = computeGlobalHash();
const cachedHashes = FORCE_REGEN ? null : readCachedHash();
// If globalHash invalidated, ignore all per-show entries (treat as cold cache).
// This is the "global invalidation cascade" — every show forced to regen
// when scripts/lib, schema, or global data files change.
const usableCache = (!FORCE_REGEN && cachedHashes?.globalHash === globalHash)
  ? cachedHashes.shows || {}
  : null;
if (FORCE_REGEN) {
  console.log('✓ Force regen requested — bypassing per-show cache');
} else if (!cachedHashes) {
  console.log('✓ No cache file — cold run, every show will regenerate');
} else if (!usableCache) {
  console.log(`✓ Global hash changed (was=${cachedHashes.globalHash?.substring(0,8)}…, now=${globalHash.substring(0,8)}…) — every show will regenerate`);
}

let generated = 0;
let skipped = 0;
let totalSize = 0;
const newShowHashes = {}; // showId → perShowHash for ALL processed shows (skipped + regenerated)
const invariantChecks = new Map(); // showId → expected reviewEntries.length at write time

for (const show of visibleShows) {
  // Per-show hash gate. If usableCache exists and this show's cached hash
  // matches AND the on-disk file's bytes match what was recorded as written
  // for that hash, skip the heavy regen. Carry the entry forward into
  // newShowHashes so the NEXT run can also skip this show (without that,
  // skipped shows would silently drop out of cache after one run and
  // force-regen on the run after — the bug Claude reviewer flagged).
  //
  // The output-hash check (entry.oh vs the live file's sha256) guards against
  // cache/git desync: entries written by the pre-fix cache format are bare
  // strings, not {h, oh} objects, so they fail this check and force one
  // self-healing regen. See hashContent() docstring above for why this
  // matters.
  if (usableCache) {
    const entry = usableCache[show.id];
    if (entry && typeof entry === 'object' && entry.h && entry.oh) {
      const perShowHash = computePerShowHash(show, globalHash, HASH_CTX);
      const filePath = path.join(outputDir, `${show.id}.json`);
      if (entry.h === perShowHash && fs.existsSync(filePath)
        && hashContent(fs.readFileSync(filePath)) === entry.oh) {
        newShowHashes[show.id] = entry; // carry forward
        skipped++;
        continue;
      }
    }
  }

  const allShowReviews = reviewsByShow[show.id] || [];

  // Dedup, hide rules, scoring and the display gate: scripts/lib/slim-critic-score.js
  // (shared with the site-parity test, BRO-4312). Critic-level dedup keeps
  // distinct critics from the same outlet (NYSR, NYT, etc.).
  const { showReviews, scoreResult: criticScoreResult, cs: slimCs, rc: slimRc } = computeSlimCriticScore(show, allShowReviews, outletRegistry);
  const buzz = audienceBuzz[show.id];

  // Score breakdown follows the critic's verdict, same as the show-page bar (BRO-6729,
  // owner-hold sweep BRO-6852). Reviews with no verdict fall back to score bands.
  // Rave is its own bucket; the iOS app ignores unknown keys.
  const breakdown = countReviewVerdicts(
    showReviews.map(r => ({ verdict: r.verdict, reviewScore: r.assignedScore })),
    show.category
  );

  // Individual reviews — sorted by tier (T1 first), then score descending
  const reviewEntries = showReviews
    .filter(r => r.assignedScore != null)
    .map(r => {
      const isTopCritic = !!(r.criticName && TOP_CRITICS.has(r.criticName));
      const tier = isTopCritic ? 1 : getOutletTier(r.outletId, show.category);

      const entry = {
        cn: r.criticName || null,           // criticName — emitted unchanged: reviews.json already carries the display name or null (S7-T2)
        o: getOutletDisplayName(r.outletId, r.outlet), // outlet display name
        s: r.assignedScore,                 // score (0-100)
        b: r.bucket,                        // bucket (Positive/Mixed/Negative)
        t: tier,                            // tier (1-4, regional)
      };
      if (r.verdict) entry.v = r.verdict;   // critic's verdict (ensemble majority), BRO-6686

      // Optional fields — omit if null/empty to save bytes
      if (r.url) entry.u = r.url;
      if (r.publishDate) entry.d = r.publishDate;
      if (r.pullQuote) entry.q = r.pullQuote;
      if (r.designation) entry.dg = r.designation;
      // The critic's published rating ("4/5 stars", "B+"), display-ready; the app shows it by the date.
      const rating = formatOriginalRating(r.originalRating);
      if (rating) entry.or = rating;
      // Top critic promoted to T1: the app's tier sheet says why (BRO-4881).
      if (isTopCritic) entry.tc = 1;

      return entry;
    })
    .sort((a, b) => {
      // Sort: T1 first, then by score descending
      if (a.t !== b.t) return a.t - b.t;
      return b.s - a.s;
    });

  // PullQuote dedup: if two reviews share the same quote text, null out the duplicate.
  // First occurrence wins (higher-tier, higher-score due to sort order above).
  const seenQuotes = new Set();
  for (const entry of reviewEntries) {
    if (entry.q) {
      if (seenQuotes.has(entry.q)) {
        delete entry.q;
      } else {
        seenQuotes.add(entry.q);
      }
    }
  }

  // Audience detail
  let audienceDetail = null;
  // BRO-8668: an unopened show has no audience; never ship an earlier production's.
  if (buzz && buzz.combinedScore != null && !isPreFirstPerformance(show, todayISO())) {
    audienceDetail = {
      score: buzz.combinedScore,
      designation: buzz.designation || null,
    };

    if (buzz.sources) {
      // Minified key map for mobile app payload
      const KEY_MAP = { showScore: 'ss', mezzanine: 'mz', reddit: 'rd', theatr: 'th', broadwayCom: 'bc', seatplan: 'sp', lbo: 'lb' };
      // Per-source minimum-volume gate, read from scripts/lib/audience-weighting.js
      // so the app shows exactly the sources the web counts. Since BRO-7805
      // MIN_THEATR_VOTES is 1: every vote shows; the cross-source minReviews
      // total gates the grade.
      const { MIN_THEATR_VOTES } = require('./lib/audience-weighting');
      const sources = {};
      for (const [key, data] of Object.entries(buzz.sources)) {
        if (!data || data.score == null) continue;
        // Suppressed sources (generic-title contamination) are dropped from the
        // combined score by audience-weighting.js — omit their tile too.
        if (data.suppressed) continue;
        if (key === 'theatr' && (data.reviewCount || 0) < MIN_THEATR_VOTES) continue;
        const minKey = KEY_MAP[key] || key;
        const entry = { s: data.score, c: data.reviewCount };
        if (data.starRating) entry.sr = data.starRating;
        if (data.totalPosts) entry.tp = data.totalPosts;
        if (data.sentiment) entry.sent = data.sentiment;
        if (key === 'showScore') {
          const u = sanitizeShowScoreUrl(showScoreUrls[show.id]);
          if (u) entry.u = u;
        }
        sources[minKey] = entry;
      }
      if (Object.keys(sources).length > 0) {
        audienceDetail.sources = sources;
      }
    }
  }

  // Build detail object
  const detail = {
    _v: DETAIL_SCHEMA_VERSION,
    id: show.id,
  };

  // Category (for market-aware display)
  if (show.category) {
    detail.cat = show.category;
  }

  // Composite score + review count (only if meets minimum threshold)
  if (slimCs != null) {
    detail.cs = slimCs;
    detail.rc = slimRc;
  }

  // Score breakdown (always include if reviews exist — shows review sentiment even pre-score)
  if (showReviews.length > 0) {
    detail.bd = breakdown;
  }

  // Reviews list
  if (reviewEntries.length > 0) {
    detail.rv = reviewEntries;
  }

  // Audience detail
  if (audienceDetail) {
    detail.au = audienceDetail;
  }

  // Tony Award nominations/wins — wins first, then noms, cap at 25
  const tonyNoms = tonyByShow[show.id];
  if (tonyNoms && tonyNoms.length > 0) {
    const sorted = [...tonyNoms].sort((a, b) => (b.w ? 1 : 0) - (a.w ? 1 : 0));
    detail.tn = sorted.slice(0, 25);
  }

  // Awards Scorecard parity: award score + tier + Pulitzer + other ceremonies.
  const awardsEntry = awardsShows[show.id];
  if (awardsEntry) {
    // Market picks the Olivier weight table (BRO-573) — must match
    // AwardScoreCard.tsx's categoryToMarket(show.category) so the mobile
    // score agrees with the site instead of the two silently diverging.
    const scoreResult = computeSiteAwardScore(show.id, awardsShows, categoryToAwardsMarket(show.category));
    const oth = mobileOtherAwards(awardsEntry);
    let pz = null;
    if (awardsEntry.pulitzer?.wins?.includes('Drama')) {
      pz = { r: 'Winner', y: awardsEntry.pulitzer.year ?? null };
    } else if (awardsEntry.pulitzer?.finalist?.length || awardsEntry.pulitzerFinalist) {
      pz = { r: 'Finalist', y: awardsEntry.pulitzer?.year ?? null };
    }
    if (scoreResult.displayScore > 0 || oth.length > 0 || pz) {
      detail.aw = {
        s: scoreResult.displayScore,
        b: scoreResult.badge,          // eligible|nominated|honored|decorated|sweeper
        ip: scoreResult.inProgress || undefined,
        sub: awardSublabel(awardsEntry),
        sea: awardsEntry.tony?.season ?? null,
        // Category-level counts, matching the site's Tony panel display
        // ("11 wins of 13 noms" — unique categories, co-nominees counted once)
        tw: awardsEntry.tony ? new Set(awardsEntry.tony.wins || []).size : undefined,
        tn: awardsEntry.tony ? new Set(awardsEntry.tony.nominatedFor || []).size : undefined,
        pz,
        oth: oth.length > 0 ? oth : undefined,
      };
    }
  }

  // Critics' Take consensus paragraph
  const consensus = criticConsensus[show.id];
  if (consensus && consensus.text) {
    detail.cn = { t: consensus.text, rc: consensusDisplayCount(criticScoreResult, consensus.reviewCount) };
  }

  // Showtimes: the current week (`wk`/`days`, all an older app reads) plus
  // up to three weeks ahead in `ws` (BRO-9111).
  const sh = showtimesFor(show);
  if (sh) detail.sh = sh;

  // Box Office grosses (keyed by slug, not id)
  const grosses = grossesData[show.slug];
  if (grosses) {
    const tw = grosses.thisWeek;
    detail.bo = {
      tw: tw ? {
        g: tw.gross ?? null,
        c: tw.capacity ?? null,
        a: tw.atp ?? null,
        gp: tw.grossPrevWeek ?? null,
        cp: tw.capacityPrevWeek ?? null,
        ap: tw.atpPrevWeek ?? null,
        // Year-over-year + attendance (BRO-9111), omitted when absent.
        ...(tw.grossYoY != null ? { gy: tw.grossYoY } : {}),
        ...(tw.capacityYoY != null ? { cy: tw.capacityYoY } : {}),
        ...(tw.atpYoY != null ? { ay: tw.atpYoY } : {}),
        ...(tw.attendance != null ? { at: tw.attendance } : {}),
      } : null,
      at: grosses.allTime ? {
        g: grosses.allTime.gross ?? null,
        p: grosses.allTime.performances ?? null,
        a: grosses.allTime.attendance ?? null,
      } : null,
    };
    // Week label, rank, market share, weeks played, sparkline, attendance
    // deltas, partial-run totals: BoxOfficeStats' history extras (BRO-9111).
    const bh = commercialExtrasFor(show)?.bh;
    if (bh) detail.bo.h = bh;
  }

  // Profitability Scorecard (BRO-9111): BizBuzzCard's labels, Broadway only.
  const pf = commercialExtrasFor(show)?.pf;
  if (pf) detail.pf = pf;

  // Lottery / Rush (`ty` = general | digital rush type, BRO-9111)
  const lr = mobileLotteryRush(lotteryRush[show.id]);
  if (lr) detail.lr = lr;

  // Hero image (not in mobile-shows.json)
  // Reconcile: if shows.json says hero is null but hero.webp exists on disk, use it.
  // This prevents fetch-show-images-auto.js re-runs from wiping local hero paths.
  // A hero file whose recorded source a person rejected stays off the page:
  // the rejection nulls shows.json, so without this check the file on disk
  // brought the wrong production's banner straight back (BRO-2242).
  let heroPath = show.images?.hero;
  if (!heroPath && show.id && mayServeDiskImage(show, imageSources[show.id]?.hero)) {
    const showDir = path.join(__dirname, '..', 'public', 'images', 'shows', show.id);
    for (const ext of ['webp', 'jpg', 'png']) {
      const diskHero = path.join(showDir, `hero.${ext}`);
      if (fs.existsSync(diskHero)) {
        heroPath = `/images/shows/${show.id}/hero.${ext}`;
        break;
      }
    }
  }
  if (heroPath) {
    detail.hi = versionedImagePath(heroPath);
  }

  // Theater address
  if (show.theaterAddress) {
    detail.ta = show.theaterAddress;
  }

  // Seating sections + venue scores — look up by venue name
  // Web parity (show page): theater scorecards are Broadway-only; West End / Off-Broadway / regional / tour houses with a Broadway-named venue must not borrow NYC seating.
  const BROADWAY_THEATER_CATEGORY = !['west-end', 'off-west-end', 'off-broadway', 'regional', 'tour'].includes(show.category);
  const theater = show.venue && BROADWAY_THEATER_CATEGORY ? theaterMeta[show.venue] : null;
  // BRO-8018: seating advice describes the current production's house, so closed shows get none (web parity).
  if (theater) {
    const sections = theater.structuredTips?.seating?.sections;
    if (sections?.length > 0 && show.status !== 'closed') {
      detail.sg = sections.map(s => ({
        n: s.name,
        v: s.verdict,
        vl: s.verdictLabel,
        iv: s.isValuePick || false,
        ra: s.rationale || null,
        dp: s.dataPoints || 0,
        rr: s.rowRange || null,
      }));
    }
    // BRO-8075: sourced seat notes for the compact Where to Sit card (same closed-show rule and publish bar as the site).
    if (show.status !== 'closed') {
      const sn = mobileSeatNotes(theater.structuredTips?.seating?.seatNotes);
      if (sn.length > 0) detail.sn = sn;
    }
    if (theater.venueScores) {
      const raw = theater.venueScores;
      detail.vs = {
        sl: raw.sightlines ?? null,
        so: raw.sound ?? null,
        co: raw.comfort ?? null,
        am: raw.ambiance ?? null,
        fa: raw.facilities ?? null,
        sum: raw.summary || null,      // editorial venue summary (site parity)
      };
    }
    // Verified accessibility + find-your-seat links (site Theater Scorecard parity)
    if (theater.accessibility?.verified) {
      const a = theater.accessibility;
      detail.acc = {
        wc: a.wheelchair || undefined,
        el: a.elevator || undefined,
        hl: a.hearingLoop || undefined,
        al: a.assistiveListening || undefined,
        note: a.notes || null,
      };
    }
    if (theater.externalLinks?.seatplan || theater.externalLinks?.aviewfrommyseat) {
      detail.tlk = {
        sp: theater.externalLinks.seatplan || undefined,
        avs: theater.externalLinks.aviewfrommyseat || undefined,
      };
    }
  }

  // Video reviews
  const showVideoReviews = videoReviewsByShow[show.id];
  if (showVideoReviews?.length > 0) {
    detail.vr = showVideoReviews.slice(0, 8).map(r => {
      // Site-relative thumbnails (TikTok stills live in /images/) must be
      // absolute for the app's <Image>, which has no base URL.
      let th = r.thumbnail || null;
      if (th && th.startsWith('/')) th = `https://broadwayscorecard.com${th}`;
      const score = r.score != null && !Number.isNaN(Number(r.score)) ? Number(r.score) : null;
      return {
        ch: r.creatorName || null,       // channel/creator name
        hd: r.handle || null,            // @handle
        pl: r.platform || null,          // platform (tiktok/youtube/etc)
        u: r.videoUrl,                   // video URL
        s: score,                        // score 0-100 (numeric)
        bk: r.bucket || null,            // Rave/Positive/Mixed/Negative
        q: r.keyQuote || null,           // pull quote
        th,                              // absolute thumbnail URL
        pd: r.publishedAt || null,       // publish date
      };
    });
  }

  // Previews start date
  if (show.previewsStartDate) {
    detail.pd = show.previewsStartDate;
  }

  // Cast — read from data/cast/{show-id}.json if available
  const castFile = path.join(dataDir, 'cast', `${show.id}.json`);
  try {
    if (fs.existsSync(castFile)) {
      const castData = JSON.parse(fs.readFileSync(castFile, 'utf-8'));
      const castList = castData.openingNightCast || [];
      if (castList.length > 0) {
        detail.ca = castList.map(c => ({ n: c.name, r: c.role }));
      }
    }
  } catch { /* skip if cast file is malformed */ }

  // v6 cast groups + people links (BRO-9111), the web CastSection's own data.
  const people = getMobilePeople();
  if (people) {
    const sections = people.mobileCastSections(show.id);
    for (const k of ['ca', 'cc', 'ccu', 'rp', 'rpn']) {
      if (sections[k]) detail[k] = sections[k];
    }
    const ctp = people.mobileCreativePrincipals(show.id);
    if (ctp.length > 0) detail.ctp = ctp;
    const abc = people.mobileAboutCredits(show.id);
    if (abc.length > 0) detail.abc = abc;
  }
  if (show.intermissions !== undefined && show.intermissions !== null) detail.im = show.intermissions;

  // FAQ + Cast Updates (BRO-9111): the show page's own sections, computed by
  // the website's code (src/lib/mobile-show-extras.ts).
  const extras = getMobileExtras();
  // `fq` (FAQ) is no longer written: the app stopped showing the FAQ, so it
  // was wasted bytes in every download (v6).
  const cu = extras.mobileCastUpdates(show.id, show.status);
  if (cu) detail.cu = cu;
  const op = extras.mobileOtherProductions(show.id);
  if (op.length > 0) detail.op = op;
  const cmp = extras.mobileComparisons(show.slug);
  if (cmp.length > 0) detail.cmp = cmp;

  // Coverage Verdict (task #906) — compact public summary only, see loader above.
  const cov = publicCoverageVerdict(coverageVerdictByShow[show.id], detail.rv, { showId: show.id });
  if (cov) {
    detail.cov = cov;
  }

  // Write file
  const filePath = path.join(outputDir, `${show.id}.json`);
  const json = JSON.stringify(detail);
  fs.writeFileSync(filePath, json);
  invariantChecks.set(show.id, reviewEntries.length);
  generated++;
  totalSize += json.length;
  // Record this show's input hash + the exact bytes just written so the next
  // run can skip it if inputs are unchanged AND the file on disk still
  // matches (see hashContent() docstring — this is what detects cache/git
  // desync from a failed push). Computed AFTER write so a write failure
  // (which throws) doesn't leave a stale "we already wrote this" entry in
  // the cache.
  newShowHashes[show.id] = { h: computePerShowHash(show, globalHash, HASH_CTX), oh: hashContent(json) };
}

// Stage-2→3 invariant: verify each written file's review count matches the
// in-memory reviewEntries array at write time. Catches stale-variable bugs
// (wrong reviewsByShow, dedup logic error) before the data lands in public/.
let invariantErrors = 0;
for (const [showId, expectedCount] of invariantChecks) {
  try {
    const written = JSON.parse(fs.readFileSync(path.join(outputDir, `${showId}.json`), 'utf-8'));
    const actualCount = written.rv ? written.rv.length : 0;
    if (actualCount !== expectedCount) {
      console.error(`✗ Invariant: ${showId} — in-memory reviewEntries=${expectedCount}, written rv=${actualCount}`);
      invariantErrors++;
    }
  } catch (err) {
    console.error(`✗ Invariant: ${showId} — failed to read back: ${err.message}`);
    invariantErrors++;
  }
}
if (invariantErrors > 0) {
  console.error(`✗ Invariant check failed: ${invariantErrors} show(s) have stage-2→3 count mismatches. Aborting.`);
  process.exit(1);
}
console.log(`✓ Invariant: ${generated} written shows pass stage-2→3 counts (${skipped} skipped via hash cache).`);

// Orphan cleanup: delete detail files for shows that no longer exist in
// shows.json, or that have been out of visibility (closed + no scored
// reviews) for TWO consecutive full runs. The main loop above only ever
// touches visibleShows — it never removes what dropped out — so a show
// whose last scored review gets excluded (e.g. wrongProduction) kept serving
// its stale file forever via any direct fetch (e.g. SharedListClient's
// `/data/shows/{id}.json`). Skipped on --show=X scoped runs, where
// visibleShows is a single-show subset, not the full visibility set (task
// #1839 — 67 of 92 shows found with a stale wrongProduction-flagged review
// in `rv` were in this orphaned-file state, invisible to every past regen).
//
// Two safety nets added after adversarial review flagged immediate,
// auto-pushed deletion on the FIRST invisible run as unsafe:
//   1. One-run grace period (pruneCandidates, persisted in the hash cache,
//      read regardless of FORCE_REGEN): a show must be invisible on two
//      consecutive full runs before its file is deleted. The wrongProduction
//      LLM classifier has a documented ~15% false-positive rate
//      (feedback_llm_wrongprod_false_positives.md) and rebuild-all-reviews.js's
//      drift guards are non-blocking, so a single bad rebuild can drop a
//      show's last review for one cycle before a later run (temporal
//      override, manual clear, the weekly clear-stale-wrong-production-flags.yml
//      audit) corrects it — the grace period gives that ~4h cycle
//      (rebuild-fast.yml) to self-heal before the deletion, which rebuild
//      workflows auto-commit+push, becomes irreversible.
//   2. Sanity ceiling: an implausibly large prune batch (e.g. reviews.json
//      partially loaded despite passing the length!==0 check above, or some
//      other systemic visibility-predicate bug) signals an upstream problem,
//      not genuine one-off show churn — skip the whole pass and warn rather
//      than mass-delete. Candidates are NOT consumed in this case, so a
//      genuine batch still prunes once the anomaly resolves and the count
//      drops under the ceiling.
let pruned = 0;
let pruneCandidatesForCache = {};
if (!SHOW_ARG) {
  const validIds = new Set(shows.map(s => s.id));
  const visibleIds = new Set(visibleShows.map(s => s.id));
  // Only touch this script's own `{id}.json` outputs — NOT sibling artifacts
  // that share the directory but are written by other scripts, e.g.
  // `{id}.social.json` (fetch-social-pulse.js, see src/lib/data-social-pulse.ts).
  // Show ids are plain [a-z0-9-]+ slugs (no dots), so a strict match excludes
  // any multi-suffix filename automatically.
  const DETAIL_FILE_RE = /^([a-z0-9-]+)\.json$/;
  // FORCE_REGEN nulls `cachedHashes` above (bypasses the regen-skip cache) —
  // that's unrelated to prune-candidate tracking, so read the cache fresh
  // here regardless, or a --force run would never see a candidate as
  // grace-period-satisfied and pruning would silently never fire under --force.
  const priorCache = FORCE_REGEN ? readCachedHash() : cachedHashes;
  const previousCandidates = { ...loadLedger(PRUNE_LEDGER), ...((priorCache && priorCache.pruneCandidates) || {}) };
  // BRO-4826: also treat "absent from the committed (prior-run) mobile-shows.json"
  // as grace-satisfied, since workflows that commit never restore the hash cache.
  const showById = new Map(shows.map(s => [s.id, s]));
  // Index omits app-feed-hidden categories (tours): their absence is not grace evidence.
  const indexCovers = id => !showById.has(id) || !isHiddenFromAppFeed(showById.get(id).category);
  const priorIndexIds = loadPriorIndexIds(path.join(__dirname, '../public/data/mobile-shows.json'));
  const orphanFiles = new Map();
  for (const f of fs.readdirSync(outputDir)) {
    const m = DETAIL_FILE_RE.exec(f);
    if (!m) continue;
    const id = m[1];
    if (validIds.has(id) && visibleIds.has(id)) continue;
    orphanFiles.set(id, f);
  }
  const plan = planPrune({ orphanIds: [...orphanFiles.keys()], previousCandidates, priorIndexIds, indexCovers, showCount: shows.length });
  const nextCandidates = plan.nextCandidates;
  if (plan.skipped) {
    console.error(`✗ Orphan prune SKIPPED — ${plan.skippedCount} candidate(s) exceeds sanity ceiling (${plan.ceiling}). This usually means an upstream data problem, not genuine show churn — investigate before the next run. Candidates remain armed (not consumed).`);
  } else {
    for (const id of plan.toPrune) {
      fs.unlinkSync(path.join(outputDir, orphanFiles.get(id)));
      delete newShowHashes[id];
      pruned++;
    }
    if (pruned > 0) console.log(`✓ Pruned ${pruned} orphaned show detail file(s) (invisible for 2 consecutive runs)`);
  }
  pruneCandidatesForCache = nextCandidates;
  // Skipped (ceiling) runs leave nextCandidates armed, so the ledger stays armed too.
  // CI only: a local build must not dirty a tracked file with its own stale view.
  if (process.env.CI) saveLedger(PRUNE_LEDGER, nextCandidates);
}

const avgSize = generated > 0 ? (totalSize / generated / 1024).toFixed(1) : 0;
const totalKB = (totalSize / 1024).toFixed(0);

console.log(`✓ Generated ${generated} show detail files (${totalKB}KB total, ${avgSize}KB avg)`);
console.log(`  Output: ${outputDir}/`);

// Summary line for CI observability (parseable: `cache=… globalHash=… regenerated=N skipped=M total=T`)
const totalProcessed = generated + skipped;
const cacheStatus = FORCE_REGEN
  ? 'force'
  : !cachedHashes ? 'cold'
  : !usableCache ? 'global-invalidate'
  : (skipped === totalProcessed ? 'hit' : (skipped > 0 ? 'partial' : 'miss'));
console.log(`mobile-details: cache=${cacheStatus} globalHash=${(globalHash || '').substring(0, 8)} regenerated=${generated} skipped=${skipped} total=${totalProcessed}`);

// Write per-show hash cache for next run's skip gate. Only persist on
// successful regen (invariant check above process.exit(1)'s on failure, so
// reaching here means output is good). newShowHashes carries forward skipped
// shows' hashes too — without that, the next run would see them as missing
// and force-regen.
if (SHOW_ARG) {
  console.log(`✓ --show=${SHOW_ARG} scoped run — hash cache left untouched`);
} else if (degradedSections.size > 0) {
  console.warn(`⚠ Hash cache NOT written: ${[...degradedSections].join(', ')} failed this run, so its files must regenerate next run`);
} else {
  try {
    writeCachedHash(globalHash, newShowHashes, totalProcessed, pruneCandidatesForCache);
    console.log(`✓ Hash cache written (globalHash=${globalHash.substring(0, 8)}…, ${Object.keys(newShowHashes).length} shows)`);
  } catch (err) {
    console.warn(`⚠ Failed to write hash cache (non-fatal): ${err.message}`);
  }
}
