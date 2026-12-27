import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
const require = createRequire(import.meta.url);
const B = require('./gap-archive-run-breaker.js');
const busy = { ok: false, outcome: 'non_evidence', reason: 'archive_unavailable: rate_limited: web.archive.org queue, 90s to wait' };

test('isArchiveBusyResult: rate_limited and HTTP 429/503 only', () => {
  assert.equal(B.isArchiveBusyResult(busy), true);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_unavailable: CDX HTTP 429' }), true);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_unavailable: archive_auth_required: x' }), false);
  assert.equal(B.isArchiveBusyResult({ ok: false, reason: 'archive_empty' }), false);
  assert.equal(B.isArchiveBusyResult({ ok: true }), false);
  assert.equal(B.isArchiveBusyResult(null), false);
});

test('opens after LIMIT consecutive busy tries, stays open', () => {
  const b = B.createArchiveRunBreaker();
  for (let i = 0; i < B.ARCHIVE_BREAKER_LIMIT - 1; i++) { b.record(busy); assert.equal(b.isOpen(), false); }
  b.record(busy);
  assert.equal(b.isOpen(), true);
});

test('any answered try resets the streak (a real run never trips on scattered 429s)', () => {
  const b = B.createArchiveRunBreaker({ limit: 3 });
  b.record(busy); b.record(busy);
  b.record({ ok: false, outcome: 'no_evidence', reason: 'archive_empty' });
  b.record(busy); b.record(busy);
  assert.equal(b.isOpen(), false);
});

test('replay of 2026-12-17 (69/69 rate_limited): only the breaker count is attempted', () => {
  const b = B.createArchiveRunBreaker(); let attempted = 0;
  for (let i = 0; i < 69; i++) { if (b.isOpen()) { b.noteSkipped(); continue; } attempted++; b.record(busy); }
  assert.equal(attempted, B.ARCHIVE_BREAKER_LIMIT);
  assert.equal(b.stats().skipped, 69 - B.ARCHIVE_BREAKER_LIMIT);
});

test('driver wires the breaker around S.archive', () => {
  const src = fs.readFileSync(new URL('../gap-recovery-driver.js', import.meta.url), 'utf8');
  assert.match(src, /gap-archive-run-breaker/);
  assert.match(src, /archiveBreaker\.isOpen\(\)/);
  assert.match(src, /archiveBreaker\.record\(got\)/);
});
