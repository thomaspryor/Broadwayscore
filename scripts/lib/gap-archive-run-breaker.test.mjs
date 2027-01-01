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

test('BRO-9198: a blocked archive sends each review to its next route, keeping one probe', () => {
  const T = require('./gap-strategy-table.js');
  const { openDisposition } = require('./gap-open-disposition.js');
  // The real route picker over the real table; `spent` = routes this review has already used up.
  const cand = (reviewKey, gapClass, spent = {}, extra = {}) => {
    const reselect = (gates = {}) => T.selectStrategy({ gapClass, hasUrl: true, hasAdapter: false, runGates: gates, eligible: (s) => (spent[s] ? { ok: false, reason: spent[s] } : { ok: true, reason: 'ok' }), ...extra });
    return { reviewKey, gapClass, recency: 'historic', ...reselect(), reselect };
  };
  const probe = cand('a', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned' });
  const find = cand('b', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned' });
  const paid = cand('c', 'TRUNCATED_OTHER', { REFETCH_FREE: 'abandoned', URL_FIND: 'route_exhausted' });
  const dead = cand('d', 'URL_DEAD', { URL_FIND: 'route_exhausted' });
  const free = cand('e', 'NEVER_FETCHED');
  const exhausted = cand('f', 'URL_DEAD', { ARCHIVE: 'route_exhausted', URL_FIND: 'route_exhausted' });
  const owned = { reviewKey: 'g', strategy: null, skipped: [{ strategy: 'ANY', reason: 'excluded_record' }], reselect: null };
  const before = JSON.stringify([free, exhausted, owned]);
  assert.deepEqual([probe, find, paid, dead].map((c) => c.strategy), Array(4).fill('ARCHIVE'));
  assert.deepEqual(B.replanBlockedArchive([probe, find, paid, dead, free, exhausted, owned]), { probes: 1, moved: 2, held: 1 });
  assert.deepEqual([probe, find, paid, dead].map((c) => c.strategy), ['ARCHIVE', 'URL_FIND', 'PAID_FETCH', null]);
  assert.equal(JSON.stringify([free, exhausted, owned]), before, 'rows not planned to ARCHIVE keep their plan');
  // Nothing else to try: open and waiting, never parked or written off on the block's account.
  assert.deepEqual(openDisposition(dead), { parked: false, disposition: 'waiting' });
  assert.equal(require('./gap-recovery-nightly.js').planCounts([probe, find, dead, exhausted]).openArchive, 2);
  const GT = require('./gap-terminal.js').groupTerminalCandidates([dead], new Map());
  assert.deepEqual(GT.open, { waiting_on_retry: 1 });
  // A browser session lost mid-run falls through past ARCHIVE too.
  const login = cand('h', 'PAYWALL_TRUNCATED', {}, { hasAdapter: true });
  assert.equal(login.strategy, 'BROWSER_SESSION');
  B.replanBlockedArchive([login], { probes: 0 });
  assert.equal(login.reselect({ BROWSER_SESSION: { ok: false, reason: 'auth_failed' } }).strategy, 'REFETCH_FREE');
});

test('BRO-9198: the driver replans when the block was noted, not on a --strategy=ARCHIVE run', () => {
  const src = fs.readFileSync(new URL('../gap-recovery-driver.js', import.meta.url), 'utf8');
  assert.match(src, /OPTS\.only !== 'ARCHIVE' && [^\n]*snapshotBlockNotedAt\(/);
  assert.match(src, /replanBlockedArchive\(out\)/);
});
