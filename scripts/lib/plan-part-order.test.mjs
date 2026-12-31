// BRO-10225: part b of a split plan ran before part a had pushed, and a rename dropped part a's 13 edits.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { partOrderProblem } = require('./plan-part-order.js');
const { buildPlans } = require('../new-fix-plan.js');
const { buildAddShowPlans } = require('../promote-historical-we.js');
const { cardPlanFiles } = require('./codex-data-fixes.js');
const { MAX_PLAN_ACTIONS } = require('./pending-fix-limits.js');

const { makeTmpDir } = require('./tmpdir-for-tests.js');
const write = (dir, id, plan) => fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(plan));

test('every split part after the first names the part before it', () => {
  const actions = Array.from({ length: MAX_PLAN_ACTIONS * 2 + 1 }, (_, i) => ({ type: 'data-edit', showId: `s${i}` }));
  assert.deepEqual(buildPlans('bro-1', 'x', actions).map((p) => p.plan.afterPlan), [undefined, 'bro-1', 'bro-1-b']);
  const rows = Array.from({ length: MAX_PLAN_ACTIONS + 1 }, (_, i) => ({ id: `s${i}` }));
  assert.deepEqual(buildAddShowPlans('bro-2', '2019-20', rows, () => 'u').map((p) => p.plan.afterPlan), [undefined, 'bro-2']);
});

test('a part runs only once its predecessor finished in CI', (t) => {
  const dir = makeTmpDir(t, 'plan-part-order-');
  const b = { afterPlan: 'bro-1' };
  assert.match(partOrderProblem(b, dir), /cannot be read/);
  for (const status of ['pending', 'validation-failed']) {
    write(dir, 'bro-1', { status });
    assert.match(partOrderProblem(b, dir), /Apply bro-1 first/, status);
  }
  for (const status of ['applied', 'partial', 'rejected', 'superseded']) {
    write(dir, 'bro-1', { status, executedIn: 'ci' });
    assert.equal(partOrderProblem(b, dir), null, status);
  }
  write(dir, 'bro-1', { status: 'applied', executedIn: 'local' });
  assert.match(partOrderProblem(b, dir), /only run locally/);
  assert.match(partOrderProblem({ afterPlan: '../x' }, dir), /not a plan id/);
  assert.equal(partOrderProblem({}, dir), null);
});

test('the executor refuses a part run early and leaves it pending', (t) => {
  const dir = makeTmpDir(t, 'plan-part-order-');
  write(dir, 'bro-1', { status: 'pending' });
  const part = { issueNumber: 'bro-1-b', planId: 'p2', afterPlan: 'bro-1', status: 'pending', plan: { summary: 's', actions: [] } };
  write(dir, 'bro-1-b', part);
  const out = path.join(dir, 'gh-output');
  const r = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', 'execute-approved-fix.js')], {
    encoding: 'utf8',
    env: { ...process.env, PENDING_FIXES_DIR: dir, ISSUE_NUMBER: 'bro-1-b', PLAN_ID: 'p2', EXEC_MODE: 'apply', GITHUB_OUTPUT: out },
  });
  assert.match(r.stderr, /Apply bro-1 first/);
  assert.match(fs.readFileSync(out, 'utf8'), /result=error/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'bro-1-b.json'), 'utf8')).status, 'pending');
});

test('the Codex runner applies parts in order: base, then b, then retries', () => {
  assert.deepEqual(cardPlanFiles(['bro-1-2.json', 'bro-1-c.json', 'bro-1-b.json', 'bro-1.json', 'bro-1-2-b.json'], 'BRO-1'),
    ['bro-1.json', 'bro-1-b.json', 'bro-1-c.json', 'bro-1-2.json', 'bro-1-2-b.json']);
});

test('the Codex runner leaves a failed attempt\'s later part and applies the retry', async () => {
  const DF = require('./codex-data-fixes.js');
  const main = {
    'bro-9.json': { planId: 'a', status: 'validation-failed', plan: { actions: [{ type: 'data-edit' }] } },
    'bro-9-b.json': { planId: 'b', status: 'pending', afterPlan: 'bro-9', plan: { actions: [{ type: 'data-edit' }] } },
    'bro-9-2.json': { planId: 'c', status: 'pending', plan: { actions: [{ type: 'data-edit' }] } },
  };
  const applied = [];
  let ran = false;
  const io = {
    log: () => {},
    git: (a) => {
      if (a[0] === 'fetch') return '';
      if (a[0] === 'ls-tree') return Object.keys(main).map((f) => `data/pending-fixes/${f}`).join('\n');
      if (a[0] === 'log') return a.includes('--author=Codex runner') ? 'data/pending-fixes/bro-9-2.json' : `github-actions[bot]\tfix(data): Execute approved fix for #bro-9-2`;
      if (a[0] === 'show') return JSON.stringify(main[a[1].split('/').pop()]);
      throw new Error(`unexpected git ${a.join(' ')}`);
    },
    dispatch: async (a) => {
      if (a[0] === 'execute-approved-fix.yml') {
        const id = a.find((x) => x.startsWith('issue_number=')).split('=')[1];
        applied.push(id);
        main[`${id}.json`] = { ...main[`${id}.json`], status: 'applied', executedIn: 'ci', results: [] };
        ran = true;
      }
      return { code: 0, out: '' };
    },
  };
  const res = await DF.applyCardFixPlans('BRO-9', io);
  assert.deepEqual(applied, ['bro-9-2'], JSON.stringify(res));
  assert.equal(ran, true);
});
