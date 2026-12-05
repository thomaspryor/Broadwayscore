// BRO-8816: every real recheck failure is routed or recorded with a skip reason. Runs the real
// routeRealFailures and buildRouteBatch (not copies) against a temp ledger.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildRouteBatch } = require('./recheck-route.js');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { routeRealFailures } = require('../autonomous-acceptance-recheck.js');

const NOW = Date.parse('2026-12-06T08:00:00Z');
const row = (n) => ({ cardId: `BRO-90${n}`, name: `card ${n}`, ts: '2026-12-06T00:00:00Z', status: 'fail', verifyCmd: `node --test scripts/lib/x${n}.test.mjs`, detail: 'AssertionError: boom' });
const tmp = (t) => path.join(makeTmpDir(t, 'route-reasons-'), 'ledger.jsonl');
const read = (p) => fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const env = { RECHECK_ROUTE_FROM: '2026-01-01' };

test('buildRouteBatch names a reason for every failure it does not file', () => {
  const rows = [1, 2, 3, 4, 5].map(row);
  const cover = new Map([['BRO-902', new Set(['BRO-1'])]]);
  const b = buildRouteBatch({ rows, handedOff: ['BRO-901'], held: ['BRO-903'], coverIndex: cover, ledgerEntries: [], now: NOW });
  assert.deepEqual(b.reasons, { 'BRO-901': 'handed-off', 'BRO-902': 'covered-open', 'BRO-903': 'held' });
  assert.deepEqual(b.cards.map((c) => c.cardId), ['BRO-904', 'BRO-905']);
});

test('overflow past the batch cap is recorded as overflow', () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ ...row(1), cardId: `BRO-95${String(i).padStart(2, '0')}` }));
  const b = buildRouteBatch({ rows, ledgerEntries: [], now: NOW });
  assert.equal(b.cards.length, 10);
  assert.deepEqual(Object.values(b.reasons), ['overflow', 'overflow']);
});

test('an empty batch still writes a route row carrying the reasons', async (t) => {
  const ledgerPath = tmp(t);
  const out = await routeRealFailures({ runId: 'r1', results: [row(1), row(2)], handedOff: ['BRO-901'], env, now: NOW, ledgerPath, coverIndex: new Map([['BRO-902', new Set(['BRO-1'])]]), openIssues: [], fold: {} });
  assert.equal(out, null);
  const rows = read(ledgerPath).filter((e) => e.event === 'recheck-route');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].reasons, { 'BRO-901': 'handed-off', 'BRO-902': 'covered-open' });
  assert.equal(rows[0].filed, false);
  assert.deepEqual(rows[0].cardIds, []);
});

test('a night where routing throws records route-error per failing card', async (t) => {
  const ledgerPath = tmp(t);
  const throwing = async () => { throw new Error('linear exploded'); };
  const out = await routeRealFailures({ runId: 'r2', results: [row(1), row(2)], handedOff: ['BRO-901'], env, now: NOW, ledgerPath, file: throwing, openIssues: [], fold: {} });
  assert.equal(out, null);
  const rows = read(ledgerPath).filter((e) => e.event === 'recheck-route');
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].reasons, { 'BRO-902': 'route-error' });
  assert.match(rows[0].note, /linear exploded/);
});
