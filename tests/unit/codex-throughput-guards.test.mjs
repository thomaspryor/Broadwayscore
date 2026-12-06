// BRO-8838: guards for why Codex finished 1 card in ~30 runs on 2026-12-05/06.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

import { createRequire } from 'node:module';
const R = createRequire(import.meta.url)('../../scripts/lib/codex-runner.js');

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
