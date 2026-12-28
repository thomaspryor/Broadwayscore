// Tests for scripts/publish-show-refresh.ts (BRO-8214). Runs under tsx
// (tests/unit-test-manifest-tsx.txt). The planner is tested in
// scripts/lib/show-refresh/publish-plan.test.mjs; the real-data dry-run is the A6 replay.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import './lib/show-refresh/revalidate-queue.test.mjs'; // BRO-8410: so the card's VERIFY line exercises the queue
import { parseArgs, readFlagged, loadManifest, main, codeMatchOf, rebuildStepAllowed, sliceCodeClosure, SLICE_ENTRY_POINTS, CLOSURE_ALWAYS, DEFAULT_MANIFEST_URL } from './publish-show-refresh.ts';

import tmpLib from './lib/tmpdir-for-tests.js';
const tmp = (t) => tmpLib.makeTmpDir(t, 'publish-show-refresh-');
const quiet = async (fn) => {
  const { log, error } = console;
  console.log = () => {}; console.error = () => {};
  try { return await fn(); } finally { console.log = log; console.error = error; }
};

test('parseArgs: dry-run by default, the workflow flags, and typos refused', () => {
  const d = parseArgs([]);
  assert.equal(d.mode, 'dry-run');
  assert.equal(d.manifest, DEFAULT_MANIFEST_URL);
  assert.equal(d.parity, false);
  assert.equal(d.cap, 40);
  const a = parseArgs(['--dry-run', '--report=/r.json', '--manifest=m.json', '--flagged-file=f', '--rebuild-step', '--parity=all', '--cap=3']);
  assert.deepEqual([a.report, a.manifest, a.flaggedFile, a.rebuildStep, a.parity, a.cap], ['/r.json', 'm.json', 'f', true, 'all', 3]);
  assert.equal(parseArgs(['--parity']).parity, 'targets');
  assert.equal(parseArgs(['--write']).mode, 'write');
  assert.throws(() => parseArgs(['--dryrun']), /unknown argument/);
  // BRO-8909: --only scopes a run to named shows; junk is refused, absent means all shows.
  assert.equal(parseArgs([]).only, null);
  assert.deepEqual(parseArgs(['--only=galileo-2026,hamilton']).only, ['galileo-2026', 'hamilton']);
  for (const bad of ['--only', '--only=', '--only=a b', '--only=A;rm', '--only=,']) assert.throws(() => parseArgs([bad]), /--only|needs a value/, bad);
  assert.throws(() => parseArgs(['--dry-run', '--write']), /exclusive/);
  assert.throws(() => parseArgs(['--report']), /needs a value/);
  assert.throws(() => parseArgs(['--cap=-1']), /cap/);
});

test('readFlagged reads whitespace-separated ids; a missing file is no flags', (t) => {
  const dir = tmp(t);
  const f = path.join(dir, 'flagged.txt');
  fs.writeFileSync(f, 'a b\nc\n\n');
  assert.deepEqual([...readFlagged(f)], ['a', 'b', 'c']);
  assert.equal(readFlagged(path.join(dir, 'nope')).size, 0);
  assert.equal(readFlagged(null).size, 0);
});

test('loadManifest never throws: a 404 URL and a missing file come back as errors', async () => {
  const r404 = await loadManifest('https://example.invalid/m', async () => new Response('nope', { status: 404 }));
  assert.equal(r404.manifest, null);
  assert.match(r404.error, /HTTP 404/);
  const missing = await loadManifest('/no/such/manifest.json');
  assert.equal(missing.manifest, null);
  assert.ok(missing.error);
});

test('an unusable or unreachable manifest exits 0 with outcome manifest-unusable', async (t) => {
  const dir = tmp(t);
  const report = path.join(dir, 'r.json');
  const code = await quiet(() => main([`--manifest=${path.join(dir, 'missing.json')}`, `--report=${report}`], {}));
  assert.equal(code, 0);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).outcome, 'manifest-unusable');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, JSON.stringify({ schema: 1, invalid: true }));
  assert.equal(await quiet(() => main([`--manifest=${bad}`, `--report=${report}`], {})), 0);
  assert.equal(JSON.parse(fs.readFileSync(report, 'utf8')).outcome, 'manifest-unusable');
});

test('--write exits 2 outside CI or without the service key; unusable manifest in CI exits 0 with no write', async (t) => {
  const dir = tmp(t);
  const report = path.join(dir, 'r.json');
  assert.equal(await quiet(() => main(['--write', `--report=${report}`], {})), 2);
  assert.match(JSON.parse(fs.readFileSync(report, 'utf8')).reason, /outside GitHub Actions/);
  assert.equal(await quiet(() => main(['--write', `--report=${report}`], { GITHUB_ACTIONS: 'true' })), 2);
  assert.match(JSON.parse(fs.readFileSync(report, 'utf8')).reason, /SUPABASE_SERVICE_ROLE_KEY/);
  const ciEnv = { GITHUB_ACTIONS: 'true', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x' };
  assert.equal(await quiet(() => main(['--write', `--manifest=${path.join(dir, 'missing.json')}`, `--report=${report}`], ciEnv)), 0);
  const r = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(r.outcome, 'manifest-unusable');
  assert.equal(r.mode, 'write');
  assert.equal(await quiet(() => main(['--bogus'], {})), 2);
});

test('--write refuses (code-mismatch, exit 0, nothing written) unless the code is the deployed commit', async (t) => {
  const dir = tmp(t);
  const report = path.join(dir, 'r.json');
  const man = path.join(dir, 'm.json');
  const shaA = 'a'.repeat(40);
  const ciEnv = { GITHUB_ACTIONS: 'true', SUPABASE_URL: 'http://127.0.0.1:9', SUPABASE_SERVICE_ROLE_KEY: 'x' };
  fs.writeFileSync(man, JSON.stringify({ schema: 1, manifestId: 'm1', buildInstant: Date.now(), buildDate: '2026-11-24', publicSha: shaA, dataShas: {}, shows: {} }));
  assert.equal(await quiet(() => main(['--write', `--manifest=${man}`, `--report=${report}`], { ...ciEnv, PUBLISH_CODE_SHA: 'b'.repeat(40) })), 0);
  let r = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(r.outcome, 'code-mismatch');
  assert.equal(r.publicSha, shaA);
  // A manifest with no publicSha can never be written from.
  fs.writeFileSync(man, JSON.stringify({ schema: 1, manifestId: 'm1', buildInstant: Date.now(), buildDate: '2026-11-24', dataShas: {}, shows: {} }));
  assert.equal(await quiet(() => main(['--write', `--manifest=${man}`, `--report=${report}`], { ...ciEnv, PUBLISH_CODE_SHA: shaA })), 0);
  r = JSON.parse(fs.readFileSync(report, 'utf8'));
  assert.equal(r.outcome, 'code-mismatch');
});

test('codeMatchOf: data-only commits since the deploy match; a code change or an unknown commit does not', (t) => {
  const dir = tmp(t);
  const git = (...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  git('init', '-q');
  git('config', 'user.email', 't@example.invalid'); git('config', 'user.name', 't');
  const commit = (file, body) => { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), body); git('add', '-A'); git('commit', '-qm', file); return git('rev-parse', 'HEAD'); };
  const deployed = commit('scripts/a.js', '1');
  const env = { PUBLISH_CODE_FETCH: '0', PUBLISH_CODE_CLOSURE: '0' };
  assert.deepEqual([codeMatchOf(env, deployed, dir).match, codeMatchOf(env, deployed, dir).how], [true, 'same commit']);
  commit('data/shows.json', '{}');
  const dataOnly = codeMatchOf(env, deployed, dir);
  assert.equal(dataOnly.match, true);
  assert.match(dataOnly.how, /no code change/);
  // Bot-committed data under src/ is data, not code.
  commit('src/config/genre-tags.json', '{}');
  commit('src/config/onboarding-tour-art.json', '{}');
  assert.equal(codeMatchOf(env, deployed, dir).match, true);
  commit('src/page.tsx', 'x');
  const changed = codeMatchOf(env, deployed, dir);
  assert.equal(changed.match, false);
  assert.match(changed.how, /code changed/);
  const unknown = codeMatchOf(env, 'f'.repeat(40), dir);
  assert.equal(unknown.match, false);
  assert.match(unknown.how, /cannot compare/);
  assert.equal(codeMatchOf(env, null, dir).match, false);
  assert.equal(codeMatchOf(env, 'not-a-sha', dir).match, false);
  // A pinned HEAD never shells out.
  assert.equal(codeMatchOf({ PUBLISH_CODE_SHA: 'b'.repeat(40) }, deployed, dir).match, false);
});

test('--rebuild-step needs SHOW_REFRESH_SAFE=true (the staleness verdict)', () => {
  assert.equal(rebuildStepAllowed({ SHOW_REFRESH_SAFE: 'true' }), true);
  for (const v of [undefined, '', 'false', 'TRUE', '1']) assert.equal(rebuildStepAllowed({ SHOW_REFRESH_SAFE: v }), false);
});

test('workflows: only rebuild-fast passes --rebuild-step, in a step gated on the rebuild, the staleness verdict and the push', async () => {
  const yaml = (await import('js-yaml')).default;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  const hits = [];
  for (const f of fs.readdirSync(dir).filter((n) => /\.ya?ml$/.test(n))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!text.includes('publish-show-refresh.ts')) continue;
    const wf = yaml.load(text);
    for (const job of Object.values(wf.jobs || {})) {
      for (const step of job.steps || []) {
        if (typeof step.run === 'string' && step.run.includes('publish-show-refresh.ts') && step.run.includes('--rebuild-step')) hits.push({ f, step });
      }
    }
  }
  // BRO-8909: the opening-night lane's dispatch is the only other caller, scoped by --only and gated on its own source.
  assert.deepEqual(hits.map((h) => h.f).sort(), ['publish-show-refresh.yml', 'rebuild-fast.yml']);
  const lane = hits.find((h) => h.f === 'publish-show-refresh.yml').step;
  assert.ok(lane.run.includes('--only='), 'the lane step scopes --rebuild-step with --only');
  assert.ok(lane.run.includes('"$LANE_SOURCE" = "true"'), '--rebuild-step is added only inside the lane branch');
  assert.match(lane.env.SHOW_REFRESH_SAFE, /inputs\.source == 'lane-press-night' && inputs\.shows != ''/);
  assert.ok(lane.env.SHOW_REFRESH_SAFE.includes("github.event_name == 'workflow_dispatch'"));
  const { step } = hits.find((h) => h.f === 'rebuild-fast.yml');
  for (const cond of ["steps.rebuild.outcome == 'success'", "steps.staleness.outputs.safe_to_publish == 'true'", "steps.push-core-data.outcome == 'success'"]) {
    assert.ok(String(step.if).includes(cond), `gate missing ${cond}`);
  }
  assert.equal(step.env.SHOW_REFRESH_SAFE, '${{ steps.staleness.outputs.safe_to_publish }}');
  assert.equal(step['continue-on-error'], true);
});

test('workflows: writes are on unless SHOW_REFRESH_PUBLISH_WRITES=off; a manual dispatch obeys its write input only', async () => {
  const yaml = (await import('js-yaml')).default;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  const writeEnv = (f, pred) => {
    const wf = yaml.load(fs.readFileSync(path.join(dir, f), 'utf8'));
    const steps = Object.values(wf.jobs).flatMap((j) => j.steps || []).filter((st) => typeof st.run === 'string' && st.run.includes('publish-show-refresh.ts') && pred(st));
    assert.equal(steps.length, 1, `${f}: one publish step`);
    return steps[0].env.WRITE;
  };
  assert.equal(writeEnv('rebuild-fast.yml', (st) => st.run.includes('--rebuild-step')), "${{ vars.SHOW_REFRESH_PUBLISH_WRITES != 'off' && 'true' || 'false' }}");
  // BRO-8233: evaluate the backstop's WRITE expression over a truth table instead of pinning its text.
  // GitHub's `&&`/`||`/`==` on these operands behave like JS (missing inputs are null, never 'true').
  const expr = writeEnv('publish-show-refresh.yml', () => true).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const evalWrite = (ctx) => new Function('github', 'inputs', 'vars', `return (${expr});`)(
    { event_name: ctx.event }, { write: ctx.write ?? null, redispatched: ctx.redispatched ?? null, source: ctx.source ?? '' }, { SHOW_REFRESH_PUBLISH_WRITES: ctx.writesVar ?? '' });
  const cases = [
    [{ event: 'schedule' }, 'true'],
    [{ event: 'workflow_run' }, 'true'],
    [{ event: 'schedule', writesVar: 'off' }, 'false'],
    [{ event: 'workflow_run', writesVar: 'false' }, 'true'],
    [{ event: 'workflow_dispatch', write: false, redispatched: '' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '' }, 'true'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', writesVar: 'off' }, 'true'],
    // cron-redispatch.js / check-cron-health self-heal send only redispatched=true: behave like schedule.
    [{ event: 'workflow_dispatch', write: false, redispatched: 'true' }, 'true'],
    [{ event: 'workflow_dispatch', write: false, redispatched: 'true', writesVar: 'off' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: 'true', writesVar: 'off' }, 'false'],
    // BRO-8909: a lane dispatch obeys write AND the off switch; any other source is today's behavior.
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'lane-press-night' }, 'true'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'lane-press-night', writesVar: 'off' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'lane-press-night', writesVar: 'false' }, 'true'],
    [{ event: 'workflow_dispatch', write: false, redispatched: '', source: 'lane-press-night' }, 'false'],
    [{ event: 'workflow_dispatch', write: false, redispatched: '', source: 'lane-press-night', writesVar: 'off' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'other', writesVar: 'off' }, 'true'],
    // A redispatched flag on a lane dispatch must not turn a shadow (write=false) run into a writer.
    [{ event: 'workflow_dispatch', write: false, redispatched: 'true', source: 'lane-press-night' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: 'true', source: 'lane-press-night' }, 'false'],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: '' , writesVar: 'off' }, 'true'],
  ];
  for (const [ctx, want] of cases) assert.equal(evalWrite(ctx), want, JSON.stringify(ctx));
});

test('publish-show-refresh.yml: only lane shadow runs leave the shared concurrency group; lane writes stay serialized (BRO-8909)', async () => {
  const yaml = (await import('js-yaml')).default;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  const wf = yaml.load(fs.readFileSync(path.join(dir, 'publish-show-refresh.yml'), 'utf8'));
  assert.equal(wf.concurrency['cancel-in-progress'], false);
  const expr = String(wf.concurrency.group).replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  const format = (f, ...a) => f.replace(/\{(\d+)\}/g, (_, i) => String(a[Number(i)]));
  const group = (ctx) => new Function('github', 'inputs', 'format', `return (${expr});`)(
    { event_name: ctx.event, run_id: 42 }, { write: ctx.write ?? null, redispatched: ctx.redispatched ?? null, source: ctx.source ?? null, shows: ctx.shows ?? '' }, format);
  const SHARED = 'show-refresh-publish';
  const cases = [
    [{ event: 'schedule' }, SHARED],
    [{ event: 'workflow_run' }, SHARED],
    [{ event: 'workflow_dispatch', write: false, redispatched: '' }, SHARED],
    [{ event: 'workflow_dispatch', write: true, redispatched: '' }, SHARED],
    [{ event: 'workflow_dispatch', write: false, redispatched: 'true' }, SHARED],
    // Stage 3: a lane write run stays serialized with every other writer. Beside a backstop holding older core data it
    // would have its slice dropped as unchanged-vs-build, and two writers race the revalidate queue (BRO-8909 review).
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'lane-press-night', shows: 'galileo-2026' }, SHARED],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'lane-press-night', shows: '' }, SHARED],
    [{ event: 'workflow_dispatch', write: true, redispatched: 'true', source: 'lane-press-night', shows: 'galileo-2026' }, SHARED],
    [{ event: 'workflow_dispatch', write: true, redispatched: '', source: 'other', shows: 'galileo-2026' }, SHARED],
    [{ event: 'workflow_dispatch', write: false, redispatched: 'true', source: 'lane-press-night' }, SHARED],
    // A lane shadow run writes nothing, so it never displaces a pending writer.
    [{ event: 'workflow_dispatch', write: false, redispatched: '', source: 'lane-press-night' }, 'show-refresh-lane-shadow-42'],
    [{ event: 'workflow_dispatch', write: null, redispatched: '', source: 'lane-press-night' }, 'show-refresh-lane-shadow-42'],
  ];
  for (const [ctx, want] of cases) assert.equal(group(ctx), want, JSON.stringify(ctx));
});

test('publish-show-refresh.yml: the DISABLED switch gates work steps, not the job, so a disabled run stays green for check-cron-health', async () => {
  const yaml = (await import('js-yaml')).default;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  const wf = yaml.load(fs.readFileSync(path.join(dir, 'publish-show-refresh.yml'), 'utf8'));
  const job = wf.jobs.publish;
  assert.equal(job.if, undefined, 'no job-level if: a run whose only job is skipped is not a success');
  for (const name of ['Setup node', 'Checkout core data', 'Publish', 'Upload report']) {
    const st = job.steps.find((x) => x.name === name);
    assert.ok(st && String(st.if).includes("vars.SHOW_REFRESH_PUBLISH_DISABLED != 'true'"), `${name} gated on SHOW_REFRESH_PUBLISH_DISABLED`);
  }
  assert.ok(wf.on.workflow_dispatch.inputs.redispatched, 'opted into cron-redispatch');
});

test('BRO-10013: omit the automatic npm advisory report only during publisher setup', async () => {
  const yaml = (await import('js-yaml')).default;
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github');
  const read = (file) => yaml.load(fs.readFileSync(path.join(dir, file), 'utf8'));
  const publisher = read('workflows/publish-show-refresh.yml');
  const { publish } = publisher.jobs;
  const setup = publish.steps.find((step) => step.name === 'Setup node');
  const auditKeys = (scope) => Object.keys(scope.env || {}).filter((key) => key.toUpperCase() === 'NPM_CONFIG_AUDIT');

  assert.equal(setup.uses, './.github/actions/setup-node');
  assert.equal(setup.env?.NPM_CONFIG_AUDIT, 'false');
  assert.deepEqual([publisher, publish, ...publish.steps].filter((scope) => auditKeys(scope).length), [setup]);

  const action = read('actions/setup-node/action.yml');
  const install = action.runs.steps.find((step) => step.name === 'Install dependencies');
  assert.equal(install.run.trim(), 'npm ci', 'keep the full install and its lifecycle scripts');
  assert.deepEqual(auditKeys(install), []);

  const audit = read('workflows/audit-dependencies.yml');
  assert.ok(audit.on.schedule.length, 'keep the dedicated dependency monitor scheduled');
  assert.ok(Object.values(audit.jobs).some((job) =>
    job.steps?.some((step) => /^\s*node scripts\/audit-dependencies\.js\b/m.test(step.run || ''))));
});

test('sliceCodeClosure: the slice computation\'s own imports, not every script; none in a dir without the code', (t) => {
  const c = sliceCodeClosure();
  assert.ok(Array.isArray(c), 'closure computed in the repo');
  for (const f of [...SLICE_ENTRY_POINTS, 'scripts/lib/show-refresh/publish-plan.js', 'scripts/lib/show-refresh/manifest.js', 'scripts/lib/resolve-blog-show-id.js']) assert.ok(c.includes(f), `closure has ${f}`);
  for (const f of ['scripts/lib/prod-data-parity.js', 'scripts/rebuild-all-reviews.js']) assert.ok(!c.includes(f), `closure leaves out ${f}`);
  assert.ok(c.every((f) => !f.startsWith('data/') && !f.includes('node_modules')), 'no data or dependencies');
  // Runtime-read config is not in the import graph, so code-dir JSON is always compared.
  assert.ok(CLOSURE_ALWAYS.includes(':(glob)src/**/*.json') && CLOSURE_ALWAYS.includes(':(glob)scripts/**/*.json'));
  // Outside the repo the closure cannot be computed: the caller uses the coarse diff.
  assert.equal(sliceCodeClosure(tmp(t)), null);
});


// BRO-8909 stage 3: run the real Publish step script under bash -eo pipefail (as Actions does) with a stub npx that
// writes the report outcomes in order. The CLI exits 0 on cas-lost, so only the report can drive the retry.
test('publish-show-refresh.yml Publish step: a lane write retries cas-lost up to 3 times; other runs make one attempt', async () => {
  const yaml = (await import('js-yaml')).default;
  const { execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const dir = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.github', 'workflows');
  const wf = yaml.load(fs.readFileSync(path.join(dir, 'publish-show-refresh.yml'), 'utf8'));
  const step = wf.jobs.publish.steps.find((st) => st.name === 'Publish');
  const run = (env, outcomes, exitCodes = []) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'psr-step-'));
    fs.writeFileSync(path.join(tmp, 'outcomes'), outcomes.join('\n') + '\n');
    fs.writeFileSync(path.join(tmp, 'codes'), exitCodes.join('\n') + '\n');
    fs.writeFileSync(path.join(tmp, 'npx'), `#!/bin/bash
n=$(( $(cat "${tmp}/calls" 2>/dev/null || echo 0) + 1 )); echo $n > "${tmp}/calls"
for a in "$@"; do case "$a" in --report=*) R="\${a#--report=}";; esac; done
o=$(sed -n "\${n}p" "${tmp}/outcomes"); [ -n "$o" ] && printf '{"outcome":"%s"}' "$o" > "$R"
c=$(sed -n "\${n}p" "${tmp}/codes"); exit \${c:-0}
`, { mode: 0o755 });
    const summary = path.join(tmp, 'summary');
    let code = 0;
    try {
      execFileSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run], {
        env: { PATH: `${tmp}:${process.env.PATH}`, RUNNER_TEMP: tmp, GITHUB_STEP_SUMMARY: summary, LANE_SHOWS: 'galileo-2026', ...env }, stdio: 'pipe' });
    } catch (e) { code = e.status; }
    const calls = Number(fs.readFileSync(path.join(tmp, 'calls'), 'utf8'));
    const out = fs.readFileSync(summary, 'utf8');
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    return { calls, code, out };
  };
  const lane = { LANE_SOURCE: 'true', WRITE: 'true' };
  assert.deepEqual((({ calls, code }) => ({ calls, code }))(run(lane, ['cas-lost', 'published'])), { calls: 2, code: 0 });
  assert.deepEqual((({ calls, code }) => ({ calls, code }))(run(lane, ['published'])), { calls: 1, code: 0 });
  const exhausted = run(lane, ['cas-lost', 'cas-lost', 'cas-lost', 'published']);
  assert.equal(exhausted.calls, 3); assert.equal(exhausted.code, 0);
  // A real CLI failure fails the step and is never retried.
  assert.deepEqual((({ calls, code }) => ({ calls, code }))(run(lane, ['write-failed', 'published'], [1])), { calls: 1, code: 1 });
  // Lane shadow, backstop and plain dispatch: one attempt, cas-lost stays a green run.
  assert.deepEqual((({ calls, code }) => ({ calls, code }))(run({ LANE_SOURCE: 'true', WRITE: 'false' }, ['cas-lost', 'published'])), { calls: 1, code: 0 });
  const backstop = run({ LANE_SOURCE: 'false', WRITE: 'true' }, ['cas-lost', 'published']);
  assert.equal(backstop.calls, 1); assert.equal(backstop.code, 0); assert.doesNotMatch(backstop.out, /attempt=/);
});
