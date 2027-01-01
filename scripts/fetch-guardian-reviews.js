#!/usr/bin/env node
// GUARD-A-DISPOSITION (BRO-2158): live but enrichment-only. Writes only to review files already resolved by known showId (review.filePath); never creates files from cross-show discovery, so Guard A does not apply.
/**
 * Fetch Guardian Reviews via Open Platform API
 *
 * The Guardian provides a free Open Platform API that returns full article content.
 * This is much more reliable than scraping since it's official API access.
 *
 * API Documentation: https://open-platform.theguardian.com/documentation/
 * API Key Registration: https://open-platform.theguardian.com/access/
 *
 * Usage:
 *   # Test with a few reviews first
 *   GUARDIAN_API_KEY=your-key node scripts/fetch-guardian-reviews.js --limit=2
 *
 *   # Process all Guardian reviews without fullText
 *   GUARDIAN_API_KEY=your-key node scripts/fetch-guardian-reviews.js
 *
 *   # Process specific shows
 *   GUARDIAN_API_KEY=your-key node scripts/fetch-guardian-reviews.js --shows=hamilton-2015,wicked-2003
 *
 *   # Dry run (don't save changes)
 *   GUARDIAN_API_KEY=your-key node scripts/fetch-guardian-reviews.js --dry-run
 *
 * Environment Variables:
 *   GUARDIAN_API_KEY - Required. Get one at https://open-platform.theguardian.com/access/
 *
 * Rate Limits:
 *   Free tier: 12 calls per second, 5000 calls per day
 *   Developer tier: Higher limits available
 */

require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
const fs = require('fs');
const { stripTags } = require('./lib/article-extractor');
const { readReviewForUpdate, persistReviewSnapshot } = require('./lib/persist-review-snapshot');
const { laneBypasses } = require('./lib/opening-night-lane/trust-model');
const path = require('path');
const https = require('https');
const { listShowDirs } = require('./lib/list-show-dirs');
const { setExtractedScore } = require('./lib/score-routing');
const { isArticleOutsideProductionWindow } = require('./lib/date-guard');
const { applyGuardianApiDate, markGuardianDateAsked } = require('./lib/guardian-api-result');
const { shouldSkipWrongProductionAudit } = require('./lib/review-guards');
const { invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { guardianFetchEligibility, shouldFailRun } = require('./lib/guardian-fetch-eligibility');
const { GUARDIAN_API_FIELDS, GUARDIAN_API_TAGS, applyGuardianPublication, applyGuardianTone } = require('./lib/guardian-publication');

// Lazy show lookup so the Guardian fetcher can reject a prior-production article
// the API returns for a revival's stale slug (see updateReviewFile date guard).
let _showMap = null;
function getShow(showId) {
  if (!_showMap) {
    _showMap = {};
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(CONFIG.reviewTextsDir, '..', 'shows.json'), 'utf8'));
      const shows = Array.isArray(raw) ? raw : (raw.shows || []);
      for (const s of shows) if (s && s.id) _showMap[s.id] = s;
    } catch (e) {
      console.warn(`  ⚠️  Could not load shows.json for date guard: ${e.message}`);
    }
  }
  return _showMap[showId] || null;
}

// Configuration
const CONFIG = {
  apiKey: process.env.GUARDIAN_API_KEY || '',
  baseUrl: 'https://content.guardianapis.com',
  reviewTextsDir: 'data/review-texts',
  rateLimitDelay: 100, // ms between requests (12 calls/sec = ~83ms min)
  minTextLength: 500,
};

// Parse CLI arguments
const args = process.argv.slice(2);
const CLI = {
  dryRun: args.includes('--dry-run'),
  backfillRatings: args.includes('--backfill-ratings'),
  limit: (() => {
    const limitArg = args.find(a => a.startsWith('--limit='));
    return limitArg ? parseInt(limitArg.split('=')[1]) : 0;
  })(),
  shows: (() => {
    const showsArg = args.find(a => a.startsWith('--shows='));
    return showsArg ? showsArg.split('=')[1].split(',') : [];
  })(),
  verbose: args.includes('--verbose') || args.includes('-v'),
};

// Statistics
const stats = {
  found: 0,
  fetched: 0,
  failed: 0,
  skipped: 0,
  apiErrors: 0,
  notFound: 0,
};

/**
 * Extract article ID from Guardian URL
 * Guardian URLs follow pattern: https://www.theguardian.com/section/YYYY/MMM/DD/article-slug
 * API needs the path after theguardian.com
 */
function extractArticleId(url) {
  try {
    const urlObj = new URL(url);
    // Remove leading slash
    return urlObj.pathname.replace(/^\//, '');
  } catch (e) {
    return null;
  }
}

/**
 * Fetch article content from Guardian API
 * Uses the single item endpoint: /articleId?show-fields=body,bodyText
 */
async function fetchArticleFromAPI(articleId) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({
      'api-key': CONFIG.apiKey,
      'show-fields': GUARDIAN_API_FIELDS,
      'show-tags': GUARDIAN_API_TAGS,
    });

    const url = `${CONFIG.baseUrl}/${articleId}?${params}`;

    if (CLI.verbose) {
      console.log(`    API URL: ${url.replace(CONFIG.apiKey, 'API_KEY')}`);
    }

    const req = https.get(url, { timeout: 15000 }, (res) => {
      let data = '';

      res.on('data', chunk => data += chunk);
      res.on('error', (e) => {
        reject(new Error(`HTTP error: ${e.message}`));
      });
      res.on('end', () => {
        try {
          const json = JSON.parse(data);

          if (json.response?.status === 'ok' && json.response?.content) {
            const content = json.response.content;
            const fields = content.fields || {};

            // Prefer bodyText (plain text) over body (HTML)
            let text = fields.bodyText || '';

            // If no bodyText, extract from body HTML
            if (!text && fields.body) {
              text = stripHtml(fields.body);
            }

            resolve({
              success: true,
              text: text,
              headline: fields.headline || content.webTitle,
              byline: fields.byline,
              publication: fields.publication || null,
              standfirst: fields.standfirst,
              starRating: fields.starRating != null ? parseInt(fields.starRating) : null,
              webUrl: content.webUrl,
              apiUrl: content.apiUrl,
              webPublicationDate: content.webPublicationDate || null,
              tags: Array.isArray(content.tags) ? content.tags : null,
            });
          } else if (json.response?.status === 'error') {
            resolve({
              success: false,
              error: json.response.message || 'API error',
            });
          } else {
            resolve({
              success: false,
              error: 'Unexpected response format',
            });
          }
        } catch (e) {
          reject(new Error(`JSON parse error: ${e.message}`));
        }
      });
    });
    req.on('error', (e) => {
      reject(new Error(`HTTP error: ${e.message}`));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('Request timeout')); });
  });
}

/**
 * Strip HTML tags and decode entities
 */
function stripHtml(html) {
  if (!html) return '';

  return stripTags(html
    // Remove script and style tags with content
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ''))
    // Decode common HTML entities
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&rsquo;/g, "'")
    .replace(/&lsquo;/g, "'")
    .replace(/&rdquo;/g, '"')
    .replace(/&ldquo;/g, '"')
    .replace(/&mdash;/g, '-')
    .replace(/&ndash;/g, '-')
    // Clean up whitespace
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Find Guardian reviews that need fullText
 */
function findGuardianReviews() {
  const reviews = [];

  if (!fs.existsSync(CONFIG.reviewTextsDir)) {
    console.error(`Review texts directory not found: ${CONFIG.reviewTextsDir}`);
    return reviews;
  }

  const shows = listShowDirs(CONFIG.reviewTextsDir);

  for (const showId of shows) {
    // Filter by shows if specified
    if (CLI.shows.length > 0 && !CLI.shows.includes(showId)) {
      continue;
    }

    const showDir = path.join(CONFIG.reviewTextsDir, showId);
    const files = fs.readdirSync(showDir)
      .filter(f => (f.startsWith('guardian') || f.startsWith('the-guardian')) && f.endsWith('.json'));

    for (const file of files) {
      const filePath = path.join(showDir, file);

      try {
        const data = readReviewForUpdate(filePath);

        // BRO-6964: a row with text, a URL and no recorded rating is eligible (rating-only);
        // --backfill-ratings is kept as a no-op flag for existing dispatches.
        const elig = guardianFetchEligibility(data, { minTextLength: CONFIG.minTextLength });
        if (!elig.eligible) {
          if (elig.reason === 'has-text-and-rating') stats.skipped++;
          continue;
        }

        // Extract article ID from URL
        const articleId = extractArticleId(data.url);
        if (!articleId) {
          console.log(`  Could not extract article ID from: ${data.url}`);
          continue;
        }

        reviews.push({
          filePath,
          showId,
          file,
          url: data.url,
          articleId,
          mode: elig.mode,
          outlet: data.outlet || 'The Guardian',
          critic: data.criticName || 'Unknown',
          existingData: data,
        });
      } catch (e) {
        console.error(`Error reading ${filePath}: ${e.message}`);
      }
    }
  }

  return reviews;
}

/**
 * Update review JSON with fetched content
 */
function updateReviewFile(review, apiResult) {
  const data = review.existingData;

  // Revival slug guard (Notion 386637c5-416f-81ca): the API returns whatever the
  // stored URL's slug points at. On a revival whose stored URL is an earlier
  // production's slug, that's a prior-production body — storing it as fullText makes
  // it masquerade as the current review (Glengarry WE 2026 was served the 2017
  // Christian Slater article this way). If the fetched article's publication date is
  // outside this production's window (and not within a priorRun), refuse to store the
  // body, flag wrongProduction, and mark needsRefetch so discovery re-runs for the
  // correct current-production URL. Honors manual clears.
  const show = getShow(review.showId);
  if (
    show &&
    apiResult.webPublicationDate &&
    !shouldSkipWrongProductionAudit(data) &&
    !laneBypasses(data, 'wrongProduction') && // BRO-4807
    isArticleOutsideProductionWindow(show, apiResult.webPublicationDate)
  ) {
    data.wrongProduction = true;
    invalidateWrongProductionAutoClear(data);
    data.wrongProductionReason = 'guardian-api-stale-slug';
    data.wrongProductionNote =
      `Guardian API returned an article published ${apiResult.webPublicationDate} — outside this production's window. ` +
      `Stored URL slug likely points at a prior production; body not stored. Needs current-production URL.`;
    data.needsRefetch = true;
    data.guardianApiStaleSlug = { webUrl: apiResult.webUrl, webPublicationDate: apiResult.webPublicationDate };
    stats.failed++;
    console.log(`  ⛔ Stale-slug guard: ${review.showId}/${review.file} — article dated ${apiResult.webPublicationDate} outside window; not storing body`);
    if (!CLI.dryRun) {
      persistReviewSnapshot({ filePath: review.filePath, data: data });
    }
    return;
  }

  // Rating-only rows already hold their body from another route: leave the text and fetch provenance alone.
  if (review.mode !== 'rating-only') {
    // Only update fullText if we don't already have it
    if (!data.fullText || data.fullText.length < CONFIG.minTextLength) {
      data.fullText = apiResult.text;
    }
    data.isFullReview = (data.fullText || apiResult.text).length > 1500;
    data.textWordCount = apiResult.text.split(/\s+/).filter(w => w.length > 0).length;
    data.textFetchedAt = new Date().toISOString();
    data.fetchMethod = 'guardian-api';
    data.fetchTier = 0; // API is tier 0 (most reliable)
    data.textQuality = data.isFullReview ? 'full' : 'partial';
    data.textStatus = 'complete';
    data.sourceMethod = 'guardian-api';
  }

  // Extract star rating from API (Guardian uses 1-5 stars)
  if (apiResult.starRating && !data.originalScore) {
    const routed = setExtractedScore(data, {
      value: `${apiResult.starRating}/5 stars`,
      normalizedValue: Math.round((apiResult.starRating / 5) * 100),
      source: 'guardian-api',
    });
    if (routed.field === 'originalScore') {
      // setExtractedScore leaves scoreSource alone, so queue (reads the LLM source) before restamping it.
      // Only when the star actually landed (a cleared row returns 'blocked').
      require('./lib/rescore-flagging').queueRescoreForLateRating(data, 'guardian-api');
      data.scoreSource = 'guardian-api';
      data.scoreExtractedFrom = 'api-metadata';
    }
    console.log(`  ★ Star rating: ${apiResult.starRating}/5 → ${Math.round((apiResult.starRating / 5) * 100)}/100 [${routed.field}]`);
  }

  // Store API metadata
  data.guardianApi = {
    headline: apiResult.headline,
    byline: apiResult.byline,
    publication: apiResult.publication || null,
    standfirst: apiResult.standfirst,
    starRating: apiResult.starRating,
    webUrl: apiResult.webUrl,
    webPublicationDate: apiResult.webPublicationDate || null,
    fetchedAt: new Date().toISOString(),
  };
  // BRO-8655: the API's own date replaces an empty or provisional publishDate.
  const dateChange = applyGuardianApiDate(data, apiResult.webPublicationDate);
  if (dateChange.action === 'set') console.log(`  📅 publishDate ${dateChange.from || '(none)'} -> ${dateChange.to} (Guardian API)`);
  applyGuardianPublication(data, apiResult.publication);
  // BRO-7593: the Guardian filed it as a feature/news/comment, not a review.
  const toneReason = applyGuardianTone(data, { tags: apiResult.tags || [], starRating: apiResult.starRating });
  if (toneReason) { stats.nonReview = (stats.nonReview || 0) + 1; console.log(`  ⛔ ${review.showId}/${review.file}: ${toneReason}`); }

  if (!CLI.dryRun) {
    persistReviewSnapshot({ filePath: review.filePath, data: data });
  }
}

/**
 * BRO-8655 review: a rating-only row whose API call returned no usable article records
 * that its date was asked, so needsApiDate does not re-queue it every run. Transient API
 * errors are not recorded (they retry).
 */
function recordDateAsked(review) {
  if (review.mode !== 'rating-only' || !review.existingData) return;
  if (markGuardianDateAsked(review.existingData) && !CLI.dryRun) {
    persistReviewSnapshot({ filePath: review.filePath, data: review.existingData });
  }
}

/**
 * Sleep helper
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Main function
 */
async function main() {
  console.log('='.repeat(60));
  console.log('Guardian Reviews Fetcher via Open Platform API');
  console.log('='.repeat(60));

  // Check API key
  if (!CONFIG.apiKey) {
    console.error('\nError: GUARDIAN_API_KEY environment variable not set');
    console.error('Get a free API key at: https://open-platform.theguardian.com/access/');
    process.exit(1);
  }

  console.log(`\nAPI Key: ${CONFIG.apiKey.substring(0, 8)}...`);
  console.log(`Dry run: ${CLI.dryRun}`);
  if (CLI.shows.length > 0) {
    console.log(`Shows filter: ${CLI.shows.join(', ')}`);
  }
  if (CLI.limit > 0) {
    console.log(`Limit: ${CLI.limit}`);
  }

  // Find reviews to process
  const reviews = findGuardianReviews();
  stats.found = reviews.length;

  console.log(`\nFound ${reviews.length} Guardian reviews without fullText`);
  console.log(`Skipped ${stats.skipped} reviews that already have fullText`);

  if (reviews.length === 0) {
    console.log('\nNo reviews to process.');
    return;
  }

  // Apply limit
  const toProcess = CLI.limit > 0 ? reviews.slice(0, CLI.limit) : reviews;
  console.log(`\nProcessing ${toProcess.length} reviews...\n`);

  // Process each review
  for (let i = 0; i < toProcess.length; i++) {
    const review = toProcess[i];

    console.log(`[${i + 1}/${toProcess.length}] ${review.showId} - ${review.critic}`);
    console.log(`  URL: ${review.url}`);
    console.log(`  Article ID: ${review.articleId}`);

    try {
      const result = await fetchArticleFromAPI(review.articleId);

      if (result.success && result.text) {
        const wordCount = result.text.split(/\s+/).filter(w => w.length > 0).length;

        if (result.text.length >= CONFIG.minTextLength) {
          console.log(`  SUCCESS: ${result.text.length} chars, ${wordCount} words`);

          updateReviewFile(review, result);
          stats.fetched++;

          if (CLI.verbose) {
            console.log(`  Preview: ${result.text.substring(0, 200)}...`);
          }
        } else {
          console.log(`  WARNING: Text too short (${result.text.length} chars)`);
          stats.failed++;
          recordDateAsked(review);
        }
      } else {
        console.log(`  FAILED: ${result.error}`);
        stats.failed++;
        if (/could not be found/i.test(result.error || '')) { stats.notFound++; recordDateAsked(review); }
        else {
          stats.apiErrors++;
          // A tier refusal is permanent for this key: record the ask so the row is not re-queued weekly.
          if (/not permitted to access/i.test(result.error || '')) recordDateAsked(review);
        }
      }
    } catch (e) {
      console.log(`  ERROR: ${e.message}`);
      stats.failed++;
      stats.apiErrors++;
    }

    // Rate limiting
    if (i < toProcess.length - 1) {
      await sleep(CONFIG.rateLimitDelay);
    }
  }

  // Print summary
  console.log('\n' + '='.repeat(60));
  console.log('SUMMARY');
  console.log('='.repeat(60));
  console.log(`Found:     ${stats.found} reviews without fullText`);
  console.log(`Processed: ${toProcess.length}`);
  console.log(`Fetched:   ${stats.fetched}`);
  console.log(`Failed:    ${stats.failed}`);
  if (stats.nonReview) console.log(`Non-review (Guardian tone, BRO-7593): ${stats.nonReview}`);
  console.log(`API Errors: ${stats.apiErrors}`);
  console.log(`Not found (stale URL, not a run failure): ${stats.notFound}`);

  if (CLI.dryRun) {
    console.log('\n(Dry run - no files were modified)');
  }

  // Exit with error if all failed
  if (shouldFailRun(stats) && toProcess.length > 0) {
    console.error('\nNo reviews were successfully fetched.');
    process.exit(1);
  }
}

// Run
main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});
