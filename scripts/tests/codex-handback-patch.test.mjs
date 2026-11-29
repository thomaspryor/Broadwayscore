// BRO-8497: an out-of-time hand-back carries Codex's committed change so the next claim resumes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('../lib/codex-runner.js');

function repoWithCommit() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8497-'));
  const g = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: d, encoding: 'utf8' });
  g('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(d, 'a.txt'), 'one\n'); g('add', '-A'); g('commit', '-qm', 'base');
  const base = g('rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(d, 'a.txt'), 'one\ntwo\n'); fs.writeFileSync(path.join(d, 'b.txt'), 'new\n'); g('add', '-A'); g('commit', '-qm', 'codex');
  return { d, base, g };
}

test('out-of-time hand-back with a change is a carry note the next claim parses', () => {
  const { d, base } = repoWithCommit();
  const patch = R.carryPatch(d, base);
  assert.match(patch, /\+two/);
  const body = R.outOfTimeBody({ attempt: 2, patch, outOfTime: 'the review', hardStopMinutes: 180, report: 'did it' });
  assert.ok(body.startsWith(R.SWF_CARRY_MARKER));
  const carry = R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now());
  assert.equal(carry.unjudged, true);
  assert.equal(carry.attempt, 2);
  assert.equal(carry.patch, patch);
});

test('the carried patch applies to a fresh checkout of the base', () => {
  const { d, base, g } = repoWithCommit();
  const body = R.outOfTimeBody({ attempt: 1, patch: R.carryPatch(d, base), outOfTime: 'the land checks', hardStopMinutes: 180 });
  const carry = R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now());
  g('checkout', '-q', base);
  execFileSync('git', ['apply', '--index', '-'], { cwd: d, input: carry.patch });
  assert.equal(fs.readFileSync(path.join(d, 'a.txt'), 'utf8'), 'one\ntwo\n');
});

test('no change: the plain hand-back note, nothing to resume', () => {
  const body = R.outOfTimeBody({ attempt: 1, patch: '', outOfTime: 'the review', hardStopMinutes: 180 });
  assert.equal(R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now()), null);
});

test('a SHIP-WITH-FIXES carry is still judged (not unjudged)', () => {
  const { d, base } = repoWithCommit();
  const body = R.swfCarryBody({ attempt: 1, patch: R.carryPatch(d, base), summary: 'x' });
  assert.equal(R.parseSwfCarry([{ body, createdAt: new Date().toISOString() }], Date.now()).unjudged, false);
});

test('daily-runner uses outOfTimeBody on the hand-back and resumes an unjudged carry at the same attempt', () => {
  const src = fs.readFileSync(new URL('../codex/daily-runner.js', import.meta.url), 'utf8');
  assert.match(src, /R\.outOfTimeBody\(/);
  assert.match(src, /carry\.unjudged \? carry\.attempt/);
});
