import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const a = require('../../scripts/lib/precursor-attribution.js');

test('a person\'s win goes to the show listed right after them, never a later nominee', () => {
  // Drama Desk 1992: Marvin's Room had no page, so Death and the Maiden got the win.
  const row = ['Laura Esterman', "Marvin's Room", 'The Visit', 'Death and the Maiden'];
  assert.equal(row[a.pairedShowIndex(row, 0, ['Laura Esterman'])], "Marvin's Room");
});

test('shared winners are stepped over, and a winner with no show pairs with nothing', () => {
  const row = ['Ann One', 'Bob Two', 'The Show', 'Other'];
  assert.equal(row[a.pairedShowIndex(row, 0, ['Ann One', 'Bob Two'])], 'The Show');
  assert.equal(a.pairedShowIndex(['Ann One'], 0, ['Ann One']), -1);
});

test('production awards always name a show; acting and design awards do not', () => {
  for (const c of ['Outstanding Play', 'Outstanding Revival of a Musical', 'Outstanding New Broadway Musical', 'Unique Theatrical Experience', 'Outstanding Revue', 'Outstanding New Score']) {
    assert.equal(a.winnerIsAlwaysShow('dramadesk', c), true, c);
  }
  for (const c of ['Outstanding Actor in a Play', 'Outstanding Director of a Musical', 'Outstanding Book of a Musical', 'Outstanding Music in a Play']) {
    assert.equal(a.winnerIsAlwaysShow('dramadesk', c), false, c);
  }
  assert.equal(a.winnerIsAlwaysShow('eveningStandard', 'Best Actor'), true);
});

test('an award belongs to a Broadway run only when the gap looks like a transfer', () => {
  assert.equal(a.isPlausibleTransfer(2015, '2015-16'), true); // Hamilton
  assert.equal(a.isPlausibleTransfer(2009, '2025-26'), false); // Becky Shaw
  assert.equal(a.isPlausibleTransfer(2023, '2013-14'), false); // after the run
  assert.equal(a.isPlausibleTransfer(2015, '2022-23', 'between-riverside-and-crazy-2022'), true);
});

test('awards stay in their own city', () => {
  assert.equal(a.marketFits('dramadesk', 'west-end'), false);
  assert.equal(a.marketFits('dramadesk', 'off-broadway'), true);
  assert.equal(a.marketFits('whatsOnStage', 'off-west-end'), true);
  assert.equal(a.marketFits('whatsOnStage', 'off-broadway'), false);
});

test('reconcile takes back a win stored under a name the source pairs with another show', () => {
  const shows = {
    loser: { dramadesk: { wins: ['Outstanding Actress in a Play'], winnerNames: { 'Outstanding Actress in a Play': ['Laura Esterman'] } } },
    winner: { dramadesk: { wins: ['Outstanding Actress in a Play'], winnerNames: { 'Outstanding Actress in a Play': ['Viola Davis'] } } },
    curated: { dramadesk: { wins: ['Outstanding Actress in a Play'], winnerNames: { 'Outstanding Actress in a Play': ['Someone Unlisted'] } } },
  };
  const category = 'Outstanding Actress in a Play';
  const removed = a.reconcileWinnerNames(shows, 'dramadesk',
    new Map([[category, new Set(['laura esterman', 'viola davis'])]]),
    new Set([`winner|${category}|viola davis`]), new Set());
  assert.deepEqual(removed, [`loser|${category}`]);
  assert.deepEqual(shows.loser.dramadesk, { wins: [] });
  assert.deepEqual(shows.winner.dramadesk.wins, [category]);
  assert.deepEqual(shows.curated.dramadesk.wins, [category]);
});
