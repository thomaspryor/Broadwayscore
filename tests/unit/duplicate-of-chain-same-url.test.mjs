// BRO-8917 class guard: a duplicateOf copy whose reference is itself a copy of a live review, on the same URL, is excluded
// (downstate-2026: totaltheater1--unknown.json -> totaltheater1--totaltheater.json -> theater-life--david-sheward.json
// shipped the Sheward review twice). Synthetic files only, no review text.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { duplicateOfExclusion } = require('../../scripts/lib/duplicate-of-exclusion.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const SHOW_ROW = { id: 'chain-show-2026', title: 'Chain Show', category: 'broadway', openingDate: '2026-11-01' };
process.on('exit', useShowsFixture([SHOW_ROW]));
const g = require('../../scripts/lib/review-guards.js');

const SHOW = { id: 'chain-show-2026', title: 'Chain Show', category: 'broadway', openingDate: '2026-11-01' };
const base = (o) => ({ showId: SHOW.id, contentTier: 'complete', fullText: 'x '.repeat(400), publishDate: '2026-11-10', ...o });

function judge(files, name) {
  const dir = makeTmpDir(after, 'chain-');
  for (const [f, d] of Object.entries(files)) fs.writeFileSync(path.join(dir, f), JSON.stringify(d));
  const fp = path.join(dir, name);
  const data = JSON.parse(fs.readFileSync(fp, 'utf8'));
  return duplicateOfExclusion(data, fp, {
    fileCount: Object.keys(files).length,
    referenceExcluded: (ref, rp) => !g.isIncludableForRebuild(ref, SHOW, rp),
    referenceIsCopy: (ref, rp) => g.duplicateOfRefIsCopy(ref, SHOW, rp, data),
    inheritedFlag: (d, ref, rp) => g.duplicateOfInheritedFlag(d, ref, SHOW, rp),
  }).reason;
}

const live = base({ outletId: 'theater-life', criticName: 'A Critic', url: 'https://a.example/review' });
const middle = (url) => base({ outletId: 'repost', criticName: 'A Critic', url, duplicateOf: 'live.json', isSyndicatedDuplicate: true, syndicatedPrimaryFile: `${SHOW.id}/live.json` });

test('a same-URL copy of a copy of a live review is excluded', () => {
  const url = 'https://b.example/post';
  const reason = judge({ 'live.json': { ...live }, 'middle.json': middle(url), 'last.json': base({ outletId: 'repost', criticName: 'Unknown', url, duplicateOf: 'middle.json' }) }, 'last.json');
  assert.equal(reason, 'skippedDuplicateOf');
});

test('a different-URL pointer into a copy stays recovered (the pointer may be wrong)', () => {
  const reason = judge({ 'live.json': { ...live }, 'middle.json': middle('https://b.example/post'), 'last.json': base({ outletId: 'repost', criticName: 'Other', url: 'https://c.example/other', duplicateOf: 'middle.json' }) }, 'last.json');
  assert.equal(reason, null);
});

test('the middle copy itself is still excluded, the live original is not touched', () => {
  const files = { 'live.json': { ...live }, 'middle.json': middle('https://b.example/post') };
  assert.equal(judge(files, 'middle.json'), 'skippedDuplicateOf');
  assert.equal(judge(files, 'live.json'), null);
});

test('a same-URL copy of a copy whose chain ends at an excluded (wrong production) original stays recovered', () => {
  const url = 'https://b.example/post';
  const dead = { ...live, wrongProduction: true };
  const reason = judge({ 'live.json': dead, 'middle.json': middle(url), 'last.json': base({ outletId: 'repost', criticName: 'Unknown', url, duplicateOf: 'middle.json' }) }, 'last.json');
  assert.equal(reason, null);
});
