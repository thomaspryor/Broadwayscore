// BRO-10315 class guard: "UGC tests are red on main" was filed 4 times in 30 days
// (13 red runs: 8 stale pictures after an approved screen change, 2 build out of
// memory, 3 racing spec) because test-ugc.yml only runs AFTER a change is on
// main. land.yml's `ugc-local` job runs the same suites before landing; this
// fails if that job stops covering test-ugc.yml, or stops being able to refuse.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, cpSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import yaml from 'js-yaml';

const require = createRequire(import.meta.url);
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const gate = require(join(root, 'scripts/lib/ugc-land-gate.js'));
const ugcText = readFileSync(join(root, '.github/workflows/test-ugc.yml'), 'utf8');
const ugc = yaml.load(ugcText);
const land = yaml.load(readFileSync(join(root, '.github/workflows/land.yml'), 'utf8'));
const job = land.jobs['ugc-local'];
const runStep = job?.steps.find((s) => s.id === 'run');

const testJobs = Object.entries(ugc.jobs).filter(([, j]) => j.steps.some((s) => /playwright test\b/.test(s.run || '')));

test('every test job in test-ugc.yml is a ugc-local matrix suite, with all its specs', () => {
  assert.deepEqual(testJobs.map(([id]) => id).sort(), Object.values(gate.SUITES).sort(),
    'a new test-ugc.yml job needs a suite in scripts/lib/ugc-land-gate.js and land.yml');
  assert.deepEqual(job.strategy.matrix.include.map((m) => m.suite).sort(), Object.keys(gate.SUITES).sort());
  for (const [suite, id] of Object.entries(gate.SUITES)) {
    const inYml = ugc.jobs[id].steps.flatMap((s) => (s.run || '').match(/tests\/e2e\/[\w.-]+\.spec\.ts/g) || []);
    assert.deepEqual(gate.suiteSpecs(suite, ugcText), inYml);
  }
  // land-e2e-local.sh runs chromium only; a job that adds a project must teach it.
  for (const [, j] of testJobs) {
    for (const s of j.steps.filter((x) => /playwright test\b/.test(x.run || ''))) assert.deepEqual(s.run.match(/--project=\S+/g), ['--project=chromium']);
  }
  assert.throws(() => gate.suiteSpecs('visual', 'jobs:\n  other:\n'), /no specs found/);
});

test('ugc-local builds and tests with the same env as test-ugc.yml', () => {
  const resolve = (v, m) => String(v).replace('${{ matrix.supabase_url }}', m.supabase_url).replace('${{ matrix.supabase_key }}', m.supabase_key);
  for (const m of job.strategy.matrix.include) {
    for (const step of ugc.jobs[gate.SUITES[m.suite]].steps.filter((s) => /npm run build|playwright test\b/.test(s.run || ''))) {
      for (const [k, v] of Object.entries(step.env || {})) {
        // Set by land-e2e-local.sh itself (its own port, the same Sanity defaults, heavy prebuild off).
        if (['TEST_BASE_URL', 'SKIP_HEAVY_PREBUILD', 'NEXT_PUBLIC_SANITY_DATASET', 'NEXT_PUBLIC_SANITY_PROJECT_ID'].includes(k)) continue;
        const key = k === 'NEXT_PUBLIC_FEATURES' ? 'E2E_LOCAL_FEATURES' : k;
        assert.equal(resolve(runStep.env[key], m), String(v), `${m.suite}: ${k} differs from test-ugc.yml`);
      }
    }
  }
  const uses = job.steps.map((s) => s.uses || '');
  for (const a of ['checkout-core-data', 'checkout-review-texts', 'setup-playwright']) assert.ok(uses.some((u) => u.endsWith(a)), `missing ${a}`);
});

test('the Land job waits for ugc-local and refuses once armed', () => {
  assert.ok(land.jobs.land.needs.includes('ugc-local'));
  const step = land.jobs.land.steps.find((s) => s.id === 'ugc_gate');
  assert.equal(step.if, "needs.dispatch-guard.outputs.ugc_armed == 'true' && needs.ugc-local.result != 'success'");
  assert.match(step.run, /exit 1\s*$/);
  // A step failure nobody hears about is how BRO-9872 sat red.
  const alert = land.jobs.land.steps.find((s) => s.name === 'Alert — landing refused');
  assert.match(alert.if, /steps\.ugc_gate\.outcome == 'failure'/);
  assert.equal(job['continue-on-error'], "${{ needs.dispatch-guard.outputs.ugc_armed != 'true' }}");
  // land-timing-report.js reads the refusal's cause from this shape.
  const { causeFromMessage } = require(join(root, 'scripts/lib/land-timing-report.js'));
  assert.equal(causeFromMessage(/MSG="([^"]*)"/.exec(step.run)[1].replace(/\$BRANCH/g, 'land/x')), 'landing refused: ugc-local');
});

// A renamed or dropped wire here leaves every run green and the gate never on.
test('the arm and relevance wiring is connected end to end', () => {
  const guard = land.jobs['dispatch-guard'];
  assert.equal(guard.outputs.ugc_armed, '${{ steps.shard.outputs.ugc_armed }}');
  assert.equal(guard.steps.find((s) => s.id === 'shard').env.LAND_UGC_BLOCKING_DISABLED, '${{ vars.LAND_UGC_BLOCKING_DISABLED }}');
  assert.equal(runStep.env.UGC_ARMED, '${{ needs.dispatch-guard.outputs.ugc_armed }}');
  assert.match(runStep.run, /\[ "\$UGC_ARMED" = "true" \]; then exit "\$rc"/);
  const rebase = job.steps.find((s) => s.id === 'rebase');
  assert.match(rebase.run, /ugc-land-gate\.js relevant \| tee -a "\$GITHUB_OUTPUT"/);
  assert.equal(runStep.env.STARTED, '${{ steps.rebase.outputs.started }}');
  assert.match(rebase.run, /echo "started=\$\(date \+%s\)" >> "\$GITHUB_OUTPUT"/);
  const after = job.steps.slice(job.steps.indexOf(rebase) + 1);
  assert.equal(after.length, 7);
  for (const s of after) assert.match(s.if, /^steps\.rebase\.outputs\.relevant == 'true'( && !cancelled\(\))?$/, s.name);
  const out = execFileSync('node', ['scripts/lib/ugc-land-gate.js', 'relevant'], { cwd: root, input: 'package.json\n', encoding: 'utf8' });
  assert.equal(out, 'relevant=true\n');
});

test('the kill switch skips the job, and Land does not require it to have run', () => {
  assert.equal(job.if, "${{ vars.LAND_UGC_BLOCKING_DISABLED != 'true' }}");
  assert.match(land.jobs.land.if, /!cancelled\(\)/);
  assert.ok(!land.jobs.land.if.includes('ugc-local'));
});

test('the job timeout cannot be reached: step limits add up to less', () => {
  for (const s of job.steps) assert.ok(s['timeout-minutes'] > 0, `${s.name} has no timeout-minutes`);
  const sum = job.steps.reduce((n, s) => n + s['timeout-minutes'], 0);
  assert.ok(sum < job['timeout-minutes'], `${sum} >= ${job['timeout-minutes']}`);
});

test('a slow run ends green with a warning while advisory, and fails once armed', () => {
  const run = (armed) => {
    const dir = mkdtempSync(join(tmpdir(), 'ugc-slow-'));
    const r = spawnSync('bash', ['-e', '-c', `timeout() { return 124; }\n${runStep.run}`], {
      env: { ...process.env, UGC_ARMED: armed, STARTED: '0', UGC_SUITE: 'visual', LAND_UGC_ARM_DATE: 'x', RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary') },
      encoding: 'utf8',
    });
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    return r;
  };
  const advisory = run('false');
  assert.equal(advisory.status, 0, advisory.stderr);
  assert.match(advisory.stdout, /::warning::UGC visual tests did not finish/);
  assert.equal(run('true').status, 124);
});

test('the arm switch is off before the date, on from it, and off with the kill switch', () => {
  const src = land.jobs['dispatch-guard'].steps.find((s) => s.id === 'shard').run;
  const snippet = src.split('\n').filter((l) => /UGC_ARMED=|ugc_armed=/.test(l)).join('\n');
  const armed = (today, disabled = '') => {
    const out = join(mkdtempSync(join(tmpdir(), 'ugc-arm-')), 'out');
    execFileSync('bash', ['-c', `date() { echo ${today}; }\n${snippet}`], {
      env: { ...process.env, GITHUB_OUTPUT: out, LAND_UGC_ARM_DATE: land.env.LAND_UGC_ARM_DATE, LAND_UGC_BLOCKING_DISABLED: disabled },
    });
    const value = readFileSync(out, 'utf8').trim();
    rmSync(dirname(out), { recursive: true, force: true, maxRetries: 5 });
    return value;
  };
  assert.equal(armed('2026-12-30'), 'ugc_armed=false');
  assert.equal(armed('2026-12-31'), 'ugc_armed=true');
  assert.equal(armed('2027-03-01', 'true'), 'ugc_armed=false');
});

// Files changed by the landings that turned main red (git compare of the last
// green run's sha against the first red one). Each must be tested before land.
test('replay: every past culprit landing is relevant; a data-only landing is not', () => {
  const culprits = {
    'BRO-9185 sign-in box redesign': ['src/components/auth/SignInModal.tsx', 'src/app/my-shows/MyShowsClient.tsx'],
    'BRO-9572 build out of memory': ['src/lib/data-commercial.ts'],
    'BRO-10245 trip planner row': ['src/app/my-shows/MyShowsClient.tsx', 'src/components/ui/Toast.tsx'],
    'BRO-10245 racing spec': ['src/components/user/PlanSheet.tsx', 'tests/e2e/edge-case-explorer.spec.ts'],
  };
  for (const [name, files] of Object.entries(culprits)) assert.equal(gate.relevant(files, ugcText), true, name);
  assert.equal(gate.relevant(['data/pending-fixes/bro-9873.json', 'scripts/lib/sibling-production-cast.js'], ugcText), false);
  assert.equal(gate.relevant(['.github/workflows/land.yml'], ugcText), true);
});

test('every site input is relevant, by the same list as e2e-local', () => {
  const rebase = land.jobs['e2e-local'].steps.find((s) => s.id === 'rebase').run;
  assert.equal(gate.SITE_RE.source.replaceAll('\\/', '/'), /grep -qE '([^']+)'/.exec(rebase)[1]);
  for (const f of ['package.json', 'package-lock.json', 'next.config.js', 'tailwind.config.ts', 'public/logo.svg', 'scripts/prebuild.sh']) {
    assert.equal(gate.relevant([f], ugcText), true, f);
  }
});

test('refreshing pictures on a branch pushes to that branch, never to main', () => {
  const commit = ugc.jobs['ugc-tests'].steps.find((s) => s.name === 'Commit updated snapshots').run;
  assert.match(commit, /push-with-retry\.sh 7 "\$GITHUB_REF_NAME"/);
});

// Runs the real land-ugc-local.sh and land-gate-delta.js in a scratch repo; only
// the build+Playwright runner is faked. `red` = failing test lines per tree.
function judge({ branch = [], base = [], report }) {
  const dir = mkdtempSync(join(tmpdir(), 'ugc-land-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  mkdirSync(join(repo, '.github/workflows'), { recursive: true });
  cpSync(join(root, 'scripts/lib'), join(repo, 'scripts/lib'), { recursive: true, filter: (f) => !/\.test\.[cm]?js$/.test(f) });
  cpSync(join(root, '.github/workflows/test-ugc.yml'), join(repo, '.github/workflows/test-ugc.yml'));
  const line = (t) => `::error::e2e-local gate failed: ${t} (exit 1)`;
  writeFileSync(join(dir, 'branch.log'), branch.map(line).join('\n') + '\n');
  writeFileSync(join(dir, 'base.log'), base.map(line).join('\n') + '\n');
  // What Playwright's JSON reporter writes; a build failure leaves none.
  const failed = { errors: [], suites: [{ specs: [{ tests: [{ status: 'unexpected', results: [{ status: 'failed' }] }] }] }] };
  if (!branch.includes('next build')) writeFileSync(join(dir, 'branch.json'), JSON.stringify({ ...failed, ...report }));
  writeFileSync(join(repo, 'scripts/lib/land-e2e-local.sh'), `mkdir -p "$1"; side=$(cat side)
cp "${dir}/$side.log" "$1/e2e-local.log"
cp "${dir}/$side.json" "$1/e2e-local.json" 2>/dev/null || true
grep -q '::error::' "$1/e2e-local.log" && rc=1 || rc=0
echo $rc > "$1/e2e-local.exit"
echo '{"gates":["e2e-local"],"sha":"x","root":"${repo}","wallMs":1}' > "$1/meta.json"
`);
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q');
  const commit = (side) => { writeFileSync(join(repo, 'side'), side); git('add', '-A'); git('commit', '-qm', side); return git('rev-parse', 'HEAD'); };
  const baseSha = commit('base');
  commit('branch');
  const env = { ...process.env, UGC_SUITE: 'visual', BASE: baseSha, GITHUB_STEP_SUMMARY: '', LAND_STRICT_GATES: '', DEPS_CHANGED: 'false' };
  const r = spawnSync('bash', ['scripts/lib/land-ugc-local.sh', join(dir, 'out')], { cwd: repo, env, encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  return { status: r.status, text: r.stdout + r.stderr };
}

test('replay: a stale picture or a userAccounts build failure on the branch alone is refused', () => {
  for (const failure of [
    'ugc-visual-regression.spec.ts > UGC Visual Regression > sign-in modal — rating context', // BRO-9185
    'next build', // BRO-9572
    'ugc-visual-baselines.spec.ts > UGC Visual Baselines — mobile (390px) > watchlist grid view', // BRO-10245
  ]) {
    const r = judge({ branch: [failure] });
    assert.equal(r.status, 1, `${failure}\n${r.text}`);
  }
});

test('a green branch passes, and a test already red on main does not block', () => {
  const t = 'ugc-visual-baselines.spec.ts > watchlist list view';
  assert.equal(judge({}).status, 0);
  const r = judge({ branch: [t], base: [t] });
  assert.equal(r.status, 0, r.text);
  // A build that fails on both sides proves nothing: still refused.
  assert.equal(judge({ branch: ['next build'], base: ['next build'] }).status, 1);
});

test('a run with errors outside the tests is refused even when main has the same red test', () => {
  const t = 'ugc-visual-baselines.spec.ts > watchlist list view';
  const r = judge({ branch: [t], base: [t], report: { errors: [{ message: 'worker process exited unexpectedly' }] } });
  assert.equal(r.status, 1, r.text);
  assert.match(r.text, /run is incomplete/);
  assert.equal(gate.incompleteRun({ errors: [], suites: [{ specs: [{ tests: [{ status: 'unexpected', results: [{ status: 'interrupted' }] }] }] }] }), 'the run was interrupted');
  assert.equal(gate.incompleteRun({ errors: [], suites: [] }), 'the run is red but no test failed');
  assert.equal(gate.incompleteRun(null), 'no readable Playwright report');
});
