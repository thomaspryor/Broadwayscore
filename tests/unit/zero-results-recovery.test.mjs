import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const Fuse = require('fuse.js');
const lib = require('../../scripts/lib/show-search-match.js');
const shows = lib.withHeaderSearchExtra(require('../../public/data/search-shows.json'), require('../../public/data/header-search-extra.json'));
const index = lib.createSuggestionIndex(Fuse, shows);
const fuse = new Fuse(shows.filter(s => !s.archived), lib.HEADER_FUSE_OPTIONS);
function search(query) {
  return lib.mergeSearchResults(shows, query, fuse.search(query, { limit: 8 }), 8,
    () => lib.suggestCloseMatches(index, query));
}

test('a title preceded by extra words is recovered from the real search index', () => {
  for (const query of ['gust wilson seven guitars', 'august wilson seven guitars']) {
    const results = search(query);
    assert.equal(results[0]?.title, 'Seven Guitars', query);
    assert.equal(results.confident, true);
  }
});

test('unrelated queries do not become confident title matches', () => {
  assert.equal(search('simon and garfunkel story').confident, false);
  assert.equal(search('the foreigner').confident, false);
});
