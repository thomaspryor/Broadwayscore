import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fillOpeningDatesFromReviews, emailMarket } from './opening-gaps.mjs';
import { checkCandidate } from './subject-writer.mjs';

const nutcracker = () => ({ id: 'n', status: 'open', category: 'west-end', venue: 'London Coliseum', openingDate: null, previewsStartDate: '2026-12-17', closingDate: '2027-01-10' });
const rv = (outletId, publishDate, x = {}) => ({ showId: 'n', outletId, publishDate, url: `https://${outletId}.example/r`, ...x });
const wave = [rv('a', '2026-12-18'), rv('b', '2026-12-18'), rv('c', '2026-12-18'), rv('d', '2026-12-19')];

test('an undated open show gets its opening from the press wave, even one from the last 3 days', () => {
  const s = nutcracker();
  assert.deepEqual(fillOpeningDatesFromReviews([s], wave, '2026-12-20'), [{ id: 'n', date: '2026-12-18', outlets: 3 }]);
  assert.equal(s.openingDate, '2026-12-18');
});

test('no guess from a lone review, an earlier run, flagged reviews, a dated show or a show still in previews', () => {
  const run = (show, reviews) => { const s = { ...nutcracker(), ...show }; fillOpeningDatesFromReviews([s], reviews, '2026-12-20'); return s.openingDate; };
  assert.equal(run({}, [rv('a', '2026-12-18')]), null);
  assert.equal(run({}, [rv('a', '2025-12-18'), rv('b', '2025-12-18')]), null);
  assert.equal(run({}, wave.map(r => ({ ...r, wrongProduction: true }))), null);
  for (const flag of ['isRoundupArticle', 'duplicateOf', 'isNonReview']) assert.equal(run({}, wave.map(r => ({ ...r, [flag]: true }))), null, flag);
  assert.equal(run({}, wave.map((r, i) => ({ ...r, publishDate: '2026-12-18', url: `https://one.example/${i}` }))), null, 'one site is not a wave');
  assert.equal(run({ openingDate: '2026-12-17' }, wave), '2026-12-17');
  assert.equal(run({ status: 'previews' }, wave), null);
  assert.equal(run({}, [rv('a', '2026-12-22'), rv('b', '2026-12-22')]), null, 'after the issue week');
});

test('emails label stand-up in a West End theatre as West End; other rows keep their category', () => {
  assert.equal(emailMarket({ category: 'off-west-end', genre: 'comedy', venue: 'Theatre Royal Haymarket' }), 'west-end');
  assert.equal(emailMarket({ category: 'off-west-end', genre: 'dance', venue: "Sadler's Wells" }), 'off-west-end');
  assert.equal(emailMarket({ category: 'off-west-end', venue: 'Charing Cross Theatre' }), 'off-west-end');
  assert.equal(emailMarket({ category: 'broadway', genre: 'magic', venue: 'Lyceum Theatre' }), 'broadway');
});

test('copy may not claim a market had no openings', () => {
  const pool = { numbers: new Set(), dates: new Set(), weekdays: new Set(), titles: [], titleNames: [] };
  const claims = (text) => checkCandidate({ subject: text, preheader: '', lede: '' }, pool).some(x => /no openings/.test(x));
  for (const bad of ['In a week without a single West End opening, Private Jones leads', 'All seven London openings this week are Off West End', 'No Broadway openings this week', 'Every opening this week was Off-Broadway', 'There were no openings on Broadway', 'All the openings were in the West End', 'Not a single West End opening this week', 'Nothing opened on Broadway']) assert.ok(claims(bad), bad);
  for (const ok of ['Seven London openings, led by Private Jones', 'No critic disliked the West End revival', 'All three West End openings pleased critics', 'Notes from the West End openings', 'No one panned the West End opening of Hamlet', 'Now on Broadway: Oh Mary opens to raves', 'Not a single critic skipped the Broadway opening', 'All three openings were Off-Broadway premieres']) assert.ok(!claims(ok), ok);
});
