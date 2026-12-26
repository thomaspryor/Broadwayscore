// Unit tests for scripts/lib/parse-bww-grosses-row.js.
//
// Row shapes below are captured verbatim from https://www.broadwayworld.com/grosses.php
// on 2026-07-12 (week ending 07/06/2026). The critical assertion is that the
// second token of column [5] ("ATTEND. / CAPACITY") is the offered seats FOR
// THAT WEEK — varying by production configuration — not a fixed venue max, and
// that `attendance ÷ seatsOffered × 100` reproduces the published CAP % exactly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { parseBwwGrossesRow, resolveBwwColumnIndices } = require('../../scripts/lib/parse-bww-grosses-row.js');

// Stub splitShowTheater — the pure lib takes it as a dependency so tests don't
// have to pull in the full BWW_THEATERS map.
const splitShowTheater = (raw) => {
  // "HAMILTONRICHARD RODGERS" → { show: "HAMILTON", theater: "RICHARD RODGERS" }
  // The stub for tests is dead-simple: split at the last uppercase-space run.
  const m = raw.match(/^(.+?)([A-Z][A-Z ,'.-]+)$/);
  if (!m) return { show: raw, theater: '' };
  return { show: m[1].trim(), theater: m[2].trim() };
};

// Sample rows: cells captured verbatim from BWW 2026-07-06 week.
// Layout: [0]=show/theater, [1..2]=gross, [3]=diff, [4]="ATP TopTicket",
// [5]="Attend Capacity", [6]=perfs, [7..8]=cap%, [9]=diff.
const HAMILTON = [
  'HAMILTONRICHARD RODGERS',
  '$2,110,261', '$2,015,244', '$95,017',
  '$198.25 $749.00',
  '10,644 10,592',
  '8',
  '100.49%', '95.35%', '5.14%',
];

const JUST_IN_TIME = [
  'JUST IN TIMECIRCLE IN THE SQUARE',
  '$1,371,542', '$1,510,830', '-$139,288',
  '$327.34 $499.00',
  '4,190 4,830',
  '7',
  '86.75%', '99.99%', '-13.24%',
];

const WICKED = [
  'WICKEDGERSHWIN',
  '$1,822,458', '$1,798,224', '$24,234',
  '$146.00 $299.00',
  '12,483 14,456',
  '8',
  '86.35%', '85.19%', '1.16%',
];

test('captures seatsOffered from BWW [5] second token', () => {
  const hamilton = parseBwwGrossesRow(HAMILTON, splitShowTheater);
  assert.equal(hamilton.attendance, 10644);
  assert.equal(hamilton.seatsOffered, 10592);

  const jit = parseBwwGrossesRow(JUST_IN_TIME, splitShowTheater);
  assert.equal(jit.attendance, 4190);
  assert.equal(jit.seatsOffered, 4830);
});

test('seatsOffered varies with production configuration (balcony-close case)', () => {
  // Circle in the Square is a reconfigurable arena; Just In Time offers
  // 4830/7 ≈ 690 seats/perf, well below the room's nominal capacity. The
  // whole point of storing this field is to catch exactly this case.
  const jit = parseBwwGrossesRow(JUST_IN_TIME, splitShowTheater);
  const perPerf = jit.seatsOffered / jit.performances;
  assert.ok(perPerf < 700, `expected < 700 seats/perf offered, got ${perPerf}`);
});

test('attendance ÷ seatsOffered × 100 reproduces published CAP %', () => {
  const rows = [
    [HAMILTON, 100.49],
    [JUST_IN_TIME, 86.75],
    [WICKED, 86.35],
  ];
  for (const [cells, publishedCap] of rows) {
    const row = parseBwwGrossesRow(cells, splitShowTheater);
    const computed = (row.attendance / row.seatsOffered) * 100;
    assert.ok(
      Math.abs(computed - publishedCap) < 0.05,
      `${row.show}: computed ${computed.toFixed(2)}% vs published ${publishedCap}%`,
    );
  }
});

test('RevPAS derives cleanly as gross ÷ seatsOffered', () => {
  const hamilton = parseBwwGrossesRow(HAMILTON, splitShowTheater);
  const revpas = hamilton.gross / hamilton.seatsOffered;
  // $2,110,261 ÷ 10,592 ≈ $199.23
  assert.ok(revpas > 195 && revpas < 205, `expected ~$199 RevPAS, got $${revpas.toFixed(2)}`);

  const jit = parseBwwGrossesRow(JUST_IN_TIME, splitShowTheater);
  const jitRevpas = jit.gross / jit.seatsOffered;
  // $1,371,542 ÷ 4,830 ≈ $283.96 — well above Hamilton because supply is constrained
  assert.ok(jitRevpas > 280 && jitRevpas < 290,
    `expected ~$284 RevPAS for Just In Time, got $${jitRevpas.toFixed(2)}`);
  // The BALCONY-CLOSE assertion: RevPAS via BWW's per-week seatsOffered gives
  // a higher, more accurate number than what a static-venue-map (chromolume's
  // approach) would produce. Circle in the Square nominal capacity per perf is
  // roughly 800 seats; a static map would use 800×7 = 5600, giving RevPAS ≈ $245.
  const staticRevpas = jit.gross / (800 * jit.performances);
  assert.ok(jitRevpas > staticRevpas,
    `per-week seatsOffered ($${jitRevpas.toFixed(2)}) should exceed static-map ($${staticRevpas.toFixed(2)})`);
});

test('returns null for rows with < 10 cells (safety)', () => {
  const short = ['HAMILTON', '$1M'];
  assert.equal(parseBwwGrossesRow(short, splitShowTheater), null);
});

test('handles dark-week / single-token attendance cell (BWW publishes "-" or blanks)', () => {
  // BWW occasionally reports a dark week with "-" placeholders. The parser must
  // return non-null so downstream sees the row (some fields will just be null),
  // OR return null cleanly — never a partially-parsed row with NaN.
  const darkWeek = [
    'HAMILTONRICHARD RODGERS',
    '$0', '$2,015,244', '-$2,015,244',
    '-',                // attendance/capacity cell — placeholder
    '-',                // ATP cell — placeholder
    '0',                // perfs = 0 (dark)
    '-', '95.35%', '-',
  ];
  const row = parseBwwGrossesRow(darkWeek, splitShowTheater);
  // Either null (structural drop) or a row with attendance/seatsOffered = null.
  if (row !== null) {
    // Attendance and seatsOffered must be nullable — never NaN.
    assert.ok(row.attendance === null || Number.isFinite(row.attendance),
      `attendance must be null or finite, got ${row.attendance}`);
    assert.ok(row.seatsOffered === null || Number.isFinite(row.seatsOffered),
      `seatsOffered must be null or finite, got ${row.seatsOffered}`);
  }

  // Single-token attendance cell — no capacity second token
  const singleToken = [
    'HAMILTONRICHARD RODGERS',
    '$1,000,000', '$2,015,244', '-$1,015,244',
    '$150.00 $300.00',
    '5000',             // attendance only, no seats-offered second token
    '4',
    '75%', '95.35%', '-20.35%',
  ];
  const singleRow = parseBwwGrossesRow(singleToken, splitShowTheater);
  assert.equal(singleRow?.attendance, 5000);
  assert.equal(singleRow?.seatsOffered, null,
    'seatsOffered must be null when BWW omits the second token');
});

// BRO-2375: assertTableSchema's expectedHeaders check only guarantees
// 'Show'/'Gross'/'Avg. Tix'/'Attend'/'Perf'/'Cap %' are present SOMEWHERE in
// the header row — a column insertion or reorder can still shift them off
// the fixed cells[0..9] positions above without ever failing that check.
// These tests lock in that positions are now resolved by header label.
const LIVE_HEADERS = [
  'Show', 'Gross', 'Gross/Prev week', 'Gross Diff.',
  'Avg. Tix/Top Tix', 'Attend./Capacity', 'Perf./Prev.',
  'Cap %/This Wk', 'Cap %/Last Wk', 'Diff. %',
];

test('resolveBwwColumnIndices resolves the live header schema to its documented positions', () => {
  const idx = resolveBwwColumnIndices(LIVE_HEADERS);
  assert.deepEqual(idx, {
    showIdx: 0, grossIdx: 1, grossPrevIdx: 2, atpIdx: 4,
    attendIdx: 5, perfIdx: 6, capIdx: 7, capPrevIdx: 8,
  });
});

test('resolves columns by label, not position, when a column is inserted mid-table', () => {
  // Simulates BWW inserting a "Weeks Running" column between Gross and Avg.
  // Tix — same label set as the live schema, but every column after Gross
  // shifts one position right. A fixed-index reader (cells[4] for ATP)
  // would misread "Weeks Running" as the average ticket price.
  const headers = [
    'Show', 'Gross', 'Gross/Prev week', 'Gross Diff.', 'Weeks Running',
    'Avg. Tix/Top Tix', 'Attend./Capacity', 'Perf./Prev.',
    'Cap %/This Wk', 'Cap %/Last Wk', 'Diff. %',
  ];
  const cells = [
    'WICKEDGERSHWIN',
    '$900,000,000', '$895,000,000', '$5,000,000', '1,100',
    '$150.00 $299.00', '5,500,000 5,800,000', '8',
    '94.83%', '92.10%', '2.73%',
  ];
  const row = parseBwwGrossesRow(cells, splitShowTheater, headers);
  assert.ok(row, 'expected a row, got null');
  assert.equal(row.gross, 900000000);
  assert.equal(row.atp, 150);
  assert.equal(row.attendance, 5500000);
  assert.equal(row.performances, 8);
  assert.equal(row.capacityPct, 94.83);
});

test('without a header row, falls back to the legacy fixed layout (existing callers keep working)', () => {
  const row = parseBwwGrossesRow(HAMILTON, splitShowTheater);
  assert.equal(row.attendance, 10644);
  assert.equal(row.seatsOffered, 10592);
});

test('sanity guard drops rows with implausible parses', () => {
  // Column-shift scenario: ATP field lands in the perfs column etc.
  const shifted = [
    'HAMILTONRICHARD RODGERS',
    '$2,110,261', '$2,015,244', '$95,017',
    '8 $749.00',        // ATP would parse as "8" — off-scale-low
    '10,644 10,592',
    '100',              // perfs would parse as 100 — off-scale-high
    '0.25%', '95.35%', '5.14%',
  ];
  assert.equal(parseBwwGrossesRow(shifted, splitShowTheater), null);
});

// Row-only fixtures used to pass even when all three BroadwayWorld tiers lost
// the date, preview labels reached the theater matcher, and .in seats vanished.
const {
  parseBwwGrossesHtml, extractBwwWeekEnding, validateBwwPage, bwwWriteProblem,
} = require('../../scripts/lib/parse-bww-grosses.js');

const modernTitle = 'Broadway Grosses & Box Office — Week Ending Dec 20, 2026 | BroadwayWorld';

test('BWW titles support the current week-ending format and previous formats', () => {
  assert.equal(extractBwwWeekEnding(modernTitle), '12/20/2026');
  assert.equal(extractBwwWeekEnding('Week Ending September 6, 2026'), '9/6/2026');
  assert.equal(extractBwwWeekEnding('Week ending Feb. 29, 2004'), '2/29/2004');
  assert.equal(extractBwwWeekEnding('Week of   May 10, 2026'), '5/10/2026');
  assert.equal(extractBwwWeekEnding('Broadway Grosses - 5/10/26'), '5/10/2026');
  assert.equal(extractBwwWeekEnding('05/10/2026'), '5/10/2026');
  assert.equal(extractBwwWeekEnding('Broadway Grosses — Week Ending 12/20/2026'), '12/20/2026');
});

test('BWW never invents a week from an invalid date or the date of an unrelated article', () => {
  for (const bad of [
    null, '', 'Press Release Dec 20, 2026', 'Concert review 12/20/2026', 'Week Ending Juneau 7, 2026',
    'Week of February 29, 2025', 'Week Ending 4/31/26', 'Week of June 31, 2026',
    'Week of 10/10/202', 'Week Ending 13/01/2026', 'Week of May 3, 20260', 'Week Ending Dec 0, 2026',
  ]) assert.equal(extractBwwWeekEnding(bad), null, String(bad));
});

// Small synthetic version of the December 2026 table. Keep adjacent <b>s and
// spans adjacent. Browsers do not add separators for these elements.
function weeklyTable({ status = '\n\tIn&nbsp;Previews', seats = '9,996', shifted = false, badATP = false } = {}) {
  const heads = [
    ['Show', 'Theater'], ['Gross', ''], ['Gross', 'Prev week'], ['Gross Diff.', 'vs. Prev Week'],
    ['Avg. Tix', 'Top Tix'], ['Attend.', 'Capacity'], ['Perf.', 'Prev.'],
    ['Cap %', 'This Wk'], ['Cap %', 'Last Wk'], ['Diff. %', ''],
  ];
  const pair = (a, b) => '<span class="out">' + a + '</span>' +
    (b ? '<span class="in">' + b + '</span>' : '');
  const preview = [
    'NEW MUSICAL\n\tST. JAMES<span class="in grosses-page__preview-label">' + status + '</span>',
    pair('$1,437,555'), '$1,508,394', '-$70,839', pair(badATP ? '$2' : '$143.63', '$499'),
    pair('10,009', seats), pair('6', '6'), '<span class="value">100.13%</span>', '99.5%', '0.63%',
  ];
  const ordinary = ['THE PLAYETHEL BARRYMORE', '$200,000', '$0', '$200,000', '$100 $300', '2,000 2,500', '4', '80%', '-', '-'];
  if (shifted) {
    for (const list of [heads, preview, ordinary]) {
      list.splice(5, 0, list === heads ? ['Extra', ''] : '99');
      list.splice(2, 0, list === heads ? ['Growth', ''] : '$77');
    }
  }
  const tr = cells => '<tr class="row">' + cells.map(c => '<td class="cell">' + c + '</td>').join('') + '</tr>';
  const header = heads.map(([a, b]) => '<th class="cell"><b>' + a + '</b><b>' + b + '</b></th>').join('');
  return '<title>' + modernTitle + '</title><div class="all-gross-data"><table>' +
    '<thead class="table-header"><tr class="row">' + header + '</tr></thead><tbody>' +
    tr(preview) + tr(ordinary) + '</tbody><tfoot>' + tr(['Total', '$1,637,555']) + '</tfoot></table></div>';
}

test('BWW keeps preview shows, paired seat counts and the correct columns after insertions', () => {
  for (const shifted of [false, true]) {
    const parsed = parseBwwGrossesHtml(weeklyTable({ shifted }));
    assert.equal(parsed.weekEnding, '12/20/2026');
    assert.equal(parsed.schemaError, null);
    assert.deepEqual(parsed.warnings, []);
    assert.equal(parsed.rows.length, 2);
    assert.deepEqual(parsed.rows[0], {
      show: 'NEW MUSICAL', theater: 'ST. JAMES', gross: 1437555, grossPrevWeek: 1508394, grossYoY: null,
      atp: 143.63, attendance: 10009, seatsOffered: 9996, performances: 6,
      capacityPct: 100.13, capacityPctPrevWeek: 99.5,
    });
    assert.equal(parsed.rows[1].show, 'THE PLAY');
    assert.equal(parsed.rows[1].theater, 'ETHEL BARRYMORE');
    assert.equal(parsed.rows[1].seatsOffered, 2500);
  }
});

test('BWW strips only the existing status at the end of a show cell', () => {
  for (const status of ['\tIn Previews', '  Previewing', '\nFinal Week', '\tCLOSING   WEEK', ' Previews', '']) {
    const raw = weeklyTable({ status }).replace('NEW MUSICAL', 'THE FINAL WEEK');
    const { rows } = parseBwwGrossesHtml(raw);
    assert.equal(rows.length, 2, status);
    assert.equal(rows[0].show, 'THE FINAL WEEK');
  }
});

test('BWW ignores unconfirmed seat counts but retains valid sales', () => {
  for (const seats of ['', '0', '12,000', '9,996 tickets']) {
    const { rows } = parseBwwGrossesHtml(weeklyTable({ seats }));
    assert.equal(rows[0].seatsOffered, null, seats);
    assert.equal(rows[0].attendance, 10009);
    assert.equal(rows[0].gross, 1437555);
  }
});

test('BWW reports missing headers, implausible values and unknown venues', () => {
  const bad = parseBwwGrossesHtml(weeklyTable().replace('Avg. Tix', 'Unknown'));
  assert.ok(bad.schemaError);
  assert.equal(bad.rows.length, 0);
  for (const raw of [weeklyTable({ badATP: true }), weeklyTable().replace('ST. JAMES', 'NO SUCH THEATRE')]) {
    const result = parseBwwGrossesHtml(raw);
    assert.ok(result.problem);
    assert.ok(result.warnings.length > 0);
  }
});

function withTotal({ total = '$1,637,553', shifted = false, badATP = false } = {}) {
  const marker = '<td class="cell">Total</td><td class="cell">$1,637,555</td>';
  const footer = '<td class="cell"><strong>Total</strong><br><strong>Average</strong></td>' +
    '<td class="cell"><div class="out">' + total + '</div><div class="in">$818,776</div></td>';
  return weeklyTable({ shifted, badATP }).replace(marker, footer);
}

test('BWW carries the published total and raw body count before slug matching', () => {
  const ad = '<tr class="grosses-page__ad-row"><td colspan="12"><div class="bww-feed-ad-slot"></div></td></tr>';
  for (const html of [
    withTotal(),
    withTotal({ shifted: true }),
    withTotal().replace('<tbody>', '<tbody>' + ad),
    withTotal() + '<table><tfoot><tr><td>$99</td></tr></tfoot></table>',
  ]) {
    const parsed = parseBwwGrossesHtml(html);
    assert.equal(parsed.weekTotalGross, 1637553); // within $1 per row, preserve printed total
    assert.equal(parsed.publishedRowCount, 2);
  }
});

test('BWW withholds checksums for incomplete or contradictory tables', () => {
  const page = withTotal();
  for (const html of [
    page.replace(/<tfoot>.*?<\/tfoot>/, ''), page.replace(modernTitle, 'Other title'),
    withTotal({ total: '$1,637,552' }), withTotal({ total: '$1,637,553.75' }),
    withTotal({ total: '$0' }), withTotal({ total: '$1,637,553 extra' }),
    page.replace('>$1,637,553</div>', '>$1,637,553</div><div class="out">$1</div>'),
    page.replace('>$1,437,555</span>', '>$1,437,555?</span>'),
    page.replace(/<tfoot>.*?<\/tfoot>/, '$&$&'),
    page.replace('<b>Prev week</b>', '<b></b>'),
    page.replace('<tbody>', '<tbody><tr class="row"><td></td></tr>'),
    withTotal({ badATP: true }),
  ]) {
    const r = parseBwwGrossesHtml(html);
    assert.equal(r.weekTotalGross, null);
    assert.equal(r.publishedRowCount, undefined);
  }
  assert.ok(parseBwwGrossesHtml(withTotal({ total: '$1,637,552' })).warnings.some(v => /total/i.test(v)));
});

test('BWW rejects ambiguous or non-Sunday weeks before reading sales', () => {
  for (const bad of [
    'Week Ending Dec 21, 2026', 'Other event Week ending Dec 20, 2026',
    modernTitle + ' Week of 12/13/2026', '12/20/26 / 12/13/26', '12/20/26.5',
  ]) assert.equal(extractBwwWeekEnding(bad), null, bad);
  for (const html of [
    withTotal().replace('</title>', '</title><title>12/20/26</title>'),
    withTotal().replace('</title>', '</title><h1 class="bww-page-hero__title">Broadway Grosses — Week Ending 12/13/26</h1>'),
  ]) assert.ok(parseBwwGrossesHtml(html).problem);
  assert.match(validateBwwPage(parseBwwGrossesHtml(withTotal()), '2026-12-13', 2), /week/);
  assert.match(validateBwwPage(parseBwwGrossesHtml(withTotal()), '2026-12-20', 20), /rows/);
});

test('one bad data row or an ambiguous table rejects the entire BWW candidate', () => {
  const page = withTotal();
  const problem = html => validateBwwPage(parseBwwGrossesHtml(html), '2026-12-20', 2);
  assert.equal(problem(page), null);
  assert.match(problem(page.replace(/<tfoot>.*?<\/tfoot>/, '')), /total/);
  assert.equal(problem(withTotal({ total: '$1,637,557' })), null);
  assert.equal(problem(weeklyTable({ seats: '1000' })), null);
  for (const candidate of [
    withTotal({ total: '$1,637,558' }), withTotal({ total: '$1,637,555?' }),
    page.replace(/<tfoot>.*?<\/tfoot>/, '$&$&'), page.replace('Gross</b><b>Prev week', 'Gross</b><b>'),
    page.replace('ST. JAMES', 'NEW HALL'), withTotal({ badATP: true }),
    page.replace('>$1,437,555</span>', '>$1,437,555?</span>'),
    page.replace('>$1,437,555</span>', '>$1,437,555</span><b class="out">$2</b>'),
    page.replace('>10,009</span>', '>10,009?</span>'),
    page.replace('>100.13%</span>', '>??</span>'),
    page.replace('<tbody>', '<tbody><tr><td>Not a known spacer</td></tr>'),
    page.replace('<tbody>', '<tbody><tr class="grosses-page__ad-row"><td>Sale</td></tr>'),
    page.replace('<tbody>', '<tbody><tr class="row"><td class="cell">Show</td></tr>'),
    page + page,
  ]) {
    assert.notEqual(candidate, page);
    assert.ok(problem(candidate), 'a malformed partial table must not be used');
  }
});

test('BWW preserves valid sales when only seats disagree and admits a genuine dark week', () => {
  const raw = weeklyTable({ seats: '1000', status: 'In Previews' });
  const sold = parseBwwGrossesHtml(raw);
  assert.equal(validateBwwPage(sold, '2026-12-20', 2), null);
  assert.equal(sold.rows[0].seatsOffered, null);
  assert.equal(sold.rows[0].gross, 1437555);
  const dark = raw.replace('$200,000', '-').replace('$100 $300', '-').replace('2,000 2,500', '-')
    .replace('>4<', '>-<').replace('80%', '-').replace('$1,637,555', '$1,437,555');
  const parsed = parseBwwGrossesHtml(dark);
  assert.equal(validateBwwPage(parsed, '2026-12-20', 2), null);
  assert.equal(parsed.rows[1].gross, null);
  const zero = raw.replace('$200,000', '-').replace('$100 $300', '$0.00').replace('2,000 2,500', '0')
    .replace('>4<', '>0<').replace('80%', '0%').replace('$1,637,555', '$1,437,555');
  assert.equal(validateBwwPage(parseBwwGrossesHtml(zero), '2026-12-20', 2), null);
  assert.ok(parseBwwGrossesHtml(raw.replace('$200,000', '-')).problem);
});

test('a cut-off response must not masquerade as a complete table', () => {
  const page = withTotal();
  const short = page.slice(0, page.indexOf('<tfoot>'));
  const normalized = short + '</table></div>';
  for (const bad of [short, normalized, normalized.replace(modernTitle, '12/20/26')]) {
    assert.ok(parseBwwGrossesHtml(bad).problem);
  }
  // A recognized old table can have no footer, but must be closed in
  // the source. An HTML parser automatically closes even a cut-off tag.
  const old = normalized.replace(modernTitle, 'Broadway Grosses - 12/20/26')
    .replace(/<span class="in grosses-page__preview-label">[^<]*<\/span>/, '');
  assert.equal(validateBwwPage(parseBwwGrossesHtml(old), '2026-12-20', 2), null);
  assert.ok(parseBwwGrossesHtml(old.slice(0, old.indexOf('</table>'))).problem);
  assert.ok(parseBwwGrossesHtml('<div class="grosses-page">' + old + '</div>').problem);
  const ad = '<tr class="grosses-page__ad-row"><td colspan="12"><div class="bww-feed-ad-slot"></div></td></tr>';
  assert.ok(parseBwwGrossesHtml(old.replace('<tbody>', '<tbody>' + ad)).problem);
});

test('a sale needs valid attendance, performances, average price and occupancy', () => {
  for (const [before, after] of [
    ['2,000 2,500', '0 2,500'], ['2,000 2,500', '2,00 2,500'],
    ['$100 $300', '$, $300'], ['$100 $300', '$1,,00 $300'], ['>4<', '>0<'],
    ['>4<', '>4?<'], ['>80%<', '>0%<'], ['$200,000', '$0'],
  ]) {
    const changed = withTotal().replace(before, after);
    assert.notEqual(changed, withTotal());
    assert.ok(parseBwwGrossesHtml(changed).problem, after);
  }
  const dark = weeklyTable().replace('$200,000', '-').replace('2,000 2,500', '-')
    .replace('>4<', '>-<').replace('$1,637,555', '$1,437,555');
  assert.ok(parseBwwGrossesHtml(dark).problem);
});

test('a malformed seat token is not evidence, even if its numeric prefix is plausible', () => {
  const parsed = parseBwwGrossesHtml(withTotal().replace('2,000 2,500', '2,000 2,500?'));
  assert.equal(parsed.problem, null);
  assert.equal(parsed.rows[1].gross, 200000);
  assert.equal(parsed.rows[1].seatsOffered, null);
});

test('fallback cannot overwrite current or aliased history or collapse two productions', () => {
  const current = { weekEnding: '12/13/2026', shows: { returning: {} } };
  const history = { _meta: {}, weeks: { '2026-12-13': { returning: {} } } };
  const returning = { slug: 'returning' };
  const rows = [returning, { slug: 'new' }];
  const guard = (options = {}) => bwwWriteProblem({
    week: '2026-12-20', rowCount: 2, matched: rows, current, history, ...options,
  });
  assert.equal(guard(), null);
  assert.match(guard({ matched: [returning] }), /unmatched/);
  assert.match(guard({ matched: [returning, returning] }), /duplicate/);
  // Existing records for a show across different weeks are expected.
  // Only the primary provider may repair a partial or already saved week.
  assert.match(guard({ history: {
    ...history, weeks: { ...history.weeks, '2026-12-20': { returning: {} } },
  } }), /existing history/);
  for (const weekEnding of ['12/19/26', '12/20/2026', '12/21/2026', '12/27/2026']) {
    assert.match(guard({ current: { ...current, weekEnding } }), /current/);
  }
  for (const key of ['2026-12-19', '2026-12-20', '2026-12-21', '2026-12-27']) {
    assert.match(guard({ history: { _meta: {}, weeks: { [key]: { other: {} } } } }), /history/);
  }
  for (const bad of [{}, { shows: {}, weekEnding: '1/99/26' }, { ...current, shows: [] }]) {
    assert.ok(guard({ current: bad }));
  }
  for (const bad of [{}, { _meta: {}, weeks: [] }, { _meta: null, weeks: {} },
    { _meta: {}, weeks: { '2026-02-30': {} } }, { _meta: { weekTotals: [] }, weeks: {} }]) {
    assert.ok(guard({ history: bad }));
  }
});

test('last Sunday stays eligible across a year boundary with a full history', () => {
  const s = parseBwwGrossesHtml(withTotal().replace(modernTitle, 'Week Ending Jan 3, 2027'));
  assert.equal(s.weekEnding, '1/3/2027');
  assert.equal(validateBwwPage(s, '2027-01-03', 2), null);
  const weeks = {};
  for (let i = 1; i <= 104; ++i) {
    const end = new Date(Date.UTC(2027, 0, 3 - i * 7)).toISOString().slice(0, 10);
    weeks[end] = { returning: {} };
  }
  const args = {
    week: '2027-01-03', rowCount: 2, matched: [{ slug: 'returning' }, { slug: 'premiere' }],
    current: { weekEnding: '12/27/2026', shows: { returning: {} } }, history: { _meta: {}, weeks },
  };
  assert.equal(bwwWriteProblem(args), null);
  weeks['2027-01-10'] = { another: {} };
  assert.match(bwwWriteProblem(args), /history/);
});
