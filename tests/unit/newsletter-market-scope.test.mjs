import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { marketScopeProblems } = require('../../scripts/lib/newsletter-market-scope.js');

const markets = new Map([['Other Bodies', new Set(['off broadway'])], ['Wonderful Life', new Set(['broadway'])], ['Cloud 9', new Set(['west end'])], ['Dogstar', new Set(['off west end'])]]);
function check(sentence, names) {
  return marketScopeProblems(sentence, names.map(title => ({ title, at: sentence.indexOf(title), end: sentence.indexOf(title) + title.length })), markets);
}
test('market label covers all named shows until an explicit new market', () => {
  assert.deepEqual(check('Off-Broadway, Other Bodies (78), while Wonderful Life (66) trails.', ['Other Bodies', 'Wonderful Life']), ['Wonderful Life']);
  assert.deepEqual(check('Off West End, Dogstar and Cloud 9 scored well.', ['Dogstar', 'Cloud 9']), ['Cloud 9']);
  assert.deepEqual(check('On Broadway, Wonderful Life scored well.', ['Wonderful Life']), []);
  assert.deepEqual(check('West End, Cloud 9 scored well.', ['Cloud 9']), []);
  assert.deepEqual(check('Off-Broadway, Other Bodies scored well. On Broadway, Wonderful Life followed.', ['Other Bodies', 'Wonderful Life']), []);
  assert.deepEqual(check('Other Bodies and Wonderful Life scored well.', ['Other Bodies', 'Wonderful Life']), []);
});
