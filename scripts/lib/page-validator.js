/**
 * Page-Level Content Validation for Aggregator Scrapers
 *
 * Prevents cross-show contamination by validating that a fetched page
 * is actually about the target show. Two-layer approach:
 *
 *   Layer 1: titleWordsMatchWithConfidence() against page headings (free, instant)
 *   Layer 2: LLM tiebreaker via Gemini Flash when confidence < 0.75 (~$0.0001/call)
 *
 * Fallback chain: Gemini → OpenAI → accept-with-warning
 * (Safe direction: when uncertain, ACCEPT rather than reject valid reviews)
 *
 * audit-secret-scan-always-trace: required by 8+ scrapers (over the secret
 * scan's shared-module threshold). Every gather/aggregator workflow step ran
 * without GEMINI_API_KEY/OPENAI_API_KEY, so the tiebreaker never ran in CI and
 * every borderline page was accepted ("Two Girls" took School Girls' NYC
 * Theatre roundup, BRO-4852). The marker lets audit-workflow-secret-gaps see
 * these reads; tests/unit/page-validator-workflow-keys.test.mjs blocks a gap.
 *
 * Usage:
 *   const { validatePageMatchesShow } = require('./lib/page-validator');
 *   const result = await validatePageMatchesShow(html, 'Romeo + Juliet');
 *   if (!result.valid) { console.log('Wrong show:', result.reason); }
 */

const https = require('https');
require('./gemini-usage-ledger').install(); // BRO-5043: record-only Gemini usage ledger
const cheerio = require('cheerio');
const { titleWordsMatchWithConfidence } = require('./show-matching');
const { findContainingTitleSibling } = require('./title-containment');
const { isSameWorkOtherMarketPage, findTargetShow } = require('./same-work-other-market');
const { titleVariantInfo, venueTokens } = require('./show-title-tokens');
const { venueForms } = require('./outlet-listing-helpers');
const { GEMINI_FLASH, GPT4O_MINI } = require('./models');
const { openaiChatBody, geminiThinkingOff } = require('./llm-batch');
const { productionYearsIn } = require('./title-year');

// Confidence threshold below which the LLM tiebreaker fires
const LLM_CONFIDENCE_THRESHOLD = 0.75;

// ============================================================
// LLM Providers (following content-verifier.js pattern exactly)
// ============================================================

function callGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('GEMINI_API_KEY not set');

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${apiKey}`;

  return new Promise((resolve, reject) => {
    const body = JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 20, thinkingConfig: geminiThinkingOff(GEMINI_FLASH) }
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
          } catch (e) {
            reject(new Error(`Gemini parse error: ${e.message}`));
          }
        } else {
          reject(new Error(`Gemini HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('Gemini timeout')); });
    req.write(body);
    req.end();
  });
}

function callOpenAI(prompt) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error('OPENAI_API_KEY not set');

  return new Promise((resolve, reject) => {
    const body = JSON.stringify(openaiChatBody({
      model: GPT4O_MINI,
      messages: [{ role: 'user', content: prompt }],
      maxTokens: 20,
      temperature: 0.1
    }));

    const req = https.request('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode === 200) {
          try {
            const json = JSON.parse(data);
            resolve(json.choices?.[0]?.message?.content || '');
          } catch (e) {
            reject(new Error(`OpenAI parse error: ${e.message}`));
          }
        } else {
          reject(new Error(`OpenAI HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
        }
      });
    });
    req.on('error', reject);
    req.setTimeout(15000, () => { req.destroy(); reject(new Error('OpenAI timeout')); });
    req.write(body);
    req.end();
  });
}

// ============================================================
// LLM Page Validation
// ============================================================

/**
 * Parse a YES/NO response from the LLM, handling case, punctuation, whitespace.
 * Returns true for YES, false for NO, null for unparseable.
 */
// response is an LLM's YES/NO answer text, not a show title — no diacritic
// fold needed here.
function parseYesNo(response) {
  if (!response) return null;
  const clean = response.trim().replace(/[^a-zA-Z]/g, '').toLowerCase();
  if (clean === 'yes') return true;
  if (clean === 'no') return false;
  // Handle responses starting with yes/no followed by explanation
  if (clean.startsWith('yes')) return true;
  if (clean.startsWith('no')) return false;
  return null;
}

/**
 * Ask an LLM whether a page is about a specific show.
 * Fallback chain: Gemini → OpenAI → null (accept with warning).
 *
 * @param {string} headingText - Page title + headings text
 * @param {string} showTitle - The show we're looking for
 * @param {object} [options]
 * @param {number} [options.openingYear] - Show's opening year for disambiguation
 * @returns {Promise<{ match: boolean|null, provider: string }>}
 */
async function llmValidatePageMatch(headingText, showTitle, options = {}) {
  const yearHint = options.openingYear ? ` The show opened in ${options.openingYear}.` : '';
  const isOpera = options.productionType === 'opera';
  // Audience-ratings aggregators (Show Score, etc.) are not literally
  // "reviews" — their own headings say "Reviews and Tickets" / "About the
  // Show". With thinkingBudget:0 (required so Gemini 2.5 Flash doesn't burn
  // the output budget on hidden reasoning — see feedback_gemini_thinking_token_budget),
  // the model takes "review roundup" literally and rejects genuinely correct
  // pages (confirmed: Hamilton/Wicked Show Score pages rejected 100% of the
  // time). Broaden the page-type framing for these callers.
  const isAudienceAggregator = options.pageType === 'audience-aggregator';
  // BWW opera reviews carry the composer in the heading ("Kaija Saariaho's
  // INNOCENCE — An Opera About a Killing Spree"), and the default "Broadway/
  // West End show" framing pushes Gemini to NO on otherwise-correct pages.
  // Switch the production frame for opera so cast/composer/festival context
  // doesn't bias the answer.
  const productionFrame = isOpera ? 'opera production' : 'Broadway/West End show';
  const pageKind = isAudienceAggregator
    ? 'a critic review, review roundup, audience ratings, or ticketing/info page'
    : 'a THEATER review or review roundup';
  const audienceAggregatorHint = isAudienceAggregator ? `, "Reviews and Tickets"/"About the Show"` : '';
  const titleNote = isOpera
    ? `\nThe title "${showTitle}" should appear in the headings. Opera reviews commonly include the COMPOSER name (e.g., "Puccini's TOSCA", "Saariaho's INNOCENCE") and house name (Met Opera, Lyric Opera, etc.) — that's normal and counts as a match. Reject only if the page is about a clearly DIFFERENT production (different festival venue from a different year, different opera title) or a recording/film.`
    : `\nThe show title "${showTitle}" should appear in the page headings. Headings may include additional context like cast names, dates, "Review Roundup"${audienceAggregatorHint} — that's normal.\nAnswer NO if: the page is about a movie, book, TV show, or concert (not a stage production), OR about a genuinely DIFFERENT show (e.g., "Blood/Love" vs "Bloody Bloody Andrew Jackson").`;
  const prompt = `Is this page ${pageKind} for the ${productionFrame} titled "${showTitle}"?${yearHint}${titleNote}\nPage title and headings: "${headingText.substring(0, 500)}"\nAnswer YES or NO only.`;

  // Try Gemini first (cheapest)
  try {
    const response = await callGemini(prompt);
    const result = parseYesNo(response);
    if (result !== null) {
      return { match: result, provider: 'gemini' };
    }
  } catch (e) {
    // Fall through to next provider
  }

  // Try OpenAI
  try {
    const response = await callOpenAI(prompt);
    const result = parseYesNo(response);
    if (result !== null) {
      return { match: result, provider: 'openai' };
    }
  } catch (e) {
    // Fall through to accept-with-warning
  }

  // All providers failed — accept with warning (safe direction)
  return { match: null, provider: 'none' };
}

// ============================================================
// Main Validation Function
// ============================================================

/**
 * Extract a YYYY (year) from a URL's trailing date suffix.
 * BroadwayWorld URLs reliably encode the article publish date as YYYYMMDD
 * at the end of the slug (optionally followed by a 1-2 digit dedup suffix):
 *   .../article/Review-Roundup-BIG-FISH-Opens-on-Broadway-20131005
 *   .../article/BWW-Review-Charming-CATS-Revival-20160731
 *   .../article/Review-BIG-FISH-Makes-Wholesome-The-New-Hip-201310061
 *
 * Returns year as a number, or null if no recognizable date pattern.
 */
function extractYearFromUrl(url) {
  if (!url || typeof url !== 'string') return null;
  // Match YYYYMMDD at end of slug, optionally followed by 1-2 dedup digits
  // and optional trailing slash/query/hash
  const m = url.match(/-(\d{4})(\d{2})(\d{2})\d{0,2}(?:[/?#]|$)/);
  if (!m) return null;
  const year = parseInt(m[1], 10);
  const month = parseInt(m[2], 10);
  const day = parseInt(m[3], 10);
  // Sanity bounds: 1990-2100, valid month/day
  if (year < 1990 || year > 2100) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  return year;
}

/**
 * Validate that a fetched HTML page is about the target show.
 * Checks page title + headings (NOT body text — too noisy for roundup pages).
 * Uses LLM tiebreaker when word-match confidence is low.
 *
 * @param {string} html - The full HTML of the fetched page
 * @param {string} showTitle - The show title we're looking for
 * @param {object} [options] - Optional configuration
 * @param {boolean} [options.skipLlm] - Skip LLM tiebreaker (for testing)
 * @param {number} [options.openingYear] - Show's opening year for year-mismatch detection
 * @param {string} [options.pageUrl] - URL of the fetched page for URL-based date extraction
 * @param {string} [options.pageType] - 'audience-aggregator' broadens the LLM's page-type framing beyond "review" (e.g. Show Score ratings pages)
 * @param {string} [options.category] - Target show's shows.json `category` ('broadway'/'off-broadway'/'west-end'/'off-west-end'/'regional'). When set and not 'broadway', rejects headings that explicitly say "on Broadway" (same-title Broadway-transfer mismatch, #1650)
 * @param {object[]} [options.shows] - shows.json entries for the containing-title guard (Layer 0d); defaults to data/shows.json
 * @returns {Promise<{ valid: boolean, confidence: number, reason: string, provider?: string }>}
 */
async function validatePageMatchesShow(html, showTitle, options = {}) {
  const $ = cheerio.load(html);

  // Extract page title + headings only (not body text)
  const pageTitle = $('title').text() || '';
  const h1Text = $('h1').map((_, el) => $(el).text()).get().join(' ');
  const h2Text = $('h2').first().text() || '';
  const headingText = `${pageTitle} ${h1Text} ${h2Text}`.trim();

  // Layer 0a: URL date extraction (fastest check, no network/LLM)
  // BWW URLs reliably encode the article publish date. If that date's year
  // is 4+ years off the show's opening year, this is almost certainly a
  // different production — catches Big Fish (2013) roundup being matched to
  // Bigfoot (2026) when the heading doesn't contain a disambiguating year.
  // Runs BEFORE heading-year check because URL dates are more reliable
  // (headings may omit year or mention future festival dates).
  if (options.openingYear && options.pageUrl) {
    const urlYear = extractYearFromUrl(options.pageUrl);
    if (urlYear && Math.abs(urlYear - options.openingYear) >= 4) {
      return { valid: false, confidence: 0, reason: `URL date mismatch: article year ${urlYear} vs show opened ${options.openingYear}` };
    }
  }

  // Layer 0b: Heading year-mismatch detection (fast, pre-word-match)
  // If headings mention a specific year that's far from the show's opening year,
  // this is very likely the wrong production or wrong show entirely.
  if (options.openingYear) {
    // A year in the show's own name ("The Dead, 1904") is not a production year (BRO-8990).
    const headingYears = productionYearsIn(headingText, showTitle);
    if (headingYears.length > 0) {
      const closestDiff = Math.min(...headingYears.map(y => Math.abs(y - options.openingYear)));
      if (closestDiff >= 4) {
        // BRO-7065: a subtitle can date the source material, not this run.
        // NYC Theatre's 2026 Lost Boys roundup describes the 1987 film in h2.
        // Only scoped publication metadata in the opening year can disambiguate
        // it. Keep rejecting dates in title/h1, undated pages and old articles;
        // modification dates, body dates and URL dates are not evidence here.
        const primaryHeadingHasYear = /\b(19\d{2}|20\d{2})\b/.test(`${pageTitle} ${h1Text}`);
        const sourceYears = [...h2Text.matchAll(/\b(19\d{2}|20\d{2})\b(?:\s+[\w'-]+){0,4}\s+(?:film|movie|novel|book)\b/gi)].map(m => Number(m[1]));
        const onlySourceYears = headingYears.every(year => sourceYears.includes(year));
        const published = primaryHeadingHasYear || !onlySourceYears ? null
          : require('./article-extractor').extractPublishDate(html, undefined, { strictMetadata: true });
        const publishedInOpeningYear = published && Number(published.slice(0, 4)) === options.openingYear;
        if (!publishedInOpeningYear) {
          return { valid: false, confidence: 0, reason: `year mismatch: heading years [${headingYears.join(',')}] vs show opened ${options.openingYear}` };
        }
      }
    }
  }

  // Layer 0c: Broadway-transfer production-category mismatch (fast, pre-word-match).
  // A regional/off-Broadway/tour production shares its title with a same-title
  // Broadway transfer, and word-match alone can't tell them apart — the title
  // matches either way. But a roundup for the wrong (Broadway) production says
  // so explicitly in its own heading ("What Do Critics Think of TITLE on
  // Broadway?", "Review Roundup: TITLE Opens On Broadway"). When the caller
  // tells us the target show's own category is NOT 'broadway', that phrase is
  // a same-title, different-production signal — reject before Layer 1's title
  // match short-circuits past it. Only scans title/h1/first-h2 (not body prose,
  // per this function's own headingText scope above), so incidental "belongs
  // on Broadway" commentary inside review prose can't trigger a false reject.
  // options.category is the show's own shows.json `category` field
  // ('broadway'/'off-broadway'/'west-end'/'off-west-end'/'regional') — NOT
  // the broader "market" grouping used elsewhere (isLondonMarket, NYC market
  // pool) that lumps off-Broadway in with Broadway; deliberately named
  // differently to avoid that collision. Confirmed: The Outsiders
  // world-premiere-regional-2023 vs the-outsiders-2024 (#1650) — Playbill's
  // own Broadway verdict roundup was accepted for the regional show on title
  // match alone.
  if (options.category && options.category !== 'broadway' && /\bon broadway\b/i.test(headingText)) {
    return { valid: false, confidence: 0, reason: `production-category mismatch: headings mention "on Broadway" but target show category is "${options.category}"` };
  }

  // Layer 0d: containing-title sibling (BRO-4953). The headings name a
  // DIFFERENT, longer show whose title contains the target's ("Broadway's The
  // Heart of Rock and Roll" for "The Heart", "Once Upon a Mattress" for
  // "Once"). Layer 1's word match accepts these, since every target word is
  // present, and the LLM tiebreaker said YES for The Heart: four 2024 excerpts
  // went live on a show still in previews (GitHub #1018). Deterministic, so it
  // runs before both. options.shows overrides data/shows.json (tests).
  const containing = findContainingTitleSibling(headingText, showTitle, { shows: options.shows });
  // BRO-9865: unless the longer title is only another market's run of the same work
  // and this page is dated inside, and names the market of, the target's own run.
  if (containing) {
    if (isSameWorkOtherMarketPage({
      html, pageTitle, headings: `${h1Text} ${h2Text}`, show: options.targetShow || options.show || findTargetShow(showTitle, options), sibling: containing.sibling, shows: options.shows,
    })) {
      // Stronger evidence than the word match below, which sends one-word titles to an LLM that knows nothing of the longer name.
      return { valid: true, confidence: 1, reason: `headings name "${containing.sibling}", this show's title in another market` };
    }
    return { valid: false, confidence: 0, reason: `containing-title sibling: headings name "${containing.sibling}", a different show containing "${showTitle}"` };
  }

  // Layer 1: Word-match with confidence
  const match = titleWordsMatchWithConfidence(showTitle, headingText);

  // High confidence match — accept without LLM
  if (match.matched && match.confidence >= LLM_CONFIDENCE_THRESHOLD) {
    return { valid: true, confidence: match.confidence, reason: 'headings match (high confidence)' };
  }

  // Layer 1b (BRO-6910): a billed-title variant. "Clifford Odets’ Waiting for
  // Lefty" matched 2 of 4 words against Playbill's "What Do Reviews Think of
  // Waiting for Lefty at Classic Stage Company?" and the BWW roundup, the LLM
  // said no, and four Verdict-listed reviews were never gathered.
  const variantHit = matchDerivedTitleVariant(showTitle, headingText, options);
  if (variantHit) {
    return { valid: true, confidence: variantHit.confidence, reason: `headings match billed-title variant "${variantHit.title}"${variantHit.proof ? ` (venue "${variantHit.proof}")` : ''}` };
  }

  // High confidence non-match — reject without LLM when ZERO words from title appear
  // This covers both multi-word titles and single-word titles where the word isn't present.
  // Partial matches (e.g., "Sweeney" found but not "Todd") go to LLM tiebreaker.
  if (!match.matched && match.matchCount === 0 && match.words.length >= 1) {
    return { valid: false, confidence: 0, reason: `headings "${headingText.substring(0, 80)}" don't match "${showTitle}"` };
  }

  // Short-title full-match guard: for titles with 2-3 meaningful words, a missing
  // word almost always means a different show — e.g., "Drunk Romeo & Juliet" is
  // NOT "Romeo + Juliet" (Broadway Connor/Zegler revival, 2024). The LLM tiebreaker
  // cannot reliably distinguish brand prefixes (Drunk, Bad, Lunatic's) from base
  // titles, so reject short-title partial matches without LLM rescue.
  if (match.words && match.words.length >= 2 && match.words.length <= 3
      && match.matchCount > 0 && match.matchCount < match.words.length) {
    const missing = match.missingWords || [];
    return {
      valid: false,
      confidence: match.confidence,
      reason: `short-title partial match: missing [${missing.join(',')}] from headings "${headingText.substring(0, 80)}"`
    };
  }

  // Slug fallback: check if multi-word show slug appears in page title
  // Only for multi-word slugs (contain hyphen) — single-word slugs are too ambiguous
  const showSlug = showTitle.toLowerCase()
    .replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, '-').trim();
  if (showSlug.includes('-') && showSlug.length >= 4 && pageTitle.toLowerCase().includes(showSlug)) {
    return { valid: true, confidence: 0.85, reason: 'slug in page title' };
  }

  // Low confidence or borderline — try LLM tiebreaker
  if (!options.skipLlm) {
    const llmResult = await llmValidatePageMatch(headingText, showTitle, { openingYear: options.openingYear, productionType: options.productionType, pageType: options.pageType });

    // Log every LLM decision for debugging
    console.log(`  [LLM-VALIDATE] "${showTitle}" | headings: "${headingText.substring(0, 60)}" | result: ${llmResult.match} | provider: ${llmResult.provider} | word-confidence: ${match.confidence}`);

    if (llmResult.match === true) {
      return { valid: true, confidence: 0.9, reason: `LLM confirmed (${llmResult.provider})`, provider: llmResult.provider };
    }
    if (llmResult.match === false) {
      return { valid: false, confidence: 0, reason: `LLM rejected (${llmResult.provider}): headings "${headingText.substring(0, 80)}"`, provider: llmResult.provider };
    }
    // llmResult.match === null — all providers failed, fall through to accept
  }

  // Final fallback: accept if word-match said yes (even low confidence), reject if it said no
  // Safe direction: accept borderline matches rather than dropping valid reviews
  if (match.matched) {
    console.log(`  [WARN] Low-confidence match accepted without LLM: "${showTitle}" (confidence: ${match.confidence})`);
    // Surface it on the run summary: in CI this should only happen during an
    // LLM outage, never because a workflow step forgot the keys (BRO-4852).
    if (process.env.GITHUB_ACTIONS && !options.skipLlm) {
      console.log(`::warning::page-validator accepted "${showTitle}" on a ${match.confidence} word match with no LLM verdict (keys missing or providers down)`);
    }
    return { valid: true, confidence: match.confidence, reason: 'low-confidence match accepted (no LLM available)' };
  }

  return { valid: false, confidence: 0, reason: `no match: headings "${headingText.substring(0, 80)}" vs "${showTitle}"` };
}

let _showsByTitle = null;
/** The one shows.json row billed exactly as `title`, or null (none, or ambiguous). */
function uniqueShowByTitle(title, shows) {
  const norm = (t) => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  let index = _showsByTitle;
  if (shows || !index) {
    index = new Map();
    let rows = shows;
    if (!rows) {
      try { const raw = require('../../data/shows.json'); rows = Array.isArray(raw) ? raw : raw.shows || []; } catch (_) { rows = []; }
    }
    for (const s of rows) {
      if (!s || !s.title) continue;
      const k = norm(s.title);
      index.set(k, index.has(k) ? null : s);
    }
    if (!shows) _showsByTitle = index;
  }
  return index.get(norm(title)) || null;
}

/**
 * A 'derived' titleVariantInfo variant (credit/performer prefix or venue label
 * dropped) that the headings name in full at high confidence. A variant that is
 * another show's exact title (clashIds) also needs one of this show's venue
 * words in the headings: "Waiting for Lefty" alone is the 2024 regional too.
 * Label heads ("Tosca" for "Tosca - ENO") are left to the existing layers.
 * @returns {{title: string, confidence: number, proof: string|null}|null}
 */
function matchDerivedTitleVariant(showTitle, headingText, options = {}) {
  const show = options.show || uniqueShowByTitle(showTitle, options.shows) || { title: showTitle };
  // Proof is the show's whole venue name as a phrase in the headings
  // ("Classic Stage Company"), required for EVERY derived variant: an empty
  // clashIds only means no other shows.json row shares the short title, and a
  // single venue word ("classic", "performing", a city) proves nothing.
  const venueName = typeof show.venue === 'string' ? show.venue : show.venue && show.venue.name;
  // BRO-7381: a house billed with its stage ("The Public Theater/Newman Theater", "The Other Palace
  // - Main Theatre") is named by headings as the house only, so the whole string never matches.
  // venueForms (the BRO-7372 fix) adds the house and stage forms. They are weaker proof ("public
  // theater" sits inside "Pittsburgh Public Theater"), so they count only for a variant no other
  // shows.json row shares (clashIds empty); a clashing variant still needs the whole venue name.
  const wholePhrase = normalizePhrase(venueName);
  // Only the HOUSE form (text before the "/" or " - " stage suffix), and only when a heading names it
  // right after at/in/from/by or at its start: "Pittsburgh Public Theater" must not read as "The
  // Public Theater". Stage-only forms ("Newman Theater") are too short to prove a venue.
  const houseRaw = String(venueName || '').split(/\/|\s[-–—]\s|\(/)[0];
  const housePhrase = normalizePhrase(houseRaw);
  const houseOk = housePhrase && housePhrase !== wholePhrase && housePhrase.includes(' ')
    && venueForms({ venue: venueName }).map(normalizePhrase).includes(housePhrase); // venue-write-guard-ok: read-only literal passed to venueForms, nothing is written
  if (!wholePhrase || venueTokens(show).length === 0) return null;
  const headingPhrase = ` ${normalizePhrase(headingText)} `;
  const wholeHit = headingPhrase.includes(` ${wholePhrase} `);
  const formHit = !!houseOk && (new RegExp(` (at|in|from|by|presented by|returns to) (the )?${housePhrase} `).test(headingPhrase)
    || headingPhrase.startsWith(` ${housePhrase} `));
  if (!wholeHit && !formHit) return null;
  let variants;
  try { variants = titleVariantInfo(show, { titles: options.titles }); } catch (_) { return null; }
  for (const v of variants) {
    if (v.kind !== 'derived' || v.labelHead) continue;
    if (!wholeHit && v.clashIds.length > 0) continue;
    const m = titleWordsMatchWithConfidence(v.title, headingText);
    if (!m.matched || m.confidence < LLM_CONFIDENCE_THRESHOLD || m.matchCount < (m.words || []).length) continue;
    if (findContainingTitleSibling(headingText, v.title, { shows: options.shows })) continue;
    return { title: v.title, confidence: m.confidence, proof: venueName };
  }
  return null;
}

function normalizePhrase(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').replace(/^the /, '').trim();
}

module.exports = {
  validatePageMatchesShow,
  matchDerivedTitleVariant,
  titleWordsMatchWithConfidence,
  parseYesNo,
  extractYearFromUrl,
  LLM_CONFIDENCE_THRESHOLD,
};
