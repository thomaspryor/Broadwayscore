// BRO-9575 class guard: a diary-catalog NYC show that outlets review but shows.json lacks must be flagged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { promotableDiaryShows } = require('./catalog-gap-diary.js');

const diary = [
  { id: 'd1', title: 'Mountain Girl', venue: 'Theatre 154', city: 'New York', category: 'off-broadway', openingDate: '2026-11-06' },
  { id: 'd2', title: 'Obit', venue: 'East Village Basement', city: 'New York', category: 'off-broadway', openingDate: '2026-05-10' },
  { id: 'd3', title: 'Hamilton', venue: 'x', city: 'London', category: 'west-end', openingDate: '2026-01-01' },
];
const reports = [
  { outletId: 'theater-scene', catalogGaps: [{ url: 'https://www.theaterscene.net/plays/offbway-plays/mountain-girl/victor-gluck/', headline: 'Mountain Girl' }] },
  { outletId: 'front-row-center', catalogGaps: [{ url: 'https://thefrontrowcenter.com/2026/11/mountain-girl/', headline: 'mountain girl' }, { url: 'https://thefrontrowcenter.com/2026/05/obit/', headline: 'Obit' }] },
];

test('flags a diary show with 2+ reviews from tracked outlets and none in shows.json', () => {
  const out = promotableDiaryShows(reports, diary, []);
  assert.equal(out.length, 1);
  assert.equal(out[0].title, 'Mountain Girl');
  assert.equal(out[0].reviews, 2);
  assert.deepEqual(out[0].outlets.sort(), ['front-row-center', 'theater-scene']);
});

test('skips a show shows.json already carries and wrong-market catalog rows', () => {
  assert.equal(promotableDiaryShows(reports, diary, [{ title: 'Mountain Girl' }]).length, 0);
  assert.equal(promotableDiaryShows([{ outletId: 'x', catalogGaps: [{ url: 'https://x.com/hamilton', headline: 'Hamilton' }, { url: 'https://x.com/hamilton2', headline: 'Hamilton review' }] }], diary, []).length, 0);
});

test('minReviews is honoured', () => {
  assert.equal(promotableDiaryShows(reports, diary, [], { minReviews: 3 }).length, 0);
});

test('review dates far from the opening, one-word titles and stopword titles do not count (review findings)', () => {
  const d = [
    { id: 'x1', title: 'Oh, Mary!', city: 'New York', category: 'off-broadway', openingDate: '2026-06-01' },
    { id: 'x2', title: 'Mountain Girl', city: 'New York', category: 'off-broadway', openingDate: '2026-11-06' },
    { id: 'x3', title: 'The Bald Soprano', city: 'New York', category: 'off-off-broadway', openingDate: '2026-10-15' },
  ];
  const r = [{ outletId: 'o', catalogGaps: [
    { url: 'https://x.com/mary-poppins', headline: 'Mary Poppins', publishDate: '2026-06-10' },
    { url: 'https://x.com/oh-mary-2', headline: 'Oh Mary', publishDate: '2026-06-12' },
    { url: 'https://x.com/mountain-girl-old', headline: 'Mountain Girl', publishDate: '2022-03-01' },
    { url: 'https://x.com/mountain-girl-old2', headline: 'Mountain Girl', publishDate: '2022-03-02' },
    { url: 'https://x.com/bald-soprano', headline: 'The Bald Soprano' }, { url: 'https://x.com/bald-soprano-2', headline: 'The Bald Soprano' },
  ] }];
  assert.equal(promotableDiaryShows(r, d, []).length, 0);
});
