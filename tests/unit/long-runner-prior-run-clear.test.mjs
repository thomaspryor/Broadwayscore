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
  const clear = src.indexOf('priorRunAutoCleared++');
  const skip = src.indexOf('if (longRunSkipsGuards) continue;');
  assert.ok(clear > 0 && skip > clear, 'the long-runner skip must come after the priorRuns auto-clear');
  assert.match(src, /const longRunSkipsGuards = !preOpeningPassScope\(/);
});

test('the scoring-delta replay uses the same scope', () => {
  const src = readFileSync(new URL('../../scripts/scoring-delta.js', import.meta.url), 'utf8');
  assert.match(src, /preOpeningPassScope\(!!show\?\.earliestDate, isLongRunningProduction\(show\)\)/);
  assert.match(src, /if \(inAutoClearLoop\) \{[\s\S]*shouldAutoClearWrongProductionPriorRun[\s\S]*if \(inPreOpeningGuardLoop\) \{[\s\S]*shouldAutoClearStaleDateGuard/);
});
