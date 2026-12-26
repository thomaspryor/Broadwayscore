// structural: BRO-9064 guards the pull-quote repair code and the repair plan; pins no show fact.
// The plan and corpus checks live in stored-pull-quotes-mid-quotation-live.test.mjs (live-data lane).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { repairStrayOpeningQuotes, normalizeQuoteWrapping } = require('../../scripts/lib/rebuild-helpers');
const { startsInsideQuotationShipped } = require('../../scripts/lib/pull-quote-starts-inside-quotation');

const O = '“';
const C = '”';

test('a closing mark typed as an opener is repaired', () => {
  assert.equal(repairStrayOpeningQuotes(`${C}The Graduate,${C} is weary`), `${O}The Graduate,${C} is weary`);
  assert.equal(repairStrayOpeningQuotes(`the writer of ${C}The Little Foxes${C} and`), `the writer of ${O}The Little Foxes${C} and`);
  assert.equal(repairStrayOpeningQuotes(`(${C}Rent${C})`), `(${O}Rent${C})`);
});

test('BRO-9879: a closing mark typed as an opener before a leading ellipsis is repaired', () => {
  // Cold War 2023, Guardian, as Show Score cut it.
  const fixed = repairStrayOpeningQuotes(`${C}... it really is a lovely show, and appreciably different to the film.${C}`);
  assert.equal(fixed, `${O}... it really is a lovely show, and appreciably different to the film.${C}`);
  assert.equal(startsInsideQuotationShipped(fixed), false);
  assert.equal(repairStrayOpeningQuotes(`${C}\u2026it works`), `${O}\u2026it works`);
  // Mid-text it may be a real closer, so it is left alone.
  const mid = `She asked ${O}why${C} ${C}... and left`;
  assert.equal(repairStrayOpeningQuotes(mid), mid);
});

test('real closing marks are left alone', () => {
  const ok = `He said ${O}hi${C} and left.`;
  assert.equal(repairStrayOpeningQuotes(ok), ok);
  const after = `a line${C} and more`;
  assert.equal(repairStrayOpeningQuotes(after), after);
  assert.equal(repairStrayOpeningQuotes(''), '');
  assert.equal(repairStrayOpeningQuotes(null), null);
});

test('two quotations are not stripped to a fragment (the original BRO-9064 bug)', () => {
  const q = `${O}13${C} ultimately feels as formulaic as ${O}High School Musical.${C}`;
  assert.equal(normalizeQuoteWrapping(q), q);
});

test('startsInsideQuotationShipped flags a cut sentence and ignores heights', () => {
  assert.equal(startsInsideQuotationShipped(`And how do we get it back?${C} That is one question.`), true);
  assert.equal(startsInsideQuotationShipped(`${O}Hi${C} there`), false);
  assert.equal(startsInsideQuotationShipped(`on her 4’11${C} shoulders`), false);
  assert.equal(startsInsideQuotationShipped(undefined), false);
});

test('repair leaves a closer after a dash or a spaced closer inside an open quotation', () => {
  const dash = `${O}Wait\u2014${C}And then`;
  assert.equal(repairStrayOpeningQuotes(dash), dash);
  const spaced = `${O}Hello, ${C}World`;
  assert.equal(repairStrayOpeningQuotes(spaced), spaced);
});

test('repair counts its own earlier repairs when balancing', () => {
  assert.equal(repairStrayOpeningQuotes(`${C}Hello, ${C}World`), `${O}Hello, ${C}World`);
});

test('rebuild defers a candidate that still starts inside a quotation, after repair', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts', 'rebuild-all-reviews.js'), 'utf8');
  assert.match(src, /excerpt = repairStrayOpeningQuotes\(decodeHtmlEntities\(excerpt\)\);\s*\n\s*if \(startsInsideQuotationShipped\(excerpt\)\) \{\s*\n\s*deferred\.push\(/);
  assert.match(src, /normalizeQuoteWrapping\(repairStrayOpeningQuotes\(/);
});

test('repairs a first closing mark that has no opener before it (the last 3 stored quotes)', () => {
  const R = '’';
  const L = '‘';
  assert.equal(repairStrayOpeningQuotes(`${C} ${L}Master Harold${R} ${C} has long seemed great.`), `${O}${L}Master Harold${R}${C} has long seemed great.`);
  assert.equal(repairStrayOpeningQuotes(`Thornton Wilder${R}s Our Town${C} reminds the audience.`), `Thornton Wilder${R}s ${O}Our Town${C} reminds the audience.`);
  assert.equal(repairStrayOpeningQuotes(`With the cast, this Parisian Woman${C} is out of sync.`), `With the cast, this ${O}Parisian Woman${C} is out of sync.`);
  // already opened, or no capitalised title before the closer: untouched
  const ok = `He said ${O}Hello${C} to all.`;
  assert.equal(repairStrayOpeningQuotes(ok), ok);
  const lower = `it is great,${C} said Smith`;
  assert.equal(repairStrayOpeningQuotes(lower), lower);
  assert.equal(startsInsideQuotationShipped(repairStrayOpeningQuotes(`With the cast, this Parisian Woman${C} is out.`)), false);
});
