'use strict';

// One parser for both fetched HTML and the rendered BroadwayWorld table.
// The Playbill parser shares the row helpers but has a different table shape.
const cheerio = require('cheerio');
const { weekKeyFor } = require('./grosses-history-repair');
const { weekTotalMismatch, isoWeekToMDY } = require('./parse-playbill-grosses');
const { assertTableSchema, TableSchemaError } = require('./table-schema-assertion');
const {
  parseBwwGrossesRow, parseCurrency, resolveBwwColumnIndices,
} = require('./parse-bww-grosses-row');

// Verified live 2026-08-12: .table-header .cell = Show/Theater, Gross, Gross/Prev week,
// Gross Diff., Avg. Tix/Top Tix, Attend./Capacity, Perf./Prev., Cap %/This Wk, Cap %/Last Wk, Diff. %
const TABLE_SCHEMA = {
  minCells: 10,
  expectedHeaders: ['Show', 'Gross', 'Avg. Tix', 'Attend', 'Perf', 'Cap %'],
};

// Explicit BWW theater names derived from actual BroadwayWorld grosses page.
// BWW concatenates show + theater in a single cell with no delimiter.
// These are the exact uppercase strings BWW uses (sorted longest-first for matching).
const BWW_THEATERS = [
  // Multi-word theaters (must come first to avoid partial matches)
  'CIRCLE IN THE SQUARE',
  'JAMES EARL JONES',
  'ETHEL BARRYMORE',   // Joe Turner 2026-04: must match before bare BARRYMORE
  'STEPHEN SONDHEIM',
  'RICHARD RODGERS',
  'VIVIAN BEAUMONT',
  'BROOKS ATKINSON',
  'BERNARD B. JACOBS',
  'GERALD SCHOENFELD',
  'SAMUEL J. FRIEDMAN',
  'AMERICAN AIRLINES',
  'AUGUST WILSON',
  'AL HIRSCHFELD',
  'NEW AMSTERDAM',
  'WINTER GARDEN',
  'TODD HAIMES',
  'HELEN HAYES',
  'LUNT-FONTANNE',
  'LUNT FONTANNE',     // BWW sometimes drops the hyphen
  'NEIL SIMON',
  'WALTER KERR',
  'LENA HORNE',
  'EUGENE O\'NEILL',
  'EUGENE ONEILL',     // BWW sometimes drops the apostrophe
  'STUDIO 54',
  'ST. JAMES',
  'MUSIC BOX',
  // Single-word theaters
  'SCHOENFELD',
  'HIRSCHFELD',
  'NEDERLANDER',
  'BARRYMORE',
  'AMBASSADOR',
  'BROADHURST',
  'FRIEDMAN',
  'MAJESTIC',          // Added 2026-04-14 for Beaches preview run
  'MINSKOFF',
  'IMPERIAL',
  'LONGACRE',
  'BROADWAY',
  'GERSHWIN',
  'BELASCO',
  'MARQUIS',
  'SHUBERT',
  'JACOBS',
  'PALACE',
  'GOLDEN',
  'LYCEUM',
  'HUDSON',
  'BOOTH',
  'LYRIC',
  'HAYES',
].sort((a, b) => b.length - a.length); // Longest first for greedy matching

// BWW appends status suffixes to shows that aren't yet open in their regular
// run. Observed variants (2026-04-14 data): "IN PREVIEWS", "PREVIEWING",
// "CLOSING WEEK", "FINAL WEEK". Strip these before the theater-suffix match
// below, otherwise every in-previews show gets dropped (bug: on the week
// ending 2026-04-12 this lost 12 shows including Titanique's opening week).
const BWW_STATUS_SUFFIXES = [
  ' IN PREVIEWS',
  ' PREVIEWING',
  ' CLOSING WEEK',
  ' FINAL WEEK',
  ' PREVIEWS',
];

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

// BWW changed "Week of May 10, 2026" to "Week Ending Dec 20, 2026".
// Older titles just have a numeric date. Return the unpadded M/D/YYYY
// expected by the Wednesday skip check. Never roll a bad date into next month.
function extractBwwWeekEnding(title) {
  const label = String(title || '').trim().replace(/\s+/g, ' ')
    .replace(/^Broadway Grosses(?: & Box Office)?\s*[-–—:]?\s*/i, '')
    .replace(/\s*\|\s*BroadwayWorld$/i, '');
  const date = label.replace(/^week (?:ending|of):? /i, '');
  const numeric = date.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})$/);
  const named = date !== label && date.match(/^([a-z]+)\.? (\d{1,2}),\s*(\d{4})$/i);
  if (!numeric && !named) return null;
  const [, token, day, year] = numeric || named;
  const m = numeric ? Number(token) : MONTHS.findIndex(v => v === token.toLowerCase() || v.slice(0, 3) === token.toLowerCase()) + 1;
  const d = Number(day);
  const y = Number(year.length === 2 ? '20' + year : year);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d ||
      check.getUTCDay() !== 0) return null;
  return [m, d, y].join('/');
}

function splitShowTheater(text) {
  // Whitespace in textContent includes newlines, tabs and nonbreaking spaces.
  let current = text.trim().replace(/\s+/g, ' ');
  const suffix = BWW_STATUS_SUFFIXES.find(s => current.toUpperCase().endsWith(s));
  if (suffix) current = current.slice(0, -suffix.length).trim();
  const upper = current.toUpperCase();
  for (const theater of BWW_THEATERS) {
    if (!upper.endsWith(theater)) continue;
    const show = current.slice(0, -theater.length).trim();
    if (show) return { show, theater };
  }
  return null;
}

function headerLabel($, el) {
  // Adjacent bold labels have no text separator. Preserve the pair so that
  // "Gross/Prev week" still resolves by name when columns move.
  const parts = $(el).find('b').toArray().map(b => $(b).text().trim()).filter(Boolean);
  return parts.length > 1 ? parts.join('/') : $(el).text().trim();
}

function cellText($cell, isAttendance) {
  const out = $cell.find('.out').first();
  if (out.length) {
    // .in means offered seats here, but top ticket, previews, etc. elsewhere.
    const main = out.text().trim();
    if (isAttendance) {
      const seats = $cell.find('.in').first().text().trim();
      if (/^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(seats) && main) return main + ' ' + seats;
    }
    return main;
  }
  const value = $cell.find('.value').first();
  return (value.length ? value : $cell).text().trim();
}

const dollars = /^\$(?:\d+|\d{1,3}(?:,\d{3})+)$/;
const count = /^(?:\d+|\d{1,3}(?:,\d{3})+)$/;

function validSales(cells, idx) {
  const gross = cells[idx.grossIdx];
  const attendance = cells[idx.attendIdx].split(/\s+/)[0];
  const perf = cells[idx.perfIdx].split(/\s+/)[0];
  const price = cells[idx.atpIdx].split(/\s+/)[0];
  const occupancy = cells[idx.capIdx];
  if (gross === '-') {
    return [attendance, perf, price, occupancy].every(v => v === '-' || /^\$?0(?:\.0+)?%?$/.test(v));
  }
  return dollars.test(gross) && parseCurrency(gross) > 0 &&
    count.test(attendance) && /[1-9]/.test(attendance) && count.test(perf) &&
    /^\$(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(price) &&
    /^\d+(?:\.\d+)?%$/.test(occupancy);
}

// The footer pairs the week's total with a per-show average. A missing footer
// is allowed on older layouts. An inconsistent printed figure rejects the page.
function readWeekTotal($, table, idx, result) {
  const foot = table.children('tfoot');
  if (!foot.length) return;
  const rows = foot.children('tr');
  const cells = rows.children('.cell');
  if (foot.length !== 1 || rows.length !== 1 ||
      !/^total(?:average)?$/i.test(cells.eq(idx.showIdx).text().replace(/\s+/g, ''))) {
    return 'ambiguous total row';
  }
  const cell = cells.eq(idx.grossIdx);
  const printed = cell.find('.out');
  const text = (printed.length ? printed : cell).text().trim();
  const total = parseCurrency(text);
  if (printed.length > 1 || !dollars.test(text) || !Number.isSafeInteger(total) || total <= 0) {
    return 'invalid printed total';
  }
  if (weekTotalMismatch({ weekTotalGross: total, rows: result.rows })) return 'total disagrees with body';
  result.weekTotalGross = total;
  result.publishedRowCount = result.rows.length;
}

/** Parse fetched or rendered HTML without making requests or writing files. */
function parseBwwGrossesHtml(html) {
  const $ = cheerio.load(html || '', { sourceCodeLocationInfo: true });
  const weekEnding = extractBwwWeekEnding($('title').text());
  const result = { weekEnding, weekTotalGross: null, rows: [], warnings: [], schemaError: null, problem: null };
  const fail = reason => {
    result.problem = reason;
    result.warnings.push(reason);
    return result;
  };
  const heading = $('h1.bww-page-hero__title');
  if (!weekEnding || $('title').length !== 1 ||
      (heading.length && extractBwwWeekEnding(heading.text()) !== weekEnding)) return fail('ambiguous or invalid week');
  const wrapper = $('.all-gross-data');
  const heads = wrapper.find('.table-header');
  const table = heads.closest('table');
  const header = heads.find('.cell').toArray().map(el => headerLabel($, el));
  try {
    assertTableSchema([header], TABLE_SCHEMA);
  } catch (err) {
    if (!(err instanceof TableSchemaError)) throw err;
    result.schemaError = err.message;
    return fail('invalid column headers');
  }
  if (wrapper.length !== 1 || heads.length !== 1 || table.length !== 1 ||
      header.filter(label => /^gross$/i.test(label)).length !== 1) return fail('ambiguous table or columns');
  // A parser will close an interrupted table for us. Only a complete
  // legacy page with a numeric title may omit the printed checksum.
  if (!table[0].sourceCodeLocation?.endTag) return fail('truncated table');
  const legacy = /^(?:Broadway Grosses\s*[-–—:]?\s*)?\d{1,2}\/\d{1,2}\/\d{2,4}(?:\s*\|\s*BroadwayWorld)?$/i;
  if (!table.children('tfoot').length &&
      (!legacy.test($('title').text().trim()) || heading.length || wrapper.closest('.grosses-page').length ||
       wrapper.find('.grosses-page__preview-label, .grosses-page__ad-row').length)) return fail('missing weekly total');
  const idx = resolveBwwColumnIndices(header);
  // Inspect all body rows. Filtering on .row silently accepted pages that
  // lost a production when one cell or row changed its markup.
  for (const tr of table.children('tbody').children('tr').toArray()) {
    const el = $(tr);
    if (el.hasClass('grosses-page__ad-row') && el.children().length === 1 &&
        el.children('td:not(.cell)').children('.bww-feed-ad-slot').length === 1) continue;
    const cols = el.children('.cell');
    if (cols.length !== header.length || el.children().length !== header.length) return fail('incomplete body row');
    const cells = cols.toArray().map((cell, i) => cellText($(cell), i === idx.attendIdx));
    // .text() inserts no space between the theatre and a nested status label.
    const showCell = cols.eq(idx.showIdx);
    const status = showCell.children('.grosses-page__preview-label:last-child');
    if (status.length) {
      status.before(' ');
      cells[idx.showIdx] = showCell.text().trim();
    }
    const row = parseBwwGrossesRow(cells, splitShowTheater, header);
    if (!row || cols.eq(idx.grossIdx).find('.out').length > 1 || !validSales(cells, idx)) {
      return fail('unrecognized or invalid data row ' + (result.rows.length + 1));
    }
    // A second number is a seat count only if it explains the printed
    // occupancy within half a hundredth of a percentage point.
    const attendance = cells[idx.attendIdx].split(/\s+/);
    if (!(attendance.length === 2 && count.test(attendance[1]) &&
          row.seatsOffered > 0 && row.attendance > 0 && row.capacityPct != null &&
          Math.abs(row.attendance / row.seatsOffered * 100 - row.capacityPct) <= 0.00501)) {
      row.seatsOffered = null;
    }
    result.rows.push(row);
  }
  const issue = readWeekTotal($, table, idx, result);
  return issue ? fail(issue) : result;
}

function validateBwwPage(parsed, targetWeek, minRows) {
  if (parsed.problem) return parsed.problem;
  if (parsed.weekEnding !== isoWeekToMDY(targetWeek)) return 'unexpected week';
  if (parsed.rows.length < minRows) return 'too few rows';
  return null;
}

const record = value => value != null && typeof value === 'object' && !Array.isArray(value);
function validISO(value) {
  const ms = Date.parse(value);
  return /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(ms) &&
    new Date(ms).toISOString().slice(0, 10) === value;
}

// A fallback may fill a new week. It must not replace an already recorded
// week, including a historical date stored a day or two off Sunday.
function bwwWriteProblem({ week, rowCount, matched, current, history }) {
  if (matched.length !== rowCount) return 'unmatched production';
  if (new Set(matched.map(row => row.slug)).size !== matched.length) return 'duplicate production';
  if (current !== null) {
    if (!record(current?.shows) || !/^\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2})$/.test(current.weekEnding)) return 'invalid current file';
    const [m, d, y] = current.weekEnding.split('/');
    const iso = [y.length === 2 ? '20' + y : y, m.padStart(2, '0'), d.padStart(2, '0')].join('-');
    if (!validISO(iso) || weekKeyFor(iso) >= week) return 'invalid or already current gross data';
  }
  if (!record(history?.weeks) || !record(history._meta) ||
      ('weekTotals' in history._meta && !record(history._meta.weekTotals))) return 'invalid history file';
  for (const [key, value] of Object.entries(history.weeks)) {
    if (!validISO(key) || !record(value) || weekKeyFor(key) >= week) return 'invalid or existing history week';
  }
  return null;
}

module.exports = { extractBwwWeekEnding, parseBwwGrossesHtml, validateBwwPage, bwwWriteProblem };
