/**
 * BRO-10106: Olivier honors go to the production that earned them. The old matcher
 * took any title containing the name within six years, so Hairspray's honors sat on
 * Hair and most London pages had none.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseOlivierPage, parseCeremonyPage, preferCeremonyPage, applyOliviers, attributeOliviers, sameTitle } = require('../../scripts/lib/olivier-attribution.js');
const { classifyCategory } = require('../../scripts/lib/classify-category.js');
const { PAGES } = require('../../scripts/enrich-olivier-awards.js');

const honor = (year, show, people, won = true, category = 'Best Director') => ({ [category]: [{ year, entries: [{ show, people, won }] }] });
const london = (over) => ({ id: 'l', title: 'Hairspray', category: 'west-end', openingDate: '2007-10-30', ...over });
const ny = (over) => ({ id: 'n', title: 'Hairspray', category: 'broadway', openingDate: '2005-08-15', isRevival: false, ...over });
const ids = (source, shows) => [...attributeOliviers(source, shows).keys()].sort();

describe('which production an honor belongs to', () => {
  it('a longer title that merely contains the name is not a match', () => {
    assert.deepEqual(ids(honor(2008, 'Hairspray', 'Jack O\'Brien'), [london(), ny({ id: 'hair-2011', title: 'Hair', openingDate: '2011-07-13' })]), ['l']);
    assert.equal(sameTitle('a dolls house', 'a dolls house part 2'), false);
    assert.equal(sameTitle('peter pan', 'peter pan goes wrong'), false);
    assert.equal(sameTitle('tina', 'tina the tina turner musical'), true);
  });

  it('a London page must have opened inside the ceremony\'s year', () => {
    assert.deepEqual(ids(honor(2008, 'Hairspray'), [london(), london({ id: 'later', openingDate: '2021-06-21' }), london({ id: 'undated', openingDate: null })]), ['l']);
    assert.deepEqual(ids(honor(2022, 'Leopoldstadt'), [london({ title: 'Leopoldstadt', openingDate: '2020-02-12' })]), ['l'], 'no 2021 ceremony');
    assert.deepEqual(ids(honor(1986, 'The Phantom of the Opera'), [london({ title: 'The Phantom of the Opera', openingDate: '1986-10-09' })]), ['l'], 'held in December then');
  });

  it('a New York revival needs someone from the honored production, or a link', () => {
    const source = honor(2010, 'A Streetcar Named Desire', 'Rachel Weisz');
    const revival = ny({ title: 'A Streetcar Named Desire', isRevival: true, openingDate: '2012-04-22' });
    assert.deepEqual(ids(source, [revival]), []);
    assert.deepEqual(ids(source, [{ ...revival, cast: [{ name: 'Rachel Weisz' }] }]), ['n']);
    const origin = london({ title: 'A Streetcar Named Desire', openingDate: '2009-07-28' });
    assert.deepEqual(ids(source, [origin, { ...revival, transferOf: 'l' }]), ['l', 'n']);
    assert.deepEqual(ids(source, [origin, { ...revival, cast: [{ name: 'Rachel Weisz' }], distinctFrom: ['l'] }]), ['l']);
  });

  it('a first New York production counts, unless it was a separate staging', () => {
    assert.deepEqual(ids(honor(2008, 'Hairspray'), [ny()]), ['n']);
    assert.deepEqual(ids(honor(1995, 'Hairspray'), [ny()]), [], 'too far apart');
    assert.deepEqual(ids(honor(2003, 'Proof', 'Gwyneth Paltrow'), [ny({ id: 'proof-2000', title: 'Proof', openingDate: '2000-10-24' })]), []);
  });

  it('two stagings in one year: the one whose company was named', () => {
    const a = london({ id: 'a', title: 'Macbeth', openingDate: '2023-12-16', cast: [{ name: 'David Tennant' }] });
    const b = london({ id: 'b', title: 'Macbeth', openingDate: '2024-02-15' });
    assert.deepEqual(ids(honor(2024, 'Macbeth', 'David Tennant'), [a, b]), ['a']);
    const firstRun = { ...b, id: 'first' };
    assert.deepEqual(ids(honor(2024, 'Macbeth', 'David Tennant'), [{ ...a, priorRuns: [{ id: 'first' }] }, firstRun, b]), ['a', 'first'], 'a page linked to it keeps the honor');
    const transfer = ny({ title: 'Macbeth', isRevival: true, openingDate: '2024-09-01', transferOf: 'b' });
    assert.deepEqual(ids(honor(2024, 'Macbeth', 'David Tennant'), [a, b, transfer]), ['a'], 'nor does the other staging pass it on');
  });

  it('a new play keeps its honors when it moves after the ceremony; a classic does not', () => {
    const moved = (title, openingDate) => [london({ id: 'moved', title, openingDate })];
    assert.deepEqual(ids(honor(2025, 'Giant', null, true, 'Best New Play'), moved('Giant', '2025-04-30')), ['moved']);
    assert.deepEqual(ids(honor(1985, 'Les Misérables', null, false, 'Best New Musical'), moved('Les Misérables', '1985-12-04')), ['moved']);
    assert.deepEqual(ids(honor(2024, 'Macbeth', 'David Tennant'), moved('Macbeth', '2025-03-04')), []);
    assert.deepEqual(ids(honor(2017, 'King Lear', 'Glenda Jackson'), [ny({ id: 'king-lear-2019', title: 'King Lear', openingDate: '2019-04-04', cast: [{ name: 'Glenda Jackson' }] })]), [], 'one returning star is not the same staging');
  });
});

describe('reading the source', () => {
  it('reads winners, losers and their people from a category page', () => {
    const html = `<table class="wikitable"><tr><th>Year</th><th>Director</th><th>Production</th></tr>
      <tr><td rowspan="3">2008<sup>[1]</sup></td></tr>
      <tr style="background:#B0C4DE"><td><b>Rupert Goold</b></td><td><i><b>Macbeth</b></i></td></tr>
      <tr><td>Jack O'Brien</td><td><i>Hairspray</i></td></tr></table>`;
    assert.deepEqual(parseOlivierPage(html), [{ year: 2008, entries: [
      { show: 'Macbeth', people: 'Rupert Goold', won: true }, { show: 'Hairspray', people: 'Jack O\'Brien', won: false }] }]);
  });

  it('fills a category from the ceremony page before its own page has the year', () => {
    const th = (c) => `<th><a href="/wiki/Laurence_Olivier_Award_for_${c}">x</a></th>`;
    const html = `<table><tr>${th('Best_Set_Design')}${th('Best_New_Dance_Production')}</tr>
      <tr><td><ul><li><b>Tom Pye for <i>Paddington</i> – Savoy</b><ul><li>Tom Scutt for <i>Into the Woods</i> – Bridge</li><li>David Zinn for <i>Stereophonic</i> – Duke of York's</li></ul></li></ul></td><td></td></tr></table>`;
    const source = { 'Best Set Design': [] };
    assert.deepEqual(preferCeremonyPage(source, 2026, parseCeremonyPage(html)), { read: 1, added: ['Best Set Design'] });
    const nominees = parseCeremonyPage(html.replace('<ul><li>Tom Scutt', '</li><li>Tom Scutt').replace('</li></ul></li></ul>', '</li></ul>'));
    assert.deepEqual(nominees['Best Set Design'].map((e) => e.won), [false, false, false], 'nominees are announced in February, winners in April');
    preferCeremonyPage(source, 2026, nominees);
    assert.deepEqual(source['Best Set Design'][0].entries.map((e) => [e.show, e.people, e.won]),
      [['Paddington', 'Tom Pye', true], ['Into the Woods', 'Tom Scutt', false], ['Stereophonic', 'David Zinn', false]]);
  });
});

it('takes back an honor the source gives to another production, and nothing else', () => {
  const stored = { 'hair-2011': { olivier: { nominatedFor: ['Best Director'], wins: [] }, tony: { wins: 1 } }, gone: { olivier: { nominatedFor: ['Best Actor'], wins: [] } } };
  const r = applyOliviers(stored, new Map([['l', { year: 2008, nominatedFor: ['Best Director'], wins: [] }]]));
  assert.deepEqual(stored, { 'hair-2011': { tony: { wins: 1 } }, l: { olivier: { season: '2007-08', nominations: 1, nominatedFor: ['Best Director'], wins: [] } } });
  assert.deepEqual([r.before, r.after, r.removed], [2, 1, ['hair-2011', 'gone']]);
});

it('every collected Olivier category scores', () => {
  const names = PAGES.map((p) => p.replace('Laurence_Olivier_Award_for_', '').replace(/_/g, ' '));
  assert.deepEqual(names.filter((c) => !classifyCategory(c)), []);
});
