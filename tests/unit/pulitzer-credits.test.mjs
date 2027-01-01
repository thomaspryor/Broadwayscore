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

test('the credits we place by hand are all on the real list', () => {
  const shows = {};
  for (const e of read('pulitzer-historic.json')) {
    if (e.winnerId) shows[e.winnerId] = win(e.year);
    for (const id of e.finalistIds || []) shows[id] = finalist(e.year);
  }
  assert.ok(Object.keys(shows).length > 40);
  assert.deepEqual(wrongPulitzerCredits(shows, table), []);
});
