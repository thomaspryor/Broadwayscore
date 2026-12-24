// BRO-9851: IBDB revival findings settle without a person; >5 findings no longer exits 1.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url);
const { settleFinding, quorum, parseVerdict } = require('./detect-revivals-settle.js');

const dates = (map) => ({ getDates: async (u) => map[u] || {} });

test('Hamlet accepted: IBDB run closed decades before', async () => {
  const r = await settleFinding({ urls: ['h1', 'h2'] }, { title: 'Hamlet', openingDate: '2024-05-01' },
    dates({ h1: { openingDate: '1964-04-09', closingDate: '1964-08-01' }, h2: { openingDate: '2024-05-01' } }));
  assert.equal(r.decision, 'accept');
});

test('Merry Me rejected: IBDB production is the same year (no earlier run)', async () => {
  const r = await settleFinding({ urls: ['m1', 'm2'] }, { title: 'Merry Me', openingDate: '2023-11-02' },
    dates({ m1: { openingDate: '2023-11-02' }, m2: { openingDate: '2023-12-01' } }));
  assert.equal(r.decision, 'reject');
});

test('close call goes to the vote; no quorum stays pending', async () => {
  const d = dates({ a: { openingDate: '2022-01-01', closingDate: '2022-03-01' } });
  const show = { title: 'X', openingDate: '2024-01-01' };
  assert.equal((await settleFinding({ urls: ['a'] }, show, { ...d, vote: async () => [{ verdict: 'revival' }, { verdict: 'revival' }] })).decision, 'accept');
  assert.equal((await settleFinding({ urls: ['a'] }, show, { ...d, vote: async () => [{ verdict: 'not' }, { verdict: 'not' }] })).decision, 'reject');
  assert.equal((await settleFinding({ urls: ['a'] }, show, { ...d, vote: async () => [{ verdict: 'revival' }, { verdict: 'not' }] })).decision, 'pending');
  assert.equal((await settleFinding({ urls: ['a'] }, show, d)).decision, 'pending');
});

test('quorum and parseVerdict', () => {
  assert.equal(quorum([{ verdict: 'revival' }]).outcome, 'no-quorum');
  assert.equal(parseVerdict('x {"verdict":"revival","why":"y"}'), 'revival');
  assert.equal(parseVerdict('nope'), null);
});

test('detector no longer gates on --force or exits 1 for >5 findings', () => {
  const src = fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'detect-revivals-ibdb.js'), 'utf8');
  assert.ok(!/changes\.length\s*>\s*5/.test(src), 'a >5 gate is back');
  assert.ok(src.includes('settleFinding'));
});
