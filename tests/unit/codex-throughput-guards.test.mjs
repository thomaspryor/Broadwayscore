// BRO-8838: guards for why Codex finished 1 card in ~30 runs on 2026-12-05/06.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRequire } from 'node:module';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const runnerSrc = () => readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
const blockAt = (src, marker) => {
  const start = src.indexOf(marker);
  assert.ok(start > 0, `${marker} exists`);
  return src.slice(start, src.indexOf('\n    }\n', start));
};

test('an out-of-time hand-back is not listed as SHIP-WITH-FIXES in the run summary', () => {
  // stats.carried feeds the summary line "SHIP-WITH-FIXES, fix round carried to the next run".
  // An unjudged change was never reviewed, so listing it there made six out-of-time runs read
  // as review verdicts on 2026-12-06.
  const block = blockAt(runnerSrc(), 'if (outOfTime) {');
  assert.ok(!/stats\.carried\.push/.test(block), 'out-of-time path must not push to stats.carried');
  assert.ok(/stats\.outOfTime\.push\(id\)/.test(block), 'it is still listed as out of time');
});

test('only the SHIP-WITH-FIXES carry-over pushes to stats.carried', () => {
  const src = runnerSrc();
  const pushes = src.match(/stats\.carried\.push\(/g) || [];
  assert.equal(pushes.length, 1);
  assert.ok(blockAt(src, 'if (carryOver) {').includes('stats.carried.push(id)'));
});
const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/codex-runner.js');

test('resumeSkipsExec: only a re-applied unjudged change skips the Codex exec', () => {
  const unjudged = { unjudged: true, patch: 'diff --git a/x b/x\n', attempt: 2, findings: '### Codex report' };
  assert.equal(R.resumeSkipsExec({ carry: unjudged, committed: true }), true);
  assert.equal(R.resumeSkipsExec({ carry: unjudged, committed: false }), false, 'patch did not apply: redo it');
  assert.equal(R.resumeSkipsExec({ carry: { ...unjudged, patch: null }, committed: true }), false, 'too large to carry: redo it');
  assert.equal(R.resumeSkipsExec({ carry: { ...unjudged, unjudged: false }, committed: true }), false, 'a SHIP-WITH-FIXES carry runs its fix round');
  assert.equal(R.resumeSkipsExec({ carry: null, committed: true }), false);
});

test('resumeSkipsExec round-trips a real out-of-time hand-back comment', () => {
  const patch = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n';
  const body = R.outOfTimeBody({ attempt: 1, patch, outOfTime: 'the review', hardStopMinutes: 112, report: '```\ndid it\n```' });
  const carry = R.parseSwfCarry([{ createdAt: new Date().toISOString(), body }], Date.now());
  assert.ok(carry && carry.unjudged && carry.patch === patch);
  assert.equal(R.resumeSkipsExec({ carry, committed: true }), true);
  assert.match(carry.findings, /did it/, 'the reviewer still gets the earlier Codex report');
});

test('the runner wires the skip, counted as exec #1', () => {
  const src = runnerSrc();
  assert.match(src, /skipFirstExec = R\.resumeSkipsExec\(\{ carry, committed \}\);/);
  const loop = src.slice(src.indexOf('if (skipFirstExec) {'), src.indexOf('else cx = await exec('));
  assert.ok(loop.includes('execs += 1') && loop.includes('skipFirstExec = false') && loop.includes('code: 0'));
});

test('BRO-8838: a REJECT of an empty attempt bounces at once; a REJECT with a diff still gets its fix round', () => {
  assert.equal(R.nextStep({ verdict: 'REJECT', hasDiff: false, attempt: 1 }), 'bounce');
  assert.equal(R.nextStep({ verdict: 'REJECT', hasDiff: true, attempt: 1 }), 'fix-round');
  assert.equal(R.nextStep({ verdict: 'REJECT', hasDiff: true, attempt: 2 }), 'bounce');
  assert.equal(R.nextStep({ verdict: 'SHIP-WITH-FIXES', hasDiff: true, attempt: 1 }), 'fix-round');
  // The environment-blocked retry still comes first.
  assert.equal(R.nextStep({ verdict: 'REJECT', hasDiff: false, attempt: 1, envBlocked: true }), 'env-retry');
});

test('BRO-8838: automated retry notes do not lift the Codex "changed nothing" park; an owner comment still does', () => {
  const { RECHECK_HANDOFF_MARKER } = require('../../scripts/lib/recheck-stamp.js');
  const { RECHECK_REOPEN_MARKER } = require('../../scripts/lib/recheck-reopen.js');
  const { RESCOPE_MARKER } = require('../../scripts/lib/dead-end-card-handler.js');
  const t0 = Date.parse('2026-12-05T10:00:00Z');
  const at = (h) => new Date(t0 + h * 3600e3).toISOString();
  const bounce = { createdAt: at(0), body: `${R.BOUNCED_MARKER}\n## Codex runner: not landed\n${R.bounceClassLine('blocked-no-change')}\n\n### Codex report\n\`\`\`\nNo files changed: the fix is in another repo.\n\`\`\`` };
  const now = t0 + 6 * 3600e3;
  assert.ok(R.codexFoundBlocked([bounce], now), 'the bounce alone parks the card');
  for (const note of [`${RECHECK_HANDOFF_MARKER}\nThe recheck still fails.`, `${RECHECK_REOPEN_MARKER} 2026-12-05 check failed`, `${RESCOPE_MARKER}: this card was paused 3 times`]) {
    assert.ok(R.codexFoundBlocked([bounce, { createdAt: at(1), body: note }], now), `still parked after: ${note.slice(0, 30)}`);
  }
  assert.equal(R.codexFoundBlocked([bounce, { createdAt: at(1), body: 'The app repo access is fixed now, try again.' }], now), null);
});

test('BRO-8838: Dependabot cards stay off Codex (it may not run npm install); ordinary "bump" titles stay eligible', () => {
  const skip = (title) => R.codexCardFit({ title, description: 'x', ladder: { minScore: -6 } }).skip;
  assert.equal(skip('Land Dependabot PR #1210: chore(deps): Bump the all-updates group across 1 directory with 14 updates'), 'dependency-update');
  assert.equal(skip('chore(deps-dev): bump eslint from 8.1.0 to 8.2.0'), 'dependency-update');
  assert.equal(skip('Fix the bump chart on the grosses page'), null);
  assert.equal(skip('Bump the review count badge size'), null);
});

test('BRO-8838 review: a recheck reopen after a structural bounce still releases it (only the no-change park ignores it)', () => {
  const { RECHECK_REOPEN_MARKER } = require('../../scripts/lib/recheck-reopen.js');
  const t0 = Date.parse('2026-12-05T10:00:00Z');
  const structural = { createdAt: new Date(t0).toISOString(), body: `${R.BOUNCED_MARKER}\n## Codex runner: not landed\n${R.bounceClassLine('already-fixed')}\n\nCodex says this is already fixed on main.` };
  const now = t0 + 6 * 3600e3;
  assert.equal(R.structuralBounceHolds([structural], now), true);
  const reopen = { createdAt: new Date(t0 + 3600e3).toISOString(), body: `${RECHECK_REOPEN_MARKER} 2026-12-05 the check failed again` };
  assert.equal(R.structuralBounceHolds([structural, reopen], now), false);
  assert.equal(R.isPersonComment(reopen.body), true);
});

test('BRO-8838: the copied retry-note markers match their sources (copied so the runner stays free of scraper imports)', () => {
  assert.deepEqual([...R.AUTOMATED_RETRY_NOTE_MARKERS], [
    require('../../scripts/lib/recheck-stamp.js').RECHECK_HANDOFF_MARKER,
    require('../../scripts/lib/recheck-reopen.js').RECHECK_REOPEN_MARKER,
    require('../../scripts/lib/dead-end-card-handler.js').RESCOPE_MARKER,
  ]);
});

test('BRO-8838: a land-preflight block after SHIP puts the preflight reason on the card and says the review passed', () => {
  const src = runnerSrc();
  const block = src.slice(src.indexOf("if (pre.decision === 'block') {"), src.indexOf('} else {', src.indexOf("if (pre.decision === 'block') {")));
  assert.match(block, /summary \+= `[^`]*### Land preflight blocked it/, 'the preflight message must be appended to the card summary');
  assert.match(src, /: landBlocked \? R\.LAND_BLOCKED_WHY/, 'a preflight block must not read "did not pass the checks"');
  assert.match(R.LAND_BLOCKED_WHY, /passed/);
  assert.match(src, /blocked: blockedText \|\| \(landBlocked \? check\.text : null\)/, 'the bounce class must see the preflight reason');
  assert.match(src, /node --test tests\/unit\/pending-fix-plans\.test\.mjs/, 'Codex is told to run the plan checks the preflight runs');
});

test('BRO-8838: a parked no-change card is counted once in the run summary (BRO-8728 was listed twice)', () => {
  const src = runnerSrc();
  const start = src.indexOf('stats.bounced.push(id);\n    let uiHeldRef');
  assert.ok(start > 0, 'the bounce count sits before the UI-hold ref');
  const rest = src.slice(start + 1, src.indexOf('crashReason = e && e.message', start));
  assert.doesNotMatch(rest, /stats\.bounced\.push/, 'no second bounce count on the park path');
});

test('BRO-8838: a card that deletes workflow files goes to the Claude lane (BRO-8728 cost a Codex slot)', () => {
  const fit = (title, description) => R.codexCardFit({ title, description, verify: 'node --test tests/unit/x.test.mjs', canDispatch: true });
  // BRO-8728's own wording, 2026-12-06: Codex found it may not touch workflows and parked it.
  assert.equal(fit('BSC Daily: Workflow coverage: never-run', 'DECISION NEEDED: Which two never-run automation jobs should be kept when the other five are deleted?').skip, 'workflow-edit');
  assert.equal(fit('Retire old jobs', 'Delete the 5 never-run workflows (review-sprint-plan.yml, verify-reviews.yml).').skip, 'workflow-edit');
  // A card that only reads workflow history, or deletes data, is still Codex's.
  assert.notEqual(fit('Workflow run-time report', 'Report how long each workflow ran this week.').skip, 'workflow-edit');
  assert.notEqual(fit('Drop stale cache rows', 'Delete the stale rows from data/cache.json.').skip, 'workflow-edit');
});

// BRO-8838 live batch 2026-12-06 20:47: BRO-8837 stopped because the review-gate ledger sits outside
// the Codex checkout, and BRO-8801 left no diff because one item needed a test path it may not add.
test('runner prompt tells Codex review records are not its job and partial work beats no diff', () => {
  const prompt = readFileSync(join(ROOT, "scripts/codex/runner-prompt.md"), "utf8");
  assert.match(prompt, /Review records are not yours[^\n]*review-gate\.mjs[^\n]*never a reason to stop/);
  assert.match(prompt, /Partial beats nothing[^\n]*REMAINING:[^\n]*allowed path[^\n]*Stopping with no diff[^\n]*is a reject/);
});

// BRO-8838 live 2026-12-06 23:14: BRO-8801/8837 were re-queued with a CODEX-OK comment after a blocked bounce,
// and the runner still skipped both as "Codex bounced it recently". The bounce note promises CODEX-OK sends it back.
test('a CODEX-OK comment after a Codex bounce lifts the bounced-recently ban; a plain comment does not', () => {
  const now = Date.parse('2026-12-06T23:14:52Z');
  const bounce = { createdAt: '2026-12-06T21:00:00Z', body: `${R.BOUNCED_MARKER || '<!-- codex-runner-bounced -->'}\n## Codex runner: blocked, nothing changed (parked)\n<!-- codex-bounce-class: blocked-no-change -->\nBLOCKED: x` };
  assert.equal(R.codexBouncedRecently([bounce], now), true);
  const ok = { createdAt: '2026-12-06T23:12:00Z', body: 'CODEX-OK: retry. The 20:47 bounce was a runner-prompt gap.' };
  assert.equal(R.codexBouncedRecently([bounce, ok], now), false);
  const later = { createdAt: '2026-12-06T23:30:00Z', body: bounce.body };
  assert.equal(R.codexBouncedRecently([bounce, ok, later], now + 3600e3), true, 'a new bounce after the CODEX-OK bans it again');
  const mention = { createdAt: '2026-12-06T23:12:00Z', body: 'Outcome: a CODEX-OK line would send it back.' };
  assert.equal(R.codexBouncedRecently([bounce, mention], now), true, 'CODEX-OK mid-sentence is not a go');
});

// BRO-9921: the plain out-of-time hand-back carried no marker, so nothing counted it and a card could cycle
// carry, carry, plain for ever (BRO-9571: 17 runs in four days). Built from the real note, never a copied string.
test('a card that keeps running out of time is bounded: the plain hand-back is an out-of-time bounce that counts toward the cap (BRO-9921)', () => {
  const now = Date.parse('2026-12-24T02:00:00Z');
  const at = (iso, body) => ({ createdAt: iso, body });
  const claim = (iso) => at(iso, `Claimed by https://claude.ai/code/session_01ABC at ${iso}\nWorker model: codex`);
  const patch = 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n';
  const body = (o) => R.outOfTimeBody({ attempt: 1, outOfTime: 'the site build and the review', hardStopMinutes: 112, ...o });
  const carry1 = body({ patch });
  const carry2 = body({ patch, priorUnjudged: 1 });
  const plain = body({ patch, priorUnjudged: 2 });
  // Carries are Codex's own unfinished work: never a bounce. They do count as hand-backs (BRO-10428).
  for (const c of [carry1, carry2]) assert.equal(R.isCodexBounce(c), false);
  assert.equal(R.isCodexBounce(plain), true);
  assert.equal(R.bounceClassOf(plain), R.OUT_OF_TIME_CLASS);
  assert.match(plain, /free for any worker, Codex included/);
  const cycle1 = [claim('2026-12-20T19:01:00Z'), at('2026-12-20T20:47:00Z', carry1), claim('2026-12-20T20:59:00Z'), at('2026-12-20T22:39:00Z', carry2), claim('2026-12-20T22:57:00Z'), at('2026-12-20T23:27:00Z', plain)];
  const two = cycle1.slice(0, 4);
  assert.equal(R.codexBouncedRecently(two, now), false, 'two carries: Codex may try again, in either lane');
  assert.equal(R.leaveToCodex({ title: 'Fix the thing', description: 'small', comments: { nodes: two } }, { nowMs: now }), true, 'still left for Codex');
  // BRO-10428: the third hand-back caps the card, whatever its kind. It used to take two full cycles, six runs.
  assert.equal(R.codexBounceCapped(cycle1, now), true);
  assert.equal(R.leaveToCodex({ title: 'Fix the thing', description: 'small', comments: { nodes: cycle1 } }, { nowMs: now }), false);
  // A later time-out on top of it says so too.
  const secondNow = Date.parse('2026-12-21T11:39:00Z');
  const before2 = [...cycle1, claim('2026-12-21T06:56:00Z'), at('2026-12-21T07:32:00Z', carry1), claim('2026-12-21T08:56:00Z'), at('2026-12-21T10:11:00Z', carry2), claim('2026-12-21T10:57:00Z')];
  const plain2 = body({ patch, priorUnjudged: 2, comments: before2, nowMs: secondNow });
  assert.match(plain2, /stays with the Claude lane until a person comments or a CODEX-OK line sends it back/);
  assert.doesNotMatch(plain2, /free for any worker/);
  const capped = [...before2, at('2026-12-21T11:39:00Z', plain2)];
  assert.equal(R.codexBounceCapped(capped, now), true);
  assert.equal(R.codexBouncedRecently(capped, now), true, 'the claim-time re-check and both pickers read this');
  assert.equal(R.leaveToCodex({ title: 'Fix the thing', description: 'small', comments: { nodes: capped } }, { nowMs: now }), false, 'the Claude lane no longer leaves it for Codex');
  // The existing lifts apply: a CODEX-OK line or a person's comment after the newest bounce.
  assert.equal(R.codexBouncedRecently([...capped, at('2026-12-22T00:00:00Z', 'CODEX-OK: the gate is fixed, try again.')], now), false);
  assert.equal(R.codexBounceCapped([...capped, at('2026-12-22T00:00:00Z', 'Tom: give Codex one more go at this.')], now), false);
  // An earlier Codex failure plus one timeout is the cap too, and the note is still true for it.
  const reject = at('2026-12-19T05:00:00Z', `${R.BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n${R.bounceClassLine('genuine-failure')}\n\n1 Codex attempt(s) did not pass the checks.`);
  assert.match(body({ patch: '', comments: [reject], nowMs: now }), /handed this card back 2 times or more/);
  // No history passed: the note never claims a cap it cannot see.
  assert.match(body({ patch: '' }), /free for any worker, Codex included/);
  // The carry-evidence reader still files the new note under plain hand-backs.
  const E = require('../../scripts/lib/handback-carry-evidence.js');
  assert.equal(E.classify([{ createdAt: '2026-12-21T11:39:00Z', body: plain2, issue: 'BRO-1' }]).plain, 0, 'the hand-over keeps the change, so it is no lost work');
  assert.deepEqual([E.classify([{ createdAt: '2026-12-21T11:39:00Z', body: plain, issue: 'BRO-1' }]).plain, E.classify([{ createdAt: '2026-12-21T07:32:00Z', body: carry1, issue: 'BRO-1' }]).carried], [1, 1]);
});

test('the site-build gate reserves the build and the review, not the land checks a second time (BRO-9921)', () => {
  const min = 60_000;
  const run = { hardEndMs: 112 * min, wrapUpMs: 8 * min, siteBuildMs: 20 * min };
  assert.equal(R.siteBuildFits({ ...run, nowMs: 35 * min }), true);
  assert.equal(R.siteBuildFits({ ...run, nowMs: 74 * min }), true, 'exactly the build and the review');
  assert.equal(R.siteBuildFits({ ...run, nowMs: 75 * min }), false, 'a review the hard stop would cut is never started');
  assert.equal(R.siteBuildFits({ ...run, hardEndMs: Infinity, nowMs: 500 * min }), true, 'no hard stop, no gate');
  // The runner: both gates and the wait for the build slot ask this one question, and a wait that outlasts it is an
  // unjudged hand-back (LandWaitTimeout), never a "stopped mid-card" crash note.
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../scripts/codex/daily-runner.js'), 'utf8');
  assert.doesNotMatch(src, /SITE_BUILD_MS \+/, 'no hand-rolled site-build sum left in the runner');
  assert.equal((src.match(/if \(!siteBuildFitsNow\(\)\) \{ outOfTime = 'the site build and the review'; break; \}/g) || []).length, 2);
  assert.equal((src.match(/try \{ buildFail = throwIfDisk\(siteBuildFailure\(\), 'the site build'\); \} catch \(e\) \{ if \(e instanceof LandWaitTimeout\) \{ outOfTime = 'the site build and the review'; break; \} throw e; \}/g) || []).length, 2);
  const fn = src.slice(src.indexOf('function siteBuildFailure()'), src.indexOf('// main\'s land-preflight.mjs'));
  assert.match(fn, /R\.judgeSiteBuild\(\{ fits: siteBuildFitsNow, buildBranch: \(\) => buildIn\(WT\), buildBase: \(\) => \{ prepareBase\(\); return buildIn\(BASE_WT\); \} \}\)/);
  assert.match(fn, /if \(j\.outOfTime\) throw new LandWaitTimeout\(/);
  assert.match(fn, /return j\.failure;/);
  assert.match(fn, /timings\.locked\('build', enter => withLandMutex\(enter, siteBuildFitsNow\), \(\) => \{/);
  assert.match(src, /timings\.locked\('land', enter => withLandMutex\(enter\), \(\) => \{ started = Date\.now\(\); return newLandFailuresNow\(\); \}\)/);
  assert.match(src, /priorUnjudged: carry \? carry\.unjudgedRuns : 0, comments, nowMs: Date\.now\(\) \}\)/, 'the hand-back note is given the card history');
});

test('the site build asks for time before EACH build: a red build never starts a comparison build the clock cannot hold (BRO-9921)', () => {
  // A scripted clock: each build takes its full 20 minutes of a run that ends (wrap-up taken off) at minute 104.
  const min = 60_000;
  const play = ({ startMin, branch, base }) => {
    let now = startMin * min;
    const ran = [];
    const fits = () => R.siteBuildFits({ nowMs: now, hardEndMs: 112 * min, wrapUpMs: 8 * min, siteBuildMs: 20 * min });
    const build = (name, result) => () => { ran.push(name); now += 20 * min; return result; };
    return { j: R.judgeSiteBuild({ fits, buildBranch: build('branch', branch), buildBase: build('base', base) }), ran, leftMin: 104 - now / min };
  };
  // Green at the tightest moment the gate allows: one build, and the review's 10 minutes are still there.
  let p = play({ startMin: 74, branch: null, base: null });
  assert.deepEqual([p.j, p.ran, p.leftMin], [{ failure: null }, ['branch'], 10]);
  // Red at that same moment: the comparison build would run past the end. Before this
  // check both builds ran (the gate reserved one), and the run reached its wrap-up with the card mid-build.
  p = play({ startMin: 74, branch: 'TS2322', base: null });
  assert.deepEqual([p.j, p.ran, p.leftMin], [{ outOfTime: 'before the comparison build on fresh main' }, ['branch'], 10]);
  // Red with room for both: main builds, so the failure is Codex's; main red too, so it is not.
  p = play({ startMin: 30, branch: 'TS2322', base: null });
  assert.deepEqual([p.j, p.ran, p.leftMin], [{ failure: 'TS2322' }, ['branch', 'base'], 34]);
  p = play({ startMin: 30, branch: 'TS2322', base: 'ENOSPC' });
  assert.deepEqual([p.j, p.ran], [{ failure: null, baseFailure: 'ENOSPC' }, ['branch', 'base']]);
  // The wait for the build slot used the time up: nothing is built.
  p = play({ startMin: 75, branch: null, base: null });
  assert.deepEqual([p.j, p.ran], [{ outOfTime: 'before the build' }, []]);
});

test('a REJECT the run had no time to fix does not start the 14-day wait, but still counts toward the cap (BRO-8857)', () => {
  const now = Date.parse('2026-12-07T02:00:00Z');
  const note = (cls, iso) => ({ createdAt: iso, body: `${R.BOUNCED_MARKER}\n## Codex runner: not landed, left for the Claude worker\n${R.bounceClassLine(cls)}\n\n1 Codex attempt(s) did not pass the checks.\n\n(The run had no time left for another round.)` });
  assert.equal(R.OUT_OF_TIME_CLASS, 'out-of-time');
  assert.equal(R.codexBouncedRecently([note('out-of-time', '2026-12-06T05:36:54Z')], now), false, 'out-of-time alone: Codex may retry now');
  assert.equal(R.codexBouncedRecently([note('genuine-failure', '2026-12-06T05:36:54Z')], now), true, 'a genuine failure still waits');
  assert.equal(R.codexBouncedRecently([note('out-of-time', '2026-12-05T05:00:00Z'), note('out-of-time', '2026-12-06T05:00:00Z')], now), true, 'two bounces hit the cap');
  const f = (o) => R.outOfTimeBounceClass({ verdict: 'REJECT', hasDiff: true, rejectRunEnd: true, raw: 'genuine-failure', ...o });
  assert.equal(f({}), 'out-of-time');
  assert.equal(f({ hasDiff: false }), 'genuine-failure', 'no change: nothing was close');
  assert.equal(f({ verdict: 'SHIP-WITH-FIXES' }), 'genuine-failure', 'SWF carries instead');
  assert.equal(f({ rejectRunEnd: false }), 'genuine-failure', 'CODEX_REJECT_RUN_END=0: the per-card budget, not the run, ran out');
  assert.equal(f({ raw: 'mac-or-private' }), 'mac-or-private', 'a specific blocker wins');
  assert.match(runnerSrc(), /R\.outOfTimeBounceClass\(\{ \.\.\.rejectOutOfTime, raw: bounceClassRaw \}\)/, 'the runner labels bounces through the helper');
});

// BRO-8916: 30 of ~44 classed Codex send-backs in a week were blocked-no-change. Replay over the last 30 days
// (66 such cards): the picker skipped 3 before this change and 25 after; of the 52 cards Codex closed or partly
// landed in the same weeks, the same one (a Dependabot landing) was skipped before and after.
const fit = (over) => R.codexCardFit({ title: 'Fix the thing', description: '', verify: '', comments: [], canDispatch: true, dataRouteLocked: false, reviewTextsLocked: false, ...over });

test('a recurrence-detector --check-class card is skipped: its quiet window cannot be shortened by code', () => {
  const verify = 'node scripts/recurrence-detector.js --check-class stuck-pipeline-items --quiet';
  assert.equal(fit({ title: 'Root cause: "Stuck pipeline items" keeps coming back (5 cards in 30 days)', description: `## Acceptance criteria\n\nVERIFY: ${verify}` }).skip, 'recurrence-quiet-window');
  assert.equal(fit({ title: 'Root cause: x keeps coming back', description: 'no verify line here', verify }).skip, 'recurrence-quiet-window', 'the verify argument counts too');
  assert.equal(fit({ title: 'Root cause: x', description: `CODEX-OK\nVERIFY: ${verify}` }).skip, null, 'CODEX-OK lifts it');
  assert.notEqual(fit({ title: 'Fix recurrence detector output', description: 'Edit scripts/recurrence-detector.js to print the class name.' }).skip, 'recurrence-quiet-window');
});

test('a card that checks the first scheduled run, or sits in the app repo or ~/.claude, is skipped', () => {
  assert.equal(fit({ title: 'Check the first scheduled Monday growth brief run (BRO-8688 follow-up)' }).skip, 'waits-on-later-event');
  assert.equal(fit({ title: 'Feedback autopilot requeues items', description: 'Repo: \\~/BroadwayScorecard-app. scripts/feedback/overnight.js' }).skip, 'other-repo');
  assert.equal(fit({ title: 'Cloud parity drift: 7 repo copies differ from ~/.claude' }).skip, 'other-repo');
});

test('cards Codex really closed in the replay window are not skipped by the new rules', () => {
  for (const title of ['BSC Daily: Data freshness: shows missing poster/synopsis/tickets', 'Tour candidate: A Christmas Carol national tour', 'Recheck 2026-11-29: 1 done claim no longer hold on main', 'Fix scheduled run: audit-provisional-venues.yml red (the-merry-wives-of-windsor-2026 venue)', 'Live-data test failing: hub shows with a closingDate carry a closingDateSource']) {
    const r = fit({ title, description: 'VERIFY: node --test scripts/lib/some.test.mjs' });
    assert.ok(!['recurrence-quiet-window', 'other-repo', 'waits-on-later-event'].includes(r.skip), `${title}: ${r.skip}`);
  }
});

test('BRO-9517: a card two earlier non-Codex workers claimed and left open goes to Claude, not Codex', () => {
  const R = createRequire(import.meta.url)(join(ROOT, 'scripts/lib/codex-runner.js'));
  const nowMs = Date.parse('2026-12-18T12:00:00Z');
  const claim = (day, extra = '') => ({ createdAt: `2026-12-${day}T03:00:00.000Z`, body: `Claimed by https://claude.ai/code/session_01abc${day} at 2026-12-${day}T03:00:00.000Z${extra}` });
  const card = { title: 'Weekly count email misses one outlet', description: 'Fix the count.\n\nVERIFY: node --test tests/unit/x.test.mjs', nowMs, canDispatch: true, dataRouteLocked: false };
  const fit = (comments) => R.codexCardFit({ ...card, comments });

  assert.equal(fit([claim('01')]).skip, null, 'one earlier worker is an ordinary card');
  assert.equal(fit([claim('01'), claim('02')]).skip, 'worked-over');
  assert.match(fit([claim('01'), claim('02')]).why[0], /2 earlier workers/);
  // One session that claims twice (a resume) is one worker, not two.
  const again = { createdAt: '2026-12-02T03:00:00.000Z', body: 'Claimed by https://claude.ai/code/session_01abc01 at 2026-12-02T03:00:00.000Z\nWorker model: sonnet' };
  assert.equal(fit([claim('01'), again]).skip, null);
  assert.equal(R.workedOverClaims([claim('01'), again, claim('03')]), 2);
  // Codex's own earlier claims are its retries and fix rounds, never a reason to hand the card away.
  assert.equal(fit([claim('01'), claim('02', '\nWorker model: codex'), claim('03', '\nWorker model: codex')]).skip, null);
  // A person's note or a dispatch receipt is not a session claim.
  assert.equal(fit([claim('01'), { createdAt: '2026-12-02T03:00:00.000Z', body: 'Claimed by me, looking tomorrow' }, { createdAt: '2026-12-03T03:00:00.000Z', body: 'Dispatched to a worker' }]).skip, null);
  // CODEX-OK sends it back to Codex for good (it lifts every judgment skip).
  assert.equal(fit([claim('01'), claim('02'), { createdAt: '2026-12-03T03:00:00.000Z', body: 'CODEX-OK the rest is code' }]).skip, null);
  // A retry note resets the count the same way.
  assert.equal(fit([claim('01'), claim('02'), { createdAt: '2026-12-03T03:00:00.000Z', body: `${R.RETRY_MARKER}\nretry` }]).skip, null);
  // ...and two fresh workers after the retry note make it worked over again.
  assert.equal(fit([claim('01'), claim('02'), { createdAt: '2026-12-03T03:00:00.000Z', body: `${R.RETRY_MARKER}\nretry` }, claim('04'), claim('05')]).skip, 'worked-over');
  assert.equal(fit([claim('01'), claim('02'), { createdAt: '2026-12-03T03:00:00.000Z', body: `${R.RETRY_MARKER}\nretry` }, claim('04')]).skip, null);
  // A pending SHIP-WITH-FIXES round is Codex's own unfinished work.
  assert.notEqual(fit([claim('01'), claim('02'), { createdAt: '2026-12-17T03:00:00.000Z', body: `${R.SWF_CARRY_MARKER}\ncarry` }]).skip, 'worked-over');
  // Mac and GitHub-runner claims count like cloud ones.
  assert.equal(fit([
    { createdAt: '2026-12-01T03:00:00.000Z', body: 'Claimed by local session 1643 on Toms-Mac-Studio.local at 2026-12-01T03:00:00.000Z' },
    { createdAt: '2026-12-02T03:00:00.000Z', body: 'Claimed by a session on runnervm7aw5e at 2026-12-02T03:00:00.000Z' },
  ]).skip, 'worked-over');
  // A host-only claim names a machine, not a session: two of them on one host are two workers.
  assert.equal(fit(['01', '02'].map((d) => ({ createdAt: `2026-12-${d}T03:00:00.000Z`, body: `Claimed by a session on build-host at 2026-12-${d}T03:00:00.000Z` }))).skip, 'worked-over');
  assert.equal(R.workedOverClaims([claim('01'), claim('02')], { env: { CODEX_WORKED_OVER_SKIP_DISABLED: '1' } }), 0, 'kill switch');
  // The Claude worker stops leaving such a card to Codex, so it is not stranded.
  assert.equal(R.leaveToCodex({ ...card, priority: 3, comments: { nodes: [claim('01'), claim('02')] } }, { nowMs }), false);
  assert.equal(R.leaveToCodex({ ...card, priority: 3, comments: { nodes: [claim('01')] } }, { nowMs }), true);
});
