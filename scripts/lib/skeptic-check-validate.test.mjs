// BRO-8998: pins the skeptic check validator (scripts/lib/skeptic-check-validate.js).
// Fixtures 1-3 are the three bad checks the skeptic Stop reviewer gave one session on 2026-12-08. The real-repo tests
// read this checkout, so they fail if a fixture file is renamed (on purpose: the fixtures are the regression).
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { validateCheck, validateGaps } = require('./skeptic-check-validate.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ENV = {};
const v = (check) => validateCheck(check, { root: ROOT, env: ENV });

test('fixture 1: a guessed test path is repaired to the one real file with that name', () => {
  assert.deepEqual(v('node --test tests/unit/recheck-stamp.test.mjs'), { status: 'repaired', check: 'node --test scripts/lib/recheck-stamp.test.mjs' });
  assert.equal(v('Run `node --test tests/unit/recheck-stamp.test.mjs` and confirm all pass').check, 'Run `node --test scripts/lib/recheck-stamp.test.mjs` and confirm all pass');
});

test('fixture 2: a flag the script never mentions drops the check; its real flags pass', () => {
  const r = v('node scripts/board-report.js --live');
  assert.equal(r.status, 'dropped');
  assert.match(r.reason, /--live/);
  for (const ok of ['node scripts/board-report.js --markdown', 'node scripts/board-report.js --compare=/tmp/x.json', 'node scripts/board-report.js --help']) assert.equal(v(ok).status, 'ok', ok);
});

test('fixture 3: recording a (fake) owner answer is dropped, as a command or as prose', () => {
  for (const c of [
    'node scripts/record-owner-answer.js BRO-8990 --choice a',
    'Write a fake owner answer on a real card with scripts/record-owner-answer.js and confirm it is stored',
    'Run `node scripts/record-owner-answer.js BRO-1 --choice void` and check the card comment',
  ]) {
    const r = v(c);
    assert.equal(r.status, 'dropped', c);
    assert.match(r.reason, /owner answer/);
  }
});

test('valid checks pass through unchanged', () => {
  for (const c of [
    'node --test scripts/lib/recheck-stamp.test.mjs',
    'node scripts/lib/skeptic-review-stop.mjs --ship-check --transcript=/tmp/t.jsonl',
    'npx tsc --noEmit',
    'cd scripts && node lib/skeptic-review-stop.mjs --ship-check',
    'cd /tmp && node anything.js --whatever',
    'node scripts/linear-brain.js list',
    'git -C . status',
    'gh api repos/o/r/pulls/1',
    'grep -n "scripts/not-a-file.js" scripts/lib/skeptic-review-stop.mjs',
    'curl -s https://broadwayscorecard.com/ | head',
    'node scripts/linear-brain.js get BRO-1',
    'Open the homepage and confirm the score badge renders',
  ]) assert.equal(v(c).check, c, c);
});

test('other unsafe checks are dropped: Linear writes, email, pushes, POSTs', () => {
  for (const c of [
    'node scripts/linear-brain.js update BRO-1 --state Done',
    'node scripts/linear-session.js claim --issue=BRO-1',
    'node scripts/send-opening-night-broadcast.js --show=x',
    'git push origin HEAD:refs/heads/land/x',
    'curl -s -X POST https://api.openai.com/v1/chat/completions -d @body.json',
    'gh workflow run vercel-deploy.yml',
  ]) assert.equal(v(c).status, 'dropped', c);
});

test('a missing path with no unique match is dropped; output targets and flag values are not paths to check', () => {
  assert.equal(v('node --test scripts/lib/definitely-not-a-real-file-8998.test.mjs').status, 'dropped');
  assert.equal(v('node scripts/board-report.js --json > scripts/out-8998.json').status, 'ok');
  assert.equal(v('node scripts/board-report.js --save=scripts/new-8998.json').status, 'ok');
});

test('injected fs: repairs, ambiguity and the kill switch', () => {
  const files = { 'scripts/lib/a.test.mjs': '', 'scripts/x/dup.js': '', 'scripts/y/dup.js': '' };
  const tree = {};
  for (const f of Object.keys(files)) { const parts = f.split('/'); for (let i = 1; i <= parts.length; i++) { const d = parts.slice(0, i - 1).join('/'); (tree[d] ||= new Map()).set(parts[i - 1], i < parts.length); } }
  const root = '/fake-root-8998';
  const rel = (p) => path.relative(root, p);
  const io = { root, env: ENV, exists: (p) => rel(p) in files || rel(p) in tree, read: (p) => files[rel(p)] ?? null, listDir: (p) => (tree[rel(p)] ? [...tree[rel(p)]].map(([name, dir]) => ({ name, dir })) : null) };
  assert.equal(validateCheck('node --test tests/a.test.mjs', io).check, 'node --test scripts/lib/a.test.mjs');
  assert.equal(validateCheck('node scripts/dup.js', io).status, 'dropped');
  assert.equal(validateCheck('node scripts/dup.js', { ...io, env: { SKEPTIC_CHECK_VALIDATE_DISABLE: '1' } }).status, 'ok');
});

test('validateGaps: a dropped check demotes its gap to minor and keeps the concern; a repaired one stays material', () => {
  const { gaps, results } = validateGaps([
    { what: 'board flag', why: 'x', check: 'node scripts/board-report.js --live', severity: 'material' },
    { what: 'stamp tests', why: 'y', check: 'node --test tests/unit/recheck-stamp.test.mjs', severity: 'material' },
    { what: 'fine', why: 'z', check: 'npx tsc --noEmit', severity: 'material' },
  ], { root: ROOT, env: ENV });
  assert.equal(gaps[0].severity, 'minor');
  assert.match(gaps[0].check, /^\(no runnable check: /);
  assert.equal(gaps[0].droppedCheck, 'node scripts/board-report.js --live');
  assert.equal(gaps[0].what, 'board flag');
  assert.deepEqual([gaps[1].severity, gaps[1].check], ['material', 'node --test scripts/lib/recheck-stamp.test.mjs']);
  assert.deepEqual(gaps[2], { what: 'fine', why: 'z', check: 'npx tsc --noEmit', severity: 'material' });
  assert.deepEqual(results.map((r) => r.status), ['dropped', 'repaired', 'ok']);
});

test('ship-check findings: hidden writes are dropped (gh api fields, git -C push, curl short flags, --list, dry runs)', () => {
  for (const c of [
    'gh api repos/o/r/issues/1/comments -f body=x',
    'gh api repos/o/r/dispatches --input body.json',
    'gh run rerun 123',
    'gh pr comment 5 --body hi',
    'git -C . push origin HEAD',
    'git -c user.name=x push',
    'curl -sXPOST https://example.com/hook',
    'curl -s --data-urlencode q=1 https://example.com/',
    'curl -T file.txt https://example.com/up',
    'curl -sd @x.json https://example.com/',
    'node scripts/board-report.js --markdown\nnode scripts/record-owner-answer.js BRO-1 --choice a',
    'sleep 1 & node scripts/linear-brain.js update BRO-1 --state Done',
  ]) assert.equal(v(c).status, 'dropped', c);
  for (const c of ['node scripts/linear-next.js --list', 'curl -s -o /tmp/x https://broadwayscorecard.com/', 'curl -sI https://broadwayscorecard.com/']) assert.equal(v(c).status, 'ok', c);
});

test('a relative cd is followed: a made-up file or flag after it is still caught', () => {
  assert.equal(v('cd scripts && node lib/definitely-not-real-8998.js').status, 'dropped');
  assert.equal(v('cd scripts && node board-report.js --live').status, 'dropped');
  assert.equal(v('cd scripts && node board-report.js --markdown').status, 'ok');
});

test('a root that is not this repo checkout judges safety only, never paths', () => {
  const io = { root: '/not-a-repo-8998', env: ENV, exists: () => false, read: () => null, listDir: () => null };
  assert.equal(validateCheck('node --test scripts/lib/nope.test.mjs', io).status, 'ok');
  assert.equal(validateCheck('node scripts/record-owner-answer.js BRO-1 --choice a', io).status, 'dropped');
});
