// BRO-10021. Keep the web job unable to change protection, including on a rejected push.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

const require = createRequire(import.meta.url);
const file = new URL('../../.github/workflows/mirror-to-gitlab.yml', import.meta.url);
const source = fs.readFileSync(file, 'utf8');
const wf = require('js-yaml').load(source);
const job = wf.jobs.mirror;
const step = name => job.steps.find(s => s.name === name);
const setup = step('Require the public main workflow');
const push = step('Push to GitLab');
const verify = step('Verify mirror is in sync');
const capacity = job.steps.find(s => s.name.startsWith('Report GitLab storage'));
const repo = 'thomaspryor/Broadwayscore';
const ref = 'refs/heads/main';
const sha = '7'.repeat(40);
const ns = 'Demo/inner-team';
const token = 'example-only_123';
const name = ns + '/broadwayscorecard';
const web = 'https://gitlab.com/' + name;
const url = web + '.git';
const env = { GITLAB_TOKEN: token, GITLAB_NAMESPACE: ns };
const meta = { id: 427, path_with_namespace: name, http_url_to_repo: url, web_url: web, archived: false, default_branch: 'main' };

test('only public main can run the existing schedule or manual path, with no settings writes', () => {
  assert.doesNotMatch(source, /protected_branches|unprotect|DELETE|https:\/\/oauth2:|--no-atomic/i);
  assert.deepEqual(wf.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(wf.on, { schedule: [{ cron: '0 */6 * * *' }], workflow_dispatch: null });
  assert.deepEqual(wf.concurrency, { group: 'gitlab-mirror', 'cancel-in-progress': false });
  assert.equal(job['timeout-minutes'], 120);
  for (const rule of ["github.repository == '" + repo + "'", "github.ref == 'refs/heads/main'",
    "github.event.repository.default_branch == 'main'", "toJSON(github.event.repository.private) == 'false'",
    "github.workflow_ref == '" + repo + "/.github/workflows/mirror-to-gitlab.yml@refs/heads/main'",
    "(github.event_name == 'schedule' || github.event_name == 'workflow_dispatch')"]) {
    assert.ok(job.if.includes(rule), rule);
  }
  const [check, checkout, checkoutRetry, clone] = job.steps;
  assert.deepEqual(checkoutRetry.with, checkout.with);
  assert.equal(checkoutRetry.if, "steps.guard_checkout.outcome != 'success'");
  assert.equal(check, setup);
  assert.equal(checkout.uses, 'actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09');
  assert.deepEqual(checkout.with, { path: 'guard', 'persist-credentials': false, ref: '$' + '{{ github.sha }}',
    'sparse-checkout-cone-mode': false, 'sparse-checkout': 'scripts/lib/verify-web-mirror.js' });
  assert.match(clone.run, /git -C guard rev-parse HEAD/);
  assert.match(clone.run, /git -C repo\.git fetch --no-tags "https:\/\/github\.com\/thomaspryor\/Broadwayscore\.git"/);
  assert.deepEqual(job.steps.filter(s => s.env?.GITLAB_TOKEN), [capacity, push, verify]);
  assert.equal(capacity['continue-on-error'], true);
  assert.match(capacity.run, /verify-web-mirror\.js" capacity/);
  for (const s of [push, verify]) {
    assert.match(s.run, /-c credential\.helper= -c core\.hooksPath=\/dev\/null/);
    assert.match(s.run, /trap 'unset AUTH_HEADER GITLAB_TOKEN' EXIT/);
  }
  assert.match(push.run, /push --atomic --force --prune "\$TARGET" 'refs\/heads\/\*:refs\/heads\/\*' 'refs\/tags\/\*:refs\/tags\/\*'/);
  assert.match(verify.run, /ls-remote --exit-code --refs "\$TARGET" refs\/heads\/main/);
  assert.equal(job.steps.at(-1).uses, './.github/actions/notify-failure');
  assert.equal(check.id, 'trusted');
  const [fetch, retry, notify] = job.steps.slice(-3);
  assert.deepEqual(retry.with, fetch.with);
  assert.equal(retry.uses, fetch.uses);
  assert.equal(retry.id, 'notify_checkout_retry');
  assert.equal(fetch.with.ref, 'refs/heads/main');
  assert.equal(fetch.with['persist-credentials'], false);
  const alerts = "(failure() || cancelled()) && steps.trusted.outcome == 'success'";
  assert.equal(fetch.if, alerts);
  assert.equal(fetch.id, 'notify_checkout');
  assert.equal(retry.if, "(" + alerts + ") && steps.notify_checkout.outcome != 'success'");
  assert.equal(notify.if, alerts + " && (steps.notify_checkout.outcome == 'success' || steps.notify_checkout_retry.outcome == 'success')");
  assert.doesNotMatch(source, /GitHub clone: heads|repository_size=/);
  assert.match(clone.run, /git -C repo\.git rev-parse --verify refs\/heads\/main\^\{commit\}/);
});

test('main validation also rejects wrong workflow SHA, branch, owner and event in the shell', () => {
  const vars = { GITHUB_REPOSITORY: repo, GITHUB_REF: ref, GITHUB_SHA: sha, GITHUB_WORKFLOW_SHA: sha,
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/mirror-to-gitlab.yml@' + ref, GITHUB_EVENT_NAME: 'schedule' };
  const run = extra => spawnSync('bash', ['-c', setup.run], { env: { PATH: process.env.PATH, ...vars, ...extra }, timeout: 2000 }).status; // no PATH = macOS bash 3.2, where a failed [[ ]] does not trip set -e
  assert.equal(run({}), 0);
  // GitHub expressions compare strings without regard to case. The shell
  // guard decides whether either notification step can run on a rejection.
  assert.notEqual(run({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/Main',
    GITHUB_WORKFLOW_REF: repo + '/.github/workflows/mirror-to-gitlab.yml@refs/heads/Main' }), 0);
  assert.equal(run({ GITHUB_EVENT_NAME: 'workflow_dispatch' }), 0);
  for (const k of Object.keys(vars)) assert.notEqual(run({ [k]: 'different' }), 0, k);
});

function requestPlan(replies, requests) {
  return (options, onResponse) => {
    requests.push(options);
    assert.ok(replies.length, 'unexpected additional request');
    const reply = replies.shift();
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      if (reply === 'timeout') return req.emit('error', Object.assign(new Error(), { code: 'ETIMEDOUT' }));
      if (reply === 'error') return req.emit('error', new Error('private transport details'));
      const res = Readable.from([reply.body ?? Buffer.from(JSON.stringify(meta))]);
      res.statusCode = reply.code ?? 200;
      res.headers = { 'content-type': 'application/json', ...reply.headers };
      res.headersDistinct = reply.multiple ? { [reply.multiple]: ['a', 'b'] } : {};
      onResponse(res);
      if (reply.truncated) res.destroy();
      if (reply.earlyClose) {
        res.emit('close');
        res.emit('error', new Error('late stream error'));
        res.emit('end');
      }
    });
    return req;
  };
}
async function exercise(replies, mode = 'verify', extra = {}) {
  const requests = [], waits = [], reports = [];
  const { verifyWebMirror } = require('./verify-web-mirror.js');
  const result = await verifyWebMirror(mode, { ...env, ...extra }, {
    request: requestPlan(replies, requests), wait: async n => waits.push(n), report: line => reports.push(line),
  });
  for (const r of requests) {
    assert.equal(r.hostname, 'gitlab.com');
    assert.equal(r.rejectUnauthorized, true);
    assert.equal(r.headers['PRIVATE-TOKEN'], token);
    assert.ok(r.signal instanceof AbortSignal);
    assert.ok(!JSON.stringify(r.path).includes(token));
  }
  assert.ok(!JSON.stringify(reports).includes(token));
  return { result, requests, waits, reports };
}

test('only exact project metadata is accepted, with a bounded read and a settled result after close', async () => {
  const endpoint = '/api/v4/projects/' + encodeURIComponent(name);
  const ok = await exercise([{}]);
  assert.equal(ok.result, url);
  assert.deepEqual(ok.requests.map(r => [r.method, r.path]), [['GET', endpoint]]);
  assert.deepEqual(ok.reports, []);
  for (const change of [{ archived: true }, { archived: null }, { default_branch: 'other' }, { web_url: web + '/' },
    { path_with_namespace: name.toLowerCase() }, { http_url_to_repo: url + '?x=2' },
    { http_url_to_repo: url.replace('https://', 'https://user@') }]) {
    assert.equal((await exercise([{ body: Buffer.from(JSON.stringify({ ...meta, ...change })) }])).result, null);
  }
  for (const reply of [{ code: 302 }, { code: 401 }, { code: 404 }, { truncated: true }, { multiple: 'content-type' },
    { earlyClose: true }, { headers: { 'content-type': 'application/xml' } }, { headers: { 'content-length': '262145' } },
    { body: Buffer.alloc(262145, 65) }, { body: Buffer.from([0xff]) }, { body: Buffer.from('[]') },
    { body: Buffer.from('{"id":99,' + JSON.stringify(meta).slice(1)) },
    { body: Buffer.from('{"\\u0069d":99,' + JSON.stringify(meta).slice(1)) },
    { body: Buffer.from('{"\\u0061rchived":true,' + JSON.stringify(meta).slice(1)) }]) {
    const out = await exercise([reply]);
    assert.equal(out.result, null);
    assert.equal(out.requests.length, 1);
  }
});

test('invalid namespace, credential or mode cannot initiate a request', async () => {
  const cases = ['', '/lead', 'sub/', '..', 'foo//bar', 'a?u', 'ab.git', 'bad#', 'abc%2F', 'a\\b', 'x\n', '.hidden', 'a.'];
  for (const n of cases) assert.equal((await exercise([], 'verify', { GITLAB_NAMESPACE: n })).requests.length, 0);
  for (const t of ['', 'a\nb', 'abc ', '\t', 'x'.repeat(1025)]) {
    assert.equal((await exercise([], 'verify', { GITLAB_TOKEN: t })).requests.length, 0);
  }
  assert.equal((await exercise([], 'other')).requests.length, 0);
});

test('limited retries apply only to the metadata GET', async () => {
  const ok = await exercise([{ code: 429 }, 'error', {}]);
  assert.equal(ok.result, url);
  assert.deepEqual(ok.waits, [1000, 2000]);
  const fail = await exercise([{ code: 408 }, { code: 502 }, 'error']);
  assert.equal(fail.result, null);
  assert.equal(fail.requests.length, 3);
});

test('capacity is advisory. A partial POST failure never retries or changes protection', async () => {
  const stat = (size, override) => ({ body: Buffer.from(JSON.stringify({ ...meta, statistics: { repository_size: size }, ...override })) });
  for (const n of [undefined, null, 0, '9000000000', 8000000000]) {
    const out = await exercise([stat(n)], 'capacity');
    assert.equal(out.requests.length, 1);
    assert.equal(out.result, url);
  }
  const rejected = await exercise([stat(9000000000, { archived: true })], 'capacity');
  assert.equal(rejected.result, null);
  assert.equal(rejected.requests.length, 1);
  for (const id of [null, -1, 0, 1.3, '42', Number.MAX_SAFE_INTEGER + 1]) {
    const out = await exercise([stat(8000000001, { id })], 'capacity');
    assert.equal(out.requests.length, 1);
    assert.match(out.reports.join(' '), /warning/);
  }
  const prefix = '/api/v4/projects/' + encodeURIComponent(name);
  // Only the immutable id from the validated statistics response may be
  // used for either POST, including if the path changes owners mid-run.
  for (const id of [42, 910]) {
    const empty = { code: 201, body: Buffer.alloc(0), headers: { 'content-length': '0', 'content-type': undefined } };
    const normal = await exercise([stat(8100000000, { id }), empty, empty], 'capacity');
    assert.deepEqual(normal.requests.slice(1).map(r => r.path),
      ['prune', 'eager'].map(k => '/api/v4/projects/' + id + '/housekeeping?task=' + k));
    assert.doesNotMatch(normal.reports.join(' '), /warning/);
  }
  for (const last of [{ code: 201, truncated: true }, { code: 201, headers: { 'content-length': '262145' } },
    { code: 201, headers: { 'content-length': '7' } }, { code: 201, multiple: 'content-type' },
    { code: 201, multiple: 'content-length' }, { code: 201, body: Buffer.alloc(262145) }, { code: 409 },
    'timeout', 'error', { code: 302 }]) {
    const out = await exercise([stat(8000000001), { code: 201 }, last], 'capacity');
    assert.deepEqual(out.requests.map(r => [r.method, r.path]), [
      ['GET', prefix + '?statistics=true'], ['POST', '/api/v4/projects/427/housekeeping?task=prune'], ['POST', '/api/v4/projects/427/housekeeping?task=eager'],
    ]);
    assert.deepEqual(out.waits, []);
    assert.equal(out.result, url);
    assert.match(out.reports.join(' '), /warning/);
  }
});

test('a bad destination or unverifiable primary branch fails before claiming success', () => {
  // Interpret the actual commands with a fake runner and credentials. Suppress
  // the runner mask command as Actions would. No external git or network here.
  const stubs = [
    'echo() { if [[ "$1" == "::add-mask::$EXPECTED" ]]; then return; fi; builtin echo "$@"; }',
    'timeout() {',
    '  [[ "$*" == *"node /run/guard/scripts/lib/verify-web-mirror.js verify" && -n "$GITLAB_TOKEN" ]] || return 30',
    '  [[ "$*" != *"$GITLAB_TOKEN"* ]] || return 31',
    '  printf "%s" "$REPLY"',
    '  [[ "$BREAK" != helper ]]',
    '}',
    'git() {',
    '  [[ -z "${GITLAB_TOKEN+x}" && -z "${GIT_TRACE+x}" && -z "${GIT_CURL_VERBOSE+x}" ]] || return 32',
    '  if [[ "$*" == *"rev-parse"* ]]; then echo "$TIP"; return; fi',
    '  [[ "$AUTH_HEADER" == "$EXPECTED" && "$GIT_TERMINAL_PROMPT" == 0 ]] || return 33',
    '  [[ "$*" == *"http.followRedirects=false"* && "$*" == *"--config-env=http.https://gitlab.com/.extraheader=AUTH_HEADER"* ]] || return 34',
    '  [[ "$*" == *"$REPLY"* && "$*" != *"$EXPECTED"* ]] || return 35',
    '  echo "$AUTH_HEADER" >&2',
    '  [[ "$BREAK" != transfer ]] || return 36',
    '  if [[ "$*" == *"ls-remote"* ]]; then printf "%s\\n" "$ROW_DATA"; fi',
    '}',
  ].join('\n');
  const header = 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64');
  const row = sha + '\trefs/heads/main';
  const run = (which, ok, extra = {}) => {
    const child = spawnSync('bash', ['-e', '-c', stubs + '\n' + which.run], { timeout: 4000, encoding: 'utf8',
      env: { ...env, PATH: process.env.PATH, GITHUB_WORKSPACE: '/run', GIT_TRACE: '1', GIT_CURL_VERBOSE: '1',
        ROW_DATA: row, TIP: sha, BREAK: '', REPLY: url, EXPECTED: header, ...extra } });
    assert.ifError(child.error);
    const log = child.stdout + child.stderr;
    for (const secret of [token, header.split(' ').at(-1), url]) assert.ok(!log.includes(secret));
    assert.equal(child.status === 0, ok, log);
    assert.equal(log.includes('Mirror verified: ' + sha), ok && which === verify);
  };
  for (const phase of [push, verify]) {
    run(phase, true);
    for (const invalid of ['[test]', '*', 'x\n', 'x\ny']) {
      run(phase, false, { GITLAB_NAMESPACE: invalid, REPLY: 'https://gitlab.com/' + invalid + '/broadwayscorecard.git' });
    }
    for (const extra of [{ BREAK: 'helper' }, { BREAK: 'transfer' }, { REPLY: url + '/other' },
      { REPLY: url + '\n' + url }, { REPLY: '' }]) run(phase, false, extra);
  }
  for (const bad of ['', row + '\n' + row, row + 'suffix', row.replace(sha, 'bad'), row.replace(sha, '8'.repeat(40))]) {
    run(verify, false, { ROW_DATA: bad });
  }
  run(verify, false, { TIP: 'bad', ROW_DATA: 'bad\trefs/heads/main' });
});
test('the bounded shell discards partial helper output and confines a header to the Git process', t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'web-mirror-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const lib = path.join(cwd, 'guard/scripts/lib');
  fs.mkdirSync(lib, { recursive: true });
  fs.writeFileSync(path.join(lib, 'verify-web-mirror.js'), [
    'if (process.argv[2] !== "verify" || !process.env.GITLAB_TOKEN || process.env.AUTH_HEADER) process.exit(7);',
    'process.stdout.write(process.env.REPLY);',
    'if (process.env.STOP === "helper") process.exitCode = 8;',
  ].join('\n'));
  fs.writeFileSync(path.join(cwd, 'git'), [
    '#!/bin/bash',
    'echo called >> calls',
    '[[ -z "${GITLAB_TOKEN+x}" && "$AUTH_HEADER" == "$EXPECTED" && "$*" != *"$EXPECTED"* ]] || exit 11',
    'echo "$AUTH_HEADER" >&2',
    '[[ "$STOP" != transfer ]] || exit 12',
    'echo ok >> calls',
  ].join('\n'), { mode: 0o700 });
  const header = 'Authorization: Basic ' + Buffer.from('oauth2:' + token).toString('base64');
  // Stock macOS lacks GNU timeout. Keep the outer seven-second limit
  // below while exercising the same helper and Git child on developer Macs.
  if (process.platform === 'darwin') {
    fs.writeFileSync(path.join(cwd, 'timeout'), '#!/bin/bash\nshift 2\nexec "$@"\n', { mode: 0o700 });
  }
  const calls = path.join(cwd, 'calls');
  for (const stop of ['helper', 'transfer', '']) {
    fs.writeFileSync(calls, '');
    const result = spawnSync('bash', ['-e', '-c', push.run], { cwd, timeout: 7000, encoding: 'utf8',
      env: { ...env, GITHUB_WORKSPACE: cwd, PATH: cwd + path.delimiter + process.env.PATH, REPLY: url, STOP: stop, EXPECTED: header } });
    assert.ifError(result.error);
    assert.equal(result.status === 0, !stop);
    assert.equal(fs.readFileSync(calls, 'utf8'), stop === 'helper' ? '' : stop ? 'called\n' : 'called\nok\n');
    const output = result.stdout.replace('::add-mask::' + header + '\n', '') + result.stderr;
    assert.ok(!output.includes(header) && !output.includes(token));
  }
});
test('a stalled POST terminates at the signal even if the transport never responds or finishes', async t => {
  const { verifyWebMirror } = require('./verify-web-mirror.js');
  let deadline;
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 10000);
    deadline = new AbortController();
    return deadline.signal;
  });
  const posts = [], closed = [], reports = [];
  const request = (options, response) => {
    if (options.method === 'GET') {
      return requestPlan([{ body: Buffer.from(JSON.stringify({ ...meta, statistics: { repository_size: 8800000000 } })) }], [])(options, response);
    }
    posts.push(options.path.split('=').at(-1));
    const req = new EventEmitter();
    req.destroy = () => closed.push('request');
    req.end = () => queueMicrotask(() => {
      if (posts.length === 2) {
        const res = Object.assign(new EventEmitter(), { statusCode: 201, headers: {}, destroy: () => closed.push('stream') });
        response(res);
      }
      deadline.abort(); // This transport deliberately ignores the signal.
    });
    return req;
  };
  const result = await verifyWebMirror('capacity', env, { request, report: msg => reports.push(msg) });
  assert.equal(result, url);
  assert.deepEqual(posts, ['prune', 'eager']);
  assert.deepEqual(closed.sort(), ['request', 'request', 'stream']);
  assert.equal(reports.filter(s => s.includes('warning')).length, 2);
});
