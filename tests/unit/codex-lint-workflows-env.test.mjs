// BRO-9555: the Codex land check must run lint-workflows the way land.yml does, including the
// live-data-lane step. Without LAND_BASE that step is skipped, so Codex pushed land refs whose
// new tests read live data and land.yml refused them (land/codex-bro-9452, land/codex-bro-9652).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { lintWorkflowsGateEnv } = require('../../scripts/lib/codex-runner.js');
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('lint-workflows gate env sets the base and arms live-data-lane', () => {
  const env = lintWorkflowsGateEnv('0133c4973abc', {});
  assert.equal(env.GAUNTLET_GATES, 'lint-workflows');
  assert.equal(env.LAND_BASE, '0133c4973abc');
  assert.equal(env.LAND_LIVE_DATA_LANE_ARMED, '1');
  assert.equal(lintWorkflowsGateEnv('abc', { LAND_LIVE_DATA_LANE_ARMED: '0' }).LAND_LIVE_DATA_LANE_ARMED, '0', 'kill switch');
  assert.throws(() => lintWorkflowsGateEnv(''), /base commit required/);
  assert.throws(() => lintWorkflowsGateEnv(undefined), /base commit required/);
});

test('the gauntlet still keys live-data-lane on the same variable names', () => {
  const sh = read('scripts/lib/land-gauntlet.sh');
  assert.match(sh, /if \[ -n "\$\{LAND_BASE:-\}" \] && \[ -f scripts\/live-data-lane\.js \]/);
  assert.match(sh, /LAND_LIVE_DATA_LANE_ARMED/);
});

test('the Codex runner passes that env to its lint-workflows run', () => {
  const src = read('scripts/codex/daily-runner.js');
  const fn = src.slice(src.indexOf('function lintWorkflows('), src.indexOf('function cleanTree('));
  assert.ok(fn.length > 0, 'lintWorkflows() not found in daily-runner.js');
  assert.match(fn, /env: R\.lintWorkflowsGateEnv\(cardBase\)/);
});

const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const { sandboxEnv } = require('../../scripts/lib/codex-sandbox.js');

function preparation() {
  const workflow = read('.github/workflows/codex-runner.yml');
  const steps = require('js-yaml').load(workflow).jobs.run.steps;
  const setup = steps.find(s => s.id === 'lint_tools');
  assert.ok(setup, 'prepare both scanners once per hosted job');
  assert.equal(steps.indexOf(setup), 1);
  assert.equal(steps[0].with['persist-credentials'], false);
  assert.equal(setup['continue-on-error'], true);
  assert.doesNotMatch(setup.run, /GITHUB_PATH|\bsudo\b|\$\{\{|install-release-binary/);
  const launch = steps.find(s => s.name === 'Run Codex card runner');
  assert.equal(launch.env.CODEX_LINT_TOOLS, '$' + '{{ steps.lint_tools.outputs.dir }}');
  assert.equal(workflow.split('steps.lint_tools.outputs.dir').length, 2);
  const parts = setup.run.match(/^timeout 55s python3 -I - <<'PY'\n([\s\S]+)\nPY\s*$/);
  assert.ok(parts);
  return parts[1];
}

test('worker releases track the scanner pins in Land without changing the missing-tool verdict', () => {
  const source = preparation();
  const land = read('.github/workflows/land.yml');
  for (const name of ['actionlint', 'gitleaks']) {
    const version = land.match(new RegExp(name.toUpperCase() + '_VERSION=([0-9.]+)'))[1];
    assert.ok(source.includes('"' + name + '_' + version + '_linux_'));
    assert.ok(source.includes('"v' + version + '"'));
    const row = source.split('"' + name + '", ')[1].split(')')[0];
    const [, length, digest] = row.match(/^\d+, \d+, (\d+),\s*"[a-f0-9]{64}",\s*"([a-f0-9]{64})"/);
    assert.ok(lintWorkflowsGateEnv.toString().includes("'" + name + "', " + length + ", '" + digest + "'"), name);
  }
  const gate = read('scripts/lib/land-gauntlet.sh');
  assert.match(gate, /lwgate "gitleaks-code-paths scanner-missing" false/);
  assert.match(gate, /lwgate actionlint actionlint /);
});

test('only the keyless workflow audit gets a complete, read-only pair before the user switch', t => {
  const root = '/tmp/bsc-lint.' + require('node:crypto').randomBytes(12).toString('hex');
  fs.mkdirSync(root, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { CODEX_LINT_TOOLS: root, PATH: '/usr/bin:/bin', CI: 'true', GITHUB_ACTIONS: 'true' };
  const original = { ...env };
  // Substitute only the two pins in a private copy. Production has no override.
  const pin = require('node:crypto').createHash('sha256').update('fixture').digest('hex');
  const src = lintWorkflowsGateEnv.toString().replace(/, \d+, '[a-f0-9]{64}'/g, ", 7, '" + pin + "'");
  const stage = require('node:vm').runInNewContext('(' + src + ')', { require, process });
  const get = delta => stage('abc', { ...env, ...delta });
  const put = name => {
    fs.writeFileSync(root + '/' + name, 'fixture', { flag: 'wx' });
    fs.chmodSync(root + '/' + name, 0o555);
  };
  fs.chmodSync(root, 0o755);
  put('actionlint');
  assert.equal(get().PATH, undefined);
  put('gitleaks');
  assert.equal(lintWorkflowsGateEnv('abc', env).PATH, undefined, 'wrong length');
  const extra = get({ LAND_LIVE_DATA_LANE_ARMED: '0' });
  assert.equal(extra.PATH, root + ':' + env.PATH);
  assert.equal(extra.LAND_LIVE_DATA_LANE_ARMED, '0');
  assert.deepEqual(env, original);
  assert.equal(sandboxEnv(env, { home: '/tmp', extra }).PATH, extra.PATH);
  assert.equal(sandboxEnv(env, { home: '/tmp' }).PATH, env.PATH);
  assert.equal(sandboxEnv(env, { home: '/tmp' }).CODEX_LINT_TOOLS, undefined);
  for (const delta of [{ CI: 'false' }, { GITHUB_ACTIONS: '' }, { PATH: '' }, { CODEX_LINT_TOOLS: root + ':.' }]) {
    assert.equal(get(delta).PATH, undefined);
  }
  fs.chmodSync(root, 0o777);
  assert.equal(get().PATH, undefined);
  fs.chmodSync(root, 0o755);
  put('extra');
  assert.equal(get().PATH, undefined);
  fs.unlinkSync(root + '/extra');
  fs.chmodSync(root + '/gitleaks', 0o777);
  assert.equal(get().PATH, undefined);
  fs.writeFileSync(root + '/gitleaks', 'changed');
  fs.chmodSync(root + '/gitleaks', 0o555);
  assert.equal(get().PATH, undefined, 'same length with wrong digest');
  fs.unlinkSync(root + '/gitleaks');
  fs.linkSync(root + '/actionlint', root + '/gitleaks');
  assert.equal(get().PATH, undefined, 'extra link');
  fs.unlinkSync(root + '/gitleaks');
  fs.symlinkSync('actionlint', root + '/gitleaks');
  assert.equal(get().PATH, undefined, 'no following symlinks');
  // The target has acceptable contents, mode and one hard link. The open
  // itself must reject the symlink, even if a preliminary lstat said file.
  const mockFs = { ...fs, lstatSync: fs.statSync };
  const raced = require('node:vm').runInNewContext('(' + src + ')', {
    require: name => name === 'node:fs' ? mockFs : require(name), process,
  });
  assert.equal(raced('abc', env).PATH, undefined);
});

test('the setup publishes only after checking both archives and their contents, without executing either', () => {
  // Run the step with tiny local releases. Replace network access and release pins only.
  const source = preparation();
  const program = String.raw`
import contextlib, hashlib, io, os, pathlib, tarfile, tempfile, urllib.request
from unittest.mock import patch
src = ${JSON.stringify(source)}
head, tail = src.split("\ntry:\n    prepare()")
exec(head)
assets = {}
digest = lambda b: hashlib.sha256(b).hexdigest()
fixture = []
for repo, tag, asset, name, *_ in pins:
    data = ("not executable " + name).encode()
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as archive:
        info = tarfile.TarInfo(name)
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
    blob = assets[asset] = stream.getvalue()
    fixture.append((repo,tag,asset,name,len(blob),1,len(data),digest(blob),digest(data)))
class Local:
    def open(self,url,timeout):
        if variant == 'unavailable': raise OSError("do not echo upstream text")
        return io.BytesIO(assets[url.split('/')[-1]])
for variant in ['valid','unavailable','length','count','archive','binary']:
    for j in [0,1]:
        pins = [list(row) for row in fixture]
        if variant == 'length': pins[j][4] += 1
        if variant == 'count': pins[j][5] += 1
        if variant == 'archive': pins[j][-2] = '0' * 64
        if variant == 'binary': pins[j][-1] = '0' * 64
        with tempfile.TemporaryDirectory() as d:
            result = pathlib.Path(d)/'output'
            os.environ['GITHUB_OUTPUT'] = str(result)
            report = io.StringIO()
            with patch.object(urllib.request,'build_opener',return_value=Local()), contextlib.redirect_stdout(report):
                exec("try:\n    prepare()" + tail)
            assert "upstream text" not in report.getvalue()
            if variant != 'valid':
                assert not result.exists() and '::warning::' in report.getvalue()
                continue
            folder = pathlib.Path(result.read_text().strip().split('=',1)[1])
            assert folder.parent == pathlib.Path('/tmp') and folder.name.startswith('bsc-lint.')
            try:
                assert sorted(f.name for f in folder.iterdir()) == ['actionlint','gitleaks']
                for f in folder.iterdir():
                    assert f.read_bytes() == ("not executable " + f.name).encode()
            finally:
                for name in ['actionlint','gitleaks']:
                    (folder/name).unlink()
                folder.rmdir()
print("verified")
`;
  const run = spawnSync('python3', ['-I', '-'], {
    input: program, timeout: 20000, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(run.status, 0, run.stderr || String(run.error));
  assert.equal(run.stdout.trim(), 'verified');
});

test('all failed lint audits reach the real baseline comparison even if the host lacks actionlint', () => {
  // Exercise the worker's selection AND its verdict, with both actual tools and
  // side effects replaced. Only the lint gate fails. No run lock or card access.
  const src = read('scripts/codex/daily-runner.js');
  const fn = name => {
    const start = src.indexOf('function ' + name + '(');
    assert.notEqual(start, -1, name);
    return src.slice(start, src.indexOf('\n}', start) + 2);
  };
  const D = require('../../scripts/lib/land-gate-delta.js');
  const R = require('../../scripts/lib/codex-runner.js');
  const noop = () => {};
  const green = { exit: 0, text: '' };
  const calls = [];
  const baseComparisons = { usable: 0 };
  let result, baseline;
  const audit = require('node:vm').runInNewContext(
    fn('isolatedBranchRuns') + '\n' + fn('landFailuresWith') + '\nlandFailuresWith', {
      R: { ...R, DATA_DIRS: [] }, WT: '/branch', BASE_WT: '/base', ROOT: '/repo', JSON_MARK: 'fixture',
      path: require('node:path'), fs: { readdirSync: () => ['gate.test.mjs'] }, process: { env: {} },
      SB: { runMarked: () => ({ value: ['unit.test.mjs'] }), withTrees: (_, run) => run() },
      timings: { time: (_, run) => run() }, requireSandbox: noop, keepLock: noop, cleanTree: noop,
      provideData: noop, prepareBase: noop, tail: s => s, sh: () => ({ code: 127 }), log: noop, baseComparisons,
      unitBatch: () => green,
      lintWorkflows(root) {
        calls.push(root);
        return { root, ...(root === '/branch' ? result : baseline) };
      },
    });
  const check = (branch, base, fails) => {
    calls.length = 0;
    result = branch;
    baseline = base;
    const out = audit(D, 'fixture');
    assert.equal(out !== null, fails, JSON.stringify(branch));
    assert.deepEqual(calls, branch.exit === 0 ? ['/branch'] : ['/branch', '/base']);
    return out;
  };
  check(green, green, false);
  const label = n => '::error::lint-workflows gate failed: actionlint (exit ' + n + ')';
  for (const exit of [1, 2, 126, 127, 137, null]) {
    for (const text of ['', '::error::lint-workflows gate failed:', label(exit ?? 137)]) {
      check({ exit, text }, green, true);
    }
  }
  check({ exit: 1, text: '.github/workflows/a b.yml:12:1: invalid [rule]\n' + label(1) }, green, true);
  const failed = { exit: 1, text: '.github/workflows/a.yml:12:1: invalid [rule]\n' + label(1) };
  check(failed, failed, false);
  check({ exit: 1, text: failed.text + '\n::error::lint-workflows gate failed: another (exit 1)' }, failed, true);
  // BRO-10360: a base run that gave no usable result is "not judged" and names no check; a branch
  // run that did not finish, or a red branch over a green base, stays a verdict on the change.
  // It also counts the gates fresh main gave a usable result for: the slot loop's proof the comparison works.
  for (const base of [{ exit: null, text: '' }, { exit: 1, text: 'Killed' }]) {
    const before = baseComparisons.usable;
    const out = check(failed, base, true);
    assert.equal(R.landNotJudged(out), true, JSON.stringify(base));
    assert.deepEqual(R.landFailureNamesIn(out), []);
    assert.equal(baseComparisons.usable, before, 'an unusable base is no comparison');
  }
  const before = baseComparisons.usable;
  assert.equal(R.landNotJudged(check(failed, green, true)), false);
  assert.equal(baseComparisons.usable, before + 1, 'a usable base counts once per gate');
  assert.ok(R.landFailureNamesIn(check(failed, green, true)).length > 0);
  for (const base of [green, { exit: null, text: '' }]) assert.equal(R.landNotJudged(check({ exit: null, text: '' }, base, true)), false, 'the branch run did not finish');
});
