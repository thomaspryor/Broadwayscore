#!/usr/bin/env node

/**
 * Extract reviews from BWW Review Roundup pages and output JSON
 * Handles both new-style (BlogPosting entries) and old-style (articleBody text) formats
 */

const fs = require('fs');
const path = require('path');
const { isPublishedTooEarly } = require('./lib/review-date-checks');
const { normalizeOutlet: canonicalNormalizeOutlet, getOutletDisplayName, normalizePublishDate } = require('./lib/review-normalization');
const { parseArticleBodyReviews, roundupLabelOverride } = require('./lib/bww-roundup-parser');
const { roundupBlogPostings } = require('./lib/bww-roundup-jsonld');
const { roundupEntryDateFields } = require('./lib/publish-date-provenance');
const { invalidateWrongProductionAutoClear } = require('./lib/review-write-guard');
const { checkArchiveCategory } = require('./lib/archive-cache-guard');
const { buildSiblingCategoriesByTitle } = require('./lib/show-matching');

const bwwDir = path.join(__dirname, '../data/aggregator-archive/bww-roundups');

// Fix 1: Load shows.json for production-year validation
const showsPath = path.join(__dirname, '../data/shows.json');
let showsBySlug = {};
try {
  const showsData = JSON.parse(fs.readFileSync(showsPath, 'utf8'));
  const showsList = showsData.shows || showsData;
  const showsArray = Array.isArray(showsList) ? showsList : Object.values(showsList);
  for (const s of showsArray) {
    if (s.id) showsBySlug[s.id] = s;
  }
} catch (e) {
  console.error('Warning: Could not load shows.json — skipping production-year validation');
}

// Fix 2: Load outlet registry for cross-reference validation
let validOutletIds = new Set();
try {
  const registry = JSON.parse(fs.readFileSync(path.join(__dirname, '../data/outlet-registry.json'), 'utf8'));
  validOutletIds = new Set(Object.keys(registry.outlets));
  if (registry._aliasIndex) {
    for (const [alias] of Object.entries(registry._aliasIndex)) {
      if (alias !== '_note') validOutletIds.add(alias);
    }
  }
  for (const outlet of Object.values(registry.outlets)) {
    if (outlet.aliases) outlet.aliases.forEach(a => validOutletIds.add(a));
  }
} catch (e) {
  console.error('Warning: Could not load outlet-registry.json — skipping outlet cross-reference');
}

/**
 * Normalize outlet using the canonical module.
 * Returns { name, outletId } structure expected by this script.
 * Note: Tier info is no longer returned; use scoring config for tier lookups.
 */
function normalizeOutlet(outlet, criticName = null, url = null) {
  const labelOutletId = canonicalNormalizeOutlet(outlet);
  // BRO-8224: "New York Theatre Review" over an NYSR critic or URL is NYSR.
  const outletId = roundupLabelOverride({ outletId: labelOutletId, criticName, url }) || labelOutletId;
  const name = getOutletDisplayName(outletId);
  return { name, outletId };
}

function extractFromArticleBody(articleBody, showId, publishDate) {
  if (!articleBody) return [];

  const reviews = [];

  // Pattern parsing extracted to scripts/lib/bww-roundup-parser.js so the
  // first-name initial fix ("J. Kelly Nestruck") can be unit-tested.
  const parsedPairs = parseArticleBodyReviews(articleBody);

  for (const pair of parsedPairs) {
    const criticName = pair.criticName;
    const outletRaw = pair.outletRaw;
    let quote = pair.quote;

    if (quote.length > 500) {
      quote = quote.substring(0, 500);
      const lastPeriod = quote.lastIndexOf('.');
      if (lastPeriod > 200) {
        quote = quote.substring(0, lastPeriod + 1);
      }
      quote += '...';
    }

    const outlet = normalizeOutlet(outletRaw, criticName);

    reviews.push({
      showId,
      outletId: outlet.outletId,
      outlet: outlet.name,
      criticName,
      url: null,
      // The roundup article's own date, marked provisional (BRO-5081).
      ...roundupEntryDateFields(normalizePublishDate(publishDate) || null),
      assignedScore: null,
      bucket: null,
      thumb: null,
      originalRating: null,
      pullQuote: quote.substring(0, 300) + (quote.length > 300 ? '...' : ''),
      source: 'bww-roundup'
    });
  }

  return reviews;
}

function extractFromBlogPostings(content, showId) {
  const reviews = [];

  // Find all script tags with JSON-LD
  const scriptMatches = content.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g);

  for (const scriptMatch of scriptMatches) {
    try {
      // Remove control characters that break JSON parsing
      const cleanedJson = scriptMatch[1].replace(/[\x00-\x1F\x7F]/g, ' ');
      const parsed = JSON.parse(cleanedJson);

      // Each BlogPosting is one review: top-level blocks, or (BRO-8672) the liveBlogUpdate entries of a live-blog
      // roundup, which come back with author.name "Outlet - Critic" too.
      for (const json of roundupBlogPostings(parsed)) {
      if (json.author) {
        const authorName = Array.isArray(json.author) ? json.author[0]?.name : json.author?.name;
        if (!authorName) continue;

        // The author name in BlogPosting format is usually "Outlet - Critic Name"
        // or just the outlet name
        let outlet = authorName;
        let criticName = null;

        if (authorName.includes(' - ')) {
          const parts = authorName.split(' - ');
          outlet = parts[0].trim();
          criticName = parts[1]?.trim() || null;
        }

        const outletInfo = normalizeOutlet(outlet, criticName, json.url || null);
        const quote = json.articleBody || json.description || '';

        reviews.push({
          showId,
          outletId: outletInfo.outletId,
          outlet: outletInfo.name,
          criticName,
          url: json.url || null,
          publishDate: normalizePublishDate(json.datePublished) || null,
          assignedScore: null,
          bucket: null,
          thumb: null,
          originalRating: null,
          pullQuote: quote.substring(0, 300) + (quote.length > 300 ? '...' : ''),
          source: 'bww-roundup'
        });
      }
      }
    } catch (e) {
      // Skip invalid JSON
    }
  }

  return reviews;
}

function extractReviewsFromFile(filePath, showId) {
  const content = fs.readFileSync(filePath, 'utf-8');

  // First try BlogPosting extraction (newer articles)
  const blogPostingReviews = extractFromBlogPostings(content, showId);
  if (blogPostingReviews.length > 0) {
    return { reviews: blogPostingReviews, method: 'BlogPosting' };
  }

  // Fall back to articleBody parsing (older articles)
  const jsonMatch = content.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
  if (jsonMatch) {
    try {
      // Remove control characters that break JSON parsing
      const cleanedJson = jsonMatch[1].replace(/[\x00-\x1F\x7F]/g, ' ');
      const json = JSON.parse(cleanedJson);
      const articleBody = json.articleBody;
      const publishDate = json.datePublished;
      if (articleBody) {
        const reviews = extractFromArticleBody(articleBody, showId, publishDate);
        return { reviews, method: 'articleBody' };
      }
    } catch (e) {
      // Skip
    }
  }

  return { reviews: [], method: 'none' };
}

/**
 * Fix 1: Check if a review's publish date is too early for the show's production.
 * Uses previewDate if available, otherwise openingDate. Threshold: 400 days
 * (generous to account for early preview coverage).
 */
function isWrongProduction(review, show) {
  return isPublishedTooEarly(review, show);
}

/**
 * Fix 2: Check if an outlet ID is known in the registry.
 */
function isKnownOutlet(outletId) {
  if (validOutletIds.size === 0) return true; // Registry not loaded, skip check
  return validOutletIds.has(outletId);
}

// Main
const files = fs.readdirSync(bwwDir).filter(f => f.endsWith('.html'));

console.error('Extracting BWW Review Roundup reviews:\n');

const allReviews = [];
let wrongProdCount = 0;
let unknownOutletCount = 0;
let wrongShowArchiveCount = 0;
const siblingCategoriesById = buildSiblingCategoriesByTitle(showsBySlug);

for (const file of files.sort()) {
  const filePath = path.join(bwwDir, file);
  const showId = file.replace('.html', '');
  const show = showsBySlug[showId];

  // An archive is keyed by showId but nothing guarantees its content: the
  // Hay Fever roundup was cached as richard-ii-off-west-end-2026.html
  // (BRO-4563). Same page-title check as the scraper's cache read and
  // audit-aggregator-archive-integrity.js.
  if (show) {
    const check = checkArchiveCategory(fs.readFileSync(filePath, 'utf8'), show, siblingCategoriesById[showId]);
    if (!check.ok) {
      console.error(`${showId}: SKIPPED, page is not this show (${check.reason}: "${(check.pageTitle || '').slice(0, 80)}")`);
      wrongShowArchiveCount++;
      continue;
    }
  }

  const { reviews, method } = extractReviewsFromFile(filePath, showId);

  // Post-extraction validation
  for (const review of reviews) {
    // Fix 1: Flag reviews from wrong production
    if (isWrongProduction(review, show)) {
      review.wrongProduction = true;
      invalidateWrongProductionAutoClear(review);
      review.wrongProductionReason = `Published ${review.publishDate}, show opens ${show.previewDate || show.openingDate} — likely earlier production`;
      wrongProdCount++;
    }
    // Fix 2: Flag unknown outlets
    if (!isKnownOutlet(review.outletId)) {
      review._unknownOutlet = true;
      unknownOutletCount++;
    }
  }

  console.error(`${showId}: ${reviews.length} reviews (${method})`);
  allReviews.push(...reviews);
}

console.error(`\nTotal reviews extracted: ${allReviews.length}`);
if (wrongProdCount > 0) console.error(`  Wrong-production flagged: ${wrongProdCount}`);
if (unknownOutletCount > 0) console.error(`  Unknown outlets flagged: ${unknownOutletCount}`);
if (wrongShowArchiveCount > 0) console.error(`  Wrong-show archives skipped: ${wrongShowArchiveCount}`);

// Output JSON to stdout
console.log(JSON.stringify(allReviews, null, 2));
