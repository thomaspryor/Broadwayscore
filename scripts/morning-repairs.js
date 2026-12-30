#!/usr/bin/env node
'use strict';
/**
 * morning-repairs.js (BRO-10359): starts the repair jobs in scripts/lib/morning-repairs.js, waits for them (75 min at
 * most, less when the digest is near) and writes what happened to --out for the health check that follows in the same
 * workflow run. Used by the `repairs` job in data-health-check.yml.
 *
 *   node scripts/morning-repairs.js --out=morning-repairs.json [--dry-run]
 *
 * --dry-run reads the runs and prints the plan, starts nothing. Always exits 0: the health check runs either way, and
 * a repair that did not finish is named on its digest row.
 */
const { hasHelpFlag } = require('./lib/cli-help.js');
if (require.main === module && hasHelpFlag(process.argv.slice(2))) {
  console.log(require('fs').readFileSync(__filename, 'utf8').split('*/')[0]);
  process.exit(0);
}
const fs = require('fs');
const M = require('./lib/morning-repairs');

const POLL_MS = 60_000;

/** `io` = { listRuns(workflow), getRun(id), dispatch(workflow, inputs), sleep(ms), now() } */
async function runRepairs(io, { dryRun = false, log = console.log, repairs = M.REPAIRS } = {}) {
  const start = io.now();
  const until = M.waitUntil(start);
  const one = async (r) => {
    try {
      const p = M.plan(r, await io.listRuns(r.workflow), io.now());
      log(`[repairs] ${r.workflow}: ${p.action}${p.url ? ` ${p.url}` : ''}`);
      if (dryRun) return { result: 'not started' };
      if (p.action === 'reuse') return { result: 'recent', url: p.url };
      const finished = async (id) => {
        while (io.now() < until) {
          const run = await io.getRun(id);
          if (run.status === 'completed') return run;
          await io.sleep(POLL_MS);
        }
        return null;
      };
      let id = p.runId;
      if (p.action === 'after' && !(await finished(id))) return { result: 'another run of it was still going' };
      if (p.action !== 'wait') {
        id = null;
        const known = new Set((await io.listRuns(r.workflow)).map((x) => x.id));
        const sent = await io.dispatch(r.workflow, r.inputs);
        if (!sent.ok) return { result: 'could not start', error: String(sent.error).slice(0, 200) };
        while (!id && io.now() < until) { await io.sleep(10_000); const mine = M.ourRun(await io.listRuns(r.workflow), known); id = mine && mine.id; }
      }
      const run = id ? await finished(id) : null;
      if (!run) return { result: 'still running' };
      return { result: run.conclusion === 'success' ? 'success' : String(run.conclusion), url: run.html_url, finishedAt: run.updated_at };
    } catch (e) { return { result: 'could not check', error: String(e.message || e).slice(0, 200) }; }
  };
  const done = await Promise.all(repairs.map(one));
  const report = { startedAt: new Date(start).toISOString(), finishedAt: new Date(io.now()).toISOString(), repairs: Object.fromEntries(repairs.map((r, i) => [r.workflow, done[i]])) };
  for (const [w, r] of Object.entries(report.repairs)) log(`[repairs] ${w}: ${r.result}${r.url ? ` ${r.url}` : ''}${r.error ? ` (${r.error})` : ''}`);
  return report;
}

function realIo() {
  const { fetchGitHubJSON, dispatchWorkflow } = require('./lib/gh-api-client');
  const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  const base = `https://api.github.com/repos/${process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore'}/actions`;
  const get = (path) => fetchGitHubJSON(`${base}/${path}`, { token, caller: 'morning-repairs' });
  // One failed read must not end a 75-minute wait.
  const retry = async (fn) => { for (let i = 0; ; i++) { try { return await fn(); } catch (e) { if (i >= 3) throw e; await new Promise((r) => setTimeout(r, 15_000)); } } };
  return {
    listRuns: async (w) => (await retry(() => get(`workflows/${w}/runs?branch=main&per_page=20`))).workflow_runs || [],
    getRun: (id) => retry(() => get(`runs/${id}`)),
    dispatch: (workflow, inputs) => dispatchWorkflow({ workflow, inputs, token, caller: 'morning-repairs' }),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

module.exports = { runRepairs };

if (require.main === module) {
  const out = (process.argv.find((a) => a.startsWith('--out=')) || '').slice(6);
  runRepairs(realIo(), { dryRun: process.argv.includes('--dry-run') })
    .then((report) => { if (out) fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`); })
    .catch((e) => console.error(`[repairs] ${e.stack || e.message}`));
}
