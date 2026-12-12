// BRO-8960 (reader feedback #1224): Show Score serves its JSON-LD on a 0-100 or a 5-star scale.
// The scraper stored the raw 4.3 and the site showed "4.3%" for a show whose real score is 86%.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const { normalizeAggregateRating, ratingFromJsonLd, isPlausibleShowScorePercent } = require('./show-score-rating-scale.js');

const page = (agg) => `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'TheaterEvent', name: 'The Conversation', aggregateRating: { '@type': 'AggregateRating', ...agg } })}</script></head></html>`;

test('percent-scale and star-scale pages of the same show give the same percent', () => {
  // Both fragments are real Show Score JSON-LD for the-conversation-off-broadway-2026 (2026-12-08).
  assert.deepEqual(ratingFromJsonLd(page({ bestRating: 100, worstRating: 0, ratingValue: 86, reviewCount: 21 })), { score: 86, reviewCount: 21, scale: 100, reason: null });
  assert.deepEqual(ratingFromJsonLd(page({ bestRating: 5, worstRating: 0, ratingValue: 4.3, reviewCount: 21 })), { score: 86, reviewCount: 21, scale: 5, reason: null });
  assert.equal(ratingFromJsonLd(page({ bestRating: 5, worstRating: 0, ratingValue: 4.4, reviewCount: 22 })).score, 88);
});

test('the 24 shows stored on 2026-12-07 would now be stored as percents, never as 4.x', () => {
  for (const stars of [3.3, 3.5, 3.8, 3.9, 4, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.9]) {
    const { score } = normalizeAggregateRating({ ratingValue: stars, bestRating: 5, worstRating: 0 });
    assert.ok(isPlausibleShowScorePercent(score), `${stars} stars -> ${score}`);
    assert.equal(score, Math.round((stars / 5) * 100));
  }
});

test('a @graph-wrapped rating is read, and a rejected rating does not hide a later good one', () => {
  const graph = `<script type="application/ld+json">${JSON.stringify({ '@context': 'https://schema.org', '@graph': [{ '@type': 'WebPage' }, { '@type': 'TheaterEvent', aggregateRating: { bestRating: 5, ratingValue: 4.3, reviewCount: 21 } }] })}</script>`;
  assert.equal(ratingFromJsonLd(graph).score, 86);
  const two = page({ ratingValue: 4.3 }) + page({ bestRating: 100, ratingValue: 86, reviewCount: 21 }); // first block: ambiguous scale
  assert.deepEqual(ratingFromJsonLd(two), { score: 86, reviewCount: 21, scale: 100, reason: null });
  const onlyBad = ratingFromJsonLd(page({ ratingValue: 4.3, reviewCount: 21 }));
  assert.deepEqual(onlyBad, { score: null, reviewCount: null, scale: null, reason: 'ambiguous-scale' });
});

test('a missing bestRating is never guessed when the value could be stars', () => {
  assert.equal(normalizeAggregateRating({ ratingValue: 4.3 }).score, null);
  assert.equal(normalizeAggregateRating({ ratingValue: 4.3 }).reason, 'ambiguous-scale');
  assert.equal(normalizeAggregateRating({ ratingValue: 86 }).score, 86); // above 5 can only be a percent
  assert.equal(normalizeAggregateRating({ ratingValue: '86', bestRating: '100' }).score, 86); // JSON-LD numbers as strings
});

test('junk ratings are rejected, not stored', () => {
  for (const agg of [null, {}, { ratingValue: 'n/a', bestRating: 100 }, { ratingValue: -1, bestRating: 5 }, { ratingValue: 7, bestRating: 5 }, { ratingValue: 150 }]) {
    assert.equal(normalizeAggregateRating(agg).score, null, JSON.stringify(agg));
  }
  assert.equal(ratingFromJsonLd('<html>no json-ld</html>').score, null);
  assert.equal(ratingFromJsonLd('<script type="application/ld+json">{bad json</script>').score, null);
});

test('write guard: 4.3 is refused, real percents (lowest ever stored: 47) pass', () => {
  assert.equal(isPlausibleShowScorePercent(4.3), false);
  assert.equal(isPlausibleShowScorePercent(0), false);
  assert.equal(isPlausibleShowScorePercent(5), false); // top of the star scale
  assert.equal(isPlausibleShowScorePercent(null), false);
  assert.equal(isPlausibleShowScorePercent(101), false);
  for (const v of [6, 47, 86, 100]) assert.equal(isPlausibleShowScorePercent(v), true);
});

// Class guard: any script that reads a Show Score aggregateRating must go through the helper.
test('no Show Score script reads aggregateRating.ratingValue raw', () => {
  const scripts = [
    'scrape-show-score-audience.js',
    'extract-ob-showscore.js',
    'extract-show-score-reviews.js',
    'merge-show-score-shards.js',
  ].map((f) => path.join(here, '..', f));
  for (const file of scripts) {
    const src = fs.readFileSync(file, 'utf8');
    assert.ok(!/aggregateRating\.ratingValue\s*[;)]|=\s*data\.aggregateRating\.ratingValue/.test(src), `${path.basename(file)} reads ratingValue raw`);
  }
  for (const f of ['scrape-show-score-audience.js', 'extract-ob-showscore.js', 'extract-show-score-reviews.js']) {
    assert.match(fs.readFileSync(path.join(here, '..', f), 'utf8'), /show-score-rating-scale/, `${f} must use the helper`);
  }
});
