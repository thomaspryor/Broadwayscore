#!/usr/bin/env node
/**
 * Detect Cross-Outlet Duplicate Reviews
 *
 * Complements detect-syndicated-duplicates.js (same critic, different outlets)
 * with THREE additional detection layers:
 *
 *   Layer 1: Cross-outlet content fingerprinting
 *     Same text at different outlets (regardless of credited critic).
 *     Catches AP/wire service syndication, scraped duplicates, re-attributed content.
 *
 *   Layer 2: Excerpt-based similarity
 *     When fullText is unavailable, compares aggregator excerpts across outlets.
 *     Catches duplicate reviews that only have excerpt data.
 *
 *   Layer 3: LLM confirmation for borderline cases
 *     Gemini Flash confirms whether two texts are the same review.
 *
 * Usage:
 *   node scripts/detect-cross-outlet-duplicates.js [options]
 *
 * Options:
 *   --dry-run         Report only, don't modify files
 *   --show=SLUG       Only process one show
 *   --threshold=N     Similarity threshold 0-100 (default: 40)
 *   --verbose         Extra logging
 *   --report          Generate audit report only (implies --dry-run)
 *   --skip-llm        Skip LLM confirmation
 *   --no-verdict-cache  Re-ask pairs already judged by the LLM (BRO-7536)
 *
 * LLM pair verdicts are remembered in the report (llmPairVerdicts), keyed by
 * both text hashes (order-independent) plus the prompt version; a judged pair
 * is not asked again until either text or the prompt changes (BRO-7536).
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { listShowDirs } = require('./lib/list-show-dirs');

// --- CLI args ---
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  // BRO-6774: --help used to fall through into a REAL (writing) pass.
  const src = require('fs').readFileSync(__filename, 'utf8');
  const m = src.match(/\/\*\*[\s\S]*?\*\//);
  console.log(m ? m[0] : 'Usage: node scripts/detect-cross-outlet-duplicates.js [--dry-run] [--show=SLUG]');
  process.exit(0);
}
const DRY_RUN = args.includes('--dry-run') || args.includes('--report');
const REPORT = args.includes('--report');
const VERBOSE = args.includes('--verbose');
const SKIP_LLM = args.includes('--skip-llm');
const SHOW_FILTER = (args.find(a => a.startsWith('--show=')) || '').split('=')[1] || '';
const THRESHOLD = parseInt((args.find(a => a.startsWith('--threshold=')) || '').split('=')[1]) || 40;
const NO_VERDICT_CACHE = args.includes('--no-verdict-cache');

// Env overrides are for tests over synthetic fixtures (scripts/tests/*-verdict-cache.test.mjs).
const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '../data/review-texts');
const AUDIT_DIR = process.env.CROSS_OUTLET_AUDIT_DIR || path.join(__dirname, '../data/audit');
const REPORT_PATH = path.join(AUDIT_DIR, 'cross-outlet-duplicates.json');
const verdictCache = require('./lib/llm-verdict-cache');

// Outlet tier lookup — reads from outlet-registry.json (source of truth)
const { getTier } = require('./lib/outlet-tiers');
const { portalRank } = require('./lib/syndication-pairs');
const { GEMINI_FLASH } = require('./lib/models');
const { crossOutletPointer, skipAsAlreadyFlagged, excludeFromCrossOutletCompare } = require('./lib/cross-outlet-pointer');
const { wouldCloseCrossOutletCycle } = require('./lib/cross-outlet-cycle');
// BRO-6759: two DIFFERENT named critics are only hidden on verified evidence.
const { classifyCrossOutletPair } = require('./lib/cross-outlet-pair-policy');

// ============================================================
// Text Processing
// ============================================================

/**
 * DJB2 hash of normalized text (first N chars).
 * Same algorithm as content-quality.js for consistency.
 */
function contentFingerprint(text, charLimit = 500) {
  if (!text || text.length < 50) return null;
  const normalized = text.toLowerCase().replace(/[^a-z0-9]/g, '').substring(0, charLimit);
  if (normalized.length < 30) return null;
  let hash = 5381;
  for (let i = 0; i < normalized.length; i++) {
    hash = ((hash << 5) + hash + normalized.charCodeAt(i)) & 0x7fffffff;
  }
  return hash.toString(16);
}

/**
 * Word trigram Jaccard similarity (same as detect-syndicated-duplicates.js).
 */
function trigramSimilarity(text1, text2) {
  if (!text1 || !text2) return 0;
  const words1 = text1.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 2);
  const words2 = text2.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(w => w.length > 2);
  if (words1.length < 5 || words2.length < 5) return 0; // Lower threshold for excerpts

  const trigrams1 = new Set();
  const trigrams2 = new Set();
  for (let i = 0; i < words1.length - 2; i++) trigrams1.add(words1.slice(i, i + 3).join(' '));
  for (let i = 0; i < words2.length - 2; i++) trigrams2.add(words2.slice(i, i + 3).join(' '));

  let intersection = 0;
  for (const t of trigrams1) if (trigrams2.has(t)) intersection++;
  const union = trigrams1.size + trigrams2.size - intersection;
  return union === 0 ? 0 : Math.round(100 * intersection / union);
}

const { getBestText, resolveFingerprintGroup, excerptCopySide, defaultKeeperIncludable } = require('./lib/cross-outlet-group');
const { geminiThinkingOff } = require('./lib/llm-batch.js'); // 2.x: thinkingBudget 0, 3.x: thinkingLevel minimal (BRO-7511)

// ============================================================
// LLM Confirmation (Layer 3)
// ============================================================

let llmOverride = null; // tests only (_setLLMForTest)
function callGemini(prompt) {
  if (llmOverride) return Promise.resolve().then(() => llmOverride(prompt));
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not set');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${apiKey}`;

  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 30, thinkingConfig: geminiThinkingOff(GEMINI_FLASH) }
    });

    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(data);
            const text = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
            resolve(text);
          } catch (e) { reject(new Error(`Parse error: ${e.message}`)); }
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Gemini timeout')); });
    req.write(body);
    req.end();
  });
}

function buildDuplicatePrompt(text1, text2, outlet1, outlet2) {
  const snippet1 = text1.substring(0, 500);
  const snippet2 = text2.substring(0, 500);
  return `Are these two texts from the same theater review (possibly syndicated across outlets)?

Text 1 (${outlet1}): "${snippet1}"

Text 2 (${outlet2}): "${snippet2}"

Answer YES (same review) or NO (different reviews).`;
}

// BRO-7536: a stored pair verdict is reused only under this prompt version.
const DUPLICATE_PROMPT_VERSION = verdictCache.promptVersionFor(buildDuplicatePrompt('<A>', '<B>', '<OA>', '<OB>'), 1);

/** Hash of what the LLM sees for one side of a pair (the 500-char snippet and the outlet name). */
function pairSideHash(review) {
  return verdictCache.judgedInputHash(String(review.text || '').substring(0, 500), review.outlet || '');
}

function loadPairVerdictStore() {
  try {
    const prior = JSON.parse(fs.readFileSync(REPORT_PATH, 'utf8'));
    return (prior && prior.llmPairVerdicts && typeof prior.llmPairVerdicts === 'object') ? prior.llmPairVerdicts : {};
  } catch { return {}; }
}

async function llmConfirmDuplicate(text1, text2, outlet1, outlet2) {
  const prompt = buildDuplicatePrompt(text1, text2, outlet1, outlet2);
  try {
    const response = await callGemini(prompt);
    const clean = response.trim().replace(/[^a-zA-Z]/g, '').toLowerCase();
    if (clean.startsWith('yes')) return true;
    if (clean.startsWith('no')) return false;
    return null;
  } catch {
    return null;
  }
}

// ============================================================
// Main Detection
// ============================================================

async function main() {
  console.log('=== Detect Cross-Outlet Duplicate Reviews ===');
  console.log(`Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'} | Threshold: ${THRESHOLD}% | LLM: ${SKIP_LLM ? 'OFF' : 'ON'}`);
  if (SHOW_FILTER) console.log(`Show filter: ${SHOW_FILTER}`);
  console.log('');

  const shows = listShowDirs(REVIEW_TEXTS_DIR, { skipHolding: true })
    .filter(d => !SHOW_FILTER || d === SHOW_FILTER);

  const stats = {
    showsScanned: 0,
    reviewsScanned: 0,
    fingerprintMatches: 0,
    similarityMatches: 0,
    llmConfirmed: 0,
    llmRejected: 0,
    alreadyFlagged: 0,
    newDuplicates: 0,
  };
  const duplicates = [];
  // BRO-5348: pairs where one row points at the other outlet's file. Reported
  // for a human or a byline check, never auto-flagged.
  const pointerPairs = [];
  // BRO-6759: matching text under two different named critics with no verified
  // link. One file may hold the other's text. Reported, never flagged.
  const wrongTextCandidates = [];
  // BRO-7536: LLM pair verdicts survive across runs (stored in the report).
  let pairVerdicts = loadPairVerdictStore();
  const touchedPairKeys = new Set();
  stats.llmCalls = 0;
  stats.llmCached = 0;

  for (const showId of shows) {
    const showDir = path.join(REVIEW_TEXTS_DIR, showId);
    const files = fs.readdirSync(showDir)
      .filter(f => isReviewTextFile(f));

    if (files.length < 2) continue;
    stats.showsScanned++;

    // Load all reviews for this show
    const reviews = [];
    for (const file of files) {
      try {
        const data = JSON.parse(fs.readFileSync(path.join(showDir, file), 'utf8'));
        // Skip already-rejected reviews
        if (data.rejectionReason) continue;
        // A roundup quotes many outlets; never pair it (BRO-6742).
        if (excludeFromCrossOutletCompare(data)) continue;
        // Skip reviews without any text
        const { text, source } = getBestText(data);
        if (!text || text.length < 50) continue;
        // Skip already-flagged syndicated duplicates and same-outlet pointers.
        // A pointer to ANOTHER outlet's file is compared (BRO-5348): the
        // target can be a misfetch that holds this row's text.
        const readSibling = (f) => { try { return JSON.parse(fs.readFileSync(path.join(showDir, f), 'utf8')); } catch { return null; } };
        if (skipAsAlreadyFlagged(data, file, readSibling)) {
          stats.alreadyFlagged++;
          continue;
        }
        const pointerAcross = crossOutletPointer(data, file, readSibling);

        reviews.push({
          file,
          outletId: data.outletId || file.split('--')[0],
          outlet: data.outlet || data.outletId || '',
          criticName: data.criticName || '',
          hasUrl: Boolean(data.url),
          text,
          textSource: source,
          fingerprint: contentFingerprint(text),
          score: data.llmScore?.score || data.assignedScore || null,
          pointerAcross: pointerAcross ? pointerAcross.target : null,
          // BRO-7903: excerpt-containment probes. The keeper check is the shared conservative default (the rebuild adds isIncludableForRebuild on top; its stale-flag handling covers the rest).
          keeperIncludable: defaultKeeperIncludable(data),
          humanCleared: typeof data.crossOutletDuplicate === 'boolean' || Boolean(data.crossOutletClearReason),
        });
        stats.reviewsScanned++;
      } catch { /* skip corrupt */ }
    }

    // --- Layer 1: Cross-outlet fingerprint matching ---
    const fingerprintGroups = {};
    for (const review of reviews) {
      if (!review.fingerprint) continue;
      if (!fingerprintGroups[review.fingerprint]) fingerprintGroups[review.fingerprint] = [];
      fingerprintGroups[review.fingerprint].push(review);
    }

    for (const [fp, group] of Object.entries(fingerprintGroups)) {
      if (group.length < 2) continue;
      // Filter to cross-outlet only (same outlet handled by content-quality.js)
      const outlets = new Set(group.map(r => r.outletId));
      if (outlets.size < 2) continue;

      stats.fingerprintMatches++;

      // Choose primary: higher tier, more text, then alphabetical
      // BRO-7416: an aggregator portal never outranks the publisher's own file at equal tier (it carries no real byline).
      group.sort((a, b) => getTier(a.outletId) - getTier(b.outletId) || portalRank(a.outletId) - portalRank(b.outletId) || b.text.length - a.text.length);
      // Rows pointing at another outlet's file are reported, never a primary or
      // a flagged copy (BRO-5348); the rest still dedupe among themselves.
      for (const p of group.filter(r => r.pointerAcross)) {
        // Name the pointer's own target when it is in the group, else another outlet's row.
        const other = group.find(r => r.file === p.pointerAcross) || group.find(r => r !== p && r.outletId !== p.outletId) || group.find(r => r !== p);
        pointerPairs.push({ showId, method: 'fingerprint', files: [p.file, other.file], outlets: [p.outlet, other.outlet], critics: [p.criticName, other.criticName] });
      }
      const plain = group.filter(r => !r.pointerAcross);
      const resolved = resolveFingerprintGroup(plain, (a, b) => classifyCrossOutletPair(a, b, { similarity: 100 }));
      for (const { keep, copy, verdict } of resolved.review) {
        wrongTextCandidates.push({ showId, method: 'fingerprint', similarity: 100, reason: verdict.reason, files: [keep.file, copy.file], outlets: [keep.outlet, copy.outlet], critics: [keep.criticName, copy.criticName] });
      }
      for (const { keep, copy } of resolved.pairs) {
        duplicates.push({
          showId,
          method: 'fingerprint',
          similarity: 100,
          primaryFile: keep.file,
          primaryOutlet: keep.outlet,
          primaryCritic: keep.criticName,
          secondaryFile: copy.file,
          secondaryOutlet: copy.outlet,
          secondaryCritic: copy.criticName,
          primaryScore: keep.score,
          secondaryScore: copy.score,
          scoreDiff: Math.abs((keep.score || 0) - (copy.score || 0)),
          textSource: copy.textSource,
        });
      }
    }

    // --- Layer 2: Cross-outlet similarity matching ---
    // Only compare reviews from DIFFERENT outlets (and different critics)
    for (let i = 0; i < reviews.length; i++) {
      for (let j = i + 1; j < reviews.length; j++) {
        const r1 = reviews[i];
        const r2 = reviews[j];

        // Skip same outlet (handled by existing dedup)
        if (r1.outletId === r2.outletId) continue;
        // Skip same critic (handled by detect-syndicated-duplicates.js)
        if (r1.criticName && r2.criticName &&
            r1.criticName.toLowerCase() === r2.criticName.toLowerCase()) continue;
        // Skip if already caught by fingerprint
        if (r1.fingerprint && r1.fingerprint === r2.fingerprint) continue;

        // BRO-7663: an excerpt-only row whose quote sits inside another outlet's
        // fullText is that review re-filed under the wrong outlet (Jaccard misses it).
        const contained = excerptCopySide(r1, r2);
        // BRO-7903: a keeper the rebuild drops (wrongProduction/wrongShow/wrongUrl/invalid)
        // never absorbs a quote; hiding the quote would lose the review entirely.
        if (contained && !(contained.copy === 'a' ? r2 : r1).keeperIncludable) continue;
        // A quote a person cleared is never re-flagged (same rule as the rebuild's excerptContainmentFlags).
        if (contained && (contained.copy === 'a' ? r1 : r2).humanCleared) continue;
        const sim = contained ? 100 : trigramSimilarity(r1.text, r2.text);
        if (sim < THRESHOLD) continue;

        stats.similarityMatches++;

        // BRO-6759: different named critics need verified evidence before either file is hidden.
        const verdict = classifyCrossOutletPair(r1, r2, { similarity: sim });
        if (verdict.action === 'review') {
          wrongTextCandidates.push({ showId, method: 'similarity', similarity: sim, reason: verdict.reason, files: [r1.file, r2.file], outlets: [r1.outlet, r2.outlet], critics: [r1.criticName, r2.criticName] });
          continue;
        }

        // Layer 3: LLM confirmation for borderline (40-70% similarity)
        let llmResult = null;
        if (!SKIP_LLM && sim < 70) {
          const h1 = pairSideHash(r1);
          const h2 = pairSideHash(r2);
          touchedPairKeys.add(verdictCache.pairKey(h1, h2));
          llmResult = verdictCache.lookupPairVerdict(pairVerdicts, h1, h2, DUPLICATE_PROMPT_VERSION, { overwrite: NO_VERDICT_CACHE });
          if (llmResult !== null) {
            stats.llmCached++;
          } else {
            llmResult = await llmConfirmDuplicate(r1.text, r2.text, r1.outlet, r2.outlet);
            stats.llmCalls++;
            // null (error / unclear reply) is not recorded, so it is retried next run.
            verdictCache.recordPairVerdict(pairVerdicts, h1, h2, { verdict: llmResult, promptVersion: DUPLICATE_PROMPT_VERSION, showId, files: [r1.file, r2.file] });
          }
          if (llmResult === true) {
            stats.llmConfirmed++;
          } else if (llmResult === false) {
            stats.llmRejected++;
            if (VERBOSE) console.log(`  LLM rejected: ${showId}/${r1.file} vs ${r2.file} (sim ${sim}%)`);
            continue; // LLM says different reviews
          }
        }

        // Choose primary
        const primaryIdx = getTier(r1.outletId) < getTier(r2.outletId) ? 0 :
                          getTier(r1.outletId) > getTier(r2.outletId) ? 1 :
                          portalRank(r1.outletId) !== portalRank(r2.outletId) ? (portalRank(r1.outletId) < portalRank(r2.outletId) ? 0 : 1) :
                          r1.text.length >= r2.text.length ? 0 : 1;
        // The file whose own text names the other outlet is the copy, whatever the tier.
        // A provenance line ("originally published in X") outranks containment: report, never auto-hide (BRO-7663 review).
        if (contained && verdict.copy && verdict.copy !== contained.copy) {
          wrongTextCandidates.push({ showId, method: 'excerpt-containment', similarity: sim, reason: 'containment and provenance disagree on the copy', files: [r1.file, r2.file], outlets: [r1.outlet, r2.outlet], critics: [r1.criticName, r2.criticName] });
          continue;
        }
        const copyIdx = contained ? (contained.copy === 'a' ? 0 : 1)
          : verdict.copy === 'a' ? 0 : verdict.copy === 'b' ? 1 : (primaryIdx === 0 ? 1 : 0);
        const primary = copyIdx === 0 ? r2 : r1;
        const secondary = copyIdx === 0 ? r1 : r2;

        if (primary.pointerAcross || secondary.pointerAcross) {
          pointerPairs.push({ showId, method: 'similarity', similarity: sim, files: [primary.file, secondary.file], outlets: [primary.outlet, secondary.outlet], critics: [primary.criticName, secondary.criticName] });
          continue;
        }
        duplicates.push({
          showId,
          method: contained ? 'excerpt-containment' : llmResult === true ? 'similarity+llm' : 'similarity',
          similarity: sim,
          primaryFile: primary.file,
          primaryOutlet: primary.outlet,
          primaryCritic: primary.criticName,
          secondaryFile: secondary.file,
          secondaryOutlet: secondary.outlet,
          secondaryCritic: secondary.criticName,
          primaryScore: primary.score,
          secondaryScore: secondary.score,
          scoreDiff: Math.abs((primary.score || 0) - (secondary.score || 0)),
          textSource: secondary.textSource,
        });
      }
    }
  }

  // --- Results ---
  console.log('\n=== RESULTS ===');
  console.log(`Wrong-text candidates (not flagged): ${wrongTextCandidates.length}`);
  console.log(`Shows scanned: ${stats.showsScanned}`);
  console.log(`Reviews scanned: ${stats.reviewsScanned}`);
  console.log(`Already flagged: ${stats.alreadyFlagged}`);
  console.log(`Fingerprint matches: ${stats.fingerprintMatches}`);
  console.log(`Similarity matches: ${stats.similarityMatches}`);
  if (!SKIP_LLM) {
    console.log(`LLM confirmed: ${stats.llmConfirmed} | LLM rejected: ${stats.llmRejected}`);
    console.log(`LLM calls: ${stats.llmCalls} | reused stored pair verdicts: ${stats.llmCached}`);
  }
  // A full run drops verdicts for pairs that no longer exist or whose text changed.
  if (!SHOW_FILTER && !SKIP_LLM) pairVerdicts = verdictCache.prunePairStore(pairVerdicts, touchedPairKeys);
  const hasPairVerdicts = Object.keys(pairVerdicts).length > 0;
  console.log(`Total duplicates found: ${duplicates.length}`);
  console.log(`Cross-outlet pointer pairs (report only): ${pointerPairs.length}`);
  for (const p of pointerPairs.slice(0, 50)) {
    console.log(`  ${p.showId}: ${p.files[0]} <-> ${p.files[1]} (${p.method})`);
  }

  if (duplicates.length > 0 || pointerPairs.length > 0 || hasPairVerdicts) {
    // Deduplicate results (same pair might be found by both methods)
    const seen = new Set();
    const unique = duplicates.filter(d => {
      const key = `${d.showId}|${d.primaryFile}|${d.secondaryFile}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    console.log(`\nUnique duplicate pairs: ${unique.length}`);

    // Group by method
    const byMethod = {};
    for (const d of unique) {
      if (!byMethod[d.method]) byMethod[d.method] = [];
      byMethod[d.method].push(d);
    }
    for (const [method, items] of Object.entries(byMethod)) {
      console.log(`  ${method}: ${items.length}`);
    }

    // Show details
    console.log('\n--- Duplicate Pairs ---');
    for (const d of unique.slice(0, 50)) {
      console.log(`\n  ${d.showId}:`);
      console.log(`    Primary: ${d.primaryOutlet} (${d.primaryCritic}) — ${d.primaryFile}`);
      console.log(`    Secondary: ${d.secondaryOutlet} (${d.secondaryCritic}) — ${d.secondaryFile}`);
      console.log(`    Method: ${d.method} | Similarity: ${d.similarity}% | Scores: ${d.primaryScore}/${d.secondaryScore} (diff ${d.scoreDiff})`);
    }

    // Score impact
    const totalDiff = unique.reduce((s, d) => s + d.scoreDiff, 0);
    console.log('\n--- Score Impact ---');
    console.log(`Avg score diff: ${unique.length ? (totalDiff / unique.length).toFixed(1) : 0} pts`);
    console.log(`>5 pt diff: ${unique.filter(d => d.scoreDiff > 5).length}`);
    console.log(`>10 pt diff: ${unique.filter(d => d.scoreDiff > 10).length}`);

    // Write audit report
    if (!fs.existsSync(AUDIT_DIR)) fs.mkdirSync(AUDIT_DIR, { recursive: true });
    const report = {
      _meta: {
        generatedAt: new Date().toISOString(),
        threshold: THRESHOLD,
        showsScanned: stats.showsScanned,
        reviewsScanned: stats.reviewsScanned,
        duplicatesFound: unique.length,
        byMethod,
      },
      duplicates: unique,
      // BRO-5348: one row points at the other outlet's file; for review only.
      crossOutletPointerPairs: pointerPairs,
      // BRO-6759: different named critics, matching text, no verified link.
      wrongTextCandidates,
      // BRO-7536: LLM pair verdicts, keyed by both side hashes (order-independent) + prompt version.
      llmPairVerdicts: pairVerdicts,
    };
    const reportPath = REPORT_PATH;
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`\nAudit report: ${reportPath}`);

    // Apply flags (if not dry-run)
    if (!DRY_RUN) {
      let written = 0;
      for (const d of unique) {
        const filePath = path.join(REVIEW_TEXTS_DIR, d.showId, d.secondaryFile);
        try {
          const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
          if (data.crossOutletDuplicate) continue; // Already flagged
          // BRO-5265: flagged rows stay in the comparison pool, so a flipped
          // primary pick would flag the old primary against its own copy and
          // close a mutual 2-cycle. The pair already has its one flagged copy.
          let primaryData = null;
          try { primaryData = JSON.parse(fs.readFileSync(path.join(REVIEW_TEXTS_DIR, d.showId, d.primaryFile), 'utf8')); } catch { /* missing primary: flag as before */ }
          if (wouldCloseCrossOutletCycle(primaryData, d.showId, d.secondaryFile)) {
            console.log(`  Skipped ${d.showId}/${d.secondaryFile}: ${d.primaryFile} is already flagged as its copy (would close a 2-cycle)`);
            continue;
          }
          data.crossOutletDuplicate = true;
          delete data.crossOutletClearReason; // re-flag supersedes an earlier clear breadcrumb (BRO-3872)
          data.crossOutletPrimaryFile = `${d.showId}/${d.primaryFile}`;
          data.crossOutletSimilarity = d.similarity;
          data.crossOutletMethod = d.method;
          data.crossOutletFlaggedAt = new Date().toISOString();
          fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
          written++;
        } catch (e) {
          console.error(`  Error flagging ${d.showId}/${d.secondaryFile}: ${e.message}`);
        }
      }
      console.log(`\nFiles flagged: ${written}`);
    }
  }

  console.log('\nDone.');
}

module.exports = {
  main,
  DUPLICATE_PROMPT_VERSION,
  pairSideHash,
  _setLLMForTest(fn) { llmOverride = fn; },
};

if (require.main === module) {
  main().catch(console.error);
}
