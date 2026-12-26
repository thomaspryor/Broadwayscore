// BRO-8967 class guard. GitHub "ghost" runs (queued, zero jobs, never updated) count as live in every
// "skip, already active" check that lists runs by --status queued/pending/waiting, so one ghost can block a
// workflow's dispatch forever. Two parts: (1) the helper drops a ghost only when old AND jobless,
// (2) no workflow lists runs by those statuses except through the helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const { filterGhostRuns, fetchLiveWorkflowRuns, ghostCandidates } = require('../../scripts/lib/rebuild-in-flight.js');

const NOW = Date.parse('2026-12-08T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60000).toISOString();

test('filterGhostRuns: only old AND zero-job runs are ghosts', () => {
  const runs = [
    { id: 1, created_at: ago(5) },     // fresh, no job info: live
    { id: 2, created_at: ago(500) },   // old, zero jobs: ghost
    { id: 3, created_at: ago(500) },   // old, has jobs: live (concurrency-held, not a ghost)
    { id: 4, created_at: ago(500) },   // old, jobs lookup failed: live (skip-safe)
    { id: 5, created_at: ago(10) },    // fresh with zero jobs (just queued): live
  ];
  const { live, ghosts } = filterGhostRuns(runs, { 2: 0, 3: 2, 5: 0 }, 180, NOW);
  assert.deepEqual(ghosts.map((r) => r.id), [2]);
  assert.deepEqual(live.map((r) => r.id), [1, 3, 4, 5]);
});

test('fetchLiveWorkflowRuns: ghost dropped, jobs error keeps the run, list error throws', async () => {
  const runs = [{ id: 10, created_at: ago(600) }, { id: 11, created_at: ago(600) }, { id: 12, created_at: ago(1) }];
  let inProgress = 0;
  const mk = (jobsFor) => async (url) => {
    if (url.includes('/jobs')) {
      const id = Number(url.match(/runs\/(\d+)\/jobs/)[1]);
      return jobsFor(id);
    }
    if (url.includes('status=in_progress')) return { ok: true, json: async () => ({ total_count: inProgress, workflow_runs: inProgress ? [{}] : [] }) };
    return { ok: true, json: async () => ({ workflow_runs: url.includes('status=queued') ? runs : [] }) };
  };
  const fetchImpl = mk((id) => (id === 10 ? { ok: true, json: async () => ({ total_count: 0 }) } : { ok: false, status: 500 }));
  const live = await fetchLiveWorkflowRuns({ repo: 'o/r', token: 't', workflow: 'x.yml', statuses: ['queued', 'waiting'], maxAgeMin: 180, now: NOW, fetchImpl });
  assert.deepEqual(live.map((r) => r.id).sort(), [11, 12]);
  inProgress = 1; // an in_progress run may be holding the queue: nothing is dropped
  const held = await fetchLiveWorkflowRuns({ repo: 'o/r', token: 't', workflow: 'x.yml', statuses: ['queued', 'waiting'], maxAgeMin: 180, now: NOW, fetchImpl });
  assert.deepEqual(held.map((r) => r.id).sort(), [10, 11, 12]);
  inProgress = 0;
  await assert.rejects(fetchLiveWorkflowRuns({ repo: 'o/r', token: 't', workflow: 'x.yml', statuses: ['queued'], maxAgeMin: 180, now: NOW, fetchImpl: async () => ({ ok: false, status: 502 }) }));
});

// Part 2: no workflow may list runs by queued/pending/waiting except through the helper.
// Escape hatch for a site that is genuinely not an "already active" check: put `# ghost-ok: <reason>` on the line or the one above.
test('no workflow lists runs by queued/pending/waiting outside the ghost-aware helper', () => {
  const dir = path.join(root, '.github/workflows');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n');
    lines.forEach((l, i) => {
      // Literal statuses (=, space, quoted) and the loop-variable form `for ST in in_progress queued pending`.
      const literal = /gh run list/.test(l) && /--status[= ]\s*"?(queued|pending|waiting)\b/.test(l);
      const loop = /for \w+ in\b.*\b(queued|pending|waiting)\b/.test(l) && /status/i.test(lines.slice(i, i + 3).join(' ')) && /gh run list/.test(lines.slice(i, i + 3).join(' '));
      if (!literal && !loop) return;
      if (/ghost-ok:/.test(l) || /ghost-ok:/.test(lines[i - 1] || '')) return;
      bad.push(`${f}:${i + 1}: ${l.trim().slice(0, 120)}`);
    });
  }
  assert.deepEqual(bad, [], `route these through scripts/lib/rebuild-in-flight.js --workflow=... --max-age-min=...:\n${bad.join('\n')}`);
});

test('ghostCandidates skips a workflow that has an in_progress run', () => {
  const run = (id, status, file) => ({ id, status, path: `.github/workflows/${file}`, created_at: ago(500) });
  const payloads = [{ workflow_runs: [run(1, 'in_progress', 'a.yml')] }, { workflow_runs: [run(2, 'queued', 'a.yml'), run(3, 'queued', 'b.yml')] }];
  assert.deepEqual(ghostCandidates(payloads, ['a.yml', 'b.yml'], 180, NOW).map((r) => r.id), [3]);
});
