import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractSearchCandidates } = require('../../scripts/lib/show-score-search.js');

test('off-Broadway search accepts both NYC sections without admitting them for Broadway', () => {
  const html = '<a title="Example Show" href="/off-off-broadway-shows/example-show"></a>' +
    '<a title="Example Show" href="/off-broadway-shows/example-show"></a>';
  assert.deepEqual(extractSearchCandidates(html, { title: 'Example Show', category: 'off-broadway' }), [
    'https://www.show-score.com/off-off-broadway-shows/example-show',
    'https://www.show-score.com/off-broadway-shows/example-show',
  ]);
  assert.deepEqual(extractSearchCandidates(html, { title: 'Example Show', category: 'broadway' }), []);
});
