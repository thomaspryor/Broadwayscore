#!/usr/bin/env node
/**
 * manual-review-direct.js — Direct-to-reviews.json manual corrections
 *
 * Bypasses the entire rebuild pipeline. Edits reviews.json directly in the
 * core-data repo and triggers deploy-only. Live in ~3 minutes.
 *
 * ALSO writes a source file to review-texts (via ingest-manual-review.js)
 * so the pipeline eventually catches up and the manualEntry flag gets dropped.
 *
 * Usage:
 *   node scripts/manual-review-direct.js \
 *     --show=becky-shaw-2026 --outlet=guardian --critic="Adrian Horton" \
 *     --score=60 --stars="3/5" --url="https://..." --text-file=review.txt \
 *     --reason="pipeline scored the roundup, critic's own page says 3/5"
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

// --- Parse CLI args ---
const args = process.argv.slice(2);
const getArg = (name) => {
  const arg = args.find(a => a.startsWith(`--${name}=`));
  return arg ? arg.split('=').slice(1).join('=') : null;
};
const hasFlag = (name) => args.includes(`--${name}`);

const showId = getArg('show');
const outletArg = getArg('outlet');
const criticName = getArg('critic');
const url = getArg('url');
const scoreArg = getArg('score');
const starsArg = getArg('stars');
const inlineText = getArg('text');
const textFile = getArg('text-file');
const publishDate = getArg('publish-date');
const reason = getArg('reason');
const enteredBy = getArg('by') || process.env.MANUAL_ENTRY_BY || null;
const dryRun = hasFlag('dry-run');
const skipSourceFile = hasFlag('skip-source-file');

if (!showId || !outletArg || !criticName || !reason || reason.trim().length < 8) {
  console.error('Usage: node scripts/manual-review-direct.js --show=ID --outlet=ID --critic=NAME [options]');
  console.error('');
  console.error('Required: --show, --outlet, --critic, --reason="why the pipeline row is wrong (evidence url)"');
  console.error('  (BRO-7291: a hand row without a reason no longer outranks the pipeline)');
  console.error('Optional: --score, --stars, --url, --text, --text-file, --publish-date');
  console.error('Flags:    --dry-run, --skip-source-file');
  process.exit(1);
}

// BRO-7079 (BRO-4430 class): a roundup / aggregator page is never the critic's
// own review url. The manual entry is the last write into reviews.json, so a
// roundup url typed here replaced the real article url on every rebuild.
if (url && require('./lib/review-slot-guards').isAggregatorPageUrl(url)) {
  console.error(`Refused: --url is a roundup/aggregator page, not ${criticName}'s own review: ${url}`);
  console.error('Pass the critic\'s own article url (follow the link from the roundup), or omit --url.');
  process.exit(1);
}

// --- Resolve outlet ---
const { resolveCanonicalOutletId } = require('./lib/outlet-canonicalize');
const _resolved = resolveCanonicalOutletId({ outletArg, url });
if (_resolved.warning) console.warn(`⚠️  ${_resolved.warning}`);
const outletId = _resolved.outletId;
const outletName = _resolved.displayName;

// --- Get outlet tier for correct composite weighting ---
const outletRegistry = require('../data/outlet-registry.json');
const outletInfo = outletRegistry.outlets?.[outletId];
const tier = outletInfo?.tier || 3;

// --- Parse score ---
let score = null;
if (scoreArg) {
  score = parseInt(scoreArg, 10);
  if (isNaN(score) || score < 1 || score > 100) {
    console.error(`Invalid score: ${scoreArg} (must be 1-100)`);
    process.exit(1);
  }
}

// --- Parse stars ---
let originalScore = null;
if (starsArg) {
  const match = starsArg.match(/^(\d+(?:\.\d+)?)\s*\/\s*(\d+)$/);
  if (!match) {
    console.error(`Invalid stars: ${starsArg} (expected N/M)`);
    process.exit(1);
  }
  const normalized = Math.round((parseFloat(match[1]) / parseFloat(match[2])) * 100);
  originalScore = starsArg;
  if (!score) score = normalized;
}

if (!score) {
  console.error('Direct path requires a score (--score=N or --stars=N/M). For text-only, use ingest-manual-review.js instead.');
  process.exit(1);
}

// --- Get review text ---
let fullText = null;
if (textFile && fs.existsSync(textFile)) {
  fullText = fs.readFileSync(textFile, 'utf8').trim();
} else if (inlineText) {
  fullText = inlineText;
}

// --- Verify show exists ---
const showsData = require('../data/shows.json');
const show = showsData.shows.find(s => s.id === showId);
if (!show) {
  console.error(`Show not found: ${showId}`);
  process.exit(1);
}

// --- Determine score bucket ---
// Shared thresholds (83/70/55/35) from score-extractors.js — this used to
// hardcode a 75/30 ladder, so a direct entry of 72 landed in reviews.json as
// 'Mixed' while the rebuild's canonical bucket for 72 is 'Positive'
// (BRO-4204 audit S6-T7).
const { scoreToBucket } = require('./lib/score-extractors');
const bucket = scoreToBucket(score);

console.log(`\n╔══════════════════════════════════════════════════╗`);
console.log(`║  Direct Review Entry${dryRun ? ' (DRY RUN)' : ''}`);
console.log(`║  Show: ${show.title} (${showId})`);
console.log(`║  Outlet: ${outletName} (${outletId}) [T${tier}]`);
console.log(`║  Critic: ${criticName}`);
console.log(`║  Score: ${score} (${bucket})`);
if (originalScore) console.log(`║  Stars: ${originalScore}`);
if (url) console.log(`║  URL: ${url}`);
if (fullText) console.log(`║  Text: ${fullText.length} chars`);
console.log(`║  Path: DIRECT → reviews.json → deploy`);
console.log(`╚══════════════════════════════════════════════════╝\n`);

if (dryRun) {
  console.log('Dry run — no changes made.');
  process.exit(0);
}

// BRO-7080: a roundup page credited to its own host is not a review; the
// rebuild's manual-entry merge refuses it, so refuse it here before writing.
{
  const { isRoundupManualEntry } = require('./lib/manual-entry-merge');
  if (isRoundupManualEntry({ showId, outletId, url })) {
    console.error(`Refusing: ${url} is a multi-outlet roundup page, not ${outletId}'s own review. Use the quoted critic's own review URL and outlet.`);
    process.exit(1);
  }
}

// --- Step 1: Clone core-data and edit reviews.json ---
const coreDataDir = '/tmp/core-data-direct';

console.log('1. Cloning core-data repo...');
try {
  execSync(`rm -rf ${coreDataDir}`, { stdio: 'pipe' });
  // BRO-7890: the gh CLI clone 403s in cloud (GraphQL); the shared helper picks token / cloud proxy / gh.
  const method = require('./lib/private-repo-clone').clonePrivateRepo('thomaspryor/broadway-scorecard-data', coreDataDir);
  console.log(`   cloned via ${method}`);
} catch (e) {
  console.error('Failed to clone core-data:', String(e.message).replace(/x-access-token:[^@]+@/g, 'x-access-token:***@'));
  process.exit(1);
}

const reviewsJsonPath = path.join(coreDataDir, 'reviews.json');
const data = JSON.parse(fs.readFileSync(reviewsJsonPath, 'utf8'));

// Find existing review for this show+outlet or create new
const existingIdx = data.reviews.findIndex(r =>
  r.showId === showId && r.outletId === outletId &&
  (r.criticName || '').toLowerCase() === (criticName || '').toLowerCase()
);

const review = {
  showId,
  outletId,
  outlet: outletName,
  criticName,
  assignedScore: score,
  scoreSource: 'human-review',
  scoreConfidence: 'high',
  contentTier: fullText ? 'complete' : 'manual',
  tier,
  bucket,
  url: url || '',
  publishDate: publishDate || new Date().toISOString().split('T')[0],
  manualEntry: true,
  manualEntryAt: new Date().toISOString(),
  manualEntryReason: reason.trim(),
  ...(enteredBy ? { manualEntryBy: enteredBy } : {}),
};

if (originalScore) {
  review.originalScore = originalScore;
}

if (fullText) {
  // Generate a pull quote from the first sentence that mentions the show or production
  const sentences = fullText.match(/[^.!?]+[.!?]+/g) || [];
  const pullQuote = sentences.find(s =>
    s.toLowerCase().includes(show.title.toLowerCase().split(':')[0].split(' ')[0]) ||
    s.includes('production') || s.includes('revival') || s.includes('performance')
  ) || sentences[1] || sentences[0] || '';
  if (pullQuote) review.pullQuote = pullQuote.trim().substring(0, 200);
}

if (existingIdx >= 0) {
  // typedHandRow: a printed rating borrowed from another page goes with the score it came with (BRO-10331).
  data.reviews[existingIdx] = { ...require('./lib/manual-entry-merge').typedHandRow(data.reviews[existingIdx]), ...review };
  console.log(`2. Updated existing review in reviews.json`);
} else {
  data.reviews.push(review);
  console.log(`2. Added new review to reviews.json`);
}

fs.writeFileSync(reviewsJsonPath, JSON.stringify(data, null, 2));

// Push to core-data
console.log('3. Pushing to core-data repo...');
try {
  execSync('git add reviews.json', { cwd: coreDataDir, stdio: 'pipe' });
  require('./lib/git-commit-safe').gitCommit(`data: Direct manual entry — ${outletName} for ${showId} (${score})`, { cwd: coreDataDir });
  execSync('git push origin main', { cwd: coreDataDir, stdio: 'pipe' });
} catch (e) {
  console.error('Failed to push core-data:', e.message);
  console.error('Retrying with pull...');
  try {
    execSync(`cd ${coreDataDir} && git pull --rebase origin main && git push origin main`, { stdio: 'pipe' });
  } catch (e2) {
    console.error('Push failed after retry:', e2.message);
    process.exit(1);
  }
}
console.log('   ✅ Pushed to core-data');

// --- Step 2: Trigger deploy ---
console.log('4. Triggering deploy...');
try {
  const result = execSync('gh workflow run "Deploy to Vercel"', { encoding: 'utf8' });
  console.log('   ✅ Deploy triggered');
} catch (e) {
  console.error('   ⚠️  Deploy trigger failed:', e.message);
  console.error('   Run manually: gh workflow run "Deploy to Vercel"');
}

// --- Step 3: Also write source file (for pipeline to catch up) ---
if (!skipSourceFile) {
  console.log('5. Writing source file to review-texts (for pipeline)...');
  try {
    const sourceArgs = [
      `--show=${showId}`,
      `--outlet=${outletId}`,
      `--critic="${criticName}"`,
      `--score=${score}`,
      '--no-rebuild',
    ];
    if (url) sourceArgs.push(`--url="${url}"`);
    if (starsArg) sourceArgs.push(`--stars="${starsArg}"`);
    if (textFile) sourceArgs.push(`--text-file=${textFile}`);
    else if (inlineText) sourceArgs.push(`--text="${inlineText}"`);
    if (publishDate) sourceArgs.push(`--publish-date=${publishDate}`);

    const ingestOut = execSync(`node scripts/ingest-manual-review.js ${sourceArgs.join(' ')}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
    process.stdout.write(ingestOut);
    console.log('   ✅ Source file written');

    // Push source file. BRO-7171: commit only the file the ingest wrote, under
    // the machine-wide lock (review-texts-checkpoint.js), never a whole-tree add.
    try {
      const written = (ingestOut.match(/✅ (?:Created|Updated): (.+)/) || [])[1];
      if (!written) throw new Error('ingest-manual-review.js did not report the file it wrote');
      const { checkpointReviewTexts } = require('./lib/review-texts-checkpoint');
      checkpointReviewTexts({ repoDir: path.join(__dirname, '..', 'data', 'review-texts'), paths: [path.resolve(written.trim())], message: 'data: Source file for manual entry' });
    } catch {
      // Push may fail due to concurrent CI — that's OK, the direct path already worked
      console.log('   ⚠️  Source file push failed (concurrent CI) — direct path already live');
    }
  } catch (e) {
    console.log('   ⚠️  Source file write failed — direct path still works');
  }
}

// --- Step 4: Verify on site ---
console.log('\n6. Waiting for deploy to land...');
const maxWait = 10 * 60 * 1000; // 10 minutes
const start = Date.now();
const checkInterval = 20 * 1000; // 20 seconds

function checkSite() {
  try {
    const result = execSync(
      `curl -s "https://broadwayscorecard.com/data/shows/${showId}.json"`,
      { encoding: 'utf8', timeout: 10000 }
    );
    const d = JSON.parse(result);
    const found = d.rv.find(r =>
      r.o === outletName || r.o === outletId
    );
    if (found) {
      console.log(`\n✅ LIVE: ${outletName} — ${found.s} ${found.b}`);
      console.log(`   Total reviews: ${d.rv.length} | Pos: ${(d.bd.rave || 0) + d.bd.positive} | Mix: ${d.bd.mixed}`);
      return true;
    }
  } catch {}
  return false;
}

function poll() {
  if (checkSite()) return;
  if (Date.now() - start > maxWait) {
    console.log('\n⚠️  Timed out waiting for deploy. Check manually:');
    console.log(`   https://broadwayscorecard.com/show/${showId}`);
    return;
  }
  setTimeout(poll, checkInterval);
}

poll();
