// BRO-9992. Run the actual health-job shell with fake producers, no keys or network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Readable } from 'node:stream';
const require = createRequire(import.meta.url);
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const workflow = require('js-yaml').load(readFileSync(new URL('../../.github/workflows/data-health-check.yml', import.meta.url), 'utf8'));
const steps = Object.values(workflow.jobs).flatMap(j => j.steps || []);
const cases = [
  ['guard-audit', 'Spend guard audit (last 7 days): 1 defect(s).\n  example: DEFECT: 4 trip day(s); rerouted spend on trip days $853.42 · CAP DRIFT: ceiling 400\nWrote fake-snapshot', /defect/i],
  ['check-provider-spend', '[provider-spend] 2026-01-02: OVER BUDGET: example $853.42\n[provider-spend] 2026-01-02: LLM scoring $853.42 (2 run summaries); 3-day average $12 vs $1 line: OVER', /over budget/i],
  ['reconcile-llm-spend', '2026-01 example: ledger $853.42 vs receipt $12 (90% over-reported) GAP over 20%\n::warning title=LLM spend gap::2026-01 example', /::warning title=LLM spend gap::/],
  ['reconcile-llm-spend', "2026-01 example: ledger $853.42, no receipt recorded\n::warning title=LLM receipt missing::2026-01 example: add $853", /::warning title=LLM receipt missing::/],
];
const secret = /853|example|marker-only|9000cr|\$|::notice/;

for (const [file, output, signal] of cases) {
  test(file + ': shared output uses fixed messages and preserves failures', t => {
    const root = makeTmpDir(t, 'spend-log-');
    mkdirSync(path.join(root, 'scripts/lib'), { recursive: true });
    const producer = path.join(root, 'scripts', file + '.js');
    const reader = path.join(root, 'scripts/lib/shared-spend-log.js');
    const selected = steps.filter(step => step.run?.includes('node scripts/' + file + '.js'));
    assert.equal(selected.length, 1);
    const [step] = selected;
    const run = () => spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', step.run],
      { cwd: root, encoding: 'utf8', timeout: 10000, env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' } });
    if (step.run.includes('shared-spend-log.js')) copyFileSync(new URL('shared-spend-log.js', import.meta.url), reader);
    for (const code of [0, 23]) {
      writeFileSync(producer, 'console.log(' + JSON.stringify(output) + '); console.error("::notice::marker-only 9000cr"); process.exitCode=' + code);
      const result = run();
      assert.equal(result.status, code);
      assert.doesNotMatch(result.stdout + result.stderr, secret);
      assert.match(result.stdout, signal);
      assert.match(result.stdout, /::warning::.*incomplete/i);
    }
    assert.equal(step.shell, 'bash');
    writeFileSync(reader, 'process.stdin.resume(); process.exitCode=17;');
    assert.equal(run().status, 23, 'if both fail, keep the producer code');
    writeFileSync(producer, 'console.log("marker-only")');
    assert.equal(run().status, 17, 'never hide a reader failure');
    assert.deepEqual(readdirSync(root), ['scripts']);
    assert.deepEqual(readdirSync(path.dirname(reader)), ['shared-spend-log.js']);
    assert.deepEqual(readdirSync(path.dirname(producer)).sort(), [file + '.js', 'lib'].sort());
  });
}

async function replay(kind, ...chunks) {
  const lines = [];
  await require('./shared-spend-log.js').summarize(kind, Readable.from(chunks), s => lines.push(s));
  const out = lines.join('\n');
  assert.doesNotMatch(out, secret);
  assert.ok(out.length < 1500);
  return out;
}

test('split and malformed streams, overlong lines and volume never hide incomplete output', async () => {
  assert.match(await replay('guards', 'Spend guard audit (last 7 days): breaker transition ledger missing or unreadable — no verdicts.\n'), /ledger unavailable/i);
  const summary = 'Spend guard audit (last 7 days): no defects.\n  example: OK: 0 trip day(s); spend not applicable\nWrote fake-snapshot\n';
  const risk = '  Data Validation fallback risk: Incomplete history; at least 1/7 day(s) with BD + example trips\n';
  const partial = await replay('guards', summary, risk);
  assert.match(partial, /partial/i);
  assert.match(partial, /same-day/i);
  assert.doesNotMatch(partial, /::warning/);
  const clean = await replay('guards', ...Array.from(Buffer.from(summary), b => Buffer.from([b])));
  assert.match(clean, /no defects/i);
  assert.doesNotMatch(clean, /incomplete/i);
  for (const extra of ['marker-only', '::notice::marker-only', Buffer.from([255, 0]), 'x'.repeat(131072), 'Wrote marker-only\n'.repeat(75000)]) {
    const text = await replay('guards', summary, extra);
    assert.match(text, /::warning::.*incomplete/i);
    assert.doesNotMatch(text, /no defects/i);
  }
  for (const kind of ['guards', 'invoices', 'providers']) assert.match(await replay(kind), /::warning::.*incomplete/i);
});

test('warnings and errors retain severity, including partial coverage and cost alarms', async () => {
  const prefix = '[provider-spend] 2026-01-02: ';
  const out = await replay('providers', prefix + 'Could not measure: example\n' +
    prefix + 'LLM scoring could not measure (run log does not cover the day)\n' +
    prefix + 'attribution gap — example\n' +
    prefix + 'session LLM (reviewer) spend 2026-01-01 $853 vs $2 line: OVER (1 unpriced row(s) not counted)\n' +
    '::warning::LLM scoring spend alarm failed (non-fatal): marker-only\n' +
    '::error::provider-spend-daily.jsonl is stale/discontinuous — marker-only\n');
  for (const signal of [/unmeasured/i, /attribution gap/i, /review.*over/i, /unpriced/i, /::warning::.*alert/i, /::error::.*stale/i]) assert.match(out, signal);
  assert.match(await replay('guards', cases[0][1]), /cap drift/i);
  assert.match(await replay('providers', cases[1][1]), /scoring average over/i);
  assert.match(await replay('providers', cases[1][1], '\n  marker-only'), /incomplete/i);
  assert.match(await replay('providers', '::error::check-provider-spend crashed: marker-only'), /::error::/);
  const missing = await replay('invoices', '2026-01 example: ledger $853.42, no receipt recorded');
  assert.match(missing, /missing receipt/i);
  const later = await replay('invoices', cases[2][1].split('\n')[0]);
  assert.match(later, /gap/i);
  assert.doesNotMatch(later, /::warning/);
});

test('shared runner health retains counts and status, private summaries retain costs', async t => {
  const { runnerHealth } = require('./codex-runner.js');
  const at = new Date();
  const body = '## Codex runner 2026-01-01: 1 card(s) worked in 11 min\n- Landed and Done: BRO-1\n- Claude check: 1 review(s), $853.42\n- Stopped early: ';
  const run = stop => [{ createdAt: at.toISOString(), body: body + stop }];
  const local = runnerHealth(run('no'), +at);
  assert.match(local.message, /853\.42/);
  const locked = runnerHealth(run('lock marker-only'), +at, { shared: true });
  assert.equal(locked.status, 'error');
  assert.match(locked.message, /lock/);
  assert.doesNotMatch(locked.message, secret);
  const { checkCodexRunner } = require('../health-check.js');
  let fail = false;
  t.mock.method(require('./codex-runner-card.js'), 'readRunnerComments', async () => {
    if (fail) throw new Error('marker-only $853');
    return run('no');
  });
  const keys = ['LINEAR_API_KEY', 'CI', 'GITHUB_ACTIONS'];
  const set = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  for (const k of keys) { const old = process.env[k]; t.after(() => set(k, old)); }
  set('LINEAR_API_KEY', 'test');
  for (const [ci, actions] of [[], ['', ''], ['false'], ['true'], [undefined, 'false'], ['', 'true']]) {
    set('CI', ci); set('GITHUB_ACTIONS', actions);
    fail = false;
    const [ok] = await checkCodexRunner();
    assert.equal(ok.status, 'pass');
    assert.match(ok.message, /1 run\(s\), 1 card\(s\) landed/);
    fail = true;
    const [err] = await checkCodexRunner();
    assert.equal(err.status, 'warn');
    // Even the nonempty string 'false' selects shared mode.
    for (const r of [ok, err]) assert.equal(secret.test(r.message), !(ci || actions));
  }
});
