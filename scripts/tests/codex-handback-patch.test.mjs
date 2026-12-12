// BRO-8497: an out-of-time hand-back carries Codex's committed change so the next claim resumes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('../lib/codex-runner.js');
const { makeTmpDir } = require('../lib/tmpdir-for-tests.js');

function repoWithCommit(t) {
  const d = makeTmpDir(t, 'bro8497-');
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); g('add', '-A'); g('commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\n'); fs.writeFileSync(path.join(d, 'b.txt'), 'new\n'); g('add', '-A'); g('commit', '-qm', 'codex');
  return { d, base, g };
}

test('out-of-time hand-back with a change is a carry note the next claim parses', (t) => {
  const { d, base } = repoWithCommit(t);
  const patch = R.carryPatch(d, base);
  assert.match(patch, /\+two/);
  const body = R.outOfTimeBody({ attempt: 2, patch, outOfTime: 'the review', hardStopMinutes: 180, report: 'did it' });
  assert.ok(body.startsWith(R.SWF_CARRY_MARKER));
  const carry = R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now());
  assert.equal(carry.unjudged, true);
  assert.equal(carry.attempt, 2);
  assert.equal(carry.patch, patch);
});

test('the carried patch applies to a fresh checkout of the base', (t) => {
  const { d, base, g } = repoWithCommit(t);
  const body = R.outOfTimeBody({ attempt: 1, patch: R.carryPatch(d, base), outOfTime: 'the land checks', hardStopMinutes: 180 });
  const carry = R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now());
  g('checkout', '-q', base);
  execFileSync('git', ['apply', '--index', '-'], { cwd: d, input: carry.patch });
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'one\ntwo\n');
});

test('no change: the plain hand-back note, nothing to resume', (t) => {
  const body = R.outOfTimeBody({ attempt: 1, patch: '', outOfTime: 'the review', hardStopMinutes: 180 });
  assert.equal(R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now()), null);
});

test('a SHIP-WITH-FIXES carry is still judged (not unjudged)', (t) => {
  const { d, base } = repoWithCommit(t);
  const body = R.swfCarryBody({ attempt: 1, patch: R.carryPatch(d, base), summary: 'x' });
  assert.equal(R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now()).unjudged, false);
});

test('a card that timed out twice in a row is not carried a third time', (t) => {
  const { d, base } = repoWithCommit(t);
  const patch = R.carryPatch(d, base);
  const one = R.outOfTimeBody({ attempt: 1, patch, outOfTime: 'the review', hardStopMinutes: 180 });
  const c1 = R.parseSwfCarry([{ body: one, createdAt: new Date().toISOString() }], Date.now());
  assert.equal(c1.unjudgedRuns, 1);
  const two = R.outOfTimeBody({ attempt: 1, patch, outOfTime: 'the review', hardStopMinutes: 180, priorUnjudged: c1.unjudgedRuns });
  const c2 = R.parseSwfCarry([{ body: two, createdAt: new Date().toISOString() }], Date.now());
  assert.equal(c2.unjudgedRuns, 2);
  const three = R.outOfTimeBody({ attempt: 1, patch, outOfTime: 'the review', hardStopMinutes: 180, priorUnjudged: c2.unjudgedRuns });
  assert.equal(R.parseSwfCarry([{ body: three, createdAt: new Date().toISOString() }], Date.now()), null);
});

test('a kind line inside the reviewer findings does not turn a judged carry into an unjudged one', (t) => {
  const body = R.swfCarryBody({ attempt: 1, patch: 'diff --git a/x b/x\n', summary: 'finding text\nkind: unjudged\nmore' });
  assert.equal(R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now()).unjudged, false);
});

test('an unjudged carry gets no too-broad bonus, a judged one does', (t) => {
  const mk = (b) => [{ body: b, createdAt: new Date().toISOString() }];
  const un = R.outOfTimeBody({ attempt: 1, patch: 'diff --git a/x b/x\n', outOfTime: 'the review', hardStopMinutes: 180 });
  const sw = R.swfCarryBody({ attempt: 1, patch: 'diff --git a/x b/x\n', summary: 's' });
  const args = { title: 'fix thing', description: 'x', verify: 'node --test a.test.mjs', nowMs: Date.now() };
  const f = R.codexCardFit;
  {
    const a = f({ ...args, comments: mk(un) }), b = f({ ...args, comments: mk(sw) });
    assert.ok(!a.why.includes('swf-carry') && b.why.includes('swf-carry'));
  }
});

test('daily-runner uses outOfTimeBody on the hand-back and resumes an unjudged carry at the same attempt', (t) => {
  const src = fs.readFileSync(new URL('../codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(src, /R\.outOfTimeBody\(/);
  assert.match(src, /carry\.unjudged \? carry\.attempt/);
});
