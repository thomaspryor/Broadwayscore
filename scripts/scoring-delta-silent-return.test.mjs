import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { findSilentLoopReturns } = require('./scoring-delta.js');

// BRO-2453: scoring-delta.js's rebuild-loop touch detector is anchored on
// logExclusion( call sites, so a `return;` in rebuild-all-reviews.js's
// per-review loop that drops a file WITHOUT logging is invisible to it (and to
// anyone reading the exclusion log). Every such return must log in its own
// block or carry a `// silent-return-ok: <reason>` note.

const wrap = (body) => [
  'function rebuild(files) {',
  '  files.forEach(file => {',
  '    try {',
  ...body.map(l => '      ' + l),
  '    } catch (e) {',
  '      logExclusion("skippedProcessingError", showId, file, null);',
  '    }',
  '  });',
  '}',
].join('\n');

describe('findSilentLoopReturns (fixtures)', () => {
  test('a return with logExclusion in its own block is fine', () => {
    const r = findSilentLoopReturns(wrap(['if (bad) {', '  logExclusion("skippedX", showId, file, data, {', '    why: "a { brace in a string }",', '  });', '  return;', '}']));
    assert.strictEqual(r.returns.length, 1);
    assert.deepStrictEqual(r.silent, []);
  });

  test('a return with no log is reported', () => {
    const r = findSilentLoopReturns(wrap(['if (bad) {', '  stats.skippedX++;', '  return;', '}']));
    assert.strictEqual(r.silent.length, 1);
  });

  test('a log inside a nested catch does not cover the success-path return', () => {
    const r = findSilentLoopReturns(wrap([
      'if (reroute) {',
      '  try {',
      '    move();',
      '  } catch (err) {',
      '    logExclusion("skippedY", showId, file, data);',
      '  }',
      '  return;',
      '}',
    ]));
    assert.strictEqual(r.silent.length, 1);
  });

  test('a silent-return-ok note on the line above clears it; an empty note does not', () => {
    const ok = findSilentLoopReturns(wrap(['if (moved) {', '  // silent-return-ok: relocation', '  return;', '}']));
    assert.deepStrictEqual(ok.silent, []);
    const empty = findSilentLoopReturns(wrap(['if (moved) {', '  // silent-return-ok:', '  return;', '}']));
    assert.strictEqual(empty.silent.length, 1);
  });

  test('a logExclusion mentioned only in a comment or string does not count', () => {
    const r = findSilentLoopReturns(wrap(['if (bad) {', '  // logExclusion("x") would go here', '  const s = "logExclusion(";', '  return;', '}']));
    assert.strictEqual(r.silent.length, 1);
  });

  test('fails closed when the loop start or end anchor is missing', () => {
    assert.throws(() => findSilentLoopReturns('function f() { return; }'), /loop start/);
    assert.throws(() => findSilentLoopReturns('  files.forEach(file => {\n    return;\n'), /loop end/);
  });
});

describe('rebuild-all-reviews.js per-review loop (real source)', () => {
  const source = fs.readFileSync(new URL('./rebuild-all-reviews.js', import.meta.url), 'utf8');

  test('every return in the loop logs an exclusion or is annotated', () => {
    const r = findSilentLoopReturns(source);
    // 79 returns at BRO-2453. A tight band: a big drop means the scanner lost
    // the loop; a big rise means it swallowed code outside it. Re-set the band
    // if the loop really changes size.
    assert.ok(r.returns.length >= 70 && r.returns.length <= 95, `unexpected return count ${r.returns.length}`);
    assert.deepStrictEqual(r.silent, [], 'unlogged return(s) in the per-review loop: call logExclusion(...) in the same block, or add `// silent-return-ok: <reason>`');
  });

  test('with the silent-return-ok notes stripped, exactly the reroute success return is reported', () => {
    const stripped = source.split('\n').filter(l => !/\/\/\s*silent-return-ok:/.test(l)).join('\n');
    const r = findSilentLoopReturns(stripped);
    assert.strictEqual(r.silent.length, 1);
  });
});
