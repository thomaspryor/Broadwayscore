// Sunday newsletter review 2026-12-20: a wrongShow flag on a same-title review
// of a DIFFERENT venue's production must never count as stale (the Dec 18
// sweep put Bourne's Sadler's Wells Cinderella onto the London Palladium panto).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isLikelyStaleWrongShow, reviewedVenueContradicts } = require('./review-guards.js');

const palladium = { id: 'cinderella-west-end-2026', title: 'Cinderella', venue: 'London Palladium', openingDate: '2026-12-17', category: 'west-end' };
const body = 'Prokofiev score ballet review. '.repeat(80);

test('reviewedVenue at another house contradicts the show venue', () => {
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: "Sadler's Wells" } }, palladium), true);
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: 'Leeds Grand Theatre' } }, palladium), true);
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: 'Des Moines Performing Arts' } }, { venue: 'Schoenfeld Theatre' }), true);
});

test('same house, partial names, or missing data do not contradict', () => {
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: 'The London Palladium' } }, palladium), false);
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: 'Playwrights Horizons' } }, { venue: 'Playwrights Horizons/Peter Jay Sharp Theater' }), false);
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: 'Theatre Royal, Haymarket' } }, { venue: 'Theatre Royal Haymarket' }), false);
  assert.equal(reviewedVenueContradicts({ contentVerification: {} }, palladium), false);
  assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: "Sadler's Wells" } }, { venue: '' }), false);
});

test('reviewer finding: renames, NT auditoria, placeholders and tours never contradict', () => {
  const no = (rv, show) => assert.equal(reviewedVenueContradicts({ contentVerification: { reviewedVenue: rv } }, show), false, rv + ' vs ' + show.venue);
  no('National Theatre, London', { venue: 'Lyttelton Theatre' });
  no('American Airlines Theatre', { venue: 'Todd Haimes Theatre' });
  no('Cort Theater', { venue: 'James Earl Jones Theatre' });
  no('Brooks Atkinson Theatre', { venue: 'Lena Horne Theatre' });
  no('Biltmore Theatre', { venue: 'Samuel J. Friedman Theatre' });
  no('Lincoln Center', { venue: 'Vivian Beaumont Theater' });
  no('Brooklyn Academy of Music', { venue: 'BAM Harvey Theater' });
  no('@sohoplace', { venue: 'Soho Place' });
  no('Theatre at St. Clements', { venue: "Theatre at St. Clement's" });
  no('Linda Gross Theater', { venue: 'Atlantic Theater Company' });
  no('Off-Broadway', { venue: 'Theaterlab' });
  no('unknown', { venue: 'Theaterlab' });
  no('Broadway', { venue: 'Gerald Schoenfeld Theatre' });
  no('Kennedy Center', { id: 'a-beautiful-noise-tour-2024', venue: 'North American Tour', category: 'tour' });
});

test('isLikelyStaleWrongShow refuses a wrongShow flag whose reviewedVenue is another house', () => {
  const data = {
    wrongShow: true, fullText: body, criticName: 'Julia Rank', outlet: 'London Theatre',
    url: 'https://londontheatre.co.uk/reviews/cinderella-review-palladium',
    contentVerification: { reviewedVenue: "Sadler's Wells", isValid: false },
  };
  assert.equal(isLikelyStaleWrongShow(data, palladium), false);
});
