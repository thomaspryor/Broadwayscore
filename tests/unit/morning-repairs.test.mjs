// BRO-10359: repair jobs run before the daily health check, so the digest lists what a repair could not fix.
// Tests the real modules via require().
import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const M = require('../../scripts/lib/morning-repairs');
const { runRepairs } = require('../../scripts/morning-repairs');
const read = (p) => fs.readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

const T0 = Date.parse('2026-12-31T09:10:00Z');
const iso = (t) => new Date(t).toISOString();
const MIN = 60_000;

/** A fake GitHub: a dispatched run finishes `takes` minutes later with `conclusion`. */
function fakeIo({ start = T0, existing = {}, takes = 20, conclusion = 'success', dispatchOk = true } = {}) {
  let now = start; let nextId = 1000;
  const runs = Object.fromEntries(M.REPAIRS.map((r) => [r.workflow, (existing[r.workflow] || []).map((x) => ({ html_url: 'u', event: 'schedule', ...x }))]));
  const sent = [];
  const fresh = (r) => (r.endsAt && now >= r.endsAt ? { ...r, status: 'completed', conclusion, updated_at: iso(r.endsAt) } : r);
  return {
    sent, now: () => now,
    sleep: async (ms) => { now += ms; },
    listRuns: async (w) => runs[w].map(fresh),
    getRun: async (id) => fresh(Object.values(runs).flat().find((r) => r.id === id)),
    dispatch: async (w, inputs) => {
      sent.push([w, inputs]);
      if (!dispatchOk) return { ok: false, error: '403' };
      runs[w].push({ id: nextId++, event: 'workflow_dispatch', status: 'in_progress', conclusion: null, created_at: iso(now + 1000), updated_at: iso(now + 1000), html_url: 'u', endsAt: now + takes * MIN });
      return { ok: true };
    },
  };
}
const quiet = { log: () => {} };
const row = (name, message = '3 rows.') => ({ name, status: 'warn', message });
const STAR = 'Quality: star-vs-score mismatch';

describe('repairs before the health check', () => {
  it('starts every repair with its inputs and waits for all of them', async () => {
    const io = fakeIo();
    const rep = await runRepairs(io, quiet);
    assert.deepEqual(io.sent.map(([w]) => w).sort(), M.REPAIRS.map((r) => r.workflow).sort());
    assert.deepEqual(io.sent.find(([w]) => w === 'backfill-cast.yml')[1], { open_only: 'true' });
    assert.deepEqual(io.sent.find(([w]) => w === 'coverage-adversarial-probe.yml')[1], { reverify: 'true' });
    for (const r of Object.values(rep.repairs)) assert.equal(r.result, 'success');
  });

  it('a run already going does not count for a repair that needs its own inputs: ours starts when it ends', async () => {
    const io = fakeIo({ existing: { 'backfill-cast.yml': [{ id: 7, event: 'workflow_dispatch', status: 'in_progress', created_at: iso(T0 - MIN), updated_at: iso(T0), endsAt: T0 + 10 * MIN }] } });
    const rep = await runRepairs(io, quiet);
    assert.ok(io.sent.some(([w]) => w === 'backfill-cast.yml'));
    assert.equal(rep.repairs['backfill-cast.yml'].result, 'success');
    assert.ok(Date.parse(rep.repairs['backfill-cast.yml'].finishedAt) >= T0 + 30 * MIN, 'ours, not the one-show run');
  });

  it('does not start a job that just succeeded', async () => {
    const io = fakeIo({ existing: { 'enrich-reviews.yml': [{ id: 1, status: 'completed', conclusion: 'success', created_at: iso(T0 - 40 * MIN), updated_at: iso(T0 - 5 * MIN) }] } });
    const rep = await runRepairs(io, quiet);
    assert.ok(!io.sent.some(([w]) => w === 'enrich-reviews.yml'));
    assert.equal(rep.repairs['enrich-reviews.yml'].result, 'recent');
  });

  it('starts a new one when the last started over 45 min ago: reviews changed since are not in it', async () => {
    // Dec 31 2026: a repair ran 08:30 to 09:08, reviews changed at 09:29, and the check at 09:34 reused the repair.
    const io = fakeIo({ existing: { 'enrich-reviews.yml': [{ id: 1, status: 'completed', conclusion: 'success', created_at: iso(T0 - 64 * MIN), updated_at: iso(T0 - 26 * MIN) }] } });
    await runRepairs(io, quiet);
    assert.ok(io.sent.some(([w]) => w === 'enrich-reviews.yml'));
  });

  it('waits for a run already going when the repair takes no inputs', async () => {
    const io = fakeIo({ existing: { 'enrich-reviews.yml': [{ id: 2, status: 'in_progress', created_at: iso(T0 - 5 * MIN), updated_at: iso(T0), endsAt: T0 + 10 * MIN }] } });
    const rep = await runRepairs(io, quiet);
    assert.ok(!io.sent.some(([w]) => w === 'enrich-reviews.yml'));
    assert.equal(rep.repairs['enrich-reviews.yml'].result, 'success');
  });

  it('never holds the digest: stops at 75 min, at 10:45 UTC, or at once when it starts late', async () => {
    assert.equal(M.waitUntil(T0), T0 + 75 * MIN);
    assert.equal(iso(M.waitUntil(Date.parse('2026-12-31T10:00:00Z'))), '2026-12-31T10:45:00.000Z');
    const late = Date.parse('2026-12-31T11:10:00Z');
    assert.equal(M.waitUntil(late), late);
    const io = fakeIo({ takes: 300 });
    const rep = await runRepairs(io, quiet);
    assert.ok(io.now() <= T0 + 77 * MIN);
    assert.equal(rep.repairs['enrich-reviews.yml'].result, 'still running');
  });

  it('a row says what the repair did, only on rows a repair covers', async () => {
    const say = async (opts) => { const rep = await runRepairs(fakeIo(opts), quiet); return M.annotate([row(STAR), row('Data: approved-fix drift'), { ...row(STAR), status: 'pass' }], rep).map((r) => r.message); };
    assert.deepEqual(await say({}), ['3 rows. The automatic repair ran this morning and this is still listed.', '3 rows.', '3 rows.']);
    assert.match((await say({ conclusion: 'failure' }))[0], /did not finish this morning \(failure\)/);
    assert.match((await say({ conclusion: 'cancelled' }))[0], /\(cancelled\)/);
    assert.match((await say({ dispatchOk: false }))[0], /\(could not start\)/);
    assert.equal(M.annotate([row(STAR)], null)[0].message, '3 rows.', 'no report, no claim');
  });
});

describe('repairs wiring', () => {
  it('every repair can be dispatched with its inputs, outside shared concurrency groups, and its rows exist', () => {
    const check = read('scripts/health-check.js');
    for (const r of M.REPAIRS) {
      const y = read(`.github/workflows/${r.workflow}`);
      assert.match(y, /^\s+workflow_dispatch:/m, r.workflow);
      for (const k of Object.keys(r.inputs)) assert.match(y, new RegExp(`^      ${k}:`, 'm'), `${r.workflow} has no input ${k}`);
      assert.doesNotMatch(y, /^\s+group: shows-json-writer/m, `${r.workflow}: a dispatch could cancel another job's pending run`);
      for (const n of r.rows) assert.ok(check.includes(n), `${n} is not a health-check row`);
    }
  });

  it('the health check waits for the repairs, reads main as it is after them, and runs even when they fail', () => {
    const y = read('.github/workflows/data-health-check.yml');
    const job = y.slice(y.indexOf('\n  health-check:'));
    assert.match(job, /needs: repairs/);
    assert.match(job, /if: \$\{\{ !cancelled\(\) \}\}/);
    assert.match(job.slice(0, job.indexOf('Checkout core data')), /ref: main/);
    assert.match(job, /MORNING_REPAIRS_REPORT:/);
    const probe = read('.github/workflows/coverage-adversarial-probe.yml');
    assert.match(probe, /PROBE_REVERIFY: \$\{\{ inputs\.reverify/);
  });
});
