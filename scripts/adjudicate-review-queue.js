#!/usr/bin/env node

/**
 * Adjudicate Review Queue
 *
 * Auto-resolves flagged reviews where LLM scores disagree with aggregator thumbs.
 * Reads needs-human-review.json (produced by rebuild-all-reviews.js at 4 AM),
 * calls Claude Sonnet to re-evaluate each review, and writes humanReviewScore
 * to source files when confident.
 *
 * After 3 uncertain adjudication attempts, auto-accepts the LLM original score
 * to permanently clear the review from the queue.
 */

import './lib/llm-usage-install.js'; // LLM spend meter: keep it the first import (BRO-5043)
import models from './lib/models.js';
const { ADJUDICATE_SONNET } = models;
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Anthropic from '@anthropic-ai/sdk';

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { hasHelpFlag } = require('./lib/cli-help.js');
const { adjudicationExpectation } = require('./lib/adjudication-expectation');
const { autoAcceptOutcome } = require('./lib/published-score-star-band');
const { whyNotScoreable, modelScoreOnFile } = require('./lib/adjudication-scoreable');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const { KNOWN_STAR_OUTLETS, buildUserPrompt } = require('./lib/adjudication-prompt');
const { getExcerpts } = require('./lib/excerpt-fields');
const { shouldSkipWrongProductionAudit, humanClearsWrongProduction } = require('./lib/review-guards');
const { ADJUDICATED_NOTE_PREFIX } = require('./lib/wrong-production-autoclear');
const { invalidateWrongProductionAutoClear, safeWriteReview } = require('./lib/review-write-guard');
const { applyContaminationAllow, contaminationKindForQueueReason } = require('./lib/contamination-allow-signal');
const { markRescoreNeeded } = require('./lib/rescore-flagging');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOT = path.resolve(__dirname, '..');
const QUEUE_FILE = path.join(ROOT, 'data', 'audit', 'needs-human-review.json');
const REVIEW_TEXTS_DIR = path.join(ROOT, 'data', 'review-texts');
const SHOWS_FILE = path.join(ROOT, 'data', 'shows.json');

const MAX_ADJUDICATION_ATTEMPTS = 3;
const DRY_RUN = process.argv.includes('--dry-run');

// Bucket score ranges (from scripts/llm-scoring/config.ts)
const BUCKET_RANGES = {
  Rave: { min: 83, max: 100 },
  Positive: { min: 70, max: 82 },
  Mixed: { min: 55, max: 69 },
  Negative: { min: 35, max: 54 },
  Pan: { min: 0, max: 34 }
};

const anthropic = new Anthropic({
  apiKey: process.env.ANTHROPIC_API_KEY,
});

/**
 * Build the adjudication system prompt
 */
function buildSystemPrompt() {
  return `You are an expert Broadway theater review adjudicator. Your job is to resolve disagreements between an automated LLM scoring system and human aggregator editors about how positive or negative a review is.

## Context

Broadway Scorecard aggregates critic reviews and scores them 0-100. When the LLM score and aggregator thumbs (Up/Flat/Down) disagree, the review is flagged for adjudication.

## Your Task

Read the review text carefully and determine the correct sentiment bucket and score.

## Scoring Buckets

| Bucket | Score Range | Description |
|--------|-------------|-------------|
| Rave | 83-100 | Enthusiastic, must-see recommendation |
| Positive | 70-82 | Recommends seeing it |
| Mixed | 55-69 | Neither recommends nor discourages |
| Negative | 35-54 | Does not recommend |
| Pan | 0-34 | Strongly negative |

## Important Guidelines

1. **VERDICT OVER SETUP**: Many reviews open negatively before delivering a positive verdict. Score the FINAL RECOMMENDATION.
2. **Aggregator editors read the full review** — their thumbs (Up/Down/Flat) carry real weight.
3. **BUT: Meh/Flat thumbs were wrong 83% of the time** in our audit. Be skeptical of Flat thumbs.
4. **PERFORMER PRAISE DOES NOT REDEEM A PAN** — score the overall verdict, not the best element.
5. **Star ratings override language** — if a critic gave 4/5 stars but sounds measured, trust the stars. (Only included when the outlet is known to publish its own star ratings.)
6. **Excerpt-only reviews are harder** — if you only have a short excerpt, acknowledge uncertainty.

## Output Format

Respond with ONLY this JSON (no markdown fences):
{
  "bucket": "Positive",
  "score": 78,
  "confidence": "high",
  "sidedWith": "thumbs",
  "reasoning": "1-2 sentence explanation"
}

Confidence levels:
- **high**: Clear verdict, unambiguous tone, confident in bucket placement
- **medium**: Some ambiguity but overall direction is clear
- **low**: Genuinely uncertain — mixed signals, insufficient text, or truncated review`;
}

/**
 * Parse Claude's response into a structured result
 */
function parseResponse(text) {
  try {
    // Try parsing as JSON directly
    const cleaned = text.trim().replace(/^```json?\s*/, '').replace(/\s*```$/, '');
    const result = JSON.parse(cleaned);

    // Validate required fields
    if (!result.bucket || result.score == null || !result.confidence) {
      return null;
    }

    // Validate bucket
    if (!BUCKET_RANGES[result.bucket]) {
      return null;
    }

    // Clamp score to bucket range
    const range = BUCKET_RANGES[result.bucket];
    result.score = Math.max(range.min, Math.min(range.max, Math.round(result.score)));

    return result;
  } catch {
    return null;
  }
}

/**
 * Call Claude Sonnet for adjudication
 */
async function adjudicateReview(review, sourceData, showTitle) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const message = await anthropic.messages.create({
        model: ADJUDICATE_SONNET,
        max_tokens: 300,
        temperature: 0.3,
        system: buildSystemPrompt(),
        messages: [{
          role: 'user',
          content: buildUserPrompt(review, sourceData, showTitle),
        }],
      });

      const responseText = message.content[0].text;
      return parseResponse(responseText);
    } catch (err) {
      const isRetryable = err.status === 429 || err.status >= 500 ||
        err.message?.includes('overloaded') || err.message?.includes('ECONNRESET');
      if (isRetryable && attempt < 2) {
        console.log(`    API error (${err.status || err.message}), retrying in ${(attempt + 1) * 5}s...`);
        await new Promise(r => setTimeout(r, (attempt + 1) * 5000));
        continue;
      }
      throw err;
    }
  }
}

/**
 * Find the source file path for a flagged review
 */
function findSourceFile(review) {
  const showDir = path.join(REVIEW_TEXTS_DIR, review.showId);
  if (!fs.existsSync(showDir)) return null;

  // Build expected filename
  const outletId = review.outletId;
  const criticName = review.criticName || 'Unknown'; // the rebuild queues a missing byline as null

  if (!outletId || !criticName) return null;

  // Normalize critic name to kebab-case (file naming convention)
  const kebabCritic = criticName.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  const filename = `${outletId}--${kebabCritic}.json`;
  const filePath = path.join(showDir, filename);

  if (fs.existsSync(filePath)) return filePath;

  // Try case-insensitive fallback with original name
  const files = fs.readdirSync(showDir);
  const origFilename = `${outletId}--${criticName}.json`;
  const match = files.find(f => f.toLowerCase() === origFilename.toLowerCase());
  if (match) return path.join(showDir, match);

  // Try matching just the outlet prefix + kebab critic
  const outletMatch = files.find(f => f.startsWith(outletId + '--') && f.toLowerCase().includes(kebabCritic));
  if (outletMatch) return path.join(showDir, outletMatch);

  // BRO-9400: file names drop accents and middle initials ("Nilgün Yusuf", "J. Kelly Nestruck") and an unknown
  // critic is "Unknown" in the queue, so 9 of 140 rows were skipped as "not found" every day for weeks. Read the
  // outlet's files and match the critic stored inside, the same record the rebuild queued.
  const candidates = files.filter(f => f.startsWith(outletId + '--') && f.endsWith('.json'));
  const records = [];
  for (const f of candidates) {
    try { records.push({ f, d: JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf-8')) }); } catch { /* unreadable: not a match */ }
  }
  const unknown = /^unknown$/i.test(criticName);
  const byCritic = records.filter(r => r.d && r.d.outletId === outletId
    && (r.d.criticName === criticName || (unknown && (!r.d.criticName || /^unknown$/i.test(r.d.criticName)))));
  if (byCritic.length === 1) return path.join(showDir, byCritic[0].f);
  // Only when every candidate was readable, so an unreadable second file can't make the wrong one look unique.
  if (records.length === 1 && candidates.length === 1 && /^unknown$/i.test(criticName)) return path.join(showDir, records[0].f);

  return null;
}

/**
 * Main execution
 */
async function main() {
  if (hasHelpFlag(process.argv.slice(2))) { console.log('Usage: node scripts/adjudicate-review-queue.js [--dry-run]\nSettles data/audit/needs-human-review.json rows by model (writes review-text files unless --dry-run).'); return; }
  console.log('🔍 Review Queue Adjudication\n');

  if (DRY_RUN) {
    console.log('  DRY RUN — no files will be modified\n');
  }

  // Check API key
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is required');
    process.exit(1);
  }

  // Load queue
  if (!fs.existsSync(QUEUE_FILE)) {
    console.log('No queue file found. Nothing to adjudicate.');
    process.exit(0);
  }

  const queue = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf-8'));

  if (!queue.reviews || queue.reviews.length === 0) {
    console.log('Queue is empty. Nothing to adjudicate.');
    process.exit(0);
  }

  console.log(`Found ${queue.reviews.length} flagged review(s) in queue.\n`);

  // Load shows for title, category and canonical venue lookup
  const showsData = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf-8'));
  const showTitleMap = {};
  const showCategoryMap = {};
  const showVenueMap = {};
  for (const show of showsData.shows) {
    showTitleMap[show.id] = show.title;
    showCategoryMap[show.id] = show.category || 'broadway';
    showVenueMap[show.id] = show.venue;
  }

  // Process each flagged review
  const results = {
    resolved: 0,
    skipped: 0,
    autoAccepted: 0,
    autoAcceptRefused: 0,
    errors: 0,
    missingFile: 0,
  };
  const changedFiles = [];

  for (const review of queue.reviews) {
    const label = `${review.showId} / ${review.outletId}--${review.criticName || 'unknown'}`;
    console.log(`\n--- ${label}`);

    // Find source file
    const filePath = findSourceFile(review);
    if (!filePath) {
      console.log('  ⚠️  Source file not found — skipping');
      results.missingFile++;
      continue;
    }

    // Load source data
    let sourceData;
    try {
      sourceData = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    } catch (err) {
      console.log(`  ⚠️  Failed to parse source file: ${err.message}`);
      results.errors++;
      continue;
    }

    // Skip if already has humanReviewScore (resolved outside this script)
    if (sourceData.humanReviewScore && sourceData.humanReviewScore >= 1) {
      console.log(`  ⏭️  Already has humanReviewScore (${sourceData.humanReviewScore}) — skipping`);
      results.skipped++;
      continue;
    }

    // Skip if already resolved as wrongProduction or verified clean
    // BRO-9400: an earlier "legitimate" contamination verdict written before the allow flag existed left the review
    // excluded by the fullText tour/film guard forever (motown-the-musical-2016/nbcny). Give it the flag the guard reads.
    const priorKind = contaminationKindForQueueReason(review.reason);
    // Tour only: tourCheckVerified does not say which signal it judged, so it never waives a film signal (ship-check).
    if (sourceData.wrongProduction !== true && sourceData.tourCheckVerified === 'false-positive' && priorKind === 'tour'
      && !(priorKind === 'tour' ? sourceData.allowTourSignal : sourceData.allowFilmSignal)) {
      console.log('  ✅ Earlier verdict said legitimate; setting the allow flag it was missing');
      if (!DRY_RUN) {
        applyContaminationAllow(sourceData, priorKind,
          `adjudicate-review-queue ${new Date().toISOString().slice(0, 10)}: earlier verdict ${sourceData.tourCheckNote ? String(sourceData.tourCheckNote).slice(0, 160) : 'false-positive'}`);
        safeWriteReview(filePath, sourceData); // guarded write (review-write-safety)
        changedFiles.push(filePath);
      }
      results.resolved++;
      continue;
    }
    if (sourceData.wrongProduction === true || sourceData.tourCheckVerified) {
      console.log(`  ⏭️  Already resolved (wrongProduction=${sourceData.wrongProduction}, tourCheckVerified=${sourceData.tourCheckVerified}) — skipping`);
      results.skipped++;
      continue;
    }

    // Contamination flags need a different adjudication approach:
    // For tour/film/TV flags, determine if the review matches the show's production,
    // not score it. Use Claude to make a binary decision.
    if (review.reason === 'possible-tour-fulltext' || review.reason === 'possible-film-tv-fulltext') {
      const showCategory = showCategoryMap[review.showId] || 'broadway';
      const { expectedType, wrongTypes, contextNote } = adjudicationExpectation(showCategory, showVenueMap[review.showId]);
      if (DRY_RUN) {
        console.log(`  [DRY RUN] Would adjudicate contamination flag: ${review.reason}`);
        console.log(`  Expected production: ${expectedType}`);
        console.log(`  Wrong productions: ${wrongTypes}`);
        console.log(`  Context: ${contextNote}`);
        results.skipped++;
        continue;
      }

      // Every excerpt field, so a West-End-only row is adjudicated too (was dtli/bww only).
      const text = sourceData.fullText || getExcerpts(sourceData).join('\n\n');
      if (!text || text.length < 50) {
        console.log(`  ⚠️  No text to adjudicate contamination — skipping`);
        results.skipped++;
        continue;
      }

      try {
        const contaminationPrompt = `You are a theater review classifier. Determine if this review is about a **${expectedType}** production or a NON-${expectedType.toUpperCase()} production (${wrongTypes}).

**Show:** ${sourceData.showId}
**Expected production type:** ${expectedType}
**Outlet:** ${sourceData.outlet || review.outletId}
**Flag reason:** ${review.reason} — ${review.detail || ''}

**Review text (first 1500 chars):**
${text.slice(0, 1500)}

${contextNote}

Respond with ONLY this JSON (no markdown fences):
{
  "verdict": "correct-market" or "wrong-market",
  "confidence": "high" or "medium" or "low",
  "reasoning": "1-2 sentence explanation",
  "productionType": "broadway" or "off-broadway" or "west-end" or "national-tour" or "regional" or "pre-broadway" or "film-tv" or "other"
}`;
        let resp;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const message = await anthropic.messages.create({
              model: ADJUDICATE_SONNET,
              max_tokens: 300,
              temperature: 0.2,
              messages: [{ role: 'user', content: contaminationPrompt }],
            });
            resp = message.content[0].text;
            break;
          } catch (apiErr) {
            const isRetryable = apiErr.status === 429 || apiErr.status >= 500 ||
              apiErr.message?.includes('overloaded') || apiErr.message?.includes('ECONNRESET');
            if (isRetryable && attempt < 2) {
              console.log(`    API error (${apiErr.status || apiErr.message}), retrying in ${(attempt + 1) * 5}s...`);
              await new Promise(r => setTimeout(r, (attempt + 1) * 5000));
              continue;
            }
            throw apiErr;
          }
        }
        if (!resp) throw new Error('All retry attempts failed');

        const result = JSON.parse(resp);

        // Normalize verdict from both old and new format
        const isWrongMarket = result.verdict === 'wrong-market' || result.verdict === 'not-broadway';
        if (result.confidence === 'high' || result.confidence === 'medium') {
          if (isWrongMarket) {
            // Honor manual clears — don't re-flag a human-verified review.
            if (laneBypasses(sourceData, 'wrongProduction')) {
              console.log(`  ⏭️  Skipping wrongProduction set — opening-night lane review`);
              results.skipped++;
              continue;
            }
            // BRO-9400: a person already ruled this review is the right production (manual clear). Skipping left it
            // excluded by the tour/film text guard with nothing ever deciding it (4 rows, weeks). Their earlier
            // ruling settles it: set the allow flag the guard reads instead of waiting for someone.
            // Only a person's own ruling counts (humanClearsWrongProduction / wrongProductionManualClear), never the
            // allowCrossMarket or override carve-outs shouldSkipWrongProductionAudit also accepts (second-opinion).
            const personCleared = humanClearsWrongProduction(sourceData) || sourceData.wrongProductionManualClear === true;
            if (!personCleared && shouldSkipWrongProductionAudit(sourceData)) {
              console.log(`  ⏭️  Skipping wrongProduction set — carve-out (not a person's ruling) holds it`);
              results.skipped++;
              continue;
            }
            if (personCleared) {
              console.log(`  ✅ Earlier manual clear says this production; setting the allow flag (model said ${result.verdict})`);
              sourceData.tourCheckVerified = 'false-positive';
              sourceData.tourCheckNote = `Kept by an earlier manual wrong-production clear; adjudicator said ${result.verdict}: ${String(result.reasoning || '').slice(0, 160)}`;
              applyContaminationAllow(sourceData, contaminationKindForQueueReason(review.reason),
                `adjudicate-review-queue ${new Date().toISOString().slice(0, 10)}: ${sourceData.tourCheckNote}`);
              safeWriteReview(filePath, sourceData); // guarded write (review-write-safety)
              changedFiles.push(filePath);
              results.resolved++;
              continue;
            }
            // CV-affirms bailout (#651, Heathers zafar-arif FP): when the
            // file's own contentVerification already confirmed — high
            // confidence — that this review IS of the current production
            // (not wrongProduction, not wrongArticle), a Sonnet contamination
            // classifier's "wrong-market" verdict off a 1500-char excerpt is
            // more likely a false positive than CV's full-text pass. Defer
            // to CV instead of overwriting it.
            const cv = sourceData.contentVerification;
            const cvAffirmsProduction = cv && cv.isValid === true && cv.confidence === 'high'
              && cv.wrongProduction !== true && cv.wrongArticle !== true;
            if (cvAffirmsProduction) {
              console.log(`  ⏭️  Skipping wrongProduction set — contentVerification already affirms this production (${cv.verifiedBy}, high confidence)`);
              sourceData.tourCheckVerified = 'false-positive';
              sourceData.tourCheckNote = `Auto-adjudicated wrong-market verdict overridden by CV affirmation: ${cv.reasoning ? cv.reasoning.slice(0, 200) : 'CV isValid=true, high confidence'}`;
              // tourCheckVerified alone is read by nothing: the fullText tour/film
              // guards (review-guards.js explainExclusion, rebuild-all-reviews.js)
              // only stand down for allowTourSignal / allowFilmSignal, so without
              // this the "legit" verdict left the review excluded forever.
              applyContaminationAllow(sourceData,
                contaminationKindForQueueReason(review.reason),
                `adjudicate-review-queue ${new Date().toISOString().slice(0, 10)}: ${sourceData.tourCheckNote}`);
              fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
              console.log(`  ✅ Contamination adjudicated: correct-market (CV override) — ${result.reasoning}`);
              results.resolved++;
              await new Promise(resolve => setTimeout(resolve, 1000));
              continue;
            }
            sourceData.wrongProduction = true;
            sourceData.wrongProductionNote = `${ADJUDICATED_NOTE_PREFIX} ${result.productionType}. ${result.reasoning}`;
            // BRO-2841 follow-up: shouldAutoClearWrongProduction and
            // shouldAutoClearWrongProductionUkDualMarket (the two auto-clear
            // predicates in wrong-production-autoclear.js this card is about)
            // treat wrongProductionReason as the "this was a manual/adjudicated
            // call, don't auto-clear it" signal — but until now this was the
            // only writer of a high-confidence contamination verdict that set
            // wrongProductionNote WITHOUT also setting wrongProductionReason,
            // leaving both predicates unprotected. Setting it here fixes both
            // through the field they already check, rather than adding a
            // field-specific exemption to each one as they accrete.
            sourceData.wrongProductionReason = `contamination-adjudicated: ${result.productionType}`;
            // BRO-3092: re-flagging OVERRULES any earlier auto-clear, so its
            // breadcrumb must be retracted in the same write. Leaving it
            // standing produces the wrongProduction + wrongProductionAutoCleared
            // self-contradiction #1020 exists to catch — and because
            // wrongProductionAutoCleared is in PROTECTED_FIELDS, only the
            // clearBreadcrumbRetracted stamp this helper writes lets the
            // deletion survive push-review-texts' restore. Uses the canonical
            // invalidateWrongProductionAutoClear() whose own docstring says
            // every `wrongProduction = true` writer should call it — a second
            // helper doing the same job here would drift from its
            // freshness/liveness semantics (BRO-2708). the-car-man-west-end-
            // 2026/north-west-end--natalia-prucnal.json (a Sheffield Lyceum tour
            // review adjudicated national-tour after the rebuild had auto-cleared
            // it on registry region 'london') sat undrained here and failed the
            // drain acceptance test on main.
            invalidateWrongProductionAutoClear(sourceData);
          } else {
            sourceData.tourCheckVerified = 'false-positive';
            sourceData.tourCheckNote = `Auto-adjudicated: legitimate ${expectedType} review. ${result.reasoning}`;
            // Same as the CV-override branch above: set the flag the guards read.
            applyContaminationAllow(sourceData,
              contaminationKindForQueueReason(review.reason),
              `adjudicate-review-queue ${new Date().toISOString().slice(0, 10)}: ${sourceData.tourCheckNote}`);
          }
          fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
          console.log(`  ✅ Contamination adjudicated: ${result.verdict} (${result.confidence}) — ${result.reasoning}`);
          results.resolved++;
        } else {
          sourceData.adjudicationAttempts = (sourceData.adjudicationAttempts || 0) + 1;
          fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
          console.log(`  ❓ Low confidence — attempt ${sourceData.adjudicationAttempts}, skipping`);
          results.skipped++;
        }
      } catch (err) {
        console.log(`  ⚠️  Contamination adjudication failed: ${err.message}`);
        results.errors++;
      }

      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }

    const notScoreable = whyNotScoreable(review, sourceData);
    if (notScoreable) {
      console.log(`  ⏭️  Not a scoring question (${notScoreable}); no score written`);
      results.skipped++;
      continue;
    }

    const attempts = sourceData.adjudicationAttempts || 0;

    // Check max attempts — auto-accept LLM score
    // NOTE: Do NOT use humanReviewScore here — that's reserved for actual human overrides.
    // Using it makes the LLM score permanent and blocks future rescoring.
    if (attempts >= MAX_ADJUDICATION_ATTEMPTS) {
      // The file's own score only: a queue entry left over from before a rescore can be stale (BRO-4839 review).
      const llmScore = modelScoreOnFile(sourceData);
      if (llmScore === null) {
        console.log('  ⏭️  Max attempts reached but no model score exists to keep; leaving it for the scorer, which picks up any review without one');
        results.skipped++;
        continue;
      }
      // BRO-4839: never auto-accept a score outside the critic's own star/grade band (a printed 2/5 published as 91).
      // Send it back for a band-anchored rescore instead of leaving an override that beats the star at rebuild.
      const outcome = autoAcceptOutcome(sourceData, llmScore);
      // BRO-9400: a rating dispute the model vote already settled (settle-rating-disputes.js) is not blocked again: the
      // voted rating stands and the rebuild ranks it over an out-of-band LLM score. A score now inside the band (say
      // after the re-score a correction queued) is still accepted below.
      if (outcome.action !== 'accept' && require('./lib/rating-vote-settlement').ratingVoteSettled(sourceData)) {
        console.log(`  ✅ Rating dispute already settled by model vote (${sourceData.ratingVoteSettlement.result}); leaving it`);
        results.skipped++;
        continue;
      }
      if (outcome.action !== 'accept') {
        // adjudicationAttempts survives a rescore, so a file the scorer keeps placing outside its band would come back
        // here daily and be re-queued (and re-paid for) forever: autoAcceptOutcome blocks it after a few refusals.
        const giveUp = outcome.action === 'block';
        console.log(`  🛑 Max attempts reached (${attempts}) but LLM score ${llmScore} is outside the critic's rating (${outcome.violation.detail}) — ${giveUp ? `refused ${outcome.refusals - 1}x already, handing it to the rating vote (settle-rating-disputes.js)` : 'queueing a band-anchored rescore, not auto-accepting'}`);
        if (!DRY_RUN) {
          sourceData.autoAcceptRefusals = outcome.refusals;
          if (giveUp) {
            sourceData.needsRescore = false;
            delete sourceData.rescoreFlaggedAt; // BRO-117: the stamp retires with its flag
            sourceData.autoAcceptBlocked = `LLM score ${llmScore} stays outside the critic's rating (${outcome.violation.detail}) after ${outcome.refusals - 1} band-anchored rescores; the rating vote settles it (settle-rating-disputes.js)`;
          } else {
            markRescoreNeeded(sourceData, 'auto-accept-outside-star-band', undefined, { requeue: true });
          }
          sourceData.adjudicationAttempts = attempts;
          fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
          changedFiles.push(filePath);
        }
        results.autoAcceptRefused++;
        continue;
      }
      console.log(`  🔄 Max attempts reached (${attempts}) — auto-accepting LLM score: ${llmScore}`);

      if (!DRY_RUN) {
        sourceData.adjudicatedScore = llmScore;
        sourceData.adjudicationNote = `Auto-accepted after ${MAX_ADJUDICATION_ATTEMPTS} uncertain adjudications - LLM original score retained`;
        sourceData.humanReviewAt = new Date().toISOString();
        sourceData.adjudicationAttempts = attempts;

        fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
        changedFiles.push(filePath);
      }

      results.autoAccepted++;
      continue;
    }

    // Call Claude for adjudication
    const showTitle = showTitleMap[review.showId] || review.showId;
    let result;

    try {
      result = await adjudicateReview(review, sourceData, showTitle);
    } catch (err) {
      console.log(`  ❌ API error: ${err.message}`);
      // Don't increment adjudicationAttempts on API errors (transient failure)
      results.errors++;
      continue;
    }

    if (!result) {
      console.log('  ❌ Failed to parse Claude response');
      results.errors++;
      continue;
    }

    console.log(`  Claude says: ${result.bucket} (${result.score}), confidence: ${result.confidence}, sided with: ${result.sidedWith || 'N/A'}`);
    console.log(`  Reasoning: ${result.reasoning || 'N/A'}`);

    // Build attempt record
    const attemptRecord = {
      timestamp: new Date().toISOString(),
      bucket: result.bucket,
      score: result.score,
      confidence: result.confidence,
      sidedWith: result.sidedWith || null,
      reasoning: result.reasoning || null,
    };

    if (result.confidence === 'high' || result.confidence === 'medium') {
      // Confident — write adjudicated score
      // NOTE: Use adjudicatedScore, NOT humanReviewScore. humanReviewScore is reserved
      // for actual human overrides. Using it here makes LLM scores permanent and blocks
      // future rescoring and manual corrections.
      console.log(`  ✅ Confident adjudication — writing adjudicatedScore: ${result.score}`);

      if (!DRY_RUN) {
        sourceData.adjudicatedScore = result.score;
        sourceData.adjudicationNote = `Auto-adjudicated (${result.confidence} confidence, sided with ${result.sidedWith || 'analysis'}): ${result.reasoning || ''}`.trim();
        sourceData.adjudicationPreviousScore = review.llmScore || (sourceData.llmScore && sourceData.llmScore.score) || null;
        sourceData.humanReviewAt = new Date().toISOString();
        sourceData.adjudicationAttempts = attempts + 1;
        sourceData.adjudicationHistory = [
          ...(sourceData.adjudicationHistory || []),
          attemptRecord,
        ];

        fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
        changedFiles.push(filePath);
      }

      results.resolved++;
    } else {
      // Low confidence — skip, increment attempts
      console.log(`  ⏳ Low confidence — skipping (attempt ${attempts + 1}/${MAX_ADJUDICATION_ATTEMPTS})`);

      if (!DRY_RUN) {
        sourceData.adjudicationAttempts = attempts + 1;
        sourceData.adjudicationHistory = [
          ...(sourceData.adjudicationHistory || []),
          attemptRecord,
        ];

        fs.writeFileSync(filePath, JSON.stringify(sourceData, null, 2) + '\n');
        changedFiles.push(filePath);
      }

      results.skipped++;
    }

    // Rate limiting — 1 second between API calls
    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  // Summary
  console.log('\n\n=== ADJUDICATION SUMMARY ===\n');
  console.log(`  Resolved (confident):  ${results.resolved}`);
  console.log(`  Skipped (low conf):    ${results.skipped}`);
  console.log(`  Auto-accepted (max):   ${results.autoAccepted}`);
  console.log(`  Auto-accept refused (outside star band, sent to rescore): ${results.autoAcceptRefused}`);
  console.log(`  Missing source file:   ${results.missingFile}`);
  console.log(`  Errors:                ${results.errors}`);
  console.log(`  Files changed:         ${changedFiles.length}`);

  if (DRY_RUN) {
    console.log('\n  DRY RUN — no files were modified');
  }

  // Write summary for GitHub Actions
  if (process.env.GITHUB_STEP_SUMMARY) {
    const summary = [
      '## Review Queue Adjudication Results',
      '',
      `| Metric | Count |`,
      `|--------|-------|`,
      `| Resolved (confident) | ${results.resolved} |`,
      `| Skipped (low confidence) | ${results.skipped} |`,
      `| Auto-accepted (max attempts) | ${results.autoAccepted} |`,
      `| Auto-accept refused (outside star band) | ${results.autoAcceptRefused} |`,
      `| Missing source file | ${results.missingFile} |`,
      `| Errors | ${results.errors} |`,
      `| Files changed | ${changedFiles.length} |`,
      '',
      DRY_RUN ? '*Dry run — no files modified*' : '',
    ].join('\n');

    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  }

  // Return changed count for CI use
  console.log(`\n::set-output name=changed_count::${changedFiles.length}`);
}

main().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
