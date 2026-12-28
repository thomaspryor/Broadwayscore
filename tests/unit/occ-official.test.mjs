import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseOccList, markWinners, toOccEntry } = require('../../scripts/lib/occ-official.js');

const page = (body) => `<html><body>${body}</body></html>`;

test('reads each award, its winner and the show in italics', () => {
  const lists = parseOccList(page(`
    <p><strong>OUTSTANDING SET DESIGN (Play or Musical)</strong></p>
    <p><strong>David Korins, <em>Beetlejuice</em></strong><br>Peter England, <em>King Kong</em></p>
    <p>OUTSTANDING NEW BROADWAY MUSICAL</p>
    <p><em>*Hadestown</em></p><p><em>Be More Chill</em></p>`));
  assert.deepEqual(lists['Outstanding Scenic Design'], [
    { show: 'Beetlejuice', person: 'David Korins', won: true },
    { show: 'King Kong', person: 'Peter England', won: false },
  ]);
  assert.deepEqual(toOccEntry(2019, lists['Outstanding New Broadway Musical']), { year: 2019, winner: 'Hadestown', nominees: ['Hadestown', 'Be More Chill'] });
});

test('keeps both winners of a tie', () => {
  const lists = parseOccList(page(`<p>OUTSTANDING ACTRESS IN A PLAY</p>
    <p>Ann One, <em>First Show</em> (tie)</p><p>Bea Two, <em>Second Show</em> (tie)</p><p>Cat Three, <em>Third Show</em></p>`));
  const entry = toOccEntry(2014, lists['Outstanding Actress in a Play']);
  assert.deepEqual(entry.winnerEntries, [{ person: 'Ann One', show: 'First Show' }, { person: 'Bea Two', show: 'Second Show' }]);
  assert.equal(entry.nominees.length, 3);
});

test('a star inside a title is a censored letter, not a win', () => {
  const lists = parseOccList(page(`<p>OUTSTANDING NEW BROADWAY PLAY</p>
    <p><em>The Motherf**ker with the Hat</em></p><p><em>Good People</em>*</p>`));
  assert.deepEqual(lists['Outstanding New Broadway Play'].map((r) => r.won), [false, true]);
});

test('joins a year whose winners were announced apart from its nominees', () => {
  const merged = markWinners(
    { 'Outstanding Solo Performance': [{ show: 'A', person: 'Jo Poe', won: false }, { show: 'B', person: 'Al Roe', won: false }] },
    { 'Outstanding Solo Performance': [{ show: 'B', person: 'Al Roe', won: true }] },
  );
  assert.deepEqual(merged['Outstanding Solo Performance'].map((r) => [r.show, r.won]), [['B', true], ['A', false]]);
});

test('an award with no winner gives no entry', () => {
  assert.equal(toOccEntry(2026, [{ show: 'A', won: false }]), null);
});

test('italics broken into pieces do not leave the title in the name', () => {
  const lists = parseOccList(page(`<p>OUTSTANDING ACTOR IN A MUSICAL</p><p><b>Jefferson Mays, <i>A Gentleman’s Guide to</i> <i>Love</i> and <i>Murder</i></b></p><p>Neil Harris, <i>Hedwig</i></p>`));
  assert.equal(lists['Outstanding Actor in a Musical'][0].person, 'Jefferson Mays');
});

test('a performer whose name opens the title keeps their name', () => {
  const lists = parseOccList(page('<p>OUTSTANDING SOLO PERFORMANCE</p><p><b>Kristina Wong, <i>Kristina Wong, Sweatshop Overlord</i></b></p>'));
  assert.equal(lists['Outstanding Solo Performance'][0].person, 'Kristina Wong');
});
