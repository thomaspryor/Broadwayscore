import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildSiblingIndex, resolveWriteTarget, textAtOwnVenueDuringRun, textPicksShowOver } = require('../../scripts/lib/market-routing');

// BRO-10427: two reader-site reviews were added to the right show and stored on another production, because the date vote
// only looks for the theatre's name in the link. The review's own words name it.
const shows = [
  { id: 'producers-london', title: 'The Producers', category: 'west-end', venue: 'Garrick Theatre, London', previewsStartDate: '2025-08-30', openingDate: '2025-09-15', closingDate: '2026-09-19' },
  { id: 'producers-illinois', title: 'The Producers', category: 'regional', venue: 'Cadillac Playhouse, Aurora, IL', openingDate: '2026-06-16', closingDate: '2026-08-01' },
  { id: 'mary-broadway', title: 'Oh, Mary!', category: 'broadway', venue: 'Lyceum Theatre', status: 'open', previewsStartDate: '2024-06-26', openingDate: '2024-07-11' },
  { id: 'mary-la', title: 'Oh, Mary!', category: 'regional', venue: 'Ahmanson, Los Angeles, California', openingDate: '2026-06-10', closingDate: '2026-07-20' },
  { id: 'mary-london', title: 'Oh, Mary!', category: 'west-end', venue: 'Trafalgar Theatre', previewsStartDate: '2025-12-03', openingDate: '2025-12-18', closingDate: '2027-06-05' },
];
const siblingIndex = buildSiblingIndex(shows);
const route = (showId, publishDate, text) => resolveWriteTarget({
  showId, category: shows.find(s => s.id === showId).category, siblingIndex, publishDate, text,
  url: 'https://www.example.com/post/review', outletId: 'theverdictnyc',
});

test('a review that names its own run\'s theatre stays on that run', () => {
  const producers = 'A loud, silly night at the Garrick Theatre for an old Broadway hit.';
  assert.equal(route('producers-london', '2026-07-15', producers).action, 'accept');
  const mary = 'Short and very silly. At the Lyceum Theater.';
  assert.equal(route('mary-broadway', '2026-01-24', mary).action, 'accept');
});

test('without that the date vote still moves it', () => {
  for (const text of [null, '', 'A very funny evening with a fine cast.']) {
    assert.equal(route('producers-london', '2026-07-15', text).showId, 'producers-illinois');
    assert.equal(route('mary-broadway', '2026-01-24', text).showId, 'mary-london');
  }
});

test('a review of the other run that only recalls this theatre still moves', () => {
  assert.equal(route('mary-broadway', '2025-12-20', 'After the Lyceum Theatre it has come to the Trafalgar Theatre.').showId, 'mary-london');
  assert.equal(route('mary-broadway', '2025-12-20', 'A hit at the Lyceum Theatre, it now lands in the West End.').showId, 'mary-london');
});

test('another city\'s house counts even when its name is one word, and so does the city itself', () => {
  assert.equal(route('mary-broadway', '2026-06-12', 'At the Ahmanson, the hit from the Lyceum Theatre lands.').showId, 'mary-la');
  assert.equal(route('mary-broadway', '2026-06-12', 'Los Angeles gets the hit from the Lyceum Theatre.').showId, 'mary-la');
});

test('a tour stop or plain prose never keeps a review', () => {
  const show = { title: 'X', category: 'broadway', venue: 'Winter Garden Theatre', status: 'open', openingDate: '2025-08-14' };
  const ukTour = { category: 'regional', venue: 'Mayflower Theatre, Southampton (UK and Ireland Tour)' };
  const text = 'Southampton gets the show from the Winter Garden Theatre.';
  assert.equal(textPicksShowOver(text, show, ukTour, '2026-01-10'), false);
  const town = { category: 'regional', venue: 'Opera House, Salem, OR' };
  assert.equal(textPicksShowOver('At the Winter Garden Theatre it soars.', show, town, '2026-01-10'), true);
  assert.equal(textPicksShowOver('The touring cast matches the Winter Garden Theatre one.', show, town, '2026-01-10'), false);
  assert.equal(textPicksShowOver('A new off-Broadway theatre company stages it.', { ...show, venue: 'Broadway Theatre' }, town, '2026-01-10'), false);
});

test('a closed run with no stored closing date is not treated as running for years', () => {
  const closed = buildSiblingIndex(shows.map(s => (s.id === 'mary-broadway' ? { ...s, status: 'closed' } : s))).get('mary-broadway');
  assert.equal(textAtOwnVenueDuringRun(closed, 'At the Lyceum Theatre.', '2026-01-24'), false);
  assert.equal(textAtOwnVenueDuringRun(closed, 'At the Lyceum Theatre.', '2024-08-01'), true);
});

test('a review dated outside the run gets no say', () => {
  const run = siblingIndex.get('producers-london');
  assert.equal(textAtOwnVenueDuringRun(run, 'At the Garrick Theatre.', '2026-07-15'), true);
  assert.equal(textAtOwnVenueDuringRun(run, 'At the Garrick Theatre.', new Date('2026-07-15')), true, 'a Date works too');
  assert.equal(textAtOwnVenueDuringRun(run, 'At the Garrick Theatre.', '2026-09-25'), false);
  assert.equal(textAtOwnVenueDuringRun(run, 'At the Garrick Theatre.', '2025-08-01'), false);
});
