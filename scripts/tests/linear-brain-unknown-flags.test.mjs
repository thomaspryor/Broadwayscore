// BRO-8506 class guard: a flag a Linear CLI command does not read must be
// refused (exit 1, before any write), never silently dropped.
// Origin: `linear-brain.js update BRO-8052 --state Todo --priority 2` printed
// ISSUE-UPDATED, exited 0 and left priority at 3.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const { unknownFlags, rejectUnknownFlags } = require('../lib/cli-flag-check.js');
const brain = require('../linear-brain.js');
const session = require('../linear-session.js');

function run(script, ...argv) {
  return spawnSync(process.execPath, [script, ...argv], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, LINEAR_API_KEY: '' },
  });
}

test('unknownFlags / rejectUnknownFlags unit behaviour', () => {
  assert.deepEqual(unknownFlags({ _: [], a: 1, b: true }, ['a']), ['b']);
  assert.deepEqual(unknownFlags({ _positional: ['x'], help: true }, [], { positionalKey: '_positional' }), []);
  let code; const msgs = [];
  rejectUnknownFlags('t', { _: [], zzz: 1 }, ['a', 'b'], { exit: (c) => { code = c; }, err: (m) => msgs.push(m) });
  assert.equal(code, 1);
  assert.match(msgs.join('\n'), /--zzz/);
  assert.match(msgs.join('\n'), /--a --b/);
});

test('linear-brain update with a flag it does not read exits 1 naming the flag, before any Linear call', () => {
  const res = run('scripts/linear-brain.js', 'update', 'BRO-1', '--state', 'Todo', '--prioritty', '2');
  assert.equal(res.status, 1, res.stderr);
  assert.match(res.stderr, /unknown flag --prioritty/);
  assert.match(res.stderr, /allowed flags: .*--priority/);
});

test('linear-brain get / find / create refuse flags they do not read', () => {
  for (const argv of [['get', 'BRO-1', '--state', 'Done'], ['find', 'x', '--priority', '2'], ['create', 't', '--park', 'a reason here ok', '--bogus', '1']]) {
    const res = run('scripts/linear-brain.js', ...argv);
    assert.equal(res.status, 1, `${argv.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /unknown flag/, argv.join(' '));
  }
});

test('linear-brain update --priority is accepted (reaches auth, not the flag check) and validates its value', () => {
  const ok = run('scripts/linear-brain.js', 'update', 'BRO-1', '--priority', '2');
  assert.notEqual(ok.status, 1, `flag check must not reject --priority: ${ok.stderr}`);
  assert.doesNotMatch(ok.stderr, /unknown flag/);
  for (const bad of ['5', 'high', '-1']) {
    const res = run('scripts/linear-brain.js', 'update', 'BRO-1', `--priority=${bad}`);
    assert.equal(res.status, 1, `${bad}: ${res.stderr}`);
    assert.match(res.stderr, /--priority needs a single digit 0-4/);
  }
});

test('linear-brain update --priority writes {priority} through updateIssue and reports it', async () => {
  const calls = [];
  const logs = [];
  const origLog = console.log; const origErr = console.error;
  console.log = (m) => logs.push(String(m)); console.error = () => {};
  try {
    await brain.main(['update', 'BRO-9506', '--priority', '2'], {
      getIssue: async () => ({ id: 'uuid-1', identifier: 'BRO-9506', title: 't', url: 'u', description: '', state: { name: 'In Progress', type: 'started' } }),
      getTeam: async () => ({ states: [] }),
      updateIssue: async (id, input) => { calls.push([id, input]); },
      createComment: async () => { throw new Error('no comment expected'); },
    });
  } finally { console.log = origLog; console.error = origErr; }
  assert.deepEqual(calls, [['uuid-1', { priority: 2 }]]);
  assert.equal(JSON.parse(logs.join('')).priority, 2);
});

test('linear-session and linear-next refuse an unread flag', () => {
  const s = run('scripts/linear-session.js', 'report', '--issue', 'BRO-1', '--status', 'done', '--summary', 's', '--bogus', 'x');
  assert.equal(s.status, 1, s.stderr);
  assert.match(s.stderr, /unknown flag --bogus/);
  const n = run('scripts/linear-next.js', '--id', 'BRO-1', '--bogus', 'x');
  assert.equal(n.status, 1, n.stderr);
  assert.match(n.stderr, /unknown flag --bogus/);
});

// Drift guard: every args.<flag> / args['flag'] a CLI reads must be declared.
function readFlags(file) {
  const src = fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const found = new Set();
  for (const m of src.matchAll(/\bargs\.([a-zA-Z]+)\b(?!\()/g)) found.add(m[1]);
  for (const m of src.matchAll(/\bargs\['([a-z-]+)'\]/g)) found.add(m[1]);
  return found;
}
const NOT_FLAGS = new Set(['js', 'help', 'h', 'probe_', '_positional']);

test('every flag linear-brain reads is declared for some command', () => {
  const declared = new Set(Object.values(brain.LINEAR_BRAIN_FLAGS).flat());
  const missing = [...readFlags('linear-brain.js')].filter((f) => !NOT_FLAGS.has(f) && !declared.has(f));
  assert.deepEqual(missing, []);
});

test('every flag linear-session reads is declared for some command', () => {
  const declared = new Set(Object.values(session.LINEAR_SESSION_FLAGS).flat());
  const missing = [...readFlags('linear-session.js')].filter((f) => !NOT_FLAGS.has(f) && !declared.has(f));
  assert.deepEqual(missing, []);
});

test('a mistyped command named like an Object.prototype key prints no stack trace', () => {
  const res = run('scripts/linear-brain.js', 'constructor', '--x');
  assert.doesNotMatch(res.stderr, /TypeError/);
});

test('the dispatch watchdog flag set is accepted by linear-next (--allow-fresh-claim)', () => {
  const res = run('scripts/linear-next.js', '--id', 'BRO-1', '--headless', '--allow-fresh-claim', '--dry-run');
  assert.doesNotMatch(res.stderr, /unknown flag/);
});

test('LINEAR_CLI_STRICT_FLAGS=0 downgrades the refusal to a warning', () => {
  const res = spawnSync(process.execPath, ['scripts/linear-session.js', 'ping', '--bogus'], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...process.env, LINEAR_API_KEY: '', LINEAR_CLI_STRICT_FLAGS: '0' } });
  assert.match(res.stderr, /ignoring unknown flag/);
});

const BSC_NEXT_ONLY = new Set(['allow-closed-card', 'allow-reopen-suspect']);
test('every allow-* flag the dispatch guard libs read is declared in linear-next', () => {
  const next = fs.readFileSync(new URL('../linear-next.js', import.meta.url), 'utf8');
  const declared = next.match(/const LINEAR_NEXT_FLAGS = \[([^\]]*)\]/)[1];
  const missing = [];
  for (const f of ['fresh-claim-guard.js', 'dispatch-guards.js', 'linear-dispatch.js']) {
    const src = fs.readFileSync(new URL(`../lib/${f}`, import.meta.url), 'utf8');
    for (const m of src.matchAll(/\b(?:opts|o|args)\['(allow-[a-z-]+)'\]/g)) {
      if (BSC_NEXT_ONLY.has(m[1])) continue; // read by bsc-next, not this CLI
      if (!declared.includes(`'${m[1]}'`)) missing.push(`${f}:${m[1]}`);
    }
  }
  assert.deepEqual(missing, []);
});
