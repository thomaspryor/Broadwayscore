// BRO-4671: the land waiter must report a refused land run, not just the ref
// disappearing. Each case below is a poll result seen during real landings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { landVerdict, readLatestRun, prodPlan, prodVerdict, parseArgs, sitePathsIn, firstLine, lastLine } = require('./wait-for-land.js');
const { retroPrompt } = require('./wait-for-land.js');
const waitForLand = require('./wait-for-land.js');
const { MAX_ATTEMPTS } = require('./land-retry-on-cancel.js');

const EXAMPLE = (() => {
  const tip = '1'.repeat(40), sha = '2'.repeat(40), base = '3'.repeat(40);
  const ref = 'land/bro-9962', run = { head_sha: tip, id: 83 };
  const runUrl = 'https://github.com/' + (process.env.GITHUB_REPOSITORY || 'thomaspryor/Broadwayscore') + '/actions/runs/83';
  const ts = '2026-12-26T00:00:00.000Z';
  return { input: { mainSha: '4'.repeat(40), tip, ref, run, now: Date.parse(ts) }, row: { tip, sha, base, branch: ref, runUrl, ts } };
})();

function pathsFor(args) {
  if (args[0] === 'merge-base' && args[1] === '--all') return '5'.repeat(40) + '\n';
  if (args[0] === 'diff-tree') return args.at(-1) === EXAMPLE.input.tip ? 'a\0b\0' : 'unrelated\0';
  return '';
}

test('production uses the landed commit recorded at the pinned snapshot, without following the ref', () => {
  const { input, row } = EXAMPLE;
  const calls = [];
  const git = args => {
    calls.push(args);
    if (args[0] === 'cat-file' && args[1] === 'blob') return JSON.stringify(row) + '\n';
    return args[0] === 'cat-file' ? 'commit\n' : pathsFor(args);
  };
  const target = waitForLand.productionTarget(input, git);
  assert.equal(target.sha, row.sha);
  assert.ok(target.exact);
  assert.deepEqual(calls.slice(0, 5), [
    ['cat-file', 'blob', input.mainSha + ':data/audit/landings.jsonl'],
    ['cat-file', '-t', row.sha], ['merge-base', '--is-ancestor', row.base, row.sha],
    ['merge-base', '--is-ancestor', row.sha, input.mainSha],
    ['merge-base', '--all', row.base, input.tip],
  ]);
  assert.deepEqual(calls.slice(5).map(args => args.slice(-2)), [['5'.repeat(40), row.tip], [row.tip, row.sha]]);
});

test('ancestry alone cannot authorize a revision missing any reviewed change', () => {
  const { input, row } = EXAMPLE;
  const fork = '5'.repeat(40);
  const select = (base, changed, different) => waitForLand.productionTarget(input, args => {
    if (args[0] === 'cat-file') return args[1] === 'blob' ? JSON.stringify(row) : 'commit';
    if (args[1] === '--all') return base;
    if (args[0] === 'diff-tree') return args.at(-1) === row.tip ? changed : different;
    return '';
  });
  for (const [base, changed, different] of [
    [fork, 'a\0b\0', 'a\0'], [fork, 'a\0', 'a\0b\0'], [fork, 'a\0', 'x'], [fork, '', ''],
    [fork, 'a\0a\0', ''], [fork, 'bad\uFFFD\0', ''], [fork, 'a\0', 'x\0\0'],
    [fork + '\n' + row.base, 'a\0', ''], ['', 'a\0', ''], [fork, 'a\0', 'x'.repeat(5000) + '\0'],
  ]) assert.equal(select(base, changed, different).sha, input.mainSha);
  assert.equal(select(fork, 'a\0-b:*\n\0', 'copy\0').sha, row.sha);
  assert.equal(select(fork, 'a\0', '').sha, row.sha);
});

test('a real Git ancestor must carry the reviewed contents, modes, gitlinks and deletions', t => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'wait-land-revision-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const env = { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test', GIT_COMMITTER_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (args, input) => execFileSync('git', args, { cwd, env, input, encoding: 'utf8', timeout: 5000 });
  git(['init', '-q', '--bare', '--object-format=sha1']);
  const blob = value => git(['hash-object', '-w', '--stdin'], value).trim();
  const old = blob('old'), revised = blob('new\0binary');
  const file = (name, id, mode = '100644') => mode + ' ' + (mode === '160000' ? 'commit' : 'blob') + ' ' + id + '\t' + name + '\0';
  const commit = (files, parent) => {
    const tree = git(['mktree', '-z'], files.join('')).trim();
    return git(['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'test']).trim();
  };
  const before = commit([file('deleted', old), file('mode', old)]);
  const base = commit([file('deleted', old), file('mode', old), file('sub', before, '160000')], before);
  const branch = [file('mode', old, '100755'), file('sub', base, '160000'), file('odd\n*.bin', revised)];
  const tip = commit(branch, base);
  const other = file('independent', old);
  const unrelated = commit([other], base);
  const all = [...branch, other];
  const good = commit(all, unrelated);
  const { input, row } = EXAMPLE;
  const check = (sha) => waitForLand.productionTarget({
    ...input, mainSha: commit([other], sha), tip, run: { ...input.run, head_sha: tip },
  }, args => args[0] === 'cat-file' && args[1] === 'blob'
    ? JSON.stringify({ ...row, sha, tip, base }) : git(args));
  assert.equal(check(good).sha, good);
  assert.equal(check(unrelated).exact, false);
  for (const changed of [
    [file('mode', old), ...all.slice(1)],
    [branch[0], file('sub', before, '160000'), branch[2], other],
    [branch[0], branch[1], file('odd\n*.bin', old), other],
    [...all, file('deleted', old)],
  ]) assert.equal(check(commit(changed, good)).exact, false);
});

test('ambiguous, stale, truncated or unidentifiable records leave the production check on main', () => {
  const { input, row } = EXAMPLE;
  const raw = JSON.stringify(row);
  const expectFallback = (text, change = {}) => {
    let reads = 0;
    const target = waitForLand.productionTarget({ ...input, ...change }, () => { reads++; return text; });
    assert.equal(target.sha, input.mainSha);
    assert.equal(target.exact, false);
    assert.ok(target.reason && reads <= 1);
  };
  for (const value of ['', 'null', raw + '\n' + raw, raw + '\n{', raw + ' '.repeat(70_000)]) expectFallback(value);
  for (const fields of [
    { tip: '' }, { branch: 'land/other' }, { runUrl: row.runUrl + '1' }, { ts: null },
    { sha: ['b'.repeat(40)] }, { sha: 'ABC' }, { sha: 'B'.repeat(40) }, { sha: row.sha + '\n' },
    { sha: row.tip }, { sha: row.base }, { sha: 'HEAD' }, { base: 'main' },
    { sha: '$(echo wrong)' }, { ts: '2026-12-26' }, { ts: '2026-12-26T00:00:01.000Z' },
  ]) expectFallback(JSON.stringify({ ...row, ...fields }));
  for (const change of [
    { tip: null }, { run: null }, { run: { ...input.run, head_sha: row.sha } },
    { run: { ...input.run, identityPending: true } }, { now: input.now + 21_600_000 },
    { run: { ...input.run, id: 84 } }, { run: { ...input.run, id: '83' } }, { now: NaN },
  ]) expectFallback(raw, change);
});

test('unreadable ledger, unavailable object, non-commit and ancestry failures all use main', () => {
  const { input, row } = EXAMPLE;
  for (const failure of [1, 2, 3, 4, 'tag']) {
    let n = 0;
    const target = waitForLand.productionTarget(input, () => {
      if (++n === failure) throw Error('untrusted error');
      if (n === 1) return JSON.stringify(row);
      return failure === 'tag' ? 'tag' : 'commit';
    });
    assert.equal(n, failure === 'tag' ? 2 : failure);
    assert.equal(target.sha, input.mainSha);
    assert.equal(target.exact, false);
    assert.doesNotMatch(target.reason, /untrusted/);
  }
});

test('production polling, handoff and retry commands agree, and non-site changes need no lookup', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const cp = require('node:child_process');
    const { input, row } = ${JSON.stringify(EXAMPLE)};
    const logged = [], polled = [], reads = [];
    const pathsFor = ${pathsFor.toString()};
    const EXAMPLE = { input };
    let lookups = 0, fetches = 0;
    let ledger = JSON.stringify(row), main = input.mainSha, status = 0;
    Date.now = () => input.now;
    cp.execFileSync = (cmd, args, options) => {
      assert.equal(cmd, 'git');
      if (args[0] === 'ls-remote') { lookups++; return main + '\\trefs/heads/main\\n'; }
      assert.equal(args[0], '--no-replace-objects');
      assert.equal(options.env.GIT_NO_LAZY_FETCH, '1');
      assert.ok(options.timeout > 0 && options.timeout <= 2000);
      reads.push(args);
      if (args[1] === 'cat-file') return args[2] === 'blob' ? ledger : 'commit\\n';
      assert.ok(['merge-base','diff-tree'].includes(args[1]));
      return pathsFor(args.slice(1));
    };
    cp.spawnSync = (cmd, args) => {
      if (cmd === 'git' && args[0] === 'rev-parse') return { status: 0, stdout: 'false' };
      if (cmd === 'git' && args[0] === 'fetch') { fetches++; return { status: 0, stdout: '' }; }
      assert.equal(cmd, process.execPath);
      assert.ok(args[0].endsWith('check-prod-deploy.js'));
      polled.push(args[1]);
      return {status, stdout: 'checked', stderr: ''};
    };
    const { waitForProd } = require(${JSON.stringify(require.resolve('./wait-for-land.js'))});
    console.log = s => logged.push(s);
    const check = opts => waitForProd({ ...input, siteFiles: ['src/app/page.tsx'], prodMin: 1, ...opts });
    (async () => {
      assert.equal(await check({siteFiles: []}), 0);
      assert.equal(reads.length, 0);
      assert.equal(await check({prodHandoff: true}), 6);
      assert.ok(logged.at(-1).includes('check-prod-deploy.js ' + row.sha));
      assert.equal(polled.length, 0);
      assert.equal(await check({siteFiles: null}), 0);
      assert.deepEqual(polled, [row.sha]);
      status = 1;
      assert.equal(await check({prodMin: 0}), 4);
      assert.ok(logged.at(-1).endsWith('check-prod-deploy.js ' + row.sha));
      ledger = JSON.stringify({ ...row, sha: 'not-a-commit' });
      assert.equal(await check({prodHandoff: true}), 6);
      assert.ok(logged.at(-2).includes('conservative main fallback'));
      assert.ok(logged.at(-1).includes('check-prod-deploy.js ' + input.mainSha));
      assert.ok(!logged.join(' ').includes('not-a-commit'));
      main = '--help';
      assert.equal(await check({prodHandoff: true}), 4);
      assert.equal(lookups, 6);
      assert.equal(fetches, 5);
      assert.deepEqual(polled, [row.sha, row.sha]);
    })().catch(err => { console.error(err); process.exitCode = 1; });
  `], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr.slice(0, 2000));
});

test('diagnostic first lines are bounded before parsing large messages', () => {
  assert.equal(firstLine('request failed\nresponse body'), 'request failed');
  assert.equal(firstLine('x'.repeat(501)), 'x'.repeat(500));
  assert.equal(firstLine('x'.repeat(499) + '\nignored'), 'x'.repeat(499));
  assert.equal(firstLine('\nsecond line'), '');
  assert.equal(firstLine(null), '');
  assert.equal(firstLine(''), '');
});

test('prod diagnostics retain the final nonblank line and stdout/stderr fallback', () => {
  assert.equal(lastLine('  checking\n  not live yet\r\n\n '), '  not live yet');
  assert.equal(lastLine('  live\n'), 'live');
  assert.equal(lastLine('checking\n' + 'x'.repeat(501)), 'x'.repeat(500));
  assert.equal(lastLine(' \n '), '');
  assert.equal(lastLine(null), '');
  assert.equal(lastLine(' \n ') || lastLine('warning\nfailed\n'), 'failed');
});

test('newline-heavy diagnostics fit in a constrained heap without a line array', () => {
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', `
    const assert = require('node:assert/strict');
    const { firstLine, lastLine } = require(${JSON.stringify(require.resolve('./wait-for-land.js'))});
    const message = 'request failed\\n' + '\\n'.repeat(16 * 1024 * 1024) + 'last status\\n';
    assert.equal(firstLine(message), 'request failed');
    assert.equal(lastLine(message), 'last status');
  `], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, `child signal=${child.signal}: ${child.stderr.slice(0, 2000)}`);
});

test('the prod polling caller logs bounded final lines and falls back to stderr', () => {
  const child = spawnSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const cp = require('node:child_process');
    cp.execFileSync = (cmd, args) => {
      assert.equal(cmd, 'git');
      if (args[0] === 'ls-remote') return 'a'.repeat(40) + '\\trefs/heads/main\\n';
      if (args[0] === 'rev-parse') return 'false\\n';
      if (args[0] === 'fetch') return '';
      assert.fail('unexpected git command: ' + args.join(' '));
    };
    let result;
    cp.spawnSync = () => result;
    const { waitForProd } = require(${JSON.stringify(require.resolve('./wait-for-land.js'))});
    const logged = [];
    console.log = (s) => logged.push(s);
    (async () => {
      for (const [stdout, stderr, expected] of [
        ['checking\\nLIVE on prod\\n', '', 'LIVE on prod'],
        [' \\n ', 'checking\\nstderr verdict\\n', 'stderr verdict'],
        ['checking\\n' + 'x'.repeat(501), '', 'x'.repeat(500)],
      ]) {
        result = { status: 0, stdout, stderr };
        assert.equal(await waitForProd({ siteFiles: ['src/app/page.tsx'], prodMin: 1 }), 0);
        assert.equal(logged.at(-1).slice(16), expected);
      }
    })().catch((err) => { console.error(err); process.exitCode = 1; });
  `], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, child.stderr.slice(0, 2000));
});

const TIP = '057156419a666b690b937354092729af67ceb092';
const NOW = Date.parse('2026-10-05T05:00:00Z');
const minsAgo = (m) => new Date(NOW - m * 60_000).toISOString();
const run = (over) => ({ id: 1, head_sha: TIP, status: 'completed', conclusion: 'success', updated_at: minsAgo(2), ...over });
const verdict = (args) => landVerdict({ nowMs: NOW, ...args });

test('ref gone after being seen means landed, unless its run went red', () => {
  assert.equal(verdict({ refSha: null, lastSha: TIP, run: run({ status: 'in_progress', conclusion: null }) }).verdict, 'landed');
  assert.equal(verdict({ refSha: null, lastSha: TIP, run: null }).verdict, 'landed');
  const byHand = verdict({ refSha: null, lastSha: TIP, run: run({ conclusion: 'failure' }) });
  assert.equal(byHand.verdict, 'unknown', 'deleted after a refusal is not a landing');
  const olderRed = verdict({ refSha: null, lastSha: TIP, run: run({ head_sha: 'f'.repeat(40), conclusion: 'failure' }) });
  assert.equal(olderRed.verdict, 'landed', 'a red run for an older tip says nothing about the tip that went');
});

test('a ref missing from the first poll needs a RECENT green run to count as landed', () => {
  assert.equal(verdict({ refSha: null, run: null }).verdict, 'unknown', 'typo');
  const before = verdict({ refSha: null, run: run() });
  assert.equal(before.verdict, 'landed');
  assert.equal(before.before, true);
  assert.equal(verdict({ refSha: null, run: run({ updated_at: minsAgo(60 * 24 * 7) }) }).verdict, 'unknown', 'reused name, weeks-old run');
  assert.equal(verdict({ refSha: null, run: run({ conclusion: 'failure' }) }).verdict, 'unknown', 'never pushed, last run red');
});

test('a red run for the current tip is a refusal (the case the ref-only loop missed for ~1h)', () => {
  for (const conclusion of ['failure', 'timed_out', 'startup_failure', 'action_required', 'stale']) {
    const v = verdict({ refSha: TIP, run: run({ conclusion }) });
    assert.equal(v.verdict, 'refused', conclusion);
    assert.match(v.why, new RegExp(conclusion));
  }
});

test('a confirmed eviction keeps waiting, names the retry, and flags it once stale', () => {
  const cancelled = { id: 37260205885, conclusion: 'cancelled', cancellation: { kind: 'eviction' } };
  const fresh = verdict({ refSha: TIP, run: run(cancelled) });
  assert.equal(fresh.verdict, 'waiting');
  assert.match(fresh.why, /land-retry-cancelled\.js --run=37260205885/);
  const stale = verdict({ refSha: TIP, run: run({ ...cancelled, updated_at: minsAgo(45) }) });
  assert.equal(stale.verdict, 'waiting');
  assert.match(stale.why, /30\+ min ago and not re-run/);
  assert.match(fresh.why, /the sweep will re-run it/);
  assert.doesNotMatch(stale.why, /retries spent/);
});

// BRO-6031: once the sweep's budget is spent, say so instead of "retries spent?".
test('an eviction on the last attempt says retries are spent and how to restart', () => {
  const spent = verdict({ refSha: TIP, run: run({ id: 1, conclusion: 'cancelled', run_attempt: MAX_ATTEMPTS, cancellation: { kind: 'eviction' } }) });
  assert.equal(spent.verdict, 'waiting');
  assert.match(spent.why, new RegExp(`attempt ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}: retries spent`));
  assert.match(spent.why, /new commit/);
  assert.doesNotMatch(spent.why, /land-retry-cancelled/);
  const early = verdict({ refSha: TIP, run: run({ id: 2, conclusion: 'cancelled', run_attempt: 2, cancellation: { kind: 'eviction' } }) });
  assert.match(early.why, /attempt 2 of \d+\); the sweep will re-run it/);
});

// BRO-6015: sessions told to hand-retry, or re-pushing a new ref, lost their place in line.
test('a parked run keeps waiting and says not to re-push or hand-retry, even when old', () => {
  const parked = { id: 39837811040, conclusion: 'cancelled', cancellation: { kind: 'eviction', why: 'land-parked-behind-deep-queue' } };
  const stuck = verdict({ refSha: TIP, run: run({ ...parked, updated_at: minsAgo(200) }) });
  assert.equal(stuck.verdict, 'waiting');
  assert.match(stuck.why, /parked 3\+ h.*--run=39837811040/);
  assert.match(stuck.why, /Do not push a new land ref/);
  for (const r of [run(parked), run({ ...parked, updated_at: minsAgo(120) })]) {
    const v = verdict({ refSha: TIP, run: r });
    assert.equal(v.verdict, 'waiting');
    assert.match(v.why, /parked in the landing line/);
    assert.match(v.why, /do not push a new land ref/);
    assert.doesNotMatch(v.why, /--run=/);
  }
});

test('a deadline cancellation is refused immediately and cannot prove a landing after ref deletion', () => {
  const timed = run({ conclusion: 'cancelled', cancellation: { kind: 'timeout', why: 'Land job exceeded its execution time limit' } });
  const v = verdict({ refSha: TIP, run: timed });
  assert.equal(v.verdict, 'refused');
  assert.match(v.why, /timed out.*Land/);
  assert.doesNotMatch(v.why, /retries spent|land-retry-cancelled/);
  assert.equal(verdict({ refSha: null, lastSha: TIP, run: timed }).verdict, 'unknown');
  assert.equal(verdict({ refSha: TIP, run: { ...timed, head_sha: 'f'.repeat(40) } }).verdict, 'waiting');
});

test('unknown cancellations do not promise a queue retry; mid-work cancellations are refused', () => {
  const unknown = verdict({ refSha: TIP, run: run({ conclusion: 'cancelled' }) });
  assert.equal(unknown.verdict, 'waiting');
  assert.doesNotMatch(unknown.why, /sweep|retries spent|land-retry-cancelled/);
  const v = verdict({ refSha: TIP, run: run({ conclusion: 'cancelled', cancellation: { kind: 'other', why: 'land-started-work' } }) });
  assert.equal(v.verdict, 'refused');
  assert.match(v.why, /land-started-work/);
});

test('readLatestRun uses the timeout annotation, not elapsed time, and caches by attempt', () => {
  // Actual Land job annotation on both 38184188732 and 38197860150 (BRO-5131).
  const annotation = { message: 'The job has exceeded the maximum execution time of 15m0s' };
  const r = run({ id: 38197860150, head_branch: 'land/bro-5073-shipcheck', run_attempt: 1, conclusion: 'cancelled' });
  let land = { id: 114653977654, name: 'Land', conclusion: 'cancelled', steps: [{ conclusion: 'success' }, { conclusion: 'cancelled' }] };
  let annotations = [annotation, { message: 'The operation was canceled.' }];
  const calls = [];
  const read = (endpoint) => {
    calls.push(endpoint);
    if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: [] };
    if (endpoint.includes('/workflows/land.yml/runs?')) return { workflow_runs: [r] };
    if (endpoint.includes('/jobs?')) return { jobs: [{ name: 'Checks', conclusion: 'success' }, land] };
    if (endpoint.includes('/annotations?')) return annotations;
    assert.fail(`unexpected endpoint: ${endpoint}`);
  };
  const opts = { read, cache: new Map() };
  const poll = () => readLatestRun(r.head_branch, opts);
  assert.equal(verdict({ refSha: TIP, run: poll() }).verdict, 'refused');
  assert.equal(poll().cancellation.kind, 'timeout');
  assert.equal(calls.filter((c) => c.includes('/jobs?')).length, 1);
  assert.equal(calls.filter((c) => c.includes('/annotations?')).length, 1);

  r.run_attempt = 2;
  annotations = [{ message: 'The operation was canceled.' }];
  land = { ...land, steps: [{ conclusion: 'cancelled' }] };
  assert.equal(poll().cancellation.kind, 'eviction', 'a re-run must not inherit the old timeout');
  r.run_attempt = 3;
  land = { ...land, steps: [{ conclusion: 'success' }, { conclusion: 'cancelled' }] };
  assert.equal(poll().cancellation.kind, 'other', 'a manual mid-work cancel is not a timeout or eviction');
  r.run_attempt = 4;
  land = { ...land, conclusion: 'timed_out' };
  assert.equal(poll().cancellation.kind, 'timeout', 'explicit job timeout also counts');
  r.conclusion = 'success';
  const before = calls.length;
  assert.equal(poll().conclusion, 'success');
  assert.equal(calls.length - before, 2, 'ordinary polls list push and dispatch runs');
});

test('BRO-7324: only "Checks (shard 2/2)" red or cancelled while Land succeeded reads as landed, not refused', () => {
  const B = (conclusion) => ({ name: 'Checks (shard 2/2)', conclusion });
  const landOk = { id: 1, name: 'Land', conclusion: 'success', steps: [{ conclusion: 'success' }] };
  for (const conclusion of ['failure', 'cancelled']) {
    const r = run({ id: 4242, head_branch: 'land/bro-7324-x', run_attempt: 1, conclusion });
    const calls = [];
    const read = (endpoint) => {
      calls.push(endpoint);
      if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: [] };
      if (endpoint.includes('/workflows/land.yml/runs?')) return { workflow_runs: [r] };
      if (endpoint.includes('/jobs?')) return { jobs: [B(conclusion), { name: 'Checks', conclusion: 'success' }, landOk] };
      assert.fail(`unexpected endpoint: ${endpoint}`);
    };
    const opts = { read, cache: new Map() };
    const got = readLatestRun(r.head_branch, opts);
    assert.equal(got.conclusion, 'success', conclusion);
    assert.equal(got.runConclusion, conclusion);
    // Ref deleted by Land after a poll saw it: landed, not "deleted by hand".
    assert.equal(verdict({ refSha: null, lastSha: TIP, run: got }).verdict, 'landed', conclusion);
    readLatestRun(r.head_branch, opts);
    assert.equal(calls.filter((c) => c.includes('/jobs?')).length, 1, 'cached per attempt');
  }
  // A real refusal is untouched: Land failed, B green.
  const r = run({ id: 4243, head_branch: 'land/bro-7324-y', run_attempt: 1, conclusion: 'failure' });
  const read = (endpoint) => {
    if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: [] };
    if (endpoint.includes('/workflows/land.yml/runs?')) return { workflow_runs: [r] };
    if (endpoint.includes('/jobs?')) return { jobs: [B('success'), { name: 'Checks', conclusion: 'success' }, { ...landOk, conclusion: 'failure' }] };
    assert.fail(`unexpected endpoint: ${endpoint}`);
  };
  const got = readLatestRun(r.head_branch, { read, cache: new Map() });
  assert.equal(got.conclusion, 'failure');
  assert.equal(verdict({ refSha: TIP, run: got }).verdict, 'refused');
  // Jobs unreadable on a red run: stays red, never guessed landed.
  const unread = readLatestRun(r.head_branch, { read: (e) => (e.includes('/jobs?') ? (() => { throw new Error('HTTP 502'); })() : read(e)), cache: new Map() });
  assert.equal(unread.conclusion, 'failure');
  // ...and no terminal verdict either: neither "refused" (tip still there) nor
  // "deleted by hand" (ref gone); the next poll retries the lookup.
  assert.equal(unread.jobsUnread, true);
  assert.equal(verdict({ refSha: TIP, run: unread }).verdict, 'waiting');
  assert.equal(verdict({ refSha: null, lastSha: TIP, run: unread }).verdict, 'waiting');
  // The next poll reads the jobs: a real refusal is then terminal.
  const reread = readLatestRun(r.head_branch, { read, cache: new Map() });
  assert.equal(reread.jobsUnread, false);
  assert.equal(verdict({ refSha: TIP, run: reread }).verdict, 'refused');
});

test('BRO-7324: every red conclusion with unreadable jobs returns "waiting", builds no entry, caches nothing', () => {
  for (const conclusion of ['failure', 'timed_out', 'action_required', 'startup_failure', 'stale']) {
    for (const badJobs of [() => { throw new Error('HTTP 502'); }, () => ({ jobs: 'garbage' }), () => undefined]) {
      const r = run({ id: 4250, head_branch: 'land/bro-7324-u', run_attempt: 2, conclusion });
      const read = (endpoint) => {
        if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: [] };
        if (endpoint.includes('/workflows/land.yml/runs?')) return { workflow_runs: [r] };
        if (endpoint.includes('/jobs?')) return badJobs();
        assert.fail(`unexpected endpoint: ${endpoint}`);
      };
      const cache = new Map();
      const got = readLatestRun(r.head_branch, { read, cache });
      assert.equal(got.jobsUnread, true, conclusion);
      assert.equal(got.conclusion, conclusion, 'never guessed landed');
      assert.equal(got.cancellation, undefined);
      assert.equal([...cache.keys()].filter((k) => k.startsWith('4250:')).length, 0, 'an unread run is not cached');
      assert.equal(verdict({ refSha: TIP, run: got }).verdict, 'waiting');
      assert.equal(verdict({ refSha: null, lastSha: TIP, run: got }).verdict, 'waiting');
    }
  }
});

test('a red run for an OLDER tip says nothing about a fresh push', () => {
  const v = verdict({ refSha: TIP, run: run({ head_sha: 'f'.repeat(40), conclusion: 'failure' }) });
  assert.equal(v.verdict, 'waiting');
});

test('queued, in-progress, missing and green-but-ref-still-there all keep waiting', () => {
  assert.equal(verdict({ refSha: TIP, run: run({ status: 'queued', conclusion: null }) }).verdict, 'waiting');
  assert.equal(verdict({ refSha: TIP, run: run({ status: 'in_progress', conclusion: null }) }).verdict, 'waiting');
  assert.equal(verdict({ refSha: TIP, run: null }).verdict, 'waiting');
  assert.equal(verdict({ refSha: TIP, run: run({ conclusion: 'success' }) }).verdict, 'waiting');
  assert.equal(verdict({ refSha: TIP, run: run({ conclusion: 'skipped' }) }).verdict, 'waiting', 'skipped/neutral wait out the timeout');
});

test('parseArgs takes a land/ ref and a positive whole-minute timeout', () => {
  assert.deepEqual(parseArgs(['land/bro-4619-welcome-onboarding']), { ref: 'land/bro-4619-welcome-onboarding', timeoutMin: 60, prodMin: null });
  assert.deepEqual(parseArgs(['land/job/linear-BRO-2067-muuqf9tn', '30']), { ref: 'land/job/linear-BRO-2067-muuqf9tn', timeoutMin: 30, prodMin: null });
  assert.equal(parseArgs([]), null);
  assert.equal(parseArgs(['bro-4619-welcome-onboarding']), null, 'bare branch name, the same mistake that broke a land.yml dispatch');
  assert.equal(parseArgs(['land/x', '0']), null);
  assert.equal(parseArgs(['land/x', '08']), null);
  assert.equal(parseArgs(['land/x;rm -rf /']), null);
});

// BRO-5836: --prod keeps waiting past LANDED until the change is live, so a
// session does not stop at LANDED and idle NOT SAFE TO EXIT for days.
test('parseArgs takes --prod anywhere, with an optional whole-minute budget', () => {
  assert.deepEqual(parseArgs(['land/x', '60', '--prod']), { ref: 'land/x', timeoutMin: 60, prodMin: 40 });
  assert.deepEqual(parseArgs(['--prod=25', 'land/x']), { ref: 'land/x', timeoutMin: 60, prodMin: 25 });
  assert.equal(parseArgs(['land/x', '--prod=0']), null);
  assert.equal(parseArgs(['land/x', '--prod=abc']), null);
  assert.equal(parseArgs(['land/x', '60', '30']), null, 'a stray positional is a typo, not ignored');
});

test('prodPlan skips the wait only when the branch provably changes no deploy-gate path', () => {
  const main = 'b'.repeat(40);
  const none = prodPlan({ mainSha: main, siteFiles: [] });
  assert.equal(none.watch, false);
  assert.equal(none.nothingToDeploy, true, 'a hooks/docs-only landing never deploys before the staleness backstop');
  assert.equal(prodPlan({ mainSha: main, siteFiles: ['src/app/page.tsx'] }).watch, true);
  assert.equal(prodPlan({ mainSha: main, siteFiles: null }).watch, true, 'ref never seen (landed before the wait) or diff failed: wait');
  const noMain = prodPlan({ mainSha: null, siteFiles: [] });
  assert.equal(noMain.watch, false);
  assert.notEqual(noMain.nothingToDeploy, true, 'no main tip is unchecked, never "nothing to deploy"');
});

test('prodVerdict: live, not yet, and can-not-tell are three different things', () => {
  const at = { nowMs: 0, deadlineMs: 1000 };
  assert.equal(prodVerdict({ checkExit: 0, errors: 0, ...at }).verdict, 'live');
  assert.equal(prodVerdict({ checkExit: 1, errors: 0, ...at }).verdict, 'waiting');
  assert.equal(prodVerdict({ checkExit: 2, errors: 1, ...at }).verdict, 'waiting', 'one failed check is retried');
  assert.equal(prodVerdict({ checkExit: 2, errors: 3, ...at }).verdict, 'gave-up', 'a 403 loop stops early instead of burning the budget');
  assert.equal(prodVerdict({ checkExit: -1, errors: 3, ...at }).verdict, 'gave-up', 'a killed check counts as can-not-tell');
  assert.equal(prodVerdict({ checkExit: 1, errors: 0, nowMs: 1000, deadlineMs: 1000 }).verdict, 'gave-up');
  assert.equal(prodVerdict({ checkExit: 0, errors: 0, nowMs: 5000, deadlineMs: 1000 }).verdict, 'live', 'live on the last check still counts');
});

test('sitePathsIn reads SITE_PATHS as git pathspecs and refuses a possibly-cut file list', () => {
  assert.deepEqual(sitePathsIn(['.claude/hooks/verify-edits.sh', 'docs/x.md', '.github/workflows/land.yml']), [], 'hooks/docs/workflows never deploy');
  assert.deepEqual(sitePathsIn(['src/app/page.tsx', 'docs/x.md']), ['src/app/page.tsx']);
  assert.deepEqual(sitePathsIn(['scripts/lib/wait-for-land.js']), ['scripts/lib/wait-for-land.js'], 'scripts/ is a deploy path (prebuild)');
  assert.deepEqual(sitePathsIn(['package.json', 'package.json.bak', 'srcs/x']), ['package.json'], 'files match exactly, directories by prefix');
  assert.equal(sitePathsIn(Array.from({ length: 300 }, (_, i) => `docs/${i}.md`)), null, 'the compare API caps files at 300');
  assert.equal(sitePathsIn(null), null);
});

// BRO-6257 (BRO-6040 recurrence): wait-for-land.js OOMed in Runtime_StringSplit
// on 2026-10-25. The split was landIdentityFromChecks() splitting and mapping a
// whole Checks job log (gh's maxBuffer is 64 MB) for every hand-dispatched land
// run on every poll. Reproduced pre-fix: a 60 MB log needed >128 MB of heap,
// and the old parser OOMs on the 24 MB log below in this 64 MB heap.
const { forEachLine, firstLine: sharedFirstLine } = require('./log-lines.js');

test('BRO-6257: forEachLine matches split semantics, stops early and caps long lines', () => {
  const walk = (text, opts) => { const out = []; forEachLine(text, (l, n, t) => { out.push([l, n, t]); }, opts); return out; };
  for (const text of ['', 'a', 'a\n', '\nb', 'a\n\nb\n', 'x\r\ny']) {
    assert.deepEqual(walk(text).map(([l]) => l), text.split('\n'), JSON.stringify(text));
  }
  assert.deepEqual(walk(null).map(([l]) => l), ['']);
  assert.deepEqual(walk('abcdef\nxy', { maxLineLength: 3 }), [['abc', 0, true], ['xy', 1, false]]);
  const seen = [];
  assert.equal(forEachLine('a\nb\nc', (l) => { seen.push(l); return l === 'b'; }), true);
  assert.deepEqual(seen, ['a', 'b'], 'returning true stops the walk');
  assert.equal(forEachLine('a\nb', () => undefined), false);
  assert.equal(sharedFirstLine, firstLine, 'wait-for-land and check-prod-deploy share one firstLine');
});

test('BRO-6257: every job-log parser on the wait-for-land path runs a 24 MB log in a 64 MB heap', () => {
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', `
    const assert = require('node:assert/strict');
    const lib = (f) => require(${JSON.stringify(path.dirname(require.resolve('./wait-for-land.js')))} + '/' + f);
    const { landIdentityFromChecks } = lib('land-run-identity.js');
    const { prodProofFromLog } = lib('deploy-log-proof.js');
    const { firstFailingTestNameInJobLog, firstFailingTestFileInJobLog } = lib('main-red-streak.js');
    const sha = 'a'.repeat(40);
    const head = '2026-10-22T18:23:35.7452531Z   BRANCH: land/x\\n2026-10-22T18:24:35.2144324Z [command]/usr/bin/git log -1 --format=%H\\n2026-10-22T18:24:35.2173902Z ' + sha + '\\n';
    const filler = '2026-10-22T18:25:00.0000000Z ok 1 - test\\n'.repeat(Math.floor(24e6 / 43));
    // Markers at the top (early exit), at the bottom (full walk), and absent.
    assert.deepEqual(landIdentityFromChecks(head + filler), { branch: 'land/x', sha });
    assert.deepEqual(landIdentityFromChecks(filler + head), { branch: 'land/x', sha });
    assert.equal(landIdentityFromChecks(filler), null);
    const deploy = '2026-10-22T18:30:00.0000000Z deployment h.vercel.app: ready (state=READY, x)\\n2026-10-22T18:30:01.0000000Z Deployed to production: https://h.vercel.app\\n';
    assert.equal(prodProofFromLog(filler + deploy).url, 'h.vercel.app');
    assert.equal(prodProofFromLog(filler), null);
    const tap = '2026-10-22T18:31:00.0000000Z not ok 7 - broke\\n2026-10-22T18:31:00.0000000Z   location: /w/scripts/lib/x.test.mjs:1:1\\n';
    assert.equal(firstFailingTestNameInJobLog(filler + tap), 'broke');
    assert.equal(firstFailingTestFileInJobLog(filler + tap), 'scripts/lib/x.test.mjs');
    assert.equal(firstFailingTestNameInJobLog(filler), null);
    // One giant line is never copied whole either.
    assert.equal(landIdentityFromChecks('  BRANCH: land/' + 'y'.repeat(24e6)), null);
  `], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, `child signal=${child.signal}: ${child.stderr.slice(0, 2000)}`);
});

test('BRO-6257: wait-for-land and the libs that parse gh/log output never split it whole', () => {
  // Guard for the class: a whole-text split on gh/log output is how BRO-6040
  // and BRO-6257 OOMed. Walk lines with log-lines.js forEachLine instead.
  const dir = path.dirname(require.resolve('./wait-for-land.js'));
  for (const f of ['wait-for-land.js', 'land-run-identity.js', 'land-retry-on-cancel.js', 'deploy-log-proof.js', 'log-lines.js', '../check-prod-deploy.js']) {
    const code = readFileSync(path.join(dir, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    assert.doesNotMatch(code, /\.split\(/, `${f}: use forEachLine/firstLine from log-lines.js, not .split(`);
  }
  const red = readFileSync(path.join(dir, 'main-red-streak.js'), 'utf8');
  assert.doesNotMatch(red, /jobLogText[^\n]*\.split\(/, 'main-red-streak.js job-log parsers must walk lines lazily');
});

test('BRO-6257: cached dispatch identities do not pin their Checks logs (real readLatestLandRun cache)', () => {
  // Live 2026-10-26: Checks logs are ~15.6 MB each and a waiter resolves every
  // hand dispatch newer than the ref's push run. A cached SHA sliced from a log
  // kept that whole log alive, so 12 x 8 MB logs here need ~100 MB pre-fix.
  const child = spawnSync(process.execPath, ['--max-old-space-size=64', '-e', `
    const assert = require('node:assert/strict');
    const { readLatestLandRun } = require(${JSON.stringify(path.join(path.dirname(require.resolve('./wait-for-land.js')), 'land-run-identity.js'))});
    const runs = Array.from({ length: 12 }, (_, i) => ({ id: 1000 - i, event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion: 'success', created_at: '2026-10-25T00:00:00Z', updated_at: 'u' + i }));
    const cache = new Map();
    const read = (endpoint) => {
      if (endpoint.includes('event=push')) return { workflow_runs: [] };
      if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: runs };
      return { jobs: [{ id: Number(endpoint.match(/runs\\/(\\d+)/)[1]), name: 'Checks', conclusion: 'success' }] };
    };
    const readText = (endpoint) => {
      const id = endpoint.match(/jobs\\/(\\d+)/)[1];
      const head = 'T0Z   BRANCH: land/r-' + id + '\\nT0Z [command]/usr/bin/git log -1 --format=%H\\nT0Z ' + id.padStart(40, 'a') + '\\n';
      return Buffer.from(head + 'T0Z ok 1 - filler line\\n'.repeat(Math.floor(8e6 / 24))).toString(); // fresh flat string, like gh output
    };
    const latest = readLatestLandRun('land/r-995', { repo: 'o/r', read, readText, cache });
    assert.equal(latest.id, 995);
    assert.equal(latest.head_sha, '995'.padStart(40, 'a'));
    assert.equal([...cache.keys()].filter((k) => k.startsWith('checks:')).length, 12);
  `], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(child.error, undefined);
  assert.equal(child.status, 0, `child signal=${child.signal}: ${child.stderr.slice(0, 2000)}`);
});

// BRO-6638: after LANDED the waiter prints the main sha the tip became.
function fakeIo({ rowsSeq, fetchOk = true }) {
  let t = 0; let n = 0; const waits = [];
  return {
    waits,
    io: {
      pull: () => fetchOk,
      rows: () => { const r = rowsSeq[Math.min(n, rowsSeq.length - 1)]; n += 1; if (r instanceof Error) throw r; return r; },
      wait: async (ms) => { waits.push(ms); t += ms; },
      now: () => t,
    },
  };
}

test('reportLandedSha: finds the row after the ledger commit lags one look', async () => {
  const { io, waits } = fakeIo({ rowsSeq: [[], [{ tip: 'aaa111', sha: 'bbb222' }]] });
  assert.equal(await waitForLand.reportLandedSha('aaa111', { io }), 'bbb222');
  assert.deepEqual(waits, [60_000]);
});

test('reportLandedSha: stays inside its budget when no row ever appears (train rider)', async () => {
  const { io, waits } = fakeIo({ rowsSeq: [[]] });
  assert.equal(await waitForLand.reportLandedSha('aaa111', { io }), null);
  assert.ok(waits.reduce((a, b) => a + b, 0) <= 150_000, `waited ${waits}`);
});

test('reportLandedSha: null tip, failed fetch and unreadable ledger never throw', async () => {
  assert.equal(await waitForLand.reportLandedSha(null), null);
  assert.equal(await waitForLand.reportLandedSha('aaa111', { io: fakeIo({ rowsSeq: [[]], fetchOk: false }).io }), null);
  const { io, waits } = fakeIo({ rowsSeq: [new Error('path does not exist')] });
  assert.equal(await waitForLand.reportLandedSha('aaa111', { io }), null);
  assert.deepEqual(waits, []);
});

test('BRO-7110: a refusal says to fix on top without rebasing and re-push the same ref', () => {
  const { refusedMessage } = require('./wait-for-land.js');
  const msg = refusedMessage('land/x', 'run 1 failure', 'https://example.test/run/1');
  const [first, next] = msg.split('\n');
  assert.equal(first, 'REFUSED: land/x run 1 failure https://example.test/run/1');
  assert.match(next, /fix on top of the refused commit/);
  assert.match(next, /do not rebase, squash or reset/);
  assert.match(next, /push the same ref land\/x$/);
  assert.equal(refusedMessage('land/y', 'why', null).split('\n')[0], 'REFUSED: land/y why');
});

test('BRO-7110: an unsure prod check keeps its stderr reason; a sure one shows stdout only', () => {
  const { prodDetail } = waitForLand;
  const unsure = { stdout: 'Production READY\n❓ could not check whether abc is live\n', stderr: '⚠️  Could not determine (reason=unshallow-failed)\n' };
  assert.equal(prodDetail(unsure, 2), '❓ could not check whether abc is live | ⚠️  Could not determine (reason=unshallow-failed)');
  assert.equal(prodDetail({ stdout: '✅ abc is LIVE\n', stderr: 'noise\n' }, 0), '✅ abc is LIVE');
  assert.equal(prodDetail({ stdout: '⏳ not live\n', stderr: 'noise\n' }, 1), '⏳ not live');
  assert.equal(prodDetail({ stdout: '', stderr: 'only stderr\n' }, 2), 'only stderr');
});

test('BRO-7755: a rebase-conflict refusal says squash onto fresh main and push a NEW ref', () => {
  const msg = waitForLand.refusedMessage('land/x', 'run 1 failure', null, { rebaseConflict: true });
  assert.match(msg, /merge --squash/);
  assert.match(msg, /NEW land ref \(land\/x-v2\)/);
  assert.match(msg, /drops merges/);
  assert.doesNotMatch(msg, /push the same ref/);
  assert.match(waitForLand.refusedMessage('land/x-v2', 'w', null, { rebaseConflict: true }), /land\/x-v3/);
  // other refusals keep the fix-on-top advice
  assert.match(waitForLand.refusedMessage('land/x', 'w', null, { rebaseConflict: false }), /fix on top of the refused commit/);
  assert.match(waitForLand.refusedMessage('land/x', 'w', null), /push the same ref land\/x$/);
});

test('BRO-7755: readRefusalCause detects rebase conflicts from annotations, step names; else false', () => {
  const run = { id: 9, conclusion: 'failure', run_attempt: 2, head_branch: 'land/x', created_at: '2026-01-01T00:00:00Z' };
  const mk = (annotations, steps = []) => {
    const calls = [];
    const read = (ep) => {
      calls.push(ep);
      if (ep.includes('/jobs')) return { jobs: [{ id: 5, name: 'Checks', conclusion: 'failure', completed_at: '2026-01-01T00:05:00Z', steps }] };
      return annotations;
    };
    return { read, calls };
  };
  const fail = (message) => [{ annotation_level: 'failure', message }];
  let t = mk(fail('land/x does not rebase cleanly onto origin/main @ abc — resolve'));
  assert.equal(waitForLand.readRefusalCause(run, { read: t.read }), true);
  assert.ok(t.calls[0].includes('/attempts/2/jobs'), t.calls[0]);
  t = mk(fail('x: was NOT landed — rebase: conflict'));
  assert.equal(waitForLand.readRefusalCause(run, { read: t.read }), true);
  t = mk([], [{ name: 'Rebase onto origin/main', conclusion: 'failure' }]);
  assert.equal(waitForLand.readRefusalCause(run, { read: t.read }), true);
  t = mk(fail('lint gate failed: foo'));
  assert.equal(waitForLand.readRefusalCause(run, { read: t.read }), false);
  t = mk(fail('land/x: rebase onto abc failed 3 retries with a partial-clone lazy-fetch error. This is NOT a merge conflict'), [{ name: 'Rebase onto origin/main', conclusion: 'failure' }]);
  assert.equal(waitForLand.readRefusalCause(run, { read: t.read }), false);
  assert.equal(waitForLand.readRefusalCause(run, { read: () => { throw new Error('api'); } }), 'unknown');
  assert.match(waitForLand.refusedMessage('land/x', 'w', null, { rebaseConflict: 'unknown' }), /could not read why[\s\S]*land\/x-v2[\s\S]*same ref land\/x/);
  assert.equal(waitForLand.readRefusalCause({ ...run, conclusion: 'cancelled' }, { read: t.read }), false);
});

test('BRO-7810: land-time prompt names the exact session-retro --record command in cloud only', () => {
  const t = retroPrompt({ CLAUDE_CODE_REMOTE: 'true' });
  assert.match(t, /node scripts\/lib\/session-retro\.js --record --fixes=BRO-N/);
  assert.match(t, /--no-action=/);
  assert.equal(retroPrompt({}), '');
  const src = readFileSync(new URL('./wait-for-land.js', import.meta.url), 'utf8');
  assert.ok((src.match(/retroPrompt\(\)/g) || []).length >= 2, 'both LANDED paths print the prompt');
});

test('a ref with no push run resolves a bounded number of hand dispatches, not all 300 (missing-branch hang)', () => {
  const { readLatestLandRun } = require('./land-run-identity.js');
  const runs = Array.from({ length: 100 }, (_, i) => ({ id: 9000 - i, event: 'workflow_dispatch', run_attempt: 1, status: 'completed', conclusion: 'success', created_at: new Date(Date.now() - i * 1000).toISOString(), updated_at: 'u' + i }));
  let resolves = 0;
  const read = (endpoint) => {
    if (endpoint.includes('event=push')) return { workflow_runs: [] };
    if (endpoint.includes('event=workflow_dispatch')) return { workflow_runs: runs };
    resolves += 1;
    return { jobs: [] };
  };
  const got = readLatestLandRun('land/does-not-exist-123', { repo: 'o/r', read, readText: () => '', cache: new Map(), maxUncachedResolves: 25 });
  assert.equal(got, null);
  assert.equal(resolves, 25, `expected exactly 25 job lookups, made ${resolves}`);
});

test('BRO-8687: a cancelled older-tip push run listed first must not mask the in-progress run for the current tip', () => {
  const { readLatestLandRun } = require('./land-run-identity.js');
  const tip = '2de99d351' + 'a'.repeat(31);
  const old = 'b'.repeat(40);
  const mk = (id, sha, status, conclusion, created) => ({ id, event: 'push', head_branch: 'land/seatplan-venue', head_sha: sha, run_attempt: 1, status, conclusion, created_at: created, updated_at: created });
  // Recorded shape: API returns the older cancelled runs ahead of the current-tip run.
  const payload = [
    mk(46933000001, old, 'completed', 'cancelled', '2026-12-02T10:05:00Z'),
    mk(46933961139, tip, 'in_progress', null, '2026-12-02T10:04:00Z'),
    mk(46932000000, old, 'completed', 'cancelled', '2026-12-02T10:00:00Z'),
  ];
  const read = (e) => (e.includes('event=push') ? { workflow_runs: payload } : { workflow_runs: [] });
  const got = readLatestLandRun('land/seatplan-venue', { repo: 'o/r', read, readText: () => '', cache: new Map(), tipSha: tip });
  assert.equal(got.id, 46933961139);
  assert.equal(got.head_sha, tip);
  // Without a known tip, falls back to the newest run (unchanged behaviour).
  const fallback = readLatestLandRun('land/seatplan-venue', { repo: 'o/r', read, readText: () => '', cache: new Map() });
  assert.equal(fallback.id, 46933000001);
});

test('BRO-8687: pickPushRun tolerates bad timestamps and falls back to newest when the tip is outside the window', () => {
  const { pickPushRun } = require('./land-run-identity.js');
  const runs = [{ id: 5, head_sha: 'a', created_at: 'garbage' }, { id: 9, head_sha: 'b', created_at: '2026-12-02T10:00:00Z' }];
  assert.equal(pickPushRun(runs, 'zzz').id, 9);
  assert.equal(pickPushRun(runs, 'a').id, 5);
  assert.equal(pickPushRun([], 'a'), null);
});

test('BRO-8237: diagnose a skipped push only when no run for the current tip is identified', () => {
  const { skipCiNoRun } = require('./wait-for-land.js');
  const why = 'no land run identified for this ref yet (hand dispatches become identifiable when Checks logs are available)';
  let calls = 0;
  const read = () => { calls++; return { commit: { message: 'audit: refresh\n\n[SKIP CI]' } }; };
  assert.equal(skipCiNoRun({ refSha: 'abc', why, read }), true);
  assert.equal(calls, 1);
  assert.equal(skipCiNoRun({ refSha: 'abc', why: 'run 12 in_progress', read }), false);
  assert.equal(skipCiNoRun({ refSha: null, why, read }), false);
  assert.equal(calls, 1);
  assert.equal(skipCiNoRun({ refSha: 'abc', why, read: () => ({ commit: { message: 'normal commit' } }) }), false);
  assert.equal(skipCiNoRun({ refSha: 'abc', why, read: () => ({ commit: { message: 'audit\n\nskip-checks: true' } }) }), true);
  assert.throws(() => skipCiNoRun({ refSha: 'abc', why, read: () => { throw new Error('offline'); } }), /offline/);
});

test('BRO-8237: the waiter exits promptly with the remote tip diagnosis', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wait-land-skip-'));
  try {
    writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nprintf "abcdef0123456789 refs/heads/land/example\\n"\n', { mode: 0o755 });
    writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\ncase "$2" in\n  */commits/*) printf \'{"commit":{"message":"audit: update [skip ci]"}}\' ;;\n  *) printf \'{"workflow_runs":[]}\' ;;\nesac\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [require.resolve('./wait-for-land.js'), 'land/example', '1'], {
      encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RESTART_RECOVERY_DISABLED: 'true', WAIT_FOR_LAND_SKIP_GRACE_MS: '0' },
    });
    assert.equal(result.status, 5, result.stderr);
    assert.match(result.stderr, /CI-skip marker.*git commit --allow-empty -m "chore\(land\): trigger land\.yml"/);
    assert.match(result.stderr, /push the same ref land\/example \(do not amend or rebase\)/);
    assert.match(result.stderr, /dispatch land\.yml by hand/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('BRO-8237: the CI-skip exit waits out the grace period before giving up', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wait-land-grace-'));
  try {
    writeFileSync(path.join(dir, 'git'), '#!/bin/sh\nprintf "abcdef0123456789 refs/heads/land/example\\n"\n', { mode: 0o755 });
    writeFileSync(path.join(dir, 'gh'), '#!/bin/sh\ncase "$2" in\n  */commits/*) printf \'{"commit":{"message":"audit [skip ci]"}}\' ;;\n  *) printf \'{"workflow_runs":[]}\' ;;\nesac\n', { mode: 0o755 });
    const result = spawnSync(process.execPath, [require.resolve('./wait-for-land.js'), 'land/example', '1'], {
      encoding: 'utf8', timeout: 4000,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RESTART_RECOVERY_DISABLED: 'true' },
    });
    assert.notEqual(result.status, 5, result.stderr);
    assert.doesNotMatch(result.stderr, /CI-skip marker/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
