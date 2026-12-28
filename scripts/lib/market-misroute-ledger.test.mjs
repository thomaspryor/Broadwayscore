// BRO-4688: a reroute seen again must not rewrite the ledger, or every daily
// pass rotates the capped file and concurrent CI runs cannot merge it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const { recordMarketMisroute, MAX_ROWS } = createRequire(import.meta.url)('./market-misroute-ledger.js');

function withLedger(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'misroute-'));
  try { fn(path.join(dir, 'ledger.json')); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const entry = (i) => ({ fromShowId: 'a-1975', toShowId: 'a-2012', file: `x--${i}.json`, url: undefined, reason: 'r' });
const rows = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('a second daily pass over the same 508 reroutes leaves the file byte-identical', () => withLedger((p) => {
  for (let i = 0; i < 508; i++) recordMarketMisroute(entry(i), p);
  assert.equal(rows(p).length, 508);
  // A later run always has a different clock.
  const before = fs.readFileSync(p, 'utf8').replace(/"recordedAt": "[^"]+"/g, '"recordedAt": "2000-01-01T00:00:00.000Z"');
  fs.writeFileSync(p, before);
  for (let i = 0; i < 508; i++) recordMarketMisroute(entry(i), p);
  assert.equal(fs.readFileSync(p, 'utf8'), before);
}));

test('a reroute that differs in any field is appended', () => withLedger((p) => {
  recordMarketMisroute(entry(1), p);
  recordMarketMisroute({ ...entry(1), toShowId: 'a-2022' }, p);
  assert.deepEqual(rows(p).map((r) => r.toShowId), ['a-2012', 'a-2022']);
}));

test('the cap still bounds the file, dropping the oldest', () => withLedger((p) => {
  fs.writeFileSync(p, JSON.stringify(Array.from({ length: MAX_ROWS }, (_, i) => ({ recordedAt: 't', ...entry(i) }))));
  recordMarketMisroute(entry('new'), p);
  const r = rows(p);
  assert.equal(r.length, MAX_ROWS);
  assert.equal(r[0].file, 'x--1.json');
  assert.equal(r.at(-1).file, 'x--new.json');
}));
