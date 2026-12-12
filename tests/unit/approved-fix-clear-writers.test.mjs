// BRO-9093 class guard: every script that clears wrongShow/wrongProduction through the
// shared clearWrongProductionFlags() helper must respect an approved fix (BRO-9073 fixed
// one sweep; this closes the other writers). Two layers:
//   1. the helper itself refuses a held clear, and reports why through clearHeldReason()
//   2. every caller of the helper consults clearHeldReason() so it does not stamp a
//      manual-clear breadcrumb, count or rewrite a record whose flag is still standing.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { approvedFixBinding } = require('../../scripts/lib/approved-fix-flag');
const { clearWrongProductionFlags, clearHeldReason } = require('../../scripts/lib/wrong-production-clear');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const body = 'A substantive theatre review. '.repeat(50);

function approve(record, field, newValue, at = '2026-12-01T00:00:00Z') {
  record.approvedFixes = [...(record.approvedFixes || []), { field, newValue, at, boundTo: approvedFixBinding(record) }];
  return record;
}
const flagged = (extra = {}) => ({
  url: 'https://example.org/r', fullText: body, wrongProduction: true, wrongShow: true,
  contentVerification: { isValid: false, wrongProduction: true, wrongArticle: true }, ...extra,
});

test('a held wrongProduction approval blocks the full clear and leaves the record untouched', () => {
  const rec = approve(flagged(), 'wrongProduction', true);
  const before = JSON.stringify(rec);
  assert.equal(clearHeldReason(rec), 'approved-fix-held');
  clearWrongProductionFlags(rec, { source: 'test' });
  assert.equal(JSON.stringify(rec), before, 'no field may change, no override may be stamped');
});

test('wrongShowOnly callers are blocked by a wrongShow approval but not by a wrongProduction one', () => {
  const prodOnly = approve(flagged(), 'wrongProduction', true);
  assert.equal(clearHeldReason(prodOnly, { wrongShowOnly: true }), null);
  clearWrongProductionFlags(prodOnly, { source: 'test', wrongShowOnly: true });
  assert.equal(prodOnly.wrongShow, undefined);
  assert.equal(prodOnly.wrongProduction, true);

  const showHeld = approve(flagged(), 'wrongShow', true);
  assert.equal(clearHeldReason(showHeld, { wrongShowOnly: true }), 'approved-fix-held');
  clearWrongProductionFlags(showHeld, { source: 'test', wrongShowOnly: true });
  assert.equal(showHeld.wrongShow, true);
  assert.equal(showHeld.wrongShowOverride, undefined);
});

test('a _locked record is never cleared', () => {
  const rec = flagged({ _locked: true });
  assert.equal(clearHeldReason(rec), 'record-locked');
  assert.equal(clearHeldReason(rec, { wrongShowOnly: true }), 'record-locked');
  clearWrongProductionFlags(rec, { source: 'test' });
  assert.equal(rec.wrongProduction, true);
});

test('an approval about older content no longer holds, so the heuristic may clear', () => {
  const rec = approve(flagged(), 'wrongProduction', true);
  rec.fullText += ' Rewritten article.';
  assert.equal(clearHeldReason(rec), null);
  clearWrongProductionFlags(rec, { source: 'test' });
  assert.equal(rec.wrongProduction, undefined);
  assert.equal(rec.wrongProductionOverride, true);
});

test('an approval that itself cleared the flag does not hold it, and an unflagged record is clear-safe', () => {
  assert.equal(clearHeldReason(approve(flagged(), 'wrongProduction', false)), null);
  assert.equal(clearHeldReason({ url: 'u' }), null);
  assert.equal(clearHeldReason(null), null);
});

test('moves with noOverrideStamp are refused the same way', () => {
  const rec = approve(flagged(), 'wrongShow', true);
  clearWrongProductionFlags(rec, { source: 'test', noOverrideStamp: true });
  assert.equal(rec.wrongShow, true);
});

// ---- layer 2: callers ------------------------------------------------------
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p, out); }
    else if (/\.(js|mjs)$/.test(e.name) && !/test/i.test(e.name)) out.push(p);
  }
  return out;
}
// Code-only text: drop line comments and string-quoted mentions so prose does not count as a call.
const code = (s) => s.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '').replace(/(['"`])(?:(?!\1)[^\\\n]|\\.)*\1/g, '""');
const CALL = /\bclearWrongProductionFlags\s*\(/;

// One-offs that already ran, never to run again. Do NOT add: call clearHeldReason() in the writer.
// Dated one-off scripts (run once, 2026-08) matched by prefix so this test does not name the file.
const ONE_OFF_PREFIXES = ['scripts/fix-carrie-1988-'];
const isOneOff = (rel) => ONE_OFF_PREFIXES.some((p) => rel.startsWith(p));

const callers = walk(path.join(root, 'scripts'))
  .map((f) => ({ rel: path.relative(root, f), src: fs.readFileSync(f, 'utf8') }))
  .filter(({ rel, src }) => rel !== 'scripts/lib/wrong-production-clear.js' && CALL.test(code(src)));

test('BRO-9093: the clear helper has callers to guard (sanity)', () => {
  assert.ok(callers.length >= 15, `found only ${callers.length} callers`);
});

test('BRO-9093: every caller of clearWrongProductionFlags consults clearHeldReason first', () => {
  const missing = callers.filter(({ rel, src }) => !isOneOff(rel) && !/\b(clearHeldReason|approvalHolds)\b/.test(code(src))).map((c) => c.rel);
  assert.deepEqual(missing, [],
    `These writers clear wrongShow/wrongProduction without checking for an approved fix, so they can stamp a clear on a flag the helper refused: ${missing.join(', ')}. ` +
    `Import clearHeldReason from scripts/lib/wrong-production-clear.js and skip the record when it returns a reason.`);
});

test('BRO-9093: the one-off baseline only shrinks', () => {
  const stale = ONE_OFF_PREFIXES.filter((p) => !callers.some((c) => c.rel.startsWith(p)));
  assert.deepEqual(stale, [], `Remove from ONE_OFF_PREFIXES: ${stale.join(', ')}`);
});

test('BRO-9093: no caller stamps a clear breadcrumb before its held check', () => {
  const STAMP = /\b\w+\.(wrongProductionManualClear|wrongProductionAutoCleared|wrongShowManualClear|wrongShowClearedNote|wrongProductionClearedNote)\s*=(?!=)/;
  const bad = [];
  for (const { rel, src } of callers) {
    const c = code(src);
    const held = c.search(/\b(clearHeldReason|approvalHolds)\s*\(/); // approvalHolds wraps clearHeldReason (BRO-8953)
    const stamp = c.search(STAMP);
    if (held >= 0 && stamp >= 0 && stamp < held) bad.push(rel);
  }
  assert.deepEqual(bad, [], `breadcrumb stamped before the held check: ${bad.join(', ')}`);
});
