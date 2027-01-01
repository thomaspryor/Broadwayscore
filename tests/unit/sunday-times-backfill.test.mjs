import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const lib = require('../../scripts/lib/sunday-times-backfill.js');

const show = (over) => ({ id: 'x-2018', title: 'Uncle Vanya', venue: 'Hampstead Theatre', openingDate: '2018-12-05', category: 'west-end', ...over });
const body = (w) => `${w} `.repeat(30).trim();

test('a show holding the daily review is still missing the Sunday one', () => {
  const reviews = ['times-uk', ...Array.from({ length: 10 }, (_, i) => `o${i}`)].map((outletId) => ({ showId: 'x-2018', outletId }));
  assert.equal(lib.missingShows([show()], reviews).length, 1);
  assert.deepEqual(lib.coverageByYear([show()], reviews), { 2018: { shows: 1, held: 0 } });
  assert.equal(lib.missingShows([show()], [...reviews, { showId: 'x-2018', outletId: 'sunday-times' }]).length, 0);
});

test('only the Sundays around the opening are read', () => {
  assert.deepEqual(lib.sundaysFor('2018-12-05'), ['2018-12-02', '2018-12-09', '2018-12-16', '2018-12-23', '2018-12-30', '2019-01-06']);
});

test('the daily article already held is never filed as the Sunday review', () => {
  const a = { url: 'https://www.thetimes.com/culture/article/uncle-vanya-review-abc123', date: '2018-12-09', headline: 'Theatre review: Uncle Vanya', byline: 'Quentin Letts', text: 'Uncle Vanya at the Hampstead is fine.' };
  assert.equal(lib.pickArticle(show(), [a], ['https://www.thetimes.co.uk/article/uncle-vanya-review-abc123']), null);
  assert.equal(lib.pickArticle(show(), [a], []).url, a.url);
});

test('listings and features are not reviews', () => {
  assert.equal(lib.isReviewArticle({ headline: 'What’s on at the theatre: Uncle Vanya', byline: 'Quentin Letts' }), false);
  assert.equal(lib.isReviewArticle({ headline: 'How to make a hit musical', byline: 'Liam Kelly' }), false);
  assert.equal(lib.isReviewArticle({ headline: 'Theatre review: Rust', byline: '' }), true);
});

test('a round-up is cut to this show, and stops at its initials', () => {
  const text = [
    'Uncle Vanya Hampstead Theatre, London NW3 ★★★', `${body('Chekhov')}. JE`,
    `Lamplighters, which has no heading. ${body('Charades')}`,
    'Sleeping Beauty Theatre Royal Stratford East, London E15 ★★★★', `${body('Panto')}. MS`,
  ].join('\n');
  const sec = lib.sectionFor(show(), { headline: 'Theatre reviews', text }, 'headline');
  assert.equal(sec.stars, '3/5');
  assert.match(sec.text, /Chekhov/);
  assert.doesNotMatch(sec.text, /Charades|Panto/);
});

test('headings stacked before or after the reviews still give each show its own part', () => {
  const rows = ['Macbeth Royal Shakespeare Theatre ★★★★☆', 'As You Like It Shakespeare’s Globe ★★★☆☆'];
  const prose = [`Macbeth is loud. ${body('Dagger')}`, `The Globe’s As You Like It is slight. ${body('Forest')}`];
  const s = show({ title: 'As You Like It', venue: "Shakespeare's Globe" });
  for (const lines of [[...rows, ...prose], [...prose, ...rows]]) {
    const sec = lib.sectionFor(s, { headline: 'Macbeth review', text: lines.join('\n') }, 'body');
    assert.equal(sec.stars, '3/5');
    assert.match(sec.text, /Forest/);
    assert.doesNotMatch(sec.text, /Dagger/);
  }
});

test('a show is recorded as having none only when every Sunday and article was read', () => {
  const all = new Set(lib.sundaysFor('2018-12-05'));
  assert.equal(lib.outcomeFor(show(), null, all, []), 'none');
  assert.equal(lib.outcomeFor(show(), null, new Set(['2018-12-09']), []), 'incomplete');
  assert.equal(lib.outcomeFor(show(), null, all, [{ date: '2018-12-09' }]), 'incomplete');
  assert.equal(lib.outcomeFor(show(), { section: null }, all, []), 'needs-split');
});
