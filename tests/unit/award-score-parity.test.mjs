// LIVE-DATA-LANE: compares both scorers over the current awards corpus without pinning its contents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const awards = require('../../data/awards.json').shows;
const { computeSiteAwardScore } = require('../../scripts/lib/award-score.js');
const { classifyCategory } = require('../../scripts/lib/classify-category.js');
const { require: requireTypeScript } = require('tsx/cjs/api');
const siteScore = requireTypeScript('../../src/lib/awards-site-score.ts', import.meta.url).computeSiteAwardScore;

test('Best West End Show is intentionally unscored', () => {
  assert.equal(classifyCategory('Best West End Show'), null);
  const result = computeSiteAwardScore('test', { test: { whatsOnStage: { wins: ['Best West End Show'] } } });
  assert.equal(result.rawPoints, 0);
});

test('snapshot and site display scores match for every awards entry in both markets', () => {
  const mismatches = [];
  for (const id of Object.keys(awards)) {
    for (const market of ['broadway', 'west-end']) {
      const expected = siteScore(id, market).displayScore;
      const actual = computeSiteAwardScore(id, awards, market).displayScore;
      if (actual !== expected) mismatches.push(`${id} (${market}): ${actual} -> ${expected}`);
    }
  }
  assert.equal(mismatches.length, 0, `${mismatches.length} score mismatches; examples: ${mismatches.slice(0, 12).join(', ')}`);
});
