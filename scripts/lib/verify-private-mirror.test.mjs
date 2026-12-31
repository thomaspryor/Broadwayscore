// BRO-10015: a correct SHA after a transfer cannot tell us who can read it.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const helper = fileURLToPath(new URL('./verify-private-mirror.js', import.meta.url));
const jobs = [
  ['data', 'broadway-scorecard-data'],
  ['review-texts', 'broadway-review-texts'],
];
const namespace = 'Example/inner-group';
const env = { GITLAB_NAMESPACE: namespace, GITLAB_TOKEN: 'test-value-only' };
function metadata(slug) {
  const name = namespace + '/' + slug;
  const web = 'https://gitlab.com/' + name;
  return { visibility: 'private', path_with_namespace: name, web_url: web, http_url_to_repo: web + '.git' };
}

for (const [workflow, slug] of jobs) {
  const yml = require('js-yaml').load(fs.readFileSync(new URL(
    '../../.github/workflows/mirror-' + workflow + '-to-gitlab.yml', import.meta.url), 'utf8'));
  const { steps } = yml.jobs.mirror;
  const [ref, checkout, checkoutRetry, clone, push, verify, notifyCheckout, notifyRetry, notify] = steps;
  test(workflow + ' checks the private destination before each GitLab operation', () => {
    assert.deepEqual(yml.on.workflow_run.branches, ['main']);
    assert.deepEqual(yml.on.workflow_run.types, ['completed']);
    assert.ok(yml.on.schedule.length && 'workflow_dispatch' in yml.on);
    assert.equal(steps.filter(s => s.run?.includes('node guard/scripts/lib/verify-private-mirror.js ' + slug + ' 2>/dev/null)')).length, 2);
    assert.equal(steps.length, 9);
    for (const [first, retry] of [[checkout, checkoutRetry], [notifyCheckout, notifyRetry]]) {
      assert.equal(retry.uses, first.uses);
      assert.deepEqual(retry.with, first.with);
      assert.ok(retry.if.endsWith("steps." + first.id + ".outcome != 'success'"));
      assert.equal(retry['continue-on-error'], undefined);
    }
    assert.equal(checkout.uses, notifyCheckout.uses);
    assert.match(checkout.uses, /^actions\/checkout@[0-9a-f]{40}$/);
    assert.deepEqual(checkout.with, {
      ref: '$' + '{{ github.sha }}', path: 'guard', 'persist-credentials': false,
      'sparse-checkout-cone-mode': false, 'sparse-checkout': 'scripts/lib/verify-private-mirror.js',
    });
    for (const step of [ref, checkout, clone]) assert.doesNotMatch(JSON.stringify(step), /GITLAB_MIRROR_TOKEN/);
    for (const step of [ref, checkout, clone, push, verify]) assert.equal(step.if, undefined);
    for (const step of [ref, clone, push, verify]) assert.equal(step['continue-on-error'], undefined);
    assert.doesNotMatch(JSON.stringify(steps), /curl |protected_branches|https:\/\/[^/ "]+@/);
    for (const step of [push, verify]) {
      assert.equal(step.env.GITLAB_TOKEN, '$' + '{{ secrets.GITLAB_MIRROR_TOKEN }}');
      assert.equal(step.env.GITLAB_NAMESPACE, '$' + '{{ vars.GITLAB_NAMESPACE }}');
      assert.ok(step.run.includes('node guard/scripts/lib/verify-private-mirror.js ' + slug + ' 2>/dev/null)'));
      assert.doesNotMatch(step.run, /\bcd /);
    }
    assert.equal(verify.name, 'Verify mirror is in sync');
    assert.equal(notifyCheckout.if, 'failure() || cancelled()');
    assert.equal(notifyCheckout.with.ref, 'refs/heads/main');
    assert.equal(notifyCheckout.with['persist-credentials'], false);
    assert.equal(notify.if, notifyCheckout.if);
    assert.equal(notify.uses, './.github/actions/notify-failure');
    assert.ok(notify.with.resend_api_key && notify.with.owner_email);
  });

  test(workflow + ' stops before the affected Git command and never changes branch settings', t => {
    const cwd = fs.mkdtempSync(path.join(tmpdir(), 'mirror-guard-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const scripts = path.join(cwd, 'guard/scripts/lib');
    fs.mkdirSync(scripts, { recursive: true });
    fs.copyFileSync(helper, path.join(scripts, 'verify-private-mirror.js'));
    const sha = 'a'.repeat(40);
    const vars = { ...env, GITHUB_EVENT_NAME: 'workflow_run', GITHUB_REF: 'refs/heads/main', DEFAULT_BRANCH: 'main',
      GITHUB_WORKFLOW_REF: 'owner/public/.github/workflows/mirror-' + workflow + '-to-gitlab.yml@refs/heads/main',
      GITHUB_SHA: sha, GITHUB_REPOSITORY: 'owner/public', UPSTREAM_REPO: 'owner/public',
      UPSTREAM_BRANCH: 'main', UPSTREAM_STATUS: 'completed', GH_PAT: 'source-only-test',
      GITHUB_STEP_SUMMARY: path.join(cwd, 'summary'), PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' };
    const target = metadata(slug).http_url_to_repo;
    // Exercise the exact shells, the real CLI and the URL it returns, without
    // a network, a real secret or any external repository.
    fs.writeFileSync(path.join(cwd, 'mock.cjs'), [
      "const https = require('node:https');",
      'https.get = (opts, cb) => {',
      "  if (process.env.FAIL === 'interrupt') process.kill(process.pid, 'SIGTERM');",
      "  if (process.env.FAIL === 'other') { process.stdout.write('https://gitlab.com/other/other.git'); process.exit(0); }",
      "  const res = new (require('node:stream').Readable)({ read() {} });",
      "  res.statusCode = 200; res.complete = true; res.headers = {'content-type': 'application/json'};",
      '  const payload = ' + JSON.stringify(metadata(slug)) + ';',
      "  if (process.env.FAIL) payload.visibility = 'public';",
      "  res.push(JSON.stringify(payload)); res.push(null);",
      '  cb(res); return res;',
      '};',
    ].join('\n'));
    const stub = [
      'git() {',
      '  case " $* " in',
      '    *" rev-parse "*) echo "$GITHUB_SHA"; return ;;',
      '    *" clone "*) [[ "$AUTH_HEADER" == "$SOURCE" && "$*" == *"http.https://github.com/.extraheader=AUTH_HEADER"* && "$*" == *"http.followRedirects=false"* ]] || exit 20;',
      '      echo "$*" >> calls; echo "$AUTH_HEADER" >&2; return ;;',
      '    *" push "*) op=push ;;',
      '    *" ls-remote "*) op=lookup ;;',
      '    *) exit 22 ;;',
      '  esac',
      '  [[ "$*" == *"http.followRedirects=false"* && "$*" == *"--config-env=http.https://gitlab.com/.extraheader=AUTH_HEADER"* ]] || exit 23',
      '  [[ "$AUTH_HEADER" == "$EXPECTED" ]] || exit 24',
      '  echo "$*" >> calls',
      '  echo "$AUTH_HEADER" >&2',
      '  [[ "$op" != "$STOP" ]] || return 25',
      '  if [[ "$op" == lookup ]]; then printf "%s\\trefs/heads/main\\n" "$REMOTE"; fi',
      '}',
    ].join('\n');
    function run(step, extra = {}) {
      const trace = path.join(cwd, 'calls');
      fs.writeFileSync(trace, '');
      const header = 'Authorization: Basic ' + Buffer.from('oauth2:' + env.GITLAB_TOKEN).toString('base64');
      const r = spawnSync('bash', ['-c', stub + '\n' + step.run], { cwd, encoding: 'utf8', timeout: 6000,
        env: { ...vars, EXPECTED: header, SOURCE: 'Authorization: Basic ' + Buffer.from('x-access-token:' + vars.GH_PAT).toString('base64'),
          REMOTE: sha, STOP: '', NODE_OPTIONS: '--require=./mock.cjs', ...extra } });
      assert.ifError(r.error);
      const args = fs.readFileSync(trace, 'utf8');
      for (const privateValue of [env.GITLAB_TOKEN, vars.GH_PAT, header, Buffer.from('x-access-token:' + vars.GH_PAT).toString('base64')]) {
        assert.equal((r.stdout + r.stderr + args).includes(privateValue), false);
      }
      assert.equal((r.stdout + r.stderr).includes(target), false);
      return { status: r.status, args, message: r.stdout };
    }
    for (const event of ['schedule', 'workflow_dispatch', 'workflow_run']) {
      assert.equal(run(ref, { GITHUB_EVENT_NAME: event }).status, 0);
    }
    for (const bad of [{ UPSTREAM_REPO: 'other/repo' }, { UPSTREAM_BRANCH: 'other' }, { UPSTREAM_STATUS: 'pending' },
      { GITHUB_REF: 'refs/heads/topic' }, { GITHUB_EVENT_NAME: 'pull_request' }, { DEFAULT_BRANCH: 'other' }]) {
      assert.notEqual(run(ref, bad).status, 0);
    }
    for (const event of ['schedule', 'workflow_dispatch']) {
      const fork = vars.GITHUB_WORKFLOW_REF.replace('refs/heads/main', 'refs/heads/topic');
      assert.notEqual(run(ref, { GITHUB_EVENT_NAME: event, GITHUB_WORKFLOW_REF: fork }).status, 0);
    }
    const start = run(clone);
    assert.equal(start.status, 0);
    assert.ok(start.args.includes('clone --mirror https://github.com/') && start.args.endsWith('/' + slug + '.git repo.git\n'));
    for (const step of [push, verify]) {
      for (const opt of [{ FAIL: 'public' }, { FAIL: 'interrupt' }, { FAIL: 'other' }, { GITLAB_NAMESPACE: '' }, { GITLAB_TOKEN: '' }]) {
        const result = run(step, opt);
        assert.notEqual(result.status, 0);
        assert.equal(result.args, '');
      }
    }
    const a = run(push), b = run(verify);
    assert.equal(a.status, 0);
    assert.ok(a.args.includes('push --atomic --force ' + target + ' refs/heads/*:refs/heads/* refs/tags/*:refs/tags/*'));
    assert.equal(b.status, 0);
    assert.ok(b.args.includes('ls-remote --exit-code ' + target + ' refs/heads/main'));
    assert.ok(b.message.includes('Mirror verified: ' + sha));
    assert.notEqual(run(push, { STOP: 'push' }).status, 0);
    assert.notEqual(run(verify, { STOP: 'lookup' }).status, 0);
    assert.notEqual(run(verify, { REMOTE: 'b'.repeat(40) }).status, 0);
  });
}

const data = metadata(jobs[0][1]);
const valid = JSON.stringify({ ...data, optional: [{ str: 'nested } " : value' }] });

async function probe(replies, slug = jobs[0][1], input = env) {
  const { verifyPrivateMirror } = require(helper);
  const delays = [];
  let calls = 0;
  const get = (options, receive) => {
    assert.equal(options.hostname, 'gitlab.com');
    assert.equal(options.path, '/api/v4/projects/' + encodeURIComponent(namespace + '/' + slug));
    assert.equal(options.rejectUnauthorized, true);
    assert.equal(options.headers['PRIVATE-TOKEN'], env.GITLAB_TOKEN);
    assert.ok(options.signal instanceof AbortSignal);
    const reply = replies[calls++];
    assert.ok(reply, 'unexpected retry');
    const req = new EventEmitter();
    queueMicrotask(() => {
      if (reply.code) return req.emit('error', Object.assign(new Error('network'), { code: reply.code }));
      const body = reply.body ?? valid;
      const res = Readable.from([Buffer.from(body)]);
      Object.assign(res, {
        complete: reply.complete ?? true,
        headers: { 'content-type': 'application/json; charset=utf-8', ...reply.headers },
        statusCode: reply.status ?? 200,
      });
      receive(res);
    });
    return req;
  };
  const result = await verifyPrivateMirror(slug, input, get, async ms => delays.push(ms));
  assert.equal(calls, replies.length);
  assert.deepEqual(delays, [1000, 2000].slice(0, Math.max(calls - 1, 0)));
  return result;
}

test('Git uses the ephemeral authorization header only for the selected HTTPS host', () => {
  for (const host of ['github.com', 'gitlab.com']) {
    const header = 'Authorization: Basic ' + Buffer.from('demo:dummy').toString('base64');
    const check = name => spawnSync('git', [
      '-c', 'http.followRedirects=false', '--config-env=http.https://' + host + '/.extraheader=AUTH_HEADER',
      'config', '--get-urlmatch', 'http.extraheader', 'https://' + name + '/team/repo.git',
    ], { cwd: tmpdir(), env: { PATH: process.env.PATH, AUTH_HEADER: header, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' });
    assert.equal(check(host).stdout.trim(), header);
    assert.equal(check(host + '.example').status, 1);
  }
});

test('only one complete private project with both canonical URLs is accepted', async () => {
  assert.equal(await probe([{}]), data.http_url_to_repo);
  for (const changes of [
    { visibility: 'public' }, { visibility: 'internal' }, { visibility: 'Private' }, { visibility: undefined },
    { path_with_namespace: 'other/repo' }, { path_with_namespace: data.path_with_namespace.toLowerCase() },
    { web_url: data.web_url + '/' }, { http_url_to_repo: data.http_url_to_repo + '?other' },
    { http_url_to_repo: data.http_url_to_repo.replace('gitlab.com', 'gitlab.com.example') },
    { http_url_to_repo: data.http_url_to_repo + '\n' }, { http_url_to_repo: [data.http_url_to_repo] },
    metadata(jobs[1][1]),
  ]) assert.equal(await probe([{ body: JSON.stringify({ ...data, ...changes }) }]), null);
  for (const body of ['null', '', '{', '[' + valid + ']', valid + valid,
    '{"visibility":"public",' + valid.slice(1), '{"\\u0076isibility":"internal",' + valid.slice(1),
    valid + ' '.repeat(256 * 1024), Buffer.concat([Buffer.from(valid), Buffer.of(0xff)])]) {
    assert.equal(await probe([{ body }]), null);
  }
  for (const reply of [{ complete: false }, { headers: { 'content-type': 'text/html' } },
    { headers: { 'content-length': '262145' } }]) assert.equal(await probe([reply]), null);
});

test('reject wrong or ambiguous destinations without making a request', async () => {
  for (const part of ['', null, '.', '..', '/x', 'x/', 'a//b', 'a/b/..', 'a.git', 'x%2Fy', 'x%252fy',
    'x..y', 'x\\y', 'a:b', 'x@host', 'a\b', 'a b', 'x\n']) {
    assert.equal(await probe([], jobs[0][1], { ...env, GITLAB_NAMESPACE: part }), null);
  }
  for (const slug of ['wrong', '../other', '', undefined]) {
    assert.equal(await probe([], slug ?? null), null);
  }
  for (const token of ['', undefined, 'bad\ninput']) {
    assert.equal(await probe([], jobs[0][1], { ...env, GITLAB_TOKEN: token }), null);
  }
});

test('retry only transient errors and require a fresh positive result', async () => {
  for (const status of [201, 204, 301, 302, 307, 308, 400, 401, 403, 404]) {
    assert.equal(await probe([{ status }]), null);
  }
  for (const code of ['ENOTFOUND', 'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID']) {
    assert.equal(await probe([{ code }]), null);
  }
  for (const first of [{ status: 408 }, { status: 429 }, { status: 500 }, { status: 503 },
    { code: 'ECONNRESET' }, { code: 'ETIMEDOUT' }]) {
    assert.equal(await probe([first, {}]), data.http_url_to_repo);
    assert.equal(await probe([first, first, {}]), data.http_url_to_repo);
    assert.equal(await probe([first, first, first]), null);
    assert.equal(await probe([first, { status: 404 }]), null);
  }
});
