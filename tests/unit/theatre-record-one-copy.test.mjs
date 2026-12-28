import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isTrByline, checkTheatreRecordDuplicate } = require('../../scripts/lib/tr-review-identity');
const { parsePdfReviews, parseRawPdfReviews, parseDefaultPdfReviews, mergeDefaultReviews } = require('../../scripts/lib/tr-pdf-parse');
const { createClaimLedger } = require('../../scripts/lib/dedup-survivor');

// Invented text, never a copy of a review or a read of the changing corpus.
const body = 'Example Adventure brings imaginative staging, delicate lighting, generous performances, striking costumes, precise movement, remarkable singing, surprising comedy, thoughtful direction, glorious scenery, vibrant characters, graceful dancing and satisfying storytelling. '.repeat(3);
const row = { showId: 'example-2026', outletId: 'example', theatreRecordUrl: 'https://example.test/issue/1', fullText: body, criticName: 'Alice Smith' };
const section = (byline) => ['EXAMPLE ADVENTURE', 'Reviews', 'THE TIMES', '12 December 2026', byline, body].join('\n');

for (const [mode, parse] of Object.entries({ layout: parsePdfReviews, raw: parseRawPdfReviews, default: parseDefaultPdfReviews })) {
  test(`${mode}: credits, titles and prose cannot become a critic`, () => {
    for (const candidate of ["Robert Louis Stevenson's", 'Composer Matthew Scott', 'Performance Seen To Acclaim At', 'Example Adventure', 'Directed By Jane Doe']) {
      const reviews = parse(section(candidate), 'Example Adventure');
      assert.equal(reviews.length, 1, candidate);
      assert.ok(!reviews[0].critic, `${candidate} became ${reviews[0].critic}`);
      assert.ok(reviews[0].fullText.includes(candidate), 'a rejected byline stays in the text');
    }
  });
  test(`${mode}: real bylines remain attributed`, () => {
    for (const name of ['Patricia Nicol', 'Dominic Cavendish', 'Quentin Letts', 'Kate Bassett', 'John Nathan', 'J. Kelly Nestruck', 'José de Silva', 'George Hall', 'Anthony Lane', 'MichaelArditti', 'AAGill', 'lnua Ellams', 'Thomas w Hodgkinson']) {
      assert.equal(parse(section(name), 'Example Adventure')[0]?.critic, name);
    }
  });
}

test('byline punctuation and particles remain valid', () => {
  for (const name of ["Holly O’Mahony", 'Jean-Pierre van Dijk', 'Zoë Smith']) assert.equal(isTrByline(name), true);
});

test('different bylines and text edges on the same page count once', () => {
  const seen = new Map();
  assert.equal(checkTheatreRecordDuplicate(row, row.outletId, 'right.json', seen).duplicateOf, null);
  assert.equal(checkTheatreRecordDuplicate({ ...row, criticName: 'Wrong Byline', fullText: 'Another column starts here. ' + body + ' A trailing column.' }, row.outletId, 'wrong.json', seen).duplicateOf, 'right.json');
});

test('sixty percent overlap is inclusive; below sixty stays separate', () => {
  const words = ['apple', 'banana', 'cherry', 'damson', 'elderberry', 'figtree', 'grapefruit', 'hazelnut', 'iceberg', 'jackfruit'];
  const other = ['kiwifruit', 'lemon', 'mango', 'nectarine', 'orange'];
  for (const n of [5, 6]) {
    const seen = new Map();
    checkTheatreRecordDuplicate({ ...row, fullText: (words.join(' ') + ' ').repeat(4) }, 'example', 'a.json', seen);
    const next = [...words.slice(0, n), ...other.slice(0, 10 - n)].join(' ') + ' ';
    assert.equal(checkTheatreRecordDuplicate({ ...row, fullText: next.repeat(4) }, 'example', 'b.json', seen).duplicateOf, n === 6 ? 'a.json' : null);
  }
});

test('different shows, outlets, pages and independent reviews survive', () => {
  for (const [patch, outlet] of [[{ showId: 'another' }, 'example'], [{ theatreRecordUrl: 'https://example.test/issue/2' }, 'example'], [{}, 'another'], [{ fullText: 'Entirely different vocabulary includes mountains valleys oceans forests sunlight wilderness exploration. '.repeat(4) }, 'example'], [{ theatreRecordUrl: null }, 'example']]) {
    const seen = new Map();
    checkTheatreRecordDuplicate(row, 'example', 'a.json', seen);
    assert.equal(checkTheatreRecordDuplicate({ ...row, ...patch }, outlet, 'b.json', seen).duplicateOf, null);
  }
});

test('a survivor dropped by a later gate releases its page claim', () => {
  const seen = new Map();
  const ledger = createClaimLedger();
  const claim = (m, k, v) => ledger.setClaim(m, k, v);
  ledger.begin();
  checkTheatreRecordDuplicate(row, 'example', 'unscored.json', seen, claim);
  ledger.arm();
  ledger.rollback();
  assert.equal(checkTheatreRecordDuplicate(row, 'example', 'scored.json', seen).duplicateOf, null);
});

test('PDF mode merging does not recreate a twin with a different byline', () => {
  const review = { outlet: 'The Times', date: '12.12.26', critic: 'Alice Smith', fullText: body };
  assert.equal(mergeDefaultReviews([review], [{ ...review, critic: 'Other Name', fullText: 'Extra OCR header. ' + body }]).length, 1);
  assert.equal(mergeDefaultReviews([review], [{ ...review, critic: 'Other Name', fullText: 'Unrelated independent assessment.' }]).length, 2);
});

test('a second PDF mode recovers the byline of an overlapping unnamed twin', () => {
  const unnamed = { outlet: 'The Times', date: '12.12.26', critic: null, fullText: body };
  const named = { ...unnamed, critic: 'Kate Bassett', fullText: 'Extra header. ' + body };
  const merged = mergeDefaultReviews([unnamed], [named]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].critic, 'Kate Bassett');
  assert.equal(merged[0].fullText, body);
  assert.equal(unnamed.critic, null);
  const independent = mergeDefaultReviews([unnamed], [{ ...named, fullText: 'Unrelated article.' }]);
  assert.equal(independent.length, 2);
  assert.equal(independent[0].critic, null);
  assert.equal(independent[1].critic, 'Kate Bassett');
});

test('the rebuild invokes the page guard through its survivor ledger', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  const call = source.indexOf('const duplicate = checkTheatreRecordDuplicate(');
  const arm = source.indexOf('ledger.arm();', call);
  assert.ok(call > source.indexOf('const excerptDup = checkExcerptDuplicate(') && arm > call);
  assert.match(source.slice(call, arm), /ledger\.setClaim\(m, k, v\)/);
  assert.match(source.slice(call, arm), /logExclusion\('skippedTheatreRecordDuplicate'/);
});

test('the reader merges raw and default modes through the same identity rule', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../scripts/extract-theatre-record.js', import.meta.url), 'utf8');
  assert.match(source, /reviews = mergeDefaultReviews\(reviews, rawReviews\)/);
  assert.match(source, /reviews = mergeDefaultReviews\(reviews, defaultReviews\)/);
});

test('page chrome and credit labels from any source are never a critic', () => {
  const { normalizeCritic } = require('../../scripts/lib/review-normalization');
  const { displayCriticName } = require('../../scripts/lib/critic-display-name');
  for (const label of ['All posts', 'Labels', 'US1', 'US1 Article', 'Pilot Online', 'Special', 'Read More From', 'Taboola', 'Lighting Designer', 'Reviewed']) {
    assert.equal(normalizeCritic(label), 'unknown', label);
    assert.equal(displayCriticName(label, 'example'), null, label);
  }
  for (const name of ['Page Laws', 'Simon Saltzman', 'J. R. Deeter', 'Kaye', 'Madi Lynn Kingsbury']) {
    assert.notEqual(normalizeCritic(name), 'unknown', name);
  }
});
