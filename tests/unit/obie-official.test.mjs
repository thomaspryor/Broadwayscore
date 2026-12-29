/** Official Obie pages, hand-verified results and ceremony years (BRO-10106). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { yearUrl, obieCategory, pieceTitles, parseObieYear } = require('../../scripts/lib/obie-official.js');
const { EVENING_STANDARD, OFF_BROADWAY_ALLIANCE, withVerifiedResults } = require('../../scripts/lib/verified-award-results.js');
const { ceremonyYear } = require('../../scripts/lib/evening-standard-parser.js');
const { yearsThroughNow } = require('../../scripts/lib/year-page-precursor.js');
const { classifyCategory } = require('../../scripts/lib/classify-category.js');

test('reads an Obie year page, one entry per winner and show', () => {
  const li = (award, who, piece) => `<li data-award-title="${award}"><span class="winner-name">${who}</span><span class="piece-title">${piece}</span></li>`;
  const got = parseObieYear(`<ul>${li('Performance', 'A Person', 'English (Atlantic)')}${li('Sustained Excellence', 'B Person', 'for sustained excellence of design')}</ul>`);
  assert.deepEqual(got.map((e) => e.show), ['English']);
  assert.ok(classifyCategory(got[0].category), 'a collected category must score');
  assert.match(yearUrl(2024), /^https:\/\/www\.obieawards\.com\/events\/2020s\/year-24\/$/);
});

test('titles come out of the citation text whole', () => {
  assert.deepEqual(pieceTitles('Liberation (Roundabout) and Grangeville (Signature)'), ['Liberation', 'Grangeville']);
  assert.deepEqual(pieceTitles('Between Riverside and Crazy'), ['Between Riverside and Crazy']);
  assert.deepEqual(pieceTitles('for sustained excellence in lighting'), []);
  assert.equal(typeof obieCategory('Performance'), 'string');
});

test('verified results replace the scraped year and leave the others', () => {
  const out = withVerifiedResults({ 'Best Play': [{ year: 2019, winner: 'Sweat' }, { year: 2023, winner: 'Wrong' }] }, { 2023: { 'Best Play': ['The Motive and the Cue', 'Dear England'] } });
  assert.deepEqual(out['Best Play'].map((e) => e.winner), ['Sweat', 'The Motive and the Cue']);
  assert.equal(withVerifiedResults({}, { 2011: { X: ['Y'] } }, 2014).X, undefined);
  for (const table of [EVENING_STANDARD, OFF_BROADWAY_ALLIANCE]) {
    for (const cats of Object.values(table)) for (const [c, names] of Object.entries(cats)) assert.ok(names.length > 0 && classifyCategory(c), c);
  }
});

test('Evening Standard ordinals skip the years with no ceremony', () => {
  assert.deepEqual([65, 66, 67, 68, 69].map(ceremonyYear), [2019, 2022, 2023, 2025, null]);
});

test('year lists reach the current year on their own', () => {
  assert.deepEqual(yearsThroughNow(2025, new Date('2027-06-01T12:00:00Z')), [2025, 2026, 2027]);
});

test('a nominations article is a page read, not a failure; a run with no winners at all is (BRO-10182)', () => {
  const { mostYearsUnread } = require('../../scripts/lib/verified-award-results.js');
  assert.equal(mostYearsUnread({ years: 7, okYears: 3, failYears: 0 }), false);
  assert.equal(mostYearsUnread({ years: 7, okYears: 3, failYears: 4 }), true);
  assert.equal(mostYearsUnread({ years: 7, okYears: 0, failYears: 0 }), true);
  assert.equal(mostYearsUnread({ years: 1, okYears: 0, failYears: 0 }), false);
});
