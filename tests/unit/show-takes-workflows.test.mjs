// Run both workflow shell fragments with an empty environment and an
// isolated PATH. Only local stand-ins for gh, date and timeout can run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync, symlinkSync, renameSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import yaml from 'js-yaml';
import { makeTmpDir } from '../../scripts/lib/tmpdir-for-tests.js';

const flow = name => yaml.load(readFileSync(new URL('../../.github/workflows/' + name + '.yml', import.meta.url), 'utf8'));
const updateName = 'update-critic-consensus';
const update = flow(updateName);
const poll = Object.values(flow('opening-night-poller').jobs).flatMap(job => job.steps || [])
  .find(step => step.run?.includes('gh workflow run update-critic-consensus.yml'));
const takes = update.jobs['show-takes'].steps.find(s => s.name === 'Generate Show Takes lists');

function invoke(t, step, env, privateCheckout = true) {
  const root = makeTmpDir(t, 'takes-shell-');
  const log = join(root, 'args');
  const core = join(root, 'private');
  if (privateCheckout) mkdirSync(join(core, '.git'), { recursive: true });
  if (privateCheckout === 'linked') symlinkSync(root, join(core, 'analytics'));
  for (const [name, body] of Object.entries({
    date: 'echo 2026-05',
    timeout: 'printf "%s\\0" "$GEMINI_USAGE_LEDGER_PATH" "$@" > "$TRACE"',
    gh: 'printf "%s\\0" "$@" > "$TRACE"',
  })) writeFileSync(join(root, name), '#!/bin/bash\n' + body + '\n', { mode: 0o700 });
  const script = step.run.replaceAll('/tmp/core-data-checkout', './private');
  const p = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', script], {
    cwd: root, encoding: 'utf8', timeout: 5000,
    env: { GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '2', ...env, TRACE: log, PATH: root },
  });
  assert.equal(p.status, privateCheckout === true ? 0 : 1, p.stderr);
  return existsSync(log) ? readFileSync(log, 'utf8').split('\0').slice(0, -1) : [];
}

test('automation needs the original bot, the triggering bot, a first attempt and an explicit dispatch', () => {
  const bot = "github.event_name == 'workflow_dispatch' && github.repository == 'thomaspryor/Broadwayscore' && github.ref == 'refs/heads/main' && github.actor == 'github-actions[bot]' && github.triggering_actor == 'github-actions[bot]' && github.run_attempt == 1";
  assert.equal(poll.env.AUTO_TAKES, '$' + '{{ ' + bot + ' }}');
  assert.equal(takes.env.AUTO_TAKES, '$' + '{{ inputs.automatic_show_takes && !inputs.force && ' + bot + ' }}');
  assert.equal(takes.env.FORCE, '$' + '{{ inputs.force }}');
  assert.equal(takes.env.TAKES_AUTO_POLICY, '$' + "{{ vars.DISABLE_AUTO_TAKES_REUSE == '' && 'fresh-v1' || 'observe' }}");
  assert.equal(takes.env.TAKES_MODE, undefined);
  assert.doesNotMatch(JSON.stringify(update), /--reuse-identical|SHOW_TAKES_REUSE/);
  const auto = update.on.workflow_dispatch.inputs.automatic_show_takes;
  assert.equal(auto.type, 'boolean');
  assert.equal(auto.default, false);
});

test('the poller propagates only eligible batches and never dispatches a blank list', t => {
  for (const AUTO_TAKES of ['true', 'false', '']) {
    assert.deepEqual(invoke(t, poll, { SHOWS: '   ', AUTO_TAKES }), []);
    assert.deepEqual(invoke(t, poll, { SHOWS: ' a, b ', AUTO_TAKES }),
      ['workflow', 'run', 'update-critic-consensus.yml', '-f', 'show=a,b',
        ...(AUTO_TAKES === 'true' ? ['-f', 'automatic_show_takes=true'] : [])]);
  }
});

test('manual, forced, weekly and unknown modes retain regular generation and private metering', t => {
  const args = ['./private/analytics/show-takes/2026-05/123-2.jsonl', '1200', 'node', 'scripts/generate-show-takes.js', '--max=40'];
  for (const FORCE of ['true', 'false', '', 'unknown']) {
    for (const AUTO_TAKES of ['true', 'false', '']) {
      const env = { AUTO_TAKES, FORCE, TAKES_MODE: 'reuse', SHOW_TAKES_REUSE: 'reuse' };
      assert.deepEqual(invoke(t, takes, { ...env, SHOW: ' \n ' }), args);
      const opt = AUTO_TAKES === 'true' && FORCE === 'false' ? ['--observe-identical'] : [];
      assert.deepEqual(invoke(t, takes, { ...env, SHOW: ' a, b ' }), [...args, '--shows=a,b', ...opt]);
    }
  }
});

test('one literal selector argument and no fallback writes when the private checkout is absent', t => {
  const env = { SHOW: 'a,?* --force', AUTO_TAKES: 'false', TAKES_MODE: 'reuse' };
  const args = invoke(t, takes, env);
  assert.equal(args.at(-1), '--shows=a,?*--force');
  assert.equal(args.length, 6);
  assert.deepEqual(invoke(t, takes, env, false), []);
  assert.deepEqual(invoke(t, takes, env, 'linked'), []);
});

function fixture(t) {
  const root = makeTmpDir(t, 'takes-batch-');
  const core = join(root, 'core');
  const show = { id: 'fixture', title: 'Placeholder', status: 'open' };
  const data = join(root, 'data');
  const output = join(core, 'show-takes.json');
  const write = (file, contents) => writeFileSync(file, JSON.stringify(contents));
  const read = () => JSON.parse(readFileSync(output, 'utf8'));
  mkdirSync(join(root, 'scripts'));
  symlinkSync(fileURLToPath(new URL('../../scripts/lib', import.meta.url)), join(root, 'scripts/lib'), 'dir');
  mkdirSync(join(core, '.git'), { recursive: true });
  mkdirSync(join(data, 'review-texts', show.id), { recursive: true });
  write(join(data, 'shows.json'), { shows: [show] });
  write(join(data, 'critic-consensus.json'), { shows: { fixture: { meanScore: 75 } } });
  const ids = Array.from({ length: 8 }, (_, i) => 'R' + (i + 1));
  for (const id of ids) write(join(data, 'review-texts', show.id, id + '.json'), {
    showId: show.id, outlet: ' ', outletId: id, fullText: 'The lighting design fills the entire stage.',
  });
  // Substitute only the runner's absolute mount. Never read a real checkout, key or live service.
  const source = readFileSync(new URL('../../scripts/generate-show-takes.js', import.meta.url), 'utf8');
  const script = source.replace("'/tmp/core-data-checkout'", JSON.stringify(core));
  assert.notEqual(script, source);
  writeFileSync(join(root, 'scripts/generate-show-takes.js'), script);
  writeFileSync(join(root, 'stub.cjs'), [
    "if (process.env.TEST_CLOCK) {",
    "  const ms = Date.parse(process.env.TEST_CLOCK);",
    "  global.Date = class extends Date { static now() { return ms; }",
    "    constructor(...a) { super(...(a.length ? a : [ms])); } };",
    "}",
    "const fs = require('node:fs');",
    "const rename = fs.renameSync;",
    "fs.renameSync = (a, b) => { if (process.env.FAIL && b.endsWith('/show-takes.json')) throw Error('sensitive'); rename(a, b); };",
    "global.fetch = async (_, req) => {",
    "  fs.appendFileSync('calls', req.body + '\\n');",
    "  const draft = " + JSON.stringify({ loved: [{ phrase: 'Lighting design', ids }], gripes: [], split: [] }) + ";",
    "  const answer = JSON.parse(req.body).reasoning.effort === 'low' ? draft : { lines: [{ n: 1, verdict: 'keep' }] };",
    "  return Response.json({ status: 'completed', output: [{ type: 'message', status: 'completed',",
    "    content: [{ type: 'output_text', text: JSON.stringify(answer) }] }] });",
    "};",
  ].join('\n'));
  function run(flag, status = 0, fail = '', hosted = 'true', env = {}) {
    const args = Array.isArray(flag) ? flag : ['--shows=fixture', flag];
    const p = spawnSync(process.execPath, ['-r', './stub.cjs', 'scripts/generate-show-takes.js', ...args], {
      cwd: root, timeout: 10000, encoding: 'utf8', env: { HOME: root, FAIL: fail, OPENAI_API_KEY: 'fixture',
        GITHUB_ACTIONS: hosted, GITHUB_RUN_ID: '1', GITHUB_RUN_ATTEMPT: '1', ...env },
    });
    assert.equal(p.status, status, p.stderr);
    assert.doesNotMatch(p.stdout + p.stderr, /sensitive|Lighting design|Placeholder|reuseDigest/);
    return readFileSync(join(root, 'calls'), 'utf8').trimEnd().split('\n');
  }
  return { run, root, data, core, output, read, write, show };
}

test('observing a named list repeats both requests and protects prior lists on a bad read or write', t => {
  const { run, root, data, core, read, write, show } = fixture(t);
  const once = run('--observe-identical');
  assert.equal(once.length, 2);
  assert.equal(read().shows.fixture.critic.reuseDigest, undefined); // no private input file yet
  assert.deepEqual(run('--observe-identical'), [...once, ...once]);
  assert.match(read().shows.fixture.critic.reuseDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(run('--observe-identical'), [...once, ...once, ...once]);
  assert.equal(run('--reuse-identical').length, 8); // still observes on a runner
  assert.equal(run('--reuse-identical', 0, '', 'false').length, 8); // explicit offline trial
  const previous = read();
  assert.equal(run('--force', 1, 'yes').length, 10);
  assert.deepEqual(read(), previous);
  write(join(data, 'shows.json'), { shows: [] });
  assert.equal(run('--observe-identical', 1).length, 10);
  assert.deepEqual(read(), previous);
  write(join(data, 'shows.json'), { shows: [show] });
  // The first run created the private analytics folder. A link replacing it
  // must never redirect a report, a meter row or a generated list.
  renameSync(join(core, 'analytics'), join(root, 'saved-analytics'));
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(core, 'analytics'), 'dir');
  assert.equal(run('--observe-identical', 1).length, 10);
  assert.equal(existsSync(join(outside, 'show-takes')), false);
  assert.deepEqual(read(), previous);
  renameSync(core, join(root, 'private-disabled'));
  const sourceList = join(data, 'review-texts', show.id, 'show-takes.json');
  write(sourceList, { shows: {} });
  symlinkSync(sourceList, join(data, 'show-takes.json'));
  assert.equal(run('--observe-identical', 1).length, 10);
  assert.deepEqual(JSON.parse(readFileSync(sourceList, 'utf8')), { shows: {} });
});

const automatic = {
  AUTO_TAKES: 'true', FORCE: 'false', TAKES_AUTO_POLICY: 'fresh-v1', SHOW: 'fixture',
  GITHUB_REPOSITORY: 'thomaspryor/Broadwayscore', GITHUB_REF: 'refs/heads/main',
  GITHUB_WORKFLOW_REF: 'thomaspryor/Broadwayscore/.github/workflows/' + updateName + '.yml@refs/heads/main',
  GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1',
  GITHUB_ACTOR: 'github-actions[bot]', GITHUB_TRIGGERING_ACTOR: 'github-actions[bot]',
  TEST_CLOCK: '2026-09-07T12:00:00.000Z',
};

test('the automatic shell opts in narrowly and a policy rollback restores observation', t => {
  for (const policy of ['fresh-v1', 'observe', 'unknown', '']) {
    const args = invoke(t, takes, { ...automatic, TAKES_AUTO_POLICY: policy });
    assert.deepEqual(args.slice(4), ['--max=40', '--shows=fixture',
      policy === 'fresh-v1' ? '--reuse-automatic' : '--observe-identical']);
  }
  for (const overrides of [{ AUTO_TAKES: 'false' }, { FORCE: 'true' }, { SHOW: '' }]) {
    assert.ok(!invoke(t, takes, { ...automatic, ...overrides }).includes('--reuse-automatic'));
  }
});

test('an exact hit costs no requests, preserves the file and expires at 24 hours', t => {
  const { run, core, data, output, read, write } = fixture(t);
  const args = invoke(t, takes, automatic).slice(4);
  const refresh = (id, clock) => run(args, 0, '', 'true', { ...automatic, GITHUB_RUN_ID: String(id), TEST_CLOCK: clock });
  write(output, { shows: {} });
  assert.equal(refresh(123, automatic.TEST_CLOCK).length, 2);
  const prior = readFileSync(output);
  const modified = statSync(output, { bigint: true }).mtimeNs;
  assert.equal(refresh(124, '2026-09-08T11:59:59.999Z').length, 2);
  assert.deepEqual(readFileSync(output), prior);
  assert.equal(statSync(output, { bigint: true }).mtimeNs, modified);
  const report = JSON.parse(readFileSync(join(core, 'analytics/show-takes/2026-09/124-1.json'), 'utf8'));
  assert.equal(report.mode, 'reuse');
  assert.deepEqual(report.decisions.critic, { matched: 1, skipped: 1, saved: 0 });
  assert.equal(report.usage.calls, 0);
  assert.equal(report.complete, true);
  assert.equal(refresh(125, '2026-09-08T12:00:00.000Z').length, 4);
  assert.equal(read().shows.fixture.critic.generatedAt, '2026-09-08T12:00:00.000Z');
  assert.equal(refresh(126, '2026-09-08T12:01:00.000Z').length, 4); // new digest survives a miss
  assert.equal(refresh(127, automatic.TEST_CLOCK).length, 6); // future timestamp
  write(join(data, 'review-texts/fixture/R1.json'), {
    showId: 'fixture', outlet: ' ', outletId: 'R1', fullText: 'The lighting design highlights a small doorway.',
  });
  assert.equal(refresh(128, automatic.TEST_CLOCK).length, 8); // same count, corrected text
  const edited = read();
  edited.shows.fixture.critic.loved[0].phrase = 'An edited line';
  write(output, edited);
  assert.equal(refresh(129, automatic.TEST_CLOCK).length, 10);
});

test('the generator regenerates with untrusted context or ambiguous arguments', t => {
  const { run, output, write } = fixture(t);
  const args = invoke(t, takes, automatic).slice(4);
  write(output, { shows: {} });
  let calls = run(args, 0, '', 'true', automatic).length;
  const saved = readFileSync(output);
  const check = (extra, argv = args) => {
    writeFileSync(output, saved);
    calls += 2;
    assert.equal(run(argv, 0, '', 'true', { ...automatic, ...extra }).length, calls, JSON.stringify([extra, argv]));
  };
  for (const [field, value] of Object.entries({
    AUTO_TAKES: 'false', FORCE: 'true', TAKES_AUTO_POLICY: 'observe', GITHUB_ACTIONS: 'false',
    GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_ID: '0', GITHUB_EVENT_NAME: 'schedule',
    GITHUB_REF: 'refs/heads/topic', GITHUB_REPOSITORY: 'another/repo', GITHUB_WORKFLOW_REF: '',
    GITHUB_ACTOR: 'person', GITHUB_TRIGGERING_ACTOR: '',
  })) check({ [field]: value });
  for (const more of ['--force', '--observe-identical', '--reuse-identical', '--reuse-automatic', '--trace']) {
    check({}, [...args, more]);
  }
  check({}, [...args].reverse());
  check({}, args.slice(0, -1)); // no implicit activation from the environment
});
