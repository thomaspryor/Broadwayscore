#!/usr/bin/env node
/**
 * Extract Pull Quotes via LLM
 *
 * Scans review-text files with fullText, asks an LLM to extract the single
 * most quotable sentence, and writes it back as `llmPullQuote` on the source
 * file so the rebuild pipeline picks it up as priority #0 in selectBestExcerpt().
 *
 * Usage:
 *   node scripts/extract-pull-quotes.js [options]
 *
 * Options:
 *   --dry-run          Log what would change without writing files
 *   --limit=N          Process at most N reviews (default: all)
 *   --show=SLUG        Only process reviews from this show
 *   --overwrite        Re-extract even if llmPullQuote already exists, and retry
 *                      reviews stamped as rejected (BRO-7535 failure memory)
 *   --concurrency=N    Parallel LLM calls (default: 10)
 *   --provider=NAME    gemini (default) | openai
 *   --verbose          Extra logging
 *
 * Env:
 *   GEMINI_API_KEY     Required for gemini provider
 *   OPENAI_API_KEY     Required for openai provider
 */
require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const { isReviewTextFile } = require('./lib/review-text-sidecars');
const fs = require('fs');
const path = require('path');
const https = require('https');
const { shouldRejectAsReservation, isContextDependentQuote, isPromoTeaser, isInServiceSection, isBadCandidateLength, llmQuoteHardRejectReason, startsMidClause, expandToSentenceStart, setupSentenceReason, extendThroughPayoff, shortenToEvaluativeSentence, fittingSourceSentences, hasUsableLlmQuote, quoteFromOtherShowPassage, pullQuoteSourceText, snapToSourceSpan, MIN_QUOTE_LENGTH, MAX_QUOTE_LENGTH } = require('./lib/pull-quote-guards');
const { isRefusedQuote } = require('./lib/pull-quote-show-check'); // BRO-10401
const { showTitleForId } = require('./lib/known-show-titles');
const { safeWriteReview } = require('./lib/review-write-guard');
const { listShowDirs } = require('./lib/list-show-dirs');
const { GEMINI_FLASH, GPT4O_MINI } = require('./lib/models');
const { openaiChatBody, geminiThinkingOff } = require('./lib/llm-batch');
const negCache = require('./lib/pull-quote-negative-cache');
const llmGate = require('./lib/pull-quote-llm-gate');
const pickList = require('./lib/pull-quote-pick-list');
const { loadLiveScoreLookup, quoteVerdictStamp, needsRetone } = require('./lib/live-review-score');
// Re-picks per run (BRO-8060). Bounds the cost if a set of re-picks keeps being quarantined by safeWriteReview.
const RETONE_CAP = parseInt(process.env.PULL_QUOTE_RETONE_CAP || '150', 10);

const { hasHelpFlag } = require('./lib/cli-help.js');

const USAGE = `extract-pull-quotes.js — Extract Pull Quotes via LLM.

Usage:
  node scripts/extract-pull-quotes.js [options]
  node scripts/extract-pull-quotes.js --help, -h    print this usage and exit
`;
// --- CLI args ---
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const VERBOSE = args.includes('--verbose');
const OVERWRITE = args.includes('--overwrite');
const LIMIT = parseInt((args.find(a => a.startsWith('--limit=')) || '').split('=')[1]) || 0;
const SHOW_FILTER = (args.find(a => a.startsWith('--show=')) || '').split('=')[1] || '';
const CONCURRENCY = parseInt((args.find(a => a.startsWith('--concurrency=')) || '').split('=')[1]) || 10;
const PROVIDER = (args.find(a => a.startsWith('--provider=')) || '').split('=')[1] || 'gemini';

const REVIEW_TEXTS_DIR = process.env.REVIEW_TEXTS_DIR || path.join(__dirname, '../data/review-texts');
const CHECKPOINT_INTERVAL = 50;

// --- Stats ---
const stats = {
  scanned: 0,
  retoneQueued: 0, // stored quotes re-picked for a changed verdict direction (BRO-8060)
  liveScored: 0, // files whose site score differs from the file score (BRO-8060)
  skipped: 0,
  llmCalls: 0,
  extracted: 0,
  verified: 0,
  notFound: 0,
  errors: 0,
  written: 0,
  tooShort: 0,
  tooLong: 0,
  notInText: 0,
  upgraded: 0,
  reservationRejected: 0,
  reservationRetried: 0,
  stamped: 0,
  priorRejectionSkipped: 0,
  stampQuarantined: 0,
  emptyReplies: 0
};

// ============================================================
// LLM Prompt
// ============================================================
const SYSTEM_PROMPT = `You are a pull quote editor for a Broadway review aggregation website. Given a critic's full review AND that review's overall verdict direction, extract the single most quotable sentence that best captures the critic's verdict on the show.

RULES:
1. Return ONLY the exact sentence from the review — no paraphrasing, no additions, no attribution
2. The sentence must be a COMPLETE grammatical sentence (subject + verb), not a fragment
3. Ideal length: 50-180 characters. Absolute minimum 40, absolute maximum 250
4. The sentence must express the critic's OPINION or JUDGMENT about the show — not plot summary, historical context, cast bios, or production credits
5. Prefer sentences from the MIDDLE or END of the review where critics typically deliver their verdict, not opening scene-setting paragraphs
6. The sentence must make sense WITHOUT the surrounding context — a reader should understand the critic's view from this one sentence alone
7. Choose the most VIVID, memorable phrasing — strong verbs, clear judgment, specific language
8. VERDICT ALIGNMENT — this is the most important rule: the pull quote's tone MUST match the review's overall verdict direction, which is given in the user prompt.
   - POSITIVE review (score ≥ 70): pick a sentence that is clearly an endorsement. NEVER pick a sentence that opens with "But", "Yet", "Still", "Though", "Although", "However", "Despite", or "While" — those almost always introduce a reservation that contradicts a positive verdict. NYT critics especially like to bury a mid-review caveat in a positive review; do not pick it.
   - MIXED review (40-69): prefer the sentence that best captures the critic's hedged position — pick something that conveys both the merit and the limitation if the review actually hedges.
   - NEGATIVE review (< 40): pick the most representative negative verdict. Don't cherry-pick a rare positive aside.
9. If the verdict direction is POSITIVE, the pull quote must feel like a THUMBS-UP when read in isolation. If it starts with a word that introduces a caveat, you have picked the wrong sentence — pick a different one.

AVOID:
- Opening sentences that set the scene ("When the curtain rises on...")
- Sentences about other shows, comparisons to film versions, or historical context
- Sentences that are mostly about a single actor unless the whole review focuses on that performance
- Generic praise/criticism that could apply to any show ("It's worth seeing", "Don't miss it")
- Sentences with parenthetical asides, em-dashes creating subclauses, or other structures that make them hard to read out of context
- Setup sentences whose point arrives in the NEXT sentence: "This is not merely one of the finest productions I have seen." (the next sentence says what it is), or what the publicity "promised" in a pan. If the verdict needs both sentences, return both, exactly as written
- Sentences that point back at something said earlier: "Despite this elaborate choreography, ...", "If only the rest of the production ...", "That makes ...", "This is hardly a problem ...", "Truth be told, though, ...", "the latter", "Even his ..." — a reader of the quote alone cannot tell what "this", "that" or "the rest" refers to
- MOST IMPORTANTLY: on a POSITIVE review, any sentence that starts with But / Yet / Still / Though / Although / However / Despite / While — these are reservation markers and will misrepresent the critic's verdict.

Return ONLY the extracted sentence. Nothing else — no quotes, no attribution, no explanation.
If the review has no suitable quotable sentence (e.g., it's all plot summary or too fragmented), return exactly: NONE`;

// BRO-7535: rejections are remembered per (fullText hash, prompt version).
// Editing SYSTEM_PROMPT changes this, so every stamped review gets one fresh look.
// Everything besides the review that decides the outcome: the system prompt, the
// user-prompt builders, the in-text check, the guard module and the model. A
// change to any of them gives every stamped review one fresh look.
const PROMPT_VERSION = negCache.promptVersionFor([
  SYSTEM_PROMPT,
  buildUserPrompt.toString(),
  describeVerdict.toString(),
  verifyInText.toString(),
  fs.readFileSync(require.resolve('./lib/pull-quote-guards'), 'utf8'),
  fs.readFileSync(require.resolve('./lib/pull-quote-llm-gate'), 'utf8'), // BRO-8334
  fs.readFileSync(require.resolve('./lib/pull-quote-pick-list'), 'utf8'), // BRO-8678
  PROVIDER === 'openai' ? GPT4O_MINI : GEMINI_FLASH,
].join('\n#--\n'));
// Kill switch: PULL_QUOTE_NEGATIVE_CACHE_OFF=1 ignores rejection stamps (still writes them)
// without --overwrite's side effect of re-extracting reviews that already have a quote.
const LLM_GATE_OFF = process.env.PULL_QUOTE_LLM_GATE_OFF === '1';
const NEG_CACHE_OFF = process.env.PULL_QUOTE_NEGATIVE_CACHE_OFF === '1';

function describeVerdict(score) {
  if (score == null || typeof score !== 'number' || Number.isNaN(score)) {
    return 'UNKNOWN (pick the strongest-voiced sentence that captures the critic\'s judgment)';
  }
  if (score >= 85) return `POSITIVE / RAVE (score ${score}/100) — the critic loved it`;
  if (score >= 70) return `POSITIVE (score ${score}/100) — the critic recommends it`;
  if (score >= 40) return `MIXED (score ${score}/100) — the critic has reservations`;
  return `NEGATIVE (score ${score}/100) — the critic does not recommend it`;
}

const MAX_PROMPT_CHARS = 24000;

/**
 * BRO-10401: the model is told WHICH show, and reads the whole article. It used to get only the first and last 2,000
 * characters of a longer one and no show name, so in a column reviewing several shows it quoted whichever came first or
 * last: 376 of the 433 wrong-show quotes live on Dec 31 2026, 67 of them picked from text that never named the show.
 */
function buildUserPrompt(text, score, hint, showTitle) {
  let excerpt = text;
  if (text.length > MAX_PROMPT_CHARS) {
    const at = showTitle ? text.toLowerCase().indexOf(String(showTitle).toLowerCase().replace(/^(?:the|an?) /, '')) : -1;
    const from = Math.min(Math.max(0, at - 2000), text.length - MAX_PROMPT_CHARS);
    excerpt = text.slice(from, from + MAX_PROMPT_CHARS);
  }
  const verdictLine = `Overall verdict direction: ${describeVerdict(score)}`;
  const showLine = showTitle
    ? `The show: "${showTitle}". The article may also review other shows, films or events. The sentence must be about "${showTitle}", so first find the part of the article that covers it, and return NONE if there is none.\n`
    : '';
  const hintLine = hint ? `\nNOTE: ${hint}\n` : '';
  return `${showLine}${verdictLine}\n${hintLine}\nReview text:\n${excerpt}`;
}

// ============================================================
// LLM Providers
// ============================================================
function callGemini(systemPrompt, userPrompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not set');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    contents: [
      { role: 'user', parts: [{ text: systemPrompt + '\n\n---\n\n' + userPrompt }] }
    ],
    // thinkingBudget:0 is REQUIRED for gemini-2.5-flash: thinking tokens count
    // against maxOutputTokens and silently truncate the response. Without it a
    // 300-token budget gets eaten by ~285 thinking tokens, leaving ~3 tokens of
    // visible output → pull quotes cut off mid-sentence ("Hell yeah!", "The show
    // stands as a rip-roaring"). See feedback_gemini_thinking_token_budget.
    generationConfig: { temperature: 0.1, maxOutputTokens: 300, thinkingConfig: geminiThinkingOff(GEMINI_FLASH) }
  });

  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      timeout: 60000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(data);
            const text = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
            resolve(text.trim());
          } catch (e) {
            reject(new Error(`Gemini parse error: ${e.message}`));
          }
        } else if (res.statusCode === 429) {
          reject(new Error('RATE_LIMIT'));
        } else {
          reject(new Error(`Gemini HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('Gemini API request timed out after 60s')); }); // BRO-3838
    req.write(body);
    req.end();
  });
}

function callOpenAI(systemPrompt, userPrompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY not set');

  const body = JSON.stringify(openaiChatBody({
    model: GPT4O_MINI,
    temperature: 0.1,
    maxTokens: 300,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  }));

  return new Promise((resolve, reject) => {
    const req = https.request('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      timeout: 60000,
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(data);
            resolve((json.choices?.[0]?.message?.content || '').trim());
          } catch (e) {
            reject(new Error(`OpenAI parse error: ${e.message}`));
          }
        } else if (res.statusCode === 429) {
          reject(new Error('RATE_LIMIT'));
        } else {
          reject(new Error(`OpenAI HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('OpenAI API request timed out after 60s')); }); // BRO-3838
    req.write(body);
    req.end();
  });
}

let llmOverride = null; // test seam (scripts/tests/extract-pull-quotes-negative-cache.test.mjs)
async function callLLM(systemPrompt, userPrompt, provider) {
  if (llmOverride) return llmOverride(systemPrompt, userPrompt);
  const p = provider || PROVIDER;
  if (p === 'openai') return callOpenAI(systemPrompt, userPrompt);
  return callGemini(systemPrompt, userPrompt);
}

async function callLLMWithRetry(systemPrompt, userPrompt, provider) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await callLLM(systemPrompt, userPrompt, provider);
      stats.llmCalls++;
      return response;
    } catch (e) {
      if (e.message === 'RATE_LIMIT') {
        const wait = (attempt + 1) * 5000;
        if (VERBOSE) console.log(`  Rate limited, waiting ${wait}ms...`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      throw e;
    }
  }
  return null;
}

// ============================================================
// Validation
// ============================================================

/**
 * Verify the extracted quote is an exact substring of the full text.
 * Uses fuzzy matching to handle minor whitespace/punctuation differences.
 */
function verifyInText(quote, fullText) {
  if (!quote || !fullText) return false;

  // Direct substring match
  if (fullText.includes(quote)) return true;

  // Normalize whitespace and try again
  const normQuote = quote.replace(/\s+/g, ' ').trim();
  const normText = fullText.replace(/\s+/g, ' ').trim();
  if (normText.includes(normQuote)) return true;

  // Handle curly/straight quote mismatches
  const straightQuote = normQuote
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, '--')
    .replace(/\u2013/g, '-');
  const straightText = normText
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u2014/g, '--')
    .replace(/\u2013/g, '-');
  if (straightText.includes(straightQuote)) return true;

  // Case-insensitive as last resort
  if (straightText.toLowerCase().includes(straightQuote.toLowerCase())) return true;

  // LLMs close a mid-sentence clause with a terminal period ("...Hair
  // Braiding." where the text continues "...Hair Braiding, which was...").
  // Try again without the trailing punctuation — the words still must match
  // verbatim, only the invented terminal mark is forgiven. (Jaja's/Cititour
  // NOT-IN-TEXT rejections, 2026-07-14.)
  const noTrail = straightQuote.replace(/[.!?…]+$/, '');
  if (noTrail.length > 30 && straightText.toLowerCase().includes(noTrail.toLowerCase())) return true;

  return false;
}

/**
 * Clean up LLM response — strip wrapping quotes, attribution, etc.
 */
function cleanResponse(response) {
  if (!response) return null;
  let cleaned = response.trim();

  // Reject NONE / refusal
  if (cleaned === 'NONE' || cleaned.startsWith('I cannot') || cleaned.startsWith('I apologize')) {
    return null;
  }

  // Strip wrapping quotes (straight or curly)
  if ((cleaned.startsWith('"') || cleaned.startsWith('\u201c')) &&
      (cleaned.endsWith('"') || cleaned.endsWith('\u201d'))) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Strip leading "Quote: " or similar prefixes
  cleaned = cleaned.replace(/^(Quote|Excerpt|Pull quote|Sentence):\s*/i, '');

  // Strip trailing attribution like "— Critic Name" or "- Outlet"
  // REQUIRE whitespace before the dash so hyphenated compounds/names aren't cut:
  // "Toni-Leslie James", "Japanese-Americans", "Night-Time", "twice-Pulitzered"
  // have NO space before the hyphen, so they survive. Real attribution
  // (" \u2014 Ben Brantley", " - Variety") always has a leading space. War Horse
  // 2026-06-07: the old `\s*[-\u2013\u2014]\s*[A-Z][a-z]` cut 100+ quotes mid-word.
  cleaned = cleaned.replace(/\s+(?:[\u2014\u2013]\s*|-\s+)[A-Z][a-z].*$/, '');

  return cleaned || null;
}

// ============================================================
// File scanning
// ============================================================
function scanReviewFiles() {
  const files = [];
  stats.retoneQueued = 0; stats.liveScored = 0;
  const shows = listShowDirs(REVIEW_TEXTS_DIR, { skipHolding: true });
  // BRO-8060: judge each review against the score the site shows (reviews.json),
  // not the file's raw assignedScore. Null when reviews.json is unreadable.
  // reviews.json sits beside review-texts (data/), so a test's temp corpus never reads the real one.
  const liveScoreFor = loadLiveScoreLookup(path.join(REVIEW_TEXTS_DIR, '..', 'reviews.json'));
  if (!liveScoreFor) console.warn('⚠️  reviews.json unavailable: judging on file scores and re-picking no stored quotes');

  for (const show of shows) {
    if (SHOW_FILTER && show !== SHOW_FILTER) continue;
    const showDir = path.join(REVIEW_TEXTS_DIR, show);
    if (!fs.statSync(showDir).isDirectory()) continue;

    for (const file of fs.readdirSync(showDir).filter(f => isReviewTextFile(f))) {
      const filePath = path.join(showDir, file);
      try {
        const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        // Directory name, not data.showId: the rebuild publishes reviews.json rows under the directory.
        const fileScore = typeof data.assignedScore === 'number' ? data.assignedScore : null;
        const score = liveScoreFor ? liveScoreFor(show, data) : fileScore;
        if (score !== fileScore) stats.liveScored++;

        // Skip if no meaningful fullText
        if (!data.fullText || data.fullText.length < 300) { stats.skipped++; continue; }

        // Skip if already has llmPullQuote (unless --overwrite), except a quote
        // picked for a different verdict direction than the site score now
        // gives (BRO-8060: a 4/5-star review judged on a raw 59 got a "mixed" quote).
        // Rules (human quotes, stamp bound to the quote): needsRetone in lib/live-review-score.js.
        let retone = false;
        if (hasUsableLlmQuote(data) && !OVERWRITE) {
          if (!needsRetone(data, score, { liveAvailable: !!liveScoreFor }) || stats.retoneQueued >= RETONE_CAP) { stats.skipped++; continue; }
          retone = true;
        }

        // BRO-7535: already judged and rejected on this exact text and prompt.
        if (negCache.shouldSkipForPriorRejection({ ...data, assignedScore: score }, { promptVersion: PROMPT_VERSION, overwrite: OVERWRITE || NEG_CACHE_OFF })) {
          stats.skipped++; stats.priorRejectionSkipped++; continue;
        }

        // Skip garbage / wrong show / roundup articles
        if (data.wrongProduction || data.wrongShow || data.wrongAttribution || data.duplicateOf ||
            data.isRoundupArticle || data.rejectionReason || data.contentTier === 'invalid') { stats.skipped++; continue; }

        // Skip truncated/incomplete reviews — best quote is likely behind the paywall
        if (data.textStatus === 'truncated' || ['truncated', 'stub', 'excerpt'].includes(data.contentTier)) {
          stats.skipped++;
          continue;
        }

        if (retone) stats.retoneQueued++;
        files.push({ filePath, data, score, retone });
      } catch (e) {
        stats.errors++;
      }
    }
  }

  return files;
}

// BRO-6631: stamp a review whose stored quote is context-dependent and whose
// re-extraction also came back context-dependent, so it is not retried forever.
function markContextChecked(filePath) {
  try {
    const current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    current.llmPullQuoteContextCheckedAt = new Date().toISOString();
    safeWriteReview(filePath, current);
  } catch (e) {
    if (VERBOSE) console.log(`  Context-check stamp failed for ${path.basename(filePath)}: ${e.message}`);
  }
}

// BRO-7535: remember a final rejection so later runs do not re-ask the LLM
// about the same text. judgedText is the fullText the LLM saw: if the file's
// text changed meanwhile, the hash will not match and the review is retried.
function stampRejection(filePath, judgedText, judgedScore, reason) {
  if (DRY_RUN) return;
  try {
    const current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    Object.assign(current, negCache.buildRejectionStamp({ fullText: judgedText, score: judgedScore, reason, promptVersion: PROMPT_VERSION }));
    const result = safeWriteReview(filePath, current);
    if (result && result.wrote === false) {
      stats.stampQuarantined++;
      if (VERBOSE) console.log(`  Rejection stamp quarantined (${result.skipped || 'unknown'}): ${path.basename(filePath)}`);
      return;
    }
    stats.stamped++;
  } catch (e) {
    if (VERBOSE) console.log(`  Rejection stamp failed for ${path.basename(filePath)}: ${e.message}`);
  }
}

// ============================================================
// Main processing
// ============================================================
async function processReview(entry) {
  const { filePath } = entry;
  // BRO-7346: a multi-show column (Finkle First Nighter) is judged and verified on
  // the target show's section only; the rejection stamp keys on the stored fullText.
  const storedText = entry.data.fullText;
  const data = entry.data;
  const sourceText = pullQuoteSourceText(data);
  stats.scanned++;

  // Pass assignedScore to the LLM so it can align the pull quote with the
  // review's overall verdict direction. See NYT hedge-opener bug — middle-
  // paragraph reservations were getting picked for positive reviews.
  const score = entry.score !== undefined ? entry.score : (typeof data.assignedScore === 'number' ? data.assignedScore : null);
  const hadPrevious = !!data.llmPullQuote;
  // One review file in five has no showTitle (BRO-10401), and both model questions below depend on it.
  // Where the file is filed wins: a review moved to another show keeps its old showTitle (BRO-10401).
  const showTitle = showTitleForId(path.basename(path.dirname(filePath))) || data.showTitle || showTitleForId(data.showId);
  // Final rejections are stamped so the next run skips this text (BRO-7535).
  // Transient failures (API error, rate limit) are not stamped.
  const reject = (reason) => stampRejection(filePath, storedText, score, reason);

  // Try up to 2 times. Attempt 1's response can fail for three independent
  // reasons — a promo-teaser standfirst, a hedge-opener on a positive review,
  // or bad length — and each gets exactly one retry with a stronger hint
  // drawn from that specific failure. All three share this single retry
  // budget: if attempt 2 fails a *different* check than attempt 1 triggered,
  // it's rejected under whichever check it tripped, not retried again.
  let quote = null;
  let responseText = null;
  let attempt = 0;
  let hint = null;

  while (attempt < 2) {
    attempt++;
    const userPrompt = buildUserPrompt(sourceText, score, hint, showTitle);

    try {
      responseText = await callLLMWithRetry(SYSTEM_PROMPT, userPrompt);
    } catch (e) {
      stats.errors++;
      if (VERBOSE) console.log(`  Error for ${path.basename(filePath)}: ${e.message}`);
      return;
    }

    // A 200 with no text is Gemini's SAFETY/RECITATION block: the same text
    // gets the same answer, so remember it like any other final rejection.
    if (!responseText) { stats.errors++; stats.emptyReplies++; reject('empty-reply'); return; }

    quote = cleanResponse(responseText);
    if (!quote) {
      stats.notFound++;
      if (VERBOSE) console.log(`  No quote: ${path.basename(filePath)} — response: "${(responseText || '').slice(0, 80)}"`);
      reject('none');
      return;
    }

    stats.extracted++;

    // Promo-teaser check: NYTG/LondonTheatre fullText opens with an SEO
    // standfirst ("Read our review of <show>..."); if the LLM parrots it,
    // retry once asking for actual critic prose. (Whoopi audit 2026-07-14.)
    if (isPromoTeaser(quote)) {
      if (attempt === 1) {
        stats.promoTeaserRetried = (stats.promoTeaserRetried || 0) + 1;
        if (VERBOSE) console.log(`  PROMO-TEASER: "${quote.slice(0, 80)}..." — retrying`);
        hint = 'Your previous attempt was the article\'s promotional standfirst ("Read our review of...") — page furniture, not criticism. Pick a sentence of the critic\'s own evaluative prose from the review body.';
        continue;
      }
      stats.promoTeaserRejected = (stats.promoTeaserRejected || 0) + 1;
      if (VERBOSE) console.log(`  PROMO-TEASER rejected after retry: ${path.basename(filePath)}`);
      reject('promo-teaser');
      return;
    }

    // Service-section check: a sentence from "Who should see X" / "What to
    // expect" boilerplate is genre filler, not a verdict (BRO-4973).
    if (isInServiceSection(quote, sourceText)) {
      if (attempt === 1) {
        stats.serviceSectionRetried = (stats.serviceSectionRetried || 0) + 1;
        if (VERBOSE) console.log(`  SERVICE-SECTION: "${quote.slice(0, 80)}..." — retrying`);
        hint = 'Your previous attempt came from a "Who should see it" / "What to expect" service section, which is generic boilerplate. Pick a sentence of the critic\'s own evaluative verdict from the review body.';
        continue;
      }
      stats.serviceSectionRejected = (stats.serviceSectionRejected || 0) + 1;
      if (VERBOSE) console.log(`  SERVICE-SECTION rejected after retry: ${path.basename(filePath)}`);
      reject('service-section');
      return;
    }

    // Other-show check (BRO-8326): the quote sits in another show's part of the
    // column, or in a news column's lede ahead of this show's blurb.
    const otherShowPassage = quoteFromOtherShowPassage(quote, data) || (isRefusedQuote(quote, data) ? 'refused by the publish-time check' : null);
    if (otherShowPassage) {
      if (attempt === 1) {
        stats.otherShowRetried = (stats.otherShowRetried || 0) + 1;
        if (VERBOSE) console.log(`  OTHER-SHOW: "${quote.slice(0, 80)}..." (${otherShowPassage}) — retrying`);
        hint = `Your previous attempt ("${quote}") is about a different show or topic in the same article, not ${showTitle || 'this show'}. Pick a sentence from the part of the article that reviews ${showTitle || 'this show'}.`;
        continue;
      }
      stats.otherShowRejected = (stats.otherShowRejected || 0) + 1;
      if (VERBOSE) console.log(`  OTHER-SHOW rejected after retry: ${path.basename(filePath)}`);
      reject('other-show-passage');
      return;
    }

    // Reservation check: if the review is positive and the quote opens
    // with a hedge word, reject and retry once with a stronger hint.
    if (shouldRejectAsReservation(quote, score)) {
      if (attempt === 1) {
        stats.reservationRetried++;
        if (VERBOSE) {
          console.log(`  HEDGE on score=${score}: "${quote.slice(0, 80)}..." — retrying`);
        }
        hint = `Your previous attempt opened with a hedge word ("${quote.split(/\s+/)[0]}") and read as a reservation, but this is a POSITIVE review. Pick a DIFFERENT sentence that clearly endorses the show. Do not start with But/Yet/Still/Though/Although/However/Despite/While.`;
        continue;
      }
      // Second attempt still a hedge — give up and don't overwrite.
      stats.reservationRejected++;
      if (VERBOSE) {
        console.log(`  HEDGE (rejected after retry): "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
      }
      reject('hedge');
      return;
    }

    // Context check (BRO-6631): a sentence that leans on the one before it
    // ("Despite this elaborate choreography, ...", "If only the rest of the
    // production felt as up-to-date.") is meaningless on a show card. The
    // rebuild defers these, so retry once for a standalone verdict.
    if (isContextDependentQuote(quote, { showTitle: data.showTitle })) {
      if (attempt === 1) {
        stats.contextRetried = (stats.contextRetried || 0) + 1;
        if (VERBOSE) console.log(`  CONTEXT-DEPENDENT: "${quote.slice(0, 80)}..." — retrying`);
        hint = `Your previous attempt ("${quote}") depends on the sentence before it: a reader seeing only this quote cannot tell what it refers to. Pick a DIFFERENT sentence that names what it is judging and makes complete sense on its own.`;
        continue;
      }
      stats.contextRejected = (stats.contextRejected || 0) + 1;
      if (VERBOSE) console.log(`  CONTEXT-DEPENDENT rejected after retry: ${path.basename(filePath)}`);
      // Record that this review was tried, so hasUsableLlmQuote stops
      // re-queueing the same stored quote (2 LLM calls) on every run.
      if (!DRY_RUN) markContextChecked(filePath);
      reject('context-dependent');
      return;
    }

    // Mid-clause check (BRO-7598): every word verbatim, but cut from inside an
    // "as"/"which" clause ("Mr. Norris so superbly does in this troubling but
    // terrific play." from "...truthful, as Mr. Norris so superbly does...").
    // The fix is usually the SAME sentence from its start, so the hint asks
    // for that, unlike the context retry above.
    if (startsMidClause(quote, sourceText)) {
      // First choice: the critic's own sentence from its first word, no LLM call.
      const whole = expandToSentenceStart(quote, sourceText);
      if (whole && !isBadCandidateLength(whole) && !isContextDependentQuote(whole, { showTitle: data.showTitle })
          && !isPromoTeaser(whole) && !isInServiceSection(whole, sourceText) && !shouldRejectAsReservation(whole, score)) {
        stats.midClauseExpanded = (stats.midClauseExpanded || 0) + 1;
        if (VERBOSE) console.log(`  MID-CLAUSE expanded to its sentence: "${whole.slice(0, 80)}..."`);
        quote = whole;
        break;
      }
      if (attempt === 1) {
        stats.midClauseRetried = (stats.midClauseRetried || 0) + 1;
        if (VERBOSE) console.log(`  MID-CLAUSE: "${quote.slice(0, 80)}..." — retrying`);
        hint = `Your previous attempt ("${quote}") starts in the middle of a sentence: in the review it follows a word such as "as" or "which", so on its own it is not a complete sentence. Quote that sentence in full from its first word (or pick a different complete sentence).`;
        continue;
      }
      stats.midClauseRejected = (stats.midClauseRejected || 0) + 1;
      if (VERBOSE) console.log(`  MID-CLAUSE rejected after retry: ${path.basename(filePath)}`);
      if (!DRY_RUN) markContextChecked(filePath);
      reject('mid-clause');
      return;
    }

    // Setup check (BRO-9684): a complete sentence whose point is in the NEXT one
    // ("This is not merely one of the finest productions ... I have seen." / a
    // pan quoting what the publicity "promised"). First choice: the critic's
    // own next sentence appended, no LLM call. Else retry once, else give up.
    const setupWhy = setupSentenceReason(quote);
    if (setupWhy) {
      const paid = extendThroughPayoff(quote, sourceText);
      if (paid && !isBadCandidateLength(paid) && !shouldRejectAsReservation(paid, score)) {
        stats.setupExtended = (stats.setupExtended || 0) + 1;
        if (VERBOSE) console.log(`  SETUP (${setupWhy}) extended with its payoff: "${paid.slice(0, 100)}..."`);
        quote = paid;
      } else if (attempt === 1) {
        stats.setupRetried = (stats.setupRetried || 0) + 1;
        if (VERBOSE) console.log(`  SETUP (${setupWhy}): "${quote.slice(0, 80)}..." — retrying`);
        hint = `Your previous attempt ("${quote}") is a setup: its point only arrives in the sentence after it, so on its own it reads unfinished${setupWhy === 'expectation-without-verdict' ? ' and states what the show promised rather than the critic\'s verdict' : ''}. Return that sentence together with the next one if both are needed, or pick a DIFFERENT sentence that delivers the critic's verdict by itself.`;
        continue;
      } else {
        stats.setupRejected = (stats.setupRejected || 0) + 1;
        if (VERBOSE) console.log(`  SETUP rejected after retry: ${path.basename(filePath)}`);
        if (!DRY_RUN) markContextChecked(filePath);
        reject('setup-sentence');
        return;
      }
    }

    // Length check: a too-short/too-long candidate that gives up here falls
    // through to the raw-fullText heuristic scrape, which tends to grab an
    // awkward parenthetical aside or plot-summary sentence instead of a real
    // verdict (Les Mis Arena Concert / Cititour: LLM's best pick was "Yes,
    // they're spectacular!" — vivid but only 25 chars — so the review shipped
    // with a fullText scrape instead). Retry once with a hint before giving up,
    // same pattern as the promo-teaser/hedge retries above.
    if (isBadCandidateLength(quote)) {
      if (attempt === 1) {
        stats.lengthRetried = (stats.lengthRetried || 0) + 1;
        const problem = quote.length < MIN_QUOTE_LENGTH ? 'too short to stand alone out of context' : 'too long';
        if (VERBOSE) console.log(`  LENGTH (${quote.length}, ${problem}): "${quote.slice(0, 80)}..." — retrying`);
        // Hint the model toward the enforced bounds themselves (not a
        // narrower "ideal" range) — code-review 2026-08-17: a hint narrower
        // than what isBadCandidateLength() actually accepts can steer a
        // valid-length retry (e.g. 35 or 250 chars) away from acceptance.
        hint = `Your previous attempt ("${quote}") was ${problem}. Pick a different, complete sentence between ${MIN_QUOTE_LENGTH}-${MAX_QUOTE_LENGTH} characters that stands on its own.`;
        continue;
      }
      // BRO-8678: second attempt still too long. Before giving up, ship the one whole
      // sentence inside it that fits and reads most like a verdict, if it clears the
      // same free guards the other recoveries use (the LLM show gate still runs below).
      if (quote.length > MAX_QUOTE_LENGTH) {
        const short = shortenToEvaluativeSentence(quote, sourceText);
        // One guard list for both recoveries so they cannot drift (the other-show check
        // the main loop runs on the model's quote applies to a recovered sentence too).
        const passesFree = (c) => !isBadCandidateLength(c) && !isContextDependentQuote(c, { showTitle: data.showTitle })
          && !startsMidClause(c, sourceText) && !isPromoTeaser(c) && !isInServiceSection(c, sourceText)
          && !shouldRejectAsReservation(c, score) && !quoteFromOtherShowPassage(c, data) && !setupSentenceReason(c);
        if (short && passesFree(short)) {
          stats.shortenedToSentence = (stats.shortenedToSentence || 0) + 1;
          if (VERBOSE) console.log(`  SHORTENED (${quote.length} -> ${short.length}): "${short.slice(0, 80)}..."`);
          quote = short;
        } else {
          // One sentence over the bound (the usual case): the model picks from the
          // review's sentences that already fit. Same free guards on its pick.
          const fits = fittingSourceSentences(sourceText).filter(passesFree);
          if (fits.length) {
            let pick = null;
            let reply = null;
            try {
              reply = await callLLMWithRetry(pickList.PICK_SYSTEM_PROMPT, pickList.buildPickUserPrompt(showTitle || data.showId, fits));
            } catch (e) {
              if (VERBOSE) console.log(`  PICK-LIST error: ${e.message}`);
            }
            if (reply == null) {
              // Transient failure (API error or rate limit): not a verdict on the review,
              // so do not stamp it (same rule as the first call, see reject() above).
              stats.errors++;
              return;
            }
            pick = pickList.parsePickReply(reply, fits.length);
            if (pick != null) {
              stats.pickedFromList = (stats.pickedFromList || 0) + 1;
              if (VERBOSE) console.log(`  PICKED from ${fits.length} fitting sentences: "${fits[pick].slice(0, 80)}..."`);
              quote = fits[pick];
            }
          }
        }
      }
      if (isBadCandidateLength(quote)) {
      // Second attempt still bad length — give up, same as before.
      if (quote.length < MIN_QUOTE_LENGTH) {
        stats.tooShort++;
        if (VERBOSE) console.log(`  Too short (rejected after retry, ${quote.length}): "${quote}" — ${path.basename(filePath)}`);
      } else {
        stats.tooLong++;
        if (VERBOSE) console.log(`  Too long (rejected after retry, ${quote.length}): "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
      }
      reject(quote.length < MIN_QUOTE_LENGTH ? 'too-short' : 'too-long');
      return;
      }
    }

    // Verbatim check (BRO-6631): the model sometimes trims words out of the
    // middle of a sentence ("...staging pushes it to its limit" where the
    // critic wrote "...staging with four additional...") and the quote was
    // then dropped as not-in-text, leaving the old weak quote in place. Snap
    // to the critic's own sentence(s) first (same helper the rebuild uses);
    // only if that fails, retry once asking for the exact wording.
    if (!verifyInText(quote, sourceText)) {
      const snapped = snapToSourceSpan(quote, sourceText);
      if (snapped && verifyInText(snapped, sourceText) && !isBadCandidateLength(snapped)
          && !isContextDependentQuote(snapped, { showTitle: data.showTitle })
          && !startsMidClause(snapped, sourceText)
          && !isPromoTeaser(snapped) && !isInServiceSection(snapped, sourceText)
          && !shouldRejectAsReservation(snapped, score)) {
        stats.snappedToSource = (stats.snappedToSource || 0) + 1;
        if (VERBOSE) console.log(`  SNAPPED to source: "${snapped.slice(0, 80)}..."`);
        quote = snapped;
      } else if (attempt === 1) {
        stats.notInTextRetried = (stats.notInTextRetried || 0) + 1;
        if (VERBOSE) console.log(`  NOT IN TEXT (attempt 1): "${quote.slice(0, 80)}..." — retrying`);
        hint = `Your previous attempt ("${quote}") was not copied exactly: words were changed or left out. Return one sentence copied character for character from the review, without shortening it.`;
        continue;
      }
    }

    // LLM show check (BRO-8334): after every free check, one cheap yes/no/unclear
    // call on the quote that would ship (post-snap, verified in text). Only a clear "no" drops the quote; same retry budget and stamp as above.
    // PULL_QUOTE_LLM_GATE_OFF=1 skips it.
    if (!LLM_GATE_OFF && verifyInText(quote, sourceText)) {
      let verdict = 'unclear';
      let gateReply = null;
      try {
        gateReply = await callLLMWithRetry(llmGate.GATE_SYSTEM_PROMPT, llmGate.buildGateUserPrompt(showTitle || data.showId, quote, sourceText));
        verdict = llmGate.parseGateVerdict(gateReply);
      } catch (e) {
        if (VERBOSE) console.log(`  LLM-GATE error (keeping quote): ${e.message}`);
      }
      if (!gateReply) stats.llmGateErrors = (stats.llmGateErrors || 0) + 1; // rate-limited out or blocked: quote kept unchecked
      stats.llmGateCalls = (stats.llmGateCalls || 0) + 1;
      if (verdict === 'no') {
        if (attempt === 1) {
          stats.llmGateRetried = (stats.llmGateRetried || 0) + 1;
          if (VERBOSE) console.log(`  LLM-GATE no: "${quote.slice(0, 80)}..." — retrying`);
          hint = llmGate.gateHint(quote, showTitle || data.showId);
          continue;
        }
        stats.llmGateRejected = (stats.llmGateRejected || 0) + 1;
        if (VERBOSE) console.log(`  LLM-GATE rejected after retry: ${path.basename(filePath)}`);
        reject('llm-gate-other-show');
        return;
      }
    }

    // Accepted.
    break;
  }

  // Verify the quote actually appears in the review text
  if (!verifyInText(quote, sourceText)) {
    stats.notInText++;
    if (VERBOSE) console.log(`  NOT IN TEXT: "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
    reject('not-in-text');
    return;
  }

  // BRO-9684: one last setup check on the quote that will be written; the
  // mid-clause expansion, shortening, pick-list and snap paths above can all
  // replace the model's quote after the in-loop setup check ran.
  if (setupSentenceReason(quote)) {
    const paid = extendThroughPayoff(quote, sourceText);
    if (paid && !isBadCandidateLength(paid) && verifyInText(paid, sourceText) && !shouldRejectAsReservation(paid, score)) {
      quote = paid;
    } else {
      stats.setupRejected = (stats.setupRejected || 0) + 1;
      if (VERBOSE) console.log(`  SETUP (final check): "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
      if (!DRY_RUN) markContextChecked(filePath);
      reject('setup-sentence');
      return;
    }
  }

  // Subset of the hard guards audit-pull-quotes.js applies to shipped quotes (BRO-5789): internal notes and mid-word truncation.
  const hardReject = llmQuoteHardRejectReason(quote, sourceText);
  if (hardReject) {
    stats.hardRejected = (stats.hardRejected || 0) + 1;
    if (VERBOSE) console.log(`  ${hardReject.toUpperCase()}: "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
    reject(`hard-reject:${hardReject}`);
    return;
  }

  stats.verified++;
  if (hadPrevious) stats.upgraded++;

  const showId = data.showId || path.basename(path.dirname(filePath));
  const reviewer = data.outlet || data.outletId || '';
  const tag = hadPrevious ? 'UPGRADED' : 'NEW';

  if (VERBOSE || stats.verified <= 10) {
    console.log(`  ${tag}: [${showId}] ${reviewer} → "${quote.length > 100 ? quote.slice(0, 97) + '...' : quote}"`);
  }

  if (!DRY_RUN) {
    // Re-read fresh from disk right before writing instead of persisting the
    // scan-time `data` snapshot. scanReviewFiles() loads every file into
    // memory up front, and this entry can then sit through 1-2 LLM round
    // trips (callLLMWithRetry, possibly a hedge-opener retry) before we get
    // here — long enough for a concurrent writer (e.g. a rebuild run's stars
    // backfill step) to land a field on the same file in between. Writing
    // back the stale in-memory object would silently clobber that field: it
    // isn't empty (so safeWriteReview's protected-field guard doesn't apply)
    // and it isn't in PROTECTED_FIELDS anyway (BRO-255 lost-update race —
    // aggregatorStars clobbered on barcelona-west-end-2024). Re-reading here
    // shrinks the race window to this synchronous read+write.
    let current = data;
    try {
      current = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (e) {
      stats.errors++;
      if (VERBOSE) console.log(`  Re-read failed before write for ${path.basename(filePath)}: ${e.message}`);
      return;
    }
    // A concurrent run may have already written this same llmPullQuote (or a
    // human/other extractor set one) since we scanned — don't stomp it. A
    // stored quote failing the write guard is not kept (review-field-edit
    // refuses those edits too).
    if (hasUsableLlmQuote(current) && !OVERWRITE && !(entry.retone && current.llmPullQuote === data.llmPullQuote)) { stats.skipped++; return; }
    // Re-verify against the fresh body too: fullText is PROTECTED, but if it
    // legitimately changed since scan time (refetch/heal) the stale quote we
    // extracted may no longer be a substring of the current text.
    if (!verifyInText(quote, current.fullText)) {
      stats.notInText++;
      if (VERBOSE) console.log(`  NOT IN TEXT (fresh re-check): "${quote.slice(0, 80)}..." — ${path.basename(filePath)}`);
      return;
    }
    current.llmPullQuote = quote;
    current.llmPullQuoteVerdictBand = quoteVerdictStamp(score, quote); // BRO-8060: re-pick if the site verdict direction changes
    // safeWriteReview quarantines date-implausible / cross-market-contaminated
    // writes (returns wrote:false) instead of writing — count those as errors,
    // not successes, so the run summary reflects what actually landed.
    const result = safeWriteReview(filePath, current);
    if (result && result.wrote === false) {
      stats.errors++;
      if (VERBOSE) console.log(`  Quarantined by safeWriteReview (${result.skipped || 'unknown reason'}): ${path.basename(filePath)}`);
    } else {
      stats.written++;
    }
  }
}

async function main() {
  // --help/-h checked before any real work (cousin of #260/#263/#264/#266 — see scripts/lib/cli-help.js).
  if (hasHelpFlag(process.argv.slice(2))) { console.log(USAGE); return; }
  console.log(`\n=== Extract Pull Quotes via LLM ===`);
  console.log(`Provider: ${PROVIDER} | Concurrency: ${CONCURRENCY} | Dry run: ${DRY_RUN} | Overwrite: ${OVERWRITE}`);
  if (SHOW_FILTER) console.log(`Show filter: ${SHOW_FILTER}`);
  if (LIMIT) console.log(`Limit: ${LIMIT}`);
  console.log('');

  // Load env if running locally
  require('./lib/load-env').loadEnv();

  console.log('Scanning review files...');
  let files = scanReviewFiles();
  console.log(`Found ${files.length} reviews to process (skipped ${stats.skipped}; ${stats.liveScored} files use the site score over the file score; ${stats.retoneQueued} quotes re-picked for a changed verdict)\n`);

  if (LIMIT && files.length > LIMIT) {
    files = files.slice(0, LIMIT);
    console.log(`Limited to ${LIMIT} reviews\n`);
  }

  // Process in batches with concurrency
  const startTime = Date.now();
  for (let i = 0; i < files.length; i += CONCURRENCY) {
    const batch = files.slice(i, i + CONCURRENCY);
    await Promise.all(batch.map(f => processReview(f)));

    // Progress logging
    const processed = Math.min(i + CONCURRENCY, files.length);
    if (processed % CHECKPOINT_INTERVAL === 0 || processed === files.length) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      const rate = (processed / (Date.now() - startTime) * 1000).toFixed(1);
      console.log(`\n  Progress: ${processed}/${files.length} (${elapsed}s, ${rate}/s) — verified: ${stats.verified}, notInText: ${stats.notInText}, errors: ${stats.errors}`);
    }

    // Small delay between batches to avoid rate limits
    if (i + CONCURRENCY < files.length) {
      await new Promise(r => setTimeout(r, 150));
    }
  }

  // Summary
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log(`\n=== Summary ===`);
  console.log(`Scanned: ${stats.scanned}`);
  console.log(`LLM calls: ${stats.llmCalls}`);
  console.log(`Extracted: ${stats.extracted}`);
  console.log(`Verified (in text): ${stats.verified}`);
  console.log(`Hard-rejected (internal note / mid-word truncation): ${stats.hardRejected || 0}`);
  console.log(`Not in text (rejected): ${stats.notInText}`);
  console.log(`Too short: ${stats.tooShort}`);
  console.log(`Too long: ${stats.tooLong}`);
  console.log(`No quote found: ${stats.notFound}`);
  console.log(`Errors: ${stats.errors}${stats.emptyReplies ? ` (incl. ${stats.emptyReplies} empty model replies, stamped and not retried)` : ''}`);
  console.log(`Written: ${stats.written}`);
  console.log(`Rejections stamped (skipped next run): ${stats.stamped}`);
  if (stats.stampQuarantined) console.log(`::warning::Rejection stamps quarantined by safeWriteReview (will be re-asked next run): ${stats.stampQuarantined}`);
  console.log(`Skipped as already rejected (same text + prompt ${PROMPT_VERSION}): ${stats.priorRejectionSkipped}`);
  if (stats.upgraded) console.log(`Upgraded (replaced existing): ${stats.upgraded}`);
  if (stats.reservationRetried) console.log(`Hedge-opener retries: ${stats.reservationRetried}`);
  if (stats.reservationRejected) console.log(`Hedge-opener rejects (after retry): ${stats.reservationRejected}`);
  if (stats.snappedToSource) console.log(`Snapped to the critic's exact sentence: ${stats.snappedToSource}`);
  if (stats.notInTextRetried) console.log(`Not-in-text retries: ${stats.notInTextRetried}`);
  if (stats.llmGateCalls) console.log(`LLM show-check: ${stats.llmGateCalls} calls, ${stats.llmGateRetried || 0} retried, ${stats.llmGateRejected || 0} rejected after retry, ${stats.llmGateErrors || 0} unchecked (error/empty)`);
  if (stats.contextRetried) console.log(`Context-dependent retries: ${stats.contextRetried}, rejects after retry: ${stats.contextRejected || 0}`);
  console.log(`Time: ${elapsed}s`);

  if (DRY_RUN) {
    console.log('\n(DRY RUN — no files were modified)');
  }

  // BRO-7535 tripwire: a run that pays for many calls and persists nothing is
  // the re-ask loop coming back. Dry runs persist nothing by design.
  const trip = DRY_RUN ? null : negCache.wastedRunTripwire(stats);
  if (trip) {
    console.log(`::error title=Pull-quote extractor wasted run::${trip}`);
    process.exitCode = 2;
  }

  // extract-pull-quotes.yml reads these to decide whether chaining another run
  // is worth it (no chain when nothing was processed or the tripwire fired).
  if (process.env.GITHUB_OUTPUT) {
    try {
      fs.appendFileSync(process.env.GITHUB_OUTPUT,
        `to_process=${files.length}\nllm_calls=${stats.llmCalls}\nwritten=${stats.written}\nstamped=${stats.stamped}\ntripped=${trip ? 1 : 0}\n`);
    } catch (e) { /* advisory */ }
  }
  return stats;
}

module.exports = {
  buildUserPrompt,
  scanReviewFiles,
  processReview,
  stats,
  PROMPT_VERSION,
  _setLLMForTest(fn) { llmOverride = fn; },
};

if (require.main === module) {
  main().catch(e => { console.error('Fatal:', e); process.exit(1); });
}
