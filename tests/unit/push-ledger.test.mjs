// Task #677: CI-side delayed re-verification for push-with-retry.sh's
// content-survival check (task #619). Pure ledger-entry logic tested here;
// git plumbing lives in scripts/record-push-ledger.js / check-push-ledger.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const {
  buildLedgerEntry,
  parseLedgerLines,
  serializeEntries,
  selectEntriesInWindow,
  pruneToWindow,
  pruneCheckedEntries,
  checkEntries,
  entryKey,
} = require('../../scripts/lib/push-ledger.js');

test('buildLedgerEntry: throws without a sha', () => {
  assert.throws(() => buildLedgerEntry({ branch: 'main' }), /sha is required/);
});

test('buildLedgerEntry: defaults branch, ts, and optional fields', () => {
  const line = buildLedgerEntry({ sha: 'abc123' });
  const parsed = JSON.parse(line);
  assert.equal(parsed.sha, 'abc123');
  assert.equal(parsed.branch, 'main');
  assert.equal(typeof parsed.ts, 'string');
  assert.equal(parsed.workflow, '');
});

test('buildLedgerEntry: preserves explicit fields', () => {
  const line = buildLedgerEntry({
    sha: 'deadbeef',
    branch: 'main',
    ts: '2026-07-30T12:00:00.000Z',
    workflow: 'Rebuild Reviews Data',
    runId: '12345',
    runAttempt: '1',
  });
  assert.deepEqual(JSON.parse(line), {
    sha: 'deadbeef',
    branch: 'main',
    ts: '2026-07-30T12:00:00.000Z',
    workflow: 'Rebuild Reviews Data',
    runId: '12345',
    runAttempt: '1',
    fallbackUsed: false,
  });
});

test('parseLedgerLines: parses valid JSONL', () => {
  const content = [
    buildLedgerEntry({ sha: 'a1', ts: '2026-07-30T10:00:00.000Z' }),
    buildLedgerEntry({ sha: 'a2', ts: '2026-07-30T11:00:00.000Z' }),
  ].join('\n');
  const entries = parseLedgerLines(content);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].sha, 'a1');
  assert.equal(entries[1].sha, 'a2');
});

test('parseLedgerLines: skips blank and malformed lines without throwing', () => {
  const content = [
    buildLedgerEntry({ sha: 'good1', ts: '2026-07-30T10:00:00.000Z' }),
    '',
    '{not valid json',
    '{"sha": 123, "ts": "2026-07-30T10:00:00.000Z"}', // sha wrong type
    '{"ts": "2026-07-30T10:00:00.000Z"}', // missing sha
    buildLedgerEntry({ sha: 'good2', ts: '2026-07-30T11:00:00.000Z' }),
  ].join('\n');
  const entries = parseLedgerLines(content);
  assert.deepEqual(entries.map(e => e.sha), ['good1', 'good2']);
});

test('parseLedgerLines: empty/missing content returns empty array', () => {
  assert.deepEqual(parseLedgerLines(''), []);
  assert.deepEqual(parseLedgerLines(undefined), []);
});

test('serializeEntries: round-trips through parseLedgerLines', () => {
  const entries = [
    JSON.parse(buildLedgerEntry({ sha: 'a1', ts: '2026-07-30T10:00:00.000Z' })),
    JSON.parse(buildLedgerEntry({ sha: 'a2', ts: '2026-07-30T11:00:00.000Z' })),
  ];
  const serialized = serializeEntries(entries);
  assert.deepEqual(parseLedgerLines(serialized), entries);
});

test('serializeEntries: empty array serializes to empty string', () => {
  assert.equal(serializeEntries([]), '');
});

const NOW = Date.parse('2026-07-30T12:00:00.000Z');
function entryMinutesAgo(sha, minutes) {
  return { sha, ts: new Date(NOW - minutes * 60 * 1000).toISOString() };
}

test('selectEntriesInWindow: excludes entries newer than minAgeMs (too fresh to have revealed a revert)', () => {
  const entries = [entryMinutesAgo('fresh', 1)];
  const selected = selectEntriesInWindow(entries, { nowMs: NOW, minAgeMs: 5 * 60 * 1000, maxAgeMs: 90 * 60 * 1000 });
  assert.deepEqual(selected, []);
});

test('selectEntriesInWindow: excludes entries older than maxAgeMs (stale)', () => {
  const entries = [entryMinutesAgo('stale', 200)];
  const selected = selectEntriesInWindow(entries, { nowMs: NOW, minAgeMs: 5 * 60 * 1000, maxAgeMs: 90 * 60 * 1000 });
  assert.deepEqual(selected, []);
});

test('selectEntriesInWindow: includes entries within [minAgeMs, maxAgeMs]', () => {
  const entries = [entryMinutesAgo('in-window', 20)];
  const selected = selectEntriesInWindow(entries, { nowMs: NOW, minAgeMs: 5 * 60 * 1000, maxAgeMs: 90 * 60 * 1000 });
  assert.equal(selected.length, 1);
  assert.equal(selected[0].sha, 'in-window');
});

test('selectEntriesInWindow: boundary is inclusive on both ends', () => {
  const entries = [entryMinutesAgo('at-min', 5), entryMinutesAgo('at-max', 90)];
  const selected = selectEntriesInWindow(entries, { nowMs: NOW, minAgeMs: 5 * 60 * 1000, maxAgeMs: 90 * 60 * 1000 });
  assert.deepEqual(selected.map(e => e.sha).sort(), ['at-max', 'at-min']);
});

test('selectEntriesInWindow: excludes entries with an unparseable timestamp', () => {
  const entries = [{ sha: 'bad-ts', ts: 'not-a-date' }];
  const selected = selectEntriesInWindow(entries, { nowMs: NOW, minAgeMs: 0, maxAgeMs: Infinity });
  assert.deepEqual(selected, []);
});

test('pruneToWindow: drops entries older than maxAgeMs', () => {
  const entries = [entryMinutesAgo('keep', 30), entryMinutesAgo('drop', 200)];
  const kept = pruneToWindow(entries, { nowMs: NOW, maxAgeMs: 90 * 60 * 1000 });
  assert.deepEqual(kept.map(e => e.sha), ['keep']);
});

test('pruneToWindow: drops entries with an unparseable timestamp', () => {
  const entries = [entryMinutesAgo('keep', 10), { sha: 'bad-ts', ts: 'nonsense' }];
  const kept = pruneToWindow(entries, { nowMs: NOW, maxAgeMs: 90 * 60 * 1000 });
  assert.deepEqual(kept.map(e => e.sha), ['keep']);
});

test('pruneToWindow: keeps everything when nothing is stale', () => {
  const entries = [entryMinutesAgo('a', 1), entryMinutesAgo('b', 2)];
  const kept = pruneToWindow(entries, { nowMs: NOW, maxAgeMs: 90 * 60 * 1000 });
  assert.equal(kept.length, 2);
});

// BRO-10130: every run was killed at 5 minutes, and ~95% of entries were pruned unchecked.
const { listReachableShas } = require('../../scripts/lib/gh-compare-check.js');
const H = 3600e3;
const NOW_10130 = Date.parse('2026-12-28T12:00:00Z');
const at = (sha, hoursAgo, branch = 'main') => ({ sha, branch, ts: new Date(NOW_10130 - hoursAgo * H).toISOString() });
const PRUNE = { nowMs: NOW_10130, recheckAgeMs: 1.5 * H, maxAgeMs: 24 * H };

test('pruneCheckedEntries: an old entry leaves only once confirmed, or at 24h', () => {
  const entries = [at('unchecked', 5), at('confirmed', 5), at('recent', 1), at('ancient', 25), at('confirmed', 5, 'other')];
  const confirmedKeys = new Set([entryKey(at('confirmed', 5)), entryKey(at('recent', 1))]);
  assert.deepEqual(pruneCheckedEntries(entries, { ...PRUNE, confirmedKeys }).map(entryKey),
    ['main:unchecked', 'main:recent', 'other:confirmed']);
});

test('checkEntries: listed entries never cost a compare call', () => {
  const entries = Array.from({ length: 500 }, (_, i) => at(`s${i}`, 3));
  const out = checkEntries(entries, {
    listed: new Set(entries.map(entryKey)), hasTime: () => false,
    compare: () => assert.fail('compared a listed entry'), contentSurvived: () => assert.fail('unused'),
  });
  assert.equal(out.confirmed.length, 500);
});

test('checkEntries: sorts unlisted entries, and keeps failures and leftovers unchecked', () => {
  const verdict = { ok: { ok: true, status: 'ahead' }, err: { ok: null, error: 'HTTP 502' }, moved: { ok: false, status: 'diverged' }, gone: { ok: false, status: 'diverged' } };
  let left = 4;
  const out = checkEntries(['ok', 'err', 'moved', 'gone', 'late'].map(s => at(s, 3)), {
    listed: new Set(), hasTime: () => left-- > 0,
    maxContentChecks: 5, hasTimeForContent: () => true,
    compare: e => verdict[e.sha], contentSurvived: e => e.sha === 'moved',
  });
  const shas = list => list.map(x => x.entry.sha);
  assert.deepEqual(shas(out.confirmed), ['ok', 'moved']);
  assert.deepEqual(shas(out.lost), ['gone']);
  assert.deepEqual(shas(out.unchecked), ['err', 'late']);
  // An outage or a lost commit never prunes the evidence.
  const kept = pruneCheckedEntries([at('err', 3), at('gone', 3), at('late', 3), at('ok', 3)],
    { ...PRUNE, confirmedKeys: new Set(out.confirmed.map(c => entryKey(c.entry))) });
  assert.deepEqual(kept.map(e => e.sha), ['err', 'gone', 'late']);
});

test('listReachableShas: pages until every wanted sha is found, survives an error', () => {
  const page = n => Array.from({ length: 100 }, (_, i) => `p${n}-${i}`).join('\n');
  let calls = 0;
  const run = (_cmd, args) => { calls++; return page(Number(args[1].match(/&page=(\d+)/)[1])); };
  const r = listReachableShas('o', 'r', 'main', { wanted: ['p1-3', 'p2-7'], sinceMs: NOW_10130, run });
  assert.deepEqual([...r.found], ['p1-3', 'p2-7']);
  assert.equal(calls, 2);
  const failing = listReachableShas('o', 'r', 'main', { wanted: ['x'], sinceMs: NOW_10130, run: () => { throw new Error('502'); } });
  assert.equal(failing.found.size, 0);
  assert.equal(failing.error, '502');
});

test('checkEntries: a rollback is counted in full before any slow content check', () => {
  const entries = Array.from({ length: 30 }, (_, i) => at(`lost${i}`, 3));
  const out = checkEntries(entries, {
    listed: new Set(), hasTime: () => true, maxContentChecks: 5,
    compare: () => ({ ok: false, status: 'diverged' }), contentSurvived: () => assert.fail('content check during a rollback'),
  });
  assert.equal(out.burst.length, 30);
  assert.deepEqual([out.confirmed, out.lost, out.unchecked], [[], [], []]);
});

test('checkEntries: a lost commit with no time left for its content check stays unchecked', () => {
  const out = checkEntries([at('gone', 3)], {
    listed: new Set(), hasTime: () => true, hasTimeForContent: () => false, maxContentChecks: 5,
    compare: () => ({ ok: false, status: 'diverged' }), contentSurvived: () => assert.fail('no time'),
  });
  assert.equal(out.unchecked.length, 1);
});
