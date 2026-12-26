/**
 * Unit tests for thumb enrichers (DTLI + BWW RR).
 *
 * Both enrichers MUST:
 *   - Merge dtliThumb / bwwThumb onto existing review files (never overwrite scores)
 *   - Set url only when the existing file has none
 *   - Not fabricate files for unmatched extractor rows
 *   - No-op when extractor returns nothing
 *
 * Card: 34c637c5-416f-8147-b7de-dcc260d0a151
 */

import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { enrichDtliThumbsForShow, slugifyTitle } = require('../../scripts/enrich-dtli-thumbs.js');
const { enrichBwwThumbsForShow } = require('../../scripts/enrich-bww-thumbs.js');

// E2E tests scan the real review tree in parallel. Create and remove only
// our own temporary root, even when a write or assertion throws.
function makeShowDir(reviewTextsDir, showId) {
  const dir = path.join(reviewTextsDir, showId);
  fs.mkdirSync(dir);
  return dir;
}

function writeReview(showDir, filename, obj) {
  fs.writeFileSync(path.join(showDir, filename), JSON.stringify(obj, null, 2));
}

function readReview(showDir, filename) {
  return JSON.parse(fs.readFileSync(path.join(showDir, filename), 'utf-8'));
}

function cleanup(reviewTextsDir) {
  fs.rmSync(reviewTextsDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

describe('slugifyTitle', () => {
  test('comma-subtitled show → slug from full title', () => {
    assert.strictEqual(slugifyTitle('Beaches, A New Musical'), 'beaches-a-new-musical');
  });
  test('punctuation stripped', () => {
    assert.strictEqual(slugifyTitle("The Rocky Horror Show"), 'the-rocky-horror-show');
  });
  test('apostrophes removed, not hyphenated', () => {
    assert.strictEqual(slugifyTitle("Death of a Salesman's Widow"), 'death-of-a-salesmans-widow');
  });
  test('& → and', () => {
    assert.strictEqual(slugifyTitle('Sex & Violence'), 'sex-and-violence');
  });
});

describe('enrichDtliThumbsForShow', () => {
  test('sets dtliThumb on an existing review file without overwriting score', async () => {
    const showId = 'test-enrich-dtli-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      writeReview(showDir, 'nytimes--jesse-green.json', {
        showId, outletId: 'nytimes', outlet: 'The New York Times',
        criticName: 'Jesse Green',
        url: 'https://nytimes.com/2026/04/22/theater/beaches-review-broadway.html',
        llmScore: { score: 78 }, fullText: 'x'.repeat(500),
      });

      // Synthetic DTLI HTML: one review-item block that matches the NYT file.
      const html = `
        <div class="review-item">
          <div class="review_image"><div>The New York Times</div></div>
          <h2 class="review-item-critic-name"><a href="#">Jesse<br/>Green</a></h2>
          <h3 class="review-item-date">April 22, 2026</h3>
          <p class="paragraph">Strong opening number, mid-act slump.</p>
          <img alt="BigThumbs_Up" />
          <a href="https://nytimes.com/2026/04/22/theater/beaches-review-broadway.html" class="button-pink review-item-button">Read full review</a>
        </div>`;
      const fakeFetchPage = async () => ({ content: html, format: 'html' });

      const result = await enrichDtliThumbsForShow(showId, {
        reviewTextsDir, show: { id: showId },
        url: 'https://didtheylikeit.com/shows/beaches/',
        fetchPage: fakeFetchPage,
      });

      assert.strictEqual(result.extracted, 1);
      assert.strictEqual(result.enrichedThumb, 1);
      const after = readReview(showDir, 'nytimes--jesse-green.json');
      assert.strictEqual(after.dtliThumb, 'Up', 'dtliThumb should be set from DTLI extraction');
      assert.strictEqual(after.llmScore.score, 78, 'LLM score must be untouched');
      assert.strictEqual(after.fullText.length, 500, 'fullText must be untouched');
    } finally {
      cleanup(reviewTextsDir);
    }
  });

  test('does not overwrite an existing url', async () => {
    const showId = 'test-enrich-dtli-url-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      writeReview(showDir, 'nytimes--jesse-green.json', {
        showId, outletId: 'nytimes', outlet: 'The New York Times',
        criticName: 'Jesse Green',
        url: 'https://nytimes.com/original-url.html',
      });
      const html = `
        <div class="review-item">
          <div class="review_image"><div>The New York Times</div></div>
          <h2 class="review-item-critic-name"><a href="#">Jesse<br/>Green</a></h2>
          <h3 class="review-item-date">April 22, 2026</h3>
          <p class="paragraph">Some review excerpt content here that passes the length gate.</p>
          <img alt="BigThumbs_Meh" />
          <a href="https://nytimes.com/dtli-suggested-url.html" class="button-pink review-item-button">Read full review</a>
        </div>`;
      const fakeFetchPage = async () => ({ content: html, format: 'html' });

      await enrichDtliThumbsForShow(showId, {
        reviewTextsDir, show: { id: showId },
        url: 'https://didtheylikeit.com/shows/beaches/',
        fetchPage: fakeFetchPage,
      });

      const after = readReview(showDir, 'nytimes--jesse-green.json');
      assert.strictEqual(after.url, 'https://nytimes.com/original-url.html', 'existing url must be preserved');
      assert.strictEqual(after.dtliThumb, 'Meh');
    } finally {
      cleanup(reviewTextsDir);
    }
  });

  test('matches year-suffix filename via internal criticName fallback', async () => {
    // amny--matt-windman-2026.json is how the poller names files for recurring
    // critics (Matt Windman reviews at amny across multiple productions). The
    // internal criticName is "Matt Windman" — no year. findExistingReviewFile
    // skips because filename-critic "matt-windman-2026" doesn't normalize to
    // "matt-windman". The fallback reads the internal field and matches.
    const showId = 'test-enrich-dtli-year-suffix-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      writeReview(showDir, 'amny--matt-windman-2026.json', {
        showId, outletId: 'amny', outlet: 'amNewYork',
        criticName: 'Matt Windman',
        llmScore: { score: 70 },
      });
      const html = `
        <div class="review-item">
          <div class="review_image"><div>amNewYork</div></div>
          <h2 class="review-item-critic-name"><a href="#">Matt<br/>Windman</a></h2>
          <h3 class="review-item-date">April 23, 2026</h3>
          <p class="paragraph">Some review excerpt content here that passes the length gate.</p>
          <img alt="BigThumbs_Up" />
          <a href="https://amny.com/review.html" class="button-pink review-item-button">Read full review</a>
        </div>`;
      const fakeFetchPage = async () => ({ content: html, format: 'html' });

      const result = await enrichDtliThumbsForShow(showId, {
        reviewTextsDir, show: { id: showId },
        url: 'https://didtheylikeit.com/shows/the-rocky-horror-show/',
        fetchPage: fakeFetchPage,
      });

      assert.strictEqual(result.enrichedThumb, 1, 'year-suffix filename should have matched');
      const after = readReview(showDir, 'amny--matt-windman-2026.json');
      assert.strictEqual(after.dtliThumb, 'Up');
      assert.strictEqual(after.llmScore.score, 70, 'score preserved');
    } finally {
      cleanup(reviewTextsDir);
    }
  });

  test('no-op when DTLI returns zero reviews', async () => {
    const showId = 'test-enrich-dtli-empty-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      writeReview(showDir, 'nytimes--jesse-green.json', {
        showId, outletId: 'nytimes', criticName: 'Jesse Green', fullText: 'existing',
      });
      const fakeFetchPage = async () => ({ content: '<html></html>', format: 'html' });
      const result = await enrichDtliThumbsForShow(showId, {
        reviewTextsDir, show: { id: showId },
        url: 'https://didtheylikeit.com/shows/beaches/',
        fetchPage: fakeFetchPage,
      });
      assert.strictEqual(result.enrichedThumb, 0);
      assert.strictEqual(result.enrichedUrl, 0);
      const after = readReview(showDir, 'nytimes--jesse-green.json');
      assert.strictEqual(after.dtliThumb, undefined);
    } finally {
      cleanup(reviewTextsDir);
    }
  });
});

describe('enrichBwwThumbsForShow', () => {
  test('sets bwwThumb on an existing review file without overwriting score', async () => {
    const showId = 'test-enrich-bww-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      writeReview(showDir, 'nytimes--jesse-green.json', {
        showId, outletId: 'nytimes', outlet: 'The New York Times',
        criticName: 'Jesse Green',
        url: 'https://nytimes.com/existing.html',
        llmScore: { score: 82 },
      });

      // Inject a fake extractBWWRoundupReviews to avoid loading the real
      // gather-reviews.js (which has many transitive deps like playwright).
      const fakeExtract = () => ([
        {
          showId, outletId: 'nytimes', outlet: 'The New York Times',
          criticName: 'Jesse Green',
          bwwThumb: 'Up',
          url: 'https://nytimes.com/bww-suggested.html',
        },
      ]);
      const fakeFetchPage = async () => ({ content: '<html>bww rr</html>', format: 'html' });

      const result = await enrichBwwThumbsForShow(showId, {
        reviewTextsDir,
        url: 'https://broadwayworld.com/article/Review-Roundup-BEACHES-20260422',
        title: 'Beaches, A New Musical',
        fetchPage: fakeFetchPage,
        extractBWWRoundupReviews: fakeExtract,
      });

      assert.strictEqual(result.enrichedThumb, 1);
      const after = readReview(showDir, 'nytimes--jesse-green.json');
      assert.strictEqual(after.bwwThumb, 'Up');
      assert.strictEqual(after.url, 'https://nytimes.com/existing.html', 'existing URL preserved');
      assert.strictEqual(after.llmScore.score, 82, 'LLM score untouched');
    } finally {
      cleanup(reviewTextsDir);
    }
  });

  test('does not create a file for unmatched critic', async () => {
    const showId = 'test-enrich-bww-nomatch-' + Date.now();
    const reviewTextsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'enrich-thumbs-'));
    try {
      const showDir = makeShowDir(reviewTextsDir, showId);
      // No existing review files.
      const fakeExtract = () => ([{
        showId, outletId: 'nytimes', criticName: 'Jesse Green', bwwThumb: 'Up',
      }]);
      const fakeFetchPage = async () => ({ content: '<html>bww rr</html>', format: 'html' });

      const result = await enrichBwwThumbsForShow(showId, {
        reviewTextsDir,
        url: 'https://broadwayworld.com/article/X',
        title: 'Beaches, A New Musical',
        fetchPage: fakeFetchPage,
        extractBWWRoundupReviews: fakeExtract,
      });

      assert.strictEqual(result.enrichedThumb, 0);
      assert.strictEqual(result.skippedMissing, 1);
      const files = fs.readdirSync(showDir);
      assert.strictEqual(files.length, 0, 'No files should be created');
    } finally {
      cleanup(reviewTextsDir);
    }
  });
});
