#!/usr/bin/env node
/**
 * Backfill cast data via web search + LLM extraction.
 *
 * For shows where IBDB doesn't have data (Off-Broadway, West End),
 * searches the web for cast/credits pages and uses an LLM to extract
 * structured cast data.
 *
 * Usage:
 *   node scripts/backfill-cast-web.js [options]
 *
 * Options:
 *   --category=CAT     Filter: off-broadway, west-end (default: both)
 *   --dry-run          Show what would be processed
 *   --force            Re-process shows with existing cast files
 *   --rotate=N         Shift the --limit window by N windows (unattended runs)
 *   --show-filter=ID   Process a single show, or several as a comma-separated list (no spaces)
 *   --direct-only      Only read pages already known for shows on stage with no cast (theater sites,
 *                      TodayTix, SeatPlan): no search, and a show left empty is not stamped (BRO-10240)
 *   --limit=N          Max shows to process (default: unlimited)
 *
 * Requires: a scraping provider key, ANTHROPIC_API_KEY (or GEMINI_API_KEY)
 */

require('./lib/cli-help').exitOnHelp(module); // --help used to start a real run (BRO-9791)
require('./lib/llm-usage-install'); // LLM spend meter: before any client is built (BRO-5043)
const fs = require('fs');
const path = require('path');
const https = require('https');

// Load .env if available (launchd/cron/worktree runs don't inherit a login shell)
require('./lib/load-env').loadEnv();

const { serpQuery } = require('./lib/url-discovery');
const { worthResolving, PER_SEARCH_MAX } = require('./lib/serp-opaque-resolve');
const { isLondonMarket } = require('./lib/venue-classification');
const {
  castWebSkipReason,
  castSearchLocation,
  validateCastSourceUrl,
  validateCastPageContext,
  validateCastExtraction,
  isOperaSourceUrl,
  scoreSerpResult,
  SERP_MIN_SCORE,
  isViableCastExtraction,
} = require('./lib/cast-extraction-guards');
const { GEMINI_FLASH, CLAUDE_HAIKU } = require('./lib/models');
const { shouldTombstone, shouldAbortMassWipe, CAST_NOT_APPLICABLE_SHOW_IDS } = require('./lib/cast-tombstone');
const { selectShowsByFilter } = require('./lib/cast-show-filter');
const { crossCheckCast, loadEvidenceTexts } = require('./lib/cast-review-crosscheck');
const { cleanRole } = require('./lib/cast-role');
const { tourCastFromHtml, tourCastUrl, tourCastDue, tourCastChanged, isOtherCompany } = require('./lib/tour-cast');
const { directCastPages, isStoredOwnSite, namesPrintedIn, tidyKnownCast, betterCast, knownPagePrompt, isLongRun } = require('./lib/cast-direct-sources');
const { castRecheckDue, recheckReplaces } = require('./lib/cast-page-gaps');
const { geminiThinkingOff } = require('./lib/llm-batch.js'); // 2.x: thinkingBudget 0, 3.x: thinkingLevel minimal (BRO-7511)

const SHOWS_FILE = path.join(__dirname, '..', 'data', 'shows.json');
const CAST_DIR = path.join(__dirname, '..', 'data', 'cast');
const { isStaleEmptyCastFile, isTombstoneShape } = require('./lib/rotate-show-window');
function readCastFile(id) {
  try { return JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${id}.json`), 'utf8')); } catch { return null; }
}
// Non-force runs may write only where there is no cast file or only a tombstone (BRO-7381).
function mayOverwrite(id) {
  if (!fs.existsSync(path.join(CAST_DIR, `${id}.json`))) return true;
  return isTombstoneShape(readCastFile(id));
}
const REVIEW_TEXTS_DIR = path.join(__dirname, '..', 'data', 'review-texts');

// Parse CLI arguments
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const force = args.includes('--force');
const directOnly = args.includes('--direct-only');

function getArgValue(prefix) {
  const arg = args.find(a => a.startsWith(prefix));
  if (!arg) return null;
  return arg.includes('=') ? arg.split('=')[1] : args[args.indexOf(arg) + 1];
}

const categoryFilter = getArgValue('--category');
const showFilter = getArgValue('--show-filter');
const limit = parseInt(getArgValue('--limit') || '0', 10);

// Rate limiting
const SERP_DELAY_MS = 1000;
const LLM_DELAY_MS = 500;
const FETCH_DELAY_MS = 1000;

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ============================================================================
// HTTP helpers
// ============================================================================

function httpRequest(url, options = {}) {
  return new Promise((resolve, reject) => {
    const timeout = options.timeout || 30000;
    const urlObj = new URL(url);
    const proto = urlObj.protocol === 'https:' ? https : require('http');
    const reqOptions = {
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      method: options.method || 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; BroadwayScorecard/1.0)',
        ...(options.headers || {}),
      },
      timeout,
    };
    const req = proto.request(reqOptions, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    if (options.body) req.write(options.body);
    req.end();
  });
}

// ============================================================================
// SERP search via ScrapingBee
// ============================================================================

async function searchCast(show, shows, { serp = serpQuery } = {}) {
  const { title, category } = show;
  const year = (show.openingDate || show.previewsStartDate || '').slice(0, 4);
  const isWestEnd = isLondonMarket(category);
  const location = castSearchLocation(show, isWestEnd);

  // Broad query — no site: filters (they eliminate too many valid results for OB/WE)
  const query = `"${title}" cast ${year || ''} ${location}`.trim();

  // BRO-10236: Scrapingdog hides ~8 in 10 links behind Google tokens. Ask for them to be opened, and
  // count the ones about this show that stay hidden: a search we could not read proves nothing.
  const hidden = [];
  const results = await serp(query, { resolveOpaque: true, hiddenRows: hidden });
  if (!results) throw new Error('every search provider failed');
  // Headlines drop the subtitle ("Heated Rivalry parody cast"), so match on the part before it.
  const shortTitle = title.split(/:\s|\s[–—-]\s/)[0];
  // When a full set of links did open, the rest is Google's long tail: the pages read decide.
  const opened = results.filter(r => r.tokenResolved).length;
  const hiddenRelevant = opened >= PER_SEARCH_MAX ? 0 : hidden.filter(r => worthResolving(r, `"${shortTitle}"`)).length;

  // Score via shared lib so tests can verify historical bad URLs would be
  // rejected (see tests/unit/cast-extraction-guards.test.mjs). Pass year +
  // category so the lib's year-mismatch and market-mismatch defenses can
  // fire (added 2026-05-24).
  const scored = results.map(r => scoreSerpResult(r, { ...show, year }, shows));

  const picked = scored
    .filter(r => r.score >= SERP_MIN_SCORE && r.url)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(r => ({ url: r.url, title: r.title }));
  return Object.assign(picked, { hiddenRelevant });
}

// ============================================================================
// Page fetching via the shared provider chain (BRO-32: no direct ScrapingBee,
// so a quota-exhausted tier, BRO-2517, falls through inside fetchPage()).
// ============================================================================

async function fetchPageTextViaChain(url, fetchOpts = {}) {
  try {
    const { fetchPage } = require('./lib/scraper');
    const { stripHtml } = require('./lib/article-extractor');
    const r = await fetchPage(url, fetchOpts);
    if (!r || !r.content) return null;
    let text;
    if (r.format === 'html') {
      // Same targeted sections the old ScrapingBee extract_rules pulled, so nav/footer
      // noise does not eat the 20k budget on long pages.
      const $ = require('cheerio').load(r.content);
      const picked = $('main, article, .cast, .credits, .people, [class*="cast"], [class*="credit"], [id*="cast"], .show-detail, .production-detail').text();
      text = picked && picked.trim().length > 200 ? picked : stripHtml(r.content);
    } else {
      text = r.content;
    }
    return text.replace(/\s+/g, ' ').substring(0, 20000);
  } catch (e) {
    console.log(`  Provider-chain fetch failed: ${e.message}`);
    return null;
  }
}

async function fetchPageText(url) {
  // BWW and Lortel need JS rendering for dynamic content
  const needsJs = url.includes('broadwayworld.com') || url.includes('lortel.org');
  return fetchPageTextViaChain(url, needsJs ? { renderJs: true } : { renderJs: false });
}

// ============================================================================
// LLM cast extraction
// ============================================================================

async function extractCastWithLLM(pageText, showTitle, showYear, showVenue) {
  const yearLine = showYear ? `Year/season: ${showYear}` : '';
  const venueLine = showVenue ? `Venue/market: ${showVenue}` : '';

  // Wrong-show defense: instruct LLM to refuse when page is about a different
  // production sharing the title. The web-search backfill has historically
  // grabbed pages for: Met Opera productions with the same name (Kavalier &
  // Clay), other shows by the same creative (Sting → "The Last Ship"), or
  // older productions of a same-titled play (Pride 2009 vs Pride 2026 WE).
  const prompt = `Extract the cast members from this web page about the show "${showTitle}".
${yearLine}
${venueLine}

WHEN TO RETURN AN EMPTY ARRAY []:
- The page is about a DIFFERENT show that shares the title (e.g. an opera with the same name, an older revival in a different year, a touring production at a different venue).
- The page is about a different show ENTIRELY (e.g. a "related links" or "you might also like" page).
- The page is an actor's biography page, news article about unrelated cast announcement, or general theatre news.
- The page has cast for a show but the show name / year / venue clearly does not match the target.
- You can't find named cast members, only ensemble or staff.

EXTRACTION RULES (when the page IS about the right show):
- Return ONLY a JSON array of objects with "name" and "role" fields.
- ALWAYS include the role/character name for each actor. If roles are listed, use them.
- Only include named PRINCIPAL roles — exclude ensemble, chorus, swings, standbys, understudies, and unnamed roles.
- If multiple actors play the SAME role (alternates), include only the FIRST actor listed for that role.
- Each person should appear only ONCE in the output.
- The "role" field MUST be a character name (e.g. "Hamlet", "Pegeen Mike") — NEVER a cast-list column header ("Original", "Replacement", "Standby"), NEVER another show title (e.g. "Bridgerton", "Top Boy"), NEVER a biography snippet ("in his first professional role"). If you can't find a real character name, omit the role field.
- "name" MUST be in natural first-last order (e.g. "Gethin Jenkins"), NEVER LASTNAME-FIRSTNAME ("Jenkins Gethin") — if the page lists names "LASTNAME, FIRSTNAME", reverse them.

Example output:
[{"name": "John Smith", "role": "Hamlet"}, {"name": "Jane Doe", "role": "Ophelia"}]

Web page text:
${pageText}`;
  return askForCast(prompt);
}

async function askForCast(prompt) {
  // Try Gemini first (cheapest), then Anthropic
  const geminiKey = process.env.GEMINI_API_KEY;
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (geminiKey) {
    try {
      return await callGemini(prompt, geminiKey);
    } catch (e) {
      console.log(`  Gemini failed: ${e.message}`);
    }
  }

  if (anthropicKey) {
    try {
      return await callAnthropic(prompt, anthropicKey);
    } catch (e) {
      console.log(`  Anthropic failed: ${e.message}`);
    }
  }

  throw new Error('No LLM API key available (GEMINI_API_KEY or ANTHROPIC_API_KEY)');
}

function deriveVenueLabel(category, venue) {
  const label = deriveMarketLabel(category);
  // Name the actual venue when known so the LLM can reject a same-titled
  // production at another theatre (Globe vs RSC Stratford, 2026-10-05).
  return label && venue ? `${venue} (${label})` : label;
}

function deriveMarketLabel(category) {
  if (!category) return null;
  if (category === 'broadway') return 'Broadway';
  if (category === 'off-broadway') return 'Off-Broadway, New York';
  if (category === 'tour') return 'North American touring production (use the touring cast, not the Broadway or original cast)';
  if (category === 'west-end' || category === 'off-west-end') return 'West End, London';
  return category;
}

async function callGemini(prompt, apiKey) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_FLASH}:generateContent?key=${apiKey}`;
  const result = await httpRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.1, maxOutputTokens: 2000, thinkingConfig: geminiThinkingOff(GEMINI_FLASH) }
    }),
  });

  if (result.statusCode !== 200) throw new Error(`Gemini HTTP ${result.statusCode}`);
  const json = JSON.parse(result.body);
  const text = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return parseJsonFromLLM(text);
}

async function callAnthropic(prompt, apiKey) {
  const result = await httpRequest('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: CLAUDE_HAIKU,
      max_tokens: 2000,
      temperature: 0.1,
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (result.statusCode !== 200) throw new Error(`Anthropic HTTP ${result.statusCode}`);
  const json = JSON.parse(result.body);
  const text = json.content?.[0]?.text || '';
  return parseJsonFromLLM(text);
}

function parseJsonFromLLM(text) {
  // Extract JSON array from LLM response (may have markdown fences)
  // Use first [ and last ] to capture full array (lazy regex truncates nested objects)
  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket === -1 || lastBracket === -1 || lastBracket <= firstBracket) return [];

  try {
    const arr = JSON.parse(text.substring(firstBracket, lastBracket + 1));
    if (!Array.isArray(arr)) return [];
    // Validate structure
    return arr.filter(m =>
      typeof m.name === 'string' && m.name.length > 1 && m.name.length < 100 &&
      (!m.role || (typeof m.role === 'string' && m.role.length < 200))
    );
  } catch {
    return [];
  }
}

// ============================================================================
// Main
// ============================================================================

// ============================================================================
// Pages we already know (BRO-10240): no search engine involved
// ============================================================================

let venueInfoCache;
function venueInfo() {
  if (venueInfoCache === undefined) {
    try { venueInfoCache = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'venue-info.json'), 'utf8')); } catch { venueInfoCache = null; }
  }
  return venueInfoCache;
}

// Free direct read only: a site that refuses us is left alone, never paid for.
async function fetchKnownPage(url) {
  try {
    return (await require('./lib/scraper').fetchPage(url, { directOnly: true, skipVerify: true })).content;
  } catch { return null; }
}

const knownPageAsks = { answered: 0, failed: 0 };
const DIRECT_ENOUGH = 8; // a list this long is not just the leads
/** Cast from pages we already know, or null (see betterCast for which list wins). */
async function castFromKnownPages(show, shows, services = {}) {
  const ask = services.askForCast || askForCast;
  let best = null;
  // A tour's listing page prints its company as plain "NAME (Role)", so no model is needed (BRO-10282).
  const tourUrl = tourCastUrl(show);
  if (tourUrl) {
    const { ok, reasons, cleaned } = validateCastExtraction(tourCastFromHtml(await (services.fetchHtml || fetchKnownPage)(tourUrl)), show.title);
    console.log(`  Tour page: ${ok ? `${(cleaned || []).length} names` : reasons.join(', ')}: ${tourUrl}`);
    if (ok && isViableCastExtraction(cleaned)) return { fetchFailed: false, cast: cleaned, sourceUrl: tourUrl, direct: true };
  }
  for await (const page of directCastPages(show, { shows, venueInfo: services.venueInfo || venueInfo(), fetchHtml: services.fetchHtml || fetchKnownPage, log: (m) => console.log(m) })) {
    let cast;
    try {
      cast = await ask(knownPagePrompt(show, page.excerpt));
    } catch (e) {
      console.log(`  LLM error: ${e.message}`);
      knownPageAsks.failed++;
      continue;
    }
    knownPageAsks.answered++;
    const { ok, reasons, cleaned } = validateCastExtraction(tidyKnownCast(namesPrintedIn(cast, page.excerpt), page.excerpt), show.title);
    console.log(`  Known page (${page.kind}): ${ok ? `${cleaned.length} names` : reasons.join(', ')}: ${page.url}`);
    if (!ok || !isViableCastExtraction(cleaned)) continue;
    best = betterCast(best, { fetchFailed: false, cast: cleaned, sourceUrl: page.url, direct: true });
    if (best.cast.length >= DIRECT_ENOUGH) break;
  }
  return best;
}

// Returns { fetchFailed, cast, sourceUrl? }. fetchFailed distinguishes a
// transient failure (SERP error, page fetch error, LLM error, or a blocked/
// too-short page we can't actually read) from a genuine empty (search
// succeeded and every candidate page was read and cleanly rejected, or 0
// search results came back) — mirrors backfill-cast.js's IBDB fix (#712).
// Only genuine empties should be tombstoned; shouldTombstone() reads this.
async function processShow(show, shows = [], services = {}) {
  const skipReason = castWebSkipReason(show);
  if (skipReason) return { skipped: true, reason: skipReason, cast: [] };
  const search = services.searchCast || searchCast;
  const fetchText = services.fetchPageText || fetchPageText;
  const extract = services.extractCastWithLLM || extractCastWithLLM;
  const delay = services.sleep || sleep;
  const year = show.openingDate ? show.openingDate.split('-')[0] :
    show.previewsStartDate ? show.previewsStartDate.split('-')[0] : null;

  // Only for a show on stage: these pages describe today's production, not a closed one's.
  if (services.castFromKnownPages && (show.status === 'open' || show.status === 'previews' || tourCastDue(show, null))) {
    const known = await services.castFromKnownPages(show, shows);
    if (known) return known;
    if (services.directOnly) return { fetchFailed: true, cast: [] };
  }

  // Step 1: Search for cast pages
  console.log(`  Searching for cast pages...`);
  let searchResults;
  try {
    searchResults = await search(show, shows);
  } catch (e) {
    console.log(`  SERP error: ${e.message}`);
    return { fetchFailed: true, cast: [] };
  }

  // Set by searchCast: results about this show whose link the provider hid (BRO-10236).
  const hiddenRelevant = searchResults.hiddenRelevant || 0;
  if (searchResults.length === 0) {
    console.log(hiddenRelevant ? `  No readable results, ${hiddenRelevant} about this show had a hidden link` : `  No search results found`);
    return { fetchFailed: hiddenRelevant > 0, cast: [] };
  }

  // Step 2: Fetch page text and extract cast
  let anyTransientFailure = hiddenRelevant > 0;

  for (const sr of searchResults) {
    const sourceCheck = validateCastSourceUrl(sr.url, show, shows);
    if (!sourceCheck.ok) {
      console.log(`  Skipping source (${sourceCheck.reason}): ${sr.url}`);
      continue;
    }
    // Skip opera-publication domains for non-opera shows entirely — saves
    // the ScrapingBee fetch + LLM call. Kavalier-Clay landed on parterre.com
    // and the LLM extracted Met Opera cast; this blocks the same class of
    // mistake at the source.
    if (isOperaSourceUrl(sr.url)) {
      console.log(`  Skipping opera-domain source: ${sr.url}`);
      continue;
    }

    console.log(`  Fetching: ${sr.url}`);
    await delay(FETCH_DELAY_MS);

    let pageText;
    try {
      pageText = await fetchText(sr.url);
    } catch (e) {
      console.log(`  Fetch error: ${e.message}`);
      anyTransientFailure = true;
      continue;
    }

    // fetchPageText also returns null on a non-200 (blocked/rate-limited)
    // response without throwing — treat that the same as a fetch error, not
    // as "page confirmed empty."
    if (!pageText || pageText.length < 100) {
      console.log(`  Page too short or blocked (${(pageText || '').length} chars)`);
      anyTransientFailure = true;
      continue;
    }

    const contextCheck = validateCastPageContext(pageText, show, shows, { ownSite: isStoredOwnSite(sr.url, show), url: sr.url });
    if (!contextCheck.ok) {
      console.log(`  Rejected page (${contextCheck.reason})`);
      // Uncorroborated pages do not prove this production has no cast.
      // Preserve existing data and allow a retry instead of tombstoning.
      anyTransientFailure = true;
      continue;
    }

    // Step 3: LLM extraction
    console.log(`  Extracting cast via LLM...`);
    await delay(LLM_DELAY_MS);

    let cast;
    try {
      cast = await extract(pageText, show.title, year, deriveVenueLabel(show.category, show.venue));
    } catch (e) {
      console.log(`  LLM error: ${e.message}`);
      anyTransientFailure = true;
      continue;
    }

    // Step 4: Contamination guards — reject wrong-show extractions even if
    // the LLM dutifully returned cast. Cleaned drops safe-to-strip column-
    // header roles (e.g. "Original" / "Standby") without failing the page.
    const { ok, reasons, cleaned } = validateCastExtraction(cast, show.title);
    if (!ok) {
      console.log(`  Rejected (${reasons.join(', ')}) — trying next page...`);
      continue;
    }

    if (isViableCastExtraction(cleaned)) {
      console.log(`  Found ${cleaned.length} cast members`);
      return {
        fetchFailed: false,
        cast: cleaned,
        sourceUrl: sr.url,
      };
    }
    console.log(`  Only ${cleaned.length} members found, trying next page...`);
  }

  return { fetchFailed: anyTransientFailure, cast: [] };
}

async function main() {
  // No rush here, so open hidden Google links slowly enough not to be blocked (BRO-10236).
  process.env.SERP_OPAQUE_RESOLVE_GAP_MS ||= '12000';
  console.log('='.repeat(60));
  console.log('BACKFILL CAST DATA VIA WEB SEARCH');
  console.log('='.repeat(60));

  if (dryRun) console.log('  MODE: dry-run');
  if (force) console.log('  MODE: force');
  if (categoryFilter) console.log('  Category:', categoryFilter);
  if (showFilter) console.log('  Show filter:', showFilter);
  if (limit) console.log('  Limit:', limit);
  console.log('');

  // Load shows
  const showsData = JSON.parse(fs.readFileSync(SHOWS_FILE, 'utf8'));
  let shows = showsData.shows;
  console.log(`  Total shows: ${shows.length}`);

  // BRO-5277: drop cast files whose show left shows.json (retired or renamed
  // rows used to leave wrong-production casts behind). Refuses on a stub
  // shows.json; whole-run no-op on a dry run.
  if (!dryRun) {
    const { pruneOrphanCastFiles } = require('./prune-orphan-cast-files');
    const pruned = pruneOrphanCastFiles({ castDir: CAST_DIR, showsFile: SHOWS_FILE, apply: true });
    if (pruned.refused) console.log(`  Orphan cast prune skipped: ${pruned.refused}`);
    else if (pruned.prune.length) console.log(`  Pruned ${pruned.prune.length} orphan cast file(s): ${pruned.prune.join(', ')}`);
  }

  // Filter to target shows
  if (showFilter) {
    // --show-filter takes one id/slug or a comma-separated list (BRO-2517).
    const { matched, missing } = selectShowsByFilter(shows, showFilter);
    if (matched.length === 0) { console.error(`No show found: ${showFilter}`); process.exit(1); }
    if (missing.length) console.warn(`  WARNING: ${missing.length} --show-filter id(s) not found: ${missing.join(', ')}`);
    shows = matched;
  } else {
    // Default: OB + WE shows
    shows = shows.filter(s => {
      const cat = s.category || 'broadway';
      if (categoryFilter && cat !== categoryFilter) return false;
      if (!categoryFilter && cat === 'broadway') return false; // Skip Broadway (use IBDB)
      return true;
    });
  }

  if (directOnly) {
    // Unlike the search run, an old "nothing found" stamp does not hold a show back here.
    const { pageHasCast } = require('./lib/cast-page-gaps');
    shows = shows.filter(s => (tourCastDue(s, readCastFile(s.id)) && !CAST_NOT_APPLICABLE_SHOW_IDS.has(s.id)) || castRecheckDue(s, readCastFile(s.id)) || (s.status === 'open' || s.status === 'previews')
      && ['off-broadway', 'west-end', 'off-west-end'].includes(s.category)
      && !CAST_NOT_APPLICABLE_SHOW_IDS.has(s.id) && !pageHasCast(readCastFile(s.id)) && mayOverwrite(s.id));
  }

  shows = shows.filter(show => {
    const reason = castWebSkipReason(show);
    if (reason) console.log(`  Skipping ${show.id} (${reason})`);
    return !reason;
  });

  // Skip shows that already have a cast file unless --force — applies even
  // under --show-filter, matching backfill-cast.js's pattern. Without this,
  // `--show-filter=X` (no --force) on a show with a populated cast file would
  // reprocess and could tombstone it with no backup and no circuit-breaker
  // check (both are gated on `force` below) — undercutting this fix's whole
  // purpose for the single-show retry case an operator is most likely to hit.
  if (!force && !directOnly) {
    const beforeExisting = shows.length;
    // BRO-7381: a show on stage now whose empty cast file is over a month old is retried.
    let staleRetries = 0;
    shows = shows.filter(s => {
      const p = path.join(CAST_DIR, `${s.id}.json`);
      if (!fs.existsSync(p)) return true;
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return false; }
      if (isStaleEmptyCastFile(parsed, s)) { staleRetries++; return true; }
      return false;
    });
    if (staleRetries > 0) console.log(`  Retrying ${staleRetries} on-stage show(s) whose empty cast file is over a month old`);
    const skippedExisting = beforeExisting - shows.length;
    if (skippedExisting > 0) {
      console.log(`  Skipping ${skippedExisting} show(s) with existing cast file (use --force to reprocess)`);
    }
  }

  // Hand-verified cast files (source starts with "manual") are never reprocessed,
  // even under --force: the SERP backfill is what produced the wrong-production
  // casts they replace (BRO-5606).
  shows = shows.filter(s => {
    try {
      const src = JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${s.id}.json`), 'utf8')).source;
      return !(typeof src === 'string' && src.startsWith('manual'));
    } catch { return true; }
  });

  // BRO-7381: --rotate=N moves the start of the --limit window by N windows (scripts/lib/rotate-show-window.js).
  const rotateArg = getArgValue('--rotate');
  if (rotateArg !== undefined && rotateArg !== null && rotateArg !== '') {
    // Shows on stage now take the window first (BRO-7381, Dec 2026); the rest rotate behind them.
    shows = require('./lib/rotate-show-window').prioritizeOnStage(shows, limit, parseInt(rotateArg, 10));
    // BRO-9826: a show whose app cast never reached its page is retried every week, in every
    // category this job covers. --rotate moves once per 3-week category cycle, so step by week here.
    if (!force && !showFilter) {
      const { gapShowsFirst } = require('./lib/cast-page-gaps');
      const eligible = showsData.shows.filter(s => !castWebSkipReason(s));
      shows = gapShowsFirst(shows, eligible, readCastFile, { step: Math.floor(Date.now() / 604800000), ...(limit > 0 && limit < 30 ? { slots: Math.ceil(limit / 2) } : {}) });
    }
  }
  if (limit > 0) shows = shows.slice(0, limit);

  console.log(`  Shows to process: ${shows.length}`);
  if (shows.length === 0) { console.log('Nothing to do.'); return; }

  if (dryRun) {
    shows.forEach(s => console.log(`  Would process: ${s.id} (${s.title}) [${s.category}]`));
    console.log(`\n  Total: ${shows.length}`);
    return;
  }

  // Only eligible work needs credentials or a writable cast directory.
  const hasSerp = !!(process.env.SCRAPINGDOG_API_KEY || process.env.SCRAPINGBEE_API_KEY || process.env.BRIGHTDATA_TOKEN);
  const hasLLM = !!process.env.GEMINI_API_KEY || !!process.env.ANTHROPIC_API_KEY;
  if (!hasSerp && !directOnly) { console.error('A scraping provider key (SCRAPINGDOG_API_KEY / SCRAPINGBEE_API_KEY / BRIGHTDATA_TOKEN) required'); process.exit(1); }
  if (!hasLLM) { console.error('GEMINI_API_KEY or ANTHROPIC_API_KEY required'); process.exit(1); }
  console.log(`  SERP: provider chain | LLM: ${process.env.GEMINI_API_KEY ? 'Gemini Flash' : 'Claude Haiku'}`);
  if (!fs.existsSync(CAST_DIR)) fs.mkdirSync(CAST_DIR, { recursive: true });

  // Mass-wipe circuit breaker (--force only): count how many shows about to
  // be reprocessed currently have a populated cast file, mirroring
  // backfill-cast.js's guard (task #712 — the same bug class).
  let populatedBefore = 0;
  if (force) {
    for (const s of shows) {
      try {
        const existing = JSON.parse(fs.readFileSync(path.join(CAST_DIR, `${s.id}.json`), 'utf8'));
        if (Array.isArray(existing.openingNightCast) && existing.openingNightCast.length > 0) populatedBefore++;
      } catch { /* no existing file or unreadable — not "populated" */ }
    }
  }
  const wipedBackups = [];

  // Process shows
  let success = 0, failed = 0, skipped = 0;

  for (let i = 0; i < shows.length; i++) {
    const show = shows[i];
    console.log(`\n[${i + 1}/${shows.length}] ${show.title} (${show.id}) [${show.category}]`);

    try {
      const castBefore = JSON.stringify(readCastFile(show.id));
      const result = await processShow(show, showsData.shows, { castFromKnownPages, directOnly });
      if (result.skipped) { skipped++; continue; }

      if (!result.cast || !isViableCastExtraction(result.cast)) {
        // A transient failure (SERP/fetch/LLM error, blocked page) must NOT
        // be tombstoned — a tombstone permanently blocks re-scraping (default
        // runs skip shows with an existing cast file), so one bad run would
        // empty a show forever. Same class as the IBDB Hamilton incident.
        if (directOnly) { console.log('  No known page lists a cast'); skipped++; continue; }
        if (!shouldTombstone(result)) {
          console.log(`  Transient search/fetch failure — NOT tombstoning; will retry next run`);
          // A stale-tombstone retry that failed: stamp the attempt so it waits another month (BRO-7381).
          if (!force) {
            const existing = readCastFile(show.id);
            if (existing && isTombstoneShape(existing)) {
              existing.lastAttemptAt = new Date().toISOString();
              fs.writeFileSync(path.join(CAST_DIR, `${show.id}.json`), JSON.stringify(existing, null, 2) + '\n');
            }
          }
          failed++;
          continue;
        }
        if (!force && !mayOverwrite(show.id)) { console.log('  Cast file changed during the run; leaving it alone'); skipped++; continue; }

        console.log(`  No usable cast data found`);

        // Back up the existing file before overwriting IF it was populated —
        // the mass-wipe circuit breaker below needs to be able to restore it.
        const existingPath = path.join(CAST_DIR, `${show.id}.json`);
        let wasPopulated = false;
        if (force && fs.existsSync(existingPath)) {
          try {
            const existingRaw = fs.readFileSync(existingPath, 'utf8');
            const existingParsed = JSON.parse(existingRaw);
            if (Array.isArray(existingParsed.openingNightCast) && existingParsed.openingNightCast.length > 0) {
              wasPopulated = true;
              wipedBackups.push({ path: existingPath, content: existingRaw });
            }
          } catch { /* unreadable existing file — nothing to back up */ }
        }

        // Genuine empty (search/pages checked, nothing usable found): write
        // an empty tombstone so we don't re-process a show that truly has none.
        const tombstone = {
          showId: show.id,
          source: 'web-search',
          scrapedAt: new Date().toISOString(),
          openingNightCast: [],
          currentCast: null,
        };
        fs.writeFileSync(
          path.join(CAST_DIR, `${show.id}.json`),
          JSON.stringify(tombstone, null, 2) + '\n'
        );
        skipped++;

        if (wasPopulated && shouldAbortMassWipe(populatedBefore, wipedBackups.length)) {
          console.error(`\nMASS-WIPE CIRCUIT BREAKER: ${wipedBackups.length}/${populatedBefore} previously-populated cast files came back empty this run.`);
          console.error(`   Restoring all ${wipedBackups.length} and aborting before more damage.`);
          for (const b of wipedBackups) fs.writeFileSync(b.path, b.content);
          process.exit(1);
        }
        continue;
      }

      // Reviews are independent evidence of who is in the production. A scraped list
      // that none of >=3 full reviews names is another production's cast
      // (King of the Yees, Oct 2026: profiletheatre.org's cast written for Signature).
      // A tour's own page is this season's company; its reviews are often of an earlier one (BRO-10282).
      const castCheck = result.sourceUrl === tourCastUrl(show) ? { verdict: 'ok' } : crossCheckCast(result.cast, loadEvidenceTexts(path.join(REVIEW_TEXTS_DIR, show.id)));
      if (castCheck.verdict === 'contradicted') {
        console.log(`  Cast from ${result.sourceUrl} is named in none of ${castCheck.texts} reviews (${castCheck.missing.slice(0, 3).join(', ')}...) — NOT writing`);
        failed++;
        continue;
      }

      if (isOtherCompany(show, result.cast, showsData.shows, readCastFile)) {
        console.log(`  Cast from ${result.sourceUrl} is another production's company, not the tour's — NOT writing`);
        failed++;
        continue;
      }
      const tourRefresh = result.sourceUrl === tourCastUrl(show) && tourCastDue(show, readCastFile(show.id))
        && JSON.stringify(readCastFile(show.id)) === castBefore;
      if (tourRefresh && !tourCastChanged(readCastFile(show.id), result.cast.map(m => ({ name: m.name, role: cleanRole(m.role) })))) { console.log('  Same company as before'); skipped++; continue; }

      const recheck = directOnly && castRecheckDue(show, readCastFile(show.id)) && JSON.stringify(readCastFile(show.id)) === castBefore;
      if (recheck && !recheckReplaces(readCastFile(show.id), result.cast)) { console.log('  Page lists fewer people than we hold; leaving it alone'); skipped++; continue; }

      // Another job may have written this show's cast since selection (BRO-7381): never overwrite it.
      if (!force && !tourRefresh && !recheck && !mayOverwrite(show.id)) { console.log('  Cast file changed during the run; leaving it alone'); skipped++; continue; }

      // Today's page of a long run lists tonight's cast, not the opening night one.
      const onStage = show.status === 'open' || show.status === 'previews';
      const longRun = result.direct && onStage && (isLongRun(show) || !!tourCastUrl(show));
      // Write cast file in standard format
      const keptOpening = longRun ? ((readCastFile(show.id) || {}).openingNightCast || []) : [];
      const castFile = {
        showId: show.id,
        source: 'web-search',
        sourceUrl: result.sourceUrl,
        scrapedAt: new Date().toISOString(),
        openingNightCast: longRun ? keptOpening : result.cast.map(m => ({
          name: m.name,
          role: cleanRole(m.role),
        })),
        ...(longRun ? { currentCastUpdatedAt: new Date().toISOString().slice(0, 10) } : {}),
        currentCast: onStage
          ? result.cast.map(m => ({ name: m.name, role: cleanRole(m.role) }))
          : null,
      };

      fs.writeFileSync(
        path.join(CAST_DIR, `${show.id}.json`),
        JSON.stringify(castFile, null, 2) + '\n'
      );
      console.log(`  Saved: ${result.cast.length} cast members`);
      success++;

    } catch (e) {
      console.log(`  Error: ${e.message}`);
      failed++;
    }

    // Rate limit
    if (i < shows.length - 1) await sleep(directOnly ? 0 : SERP_DELAY_MS);
  }

  // Summary
  console.log('\n' + '='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));
  console.log(`  Success:  ${success}`);
  console.log(`  No data:  ${skipped}`);
  console.log(`  Failed:   ${failed}`);
  console.log(`  Total:    ${shows.length}`);
  if (directOnly && knownPageAsks.failed >= 3 && !knownPageAsks.answered) {
    console.error('Every model call failed, so no page could be read');
    process.exitCode = 1;
  }

  // GitHub Actions output
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `success_count=${success}\n`);
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `total_processed=${shows.length}\n`);
  }
}

module.exports = { processShow, searchCast, castFromKnownPages };

if (require.main === module) {
  main().catch(e => {
    console.error('Fatal error:', e);
    process.exit(1);
  }).finally(() => require('./lib/scraper').cleanup());
}
