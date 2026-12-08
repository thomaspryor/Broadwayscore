// Class guard: the orchestrator re-seeds the press-night clock only when no hop is live. A GitHub ghost run (queued with
// zero jobs, never updated) used to count as live forever: one created 2026-12-07T19:16Z held the clock dead. The queued
// and pending queries must drop runs older than 3h. Runs the workflow's own jq filter through real jq on fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wf = fs.readFileSync(path.join(root, '.github/workflows/opening-night-orchestrator.yml'), 'utf8');
const clockLines = wf.split('\n').filter((l) => /gh run list --workflow=press-night-clock\.yml --status (queued|pending)/.test(l));
const FILTER_RE = /--json databaseId,createdAt --jq '(\.\[\] \| select\(\.createdAt > \(now - (\d+) \| todate\)\) \| \.databaseId)'/;

test('queued and pending press-night-clock re-seed queries both drop stale (ghost) runs', () => {
  assert.equal(clockLines.length, 2, 'expected one queued and one pending query');
  for (const l of clockLines) {
    const m = l.match(FILTER_RE);
    assert.ok(m, `missing createdAt age filter: ${l.trim()}`);
    assert.ok(Number(m[2]) >= 3600 && Number(m[2]) <= 6 * 3600, 'cutoff should be 1h to 6h');
  }
});

test('the filter, through real jq, keeps a fresh hop and drops a ghost', () => {
  const filter = clockLines[0].match(FILTER_RE)[1];
  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const runs = [
    { databaseId: 1, createdAt: iso(5 * 60e3) },        // fresh hop: counts
    { databaseId: 2, createdAt: iso(7.5 * 3600e3) },    // ghost 7.5h old: dropped
    { databaseId: 3, createdAt: iso(2.9 * 3600e3) },    // just inside 3h: counts
    { databaseId: 4, createdAt: iso(3.1 * 3600e3) },    // just outside: dropped
  ];
  const out = execFileSync('jq', ['-r', filter], { input: JSON.stringify(runs) }).toString().trim().split('\n').filter(Boolean);
  assert.deepEqual(out, ['1', '3']);
});
