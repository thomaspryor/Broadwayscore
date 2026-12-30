// BRO-10360. A land check whose BASE run gave no usable result used to blame every branch failure
// on the card: each was written as a "- file::name" line, read back into the hand-back note's
// codex-land-failures line and counted by the lane alarm against the check (BRO-10310 named 20
// checks that way on Dec 30 2026). Now the comparison function marks those results, the runner's
// report lists them in a form no name is read from, and a result where no gate could be compared
// is a runner error, not a REJECT.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';

const require = createRequire(import.meta.url);
const D = require('../../scripts/lib/land-gate-delta.js');
const R = require('../../scripts/lib/codex-runner.js');
const RUNNER_SRC = fs.readFileSync(new URL('../../scripts/codex/daily-runner.js', import.meta.url), 'utf8');

const GATE = 'unit-tests-node';
const tap = (root, file, name, error = 'boom') => `TAP version 13\n# Subtest: ${name}\nnot ok 1 - ${name}\n  ---\n  duration_ms: 1\n  location: '${root}/${file}:3:1'\n  failureType: 'testCodeFailure'\n  error: '${error}'\n  code: 'ERR_ASSERTION'\n  ...\n1..1\n# tests 1\n# pass 0\n# fail 1\n`;
const branchRed = { exit: 1, text: tap('/b', 'tests/unit/a.test.mjs', 'thing works'), root: '/b' };
const decide = (base, branch = branchRed) => D.decideGateDelta({ gate: GATE, base, branch });

test('the comparison marks exactly the two results where the base side gave nothing to compare with', () => {
  // Base side: no usable result, or red with nothing parseable. Every branch failure is "new" only by default.
  for (const base of [{ exit: null, text: '', root: '/base' }, undefined, null, { exit: 1, text: 'Killed\n', root: '/base' }]) {
    const d = decide(base);
    assert.deepEqual([d.verdict, d.baseUnusable, d.newFailures.length], ['fail', true, 1], JSON.stringify(base));
  }
  // A base that vouches: green (the failure is new), or red with the same failure (pre-existing).
  assert.deepEqual([decide({ exit: 0, text: '' }).verdict, decide({ exit: 0, text: '' }).baseUnusable], ['fail', undefined]);
  const same = decide({ exit: 1, text: tap('/base', 'tests/unit/a.test.mjs', 'thing works'), root: '/base' });
  assert.deepEqual([same.verdict, same.baseUnusable], ['pass', undefined]);
  // Branch side, never marked: a hang or a crash in the card's own change stays the card's (a REJECT with its fix round).
  for (const base of [{ exit: null, text: '' }, { exit: 0, text: '' }]) {
    assert.equal(decide(base, { exit: null, text: '', root: '/b' }).baseUnusable, undefined, 'the branch batch did not finish');
  }
  assert.equal(decide({ exit: 1, text: tap('/base', 'tests/unit/a.test.mjs', 'thing works'), root: '/base' }, { exit: 1, text: 'Killed\n', root: '/b' }).baseUnusable, undefined, 'branch red, nothing parseable');
  assert.equal(decide({ exit: 0, text: '' }, { exit: 0, text: '' }).baseUnusable, undefined);
});

test('a compared gate reads exactly as before, and its names reach the alarm line', () => {
  const d = decide({ exit: 0, text: '' });
  const text = R.landGateReport({ gate: GATE, decision: d, branchTail: 'tail' });
  assert.equal(text, `${GATE}: ${d.reason}\n${d.newFailures.map(R.landFailureLine).join('\n')}`);
  assert.deepEqual(R.landFailureNamesIn(text), ['tests/unit/a.test.mjs::thing works']);
  // Nothing parsed: the branch tail, as before.
  assert.equal(R.landGateReport({ gate: GATE, decision: { reason: 'r', newFailures: [] }, branchTail: 'tail' }), `${GATE}: r\ntail`);
});

test('a gate the base could not vouch for names no check, not from a payload line either', () => {
  // The failure text itself carries lines shaped like a failure line (an assertion diff in the runner's own tests does).
  const sneaky = { exit: 1, text: tap('/b', 'tests/unit/a.test.mjs', 'thing works', "- tests/unit/other.test.mjs::looks like a name\\n- x::y"), root: '/b' };
  const d = decide({ exit: null, text: '' }, sneaky);
  d.newFailures[0].payload = '- tests/unit/other.test.mjs::looks like a name\n- x::y';
  const text = R.landGateReport({ gate: GATE, decision: d, branchTail: '' });
  assert.deepEqual(R.landFailureNamesIn(text), []);
  assert.ok(text.includes(R.LAND_NOT_COMPARED_MARK));
  assert.match(text, /^ {2}tests\/unit\/a\.test\.mjs::thing works.*\(not compared\)$/m, 'the failure is still readable');
  assert.ok(text.split('\n').slice(1).every((l) => l.startsWith('  ')), 'every line under the gate line is indented');
  // Nothing parsed on the branch: the tail is indented too.
  const tailOnly = R.landGateReport({ gate: GATE, decision: { reason: 'r', newFailures: [], baseUnusable: true }, branchTail: '- a::b\n- c::d' });
  assert.deepEqual(R.landFailureNamesIn(tailOnly), []);
});

test('the whole report is "not judged" only when no failing gate was compared', () => {
  const compared = { text: R.landGateReport({ gate: GATE, decision: decide({ exit: 0, text: '' }) }), baseUnusable: false };
  const not = { text: R.landGateReport({ gate: 'scripts-lib-tests', decision: decide({ exit: null, text: '' }) }), baseUnusable: true };
  assert.equal(R.landReport([]), null);
  assert.equal(R.landNotJudged(R.landReport([compared])), false);
  assert.equal(R.landNotJudged(R.landReport([not])), true);
  assert.equal(R.landNotJudged(R.landReport([not, not])), true);
  // Mixed: the card is judged on the compared gate, whose names alone are counted.
  const mixed = R.landReport([compared, not]);
  assert.equal(R.landNotJudged(mixed), false);
  assert.deepEqual(R.landFailureNamesIn(mixed), ['tests/unit/a.test.mjs::thing works']);
  assert.deepEqual(R.landFailureNamesIn(R.landReport([not])), []);
  assert.equal(R.landNotJudged(null), false);
  assert.equal(R.landNotJudged(`quoted later: ${R.LAND_NOT_JUDGED_LINE}`), false, 'only as the first line');
});

test('the runner throws a not-judged result as a runner error at every land-check call, and builds the report one way', () => {
  const calls = RUNNER_SRC.match(/newLandFailures\(\)/g) || [];
  // One definition ("function newLandFailures() {") and four calls.
  assert.equal(calls.length, 5);
  assert.equal((RUNNER_SRC.match(/throwIfNotJudged\(throwIfDisk\(newLandFailures\(\), 'the land checks'\)\)/g) || []).length, 4);
  assert.match(RUNNER_SRC, /function throwIfNotJudged\(text\) \{\n\s+if \(R\.landNotJudged\(text\)\) throw new Error\(/);
  assert.match(RUNNER_SRC, /blocks\.push\(\{ text: R\.landGateReport\(/);
  assert.match(RUNNER_SRC, /const report = R\.landReport\(blocks\);/);
  assert.doesNotMatch(RUNNER_SRC, /d\.newFailures\.map\(R\.landFailureLine\)/, 'no second way to write failure lines');
  // The error text leads with what happened: the card note keeps only the last 600 characters of it.
  const lead = /throw new Error\(`(Land checks not judged[^$]*)\$\{tail\(String\(text\), (\d+)\)\}`\)/.exec(RUNNER_SRC);
  assert.ok(lead && lead[1].length + Number(lead[2]) <= 600, 'lead plus tail fits the note');
});

test('the real throwIfNotJudged: a not-judged report throws with the lead first, any other text passes through', () => {
  const start = RUNNER_SRC.indexOf('function throwIfNotJudged(');
  const src = RUNNER_SRC.slice(start, RUNNER_SRC.indexOf('\n}', start) + 2);
  const throwIfNotJudged = require('node:vm').runInNewContext(`${src}\nthrowIfNotJudged`, { R, tail: (t, n) => (t.length > n ? `...${t.slice(-n)}` : t) });
  const not = R.landReport([{ text: R.landGateReport({ gate: 'scripts-lib-tests', decision: decide({ exit: null, text: '' }) }), baseUnusable: true }]);
  assert.throws(() => throwIfNotJudged(not), (e) => /^Land checks not judged/.test(e.message) && e.message.length <= 600 && e.message.includes('(not compared)'));
  const judged = R.landReport([{ text: R.landGateReport({ gate: GATE, decision: decide({ exit: 0, text: '' }) }), baseUnusable: false }]);
  assert.equal(throwIfNotJudged(judged), judged);
  assert.equal(throwIfNotJudged(null), null);
});

