/** Pulitzer credits are held to the real list, which the enricher applies on every refresh (BRO-10430). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { wrongPulitzerCredits, settlePulitzerCredits } = require('../../scripts/lib/pulitzer-credits.js');
const read = (f) => JSON.parse(readFileSync(new URL(`../../data/precursors/${f}`, import.meta.url), 'utf8')).data;
const table = read('pulitzer.json');
const finalist = (year) => ({ pulitzer: { wins: [], finalist: ['Drama'], year } });
const win = (year) => ({ pulitzer: { wins: ['Drama'], finalist: [], year } });

test('false credits are dropped, a false win becomes the finalist spot, real ones stay', () => {
  const shows = {
    'stereophonic-2024': { tony: {}, pulitzerFinalist: { year: 2024 } },
    'the-last-night-of-ballyhoo-1997': win(1997),
    'broadway-1987': finalist(1987),
    'seven-guitars-1996': finalist(1996),
    'doubt-2005': win(2005),
    'angels-in-america-perestroika-1993': win(1993),
    'a-play-from-the-future-2090': win(2090),
  };
  assert.equal(settlePulitzerCredits(shows, table).length, 4);
  assert.deepEqual(shows, {
    'stereophonic-2024': { tony: {} },
    'the-last-night-of-ballyhoo-1997': finalist(1997),
    'broadway-1987': {},
    'seven-guitars-1996': {},
    'doubt-2005': win(2005),
    'angels-in-america-perestroika-1993': win(1993),
    'a-play-from-the-future-2090': win(2090),
  });
  assert.deepEqual(wrongPulitzerCredits(shows, table), []);
});

test('a play that was a finalist and later won counts once; a credit with no year or no content goes', () => {
  const both = { pulitzer: { wins: ['Drama'], finalist: ['Drama'], year: 1990 } };
  const shows = { 'the-piano-lesson-1990': both, 'proof-2000': { pulitzer: { wins: ['Drama'], finalist: [] } }, 'sweat-2017': { pulitzer: { wins: [], finalist: [], year: 2017 } } };
  assert.equal(settlePulitzerCredits(shows, table).length, 3);
  assert.deepEqual(shows, { 'the-piano-lesson-1990': win(1990), 'proof-2000': {}, 'sweat-2017': win(2017) });
});

test('"and", "&" and a bracketed middle of a title', () => {
  const t = [{ year: 2015, winner: 'The (Curious Case of the) Watson Intelligence', finalists: ['Father & Son (Parts 1 & 2)'] }];
  const shows = { 'the-curious-case-of-the-watson-intelligence-2014': win(2015), 'father-and-son-2014': finalist(2015), 'the-2014': win(2015) };
  assert.equal(settlePulitzerCredits(shows, t).length, 1);
  assert.deepEqual(shows['the-2014'], {});
});

test('a show whose id carries the theater is known by its title', () => {
  const shows = { 'liberation-roundabout-off-broadway-2025': win(2026) };
  assert.equal(wrongPulitzerCredits(shows, table).length, 1);
  assert.deepEqual(wrongPulitzerCredits(shows, table, () => 'Liberation'), []);
});

test('the credits we place by hand are all on the real list', () => {
  const shows = {};
  for (const e of read('pulitzer-historic.json')) {
    if (e.winnerId) shows[e.winnerId] = win(e.year);
    for (const id of e.finalistIds || []) shows[id] = finalist(e.year);
  }
  assert.ok(Object.keys(shows).length > 40);
  assert.deepEqual(wrongPulitzerCredits(shows, table), []);
});
