import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { listDisagreements } = require('./vetted-rating-extractor-agreement.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');

function corpus(t, records) {
  const root = makeTmpDir(t, 'vetted-');
  fs.mkdirSync(path.join(root, 'show-a'));
  records.forEach((r, i) => fs.writeFileSync(path.join(root, 'show-a', `r${i}.json`), JSON.stringify(r)));
  return root;
}
const fake = (score) => () => ({ originalScore: score + '/5 stars', normalizedScore: score * 20, source: 'x' });

test('flags a vetted rating the extractor still contradicts', (t) => {
  const root = corpus(t, [{ originalScore: '3/5 stars', originalScoreSource: 'manual-verified', fullText: 'x', outletId: 'o' }]);
  const r = listDisagreements(root, { extractScore: fake(5) });
  assert.equal(r.checked, 1);
  assert.equal(r.disagreements.length, 1);
});
test('agreement, extractor abstaining, and non-vetted sources are not flagged', (t) => {
  const root = corpus(t, [
    { originalScore: '3/5 stars', originalScoreSource: 'manual-verified', fullText: 'x' },
    { originalScore: '1/5 stars', originalScoreSource: 'json-ld', fullText: 'x' },
    { originalScore: '1/5 stars', originalScoreSource: 'manual-verified', fullText: 'x' },
  ]);
  assert.equal(listDisagreements(root, { extractScore: (_h, _t, _o) => null }).disagreements.length, 0);
  assert.equal(listDisagreements(root, { extractScore: fake(3) }).disagreements.length, 1); // only the 1/5 vetted one
});
test('real corpus (when present): no vetted rating is contradicted by the real extractor', (t) => {
  const root = path.join(process.cwd(), 'data', 'review-texts');
  if (!fs.existsSync(root)) return t.skip('review-texts not checked out');
  const { disagreements } = listDisagreements(root);
  assert.deepEqual(disagreements, [], 'extractor bug behind a hand-corrected rating is still live');
});
