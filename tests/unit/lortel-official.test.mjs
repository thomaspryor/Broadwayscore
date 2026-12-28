import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseYearPage, parseWinnersPage, toYearEntry, resolveYear } = require('../../scripts/lib/lortel-official.js');
const { classifyCategory } = require('../../scripts/lib/classify-category.js');
const { isPlausibleTransfer, winnerIsAlwaysShow } = require('../../scripts/lib/precursor-attribution.js');
const { WINNERS_PAGES } = require('../../scripts/scrape-lortel.js');

const gold = (s) => `<span style="color: #f8dc71;"><strong>${s}</strong></span>`;
const section = (h, body) => `<h2 class="x">${h}</h2><div>${body}</div>`;

test('director rows: every separator the site has used, winner in gold', () => {
  for (const sep of [', <em>S</em>', '; <em>S</em>', ' (<em>S</em>)', ' – <em>S</em>', ' –<em> S</em>', ' <em>– S</em>', ' – S']) {
    const rows = parseYearPage(section('Outstanding Director', `<p>${gold(`Thomas Kail${sep}`)}<br />\nMichael Greif, <em>Our Lady of Kibeho</em></p>`))['Outstanding Director'];
    assert.deepEqual(rows[0], { person: 'Thomas Kail', show: 'S', won: true }, sep);
    assert.equal(rows[1].won, false);
  }
});

test('production and ensemble blocks give titles only, not credits', () => {
  const page = parseYearPage(
    section('Outstanding Musical (*TIE*)', `<p>${gold('<em>In the Heights</em>')}<br />${gold('Based on <em>something</em>')}</p><p><em>Loser &amp; Co</em><br />Produced by X</p>`)
    + section('Outstanding Ensemble', '<p><em>soft</em><br />A Person, B Person<br /><span style="color: #f8dc71;"><strong><em>Wolf Play</em></strong><br /><strong>C Person, D Person</strong></span></p>'));
  assert.deepEqual(page['Outstanding Musical'], [{ show: 'In the Heights', won: true }, { show: 'Loser & Co', won: false }]);
  assert.deepEqual(page['Outstanding Ensemble'], [{ show: 'soft', won: false }, { show: 'Wolf Play', won: true }]);
});

test('winners list reads each year, person optional', () => {
  const html = '<div><p>1989*</p>\n<p><strong>John Tillinger</strong>, <i>Love Letters</i></p></div><div><p>2016</p>\n<p><i>Angel Reapers</i></p></div>';
  assert.deepEqual(parseWinnersPage(html), [{ year: 1989, person: 'John Tillinger', show: 'Love Letters' }, { year: 2016, show: 'Angel Reapers' }]);
});

const row = (person, show, won = false) => ({ person, show, won });

test('the two records disagreeing: the winners list decides a new row, a stored row stays', () => {
  const rows = [row('Doug Hughes', 'Doubt'), row('Daniel Sullivan', 'Intimate Apparel', true)];
  const listed = [{ year: 2005, person: 'Doug Hughes', show: 'Doubt' }];
  const base = { year: 2005, category: 'Outstanding Director', rows, listed };
  assert.deepEqual(resolveYear(base), { year: 2005, winner: 'Doug Hughes', nominees: ['Doug Hughes', 'Doubt', 'Intimate Apparel'] });
  assert.equal(resolveYear({ ...base, stored: { year: 2005, winner: 'Daniel Sullivan', nominees: ['Daniel Sullivan', 'Intimate Apparel', 'Doubt'] } }), null);
});

test('both records against a stored winner replace it; a missed tie is added', () => {
  const rows = [{ show: 'Proof', won: true }, { show: 'Jitney', won: false }];
  const stored = { year: 2001, winner: 'Jitney', nominees: ['Jitney', 'Proof'] };
  assert.equal(resolveYear({ year: 2001, category: 'Outstanding Play', rows, listed: [{ year: 2001, show: 'Proof' }], stored }).winner, 'Proof');
  const tie = [row('Christian Borle', 'Little Shop', true), row('John-Andrew Morrison', 'A Strange Loop', true)];
  const e = resolveYear({ year: 2020, category: 'Outstanding Featured Actor in a Musical', rows: tie, listed: [], stored: { year: 2020, winner: 'Christian Borle', nominees: ['Christian Borle', 'Little Shop', 'A Strange Loop'] } });
  assert.deepEqual(e.winnerEntries.map((w) => w.show), ['Little Shop', 'A Strange Loop']);
});

test('a year with no known winner stores nothing', () => {
  assert.equal(toYearEntry(2002, [{ show: 'Cymbeline', won: false }]), null);
});

test('every collected Lortel category scores, and Ensemble names a show', () => {
  for (const c of Object.keys(WINNERS_PAGES)) assert.ok(classifyCategory(c), c);
  assert.ok(winnerIsAlwaysShow('lortel', 'Outstanding Ensemble'));
});

test("an earlier unrelated staging's awards stay off the Broadway show", () => {
  assert.equal(isPlausibleTransfer(2010, '2013-14', 'the-glass-menagerie-2013'), false);
  assert.equal(isPlausibleTransfer(2023, '2023-24', 'merrily-we-roll-along-2023'), true);
  assert.equal(isPlausibleTransfer(2017, '2018-19', 'hadestown-2019'), true);
});
