// BRO-9171: two live profitability defects found in the Dec 14 2026 audit.
// 1. A research model's description of its own inputs ("No explicit financial data found
//    in the provided evidence", "The evidence gathered contains no extractable financial
//    figures") printed as the show's notes on Gatsby, Buena Vista Social Club, Stranger
//    Things and Becky Shaw. "[Merged from duplicate ... entry: ...]" brackets printed too.
// 2. A plan that appended Operation Mincemeat's 13th extension left closingExtensionCount
//    at 12, so the page said "12th extension".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { publicSourceText } = require('../../scripts/lib/public-source-text.js');
const { internalWordingIn, sanitizeForPublicRecord } = require('../../scripts/lib/commercial-record-checks.js');
const { closingExtensionsAdded, planExtensionCountProblems } = require('../../scripts/lib/data-edit-action.js');

const LEAKED = [
  'No explicit financial data found in the provided evidence. The Forbes article covers general Broadway budget trends.',
  'Opened March 19, 2025. The evidence gathered contains no extractable financial figures.',
  'No capitalization, weekly running cost, or recoupment data is explicitly stated in the evidence.',
  'The article returned only JSON-LD schema metadata with no readable financial content.',
];

const GOOD = [
  'Capitalized at $25M with weekly operating costs near $900,000 (Korea Times, Apr 30, 2024).',
  'Deadline (Dec 9, 2025): among this season\'s largest investment losses.',
  'Court filings offered evidence of a $2M loss, per the producers.',
  'The evidence presented at trial showed a $4M loss (NYT).',
  'Per the original source, the figure was unchanged after the audit.',
  'The Times article covers the $3M tax credit in detail.',
  '"The evidence gathered was thin," the producer said (Variety).',
  'Opened Nov 15, 2026. The first preview moved to October 22, 2026.',
];

test('research meta-text never prints as a show note', () => {
  for (const t of LEAKED) assert.equal(publicSourceText(t), null, t);
  for (const t of GOOD) assert.equal(publicSourceText(t), t, t);
});

test('the record checks refuse research meta-text in public fields', () => {
  for (const t of LEAKED) assert.ok(internalWordingIn(t), t);
  for (const t of GOOD) assert.equal(internalWordingIn(t), null, t);
  const { entry, changed } = sanitizeForPublicRecord({ notes: LEAKED[1], designation: 'TBD' }, { status: 'open' });
  assert.equal(entry.notes, 'Opened March 19, 2025.');
  assert.ok(changed.includes('notes'));
});

test('a merged-duplicate bracket is cut and the note before it survives', () => {
  const note = 'Posted a $3.5M operating loss. [Merged from duplicate harry-potter-2021 entry: no recoupment information available]';
  assert.equal(publicSourceText(note), 'Posted a $3.5M operating loss.');
});

test('a plan that appends an extension event must also set the count', () => {
  const ev = (to, n) => ({ announcedAt: '2026-01-01', from: '2026-01-01', to, source: `${n}th extension` });
  const prev = [ev('2027-03-14', 10), ev('2027-04-25', 11), ev('2027-07-04', 12)];
  const next = [...prev, ev('2028-01-16', 13)];
  assert.equal(closingExtensionsAdded(prev, next), 1);
  assert.equal(closingExtensionsAdded(next, prev), 0);
  assert.equal(closingExtensionsAdded(prev, [ev('2030-01-01', 1)]), 0);

  const shows = [{ id: 'mincemeat', closingExtensionCount: 12 }, { id: 'nocount' }];
  const append = { type: 'data-edit', file: 'shows.json', showId: 'mincemeat', field: 'closingExtensions', oldValue: prev, newValue: next };
  // The Dec 2026 plan: append only, count left at 12.
  assert.equal(planExtensionCountProblems([append], shows).length, 1);
  const withCount = [append, { type: 'data-edit', file: 'shows.json', showId: 'mincemeat', field: 'closingExtensionCount', oldValue: 12, newValue: 13 }];
  assert.deepEqual(planExtensionCountProblems(withCount, shows), []);
  // No stored count: the list is the count, nothing to keep in step.
  assert.deepEqual(planExtensionCountProblems([{ ...append, showId: 'nocount' }], shows), []);
});
