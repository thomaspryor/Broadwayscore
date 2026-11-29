import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveMetro, resolveMetroInfo, hubMetros, citySlug, TABLE } = require('./venue-metro.js');
const { REGIONAL_FEEDER_VENUES, feederVenueCity } = require('./aggregator-candidate-extract.js');

test('table covers the six UK hubs plus Chicago, DC and LA with >=40 venues', () => {
  assert.ok(TABLE.venues.length >= 40, `only ${TABLE.venues.length} venues`);
  for (const hub of ['manchester', 'yorkshire', 'bristol-bath', 'stratford', 'chichester', 'scotland', 'chicago', 'washington-dc', 'los-angeles']) {
    const metros = hubMetros(hub);
    assert.ok(metros.length > 0, `hub ${hub} has no metros`);
    assert.ok(TABLE.venues.some((v) => metros.includes(v.metro)), `hub ${hub} has no venues`);
  }
});

test('every venue and place points at a declared metro', () => {
  for (const v of TABLE.venues) assert.ok(TABLE.metros[v.metro], `${v.venue} -> unknown metro ${v.metro}`);
  for (const [p, m] of Object.entries(TABLE.places)) assert.ok(TABLE.metros[m], `${p} -> unknown metro ${m}`);
  for (const [slug, m] of Object.entries(TABLE.metros)) {
    if (m.hub) assert.ok(TABLE.hubs[m.hub], `${slug} -> unknown hub ${m.hub}`);
  }
});

test('resolves real shows.json venue spellings', () => {
  const cases = [
    ['Royal Exchange Theatre, Manchester', 'manchester-uk'],
    ['Royal Shakespeare Theatre, Stratford-upon-Avon', 'stratford-upon-avon-uk'],
    ['Minerva Theatre, Chichester', 'chichester-uk'],
    ['Crucible Theatre, Sheffield', 'sheffield-uk'],
    ['Theatre Royal, Bath', 'bath-uk'],
    ['Citizens Theatre, Glasgow', 'glasgow-uk'],
    ["A.R.T.'s Loeb Drama Center, Cambridge, MA", 'boston-ma'],
    ['Signature Theatre (The MAX), Arlington, VA', 'washington-dc'],
    ['Northlight Theatre, Evanston, IL', 'chicago-il'],
    ['Ahmanson Theatre, Los Angeles, CA', 'los-angeles-ca'],
    ['Goodman Theatre, Chicago, IL', 'chicago-il'],
    ['Emerson Colonial Theatre, Boston, MA', 'boston-ma'],
  ];
  for (const [venue, want] of cases) assert.equal(resolveMetro(venue), want, venue);
});

test('generic US suffix uses the /tours/[city] slug rule', () => {
  assert.equal(resolveMetro('Some New House, Nashville, TN'), citySlug('Nashville, TN'));
  assert.equal(resolveMetroInfo('Some New House, Nashville, TN').country, 'US');
  assert.equal(resolveMetroInfo('Stratford Festival Theatre, Stratford, ON').country, 'CA');
});

test('London, NYC, multi-city and generic names do not resolve', () => {
  for (const venue of [
    'Lyceum Theatre', 'Lyric Theatre', 'Old Vic', 'The Old Vic, London', 'Theatre Royal Drury Lane',
    'Theatre Royal Haymarket', 'Signature Theatre', 'Home', 'Lyric Hammersmith', 'Everyman Theatre, Cheltenham',
    'U.S. National Tour (Chicago, Los Angeles, Washington D.C., San Francisco, Boston)',
    'Regional Tryouts (Arlington, VA 2020; Millburn, NJ 2024)', '', null,
    // display names never match bare (second-opinion review, BRO-6515)
    'Royal Court Theatre', 'Court Theatre', 'Old Globe Theatre, London', 'The Wallis Theatre, London',
    'Park Avenue Armory, New York, NY', 'Steppenwolf, London, UK', 'The Wallis, London, England',
  ]) assert.equal(resolveMetro(venue), null, String(venue));
});

test('no drift: every REGIONAL_FEEDER_VENUES city resolves to a metro', () => {
  const cities = [...new Set(REGIONAL_FEEDER_VENUES.map((v) => v.city))];
  for (const city of cities) {
    const venue = `Test House, ${city}`;
    assert.ok(resolveMetro(venue), `feeder city ${city} unmapped`);
  }
  assert.equal(feederVenueCity('Royal Exchange Theatre'), 'Manchester');
});

test('regional add path stamps city from the same table', () => {
  const { buildRegionalShowEntry } = require('../promote-ob-venue-candidates.js');
  const uk = buildRegionalShowEntry({ title: 'Hamlet', venue: 'Royal Exchange Theatre', articlePublishedAt: '2025-03-01T10:00:00Z', source: 'guardian-review' });
  assert.equal(uk.city, 'manchester-uk');
  const us = buildRegionalShowEntry({ title: 'Ragtime', venue: 'Goodman Theatre', articlePublishedAt: '2025-03-01T10:00:00Z', source: 'bww' });
  assert.equal(us.city, 'chicago-il');
});

test('an explicit trailing place beats an alias that points elsewhere', () => {
  assert.equal(resolveMetro('Northern Stage, White River Junction, VT'), 'white-river-junction-vt');
  assert.equal(resolveMetro('Northern Stage, Newcastle'), 'newcastle-uk');
  assert.equal(resolveMetro('Crucible, Sheffield'), 'sheffield-uk');
});

// BRO-8476 follow-up: a regional show added by a pending-fix plan carries the metro its venue resolves to,
// and Gloucester and Pittsfield have explicit metro entries (Gloucester rolls up under the Boston hub).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('Gloucester and Pittsfield are declared metros; Norwell and Vista map to their hub metros', () => {
  assert.equal(resolveMetro('Gloucester Stage Company, Gloucester, MA'), 'gloucester-ma');
  assert.equal(TABLE.metros['gloucester-ma'].hub, 'boston');
  assert.equal(resolveMetro('Boyd-Quinson Theater, Pittsfield, MA'), 'pittsfield-ma');
  assert.ok(TABLE.metros['pittsfield-ma']);
  assert.equal(resolveMetro('The Company Theatre, Norwell, MA'), 'boston-ma');
  assert.equal(resolveMetro('Moonlight Stage Productions, Vista, CA'), 'san-diego-ca');
});

test('every regional add-show action in data/pending-fixes carries a city that is a declared metro or the one its venue resolves to', () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'data', 'pending-fixes');
  const bad = [];
  // Fixed live by plan bro-8486 (city set to los-angeles-ca); the old plan file keeps its original text.
  const FIXED_LIVE = new Set(['the-peterson-show-regional-2026']);
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    let plan;
    try { plan = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const actions = (plan.plan && plan.plan.actions) || [];
    for (const a of actions) {
      const s = a && a.type === 'add-show' && a.show;
      if (!s || s.market !== 'regional' || !s.city || !s.venue || FIXED_LIVE.has(s.id)) continue;
      if (!TABLE.metros[s.city] && resolveMetro(s.venue) !== s.city) bad.push(`${f}: ${s.id} city ${s.city} is not declared and venue resolves ${resolveMetro(s.venue)}`);
    }
  }
  assert.deepEqual(bad, []);
});
