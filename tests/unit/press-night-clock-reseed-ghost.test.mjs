// Class guard: the orchestrator re-seeds the press-night clock only when no hop is live. A GitHub ghost run (queued with
// zero jobs, never updated) used to count as live forever (one created 2026-12-07T19:16Z held the clock dead).
// BRO-8967: queued and pending hops now go through the shared ghost-aware helper (old AND zero jobs), not a local jq filter.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const wf = fs.readFileSync(path.join(root, '.github/workflows/opening-night-orchestrator.yml'), 'utf8');

test('queued and pending press-night-clock hops go through the ghost-aware helper, fail-closed', () => {
  assert.match(wf, /rebuild-in-flight\.js --workflow=press-night-clock\.yml --statuses=queued,pending --list=databaseId --fail-closed=true/);
  assert.doesNotMatch(wf, /gh run list --workflow=press-night-clock\.yml --status (queued|pending)/);
});
