// BRO-8908: the digest and the pager wake on every finished Test Suite / Deploy to Vercel run, ~150 times a day.
// Each wake used to take a runner just to find the clock outside its window. A job-level `if:` on the waking
// run's updated_at now skips them with no runner. The prefilter must NEVER skip a wake the real gate would act on,
// so this test evaluates the workflow's actual `if:` line against every 5-minute wake time across a summer and a
// winter day and compares with the real gates (scripts/lib/digest-enable-gate.js, digest-pager-gate.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const { decideScheduledSend } = require('../../scripts/lib/digest-enable-gate.js');
const { decidePagerWake } = require('../../scripts/lib/digest-pager-gate.js');

function jobIf(file, job) {
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows', file), 'utf8');
  const jobsAt = wf.indexOf('\njobs:\n');
  const body = wf.slice(wf.indexOf(`\n  ${job}:\n`, jobsAt) + 1);
  const header = body.slice(0, body.indexOf('    steps:'));
  const m = header.match(/^ {4}if: (.*)$/m);
  assert.ok(m, `${file}: job ${job} needs a job-level if:`);
  assert.ok(header.indexOf(m[0]) < header.indexOf('runs-on:'), 'the job-level if: sits before runs-on');
  if (/^>-?$/.test(m[1].trim())) { // folded scalar: the expression continues on the more-indented lines below
    const rest = header.slice(header.indexOf(m[0]) + m[0].length + 1).split('\n');
    const lines = [];
    for (const l of rest) { if (/^ {6}\S/.test(l)) lines.push(l.trim()); else break; }
    return lines.join(' ');
  }
  return m[1];
}

// Just enough of the Actions expression language for these two lines. ONLY real Actions functions are defined here, so an
// invented one (Codex caught `substr`, which Actions does not have and which makes GitHub reject the whole workflow) throws.
function evaluator(expr) {
  const js = expr
    .replace(/github\.event_name/g, 'EN')
    .replace(/github\.event\.workflow_run\.updated_at/g, 'UP');
  const fn = new Function('EN', 'UP', 'contains', `return (${js});`);
  return (eventName, updatedAt) => fn(eventName, updatedAt, (a, x) => String(a).toLowerCase().includes(String(x).toLowerCase()));
}
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, 'Z');

const DAYS = [Date.parse('2026-07-15T00:00:00Z'), Date.parse('2026-12-07T00:00:00Z'), Date.parse('2027-03-14T00:00:00Z'), Date.parse('2026-11-01T00:00:00Z')];

for (const [file, job, label, gate] of [
  ['morning-digest-action.yml', 'digest', 'digest', (now) => decideScheduledSend({ now, enableFrom: '2020-01-01' }).go],
  ['check-morning-digest-sent.yml', 'check', 'pager', (now) => decidePagerWake({ now, event: 'workflow_run' }).go],
]) {
  const run = evaluator(jobIf(file, job));

  test(`${label}: never skips a wake its real gate would act on (both DST offsets, 90 min wake delay)`, () => {
    let acted = 0;
    for (const day of DAYS) {
      for (let t = day; t < day + 36 * 3600e3; t += 5 * 60e3) {
        if (!gate(new Date(t))) continue;
        acted += 1;
        // the waking run ended up to 90 minutes before this wake started
        for (const delayMin of [0, 5, 30, 90]) {
          assert.equal(run('workflow_run', iso(t - delayMin * 60e3)), true, `${label} wake at ${iso(t)} (run ended ${delayMin} min earlier) must run`);
        }
      }
    }
    assert.ok(acted > 50, 'the real gate acted on a plausible number of wake times');
  });

  test(`${label}: skips most wakes outside its window (the point of the prefilter)`, () => {
    let skipped = 0;
    for (let h = 0; h < 24; h += 1) if (!run('workflow_run', `2026-12-07T${String(h).padStart(2, '0')}:20:00Z`)) skipped += 1;
    assert.ok(skipped >= 9, `${label} skips at least 9 of 24 hours, got ${skipped}`);
  });

  test(`${label}: schedule and dispatch always run, and a payload with no updated_at runs rather than skips`, () => {
    for (const ev of ['schedule', 'workflow_dispatch']) assert.equal(run(ev, ''), true);
    assert.equal(run('workflow_run', ''), true);
  });
}

// Class guard: every function used in a workflow `if:` must be a real Actions function. Actions rejects the whole workflow
// file for an unknown one (BRO-8908: `substr` slipped through a hand-rolled test evaluator once).
const ACTIONS_FUNCTIONS = new Set(['contains', 'startsWith', 'endsWith', 'format', 'join', 'toJSON', 'fromJSON', 'hashFiles', 'success', 'failure', 'always', 'cancelled']);
test('every function in every workflow if: expression is a real GitHub Actions function', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const bad = [];
  for (const f of fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x))) {
    fs.readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i, arr) => {
      const m = line.match(/^\s*(?:-\s+)?if:\s*(.*)$/);
      if (!m) return;
      const ind = line.match(/^\s*/)[0].length;
      const cont = [];
      if (/^>-?$/.test(m[1].trim())) for (const l of arr.slice(i + 1)) { if (l.match(/^\s*/)[0].length <= ind || /^\s*[A-Za-z_-]+:(\s|$)/.test(l)) break; cont.push(l.trim()); }
      const folded = cont.join(' ');
      const expr = (folded || m[1]).replace(/'(?:[^']|'')*'/g, "''").replace(/\s+#.*$/, ''); // drop string literals and a trailing YAML comment
      for (const fn of expr.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g)) if (!ACTIONS_FUNCTIONS.has(fn[1])) bad.push(`${f}:${i + 1} ${fn[1]}()`);
    });
  }
  assert.deepEqual(bad, []);
});
