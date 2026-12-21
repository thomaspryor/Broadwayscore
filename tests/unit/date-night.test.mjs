// BRO-9562: the Date Night shelf shrank to 3 shows (and the homepage hid it)
// because it read only hand-set tags that new shows never get. The rule now
// also reads the automatic genres in src/config/genre-tags.json, and every
// date-night list uses the one helper.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDateNightShow, showGenres } from '../../src/lib/date-night.ts';

const genres = JSON.parse(readFileSync('src/config/genre-tags.json', 'utf8'));
const idWith = (want, without = []) =>
  Object.keys(genres).find(id => want.every(g => genres[id].includes(g)) && !without.some(g => genres[id].includes(g)));

describe('isDateNightShow', () => {
  test('a show with no hand tags qualifies from its automatic romance/comedy genre', () => {
    for (const g of ['romance', 'comedy']) {
      const id = idWith([g], ['family']);
      assert.ok(id, `genre-tags.json has a ${g} show`);
      assert.equal(isDateNightShow({ id, status: 'open', tags: ['lottery', 'rush'] }), true, id);
    }
  });
  test('hand tags still count', () => {
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['Romantic'] }), true);
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['drama'] }), true);
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['sophisticated'] }), true);
  });
  test('closed, kids and family shows never qualify', () => {
    assert.equal(isDateNightShow({ id: 'x-none', status: 'closed', tags: ['romantic'] }), false);
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['romantic'], ageRecommendation: 'Ages 6+' }), false);
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['romantic'], ageRecommendation: 'All ages' }), false);
    assert.equal(isDateNightShow({ id: 'x-none', status: 'open', tags: ['romantic', 'family'] }), false);
    const famComedy = idWith(['family', 'comedy'], ['romance']);
    assert.ok(famComedy);
    assert.equal(isDateNightShow({ id: famComedy, status: 'open', tags: [] }), false, famComedy);
  });
  test('a romance the tagger also calls family still counts', () => {
    const id = idWith(['romance', 'family']);
    assert.ok(id);
    assert.equal(isDateNightShow({ id, status: 'open', tags: [] }), true, id);
  });
  test('a plain drama genre alone is not enough (too broad)', () => {
    const id = idWith(['drama'], ['romance', 'comedy', 'family']);
    assert.ok(id);
    assert.equal(isDateNightShow({ id, status: 'open', tags: [] }), false);
    assert.deepEqual(showGenres('x-none'), []);
  });
});

test('every date-night list uses the shared helper, not its own tag filter', () => {
  for (const f of ['src/lib/homepage-extra.ts', 'src/config/browse-pages.ts', 'src/config/guide-pages.ts']) {
    const src = readFileSync(f, 'utf8');
    assert.match(src, /isDateNightShow/, `${f} uses isDateNightShow`);
  }
  const home = readFileSync('src/lib/homepage-extra.ts', 'utf8');
  assert.doesNotMatch(home, /tags\.includes\('romantic'\)/, 'homepage shelf has no private romantic-tag filter');
});
