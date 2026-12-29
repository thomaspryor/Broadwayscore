// BRO-10138: a matching headline must not override a round-up about another show.
// All quotes and the show catalogue are fixtures, independent of live data.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { useShowsFixture } = require('../../scripts/lib/shows-json-fixture.js');
const { roundupExcerptsAboutShow } = require('../../scripts/lib/aggregator-page-show-guard.js');
const target = { id: 'les-miserables-west-end-2021', title: 'Les Misérables' };
after(useShowsFixture([
  target,
  { id: 'producers-2001', title: 'The Producers' },
  { id: 'producers-2025', title: 'The Producers' },
  { id: 'totoro-2025', title: 'My Neighbour Totoro' },
  { id: 'peter-pan-2025', title: 'Wendy and Peter Pan' },
  { id: 'future-2021', title: 'Back to the Future' },
  { id: 'hamlet-2025', title: 'Hamlet' },
  { id: 'company-2021', title: 'Company' },
  { id: 'michael-2025', title: 'Michael' },
  { id: 'hamilton-2025', title: 'Hamilton' },
  { id: 'beauty-2025', title: 'Sleeping Beauty' },
  { id: 'henry-2025', title: 'Henry IV' },
  { id: 'twelfth-2025', title: 'Twelfth Night' },
]));

const filler = 'The ensemble brings wit and energy to the staging, with striking designs and a lively second act. ';
const rows = (titles) => titles.map((title, i) => ({
  excerpt: `${title ? `${title} is a remarkable evening. ` : ''}${filler.repeat(2)} Verdict ${i}.`,
}));
const check = (quotes, show = target) => roundupExcerptsAboutShow(quotes, show, {
  pageTitle: `${show.title} reviews round-up`,
});

test('matching headline cannot rescue excerpts dominated by a different known show', () => {
  const result = check(rows(['The Producers', 'The Producers', 'The Producers', null]));
  assert.equal(result.ok, false);
  assert.equal(result.judged, true);
  assert.match(result.reason, /producers/i);
});

test('18-row shape: half name the rival, half omit titles, none name the target', () => {
  assert.equal(check(rows([...Array(9).fill('The Producers'), ...Array(9).fill(null)])).ok, false);
});

test('the rule applies to other show pairs', () => {
  const totoro = { id: 'totoro-2025', title: 'My Neighbour Totoro' };
  assert.equal(check(rows(Array(4).fill('Wendy and Peter Pan')), totoro).ok, false);
});

test('one target mention cannot rescue a page dominated by rival-only excerpts', () => {
  assert.equal(check(rows(['The Producers', 'The Producers', 'The Producers', target.title])).ok, false);
});

test('a true page and repeated comparisons naming the target still pass', () => {
  assert.equal(check(rows([target.title, target.title, target.title, null])).ok, true);
  assert.equal(check(rows(Array(4).fill('Les Miserables recalls The Producers'))).ok, true);
  assert.equal(check(rows(Array(4).fill('Les Miz recalls The Producers'))).ok, true);
});

test('title-free excerpts still trust the headline, including Back to the Future', () => {
  const future = { id: 'future-2021', title: 'Back to the Future' };
  assert.equal(check(rows(Array(6).fill(null)), future).ok, true);
});

test('short quotes, fewer than three excerpts, and missing excerpts remain safe', () => {
  assert.equal(check(Array.from({ length: 6 }, () => ({ excerpt: 'The Producers: delightful.' }))).ok, true);
  assert.equal(check(rows(['The Producers', 'The Producers'])).ok, true);
  assert.equal(check([null, {}, { excerpt: 42 }]).ok, true);
});

test('isolated comparisons and a minority of rival excerpts do not reject a page', () => {
  assert.equal(check(rows(['The Producers', 'The Producers', null, null, null])).ok, true);
  assert.equal(check(rows(['The Producers', 'The Producers', 'The Producers', null, null, null, null])).ok, true);
});

test('repeated words in one excerpt and duplicate catalogue productions are not extra votes', () => {
  assert.equal(check(rows(['The Producers and The Producers and The Producers', null, null, null])).ok, true);
});

test('ordinary prose and one capitalized mention do not become a rival consensus', () => {
  const prose = rows(Array(6).fill(null)).map(r => ({ excerpt: `The company thanks the producers for their support. ${r.excerpt}` }));
  assert.equal(check(prose).ok, true);
  prose[0].excerpt += ' The Producers was an earlier hit.';
  assert.equal(check(prose).ok, true);
});

test('single names may be actors or characters, so they cannot overturn a headline', () => {
  for (const name of ['Michael', 'Hamilton', 'Hamlet']) {
    assert.equal(check(rows(Array(4).fill(name))).ok, true, name);
  }
});

test('source works named in the synopsis are not rival-show evidence', () => {
  const hex = { id: 'hex-2022', title: 'Hex', synopsis: 'A fairy reimagines Sleeping Beauty.' };
  const kings = { id: 'kings-2024', title: 'Player Kings', synopsis: 'A new adaptation of Henry IV.' };
  assert.equal(check(rows(Array(6).fill('Sleeping Beauty')), hex).ok, true);
  assert.equal(check(rows(Array(6).fill('Henry IV')), kings).ok, true);
});

test('adaptation excerpts identify a source work without a synopsis', () => {
  const playOn = { id: 'play-on-1997', title: 'Play On!' };
  const excerpts = [
    'Twelfth Night relocated to Harlem in this musical.',
    'Giving Shakespeare’s Twelfth Night a jazz twist, the revival is joyful.',
    'The musical blends elements of Twelfth Night and jazz.',
    'Twelfth Night is relocated to the Cotton Club in this musical.',
    'Play On! is a musical spin on Twelfth Night.',
  ].map(excerpt => ({ excerpt: excerpt + filler.repeat(2) }));
  assert.equal(check(excerpts, playOn).ok, true);
  assert.equal(check(rows(Array(4).fill('The Producers')), playOn).ok, false);
});

test('an unknown title cannot supply positive mismatch evidence', () => {
  assert.equal(check(rows(Array(4).fill('An Invented Unknown Show'))).ok, true);
});

test('without a matching headline the existing absent-title check still rejects', () => {
  assert.equal(roundupExcerptsAboutShow(rows(Array(4).fill(null)), target).ok, false);
});
