// LIVE-DATA-LANE: asserts the committed pending-fix plan data/pending-fixes/bro-9548.json, which only changes with this card
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { detectDiscoveryType } = require('../../scripts/lib/discovery-show-type');
const { parseOltTheaterEvents } = require('../../scripts/lib/olt-enrichment');
const { classifyGenre } = require('../../scripts/lib/genre-classification');
const unregister = require('tsx/cjs/api').register();
const { isOperaShowPath } = require('../../src/lib/opera-show-ids');
after(unregister);

test('La Traviata pending opera correction has opera navigation for both URL forms', () => {
  const { plan } = require('../../data/pending-fixes/bro-9548.json');
  const action = plan.actions.find(action => action.showId === 'la-traviata-west-end-2027');
  assert.equal(action.field, 'type');
  assert.equal(action.newValue, 'opera');
  assert.ok(isOperaShowPath(`/show/${action.showId}`));
  assert.ok(isOperaShowPath('/show/la-traviata-west-end'));
});

function oltRow(title, description, venue = 'London Coliseum') {
  const [row] = parseOltTheaterEvents(`<script type="application/ld+json">${JSON.stringify({
    '@type': 'TheaterEvent', name: title, description,
    location: { title: venue, name: 'https://example.test/venue/' },
  })}</script>`);
  return { ...row, genre: classifyGenre(row), category: 'west-end' };
}
const type = (show, options) => detectDiscoveryType(show, options).detectedType;

test('OLT opera description at a London opera house becomes opera', () => {
  assert.equal(type(oltRow('La Traviata', "Verdi's opera, performed by English National Opera.")), 'opera');
  assert.equal(type(oltRow('New Work', 'A new opera.', 'Royal Opera House')), 'opera');
  assert.equal(type(oltRow('New Work', 'ENO presents a new production.')), 'opera');
  assert.equal(type(oltRow('A Masked Ball', "Verdi's opera in a new production for Royal Ballet and Opera.", 'Royal Opera House')), 'opera');
});

test('OLT plot-only copy can use an exact known opera title at an opera house', () => {
  const options = { existingShows: [{ title: 'La Traviata', type: 'opera' }] };
  assert.equal(type(oltRow('La Traviata', 'Violetta falls in love with Alfredo.'), options), 'opera');
  assert.equal(type(oltRow('La Traviata Reimagined', '', 'London Coliseum'), options), 'play');
  assert.equal(type(oltRow('La Traviata', '', 'Almeida Theatre'), options), 'play');
});

test('Coliseum and Royal Opera House ballet never inherits opera from its house or title', () => {
  for (const venue of ['London Coliseum', 'Royal Opera House']) {
    assert.equal(type(oltRow('Nutcracker', 'English National Ballet returns.', venue)), 'play');
    assert.equal(type(oltRow('Carmen', 'A ballet inspired by the opera.', venue), {
      detectedType: 'opera', confidence: 'high',
      existingShows: [{ title: 'Carmen', type: 'opera' }],
    }), 'play');
    assert.equal(type({ ...oltRow('Carmen', 'A fresh production.', venue), genre: 'dance' }, {
      existingShows: [{ title: 'Carmen', type: 'opera' }],
    }), 'play');
  }
});

test('venue alone and references to opera do not retype musicals, plays or concerts', () => {
  assert.equal(type(oltRow('Unknown', 'A new production.')), 'play');
  assert.equal(type(oltRow('The Phantom of the Opera', 'The musical returns.'), { detectedType: 'musical' }), 'musical');
  assert.equal(type(oltRow('The Phantom of the Opera', 'At the home of English National Opera.'), { detectedType: 'musical' }), 'musical');
  assert.equal(type(oltRow('Kinky Boots The Musical', 'At the home of English National Opera.')), 'musical');
  assert.equal(type(oltRow('New Work', 'A new musical, at the home of English National Opera.')), 'play');
  assert.equal(type(oltRow('Opera Stars', 'English National Opera in concert.')), 'play');
  assert.equal(type(oltRow('A Play', 'A play about an opera singer.'), { detectedType: 'play' }), 'play');
  assert.equal(type(oltRow('A Drama', 'Following an opera singer through London.')), 'play');
});

test('explicit source types retain priority; TodayTix Opera is an opera, not special', () => {
  assert.equal(type({ ...oltRow('Tosca', ''), todayTixCategory: 'Opera' }), 'opera');
  assert.equal(type({ ...oltRow('Tao of Glass', '', 'Soho Place'), todayTixCategory: 'Opera' }), 'special');
  for (const [category, expected] of [['Plays', 'play'], ['Musicals', 'musical'], ['Dance', 'special']]) {
    assert.equal(type({ ...oltRow('Carmen', 'An opera.'), todayTixCategory: category }), expected);
  }
  assert.equal(type({ ...oltRow('Carmen', 'An opera.'), ibdbShowType: 'play' }), 'play');
});

test('BRO-9548: rock/soap opera and passing ENO mentions are not typed opera', () => {
  assert.notEqual(type(oltRow('Jesus Christ Superstar', 'A rock opera by Lloyd Webber.')), 'opera');
  assert.notEqual(type(oltRow('Hot Mess', 'A soap opera spoof comedy.')), 'opera');
  assert.notEqual(type(oltRow('Sunset Blvd', 'In association with ENO.')), 'opera');
});

test('BRO-9548: a same-title opera does not make a ballet an opera', () => {
  const options = { existingShows: [{ title: 'Carmen', type: 'opera' }] };
  assert.notEqual(type({ ...oltRow('Carmen', 'A new ballet.'), listingGenre: 'Ballet' }, options), 'opera');
});

test('BRO-9548: "a night at the opera" and loose "about the opera" copy are not opera', () => {
  assert.notEqual(type(oltRow('A Night at the Opera', 'A Marx Brothers tribute.')), 'opera');
  assert.notEqual(type(oltRow('Curtain Call', 'A comedy about the opera world.')), 'opera');
  assert.equal(type(oltRow('New Work', 'A new opera.')), 'opera');
});
