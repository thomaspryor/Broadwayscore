// Unit tests for scripts/lib/parse-playbill-grosses.js (BRO-4623).
//
// Fixture: tests/fixtures/playbill-grosses/week-2026-09-13.html, a trimmed
// capture of https://playbill.com/grosses?week=2026-09-13 (fetched 2026-10-04).
// Expected values below are the BroadwayWorld-sourced figures already stored
// in grosses.json / grosses-history.json for the same week, so these tests pin
// field-for-field parity with the old source, not just "it parses".

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  parsePlaybillGrossesHtml,
  validatePlaybillGrosses,
  isPlausibleRow,
  weekTotalMismatch,
  toHistoryEntry,
  findMissingHistoryWeeks,
  findHistoryKey,
  historyHasWeek,
  latestPublishableWeek,
  isoWeekToMDY,
  playbillGrossesUrl,
  findShortHistoryWeeks,
  addMissingRows,
  findUnstoredRunWeeks,
} = require('../../scripts/lib/parse-playbill-grosses.js');
const { isSaneGrossesRow } = require('../../scripts/lib/parse-bww-grosses-row.js');

// A one-table page in Playbill's markup: the 8 header labels and one <tr> per
// entry of `rows` (each an object of cell HTML keyed by header label).
const HEADERS = ['Show', 'This Week Gross', 'Diff $', 'Avg Ticket', 'Seats Sold', 'Perfs', '% Cap', 'Diff % cap'];
const HAMILTON_CELLS = {
  'Show': '<a><span class="data-value">Hamilton</span></a><span class="subtext">Richard Rodgers Theatre</span>',
  'This Week Gross': '<span class="data-value">$2,541,403.00</span><span class="subtext"></span>',
  'Diff $': '<span class="data-value">$354,375.00</span>',
  'Avg Ticket': '<span class="data-value">$245.93</span><span class="subtext">$599.00</span>',
  'Seats Sold': '<span class="data-value">10,334</span><span class="subtext">1,324</span>',
  'Perfs': '<span class="data-value">8</span><span class="subtext">0</span>',
  '% Cap': '<span class="data-value">97.56%</span>',
  'Diff % cap': '<span class="data-value">-3.33%</span>',
};
function miniPage(rows, { options = '', total = '' } = {}) {
  const head = HEADERS.map(h => `<th>${h}</th>`).join('');
  const body = rows.map(cells => `<tr>${HEADERS.map(h => `<td data-label="${h}">${cells[h] ?? ''}</td>`).join('')}</tr>`).join('');
  return `<select>${options}</select>${total}<table><thead>${head}</thead><tbody>${body}</tbody></table>`;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(
  path.join(__dirname, '..', 'fixtures', 'playbill-grosses', 'week-2026-09-13.html'),
  'utf8',
);

const parsed = parsePlaybillGrossesHtml(FIXTURE);
const byShow = (prefix) => parsed.rows.find(r => r.show.startsWith(prefix));

test('reads the selected week, the week list, and every row', () => {
  assert.equal(parsed.schemaError, null);
  assert.equal(parsed.weekEnding, '2026-09-13');
  assert.deepEqual(parsed.availableWeeks.slice(0, 4), ['2026-09-27', '2026-09-20', '2026-09-13', '2026-09-06']);
  assert.equal(parsed.rows.length, 26);
  assert.deepEqual(validatePlaybillGrosses(parsed, { expectedWeek: '2026-09-13' }), []);
});

test('Hamilton matches the BWW-sourced grosses.json row for 9/13/2026 field for field', () => {
  const h = byShow('Hamilton');
  assert.equal(h.theater, 'Richard Rodgers Theatre');
  assert.equal(h.gross, 2541403);
  assert.equal(h.grossPrevWeek, 2187028);
  assert.equal(h.capacityPct, 97.56);
  assert.equal(h.capacityPctPrevWeek, 100.89);
  assert.equal(h.atp, 245.93);
  assert.equal(h.attendance, 10334);
  assert.equal(h.performances, 8);
  // Seats in Theatre (1,324) × 8 perfs: the same 10,592 BWW published for
  // Hamilton as its weekly seats offered (BWW 07/06/2026 capture).
  assert.equal(h.seatsOffered, 10592);
});

test('gross is rounded to whole dollars (BWW stored integers) and decodes entities', () => {
  const j = byShow('& Juliet');
  assert.ok(j, '"&amp; Juliet" decodes to "& Juliet"');
  assert.equal(j.gross, 601908); // $601,907.85
  assert.equal(j.grossPrevWeek, 779070); // 601,907.85 + 177,162.10
  assert.equal(j.capacityPctPrevWeek, 90.44); // 83.42 - (-7.02)
});

test('performances = Perfs + Previews (BWW counted preview performances too)', () => {
  const sg = byShow('School Girls');
  assert.equal(sg.perfs, 0);
  assert.equal(sg.previews, 7);
  assert.equal(sg.performances, 7);
});

test('a first reported week ($0.00 diff) has no prev-week figures, not "same as this week"', () => {
  const sg = byShow('School Girls');
  assert.equal(sg.grossDiff, 0);
  assert.equal(sg.grossPrevWeek, null);
  assert.equal(sg.capacityPctPrevWeek, null);
});

test('row grosses add up to the page\'s Week\'s Total', () => {
  assert.equal(parsed.weekTotalGross, 25019859.44);
  const sum = parsed.rows.reduce((acc, r) => acc + r.gross, 0);
  assert.ok(Math.abs(sum - parsed.weekTotalGross) <= parsed.rows.length);
});

test('seatsOffered always reproduces the published % Cap (Seats in Theatre, else derived)', () => {
  for (const r of parsed.rows) {
    if (r.seatsOffered == null) continue;
    const cap = (r.attendance / r.seatsOffered) * 100;
    assert.ok(Math.abs(cap - r.capacityPct) < 0.05, `${r.show}: ${cap} vs ${r.capacityPct}`);
  }
  // Break the arithmetic for one row: seats in theatre no longer explains % Cap.
  const tampered = FIXTURE.replace(
    '<span class="data-value">10,334</span>\n        <span class="subtext">1,324</span>',
    '<span class="data-value">10,334</span>\n        <span class="subtext">1,500</span>',
  );
  assert.notEqual(tampered, FIXTURE, 'fixture snippet for Hamilton seats not found');
  const h = parsePlaybillGrossesHtml(tampered).rows.find(r => r.show === 'Hamilton');
  assert.equal(h.seatsInTheatre, 1500);
  // The wrong Seats in Theatre stays out; the seats offered the published
  // attendance and % Cap imply take its place (BRO-4985).
  assert.notEqual(h.seatsOffered, 1500 * h.performances);
  assert.equal(h.seatsOffered, 1324 * h.performances);
  assert.ok(Math.abs((h.attendance / h.seatsOffered) * 100 - h.capacityPct) < 0.05);
});

test('flags a page that shows a different week than requested (Playbill falls back to latest)', () => {
  const problems = validatePlaybillGrosses(parsed, { expectedWeek: '2026-09-20' });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /requested week 2026-09-20 but page shows 2026-09-13/);
});

test('a missing header label fails loud with no rows', () => {
  const drifted = FIXTURE.replace('data-cms-ai="0">Avg Ticket', 'data-cms-ai="0">Average Price');
  assert.notEqual(drifted, FIXTURE);
  const p = parsePlaybillGrossesHtml(drifted);
  assert.match(p.schemaError, /Avg Ticket/);
  assert.equal(p.rows.length, 0);
  assert.ok(validatePlaybillGrosses(p).some(x => /table schema/.test(x)));
});

test('a renamed "% Cap" column is a schema error, never read from "Diff % cap"', () => {
  // "% cap" is a substring of "Diff % cap": a substring match would store the
  // week-over-week diff (-3.33) as Hamilton's capacity.
  const renamed = FIXTURE.replace(/data-cms-ai="0">% Cap\s*<\/a>/, 'data-cms-ai="0">Capacity</a>');
  assert.notEqual(renamed, FIXTURE, 'fixture "% Cap" header not found');
  const p = parsePlaybillGrossesHtml(renamed);
  assert.match(p.schemaError, /% Cap/);
  assert.equal(p.rows.length, 0);
});

test('columns are resolved by header label, so a reorder does not misassign values', () => {
  const html = `<table><thead>
    <th>% Cap</th><th>Show</th><th>Diff % cap</th><th>Perfs <span class="subtext">Previews</span></th>
    <th>This Week Gross <span class="subtext">Potential Gross</span></th><th>Diff $</th>
    <th>Seats Sold <span class="subtext">Seats in Theatre</span></th><th>Avg Ticket <span class="subtext">Top Ticket</span></th>
  </thead><tbody><tr>
    <td data-label="% Cap"><span class="data-value">97.56%</span></td>
    <td data-label="Show"><a><span class="data-value">Hamilton</span></a><span class="subtext">Richard Rodgers Theatre</span></td>
    <td data-label="Diff % cap"><span class="data-value">-3.33%</span></td>
    <td data-label="Perfs"><span class="data-value">8</span><span class="subtext">0</span></td>
    <td data-label="This Week Gross"><span class="data-value">$2,541,403.00</span><span class="subtext"></span></td>
    <td data-label="Diff $"><span class="data-value">$354,375.00</span></td>
    <td data-label="Seats Sold"><span class="data-value">10,334</span><span class="subtext">1,324</span></td>
    <td data-label="Avg Ticket"><span class="data-value">$245.93</span><span class="subtext">$599.00</span></td>
  </tr></tbody></table>`;
  const [h] = parsePlaybillGrossesHtml(html).rows;
  assert.equal(h.gross, 2541403);
  assert.equal(h.grossPrevWeek, 2187028);
  assert.equal(h.atp, 245.93);
  assert.equal(h.attendance, 10334);
  assert.equal(h.performances, 8);
  assert.equal(h.capacityPct, 97.56);
  assert.equal(h.capacityPctPrevWeek, 100.89);
});

test('a Cloudflare challenge page is rejected, not parsed as zero shows', () => {
  const challenge = '<html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>';
  const problems = validatePlaybillGrosses(parsePlaybillGrossesHtml(challenge));
  assert.ok(problems.length >= 2, JSON.stringify(problems));
});

test('isPlausibleRow uses the BWW sanity ranges', () => {
  for (const r of parsed.rows) assert.equal(isPlausibleRow(r), true, r.show);
  assert.equal(isPlausibleRow({ gross: 1, atp: 8, performances: 8, capacityPct: 90 }), false);
  assert.equal(isPlausibleRow({ gross: 1, atp: 100, performances: 100, capacityPct: 90 }), false);
  assert.equal(isPlausibleRow({ gross: 1, atp: 100, performances: 8, capacityPct: 0.25 }), false);
  assert.equal(isPlausibleRow({ gross: null, atp: 8 }), true);
});

test('findMissingHistoryWeeks finds the BRO-4623 gap and nothing else', () => {
  const historyKeys = ['2026-08-02', '2026-08-09', '2026-08-16', '2026-08-23', '2026-08-30', '2026-09-06', '2026-09-13'];
  const available = ['2026-09-27', '2026-09-20', '2026-09-13', '2026-09-06', '2026-08-30', '2026-08-23', '2026-08-16', '2026-08-09', '2026-08-02'];
  assert.deepEqual(findMissingHistoryWeeks(historyKeys, available, '2026-09-27', 8), ['2026-09-20']);
  // Run the next week after 9/20 and 9/27 also failed: both gaps, oldest first.
  assert.deepEqual(findMissingHistoryWeeks(historyKeys, ['2026-10-04', ...available], '2026-10-04', 8), ['2026-09-20', '2026-09-27']);
  assert.deepEqual(findMissingHistoryWeeks(historyKeys, available, '2026-09-27', 0), []);
});

test('findMissingHistoryWeeks treats a Monday-keyed BWW week as present', () => {
  // grosses-history.json holds 2026-07-06 (a Monday) for Playbill's 2026-07-05.
  assert.deepEqual(findMissingHistoryWeeks(['2026-07-06'], ['2026-07-12', '2026-07-05'], '2026-07-12', 8), []);
});

test('findMissingHistoryWeeks only looks maxWeeks back', () => {
  const available = ['2026-09-27', '2026-09-20', '2026-09-13', '2026-09-06'];
  assert.deepEqual(findMissingHistoryWeeks([], available, '2026-09-27', 2), ['2026-09-13', '2026-09-20']);
});

test('historyHasWeek matches the exact key or a nearby Monday key, nothing further', () => {
  const keys = ['2026-06-22', '2026-07-06', '2026-07-12'];
  assert.equal(historyHasWeek(keys, '2026-07-12'), true);
  assert.equal(historyHasWeek(keys, '2026-07-05'), true); // Monday key 07-06
  assert.equal(historyHasWeek(keys, '2026-06-21'), true); // Monday key 06-22
  assert.equal(historyHasWeek(keys, '2026-06-28'), false); // 6 days from 06-22
  assert.equal(historyHasWeek([], '2026-07-12'), false);
});

test('findHistoryKey returns the key that already holds the week, preferring the exact one', () => {
  const keys = ['2026-06-22', '2026-07-06', '2026-07-12'];
  assert.equal(findHistoryKey(keys, '2026-07-12'), '2026-07-12');
  assert.equal(findHistoryKey(keys, '2026-07-05'), '2026-07-06'); // write here, not a new 07-05 key
  assert.equal(findHistoryKey(keys, '2026-06-28'), null);
  assert.equal(findHistoryKey(['2026-07-06', '2026-07-05'], '2026-07-05'), '2026-07-05');
  assert.equal(findHistoryKey(keys, 'nope'), null);
});

test('toHistoryEntry is the one history shape for Playbill and BWW rows', () => {
  assert.deepEqual(toHistoryEntry(byShow('Hamilton')), {
    gross: 2541403, capacity: 97.56, atp: 245.93, attendance: 10334, seatsOffered: 10592, performances: 8,
  });
  const bwwRow = { gross: 1, capacityPct: 90, atp: 100, attendance: 900, performances: 8 };
  assert.equal(toHistoryEntry(bwwRow).seatsOffered, null);
});

test('latestPublishableWeek is the newest Sunday whose figures are out (Monday 18:00 UTC)', () => {
  assert.equal(latestPublishableWeek(new Date('2026-10-04T22:00:00Z')), '2026-09-27'); // Sunday
  assert.equal(latestPublishableWeek(new Date('2026-10-05T01:00:00Z')), '2026-09-27'); // Monday, not out yet
  assert.equal(latestPublishableWeek(new Date('2026-10-05T17:59:00Z')), '2026-09-27');
  assert.equal(latestPublishableWeek(new Date('2026-10-05T18:00:00Z')), '2026-10-04'); // Monday afternoon ET
  assert.equal(latestPublishableWeek(new Date('2026-10-06T15:00:00Z')), '2026-10-04'); // Tuesday cron
  assert.equal(latestPublishableWeek(new Date('2026-10-10T23:59:00Z')), '2026-10-04'); // Saturday
});

test('with no readable Diff $, neither prev-week figure is derived (even from a 0.00% cap diff)', () => {
  const [h] = parsePlaybillGrossesHtml(miniPage([{
    ...HAMILTON_CELLS,
    'Diff $': '<span class="data-value">-</span>',
    'Diff % cap': '<span class="data-value">0.00%</span>',
  }])).rows;
  assert.equal(h.grossDiff, null);
  assert.equal(h.grossPrevWeek, null);
  assert.equal(h.capacityPctPrevWeek, null);
});

test('a cell without a .data-value span reads its main figure without the subtext', () => {
  const [h] = parsePlaybillGrossesHtml(miniPage([{
    ...HAMILTON_CELLS,
    'Seats Sold': '10,334 <span class="subtext">1,324</span>',
  }])).rows;
  assert.equal(h.attendance, 10334);
  assert.equal(h.seatsInTheatre, 1324);
});

test('only an exact "Total" row is skipped, never a show whose title starts with Total', () => {
  const title = (t) => ({ ...HAMILTON_CELLS, Show: `<a><span class="data-value">${t}</span></a>` });
  const rows = parsePlaybillGrossesHtml(miniPage([title('Total Abandon'), title('Total'), title("Week's Total")])).rows;
  assert.deepEqual(rows.map(r => r.show), ['Total Abandon']);
});

test('the week comes from the option text, with the ?week= value as a fallback', () => {
  const p = parsePlaybillGrossesHtml(miniPage([HAMILTON_CELLS], {
    options: '<option value="/somewhere-else" selected>2026-09-13</option><option value="https://playbill.com/grosses?week=2026-09-06">Sep 6</option>',
  }));
  assert.equal(p.weekEnding, '2026-09-13');
  assert.deepEqual(p.availableWeeks, ['2026-09-13', '2026-09-06']);
});

test('a Week\'s Total the rows do not add up to fails validation unless the caller allows it', () => {
  const page = miniPage([HAMILTON_CELLS], {
    options: '<option selected>2026-09-13</option>',
    total: '<div class="week-total"><span class="accent">$3,000,000.00</span></div>',
  });
  const p = parsePlaybillGrossesHtml(page);
  assert.match(weekTotalMismatch(p), /sum to \$2541403 but Week's Total is \$3000000/);
  assert.ok(validatePlaybillGrosses(p).some(x => /Week's Total/.test(x)));
  assert.deepEqual(validatePlaybillGrosses(p, { allowTotalMismatch: true }), []);
  assert.equal(weekTotalMismatch(parsed), null); // the real 9/13 page adds up
});

test('isPlausibleRow is the BWW parser\'s guard, not a copy of it', () => {
  assert.equal(isPlausibleRow, isSaneGrossesRow);
});

test('week helpers', () => {
  assert.equal(isoWeekToMDY('2026-09-27'), '9/27/2026');
  assert.equal(isoWeekToMDY('2026-10-04'), '10/4/2026');
  assert.equal(isoWeekToMDY('nope'), null);
  assert.equal(playbillGrossesUrl(), 'https://playbill.com/grosses');
  assert.equal(playbillGrossesUrl('2026-09-20'), 'https://playbill.com/grosses?week=2026-09-20');
  assert.throws(() => playbillGrossesUrl('9/20/2026'));
});

test('findShortHistoryWeeks: a stored week missing a show held either side is refilled; a long hiatus and a run edge are not (BRO-5016)', () => {
  const r = { gross: 1 };
  const weeks = {};
  const add = (w, ...slugs) => { weeks[w] = Object.fromEntries(slugs.map((s) => [s, r])); };
  add('2026-03-15', 'dos', 'tmo', 'new');
  add('2026-03-22', 'tmo', 'new');
  add('2026-03-29', 'new');
  add('2026-04-05', 'dos', 'new');
  for (const w of ['2026-04-12', '2026-04-19', '2026-04-26', '2026-05-03', '2026-05-10']) add(w, 'dos', 'new');
  add('2026-05-17', 'dos', 'tmo', 'new');
  assert.deepEqual(findShortHistoryWeeks({ weeks }), [
    { week: '2026-03-22', slugs: ['dos'] },
    { week: '2026-03-29', slugs: ['dos'] },
  ]);
  const long = findShortHistoryWeeks({ weeks }, { maxHoleWeeks: 8 });
  assert.deepEqual(long.map((x) => x.week), ['2026-03-22', '2026-03-29', '2026-04-05', '2026-04-12', '2026-04-19', '2026-04-26', '2026-05-03', '2026-05-10']);
  assert.deepEqual(long[0].slugs, ['dos'], 'tmo is held on 03-22, so only dos is missing there');
  assert.deepEqual(long[1].slugs, ['dos', 'tmo']);
  assert.deepEqual(long[2].slugs, ['tmo']);
});

test('findShortHistoryWeeks measures holes in calendar weeks: an absent week key never stretches a hole into range (BRO-5016)', () => {
  const r = { gross: 1 };
  // 2018-03-25 -> 2018-04-22 has no keys in between; a show held on both
  // sides of a stored week inside a 5-week calendar hole is a hiatus, not a gap.
  const weeks = {
    '2018-03-18': { a: r, b: r },
    '2018-03-25': { b: r },
    '2018-04-22': { b: r },
    '2018-04-29': { a: r, b: r },
  };
  assert.deepEqual(findShortHistoryWeeks({ weeks }), []);
  // The same pattern with every key stored and a one-week hole is refilled.
  assert.deepEqual(findShortHistoryWeeks({ weeks: { '2018-03-18': { a: r }, '2018-03-25': { b: r }, '2018-04-01': { a: r } } }),
    [{ week: '2018-03-25', slugs: ['a'] }]);
});

test('addMissingRows adds only the hole shows a stored week lacks and never touches one it holds', () => {
  const week = { dos: { gross: 5 } };
  const snap = { dos: { gross: 9 }, cats: { gross: 7 }, hair: { gross: 3 } };
  assert.deepEqual(addMissingRows(week, snap, ['dos', 'cats', 'gone']), ['cats']);
  assert.deepEqual(week, { dos: { gross: 5 }, cats: { gross: 7 } }, 'hair is not a hole slug, so it is not added');
  assert.deepEqual(addMissingRows(week, snap), []);
});

test('findUnstoredRunWeeks: a closed Broadway run inside the history with no stored row is listed; parked, partly-outside and one-night runs are not', () => {
  const NOW = Date.parse('2026-10-10');
  const weeks = {};
  for (let t = Date.parse('2012-01-01'); t <= Date.parse('2012-12-30'); t += 7 * 86400000) weeks[new Date(t).toISOString().slice(0, 10)] = { other: { gross: 1 } };
  const history = { weeks, _unplacedRows: { '2012-04-01': { 'cinderella-1957': { gross: 2 } } } };
  const show = (id, title, previewsStartDate, openingDate, closingDate, extra = {}) => ({ id, slug: id, title, category: 'broadway', previewsStartDate, openingDate, closingDate, ...extra });
  const shows = [
    show('best-man-2012', 'The Best Man', '2012-03-06', '2012-04-01', '2012-04-22'),
    show('cinderella-2012', 'Cinderella', '2012-03-25', '2012-04-08', '2012-04-29'),
    show('cinderella-1957', 'Cinderella', null, '1957-03-31', '1957-04-01'),
    show('outside-2012', 'Outside', '2012-11-20', '2012-12-10', '2013-02-01'),
    show('one-night-2012', 'One Night', null, '2012-06-10', '2012-06-10'),
    show('other', 'Other', '2012-01-01', '2012-01-10', '2012-12-01'),
    show('we-2012', 'West End Run', '2012-05-01', '2012-05-10', '2012-06-01', { category: 'west-end' }),
  ];
  const out = findUnstoredRunWeeks(history, shows, NOW);
  const bySlug = {};
  for (const { week, slugs } of out) for (const s of slugs) (bySlug[s] = bySlug[s] || []).push(week);
  assert.deepEqual(Object.keys(bySlug).sort(), ['best-man-2012', 'cinderella-2012']);
  // Previews less 7 days (2012-02-28) to closing plus 7 (2012-04-29).
  assert.equal(bySlug['best-man-2012'][0], '2012-03-04');
  assert.equal(bySlug['best-man-2012'].at(-1), '2012-04-29');
  // The week holding a parked row of the same work is left to the re-key, not refetched.
  assert.ok(!bySlug['cinderella-2012'].includes('2012-04-01'));
  assert.ok(bySlug['cinderella-2012'].includes('2012-04-08'));
  assert.deepEqual(out.map((x) => x.week), [...out.map((x) => x.week)].sort());
  assert.deepEqual(findUnstoredRunWeeks({ weeks: {} }, shows, NOW), []);
});

test('preview-only strict parsing rejects ambiguous selectors, missing or malformed cells and repeated totals', () => {
  const page = miniPage([HAMILTON_CELLS], {
    options: '<option selected>2026-04-05</option>',
    total: '<div class="week-total"><span class="accent">$2,541,403</span></div>',
  });
  assert.deepEqual(parsePlaybillGrossesHtml(page, { strict: true }), parsePlaybillGrossesHtml(page));
  for (const broken of [
    page.replace('</select>', '<option selected>2026-04-12</option></select>'),
    page.replace('<option selected>', '<option selected value="?week=2026-03-29">'),
    page.replace('</div>', '<span class="accent">$2,541,403</span></div>'),
    page.replace('</tbody>', '<tr><td>unknown</td></tr></tbody>'),
    page.replace('data-label="Show"', 'data-label="Perfs"'),
    page.replace('>8<', '>8</span><span class="data-value">7<'),
    page.replace('1,324', '1,324 seats'),
    page.replace('Hamilton', ''), page.replace('>8<', '>8.7<'),
    page.replace('10,334', '10,334 sold'), page.replace('2,541,403.00', '2,541,403?'),
  ]) {
    assert.ok(parsePlaybillGrossesHtml(broken, { strict: true }).schemaError);
    assert.equal(parsePlaybillGrossesHtml(broken).schemaError, null);
  }
});

test('strict staging also accepts the real saved Playbill page without altering any fields', () => {
  const page = parsePlaybillGrossesHtml(FIXTURE, { strict: true });
  assert.deepEqual(validatePlaybillGrosses(page, { expectedWeek: '2026-09-13' }), []);
  assert.deepEqual(page, parsePlaybillGrossesHtml(FIXTURE));
});

test('a conflicting theatre size cannot be replaced by an estimated number of seats on preview recovery', () => {
  const { stageLeadingPreviews } = require('../../scripts/lib/grosses-preview-starts');
  const week = '2026-04-05', now = Date.parse('2026-06-01');
  const shows = [
    { slug: 'a', category: 'broadway', title: 'Hamilton', openingDate: '2015-08-06' },
    { slug: 'b', category: 'broadway', title: 'New Play', venue: 'Gershwin Theatre',
      previewsStartDate: '2026-03-30', openingDate: '2026-04-09' },
  ];
  const prior = { gross: 2541403, attendance: 10334, performances: 8 };
  const history = { _meta: {}, weeks: { [week]: { a: prior }, '2026-04-12': { a: prior, b: { gross: 1 } } } };
  const match = title => shows.find(s => s.title === title)?.slug;
  function recover(size) {
    const cells = {
      ...HAMILTON_CELLS,
      Show: HAMILTON_CELLS.Show.replace('Hamilton', 'New Play').replace('Richard Rodgers', 'Gershwin'),
      'This Week Gross': '<span class="data-value">$700,100</span>',
      'Avg Ticket': '<span class="data-value">$100</span>',
      'Seats Sold': '<span class="data-value">7,001</span><span class="subtext">' + size + '</span>',
      Perfs: '<span class="data-value">0</span><span class="subtext">7</span>',
      '% Cap': '<span class="data-value">80.01%</span>',
    };
    const page = miniPage([HAMILTON_CELLS, cells], {
      options: '<option selected>2026-04-05</option>',
      total: '<div class="week-total"><span class="accent">$3,241,503</span></div>',
    });
    const parsed = parsePlaybillGrossesHtml(page, { strict: true });
    return stageLeadingPreviews(history, shows, week, parsed, match, now);
  }
  assert.equal(recover('1,250').b.seatsOffered, 8750);
  for (const size of ['2,000', '0']) assert.throws(() => recover(size), /Unconfirmed/);
});
