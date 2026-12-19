/**
 * BRO-9311: long runners still get the priorRuns auto-clear.
 *
 * Every West End show that opened before 2015 counts as a "long runner", and
 * rebuild-all-reviews.js skipped its whole pre-opening pass for them, auto-clears
 * included. flag-wrong-production-by-date.js has no such skip, so it flagged
 * those shows' first-run reviews (Chariots of Fire at Hampstead, Collaborators
 * at the Cottesloe) and declaring the first run in priorRuns never released them.
 *
 * Run: node --test tests/unit/long-runner-prior-run-clear.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { preOpeningPassScope } = require('../../scripts/lib/long-runner-registry.js');

test('long runners keep the auto-clears and skip only the guards', () => {
  assert.deepEqual(preOpeningPassScope(true, true), { autoClears: true, guards: false });
  assert.deepEqual(preOpeningPassScope(true, false), { autoClears: true, guards: true });
  assert.deepEqual(preOpeningPassScope(false, false), { autoClears: false, guards: false });
  assert.deepEqual(preOpeningPassScope(false, true), { autoClears: false, guards: false });
});

test('rebuild skips long runners only after the priorRuns auto-clear', () => {
  const src = readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
  assert.equal(/if \(showLongRunWE\.has\(sid\)\) continue;/.test(src), false,
    'a bare long-runner skip at the top of the pass would bypass the auto-clears again');
  const start = src.indexOf('const longRunSkipsGuards =');
  const skip = src.indexOf('if (longRunSkipsGuards) continue;');
  assert.ok(start > 0 && skip > start, 'scope set before the skip');
  // The priorRuns clear (and the human-flag heal) sit between scope and skip...
  for (const counter of ['flagOutranksClearHealed++', 'priorRunAutoCleared++']) {
    const at = src.indexOf(counter, start);
    assert.ok(at > start && at < skip, `${counter} must run before the long-runner skip`);
  }
  // ...the provisional-hold releases there are gated off for long runners (they rely
  // on the dated guard to re-decide, which long runners skip)...
  assert.match(src, /if \(!longRunSkipsGuards && shouldAutoClearDatelessRevival\(/);
  assert.match(src, /if \(!longRunSkipsGuards && shouldAutoClearCollectedBeforePreviews\(/);
  // ...and nothing there sets a flag: long runners must still never be flagged by this pass.
  assert.equal(/wrongProduction\s*=\s*true/.test(src.slice(start, skip)), false, 'no flag is set before the long-runner skip');
  assert.ok(src.indexOf('staleDateGuardAutoCleared++', start) > skip, 'stale dated-guard clear stays guarded');
  assert.match(src, /const longRunSkipsGuards = !preOpeningPassScope\(/);
});

test('the scoring-delta replay uses the same scope', () => {
  const src = readFileSync(new URL('../../scripts/scoring-delta.js', import.meta.url), 'utf8');
  assert.match(src, /sideLr\.preOpeningPassScope\(!!show\?\.earliestDate, longRunner\)/);
  assert.match(src, /__longRunnerLib: require\(lrWtPath\)/, 'working-tree side loads its own scope');
  assert.match(src, /__longRunnerLib: fs\.existsSync\(lrPath\)/, 'baseline side loads its own scope');
  const a = src.indexOf('if (inAutoClearLoop) {'), b = src.indexOf('if (inPreOpeningGuardLoop) {');
  assert.ok(a > 0 && b > a, 'priorRun replay block before the guarded block');
  const priorRunAt = src.indexOf('shouldAutoClearWrongProductionPriorRun(review', a);
  assert.ok(priorRunAt > a && priorRunAt < b, 'priorRun replay runs for long runners');
  for (const fn of ['shouldAutoClearDatelessRevival(review', 'shouldAutoClearCollectedBeforePreviews(review', 'shouldAutoClearStaleDateGuard(review']) {
    assert.ok(src.indexOf(fn, a) > b, `${fn} replay stays in the guarded block`);
  }
});
