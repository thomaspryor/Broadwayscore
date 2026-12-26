// BRO-8803: nights-of-shadow-data gate. Requires the real module (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const { makeTmpDir } = createRequire(import.meta.url)('./tmpdir-for-tests.js');
const here = path.dirname(fileURLToPath(import.meta.url));

const require = createRequire(import.meta.url);
const { summarizeShadowRows, parseLines } = require('./recheck-shadow-rows.js');

const row = (day, extra = {}) => ({ ts: `${day}T23:00:00.000Z`, event: 'recheck-level-shadow', runId: `r-${day}`, cardId: 'BRO-1', level: 'L2', verdict: 'would-close', ...extra });
const days = (n) => Array.from({ length: n }, (_, i) => `2026-12-${String(5 + i).padStart(2, '0')}`);

test('seven distinct nights of valid rows pass; six do not', () => {
  assert.equal(summarizeShadowRows(days(7).flatMap((d) => [row(d), row(d)])).ok, true);
  const six = summarizeShadowRows(days(6).map((d) => row(d)));
  assert.equal(six.ok, false);
  assert.equal(six.nights, 6);
});

test('many rows on one night are one night', () => {
  const s = summarizeShadowRows(Array.from({ length: 50 }, () => row('2026-12-05')));
  assert.equal(s.nights, 1);
  assert.equal(s.rowsPerNight['2026-12-05'], 50);
});

test('an invalid row is reported but does not block 7 good nights', () => {
  const s = summarizeShadowRows([...days(7).map((d) => row(d)), row('2026-12-12', { runId: '' })]);
  assert.equal(s.invalid, 1);
  assert.equal(s.ok, true);
});

test('a run that crosses UTC midnight is one night', () => {
  const rid = 'recheck-2026-12-05T23-11-54-295Z';
  const s = summarizeShadowRows([row('2026-12-05', { runId: rid }), row('2026-12-06', { runId: rid })]);
  assert.equal(s.nights, 1);
  assert.equal(s.rowsPerNight['2026-12-05'], 2);
});

test('CLI exit codes: 1 under 7 nights, 0 at 7, 2 with no ledger', (t) => {
  const dir = makeTmpDir(t, 'shadow-');
  const run = (file) => spawnSync('node', [path.join(here, 'check-recheck-shadow-rows.js')], { env: { ...process.env, RECHECK_LEDGER_PATH: file }, encoding: 'utf8' }).status;
  const write = (n) => { const f = path.join(dir, `l${n}.jsonl`); fs.writeFileSync(f, days(n).map((d) => JSON.stringify(row(d, { runId: `recheck-${d}T23-00-00-000Z` }))).join('\n') + '\n'); return f; };
  assert.equal(run(write(6)), 1);
  assert.equal(run(write(7)), 0);
  assert.equal(run(path.join(dir, 'missing.jsonl')), 2);
});

test('other events and torn lines are ignored', () => {
  const rows = parseLines(`${JSON.stringify({ ts: '2026-12-05T00:00:00Z', event: 'recheck-route' })}\n{torn\n${JSON.stringify(row('2026-12-06'))}\n`);
  assert.equal(summarizeShadowRows(rows).nights, 1);
  assert.equal(summarizeShadowRows(rows).invalid, 0);
});
