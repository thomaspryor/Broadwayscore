#!/usr/bin/env node
/**
 * Retroactive LLM Content Verification
 *
 * Two modes:
 *   1. VERIFY: Check reviews with fullText that were never LLM-verified (12K+)
 *   2. RECOVER: Re-evaluate wrongProduction/wrongShow flags for false positives (~650)
 *
 * Uses the same 4-provider chain as collect-review-texts.js:
 *   Kimi → Gemini Flash → GPT-4o-mini → Claude Sonnet
 *
 * Usage:
 *   node scripts/verify-existing-reviews.js                    # Both modes (default)
 *   node scripts/verify-existing-reviews.js --verify-only      # Only check unverified
 *   node scripts/verify-existing-reviews.js --recover-only     # Only re-evaluate flags
 *   node scripts/verify-existing-reviews.js --dry-run          # Log without modifying
 *   node scripts/verify-existing-reviews.js --limit=500        # Process at most N
 *   node scripts/verify-existing-reviews.js --show=hamilton     # Single show
 *   node scripts/verify-existing-reviews.js --no-verdict-cache # Re-ask stamped verdicts (BRO-7536)
 *
 * Env:
 *   SHOW_FILTER  — comma-separated show IDs (for CI partitioning)
 *   COMMIT_EVERY — checkpoint interval (default 25)
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const { quarantineBody } = require('./lib/quarantine-body');
const { ADDRESS_YEAR_REASON, OTHER_PRODUCTION_URL_REASON } = require('./lib/other-production-signal');
const { WRONG_CITY_HUB_REASON } = require('./lib/bww-hub-city'); // BRO-8473
const { verifierExcerpt } = require('./lib/excerpt-fields');
const fs = require('fs');
const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const path = require('path');
const { execSync } = require('child_process');
const { hasHelpFlag } = require('./lib/cli-help');
const { listShowDirs } = require('./lib/list-show-dirs');
const { canRecoverReview } = require('./lib/approved-fix-writer-guards');
const { recoverCandidate } = require('./lib/verify-recover-candidate');

const USAGE_TEXT = `Retroactive LLM Content Verification

Two modes:
  1. VERIFY: Check reviews with fullText that were never LLM-verified (12K+)
  2. RECOVER: Re-evaluate wrongProduction/wrongShow flags for false positives (~650)

Uses the same 4-provider chain as collect-review-texts.js:
  Kimi → Gemini Flash → GPT-4o-mini → Claude Sonnet

Usage:
  node scripts/verify-existing-reviews.js                    # Both modes (default)
  node scripts/verify-existing-reviews.js --verify-only      # Only check unverified
  node scripts/verify-existing-reviews.js --recover-only     # Only re-evaluate flags
  node scripts/verify-existing-reviews.js --dry-run          # Log without modifying
  node scripts/verify-existing-reviews.js --limit=500        # Process at most N
  node scripts/verify-existing-reviews.js --show=hamilton     # Single show
  node scripts/verify-existing-reviews.js --no-verdict-cache # Re-ask stamped verdicts (BRO-7536)

Env:
  SHOW_FILTER  — comma-separated show IDs (for CI partitioning)
  COMMIT_EVERY — checkpoint interval (default 25)`;

if (hasHelpFlag(process.argv.slice(2))) {
  console.log(USAGE_TEXT);
  process.exit(0);
}

const { verifyContent: realVerifyContent, buildVerificationPrompt, getProviderChain, resolveCvMarket, isCvVerdictFromPartialWindow } = require('./lib/content-verifier');
const verdictCache = require('./lib/llm-verdict-cache');
let verifyOverride = null; // tests only (_setVerifyForTest)
const verifyContent = (opts) => (verifyOverride ? verifyOverride(opts) : realVerifyContent(opts));

// BRO-7536: stamped verdicts are re-asked when the verifier prompt changes. Bump
// the guard version when verifyContent's post-LLM overrides change a verdict.
// Several rendered variants, so a change to any market / long-runner / prior-run
// / excerpt branch of the prompt moves the version too.
const VERIFY_PROMPT_VERSION = (() => {
  const base = { scrapedText: '<TEXT>', showTitle: '<SHOW>', outletName: '<OUTLET>', criticName: '<CRITIC>' };
  const leg = { openingDate: '2001-01-01', closingDate: '2002-01-01' };
  const variants = [
    ...['broadway', 'west-end', 'off-west-end', 'off-broadway', 'opera'].map(market => ({ ...base, market })),
    { ...base, market: 'west-end', openingDate: '1986-10-09', isLongRunningProduction: true },
    { ...base, market: 'broadway', priorRuns: [leg], tourLegs: [{ startDate: '2003-01-01', endDate: '2003-06-01' }] },
    { ...base, market: 'broadway', excerpt: '<EXCERPT>', url: 'https://example.org/2020/01/review', publishDate: '2024-01-01', openingDate: '2024-01-01' },
  ];
  const parts = variants.map(v => {
    try {
      const built = buildVerificationPrompt(v);
      return typeof built === 'string' ? built : (built && built.prompt) || '';
    } catch { return ''; }
  });
  return verdictCache.promptVersionFor(parts.join('\n=====\n') || 'content-verifier', 1);
})();

// The model a call this run would reach first ('llm:<name>'); a stamp from a
// weaker model does not stand in for it (BRO-7536).
const VERIFY_PRIMARY_PROVIDER = (() => {
  try { const chain = getProviderChain(); return chain.length ? `llm:${chain[0].name}` : null; } catch { return null; }
})();
const acceptStampProvider = (p) => verdictCache.verifyProviderSatisfies(p, VERIFY_PRIMARY_PROVIDER);
const { isLongRunningProduction } = require('./lib/long-runner-registry');
const { wrongShowCleared } = require('./lib/review-guards');
const { invalidateWrongShowAutoClear, invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { pushWithRetry } = require('./lib/push-with-retry.js');
const { markReviewTextsPushed } = require('./lib/review-texts-pushed-marker.js'); // BRO-5308
const { listUnpushedReviewFiles, startPressNightScoring } = require('./lib/press-night-scoring-trigger'); // BRO-6886

const BASE = 'data/review-texts';

// ============================================================
// CLI Parsing
// ============================================================

const args = process.argv.slice(2);
const CLI = {
  dryRun: args.includes('--dry-run'),
  verifyOnly: args.includes('--verify-only'),
  recoverOnly: args.includes('--recover-only'),
  limit: parseInt((args.find(a => a.startsWith('--limit=')) || '').split('=')[1]) || 0,
  show: (args.find(a => a.startsWith('--show=')) || '').split('=')[1] || '',
  showFilter: process.env.SHOW_FILTER || '',
  commitEvery: parseInt(process.env.COMMIT_EVERY || '25'),
  noVerdictCache: args.includes('--no-verdict-cache'),
};

// ============================================================
// Load Shows Data
// ============================================================

const showsData = JSON.parse(fs.readFileSync('data/shows.json', 'utf8'));
const showsMap = new Map();
for (const s of (showsData.shows || showsData)) {
  showsMap.set(s.id, s);
}

// ============================================================
// Scan Reviews
// ============================================================

function getAllReviewFiles() {
  const allDirs = listShowDirs(BASE);

  // Apply show filters
  let dirs = allDirs;
  if (CLI.show) {
    dirs = dirs.filter(d => d === CLI.show || d.startsWith(CLI.show + '-'));
  } else if (CLI.showFilter) {
    const allowed = new Set(CLI.showFilter.split(',').map(s => s.trim()));
    dirs = dirs.filter(d => allowed.has(d));
  }

  const reviews = [];
  for (const d of dirs) {
    const files = fs.readdirSync(path.join(BASE, d)).filter(
      f => isReviewTextFile(f)
    );
    for (const f of files) {
      reviews.push({ showId: d, file: f, filePath: path.join(BASE, d, f) });
    }
  }
  return reviews;
}

let skippedPriorVerdict = 0;

/** Stamp a verdict that changed nothing else, so the next run skips this file (BRO-7536). */
/** Cache context: every input of the prompt and the post-LLM overrides besides the text. */
function verifyCtx(r, show) {
  return verdictCache.verifierContext(r, show, {
    market: resolveCvMarket(show),
    isLongRunningProduction: isLongRunningProduction(show),
    excerpt: verifierExcerpt(r),
  });
}

/** Stamp fields for a real LLM verdict, or null for a heuristic fallback (never cached). */
function judgedStamp(item, fields, reason, result) {
  if (!verdictCache.isLlmVerdict(result)) return null;
  return verdictCache.buildVerdictStamp(fields, {
    text: item.text, context: verifyCtx(item.review, showsMap.get(item.showId)),
    reason, promptVersion: VERIFY_PROMPT_VERSION, provider: result.verifiedBy,
  });
}

/** Stamp a verdict that changed nothing else, so the next run skips this file (BRO-7536). */
function stampJudged(item, fields, reason, result) {
  const stamp = judgedStamp(item, fields, reason, result);
  if (!stamp) return;
  const data = readReviewForUpdate(item.filePath);
  Object.assign(data, stamp);
  persistReviewSnapshot({ filePath: item.filePath, data: data, trailingNewline: true });
}

function categorizeReviews(reviewFiles) {
  const toVerify = [];
  const toRecover = [];

  for (const { showId, file, filePath } of reviewFiles) {
    try {
      const r = JSON.parse(fs.readFileSync(filePath, 'utf8'));

      // RECOVER mode: re-evaluate flagged reviews with recoverable text
      if (!CLI.verifyOnly && (r.wrongProduction || r.wrongShow)) {
        const candidate = recoverCandidate(r);
        // BRO-7536: this flag was already re-read on the same text and prompt and kept.
        if (candidate && verdictCache.hasMatchingVerdictStamp(r, verdictCache.RECOVER_FIELDS, {
          text: candidate.text, context: verifyCtx(r, showsMap.get(showId)),
          promptVersion: VERIFY_PROMPT_VERSION, overwrite: CLI.noVerdictCache, acceptProvider: acceptStampProvider,
        })) {
          skippedPriorVerdict++;
          continue;
        }
        if (candidate) {
          toRecover.push({
            showId, file, filePath,
            text: candidate.text,
            textSource: candidate.textSource,
            currentFlags: {
              wrongProduction: !!r.wrongProduction,
              wrongShow: !!r.wrongShow,
            },
            review: r,
          });
        }
        continue;
      }

      // VERIFY mode: check unverified reviews with fullText
      if (!CLI.recoverOnly) {
        if (r.wrongProduction || r.wrongShow || r.wrongAttribution) continue;
        if (!r.fullText || r.fullText.length < 200) continue;
        if (r.verifiedBy && r.verifiedBy.startsWith('llm:')) continue;
        // BRO-7536: a low-confidence verdict on this same text and prompt wrote nothing; don't re-pay for it.
        if (verdictCache.hasMatchingVerdictStamp(r, verdictCache.VERIFY_FIELDS, {
          text: r.fullText, context: verifyCtx(r, showsMap.get(showId)),
          promptVersion: VERIFY_PROMPT_VERSION, overwrite: CLI.noVerdictCache, acceptProvider: acceptStampProvider,
        })) {
          skippedPriorVerdict++;
          continue;
        }

        toVerify.push({
          showId, file, filePath,
          text: r.fullText,
          review: r,
        });
      }
    } catch {}
  }

  return { toVerify, toRecover };
}

// ============================================================
// Processing
// ============================================================

async function processVerify(items) {
  let flagged = 0, verified = 0, errors = 0;
  const flagDetails = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const show = showsMap.get(item.showId);
    const r = item.review;

    const label = `[${i + 1}/${items.length}] ${item.showId}/${item.file}`;

    try {
      const result = await verifyContent({
        scrapedText: item.text,
        excerpt: verifierExcerpt(r),
        showTitle: show?.title || item.showId,
        outletName: r.outlet || r.outletId || '',
        criticName: r.criticName || '',
        openingDate: show?.openingDate || '',
        publishDate: r.publishDate || '',
        venue: show?.venue || '',
        market: resolveCvMarket(show),
        // Pass show metadata so applyTemporalOverrides can fire the named-entity bypass
        // (Hamlet 2026-05-08 FRC class). See review-guards.js:hasNamedDifferentDirectorSignal.
        show: show || null,
        // WE long-runner CV hardening (task #1615): without this, backfill reverify
        // never gets the LONG-RUNNING PRODUCTION hint even for Phantom/Les Mis/Mousetrap.
        isLongRunningProduction: isLongRunningProduction(show),
        url: r.url || '',
      });

      const provider = result.verifiedBy || 'unknown';

      if (result.wrongArticle || result.wrongProduction || result.isFilmTv) {
        const reason = result.wrongProduction ? 'wrongProduction'
          : result.isFilmTv ? 'film/TV'
          : 'wrongArticle';
        console.log(`  FLAG ${label} → ${reason} [${result.confidence}] (${provider}): ${result.reasoning || ''}`);
        flagged++;
        flagDetails.push({
          showId: item.showId, file: item.file,
          reason, confidence: result.confidence,
          reasoning: result.reasoning,
          provider,
        });

        if (!CLI.dryRun && (result.confidence === 'high' || result.confidence === 'medium')) {
          const data = readReviewForUpdate(item.filePath);
          data.verifiedBy = provider;

          let setFlag = false;
          if (laneBypasses(data, 'wrongProduction')) {
            // BRO-4807: an opening-night lane review is never flagged by the retroactive verifier
          } else if (!result.isFilmTv && isCvVerdictFromPartialWindow(result, data.fullText, data)) {
            // BRO-6225: a preview/feature call on the head of a longer article is advisory (BRO-4429)
            console.log(`  ${label}: not-a-review verdict from the head of a longer article — advisory, not flagged`);
          } else if (result.wrongProduction) {
            setFlag = true;
            data.wrongProduction = true;
            invalidateWrongProductionAutoClear(data);
            data.wrongProductionReason = `Retroactive LLM verify: ${result.reasoning || reason}`;
          } else if (!wrongShowCleared(data)) {
            setFlag = true;
            if (result.isFilmTv) {
              data.wrongShow = true;
              data.wrongShowReason = `Retroactive LLM verify (film/TV): ${result.reasoning || reason}`;
            } else {
              data.wrongShow = true;
              data.wrongShowReason = `Retroactive LLM verify: ${result.reasoning || reason}`;
            }
            invalidateWrongShowAutoClear(data); // BRO-3225: this file's own workflow calls push-review-texts in the SAME job
          }

          // Preserve fullText in wrongFullText before nulling. Only when a flag
          // was set: a lane review or a human-cleared wrongShow keeps its body
          // (BRO-5261 S11; it was moved even when nothing excluded the file).
          if (setFlag && data.fullText) {
            quarantineBody(data); // BRO-2788: records quarantinedWordCount
          }

          persistReviewSnapshot({ filePath: item.filePath, data: data, trailingNewline: true });
        } else if (!CLI.dryRun) {
          // Low-confidence flag verdict: not acted on, but remembered (BRO-7536).
          stampJudged(item, verdictCache.VERIFY_FIELDS, `low-confidence-${reason}`, result);
        }
      } else {
        // Mark as verified
        if (!CLI.dryRun) {
          const data = readReviewForUpdate(item.filePath);
          data.verifiedBy = provider;
          persistReviewSnapshot({ filePath: item.filePath, data: data, trailingNewline: true });
        }
        verified++;
      }
    } catch (e) {
      console.log(`  ERROR ${label}: ${e.message}`);
      errors++;
    }

    // Checkpoint
    if (!CLI.dryRun && (i + 1) % CLI.commitEvery === 0) {
      checkpoint(`verify checkpoint ${i + 1}/${items.length}`);
    }

    // Rate limit — 200ms between calls
    await sleep(50);
  }

  return { flagged, verified, errors, flagDetails };
}

async function processRecover(items) {
  let recovered = 0, confirmed = 0, errors = 0;
  const recoveryDetails = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const show = showsMap.get(item.showId);
    const r = item.review;
    if (!canRecoverReview(r)) continue;

    const label = `[${i + 1}/${items.length}] ${item.showId}/${item.file}`;
    const flagType = item.currentFlags.wrongProduction ? 'wrongProduction' : 'wrongShow';

    try {
      const result = await verifyContent({
        scrapedText: item.text,
        excerpt: verifierExcerpt(r),
        showTitle: show?.title || item.showId,
        outletName: r.outlet || r.outletId || '',
        criticName: r.criticName || '',
        openingDate: show?.openingDate || '',
        publishDate: r.publishDate || '',
        venue: show?.venue || '',
        market: resolveCvMarket(show),
        // Pass show metadata so applyTemporalOverrides can fire the named-entity bypass
        // (Hamlet 2026-05-08 FRC class). See review-guards.js:hasNamedDifferentDirectorSignal.
        show: show || null,
        // WE long-runner CV hardening (task #1615): without this, backfill reverify
        // never gets the LONG-RUNNING PRODUCTION hint even for Phantom/Les Mis/Mousetrap.
        isLongRunningProduction: isLongRunningProduction(show),
        url: r.url || '',
      });

      const provider = result.verifiedBy || 'unknown';

      // LLM says it's actually valid → false positive, recover!
      if (result.isValid && !result.wrongArticle && !result.wrongProduction && !result.isFilmTv) {
        console.log(`  RECOVER ${label} (was ${flagType}, text from ${item.textSource}) [${result.confidence}] (${provider}): ${result.reasoning || ''}`);
        recovered++;
        recoveryDetails.push({
          showId: item.showId, file: item.file,
          wasFlagged: flagType, textSource: item.textSource,
          confidence: result.confidence, reasoning: result.reasoning,
          provider,
        });

        if (!CLI.dryRun && (result.confidence === 'high' || result.confidence === 'medium')) {
          const data = readReviewForUpdate(item.filePath);
          // Recheck the live record: approval may have landed during the LLM call.
          if (!canRecoverReview(data)) continue;
          // The url itself proves another production (BRO-5015); an LLM reading
          // the body cannot outrank that, and its override would exempt the
          // file from the guard for good.
          if ([OTHER_PRODUCTION_URL_REASON, ADDRESS_YEAR_REASON, WRONG_CITY_HUB_REASON].includes(data.wrongProductionReason)) { // BRO-8473
            console.log(`  KEEP ${label}: flag is url-proven (${data.wrongProductionReason}), not recovering`);
            stampJudged(item, verdictCache.RECOVER_FIELDS, 'kept-url-proven', result);
            continue;
          }

          // Restore fullText from wherever it was saved
          if (!data.fullText && data.wrongFullText) {
            data.fullText = data.wrongFullText;
            delete data.wrongFullText;
          } else if (!data.fullText && data.garbageFullText) {
            data.fullText = data.garbageFullText;
            delete data.garbageFullText;
          }

          // Clear flags
          delete data.wrongProduction;
          delete data.wrongProductionReason;
          delete data.wrongShow;
          delete data.wrongShowReason;

          // The embedded contentVerification sub-object (the ORIGINAL CV verdict that
          // caused the flag) must also be corrected — rebuild-all-reviews.js's CV
          // pre-pass reads d.contentVerification.wrongProduction directly and
          // re-promotes it to the top-level field on every rebuild, silently undoing
          // this recovery the next time rebuild-all-reviews.js runs. Found live via
          // card #632: a rebuild between recovery and this fix re-flagged both
          // reviews from the stale sub-object despite the top-level clear above.
          if (data.contentVerification) {
            data.contentVerification.isValid = true;
            data.contentVerification.wrongProduction = false;
            data.contentVerification.wrongArticle = false;
            data.contentVerification.isFilmTv = false;
            data.contentVerification.reasoning = `Superseded by retroactive-llm-verify recovery (${provider}, ${result.confidence}): ${result.reasoning || ''}`.trim();
          }

          // A stale contentTier:'invalid' (set when the file was originally flagged)
          // otherwise permanently blocks isIncludableForRebuild's separate invalid-tier
          // gate (review-guards.js) even after wrongProduction/wrongShow are cleared above —
          // that gate only stands down given wrongProductionManualClear/-Override or
          // humanReviewedWrongProduction===false, none of which recovery used to set.
          // Found live via card #632 (Les Mis Arena Concert Spectacular): 2 correctly-
          // recovered reviews stayed invisible to rebuild despite the flags being cleared.
          if (data.contentTier === 'invalid') {
            data.contentTier = (data.fullText && data.fullText.trim().length >= 200)
              ? 'complete'
              : (require('./lib/excerpt-fields').hasExcerpt(data) ? 'excerpt' : 'stub');
          }
          // wrongProductionOverride (not humanReviewedWrongProduction) — the latter's
          // name and every other setter in this codebase (reverify-era-venue-wrongprod.js,
          // clear-we-longrunner-fps-2026-04-24.js) reserve it for an actual human decision;
          // stamping it here would misrepresent an LLM-confidence-gated auto-recovery as
          // human-verified, permanently exempting the file from every future automated
          // wrong-production guard (ship-check adversarial review finding, 2026-07-30).
          // wrongProductionOverride is the established convention for script-driven clears
          // and is checked identically by every gate that also honors humanReviewedWrongProduction.
          data.wrongProductionOverride = true;
          data.wrongProductionOverrideReason = `retroactive-llm-verify recovery (${provider}, ${result.confidence}): ${result.reasoning || ''}`.trim();
          data.wrongProductionOverrideSetAt = new Date().toISOString();
          data.wrongProductionOverrideSetBy = 'verify-existing-reviews.js:recover';

          data.verifiedBy = provider;
          data.recoveredBy = `retroactive-llm-verify`;
          data.recoveredAt = new Date().toISOString().split('T')[0];

          persistReviewSnapshot({ filePath: item.filePath, data: data, trailingNewline: true });
        } else if (!CLI.dryRun) {
          // Low-confidence "valid" verdict: the flag stays, and so would the same answer next run (BRO-7536).
          stampJudged(item, verdictCache.RECOVER_FIELDS, `low-confidence-recover`, result);
        }
      } else {
        // LLM confirms the flag was correct
        const reason = result.wrongProduction ? 'wrongProduction'
          : result.isFilmTv ? 'film/TV'
          : result.wrongArticle ? 'wrongArticle'
          : 'confirmed';
        console.log(`  CONFIRM ${label} (${flagType} confirmed as ${reason}) [${result.confidence}] (${provider})`);
        confirmed++;

        // Stamp verification on the file; the RECOVER stamp makes the next run skip it (BRO-7536).
        if (!CLI.dryRun) {
          const data = readReviewForUpdate(item.filePath);
          data.verifiedBy = provider;
          // Heuristic fallbacks (LLM outage, parse failure) are never stamped.
          const stamp = judgedStamp(item, verdictCache.RECOVER_FIELDS, `confirmed-${reason}`, result);
          if (stamp) Object.assign(data, stamp);
          persistReviewSnapshot({ filePath: item.filePath, data: data, trailingNewline: true });
        }
      }
    } catch (e) {
      console.log(`  ERROR ${label}: ${e.message}`);
      errors++;
    }

    // Checkpoint
    if (!CLI.dryRun && (i + 1) % CLI.commitEvery === 0) {
      checkpoint(`recover checkpoint ${i + 1}/${items.length}`);
    }

    // Rate limit
    await sleep(50);
  }

  return { recovered, confirmed, errors, recoveryDetails };
}

// ============================================================
// Git Checkpointing
// ============================================================

function checkpoint(message) {
  try {
    // data/audit only (BRO-9564): a whole-checkout add committed the core-data overlay.
    if (require('./lib/stage-public-audit').stagePublicAudit()) {
      require('./lib/git-commit-safe').gitCommit(`chore: Retroactive LLM verify — ${message}`);
      // Push through the shared helper (task #420). The hand-rolled
      // `git pull --rebase origin main && git push` retry loop here carried
      // no depth bound, and verify-existing-reviews.yml checks out at the
      // default fetch-depth: 1 — from a shallow clone that pull makes
      // upload-pack send the entire ~2.1 GB repo (#466). The helper also
      // brings the #394 stale-tracking-ref fix and #543 HEAD preservation.
      const { ok, stderr } = pushWithRetry({ branch: 'HEAD:main', retries: 5 });
      if (ok) {
        console.log(`  [checkpoint] Committed and pushed: ${message}`);
      } else {
        console.log(`  [checkpoint] Push failed: ${stderr.split('\n').slice(-3).join(' ')}`);
      }
    }
  } catch (e) {
    console.log(`  [checkpoint] Warning: ${e.message}`);
  }
  // Also push review-texts to private repo
  pushReviewTextsCheckpoint(message);
}

function pushReviewTextsCheckpoint(message) {
  if (!process.env.REVIEW_TEXTS_TOKEN || !process.env.GITHUB_ACTIONS) return;
  const rtDir = path.join(process.cwd(), 'data', 'review-texts');
  if (!fs.existsSync(path.join(rtDir, '.git'))) {
    console.log('  [checkpoint] (No private repo checkout — skipping review-texts push)');
    return;
  }
  try {
    execSync('git config user.name "GitHub Action"', { cwd: rtDir, stdio: 'pipe' });
    execSync('git config user.email "action@github.com"', { cwd: rtDir, stdio: 'pipe' });
    const remoteUrl = `https://x-access-token:${process.env.REVIEW_TEXTS_TOKEN}@github.com/thomaspryor/broadway-review-texts.git`;
    try {
      execSync(`git remote set-url origin "${remoteUrl}"`, { cwd: rtDir, stdio: 'pipe' });
    } catch {
      execSync(`git remote add origin "${remoteUrl}"`, { cwd: rtDir, stdio: 'pipe' });
    }
    require('./lib/stage-review-texts').stageReviewTexts(rtDir); // BRO-7171 scoped staging
    try {
      execSync('git diff --staged --quiet', { cwd: rtDir, stdio: 'pipe' });
      return; // No changes
    } catch { /* Has changes */ }
    const msg = `chore: Checkpoint review texts — ${message}`;
    require('./lib/git-commit-safe').gitCommit(msg, { cwd: rtDir });
    // Push through the shared helper (task #420). Replaces a hand-rolled
    // `git pull --rebase -X theirs` + protected-field restore + conflict loop.
    // The review-texts checkout is shallow by default too (.github/actions/
    // checkout-review-texts, fetch-depth: 1), so the unbounded pull had the
    // same whole-repo-transfer exposure (#466). The helper runs the same
    // lib/restore-protected-fields.js this used to invoke by hand.
    //
    // DELIBERATE POLICY CHANGE (Codex ship-check, 2026-07-26): on a
    // modify/delete conflict the old hand-rolled loop kept whatever file was
    // still on disk, which RESURRECTS a tombstone the remote deleted on
    // purpose — the --unknown.json -> --named-critic.json rename case
    // push-with-retry.sh documents. The helper accepts the remote deletion
    // instead. That is the repo's intended behaviour (memory/feedback_outlet_
    // merge_no_flag_and_keep.md), so this is a fix, not a regression.
    const pushedReviewFiles = listUnpushedReviewFiles(rtDir); // BRO-6886
    const rtPush = pushWithRetry({ cwd: rtDir, branch: 'main', retries: 3 });
    if (rtPush.ok) {
      markReviewTextsPushed(); // BRO-5308: final push-review-texts reports pushed=true
      startPressNightScoring(pushedReviewFiles); // BRO-6886: score new press-night reviews now, not at job end
      console.log('  [checkpoint] ✓ Pushed review-texts to private repo');
      return;
    }
    console.log(`  [checkpoint] ⚠ Failed to push review-texts: ${rtPush.stderr.split('\n').slice(-3).join(' ')}`);
  } catch (e) {
    console.log(`  [checkpoint] ⚠ Review-texts push error: ${e.message}`);
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ============================================================
// Report
// ============================================================

function writeReport(verifyResult, recoverResult) {
  const report = {
    timestamp: new Date().toISOString(),
    dryRun: CLI.dryRun,
    verify: verifyResult ? {
      processed: verifyResult.verified + verifyResult.flagged + verifyResult.errors,
      verified: verifyResult.verified,
      flagged: verifyResult.flagged,
      errors: verifyResult.errors,
      flagDetails: verifyResult.flagDetails,
    } : null,
    recover: recoverResult ? {
      processed: recoverResult.recovered + recoverResult.confirmed + recoverResult.errors,
      recovered: recoverResult.recovered,
      confirmedCorrect: recoverResult.confirmed,
      errors: recoverResult.errors,
      recoveryDetails: recoverResult.recoveryDetails,
    } : null,
  };

  const reportPath = 'data/audit/retroactive-verify-report.json';
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nReport written to ${reportPath}`);
}

// ============================================================
// Main
// ============================================================

async function main() {
  console.log('=== Retroactive LLM Content Verification ===');
  console.log(`Mode: ${CLI.verifyOnly ? 'verify-only' : CLI.recoverOnly ? 'recover-only' : 'verify + recover'}`);
  console.log(`Dry run: ${CLI.dryRun}`);
  if (CLI.limit) console.log(`Limit: ${CLI.limit}`);
  if (CLI.show) console.log(`Show: ${CLI.show}`);
  if (CLI.showFilter) console.log(`Show filter: ${CLI.showFilter.split(',').length} shows`);
  console.log('');

  const allFiles = getAllReviewFiles();
  const { toVerify, toRecover } = categorizeReviews(allFiles);

  console.log(`Reviews to verify (unverified with fullText): ${toVerify.length}`);
  console.log(`Reviews to re-evaluate (flagged with recoverable text): ${toRecover.length}`);
  if (skippedPriorVerdict) console.log(`Skipped (verdict already stamped on same text+prompt): ${skippedPriorVerdict}`);
  console.log('');

  // Apply limit — split proportionally between verify and recover
  let verifyItems = toVerify;
  let recoverItems = toRecover;
  if (CLI.limit) {
    const total = toVerify.length + toRecover.length;
    if (total > CLI.limit) {
      // Prioritize recovery (smaller set, higher value), then verify
      const recoverLimit = Math.min(toRecover.length, Math.ceil(CLI.limit * 0.3));
      const verifyLimit = CLI.limit - recoverLimit;
      recoverItems = toRecover.slice(0, recoverLimit);
      verifyItems = toVerify.slice(0, verifyLimit);
    }
  }

  let verifyResult = null;
  let recoverResult = null;

  // Run recovery first (higher value, smaller set)
  if (recoverItems.length > 0 && !CLI.verifyOnly) {
    console.log(`\n=== RECOVERY: Re-evaluating ${recoverItems.length} flagged reviews ===\n`);
    recoverResult = await processRecover(recoverItems);
    console.log(`\nRecovery complete: ${recoverResult.recovered} recovered, ${recoverResult.confirmed} confirmed correct, ${recoverResult.errors} errors`);

    if (!CLI.dryRun) checkpoint('recovery complete');
  }

  // Run verification
  if (verifyItems.length > 0 && !CLI.recoverOnly) {
    console.log(`\n=== VERIFY: Checking ${verifyItems.length} unverified reviews ===\n`);
    verifyResult = await processVerify(verifyItems);
    console.log(`\nVerify complete: ${verifyResult.verified} clean, ${verifyResult.flagged} flagged, ${verifyResult.errors} errors`);

    if (!CLI.dryRun) checkpoint('verification complete');
  }

  // Write report
  writeReport(verifyResult, recoverResult);

  // Summary
  console.log('\n=== SUMMARY ===');
  if (recoverResult) {
    console.log(`Recovery: ${recoverResult.recovered} reviews restored (were false positives)`);
    console.log(`  ${recoverResult.confirmed} flags confirmed correct by LLM`);
  }
  if (verifyResult) {
    console.log(`Verify: ${verifyResult.flagged} new flags found out of ${verifyResult.verified + verifyResult.flagged} checked`);
  }
}

module.exports = {
  main,
  VERIFY_PROMPT_VERSION,
  VERIFY_PRIMARY_PROVIDER,
  _setVerifyForTest(fn) { verifyOverride = fn; },
};

if (require.main === module) {
  main().catch(e => {
    console.error('Fatal error:', e);
    process.exit(1);
  });
}
