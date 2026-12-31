import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseArgs, buildReport } = require('./sweep-open-backlog-acceptance.js');

test('parseArgs: reads flags with and without values', () => {
  assert.deepEqual(parseArgs(['--limit', '10', '--dry-run']), { limit: '10', 'dry-run': true });
});

test('parseArgs: a flag immediately followed by another flag has no value', () => {
  assert.deepEqual(parseArgs(['--dry-run', '--limit', '5']), { 'dry-run': true, limit: '5' });
});

test('buildReport: splits results into pass/fail/unverifiable buckets', () => {
  const report = buildReport({
    generatedAt: '2026-09-16T00:00:00.000Z',
    totalCandidates: 87,
    eligibleCandidates: 3,
    fetchTruncated: false,
    fetchError: null,
    checkoutSha: 'deadbeef',
    results: [
      { cardId: 'BRO-1', name: 'A', verifyCmd: 'node --test a.test.mjs', status: 'pass', detail: null },
      { cardId: 'BRO-2', name: 'B', verifyCmd: 'node --test b.test.mjs', status: 'fail', detail: 'assertion failed' },
      { cardId: 'BRO-3', name: 'C', verifyCmd: 'node --test c.test.mjs', status: 'unverifiable', detail: 'no node_modules' },
    ],
  });
  assert.equal(report.checked, 3);
  assert.equal(report.totalCandidates, 87);
  assert.equal(report.eligibleCandidates, 3);
  assert.equal(report.shadow, true);
  assert.equal(report.checkoutSha, 'deadbeef');
  assert.equal(report.truncated, false, 'eligible === checked, so no selection truncation');
  assert.deepEqual(report.counts, { pass: 1, fail: 1, unverifiable: 1, generic: 0, prepassed: 1 });
  assert.deepEqual(report.alreadyDone, [{ id: 'BRO-1', name: 'A', verifyCmd: 'node --test a.test.mjs', detail: null }]);
  assert.deepEqual(report.failing, [{ id: 'BRO-2', name: 'B', verifyCmd: 'node --test b.test.mjs', detail: 'assertion failed' }]);
  assert.deepEqual(report.unverifiable, [{ id: 'BRO-3', name: 'C', verifyCmd: 'node --test c.test.mjs', detail: 'no node_modules' }]);
});

test('buildReport: a pass detail (e.g. "passed on retry") survives into alreadyDone', () => {
  const report = buildReport({
    generatedAt: '2026-09-16T00:00:00.000Z', totalCandidates: 1, eligibleCandidates: 1, fetchTruncated: false,
    results: [{ cardId: 'BRO-1', name: 'A', verifyCmd: 'node --test a.test.mjs', status: 'pass', detail: 'passed on retry (first run flaked)' }],
  });
  assert.equal(report.alreadyDone[0].detail, 'passed on retry (first run flaked)');
});

test('buildReport: eligibleCandidates > checked marks the report truncated (selection-capped, not just fetch-capped)', () => {
  const report = buildReport({
    generatedAt: '2026-09-16T00:00:00.000Z', totalCandidates: 100, eligibleCandidates: 30, fetchTruncated: false,
    results: [{ cardId: 'BRO-1', name: 'A', verifyCmd: 'node --test a.test.mjs', status: 'pass', detail: null }],
  });
  assert.equal(report.truncated, true, 'only 1 of 30 eligible candidates was checked this run');
});

test('buildReport: no results at all still reports a valid zeroed shape', () => {
  const report = buildReport({ generatedAt: '2026-09-16T00:00:00.000Z', totalCandidates: 0, eligibleCandidates: 0, results: [], fetchTruncated: false });
  assert.deepEqual(report.counts, { pass: 0, fail: 0, unverifiable: 0, generic: 0, prepassed: 0 });
  assert.deepEqual(report.alreadyDone, []);
  assert.deepEqual(report.failing, []);
  assert.equal(report.truncated, false);
});

test('buildReport: a fetch error is carried through untouched', () => {
  const report = buildReport({ generatedAt: '2026-09-16T00:00:00.000Z', totalCandidates: 0, eligibleCandidates: 0, results: [], fetchTruncated: true, fetchError: '401 unauthorized' });
  assert.equal(report.fetchError, '401 unauthorized');
  assert.equal(report.truncated, true);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const { publicReport, trackedTests } = require('./sweep-open-backlog-acceptance.js');
const { planBacklogCandidates } = require('./lib/stuck-card-closer.js');
const marker = 'PRIVATE-fixture-only';
const at = '2026-09-16T00:00:00.000Z';
const file = 'scripts/lib/safe.test.mjs';
const cmd = 'node --test ' + file;

function checkout(t) {
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), 'public-sweep-'));
  t.after(() => fs.rmSync(wt, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const env = { PATH: process.env.PATH, HOME: wt, GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=example', ...args], { cwd: wt, env, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  fs.mkdirSync(path.join(wt, 'scripts/lib'), { recursive: true });
  fs.writeFileSync(path.join(wt, file), '');
  fs.writeFileSync(path.join(wt, 'scripts/second.test.js'), '');
  for (const name of ['src/app/__tests__/route.test.mjs', 'tests/unit/@group/test.case.test.js']) {
    fs.mkdirSync(path.dirname(path.join(wt, name)), { recursive: true });
    fs.writeFileSync(path.join(wt, name), '');
  }
  fs.writeFileSync(path.join(wt, 'scripts/unsafe;run.test.js'), '');
  fs.symlinkSync('second.test.js', path.join(wt, 'scripts/link.test.js'));
  git('add', 'scripts', 'src', 'tests');
  const sha = git('commit-tree', git('write-tree'), '-m', 'Synthetic test files');
  fs.writeFileSync(path.join(wt, 'scripts/untracked.test.js'), '');
  return { wt, sha, env };
}

test('the shared shape contains only typed public facts and keeps private checks intact', t => {
  const co = checkout(t);
  const raw = buildReport({
    generatedAt: at, checkoutSha: co.sha, totalCandidates: 7, eligibleCandidates: 5,
    results: ['pass', 'fail', 'unverifiable'].map((status, i) => ({
      cardId: 'BRO-' + (i + 1), status, name: marker, detail: marker,
      verifyCmd: i ? 'node --test scripts/' + marker + '.test.mjs' : cmd,
    })),
  });
  raw.genericVerify.push({ id: 'BRO-1', name: marker, status: marker });
  raw.landedButOpen.push({ id: 'BRO-1', name: marker, branch: marker, sha: co.sha, landedAt: at });
  raw.extra = raw.counts.extra = marker;
  const original = JSON.stringify(raw);
  const out = publicReport(raw, trackedTests(co));
  assert.equal(JSON.stringify(raw), original);
  assert.ok(raw.prepassed[0].verifyCmd === cmd && raw.prepassed[0].name === marker);
  assert.ok(!JSON.stringify(out).includes(marker));
  assert.equal(out.generatedAt, at);
  assert.equal(out.checkoutSha, co.sha);
  assert.equal(out.truncated, true);
  assert.equal(out.shadow, true);
  assert.deepEqual(out.counts, { pass: 1, fail: 1, unverifiable: 1, generic: 0, prepassed: 1 });
  assert.deepEqual(out.alreadyDone, [{ id: 'BRO-1', verifyCmd: cmd, detail: null }]);
  assert.deepEqual(out.landedButOpen, [{ id: 'BRO-1', sha: co.sha, landedAt: at }]);
  for (const [k, n] of [['prepassed', 1], ['genericVerify', 1], ['failing', 2], ['unverifiable', 3]]) {
    assert.deepEqual(out[k], [{ id: 'BRO-' + n }]);
  }
  const bad = publicReport({ ...raw, generatedAt: marker, fetchError: marker, totalCandidates: marker,
    checkoutSha: marker, counts: { pass: marker }, eligibleCandidates: marker, checked: marker,
    landedButOpen: [{ id: 'BRO-1', sha: marker, landedAt: marker }], failing: [{ id: 'BRO-1\n' + marker }] });
  assert.ok(bad.fetchError && bad.truncated);
  assert.equal(bad.generatedAt, null);
  assert.ok(!JSON.stringify(bad).includes(marker));
});

test('the actual closer preserves retry and shared-file holds, including duplicate retry rows', t => {
  const co = checkout(t);
  const report = buildReport({ generatedAt: at, checkoutSha: co.sha, totalCandidates: 3, results: [] });
  report.alreadyDone = [
    { id: 'BRO-1', verifyCmd: cmd, detail: null },
    { id: 'BRO-2', verifyCmd: cmd, detail: marker.repeat(30) + 'FLAKED' },
    { id: 'BRO-3', verifyCmd: 'node --test scripts/second.test.js' },
  ];
  const plan = x => planBacklogCandidates(x, Date.parse(at));
  const tests = trackedTests(co);
  const safe = publicReport(report, tests);
  assert.deepEqual(plan(safe), plan(report));
  assert.deepEqual(plan(safe).candidates.map(c => c.id), ['BRO-3']);
  assert.equal(safe.alreadyDone[1].detail, 'passed on retry');
  assert.ok(!JSON.stringify(safe).includes(marker));
  for (const inventory of [undefined, trackedTests({ ...co, sha: '0'.repeat(40) }), trackedTests({ ...co, wt: path.join(co.wt, 'missing') })]) {
    assert.deepEqual(plan(publicReport(report, inventory)).candidates, []);
  }
  report.alreadyDone[1].id = marker;
  assert.equal(publicReport(report, tests).truncated, true);
  assert.deepEqual(plan(publicReport(report, tests)).candidates, []);
});

test('the public inventory covers each accepted single-file test root', t => {
  const co = checkout(t);
  const paths = [file, 'src/app/__tests__/route.test.mjs', 'tests/unit/@group/test.case.test.js'];
  const raw = buildReport({ generatedAt: at, checkoutSha: co.sha, totalCandidates: paths.length, results: [] });
  raw.alreadyDone = paths.map((p, i) => ({ id: 'BRO-' + (i + 1), verifyCmd: 'node --test ' + p }));
  const { isSafeCheckCommand } = require('./lib/check-paths.js');
  for (const r of raw.alreadyDone) assert.ok(isSafeCheckCommand(r.verifyCmd));
  const plan = x => planBacklogCandidates(x, Date.parse(at));
  assert.equal(plan(raw).candidates.length, paths.length);
  assert.deepEqual(plan(publicReport(raw, trackedTests(co))), plan(raw));
});

test('a command-shaped string cannot publish a private filename, option, link or untracked path', t => {
  const co = checkout(t);
  const tests = trackedTests(co);
  const paths = ['scripts/link.test.js', 'scripts/unsafe;run.test.js', 'scripts/untracked.test.js',
    '../' + file, './' + file, file + ' ' + marker, marker + '.test.js', 'scripts/' + marker + '.test.js', '--' + marker + '.test.js'];
  const report = buildReport({ generatedAt: at, checkoutSha: co.sha, totalCandidates: paths.length, results: [] });
  report.alreadyDone = paths.map((p, i) => ({ id: 'BRO-' + (i + 1), verifyCmd: 'node --test ' + p }));
  assert.ok(publicReport(report, tests).alreadyDone.every(r => !r.verifyCmd));
  report.alreadyDone = [{ id: 'BRO-1', verifyCmd: cmd }];
  report.checkoutSha = '1'.repeat(40);
  assert.ok(!publicReport(report, tests).alreadyDone[0].verifyCmd);
});

test('private values never reach the CLI output, shared report or job summary', t => {
  const { wt, sha, env } = checkout(t);
  const script = path.join(wt, 'scripts/sweep-open-backlog-acceptance.js');
  fs.copyFileSync(require.resolve('./sweep-open-backlog-acceptance.js'), script);
  // Only a temporary, disconnected checkout. Shell commands, credentials and real tasks never enter it.
  const stub = (name, text) => fs.writeFileSync(path.join(wt, 'scripts/lib', name + '.js'),
    'const secret=' + JSON.stringify(marker) + ', mode=process.env.CASE;\n' + text);
  stub('linear-usage-ledger', 'module.exports = require(' + JSON.stringify(require.resolve('./lib/linear-usage-ledger.js')) + ')');
  stub('cli-help', 'exports.hasHelpFlag = () => false');
  stub('pii-scan', 'exports.redactEmails = s => s');
  stub('autonomous-triage-core', 'exports.findClaimedTask = () => null');
  stub('autonomous-recheck-core', 'exports.selectOpenBacklogSweepCandidates = ({ issues }) => issues');
  stub('linear-open-backlog-source', [
    "exports.fetchOpenBacklogSweepCandidates = async () => {",
    "if (mode === 'normal') {",
    "  await require('./linear-usage-ledger').trackedFetch('offline:', {body:secret}, 'query Open { issues { nodes { id } } }', async () => ({status:200}));",
    "  console.error('[linear-request] ' + secret);",
    "}",
    "console.warn(secret); if (mode === 'fatal') throw Error(secret); return mode === 'fetch' ? { error: secret } : { candidates: [{ cardId:'BRO-1', name:secret, verifyCmd:'node --test scripts/lib/safe.test.mjs' }, { cardId:'BRO-2', name:secret, verifyCmd:secret }] } }",
  ].join('\n'));
  stub('acceptance-check-core', "exports.CHECK_TIMEOUT_MS=200; exports.makeFreshCheckout = () => { if(mode==='checkout')throw Error(secret); return {wt:process.cwd(), sha:process.env.SHA, prepared:true} }; exports.runVerify = (wt, cmd) => ({status:cmd===secret?'fail':'pass',detail:secret}); exports.removeCheckout = () => console.error(secret)");
  stub('stuck-card-closer', 'module.exports = require(' + JSON.stringify(require.resolve('./lib/stuck-card-closer.js')) + ')');
  stub('verify-prepass-guard', 'module.exports = require(' + JSON.stringify(require.resolve('./lib/verify-prepass-guard.js')) + ')');
  stub('linear-client', [
    "exports.getIssue = async id => { console.log(secret); if(mode === 'markfail')throw Error(secret); return {id,description:''} }",
    "exports.createComment = async (id,body) => require('node:fs').writeFileSync('private-comment.json', JSON.stringify({id,body}))",
  ].join('\n'));
  fs.mkdirSync(path.join(wt, 'data/audit'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'data/audit/landings.jsonl'), '');
  for (const mode of ['normal', 'markfail', 'dry', 'fetch', 'checkout', 'fatal', 'args']) {
    const summary = path.join(wt, mode + '.txt');
    const f = path.join(wt, 'data/audit/open-backlog-acceptance-sweep.json');
    if (fs.existsSync(f)) fs.unlinkSync(f);
    const flags = mode === 'dry' ? ['--dry-run'] : mode === 'args' ? ['--time-budget-min', marker] : ['--mark-prepassed'];
    const usage = path.join(wt, 'usage-' + mode);
    const child = spawnSync(process.execPath, [script, ...flags], {
      cwd: wt, encoding: 'utf8', timeout: 15000,
      env: { ...env, CASE: mode, SHA: sha, GITHUB_STEP_SUMMARY: summary, GITHUB_ACTIONS: 'true', LINEAR_USAGE_LEDGER_FILE: usage },
    });
    assert.ifError(child.error);
    assert.ok(![child.stdout, child.stderr].some(s => s.includes(marker)), mode);
    assert.equal(child.status, ['fatal', 'fetch', 'args'].includes(mode) ? 1 : 0);
    assert.equal(fs.existsSync(f), ['normal', 'markfail', 'checkout', 'fetch'].includes(mode));
    const checked = mode === 'normal' || mode === 'markfail';
    assert.equal(fs.existsSync(summary), checked);
    if (mode === 'normal') {
      const { parseLedgerLines } = require('./linear-usage-report.js');
      for (const stream of [child.stderr, fs.readFileSync(summary, 'utf8'), fs.readFileSync(usage, 'utf8')]) {
        assert.ok(!stream.includes(marker));
        assert.deepEqual(parseLedgerLines(stream).map(r => [r.caller, r.requests]), [['sweep-open-backlog-acceptance.js|local', 1]]);
      }
      const events = child.stderr.split('\n').filter(l => l.startsWith('[linear-request] '));
      assert.deepEqual(events.map(l => JSON.parse(l.slice(17)).operation), ['query Open']);
    }
    const comment = path.join(wt, 'private-comment.json');
    assert.equal(fs.existsSync(comment), mode === 'normal');
    if (mode === 'normal') {
      const { id, body } = JSON.parse(fs.readFileSync(comment, 'utf8'));
      assert.equal(id, 'BRO-1');
      assert.ok(body.includes(sha));
      assert.ok(require('./lib/verify-prepass-guard.js').isPrepassed(cmd, [body]));
      fs.unlinkSync(comment);
    }
    if (fs.existsSync(f)) {
      const data = fs.readFileSync(f, 'utf8');
      assert.ok(!data.includes(marker));
      const out = JSON.parse(data);
      if (checked) {
        assert.equal(out.counts.pass, 1);
        assert.equal(out.truncated, false);
        assert.equal(out.counts.fail, 1);
        assert.equal(out.alreadyDone[0].verifyCmd, cmd);
        if (mode === 'markfail') assert.match(child.stderr, /could not mark/);
        const text = fs.readFileSync(summary, 'utf8');
        assert.match(text, /Checked this run \| 2/);
        assert.ok(!text.includes(marker) && !text.includes(cmd) && !text.includes('BRO-1'));
      } else assert.ok(out.fetchError && out.truncated && out.checked === 0);
    }
  }
});

test('no script passes git the lazy-fetch flag that git before 2.45 rejects (BRO-8773)', () => {
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
  const names = execFileSync('git', ['ls-files', '-z', 'scripts', '.claude', '.github'], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0');
  const flag = '--no-lazy' + '-fetch';
  const used = new RegExp(`['"\`]${flag}|\\bgit\\b[^#\\n]*\\s${flag}`);
  const files = names.filter(f => /\.(?:js|mjs|cjs|ts|sh|py|ya?ml)$|hooks\/[^.]+$/.test(f) && fs.existsSync(path.join(root, f)));
  assert.ok(files.length > 500, 'scan found the scripts');
  assert.ok(used.test(`execFileSync('git', ['${flag}'])`) && used.test(`git ${flag} cat-file`));
  const bad = files.filter(f => fs.readFileSync(path.join(root, f), 'utf8').split('\n').some(l => !/^\s*(?:\/\/|#)/.test(l) && used.test(l)));
  assert.deepEqual(bad, [], 'set GIT_NO_LAZY_FETCH=1 in env instead');
});
