// BRO-6078: canonical with no rating clamps against its same-URL twin's rating.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { siblingRatingForClamp } = require('../../scripts/lib/sibling-rating-inherit.js');
const { getBestScore } = require('../../scripts/lib/rebuild-helpers.js');
const { canonicalizeUrlForDedup } = require('../../scripts/lib/review-guards.js');
const { detectBandFromReviewFile } = require('../../scripts/lib/star-reliability.js');

const URL = 'https://example.com/review/x';
const canon = { url: URL, outletId: 'timeout', llmScore: { score: 94, confidence: 'high' }, scoreSource: 'llm-v6' };
const files = { 'a.json': canon, 'b.json': { url: URL, originalScore: '3/5 stars', duplicateOf: 'a.json' } };
const load = (n) => files[n] || null;
const pick = (f, d, all, ld) => siblingRatingForClamp(f, d, all, ld, canonicalizeUrlForDedup, detectBandFromReviewFile);

test('inherits the same-URL twin rating', () => {
  assert.equal(pick('a.json', canon, Object.keys(files), load).file, 'b.json');
});
test('own rating wins: no inheritance', () => {
  const own = { ...canon, originalScore: '4/5 stars' };
  assert.equal(pick('a.json', own, Object.keys(files), load), null);
});
test('twins disagreeing on band: no inheritance', () => {
  const f2 = { ...files, 'c.json': { url: URL, originalScore: '5/5 stars' } };
  assert.equal(pick('a.json', canon, Object.keys(f2), (n) => f2[n]), null);
});
test('flagged / other-URL twins ignored', () => {
  const f2 = { 'a.json': canon, 'b.json': { url: URL, originalScore: '3/5 stars', wrongProduction: true }, 'c.json': { url: 'https://example.com/other', originalScore: '3/5 stars' } };
  assert.equal(pick('a.json', canon, Object.keys(f2), (n) => f2[n]), null);
});
test('letter grade twin from a grade-printing outlet is inherited', () => {
  const f2 = { 'a.json': { ...canon, outletId: 'ew' }, 'b.json': { url: URL, outletId: 'ew', originalScore: 'B+' } };
  const sib = pick('a.json', f2['a.json'], Object.keys(f2), (n) => f2[n]);
  assert.ok(sib, 'EW B+ should inherit');
  assert.ok(getBestScore({ ...f2['a.json'] }, { siblingRating: sib }).score <= 84);
});
test('different critic on a shared URL without a duplicate link is not a twin', () => {
  const a = { ...canon, criticName: 'Ann Lee' };
  const f2 = { 'a.json': a, 'b.json': { url: URL, originalScore: '3/5 stars', criticName: 'Bob Roe' } };
  assert.equal(pick('a.json', a, Object.keys(f2), (n) => f2[n]), null);
  f2['b.json'].duplicateOf = 'a.json';
  assert.ok(pick('a.json', a, Object.keys(f2), (n) => f2[n]));
});
test('relay-only twin rating does not bind', () => {
  const f2 = { 'a.json': canon, 'b.json': { url: URL, starRating: 'n/a', aggregatorStars: '3/5 stars' } };
  assert.equal(pick('a.json', canon, Object.keys(f2), (n) => f2[n]), null);
});
test('percentage twin ratings are not inherited', () => {
  const f2 = { 'a.json': canon, 'b.json': { url: URL, originalScore: '40%' } };
  assert.equal(pick('a.json', canon, Object.keys(f2), (n) => f2[n]), null);
});
test('clamp uses the inherited rating; without it the score is untouched', () => {
  const without = getBestScore({ ...canon }, {});
  const withSib = getBestScore({ ...canon }, { siblingRating: pick('a.json', canon, Object.keys(files), load) });
  assert.ok(without.score > 70, `unclamped ${without.score}`);
  assert.ok(withSib.score >= 51 && withSib.score <= 70, `clamped ${withSib.score}`);
});
// BRO-5927: a URL-less canonical (Theatre Record ingest) publishes under its duplicate twin's carried URL.
test('URL-less canonical inherits its duplicateOf twin rating (same byline)', () => {
  const a = { url: null, outletId: 'broadwayworld', criticName: 'Ann Lee', llmScore: { score: 87, confidence: 'high' }, scoreSource: 'llm-v6' };
  const f2 = { 'a.json': a, 'b.json': { url: URL, outletId: 'broadwayworld', criticName: 'Ann Lee', originalScore: '5/5', originalScoreSource: 'bww-star-image', duplicateOf: 'a.json' } };
  const sib = pick('a.json', a, Object.keys(f2), (n) => f2[n]);
  assert.equal(sib && sib.file, 'b.json');
  const s = getBestScore({ ...a }, { siblingRating: sib }).score;
  assert.ok(s >= 91, `clamped ${s}`);
});
test('URL-less canonical: no duplicateOf link, other byline, or flagged twin -> no inheritance', () => {
  const a = { url: null, outletId: 'broadwayworld', criticName: 'Ann Lee', llmScore: { score: 87, confidence: 'high' }, scoreSource: 'llm-v6' };
  const twin = { url: URL, outletId: 'broadwayworld', criticName: 'Ann Lee', originalScore: '5/5', originalScoreSource: 'bww-star-image' };
  for (const b of [twin, { ...twin, duplicateOf: 'a.json', criticName: 'Bob Roe' }, { ...twin, duplicateOf: 'a.json', wrongProduction: true }]) {
    const f2 = { 'a.json': a, 'b.json': b };
    assert.equal(pick('a.json', a, Object.keys(f2), (n) => f2[n]), null);
  }
});

// BRO-8245 class guard: the clamp and the published-score audit must agree on which twin ratings bind. Before, the
// clamp skipped every percentage twin while the audit banded a corroborated one (Reviews Hub 100% = 95-100), so a
// published 88 was flagged daily and never corrected (BRO-8039 Eurotrash; BRO-5927/7407 were the same disagreement).
test('corroborated percentage twin (Reviews Hub 100%) binds the clamp, in agreement with the audit predicate', () => {
  const { publishedScoreViolation } = require('../../scripts/lib/published-score-star-band.js');
  const rh = { url: 'https://www.thereviewshub.com/eurotrash/', outletId: 'thereviewshub', criticName: 'Richard Maguire', llmScore: { score: 88, confidence: 'high' }, scoreSource: 'llm-v6' };
  const twin = { url: rh.url, outletId: 'thereviewshub', criticName: 'Unknown', originalScore: '100%', originalScoreSource: 'reviewshub-percentage', duplicateOf: 'c.json' };
  const f = { 'c.json': rh, 'd.json': twin };
  const sib = pick('c.json', rh, Object.keys(f), (n) => f[n] || null);
  assert.ok(sib, 'twin 100% must bind the clamp');
  const audit = publishedScoreViolation({ ...twin }, 88);
  assert.ok(audit, 'audit flags the unclamped 88');
  assert.equal(sib.data.originalScore, '100%');
  assert.equal(audit.floor, 95); assert.equal(audit.ceiling, 100);
  const clamped = getBestScore({ ...rh }, { siblingRating: sib });
  assert.ok(clamped && clamped.score >= 95, `clamped score ${JSON.stringify(clamped)}`);
});

test('BRO-8245: uncorroborated or non-originalScore percentage twins never bind', () => {
  const rh = { url: 'https://www.thereviewshub.com/x/', outletId: 'thereviewshub', criticName: 'A B', llmScore: { score: 88, confidence: 'high' }, scoreSource: 'llm-v6' };
  for (const twin of [
    { originalScore: '100%', scoreSource: 'llm-v6' },
    { starRating: '40%', scoreSource: 'user-rating' },
    { originalRating: '40%', scoreSource: 'user-rating' },
  ]) {
    const f = { 'c.json': rh, 'd.json': { url: rh.url, outletId: 'thereviewshub', criticName: 'Unknown', duplicateOf: 'c.json', ...twin } };
    assert.equal(pick('c.json', rh, Object.keys(f), (n) => f[n] || null), null, JSON.stringify(twin));
  }
});

// BRO-8245 (Nero, BRO-8754): the Theatre Record copy (named critic, no URL, no rating) is kept; the outlet page copy
// under the placeholder byline "Time Out" carries the printed 3/5 and is dropped as the same article (URL carried only).
// The clamp must read that copy's rating, as the audit does through the carried URL.
{
  const { textsShareVerbatimPassage, SAME_ARTICLE_MIN_COVERAGE } = require('../../scripts/lib/review-text-identity.js');
  const words = 'the production at southwark playhouse never quite finds its feet although the leading performance has real swagger and the band plays the score with conviction while the book wanders from rome to the present day without much purpose and the second act loses the thread entirely before a closing number lifts the evening'.split(' ');
  const text = Array.from({ length: 6 }, (_, i) => words.slice(i).concat(words.slice(0, i)).join(' ')).join('. ');
  const otherText = text.split(' ').reverse().join(' ');
  const sameArticle = {
    outletKey: (o) => String(o || '').toLowerCase(),
    isPlaceholderByline: (c, o) => String(c).toLowerCase() === 'time out' && String(o).toLowerCase() === 'timeout-london',
    sameText: textsShareVerbatimPassage,
    namedMinCoverage: SAME_ARTICLE_MIN_COVERAGE,
  };
  const named = { url: null, outletId: 'timeout-london', criticName: 'Andrzej Lukowski', fullText: text, llmScore: { score: 44, confidence: 'high' }, scoreSource: 'llm-v6' };
  const copy = { url: 'https://www.timeout.com/london/theatre/nero-review', outletId: 'timeout-london', criticName: 'Time Out', fullText: text, originalScore: '3/5', originalScoreSource: 'text-pattern' };
  const run = (canon, sib) => {
    const fs2 = { 'named.json': canon, 'copy.json': sib };
    return siblingRatingForClamp('named.json', canon, Object.keys(fs2), (n) => fs2[n], canonicalizeUrlForDedup, detectBandFromReviewFile, undefined, sameArticle);
  };
  test('BRO-8245: placeholder-byline same-article copy binds the kept named copy (Nero 44 -> 3/5 band)', () => {
    const sib = run(named, copy);
    assert.equal(sib && sib.file, 'copy.json');
    const s = getBestScore({ ...named }, { siblingRating: sib }).score;
    assert.ok(s >= 51 && s <= 70, `clamped ${s}`);
  });
  test('BRO-8245: an Unknown-byline same-article copy binds too', () => {
    assert.ok(run(named, { ...copy, criticName: 'Unknown' }));
  });
  test('BRO-8245: different text at the outlet does not bind', () => {
    assert.equal(run(named, { ...copy, fullText: otherText }), null);
  });
  test('BRO-8245: a named second byline binds only when it is the same article (>=90% shared)', () => {
    assert.ok(run(named, { ...copy, criticName: 'Bob Roe' }), 'identical text under a second name is the same article');
    const half = text.split(' '); const partial = half.slice(0, Math.floor(half.length / 2)).join(' ') + ' ' + otherText;
    assert.ok(textsShareVerbatimPassage(partial, text), 'fixture: shares a verbatim passage');
    assert.equal(run(named, { ...copy, criticName: 'Bob Roe', fullText: partial }), null);
    assert.ok(run(named, { ...copy, criticName: 'Time Out', fullText: partial }), 'placeholder byline: the shared-passage proof suffices');
  });
  test('BRO-8245: another outlet\'s placeholder copy does not bind', () => {
    assert.equal(run(named, { ...copy, outletId: 'guardian', criticName: 'Unknown' }), null);
  });
  test('BRO-8245: a same-text copy under a different article URL does not bind (contaminated text)', () => {
    const urled = { ...named, url: 'https://www.timeout.com/london/theatre/other-production-review' };
    assert.equal(run(urled, copy), null);
    assert.ok(run({ ...named, url: copy.url }, copy), 'same URL still binds');
  });
  test('BRO-8245: an Unnamed copy binds; a placeholder-bylined kept copy does not bind; missing text does not bind', () => {
    assert.ok(run(named, { ...copy, criticName: 'Unnamed' }));
    assert.equal(run({ ...named, criticName: 'Time Out' }, { ...copy, criticName: 'Unknown' }), null);
    assert.equal(run({ ...named, fullText: null }, copy), null);
    assert.equal(run(named, { ...copy, fullText: undefined }), null);
  });
  test('BRO-8245: a second named byline on the kept copy\'s own URL is left to isTwin', () => {
    assert.equal(run({ ...named, url: copy.url }, { ...copy, criticName: 'Bob Roe' }), null);
  });
  test('BRO-8245: a flagged copy does not bind', () => {
    assert.equal(run(named, { ...copy, wrongProduction: true }), null);
  });
  // Review fixes: the clamp binds only the copy whose URL the rebuild would carry (urlCarryPreconditions), and only
  // when exactly one kept copy matches it. Real predicates, as rebuild-all-reviews.js passes them.
  const { normalizeOutlet, outletOwnsUrlDomain } = require('../../scripts/lib/review-normalization.js');
  const { isExclusionFlagged } = require('../../scripts/lib/merge-review-fields.js');
  const realProof = { ...sameArticle, outletKey: normalizeOutlet, excluded: isExclusionFlagged,
    urlOwnedByOutlet: (o, u) => outletOwnsUrlDomain(normalizeOutlet(o), u) };
  const runReal = (canon, sib, extra = {}) => {
    const fs2 = { 'named.json': canon, 'copy.json': sib, ...extra };
    return siblingRatingForClamp('named.json', canon, Object.keys(fs2), (n) => fs2[n], canonicalizeUrlForDedup, detectBandFromReviewFile, undefined, realProof);
  };
  test('BRO-8245: with the real predicates the Nero copy binds', () => {
    assert.equal(runReal(named, copy) && runReal(named, copy).file, 'copy.json');
  });
  test('BRO-8245: an excluded copy (wrongAttribution, wrong article, non-review) does not bind', () => {
    for (const flag of [{ wrongAttribution: true }, { isNonReview: true }, { duplicateTextOf: 'x.json' },
      { contentVerification: { wrongArticle: true, confidence: 'high' } }]) {
      assert.equal(runReal(named, { ...copy, ...flag }), null, JSON.stringify(flag));
    }
  });
  test('BRO-8245: a copy with no URL, or a URL off the outlet\'s domain, carries nothing so binds nothing', () => {
    assert.equal(runReal(named, { ...copy, url: null }), null);
    assert.equal(runReal(named, { ...copy, url: 'https://www.broadwayworld.com/westend/nero-roundup' }), null);
  });
  test('BRO-8245: a copy whose text matches two kept named copies is ambiguous and binds neither', () => {
    const second = { ...named, criticName: 'Second Critic' };
    assert.equal(runReal(named, copy, { 'second.json': second }), null);
    assert.equal(runReal(named, copy, { 'second.json': { ...second, wrongShow: true } }) && 'bound', 'bound', 'an excluded rival does not count');
  });
}
