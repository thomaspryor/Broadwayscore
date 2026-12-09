// structural: BRO-9064 guards the pull-quote repair code and the repair plan; pins no show fact.
// Live-data half (reviews.json has no pull quote that starts inside a quotation) runs only with
// REQUIRE_REVIEW_CORPUS=1 or STORED_PULLQUOTE_LIVE=1, because bots rewrite reviews.json many times a day.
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

const pfDir = path.join(ROOT, 'data', 'pending-fixes');
const planFiles = (fs.existsSync(pfDir) ? fs.readdirSync(pfDir) : []).filter((f) => /^bro-9064(-[a-z])?\.json$/.test(f));

test('the BRO-9064 repair plan only changes quote marks and fixes the opening', (t) => {
  if (planFiles.length === 0) return t.skip('plans already applied and archived');
  const norm = (t) => t.replace(/[‘’“”'"]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  let n = 0;
  for (const f of planFiles) {
    const plan = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'pending-fixes', f), 'utf8'));
    for (const a of plan.plan.actions) {
      n++;
      assert.equal(a.type, 'review-field-edit');
      const apos = (v) => (v.match(/[A-Za-z][\u2019'][A-Za-z]/g) || []).length;
      assert.equal(apos(a.newValue), apos(a.oldValue), `${a.file}: the edit changed an apostrophe`);
      assert.equal(a.field, 'llmPullQuote');
      assert.equal(norm(a.newValue), norm(a.oldValue), `${a.file}: the edit changed words, not just quote marks`);
      assert.ok(startsInsideQuotationShipped(a.oldValue) || /^[^“”"]*”/.test(a.oldValue), `${a.file}: oldValue does not start inside a quotation`);
      assert.equal(startsInsideQuotationShipped(a.newValue), false, `${a.file}: newValue still starts inside a quotation`);
    }
  }
  assert.ok(n > 0, 'plans are empty');
});

const LIVE = process.env.REQUIRE_REVIEW_CORPUS === '1' || process.env.STORED_PULLQUOTE_LIVE === '1';
test('no shipped pull quote starts inside a quotation (live data)', (t) => {
  const f = process.env.REVIEWS_FILE || path.join(ROOT, 'data', 'reviews.json');
  if (!LIVE || !fs.existsSync(f)) return t.skip('live-data half runs with STORED_PULLQUOTE_LIVE=1');
  const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
  const all = Array.isArray(raw) ? raw : raw.reviews || [];
  const bad = all.filter((r) => startsInsideQuotationShipped(r.pullQuote)).map((r) => `${r.showId}/${r.outletId}`);
  assert.deepEqual(bad, [], `pull quotes that start inside a quotation: ${bad.join(', ')}`);
});
