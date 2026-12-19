/**
 * BRO-9116 Round 2: the app's people index files (src/lib/mobile-people-index.ts).
 * Calls the real builder (CLAUDE.md rule 15) on fixture profiles: no data files are read.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPeopleIndexMobile, peopleIndexRows, PEOPLE_INDEX_VERSION, type PeopleProfileLike } from '../../src/lib/mobile-people-index';

const p = (name: string, showCount: number, o: Partial<PeopleProfileLike> = {}): PeopleProfileLike =>
  ({ name, slug: name.toLowerCase().replace(/\W+/g, '-'), showCount, avgScore: 70.6, openShowCount: 0, ...o });

test('peopleIndexRows: most shows first, name breaks ties, score rounded, duplicate slugs dropped', () => {
  const rows = peopleIndexRows([p('Bea', 2), p('Al', 5, { avgScore: null, openShowCount: 1 }), p('Ann', 2), p('Bea Dup', 1, { slug: 'bea' })]);
  assert.deepEqual(rows, [['al', 'Al', 5, null, 1], ['ann', 'Ann', 2, 71, 0], ['bea', 'Bea', 2, 71, 0]]);
});

test('peopleIndexRows: slugOf maps to the slug the person file uses', () => {
  assert.equal(peopleIndexRows([p('Al', 1)], (x) => `u-${x.slug}`)[0][0], 'u-al');
});

test('buildPeopleIndexMobile: fixed order, empty groups left out, person route per kind', () => {
  const { index, files } = buildPeopleIndexMobile({
    generatedAt: 'G',
    groups: [
      { kind: 'composer', profiles: [p('Cy', 3)] },
      { kind: 'cast', profiles: [p('Al', 1), p('Bo', 2)] },
      { kind: 'lyricist', profiles: [] },
    ],
  });
  assert.equal(index.v, PEOPLE_INDEX_VERSION);
  assert.deepEqual(index.lists, [{ kind: 'cast', title: 'Actors', count: 2 }, { kind: 'composer', title: 'Composers', count: 1 }]);
  assert.equal(files.get('cast')!.person, 'cast');
  assert.equal(files.get('composer')!.person, 'creative');
  assert.equal(files.get('composer')!.path, '/composers');
  assert.equal(files.has('lyricist'), false);
});
