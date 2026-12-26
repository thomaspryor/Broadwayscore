// BRO-9575: a composite census part's sourceSaysReview must survive the merge (theater-scene .com reviews CPT).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const census = createRequire(import.meta.url)('./outlet-census.js');

test('composite part review flag is stamped on its items and read at classification', () => {
  const text = fs.readFileSync(fileURLToPath(new URL('../outlet-census.js', import.meta.url)), 'utf8');
  // BRO-9595: the merge moved to lib/outlet-census.js (mergeCompositeParts); test the real function, not its source text.
  const m = census.mergeCompositeParts([{ part: { kind: 'wp-json', sourceSaysReview: true }, got: { items: [{ url: 'https://x.test/a', headline: 'A' }], notes: [] }, threw: null }, { part: { kind: 'sitemap' }, got: { items: [{ url: 'https://x.test/b', headline: 'B' }], notes: [] }, threw: null }]);
  assert.equal(m.items.find((i) => i.url.endsWith('/a')).partSaysReview, true);
  assert.equal(m.items.find((i) => i.url.endsWith('/b')).partSaysReview, undefined);
  assert.match(text, /it\.partSaysReview === true/);
});
