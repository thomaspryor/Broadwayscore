// BRO-6716: a human-approved plan that CLEARED a heuristic flag must hold against
// the heuristic that set it (New Statesman Banality of Evil: cleared 11-02, re-flagged 11-06).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const { hasApprovedClear, approvedFixBinding } = require('../../scripts/lib/approved-fix-flag.js');

const base = { url: 'https://www.newstatesman.com/culture/theatre/2026/10/x', fullText: 'body one' };

test('hasApprovedClear: a legacy (unbound) clear entry holds', () => {
  const r = { ...base, approvedFixes: [{ field: 'fullTextWrongAuthor', newValue: false }] };
  assert.equal(hasApprovedClear(r, 'fullTextWrongAuthor'), true);
  assert.equal(hasApprovedClear(r, 'wrongShow'), false);
});

test('hasApprovedClear: a set (true) entry is not a clear', () => {
  const r = { ...base, approvedFixes: [{ field: 'fullTextWrongAuthor', newValue: true }] };
  assert.equal(hasApprovedClear(r, 'fullTextWrongAuthor'), false);
  assert.equal(hasApprovedClear({ ...base }, 'fullTextWrongAuthor'), false);
});

test('hasApprovedClear: a bound clear stops holding once the body changes', () => {
  const r = { ...base, approvedFixes: [{ field: 'fullTextWrongAuthor', newValue: false, boundTo: approvedFixBinding(base) }] };
  assert.equal(hasApprovedClear(r, 'fullTextWrongAuthor'), true);
  assert.equal(hasApprovedClear({ ...r, fullText: 'a different article' }, 'fullTextWrongAuthor'), false);
});

test('both wrong-author flaggers consult the human clear', () => {
  for (const f of ['scripts/apply-audit-flags.js', 'scripts/collect-review-texts.js']) {
    const src = fs.readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.match(src, /hasApprovedClear\(data, 'fullTextWrongAuthor'\)/, f);
  }
});
