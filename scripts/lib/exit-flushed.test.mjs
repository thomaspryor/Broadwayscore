// BRO-7111: exitFlushed(code) must deliver every byte already written before exiting, keep
// the code when the reader hangs up early, and the bare main-exit pattern may not spread.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const HELPER = path.join(HERE, 'exit-flushed.js');

function child(code) {
  return `const { exitFlushed } = require(${JSON.stringify(HELPER)});
const line = 'x'.repeat(199) + '\\n';
for (let i = 0; i < 5000; i++) process.stdout.write(line);
process.stdout.write('END\\n');
exitFlushed(${code});`;
}

test('a 1MB write then exitFlushed(3) reaches a piped reader whole, with status 3', () => {
  const r = spawnSync(process.execPath, ['-e', child(3)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(r.status, 3);
  assert.equal(r.stdout.length, 5000 * 200 + 4);
  assert.ok(r.stdout.endsWith('END\n'));
});

test('a reader that closes early (| head) does not turn the code into an EPIPE crash', () => {
  const r = spawnSync('bash', ['-c', `"${process.execPath}" -e "$CHILD" | head -c 10 >/dev/null; echo "\${PIPESTATUS[0]}"`],
    { encoding: 'utf8', env: { ...process.env, CHILD: child(3) } });
  assert.equal(r.stdout.trim(), '3');
});

test('same code contract as process.exit: no code keeps an exitCode already set, non-integers throw', () => {
  const run = (src) => spawnSync(process.execPath, ['-e', `const { exitFlushed } = require(${JSON.stringify(HELPER)}); ${src}`], { encoding: 'utf8' });
  assert.equal(run('exitFlushed(0)').status, 0);
  assert.equal(run('exitFlushed(undefined)').status, 0);
  assert.equal(run('process.exitCode = 4; exitFlushed()').status, 4);
  assert.equal(run("exitFlushed('2')").status, 2);
  for (const bad of ['true', 'Promise.resolve(0)', "'x'"]) {
    const r = run(`try { exitFlushed(${bad}); } catch (e) { console.error(e.name); process.exit(9); }`);
    assert.equal(r.status, 9, `exitFlushed(${bad}) must throw`);
    assert.match(r.stderr, /TypeError/);
  }
});

// The bare forms that drop queued output: process.exit(main(...)), .then(c => process.exit(c)),
// and const c = main(...); ... process.exit(c). scripts/lib/ (land and CI verdicts) has none;
// the rest of scripts/ may not grow past its baseline (<=, so parallel conversions never conflict).
const SITE_RES = [
  /process\.exit\(\s*(?:await\s+)?main\(/g,
  /\.then\(\s*process\.exit\s*[,)]/g,
  /\.then\(\s*\(?\s*(\w+)\s*\)?\s*=>\s*process\.exit\(\s*\1\s*\)/g,
  /(?:const|let)\s+(\w+)\s*=\s*(?:await\s+)?main\([^;]*\);[\s\S]{0,400}?process\.exit\(\s*\1\s*\)/g,
];
const BASELINE_OUTSIDE_LIB = 116;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(?:c|m)?js$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
  }
  return out;
}

function countSites(text) {
  return SITE_RES.reduce((n, re) => n + (text.match(re) || []).length, 0);
}

test('the site patterns match every bare form and not the flushed one', () => {
  assert.equal(countSites('process.exit(main(process.argv.slice(2)));'), 1);
  assert.equal(countSites('main().then((code) => process.exit(code), () => process.exit(1));'), 1);
  assert.equal(countSites('const code = main();\nrecord(code);\nprocess.exit(code);'), 1);
  assert.equal(countSites('process.exit(await main());'), 1);
  assert.equal(countSites('main().then(process.exit);'), 1);
  assert.equal(countSites("require('./exit-flushed.js').exitFlushed(main());"), 0);
});

test('no bare main-exit in scripts/lib; the rest of scripts/ does not grow past its baseline', () => {
  const lib = [];
  let outside = 0;
  for (const f of walk(path.join(ROOT, 'scripts'))) {
    const n = countSites(fs.readFileSync(f, 'utf8'));
    if (!n) continue;
    const rel = path.relative(ROOT, f);
    if (rel.startsWith(`scripts${path.sep}lib${path.sep}`)) lib.push(`${rel} (${n})`);
    else outside += n;
  }
  assert.deepEqual(lib, [], 'use require(\'./exit-flushed.js\').exitFlushed(code) so piped output is not truncated (BRO-7111)');
  assert.ok(outside <= BASELINE_OUTSIDE_LIB, `${outside} bare main-exit sites outside scripts/lib (baseline ${BASELINE_OUTSIDE_LIB}): new scripts use exitFlushed from scripts/lib/exit-flushed.js`);
  if (outside < BASELINE_OUTSIDE_LIB) console.log(`# ${outside} < baseline ${BASELINE_OUTSIDE_LIB}: lower BASELINE_OUTSIDE_LIB when convenient`);
});

// BRO-7049 cousin class: `console.log(JSON.stringify(x)); process.exit(n)` drops a piped --json
// report past 64KB (lint-font-floor, audit-critic-splits, audit-non-quote-excerpts and 4 more had it).
const JSON_EXIT_RE = /console\.log\(\s*JSON\.stringify\([^;\n]*\)\s*\)\s*;\s*process\.exit\(/g;

test('the --json-then-exit pattern matches the bare form and not the flushed one', () => {
  assert.equal(('if (j) { console.log(JSON.stringify({ a, b }, null, 1)); process.exit(0); }'.match(JSON_EXIT_RE) || []).length, 1);
  assert.equal(("console.log(JSON.stringify(x)); return require('./lib/exit-flushed.js').exitFlushed(0);".match(JSON_EXIT_RE) || []).length, 0);
});

const BASELINE_JSON_EXIT = 36;

test('JSON-then-process.exit sites in scripts/ do not grow (piped output truncates past 64KB)', () => {
  const hits = [];
  const all = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) all(p, out);
      else if (/\.(?:c|m)?[jt]s$/.test(e.name) && !/\.test\./.test(e.name)) out.push(p);
    }
    return out;
  };
  let total = 0;
  for (const f of all(path.join(ROOT, 'scripts'))) {
    const n = (fs.readFileSync(f, 'utf8').match(JSON_EXIT_RE) || []).length;
    if (n) { hits.push(`${path.relative(ROOT, f)} (${n})`); total += n; }
  }
  // Ratchet (<=): the remaining sites mostly print small verdict objects; big --json reports were converted.
  assert.ok(total <= BASELINE_JSON_EXIT, `${total} JSON-then-process.exit sites (baseline ${BASELINE_JSON_EXIT}): end with require('./lib/exit-flushed.js').exitFlushed(code) or let the script exit naturally.\n${hits.join('\n')}`);
  if (total < BASELINE_JSON_EXIT) console.log(`# ${total} < baseline ${BASELINE_JSON_EXIT}: lower BASELINE_JSON_EXIT when convenient`);
});
