// BRO-9639: record-level repair (rescore queue, pull quote, multi-show flag). Synthetic text only.
import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripRecord } = require('./script-residue-record.js');

const PROSE = 'A made-up review sentence about an invented show and its lively cast. '.repeat(6);
const CODE = "var a = window.x || []; function f(e) { if (!window.y) { document.addEventListener('c', function () { e.push(1); }); } } ".repeat(8);

test('cuts residue, queues rescore for a scored file, drops a stale pull quote and a false multi-show flag', () => {
  const d = { showId: 's', fullText: `${PROSE}\n\n${CODE}`, assignedScore: 80, llmPullQuote: 'var a = window.x', isMultiShowReview: true, multiShowReason: 'x', wordCount: 999 };
  const out = stripRecord(d, '2026-12-19T00:00:00Z', { detectMultiShow: () => ({ detected: false }) });
  assert.ok(out && out.fullText === PROSE.trim());
  assert.equal(out.needsRescore, true);
  assert.equal(out.llmPullQuote, null);
  assert.equal(out.isMultiShowReview, undefined);
  assert.equal(out.fullTextTrimmed.fromLength, d.fullText.length);
});

test('keeps a multi-show flag the cleaned text still earns; unscored files are not queued; clean and locked files are null', () => {
  const kept = stripRecord({ fullText: `${PROSE}\n\n${CODE}`, isMultiShowReview: true }, 'at', { detectMultiShow: () => ({ detected: true }) });
  assert.equal(kept.isMultiShowReview, true);
  assert.equal(kept.needsRescore, undefined);
  assert.equal(stripRecord({ fullText: PROSE }, 'at'), null);
  assert.equal(stripRecord({ fullText: `${PROSE}\n\n${CODE}`, _locked: true }, 'at'), null);
});
