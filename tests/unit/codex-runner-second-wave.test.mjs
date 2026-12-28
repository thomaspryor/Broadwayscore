// BRO-10173. Two days after BRO-10027 fixed the two checks that turned back most Codex runner
// cards, a third did the same thing: tests/unit/tmp-git-repo-teardown-retries.test.mjs refused
// three different cards on Dec 27 2026 (seven cards over three weeks), each for a new git-using
// test whose teardown had no retries. The runner prompt never stated that rule. The
// repeat-rejection alarm saw it within hours and told nobody, because the hourly job ran the
// alarm watch-only. These tests pin the rule in the prompt and the alarm's armed class.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const H = require('../../scripts/lib/codex-lane-health.js');
const { isUnretriedTeardown, RM_RECURSIVE } = require('../../scripts/lib/git-test-teardown-scan.js');

const GUARD = 'tests/unit/tmp-git-repo-teardown-retries.test.mjs';
const WORKFLOW = '.github/workflows/codex-lane-health.yml';

// ---------------------------------------------------------------- the rule Codex was never told

test('the runner prompt tells Codex the teardown rule and the command that checks it', () => {
  const prompt = readFileSync(join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  assert.ok(existsSync(join(ROOT, GUARD)), `${GUARD} still exists (the land check the prompt names)`);
  assert.ok(prompt.includes(`\`${GUARD}\``), 'the check named the way a hand-back note names it');
  assert.ok(prompt.includes(`\`node --test ${GUARD}\``), 'a runnable self-check command');
  // The exact teardown the prompt tells Codex to write is one the real scanner accepts, and the
  // form Codex wrote on the three refused cards is one it rejects.
  const snippet = /`(fs\.rmSync\([^`]+\))`/.exec(prompt);
  assert.ok(snippet, 'the prompt quotes a teardown line');
  assert.ok(RM_RECURSIVE.test(snippet[1]), 'the quoted line is a recursive rmSync, the kind the guard looks at');
  assert.equal(isUnretriedTeardown(snippet[1]), false, 'the quoted line passes the guard');
  assert.equal(isUnretriedTeardown('t.after(() => fs.rmSync(dir, { recursive: true, force: true }));'), true, 'the refused form still fails it');
});

// ---------------------------------------------------------------- the alarm that told nobody

const breach = (lane, cls) => ({ lane, cls, why: `${lane}:${cls}` });
const REPEAT = breach('codex', `${H.REPEAT_REJECTION}tests-unit-some-check-0a1b2c3d`);
const LANDED_NONE = breach('cloud', 'landed-none');
const PREFIX = 'codex-lane:';
const key = (b) => `${PREFIX}${b.lane}:${b.cls}`;

test('alarmMode: a bare run never files; the scheduled run files the armed classes with no variable set', () => {
  assert.equal(H.alarmMode({}), 'shadow');
  assert.equal(H.alarmMode({ env: { CODEX_LANE_ALARM_LIVE: 'true', CODEX_LANE_ALARM_INPUT_ALERT: 'true' } }), 'shadow', 'variables alone never arm a bare run (a local or test run)');
  assert.equal(H.alarmMode({ armed: true, env: {} }), 'armed');
  assert.equal(H.alarmMode({ armed: true, env: { CODEX_LANE_ALARM_LIVE: '', CODEX_LANE_REPEAT_ALARM_DISABLED: '', CODEX_LANE_ALARM_INPUT_ALERT: '' } }), 'armed', 'unset repo variables arrive as empty strings');
  assert.equal(H.alarmMode({ armed: true, env: { CODEX_LANE_REPEAT_ALARM_DISABLED: 'true' } }), 'resolve-only');
  assert.equal(H.alarmMode({ armed: true, env: { CODEX_LANE_REPEAT_ALARM_DISABLED: 'false' } }), 'armed');
  assert.equal(H.alarmMode({ armed: true, env: { CODEX_LANE_ALARM_LIVE: 'true' } }), 'all');
  assert.equal(H.alarmMode({ armed: true, env: { CODEX_LANE_ALARM_INPUT_ALERT: 'true', CODEX_LANE_REPEAT_ALARM_DISABLED: 'true' } }), 'all', 'a manual alert=true run files every class');
  assert.equal(H.alarmMode({ alert: true }), 'all');
});

const sample = () => ({
  [key(LANDED_NONE)]: { status: 'open' },                                   // filed by a manual all-classes run, still breached
  [`${PREFIX}gha:no-run`]: { status: 'open' },                             // filed the same way, quiet now
  [`${PREFIX}codex:${H.REPEAT_REJECTION}old-check-11112222`]: { status: 'open' }, // an armed card whose check went quiet
  [`${PREFIX}cloud:stopped`]: { status: 'resolved' },
  'some-other-system:key': { status: 'open' },
});
const planFor = (mode, over = {}) => H.alertPlan({
  mode, confirmed: [LANDED_NONE, REPEAT], liveKeys: new Set([key(LANDED_NONE), key(REPEAT)]),
  conditions: sample(), keyPrefix: PREFIX, sourceReadable: () => true, ...over,
});
const QUIET = [`${PREFIX}gha:no-run`, `${PREFIX}codex:${H.REPEAT_REJECTION}old-check-11112222`];

test('alertPlan, armed: files only the armed class, says which confirmed breach stays watch-only', () => {
  const plan = planFor('armed');
  assert.deepEqual(plan.toFile, [REPEAT]);
  assert.deepEqual(plan.watchOnly, [LANDED_NONE]);
  assert.equal(plan.deferred, 0);
});

test('alertPlan closes every quiet lane card in every filing mode, so no mode strands a card another mode filed', () => {
  for (const mode of ['armed', 'all', 'resolve-only']) assert.deepEqual(planFor(mode).toResolve, QUIET, mode);
  assert.deepEqual(planFor('armed', { sourceReadable: () => false }).toResolve, [], 'never on a source nobody could read');
});

test('alertPlan, all: every confirmed class files, as --alert always did', () => {
  const plan = planFor('all');
  assert.deepEqual(plan.toFile, [LANDED_NONE, REPEAT]);
  assert.deepEqual(plan.watchOnly, []);
});

test('alertPlan, resolve-only and shadow: nothing is filed; shadow touches nothing', () => {
  assert.deepEqual(planFor('resolve-only').toFile, []);
  assert.deepEqual(planFor('resolve-only').watchOnly, [LANDED_NONE, REPEAT]);
  assert.deepEqual(planFor('shadow'), { toResolve: [], toFile: [], watchOnly: [LANDED_NONE, REPEAT], deferred: 0 });
});

test('alertPlan keeps the open-card cap, counted before this run closes anything', () => {
  const open = (n) => `${PREFIX}codex:${H.REPEAT_REJECTION}open-${n}`;
  const conditions = Object.fromEntries(Array.from({ length: H.FLOORS.repeatRejectMaxOpenCards }, (_, i) => [open(i), { status: 'open' }]));
  const plan = H.alertPlan({ mode: 'armed', confirmed: [REPEAT], liveKeys: new Set([key(REPEAT)]), conditions, keyPrefix: PREFIX, sourceReadable: () => true });
  assert.equal(plan.toResolve.length, H.FLOORS.repeatRejectMaxOpenCards, 'the quiet ones close this run');
  assert.deepEqual(plan.toFile, [], 'and the new check waits for the next run');
  assert.equal(plan.deferred, 1);
  const refresh = H.alertPlan({ mode: 'armed', confirmed: [REPEAT], liveKeys: new Set([key(REPEAT)]), conditions: { ...conditions, [key(REPEAT)]: { status: 'open' } }, keyPrefix: PREFIX, sourceReadable: () => true });
  assert.deepEqual(refresh.toFile, [REPEAT], 'a card that is already open is always refreshed');
});

test('strictExitCode --repeat-only: a repeat card verifies on its own class and its own source', () => {
  const base = { unknown: ['git'], handBacksReadable: true };
  assert.equal(H.strictExitCode({ ...base, confirmed: [LANDED_NONE], repeatOnly: true }), 0, 'another class being breached does not keep a fixed check red');
  assert.equal(H.strictExitCode({ ...base, confirmed: [LANDED_NONE, REPEAT], repeatOnly: true }), 1);
  assert.equal(H.strictExitCode({ confirmed: [], handBacksReadable: false, repeatOnly: true }), 1, 'never verified on notes nobody read');
  assert.equal(H.strictExitCode({ ...base, confirmed: [LANDED_NONE] }), 1, 'the lane-wide verify is unchanged');
});

test('a failing test counts by its file: two tests of one guard file are one check and one card', () => {
  assert.equal(H.checkGroup('tests/unit/x.test.mjs::first'), 'tests/unit/x.test.mjs');
  assert.equal(H.checkGroup('tests/e2e/y.spec.ts::a::b'), 'tests/e2e/y.spec.ts');
  assert.equal(H.checkGroup('lint-workflows::live-data-lane'), 'lint-workflows::live-data-lane', 'a gate holds many unrelated rules');
  assert.equal(H.checkGroup('tsc'), 'tsc');
  const nowMs = Date.parse('2026-12-30T12:00:00Z');
  const note = (card, names, hAgo = 1) => ({ ms: nowMs - hAgo * 3600e3, card, names });
  const two = ['tests/unit/x.test.mjs::first', 'tests/unit/x.test.mjs::second'];
  const got = H.repeatRejections({ nowMs, handBacks: [note('BRO-1', two), note('BRO-2', [two[0]]), note('BRO-3', [two[1]])] });
  assert.equal(got.length, 1, 'one check, not two (Dec 28 2026: one cause would have filed two cards)');
  assert.deepEqual([got[0].name, got[0].cards, got[0].names], ['tests/unit/x.test.mjs', ['BRO-1', 'BRO-2', 'BRO-3'], two]);
  const { now } = H.confirmedBreaches({ nowMs, landed: [], summaries: [], ghRuns: [], login: null, handBacks: [note('BRO-1', two), note('BRO-2', two), note('BRO-3', two)] });
  const repeats = now.breaches.filter(H.isRepeatRejection);
  assert.equal(repeats.length, 1);
  assert.match(repeats[0].why, /tests\/unit\/x\.test\.mjs \[first; second\] \(cards BRO-1, BRO-2, BRO-3;/);
});

// The class guard for what went wrong: an alarm class was added (BRO-10027), reported as working,
// and could not file a card. Every class the health module can emit must now be either armed or
// listed as watch-only with the reason, so a new class cannot be silently watch-only.
test('every breach class is either armed or listed as watch-only with a reason', () => {
  const src = readFileSync(join(ROOT, 'scripts/lib/codex-lane-health.js'), 'utf8');
  const calls = [...src.matchAll(/\bbreach\(\s*'[a-z]+',\s*(`[^`]*`|'[^']*')/g)].map((m) => m[1]);
  assert.ok(calls.length >= 10, `found the breach() calls (${calls.length})`);
  assert.equal(calls.length, (src.match(/\bbreach\(\s*['"`]/g) || []).length, 'every breach() call names its lane and class as literals this test can read');
  const classes = calls.map((c) => (c.startsWith('`') ? c.slice(1, -1).replace(/\$\{REPEAT_REJECTION\}.*/, H.REPEAT_REJECTION) : c.slice(1, -1)));
  for (const cls of classes) {
    const armed = H.isArmedClass(cls);
    const watch = Object.prototype.hasOwnProperty.call(H.WATCH_ONLY_CLASSES, cls);
    assert.ok(armed !== watch, `${cls}: ${armed && watch ? 'listed as both armed and watch-only' : 'neither armed nor listed in WATCH_ONLY_CLASSES (scripts/lib/codex-lane-health.js): decide, and say why'}`);
    if (watch) assert.ok(H.WATCH_ONLY_CLASSES[cls].length > 20, `${cls}: the reason it files no card`);
  }
  for (const cls of Object.keys(H.WATCH_ONLY_CLASSES)) assert.ok(classes.includes(cls), `${cls} is listed as watch-only but the module no longer emits it`);
  assert.deepEqual([...H.ARMED_CLASSES], [H.REPEAT_REJECTION], 'arming another class starts a fix worker per card: change this line with the measured record');
});

test('the hourly job runs the alarm armed, passes the switches, and always saves the alert ledger', () => {
  const yml = readFileSync(join(ROOT, WORKFLOW), 'utf8');
  assert.match(yml, /node scripts\/codex-lane-alarm\.js --armed /, 'the scheduled run can file a card with no repo variable set');
  assert.match(yml, /CODEX_LANE_ALARM_LIVE: \$\{\{ vars\.CODEX_LANE_ALARM_LIVE \}\}/);
  assert.match(yml, /CODEX_LANE_REPEAT_ALARM_DISABLED: \$\{\{ vars\.CODEX_LANE_REPEAT_ALARM_DISABLED \}\}/);
  assert.match(yml, /CODEX_LANE_ALARM_INPUT_ALERT: \$\{\{ github\.event\.inputs\.alert \}\}/);
  const persist = /- name: Persist alert-router state\n\s+if: (.*)\n/.exec(yml);
  assert.ok(persist, 'the ledger step exists');
  assert.equal(persist[1], "${{ always() && vars.CODEX_LANE_ALARM_DISABLED != 'true' }}", 'a filed card whose ledger entry is not saved is filed again next hour');
  // The off switch is reachable from a cloud session (repo variables are otherwise 403 there).
  const { TOGGLES } = require('../../scripts/lib/repo-variable-toggle.js');
  assert.deepEqual(TOGGLES.CODEX_LANE_REPEAT_ALARM_DISABLED, ['true', 'false']);
});

test('the alarm script takes its mode and plan from the health module and gives repeat cards their own verify', () => {
  const src = readFileSync(join(ROOT, 'scripts/codex-lane-alarm.js'), 'utf8');
  assert.match(src, /alarmMode\(\{ armed: flag\('armed'\), alert: flag\('alert'\), env: process\.env \}\)/);
  assert.match(src, /alertPlan\(\{/);
  assert.match(src, /repeatOnly: flag\('repeat-only'\)/);
  const verify = /const VERIFY_REPEAT = 'VERIFY: node --test ([^']+)'/.exec(src);
  assert.ok(verify && existsSync(join(ROOT, verify[1])), 'the repeat cards\' VERIFY file exists');
  assert.match(readFileSync(join(ROOT, verify[1]), 'utf8'), /'--strict', '--repeat-only'/);
});
