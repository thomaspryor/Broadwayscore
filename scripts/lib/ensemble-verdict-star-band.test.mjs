import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const { constrainStarVerdict, ratingForVerdict } = createRequire(import.meta.url)('./ensemble-verdict-star-band');

test('star bands constrain only incompatible ensemble verdicts', () => {
  assert.equal(constrainStarVerdict('positive', '3/5 stars'), 'mixed');
  assert.equal(constrainStarVerdict('rave', '4/5 stars'), 'rave');
  assert.equal(constrainStarVerdict('negative', '3/5 stars'), 'negative');
  assert.equal(constrainStarVerdict('positive', '2/5 stars'), 'negative');
  assert.equal(constrainStarVerdict('negative', '5/5 stars'), 'rave');
  assert.equal(constrainStarVerdict('positive', '3.5/5 stars'), 'positive');
  assert.equal(constrainStarVerdict('positive', null), 'positive');
  assert.equal(constrainStarVerdict(null, '3/5 stars'), null);
});

test('uses the anchored displayed rating and ignores an untrusted relay', () => {
  assert.equal(ratingForVerdict({}, '3/5 stars'), '3/5 stars');
  assert.equal(ratingForVerdict({ aggregatorStars: '3/5 stars' }, null), null);
  assert.match(readFileSync(new URL('../rebuild-all-reviews.js', import.meta.url), 'utf8'), /constrainStarVerdict\(parseVerdictTierId\(data\.ensembleData\?\.modelAgreement\), ratingForVerdict\(data, originalRating\)\)/);
});
