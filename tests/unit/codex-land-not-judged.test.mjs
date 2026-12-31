// BRO-10360. A land check whose BASE run gave no usable result used to blame every branch failure
// on the card: each was written as a "- file::name" line, read back into the hand-back note's
// codex-land-failures line and counted by the lane alarm against the check (BRO-10310 named 20
// checks that way on Dec 30 2026). Now the comparison function marks those results, the runner's
// report lists them in a form no name is read from, and a result where no gate could be compared
// goes back unjudged with Codex's finished change kept on the card (the out-of-time carry), not as a
// REJECT and not as a runner error that throws the work away.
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
  // A branch run that parsed to nothing is inconclusive on its own side, whatever the base did: one answer for all three bases.
  for (const base of [{ exit: 1, text: tap('/base', 'tests/unit/a.test.mjs', 'thing works'), root: '/base' }, { exit: 1, text: 'Killed\n', root: '/base' }, { exit: null, text: '' }, undefined]) {
    const d = decide(base, { exit: 1, text: 'Killed\n', root: '/b' });
    assert.deepEqual([d.verdict, d.baseUnusable, d.newFailures.length], ['fail', undefined, 0], `branch red, nothing parseable, base ${JSON.stringify(base)}`);
  }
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

const PATCH = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n';
const notJudgedReport = () => R.landReport([{ text: R.landGateReport({ gate: 'scripts-lib-tests', decision: decide({ exit: null, text: '' }) }), baseUnusable: true }]);
/** The runner's own throwIfNotJudged and unjudgedBy, run from its source. */
function runnerErrors() {
  const start = RUNNER_SRC.indexOf('class LandNotJudged extends Error {}');
  const endAt = RUNNER_SRC.indexOf('function unjudgedBy(e) {');
  const src = RUNNER_SRC.slice(start, RUNNER_SRC.indexOf('\n}\n', endAt) + 3);
  return require('node:vm').runInNewContext(`class LandWaitTimeout extends Error {}\n${src}\n({ throwIfNotJudged, unjudgedBy, LandNotJudged, LandWaitTimeout })`,
    { R, tail: (t, n) => (t.length > n ? `...${t.slice(-n)}` : t) });
}

test('the real throwIfNotJudged and unjudgedBy: not judged is its own error, and a card treats it like running out of time', () => {
  const E = runnerErrors();
  let thrown = null;
  try { E.throwIfNotJudged(notJudgedReport()); } catch (e) { thrown = e; }
  assert.ok(thrown instanceof E.LandNotJudged);
  assert.match(thrown.message, /^Land checks not judged/);
  assert.ok(thrown.message.length <= 600 && thrown.message.includes('(not compared)'));
  const judged = R.landReport([{ text: R.landGateReport({ gate: GATE, decision: decide({ exit: 0, text: '' }) }), baseUnusable: false }]);
  assert.equal(E.throwIfNotJudged(judged), judged);
  assert.equal(E.throwIfNotJudged(null), null);
  // What the card path does with each error from its land checks.
  const u = E.unjudgedBy(thrown);
  assert.deepEqual([u.outOfTime, u.notCompared], ['the land checks', thrown.message]);
  const t = E.unjudgedBy(new E.LandWaitTimeout('no time'));
  assert.deepEqual([t.outOfTime, t.notCompared], ['the land checks', null]);
  const other = new Error('No space left on device');
  assert.throws(() => E.unjudgedBy(other), (e) => e === other, 'any other error is still a runner error');
});

test('a not-compared card keeps Codex\'s finished change: the next run re-applies it and skips the Codex pass', () => {
  const seen = '```\nLand checks not judged (...): scripts-lib-tests: no base result to diff against\n  scripts/lib/a.test.mjs::x (not compared)\n```';
  const body = R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the land checks', hardStopMinutes: 112, report: '```\ndid it\n```', notCompared: seen });
  assert.ok(body.startsWith(R.SWF_CARRY_MARKER));
  assert.match(body, /^## Codex runner: land checks not compared, unjudged change carried to the next run$/m);
  assert.doesNotMatch(body, /hard stop|out of time/, 'it did not run out of time, and the note does not say so');
  assert.match(body, /nothing shows whether the change causes the failures/);
  assert.ok(body.includes('### Land checks (not compared with fresh main)') && body.includes('(not compared)'), 'what failed is on the card');
  const carry = R.parseSwfCarry([{ createdAt: new Date().toISOString(), body }], Date.now());
  assert.ok(carry && carry.unjudged && carry.unjudgedRuns === 1 && carry.patch === PATCH);
  assert.equal(R.resumeSkipsExec({ carry, committed: true }), true);
  // Not a Codex bounce, and no check is named for the alarm (either reader).
  assert.equal(R.isCodexBounce(body), false);
  assert.deepEqual([R.landFailureNames(body), R.landFailureNames(body, { legacy: true })], [[], []]);
  // The out-of-time carry is unchanged by the new argument.
  const oot = (o) => R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the review', hardStopMinutes: 112, report: 'r', ...o });
  assert.equal(oot({ notCompared: null }), oot({}));
  assert.match(oot({}), /^## Codex runner: out of time, unjudged change carried to the next run$/m);
});

test('a resumed not-compared card hands on Codex\'s report, not the last run\'s failures', () => {
  const seen = '```\nLand checks not judged (...): scripts-lib-tests: no base result to diff against\n  scripts/lib/a.test.mjs::x (not compared)\n```';
  const at = (ms, body) => ({ createdAt: new Date(ms).toISOString(), body });
  const now = Date.parse('2026-12-31T02:00:00Z');
  const first = R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the land checks', hardStopMinutes: 112, report: '```\ndid it\n```', notCompared: seen });
  const carry1 = R.parseSwfCarry([at(now, first)], now + 1);
  assert.match(carry1.findings, /did it/);
  assert.doesNotMatch(carry1.findings, /not compared|not judged|a\.test\.mjs/, 'the reviewer of the resumed run never sees stale failures');
  // The second run resumes, is not compared again, and writes its own note from what it was handed.
  const report2 = `(Resumed: ...)\n${carry1.findings}`;
  const second = R.outOfTimeBody({ attempt: carry1.attempt, patch: PATCH, outOfTime: 'the land checks', hardStopMinutes: 112, report: report2, notCompared: seen, priorUnjudged: carry1.unjudgedRuns });
  assert.equal(second.split(R.NOT_COMPARED_HEADING).length, 2, 'one record of the land checks, this run\'s');
  const carry2 = R.parseSwfCarry([at(now, first), at(now + 10, second)], now + 11);
  assert.ok(carry2.unjudged && carry2.unjudgedRuns === 2 && carry2.patch === PATCH);
  assert.doesNotMatch(carry2.findings, /not compared|not judged/);
  // Only the runner's own record is cut: the last one, and only from an unjudged carry.
  const quoting = R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the land checks', hardStopMinutes: 112, report: `changed the note\n${R.NOT_COMPARED_HEADING}\nand kept going`, notCompared: seen });
  assert.match(R.parseSwfCarry([at(now, quoting)], now + 1).findings, /and kept going$/, 'a report that quotes the heading keeps its text');
  // An out-of-time carry has no record of the runner's, so nothing is cut from it, whatever the report quotes.
  const ootQuoting = R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the review', hardStopMinutes: 112, report: `\`\`\`\nchanged the note\n${R.NOT_COMPARED_HEADING}\nand kept going\n\`\`\`` });
  assert.match(R.parseSwfCarry([at(now, ootQuoting)], now + 1).findings, /and kept going\n```$/, 'an out-of-time carry keeps the whole report');
  const swf = R.swfCarryBody({ attempt: 1, patch: PATCH, summary: `### Independent check\n1. fix a\n${R.NOT_COMPARED_HEADING}\n2. fix b` });
  assert.match(R.parseSwfCarry([at(now, swf)], now + 1).findings, /2\. fix b$/, 'a SHIP-WITH-FIXES carry hands on every finding');
  const oot = R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the review', hardStopMinutes: 112, report: '```\ndid it\n```' });
  assert.match(R.parseSwfCarry([at(now, oot)], now + 1).findings, /^### Codex report\n```\ndid it\n```$/);
});

test('a mixed report says which gates are confirmed; any other report adds nothing', () => {
  const compared = { text: R.landGateReport({ gate: GATE, decision: decide({ exit: 0, text: '' }) }), baseUnusable: false };
  const not = { text: R.landGateReport({ gate: 'scripts-lib-tests', decision: decide({ exit: null, text: '' }) }), baseUnusable: true };
  assert.match(R.landMixedNote(R.landReport([compared, not])), /Only the gates without a "not compared" mark are confirmed as new over fresh main/);
  assert.equal(R.landMixedNote(R.landReport([compared])), '');
  assert.equal(R.landMixedNote(R.landReport([not])), '', 'a not-judged report is never a REJECT');
  assert.equal(R.landMixedNote(null), '');
});

test('a comparison that stays broken is bounded: two carries, then a note that names no check and counts toward the cap', () => {
  const seen = '```\nLand checks not judged (...): x\n  - scripts/lib/a.test.mjs::looks like a name\n```';
  const body = (o) => R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the land checks', hardStopMinutes: 112, notCompared: seen, ...o });
  assert.ok(body({ priorUnjudged: 1 }).startsWith(R.SWF_CARRY_MARKER), 'the second carry');
  const plain = body({ priorUnjudged: R.UNJUDGED_CARRY_MAX });
  assert.ok(plain.startsWith(R.BOUNCED_MARKER));
  assert.match(plain, /^## Codex runner: land checks could not be compared with fresh main$/m);
  assert.match(plain, /the card's 3 runs in a row without a verdict/, 'counts unjudged runs of either kind, not comparison failures');
  assert.match(plain, /carried 2 times and is not carried again, so whoever takes the card redoes it/, 'the note does not pretend the change is kept');
  assert.equal(R.decodeCarriedPatch(plain), null);
  assert.doesNotMatch(plain, /hard stop/);
  assert.equal(R.bounceClassOf(plain), R.OUT_OF_TIME_CLASS, 'unjudged work: no 14-day wait, counts toward the cap');
  assert.deepEqual([R.landFailureNames(plain), R.landFailureNames(plain, { legacy: true })], [[], []]);
  const now = Date.parse('2026-12-31T02:00:00Z');
  assert.equal(R.codexBouncedRecently([{ createdAt: '2026-12-31T01:00:00Z', body: plain }], now), false);
  // Mixed with running out of time, the carries are counted together.
  assert.ok(R.outOfTimeBody({ attempt: 1, patch: PATCH, outOfTime: 'the review', hardStopMinutes: 112, priorUnjudged: R.UNJUDGED_CARRY_MAX }).startsWith(R.BOUNCED_MARKER));
});

test('two not-compared cards in one run stop the launch, and the run summary names them', () => {
  const base = { startedMs: 0, nowMs: 1, maxMinutes: 300, weeklyPct: 10, maxWeeklyPct: 85, rejectStreak: 0, doneRefusals: 0 };
  assert.equal(R.stopReason({ ...base, notCompared: 1 }), null);
  assert.match(R.stopReason({ ...base, notCompared: 2 }), /could not be compared with fresh main on 2 cards in this run/);
  assert.equal(R.stopReason(base), null);
  assert.deepEqual([R.notComparedStop(0), R.notComparedStop(1), R.notComparedStop(undefined)], [null, null, null]);
  assert.equal(R.notComparedStop(3), R.stopReason({ ...base, notCompared: 3 }), 'one wording, at the loop and after it');
  const empty = { landed: [], landedPartial: [], alreadyFixed: [], bounced: [], inReview: [], landFailed: [], crashed: [], recoveredStops: [], carried: [], outOfTime: [], wouldLand: [] };
  const summary = (stats) => R.runnerSummaryText({ heading: 'h', stats, worked: 0, skipped: 0, picks: [], stop: null, settingsLine: '', weeklyPct: null, checkCount: 0, checkSpentUsd: 0, checkByModel: {} });
  assert.match(summary({ ...empty, notCompared: ['BRO-1', 'BRO-2'] }), /^- Land checks could not be compared with fresh main, not judged \(back to Todo; the change is carried on the card for up to two runs\): BRO-1, BRO-2$/m);
  assert.doesNotMatch(summary({ ...empty, notCompared: [] }), /could not be compared/);
  assert.doesNotMatch(summary(empty), /could not be compared/, 'a tally without the list (an older caller) still prints');
});

test('the runner wires it: every land-check call can throw not-judged, a card carries it, a pull request reports an error', () => {
  const calls = RUNNER_SRC.match(/newLandFailures\(\)/g) || [];
  // One definition ("function newLandFailures() {") and four calls.
  assert.equal(calls.length, 5);
  assert.equal((RUNNER_SRC.match(/throwIfNotJudged\(throwIfDisk\(newLandFailures\(\), 'the land checks'\)\)/g) || []).length, 4);
  // The three card-path calls hand their error to unjudgedBy; none still treats only a timeout as unjudged.
  assert.equal((RUNNER_SRC.match(/throwIfNotJudged\(throwIfDisk\(newLandFailures\(\), 'the land checks'\)\)( : null)?; \} catch \(e\) \{ \(\{ outOfTime, notCompared \} = unjudgedBy\(e\)\); break; \}/g) || []).length, 3);
  assert.doesNotMatch(RUNNER_SRC, /catch \(e\) \{ if \(e instanceof LandWaitTimeout\) \{ outOfTime = 'the land checks'; break; \} throw e; \}/);
  // The hand-back: counted apart from out of time, the change kept, the note told why.
  const start = RUNNER_SRC.indexOf('if (outOfTime) {');
  const block = RUNNER_SRC.slice(start, RUNNER_SRC.indexOf('\n    }\n', start));
  assert.ok(block.includes('stats.notCompared.push(id)'));
  assert.ok(block.indexOf('stats.notCompared.push(id)') < block.indexOf('} else {') && block.indexOf('} else {') < block.indexOf('stats.outOfTime.push(id)'), 'one list or the other');
  assert.match(block, /R\.carryPatch\(WT, cardBase\)/);
  assert.match(block, /notCompared: notCompared \? fence\(tail\(R\.redactSecrets\(notCompared, process\.env\), 600\)\) : null/);
  assert.match(RUNNER_SRC, /notCompared: stats\.notCompared\.length,/, 'the loop gives the count to R.stopReason');
  // A plain count per run, no reset: the launch stops at the loop's top, and after the loop when it ended first.
  assert.doesNotMatch(RUNNER_SRC, /notComparedStreak|baseComparisons/);
  assert.match(RUNNER_SRC, /if \(stop && \(stats\.aborted \|\| stats\.doneRefusals \|\| diskLow \|\| R\.notComparedStop\(stats\.notCompared\.length\)\)\) stopAllSlots\(stop\);/, 'every slot of the launch shares fresh main');
  const after = RUNNER_SRC.slice(RUNNER_SRC.indexOf('await Promise.all(inFlight.map((e) => e.promise));'));
  assert.match(after, /^\s+if \(!stop\) stop = R\.notComparedStop\(stats\.notCompared\.length\);\n\s+if \(stats\.aborted \|\| stats\.doneRefusals \|\| R\.notComparedStop\(stats\.notCompared\.length\)\) stopAllSlots\(stop \|\|/m, 'the last pick or the slot limit ends the loop before its top');
  // A mixed report keeps the words around it true, at the fix prompt and in the REJECT.
  assert.equal((RUNNER_SRC.match(/R\.landMixedNote\(landFails\) \? /g) || []).length, 3, 'the fix prompt, the card REJECT and the pull-request rejection');
  // The pull-request path has nothing to carry: the throw reaches its catch, which reports an error (retried), never "rejected".
  const pr = RUNNER_SRC.indexOf("const landFails = throwIfNotJudged(throwIfDisk(newLandFailures(), 'the land checks'));");
  const prCatch = RUNNER_SRC.indexOf("say('error', { details: e && e.message ? e.message : String(e) });", pr);
  assert.ok(pr > 0 && prCatch > pr && !RUNNER_SRC.slice(pr, prCatch).includes('\nasync function '), 'same function');
  // One way to build the report.
  assert.match(RUNNER_SRC, /blocks\.push\(\{ text: R\.landGateReport\(/);
  assert.match(RUNNER_SRC, /const report = R\.landReport\(blocks\);/);
  assert.doesNotMatch(RUNNER_SRC, /d\.newFailures\.map\(R\.landFailureLine\)/, 'no second way to write failure lines');
  const lead = /throw new LandNotJudged\(`(Land checks not judged[^$]*)\$\{tail\(String\(text\)\.slice\(R\.LAND_NOT_JUDGED_LINE\.length\)\.trim\(\), (\d+)\)\}`\)/.exec(RUNNER_SRC);
  assert.ok(lead && lead[1].length + Number(lead[2]) <= 600, 'lead plus tail fits the note');
});
