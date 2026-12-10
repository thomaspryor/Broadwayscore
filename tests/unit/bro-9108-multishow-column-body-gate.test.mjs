// BRO-9108: a flagged multi-show column row whose trimmed section is under the 1000-char body gate
// (the-imaginary-invalid-2026 WaPo, 967 chars) must reach the scorer, not fail body_too_short.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { isMultiShowColumnReview, isExemptFromBodyLengthGate } = require('../../scripts/lib/scorable-text');
const { RESCORE_REASON } = require('../../scripts/lib/multishow-rescore-flag');
const { validateScoreableText } = require('../../scripts/lib/score-input-validator');

const PAGE = 'The Washington Post column about several shows, with enough words to be a long page. '.repeat(40);
const row = (o = {}) => ({ fullText: PAGE, contentTier: 'complete', rescoreReason: RESCORE_REASON, ...o });

test('the real flag reason starts with the exemption prefix', () => {
  assert.equal(isMultiShowColumnReview(row()), true);
  assert.equal(isExemptFromBodyLengthGate(row()), true);
});
test('other rows keep the gate', () => {
  assert.equal(isMultiShowColumnReview(row({ rescoreReason: 'fullText added after excerpt-based scoring' })), false);
  assert.equal(isMultiShowColumnReview(row({ rescoreReason: undefined })), false);
  assert.equal(isMultiShowColumnReview(row({ fullText: PAGE.slice(0, 900) })), false);
  assert.equal(isMultiShowColumnReview(row({ contentTier: 'truncated' })), false);
  assert.equal(isMultiShowColumnReview(row({ wrongShow: true })), false);
  assert.equal(isMultiShowColumnReview(row({ rejectionReason: 'not_a_review' })), false);
});
const trimmedRow = (section, o = {}) => ({ ...row(), fullText: section, __preTrimFullText: PAGE, multiShowTrim: { method: 'column', originalLength: PAGE.length, scoredLength: section.length }, ...o });
const SECTION = 'Imaginary Invalid review sentence with a verdict and some detail about the staging. '.repeat(11).slice(0, 967);
test('scorer view: the post-trim 967-char row is exempt (the real failure)', () => {
  assert.equal(isExemptFromBodyLengthGate(trimmedRow(SECTION)), true);
  assert.equal(validateScoreableText(SECTION, 'The Imaginary Invalid', { isExcerpt: isExemptFromBodyLengthGate(trimmedRow(SECTION)) }).ok, true);
});
test('scorer view: a sub-300-char remnant or a short original page stays gated', () => {
  assert.equal(isExemptFromBodyLengthGate(trimmedRow(SECTION.slice(0, 200))), false);
  assert.equal(isExemptFromBodyLengthGate(trimmedRow(SECTION, { __preTrimFullText: PAGE.slice(0, 900), multiShowTrim: { originalLength: 900 } })), false);
});
test('both views agree for the same row (BRO-2985 class)', () => {
  assert.equal(isExemptFromBodyLengthGate(row()), isExemptFromBodyLengthGate(trimmedRow(SECTION)));
});
test('validator: a 967-char section fails the gate unless exempt', () => {
  const section = 'Imaginary Invalid review sentence with a verdict and some detail about the staging. '.repeat(11).slice(0, 967);
  assert.equal(validateScoreableText(section, 'The Imaginary Invalid', { isExcerpt: false }).reason, 'body_too_short');
  assert.equal(validateScoreableText(section, 'The Imaginary Invalid', { isExcerpt: isExemptFromBodyLengthGate(row()) }).ok, true);
});

// Source pin: the scorer view keys on what applyMultiShowTrim writes. If it stops setting these
// fields the exemption silently stops firing and body_too_short returns (BRO-9108).
import { readFileSync } from 'node:fs';
test('applyMultiShowTrim still writes the fields isMultiShowColumnReview reads', () => {
  const src = readFileSync(new URL('../../scripts/llm-scoring/index.ts', import.meta.url), 'utf8');
  const fn = src.slice(src.indexOf('function applyMultiShowTrim'), src.indexOf('function applyMultiShowTrim') + 1500);
  assert.match(fn, /__preTrimFullText\s*=/);
  assert.match(fn, /fullText\s*=\s*trimResult\.text/);
  assert.match(fn, /multiShowTrim\s*=/);
  assert.match(fn, /originalLength/);
});
