// BRO-10293: a clean PDF re-extraction must reach an already accepted TR file.
// Invented reviews and page furniture only. Mixed columns without a confirmed
// production boundary need the source PDF; a footer alone never proves a cut.
import './shows-json-empty-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parsePdfReviews, parseRawPdfReviews, parseDefaultPdfReviews, cutAtProductionHeader } = require('./tr-pdf-parse');
const { mergeTheatreRecordIntoExisting } = require('./review-text-identity');
const { isIntentionalClear, safeWriteReview } = require('./review-write-guard');
const { makeTmpDir } = require('./tmpdir-for-tests');
const fs = require('node:fs');
const path = require('node:path');

const title = 'Amber Harbour';
const own = [
  'Amber Harbour is a play with a carefully paced production and a lively cast.',
  'The staging uses a spare set and warm light to give the actors room to move.',
  'Each scene develops the story with clarity, while the music supports the action.',
  'The second act returns to Amber Harbour with a quieter, more thoughtful mood.',
  'The cast find both humour and sadness in the characters without rushing them.',
  'This satisfying evening ends with a simple image that earns its place on stage.',
].join('\n');
const foreign = [
  'RIVERSIDE THEATRE', '14 July - 21 August 2016', 'WINTER GARDEN',
  'A new play by Example Author', 'A different cast presents a different story.',
  'Other Actor plays the lead, with a supporting company and a large ensemble.',
].join('\n');
const stored = (patch = {}) => ({
  showId: 'amber-harbour-2016', source: 'theatre-record', fullText: own + '\n' + foreign,
  outletId: 'guardian', outlet: 'The Guardian', criticName: 'Alice Smith',
  contentTier: 'complete', textWordCount: 999, wordCount: 999,
  textFetchedAt: '2026-12-01T00:00:00Z', llmPullQuote: 'A quote from the old body.',
  assignedScore: 88, scoreSource: 'sentiment-strong-positive', ...patch,
});
const incoming = (text = own) => ({
  source: 'theatre-record', fullText: text, contentTier: 'complete',
  contentTierReason: 'Full review text from Theatre Record',
  textFetchedAt: '2026-12-31T00:00:00Z',
});
const merge = (previous, fresh = incoming()) => mergeTheatreRecordIntoExisting(previous, fresh, { showTitle: title });

for (const [mode, parse] of Object.entries({ layout: parsePdfReviews, raw: parseRawPdfReviews, default: parseDefaultPdfReviews })) {
  test(`${mode}: a parser-confirmed historical tail cut replaces accepted text`, () => {
    const issue = ['Reviews', title.toUpperCase(), 'THE GUARDIAN', '15 July 2016', 'Alice Smith', own, foreign].join('\n');
    const fresh = parse(issue, title);
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0].fullText, own);
    const previous = stored();
    const out = merge(previous, incoming(fresh[0].fullText));
    assert.equal(out.fullText, own);
    assert.equal(out.textFetchedAt, incoming().textFetchedAt);
    assert.equal(out.textWordCount, own.split(/\s+/).length);
    assert.equal(out.wordCount, own.split(/\s+/).length);
    assert.equal(out.llmPullQuote, null);
    assert.equal(out.assignedScore, null);
    assert.equal(out.runOnLiftParkedScore.assignedScore, 88);
    assert.equal(out.needsRescore, true);
    assert.match(out.fullTextTrimmed.reason, /BRO-10293/);
    assert.equal(out.fullTextTrimmed.fromLength, previous.fullText.length);
    assert.equal(out.fullTextTrimmed.toLength, own.length);
    assert.equal(isIntentionalClear('fullText', out, previous), true);
    assert.equal(previous.fullText, own + '\n' + foreign, 'input stays unchanged');
    assert.equal(previous.assignedScore, 88);
  });
}

test('confirmed cuts tolerate whitespace and use the caller title when stored title is missing', () => {
  const out = merge(stored(), incoming(own.replace(/\n/g, '  ')));
  assert.equal(out.fullText, own.replace(/\n/g, '  '));
  assert.equal(mergeTheatreRecordIntoExisting(stored(), incoming()).fullText, stored().fullText, 'unknown title fails closed');
});

test('an accepted cut survives the actual merge-mode writer and does not requeue twice', (t) => {
  const dir = path.join(makeTmpDir(t, 'tr-columns-'), 'amber-harbour-2016');
  fs.mkdirSync(dir);
  const file = path.join(dir, 'guardian--alice-smith.json');
  const previous = stored();
  fs.writeFileSync(file, JSON.stringify(previous));
  safeWriteReview(file, merge(previous));
  const saved = JSON.parse(fs.readFileSync(file));
  assert.equal(saved.fullText, own);
  assert.equal(saved.assignedScore, null);
  assert.equal(saved.needsRescore, true);
  assert.ok(!saved.llmPullQuote, 'the old quote must not return from disk');
  const again = merge(saved);
  assert.deepEqual(again.fullTextTrimmed, saved.fullTextTrimmed);
  assert.equal(again.rescoreFlaggedAt, saved.rescoreFlaggedAt);
});

test('the trim breadcrumb never covers unrelated text of the same old length', () => {
  const previous = stored();
  const out = merge(previous);
  assert.equal(isIntentionalClear('fullText', out, { ...previous, fullText: 'z'.repeat(previous.fullText.length) }), false);
});

test('human decisions, other sources and excluded reviews remain held', () => {
  for (const patch of [
    { _locked: true }, { manualReviewedBy: 'owner' }, { humanReviewScore: 70 },
    { manualContentTier: 'complete' }, { isCombinedReview: true },
    { wrongProductionProvenance: 'manual' }, { wrongShow: true }, { wrongProduction: true },
    { rejectionReason: 'manual-check' }, { isRoundupArticle: true },
    { nonReviewFlag: true }, { source: 'outlet' },
  ]) {
    const previous = stored(patch);
    assert.equal(merge(previous).fullText, previous.fullText, JSON.stringify(patch));
  }
});

test('shorter text is not proof: retain prefixes with no complete foreign production header', () => {
  for (const tail of [
    'The last scene gives the lead actor time to reflect on the journey. '.repeat(5),
    'Theatre Record 01 - 15 July 2016\n' + 'The same review continues on the next page. '.repeat(5),
    'WINTER GARDEN\n' + 'A column of other prose without a venue or dates. '.repeat(5),
    foreign.replace('WINTER GARDEN', title.toUpperCase()),
    foreign.replace('RIVERSIDE THEATRE\n', ''),
    foreign.replace('14 July - 21 August 2016', 'a date mentioned in prose'),
  ]) {
    const previous = stored({ fullText: own + '\n' + tail });
    assert.equal(merge(previous).fullText, previous.fullText);
  }
});

test('a different body or an earlier, arbitrary truncation never takes a confirmed boundary', () => {
  for (const text of [own.slice(0, -100), own.slice(0, 200), own + ' New material.', own.replace('lively cast', 'silent cast'), own + '\n' + foreign]) {
    const previous = stored();
    assert.equal(merge(previous, incoming(text)).fullText, previous.fullText);
  }
});

test('an explicit published score survives while old text-derived scores are parked', () => {
  const out = merge(stored({ assignedScore: 80, scoreSource: 'explicit-stars', llmScore: { score: 88 } }));
  assert.equal(out.fullText, own);
  assert.equal(out.assignedScore, 80);
  assert.equal(out.llmScore, null);
  assert.deepEqual(out.runOnLiftParkedScore.llmScore, { score: 88 });
});

test('two columns separated only by page furniture are never repaired by guessing', () => {
  const interleaved = own.split('\n').flatMap(line => [line, 'Words from a neighbouring review continue here.']).join('\n');
  const previous = stored({ fullText: interleaved + '\nTheatre Record 01 - 15 July 2016\n' + own });
  assert.equal(merge(previous).fullText, previous.fullText);
});

// RULE21: a complete foreign header can be an interleaved column, with our
// review's verdict below it. Parser ownership alone cannot authorize deletion.
const castBlock = [
  'RIVERSIDE THEATRE', '14 July - 21 August 2016', 'WINTER GARDEN',
  'A new play by EXAMPLE AUTHOR', 'Performed by', 'Robin Example Gardener',
  'Director Alex Example', 'Lighting Sam Example',
].join('\n');
const furniture = '\n1294 Amber Harbour\nTheatre Record 04 - 17 November 2016\n';
for (const [name, beforeHeader, afterHeader] of [
  ['mid-sentence prose resumes after a cast block', own + '\nThe final scene leaves the company',
    'on a bare road where they discover a new beginning.\nIt is a welcome homecoming.'],
  ['lowercase prose resumes after a complete sentence', own,
    'grounded in the company\u2019s quiet conviction, the final scene earns its warmth.'],
  ['an unfinished sentence alone holds the cut', own + '\nThe final scene leaves the company', ''],
  ['a returning title holds even a capitalized continuation', own,
    'Amber Harbour ends with an unexpectedly moving reunion.'],
  ['running titles and footers cannot hide an unfinished sentence', own + '\nThe final scene leaves the company' + furniture, ''],
  ['a quoted lowercase continuation holds the cut', own,
    '\u201cthis final scene earns its warmth,\u201d the cast seem to say.'],
]) {
  test(`accepted text is held when ${name}`, () => {
    const previous = stored({ fullText: [beforeHeader, castBlock, afterHeader].join('\n') });
    const cut = cutAtProductionHeader(previous.fullText.split('\n'), title).join('\n').trim();
    assert.equal(cut, beforeHeader.trim(), 'the parser still returns its original boundary');
    const out = merge(previous, incoming(cut));
    for (const field of ['fullText', 'assignedScore', 'llmPullQuote', 'fullTextTrimmed', 'needsRescore']) {
      assert.deepEqual(out[field], previous[field], `${field} must survive an uncertain cut`);
    }
  });
}

test('a single mention of a short show title after the header holds accepted text', () => {
  const shortTitle = 'Opal';
  const previous = stored({ fullText: [own.replaceAll(title, shortTitle), castBlock, 'Opal ends with a moving reunion.'].join('\n') });
  const cut = cutAtProductionHeader(previous.fullText.split('\n'), shortTitle).join('\n');
  const out = mergeTheatreRecordIntoExisting(previous, incoming(cut), { showTitle: shortTitle });
  assert.equal(out.fullText, previous.fullText);
  assert.equal(out.assignedScore, previous.assignedScore);
  assert.equal(out.llmPullQuote, previous.llmPullQuote);
});

test('sentence endings before page furniture still allow cast-only tail cuts', () => {
  for (const ending of ['.', '!\u201d', '?\u2019)']) {
    for (const footer of [furniture, '\nAmber Harbour 1294\nTheatreRecord04 - 17 November 2016\n', '\nAMBER HARBOUR\n1294\n']) {
      const beforeHeader = own.slice(0, -1) + ending + footer;
      const previous = stored({ fullText: beforeHeader + castBlock });
      const cut = cutAtProductionHeader(previous.fullText.split('\n'), title).join('\n').trim();
      const out = merge(previous, incoming(cut));
      assert.equal(out.fullText, cut);
      assert.equal(out.assignedScore, null);
    }
  }
});
