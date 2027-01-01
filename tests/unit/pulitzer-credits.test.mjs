/** Pulitzer credits are held to the real list, which the enricher applies on every refresh (BRO-10430). */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { wrongPulitzerCredits, settlePulitzerCredits } = require('../../scripts/lib/pulitzer-credits.js');
const table = [
  { year: 1987, winner: 'Fences', finalists: ['Broadway Bound', 'A Walk in the Woods'] },
  { year: 1990, winner: 'The Piano Lesson', finalists: ['And What of the Night?', 'Love Letters'] },
  { year: 1993, winner: 'Angels in America: Millennium Approaches', finalists: ['The Destiny of Me', 'Fires in the Mirror'] },
  { year: 1996, winner: 'Rent', finalists: ['A Fair Country', 'Old Wicked Songs'] },
  { year: 1997, winner: null, finalists: ['Collected Stories', 'The Last Night of Ballyhoo', "Pride's Crossing"] },
  { year: 2005, winner: 'Doubt: A Parable', finalists: ['The Clean House', 'Thom Pain (based on nothing)'] },
  { year: 2017, winner: 'Sweat', finalists: ['A 24-Decade History of Popular Music', 'The Wolves'] },
  { year: 2026, winner: 'Liberation', finalists: ['Bowl EP', 'Meet the Cartozians'] },
];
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
