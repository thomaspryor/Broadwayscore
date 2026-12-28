// BRO-8715: the traffic and affiliate owner emails were switched off without the owner's approval.
// They must send unconditionally (no repo-variable gate).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import yaml from 'js-yaml';
import transfer from '../../scripts/lib/traffic-mail-transfer.js';
import { makeTmpDir } from '../../scripts/lib/tmpdir-for-tests.js';

const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
const step = (y, name) => {
  const i = y.indexOf(`- name: ${name}`);
  assert.ok(i >= 0, `step "${name}" not found`);
  const rest = y.slice(i + 5);
  const j = rest.search(/\n      - name: /);
  return y.slice(i, j < 0 ? undefined : i + 5 + j);
};

test('traffic report owner email has no vars.* gate', () => {
  const s = step(read('analyze-traffic-sources.yml'), 'Email the report to the owner');
  assert.doesNotMatch(s, /vars\./);
  assert.match(s, /if: always\(\) && inputs\.send_email != 'false'/);
});

// BRO-9749: the old affiliate report only stands aside for the ticket revenue email the owner
// approved (AFFILIATE_EMAIL_V2, Dec 23 2026), which the dashboard job then sends. No other gate.
test('affiliate report email: no gate except the owner-approved new email', () => {
  const y = read('weekly-affiliate-report.yml');
  for (const name of ['Generate affiliate report', 'Send email via Resend']) {
    const ifs = step(y, name).match(/\n\s+if:.*/g) || [];
    assert.deepEqual(ifs.map((l) => l.trim()), ["if: vars.AFFILIATE_EMAIL_V2 != 'true'"], name);
  }
  assert.doesNotMatch(y, /^\s*cat \/tmp\/report\.txt/m, 'the public log must not print the figures');
});

// First bash on PATH, as on the runner: macOS /bin/bash is 3.2, where set -e ignores a failing [[ ]] (BRO-8077).
const BASH = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim();

// Execute the checked-in shell steps with a closed PATH. No real node,
// curl, credentials, addresses or outbound connections in the child.
test('weekly reports preserve both private bodies, acceptance checks and traffic exit status', (t) => {
  const root = makeTmpDir(t, 'weekly-reports-');
  for (const cmd of ['cat', 'date', 'jq', 'mktemp', 'rm', 'rmdir', 'stat']) {
    const tool = execFileSync('bash', ['-c', 'command -v "$1"', 'lookup', cmd], { encoding: 'utf8' }).trim();
    fs.symlinkSync(tool, path.join(root, cmd));
  }
  const fake = (cmd, body) => fs.writeFileSync(path.join(root, cmd), '#!/bin/bash\nset -eu\n' + body, { mode: 0o700 });
  // The workflow runs on Linux. macOS stat has no -c, so translate the two formats it uses (BRO-8077).
  if (spawnSync('stat', ['-c', '%a', root]).status !== 0) {
    fs.rmSync(path.join(root, 'stat'));
    fake('stat', 'f=${2//%a/%Lp}; f=${f//%h/%l}; shift 3\nexec /usr/bin/stat -f "$f" -- "$@"');
  }
  fake('node', [
    'echo private-canary >&2',
    'if [[ "$1" == scripts/email-traffic-report.js ]]; then',
    '  [[ "$*" == *--extras=traffic-analysis/weekly-extras.json* ]] || exit 12',
    '  echo private-canary; exit "$STATUS"',
    'fi',
    'if [[ "$1" == scripts/build-weekly-extras.js ]]; then echo private-canary; exit "$STATUS"; fi',
    'if [[ "$*" == *--html* ]]; then echo private-canary-html; else echo private-canary-text; exit "${TEXT_STATUS:-$STATUS}"; fi',
    'exit "$STATUS"',
  ].join('\n'));
  fake('curl', [
    'echo private-canary >&2',
    '[[ "$*" != *private-canary* && "$*" != *owner@example.invalid* ]] || { echo leaked > leak; exit 9; }',
    '[[ "$*" == *"-H @-"* && "$*" == *"--max-time 60"* ]] || exit 10',
    'cat > headers',
    'while [[ "$1" != --data-binary ]]; do shift; done',
    '[[ "$2" == @/* && $(stat -c %a -- "${2#@}") == 600 ]] || exit 13',
    'cat "${2#@}" > payload',
    'echo called >> calls',
    'while [[ "$1" != -o ]]; do shift; done',
    'echo "$BODY" > "$2"',
    'printf "%s|%s" "$HTTP" "$MIME"',
    'exit "$STATUS"',
  ].join('\n'));
  function script(file, title) {
    const job = Object.values(yaml.load(read(file + '.yml')).jobs).flatMap(j => j.steps).find(s => s.name === title);
    assert.ok(job?.run);
    return job.run
      .replace(/--arg (from|to) "[^"]+"/g, '--arg $1 "owner@example.invalid"')
      .replace(/https?:\/\/[^"\s)]+/g, 'https://fixture.invalid')
      .replace(/\$\{\{[^}]+\}\}/g, 'fake');
  }
  const render = script('weekly-affiliate-report', 'Generate affiliate report');
  const send = script('weekly-affiliate-report', 'Send email via Resend');
  const extras = script('analyze-traffic-sources', 'Build the search, ticket-sales and calendar notes');
  const traffic = script('analyze-traffic-sources', 'Email the report to the owner');
  const out = path.join(root, 'outputs');
  const reportDir = () => fs.existsSync(out) ? fs.readFileSync(out, 'utf8').trim().split('dir=').pop() : '';
  const noLeftovers = () => assert.deepEqual(fs.readdirSync(root).filter(n => n.startsWith('affiliate.')), []);
  function run(src, args = {}) {
    const env = { TMPDIR: root, PATH: root, PREFIX: '', RESEND_API_KEY: 'private-canary-key', OWNER_EMAIL: 'owner@example.invalid',
      GITHUB_RUN_ID: '345', GITHUB_RUN_ATTEMPT: '1', MIME: 'application/json; charset=utf-8',
      RUNNER_TEMP: root, GITHUB_OUTPUT: out, REPORT_DIR: reportDir(),
      BODY: '{"id":"private-canary"}', HTTP: '200', STATUS: '0', ...args };
    const result = spawnSync(BASH, ['-eo', 'pipefail', '-c', src], { env, cwd: root, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /private-canary|owner@example\.invalid/);
    return result.status;
  }
  assert.notEqual(run(render, { STATUS: '3' }), 0);
  noLeftovers();
  assert.notEqual(run(render, { TEXT_STATUS: '4' }), 0);
  noLeftovers();
  for (const recipient of ['', 'one@example.invalid,two@example.invalid', 'two@example.invalid\ncc']) {
    assert.equal(run(render), 0);
    assert.notEqual(run(send, { OWNER_EMAIL: recipient }), 0);
    assert.ok(!fs.existsSync(path.join(root, 'payload')));
    noLeftovers();
  }
  const cleanup = script('weekly-affiliate-report', 'Clean up the private report');
  assert.equal(run(render), 0);
  assert.equal(run(cleanup), 0);
  noLeftovers();
  assert.equal(run(cleanup), 0, 'idempotent cleanup');
  const safe = path.join(root, 'untouched');
  fs.writeFileSync(safe, 'private-canary', { mode: 0o600 });
  for (const args of [{ GITHUB_RUN_ID: 'bad' }, { RESEND_API_KEY: 'a\nb' }, { RESEND_API_KEY: '' }, { OWNER_EMAIL: 'bad' }]) {
    assert.equal(run(render), 0);
    assert.notEqual(run(send, args), 0);
    noLeftovers();
  }
  for (const file of ['report.html', 'report.txt', 'receipt.json', 'payload.json']) {
    assert.equal(run(render), 0);
    const target = path.join(reportDir(), file);
    if (fs.existsSync(target)) fs.unlinkSync(target);
    fs.symlinkSync(safe, target);
    assert.notEqual(run(send), 0, file);
    assert.equal(fs.readFileSync(safe, 'utf8'), 'private-canary');
    noLeftovers();
  }
  for (const invalidate of [(p) => fs.chmodSync(p, 0o644), (p) => fs.truncateSync(p), (p) => fs.linkSync(p, path.join(root, 'hardlink'))]) {
    assert.equal(run(render), 0);
    invalidate(path.join(reportDir(), 'report.html'));
    assert.notEqual(run(send), 0);
    noLeftovers();
  }
  assert.equal(run(render), 0);
  const detour = path.join(root, 'affiliate.ABCDEF1234');
  fs.symlinkSync(reportDir(), detour);
  assert.notEqual(run(send, { REPORT_DIR: detour }), 0);
  assert.notEqual(run(cleanup, { REPORT_DIR: detour }), 0);
  fs.unlinkSync(detour);
  assert.equal(run(cleanup), 0);
  assert.equal(run(render), 0);
  fs.renameSync(path.join(root, 'jq'), path.join(root, 'jq.saved'));
  fake('jq', 'echo private-canary; echo private-canary >&2; exit 8');
  assert.notEqual(run(send), 0);
  fs.renameSync(path.join(root, 'jq.saved'), path.join(root, 'jq'));
  noLeftovers();
  assert.ok(!fs.existsSync(path.join(root, 'calls')), 'no HTTP call on preparation failure');
  const calls = () => fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n').length;
  let expected = 0;
  // A timeout after acceptance is ambiguous. No automatic second send.
  // The same run rerun uses the same key, including on a payload conflict.
  for (const fail of [{ STATUS: '28' }, null, { HTTP: '409' }, { HTTP: '503' },
    { MIME: 'text/plain' }, { MIME: 'application/jsonp' }, { MIME: '' },
    { BODY: '{"id":"a\\n"}' }, { BODY: '{"id":"<x>"}' }, { BODY: '{}' }, { BODY: 'invalid' },
    { BODY: '{"id":"  "}' }, { BODY: '{"id":10}' }, { BODY: '{"id":"a","error":"private-canary"}' },
    { BODY: '{"id":"a","statusCode":400}' }, { BODY: '{"id":"two ids"}' },
    { BODY: '{"id":"a"} {"id":"b"}' }, { STATUS: '7' }]) {
    assert.equal(run(render), 0);
    for (const f of ['', 'report.html', 'report.txt']) assert.equal(fs.statSync(path.join(reportDir(), f)).mode & 0o077, 0);
    const env = { GITHUB_RUN_ATTEMPT: String(expected + 1), ...(fail || {}) };
    assert.equal(run(send, env) === 0, fail === null, JSON.stringify(fail));
    assert.ok(!fs.existsSync(path.join(root, 'leak')));
    assert.equal(calls(), ++expected);
    assert.equal(fs.readFileSync(path.join(root, 'headers'), 'utf8'),
      'Authorization: Bearer private-canary-key\nIdempotency-Key: bwsc-affiliate-v1/345\n');
    noLeftovers();
    const received = JSON.parse(fs.readFileSync(path.join(root, 'payload'), 'utf8'));
    assert.equal(received.to, 'owner@example.invalid');
    assert.equal(received.text.trim(), 'private-canary-text');
    assert.equal(received.html.trim(), 'private-canary-html');
  }
  // A leftover file must fail the cleanup, never cause a recursive deletion.
  assert.equal(run(render), 0);
  const leftover = path.join(reportDir(), 'foreign');
  fs.writeFileSync(leftover, 'test');
  assert.notEqual(run(send), 0);
  assert.equal(fs.readFileSync(leftover, 'utf8'), 'test');
  fs.unlinkSync(leftover);
  assert.equal(run(cleanup), 0);
  noLeftovers();
  assert.equal(run(extras), 0);
  assert.notEqual(run(extras, { STATUS: '7' }), 0);
  assert.equal(run(traffic), 0);
  assert.equal(run(traffic, { STATUS: '7' }), 7);
});

// BRO-9305: the growth brief was folded into the traffic email and retired (owner, 2026-12-14).
test('the retired growth brief stays retired: one Monday owner email', () => {
  assert.ok(!fs.existsSync(new URL('../../.github/workflows/weekly-growth-brief.yml', import.meta.url)));
  assert.ok(!fs.existsSync(new URL('../../scripts/weekly-growth-brief.js', import.meta.url)));
});

// BRO-9749: both ride the dashboard job, after the page is saved, so a late page never costs a week.
test('Monday emails: New York Monday only, after the page is saved, one failing does not stop the other, failure is red', () => {
  const y = read('ceo-dashboard.yml');
  const s = step(y, 'Send the Monday emails');
  assert.match(s, /TZ=America\/New_York date \+%u\)" != "1"/);
  assert.match(s, /"\$REVENUE" = "true" \]; then send revenue/);
  assert.match(s, /"\$APP" = "true" \]; then send app/);
  assert.match(s, /\|\| FAILED=1/); assert.match(s, /exit \$FAILED/);
  assert.doesNotMatch(s, /continue-on-error/);
  assert.ok(y.indexOf('- name: Save the page') < y.indexOf('- name: Send the Monday emails'));
});

test('a failed Monday delivery keeps the other sender independent and prints no payload', (t) => {
  const root = makeTmpDir(t, 'dashboard-sender-');
  fs.writeFileSync(path.join(root, 'date'), '#!/bin/bash\nprintf "%s" "$DAY"\n', { mode: 0o700 });
  fs.writeFileSync(path.join(root, 'node'), [
    '#!/bin/bash',
    'echo private-canary; echo private-canary >&2',
    'echo "$2" >> attempts',
    '[[ "$2" != "--kind=$FAIL" ]]',
  ].join('\n'), { mode: 0o700 });
  const task = Object.values(yaml.load(read('ceo-dashboard.yml')).jobs)
    .flatMap((j) => j.steps).find((s) => s.name === 'Send the Monday emails');
  assert.match(task.env.REVENUE, /vars\.AFFILIATE_EMAIL_V2 == 'true' && 'true' \|\| 'false'/);
  assert.match(task.env.APP, /vars\.APP_EMAIL_ENABLED == 'true' && 'true' \|\| 'false'/);
  for (const [day, revenue, app, fail, expected, status] of [
    ['1', 'true', 'true', 'revenue', ['revenue', 'app'], 1],
    ['1', 'true', 'true', 'app', ['revenue', 'app'], 1],
    ['1', 'true', 'true', '', ['revenue', 'app'], 0],
    ['1', 'true', 'false', '', ['revenue'], 0],
    ['1', 'false', 'true', '', ['app'], 0],
    ['2', 'true', 'true', '', [], 0],
  ]) {
    fs.writeFileSync(path.join(root, 'attempts'), '');
    const r = spawnSync(BASH, ['-eo', 'pipefail', '-c', task.run], {
      env: { DAY: day, PATH: root, REVENUE: revenue, APP: app, FAIL: fail }, cwd: root, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(r.error);
    assert.equal(r.status, status);
    assert.doesNotMatch(r.stdout + r.stderr, /private-canary/);
    assert.equal(fs.readFileSync(path.join(root, 'attempts'), 'utf8'), expected.map((k) => '--kind=' + k + '\n').join(''));
  }
});

test('private traffic handoff omits raw and unrelated files, and rejects a stale or corrupted report', (t) => {
  const root = makeTmpDir(t, 'traffic-packet-');
  const incoming = path.join(root, 'in');
  const outgoing = path.join(root, 'out');
  const file = path.join(root, 'traffic-mail.json');
  const env = { GITHUB_REPOSITORY: 'test/project', GITHUB_SHA: 'test', GITHUB_RUN_ID: '123', GITHUB_RUN_ATTEMPT: '1' };
  fs.mkdirSync(incoming);
  const write = (name, value) => fs.writeFileSync(path.join(incoming, name), typeof value === 'string' ? value : JSON.stringify(value));
  const bot = { os: 'Example', browser: 'Browser', viewportWidth: 1024 };
  write('traffic-sources-report.md', '# Title\n\n## What changed\nDetails.');
  write('traffic-sources-summary.md', "# Your traffic\n\n## What's working\nMore details.");
  write('traffic-sources-raw.json', { allBots: [{ ...bot, secret: 'do-not-transfer' }], ph: ['do-not-transfer'] });
  write('traffic-metrics.json', { charts: { weekly: 4 }, historyErrors: { query: 'do-not-transfer' } });
  write('social-report.json', { posts: [] });
  for (const f of ['traffic-history.json', 'traffic-dashboard.json', 'social-channels.json', 'weekly-extras.json']) write(f, 'do-not-transfer');
  transfer.pack(incoming, file, env);
  const packet = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(packet, /do-not-transfer/);
  assert.equal(fs.statSync(file).mode & 0o077, 0);
  for (const diff of [{ GITHUB_RUN_ID: '124' }, { GITHUB_RUN_ATTEMPT: '2' }, { GITHUB_SHA: 'y' }, { GITHUB_REPOSITORY: 'other' }]) {
    assert.throws(() => transfer.unpack(outgoing, file, { ...env, ...diff }));
    assert.ok(!fs.existsSync(outgoing));
  }
  const obj = JSON.parse(packet);
  for (const bad of ['garbled', JSON.stringify({ ...obj, files: { ...obj.files, '../escape': '' } }),
    JSON.stringify({ ...obj, files: { ...obj.files, 'traffic-sources-summary.md': 'cut short' } })]) {
    fs.writeFileSync(file, bad);
    assert.throws(() => transfer.unpack(outgoing, file, env));
    assert.ok(!fs.existsSync(outgoing) && !fs.existsSync(path.join(root, 'escape')));
  }
  fs.writeFileSync(file, packet);
  transfer.unpack(outgoing, file, env);
  const readJson = (name) => JSON.parse(fs.readFileSync(path.join(outgoing, name), 'utf8'));
  assert.deepEqual(readJson('traffic-sources-raw.json'), { allBots: [bot] });
  assert.deepEqual(readJson('traffic-metrics.json'), { charts: { weekly: 4 } });
  for (const f of ['traffic-sources-report.md', 'traffic-sources-summary.md', 'social-report.json']) {
    assert.deepEqual(fs.readFileSync(path.join(outgoing, f)), fs.readFileSync(path.join(incoming, f)));
  }
  write('traffic-sources-report.md', 'bad');
  assert.throws(() => transfer.pack(incoming, file, env));
  assert.equal(fs.readFileSync(file, 'utf8'), packet);
});

test('the public traffic run keeps its private reports off the summary and artifact list', (t) => {
  const root = makeTmpDir(t, 'traffic-recovery-');
  const y = yaml.load(read('analyze-traffic-sources.yml'));
  const { analyze, email } = y.jobs;
  const byName = (job, name) => job.steps.find((s) => s.name === name);
  assert.deepEqual(email.needs, ['gate', 'analyze', 'competitors']);
  assert.ok(!analyze.steps.some((s) => s.uses?.includes('upload-artifact')));
  assert.ok(!email.steps.some((s) => s.with?.name?.startsWith('traffic-sources-')));
  assert.equal(byName(analyze, 'Prepare the private traffic handoff')['continue-on-error'], true);
  const save = byName(analyze, 'Save visit history + dashboard data (private repo)');
  assert.match(save.run, /git add analytics\//);
  assert.equal(save.env.PACKED, '$' + '{{ steps.packet.outcome }}');
  assert.match(save.run, /"\$PACKED" != success/);
  assert.equal(byName(email, 'Get the private traffic report')['continue-on-error'], true);
  const rebuild = byName(email, 'Rebuild the traffic report if needed');
  assert.equal(rebuild.if, "inputs.send_email != 'false' && steps.read_packet.outcome != 'success'");
  assert.ok(!rebuild.env.RESEND_API_KEY);
  assert.doesNotMatch(rebuild.run, /email-social|git push|email-traffic/);
  const summary = byName(analyze, 'Record traffic status only');
  const analyzeStep = byName(analyze, 'Query GA4 + PostHog and build the report');
  const dir = path.join(root, 'traffic-analysis');
  const report = path.join(dir, 'traffic-sources-report.md');
  fs.mkdirSync(dir);
  fs.writeFileSync(report, 'private-canary');
  const notes = path.join(root, 'summary');
  const fake = (n, body) => fs.writeFileSync(path.join(root, n), '#!/bin/bash\n' + body, { mode: 0o700 });
  fake('node', 'echo private-canary; echo private-canary >&2; echo "$1" >> calls; exit "$STATUS"');
  for (const n of ['rm', 'timeout']) {
    const tool = execFileSync('bash', ['-c', 'command -v "$1"', 'lookup', n], { encoding: 'utf8' }).trim();
    fs.symlinkSync(tool, path.join(root, n));
  }
  const run = (task, code = 0) => {
    const r = spawnSync(BASH, ['-eo', 'pipefail', '-c', task.run], {
      env: { PATH: root, DAYS: '91', GITHUB_STEP_SUMMARY: notes, STATUS: String(code) }, cwd: root, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(r.error);
    assert.doesNotMatch(r.stdout + r.stderr, /private-canary/);
    return r.status;
  };
  assert.equal(run(summary), 0);
  assert.doesNotMatch(fs.readFileSync(notes, 'utf8'), /private-canary/);
  assert.equal(run(analyzeStep), 0);
  assert.equal(run(analyzeStep, 8), 8);
  assert.equal(run(rebuild), 0);
  assert.equal(run(rebuild, 9), 9);
  const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n');
  assert.deepEqual(calls.slice(-4), ['scripts/analyze-traffic-sources.js', 'scripts/build-social-report.js',
    'scripts/analyze-traffic-sources.js', 'scripts/build-social-report.js']);
  for (const job of [analyze, email]) {
    fs.writeFileSync(report, 'private-canary');
    assert.equal(run(byName(job, 'Remove the temporary traffic files')), 0);
    assert.ok(!fs.existsSync(report));
  }
});

test('the backup cron recognizes provider acceptance even after a partial report or later job failure', () => {
  const { jobs } = yaml.load(read('analyze-traffic-sources.yml'));
  const gate = jobs.gate.steps.find(s => s.id === 'g').run;
  const query = gate.match(/sent=\$\(gh api [^\n]+?--jq '([^']+)'/)[1];
  const send = jobs.email.steps.find(s => s.id === 'email');
  const sent = jobs => Number(execFileSync('jq', ['-r', query], { input: JSON.stringify({ jobs }), encoding: 'utf8' }));
  const job = (conclusion, outcome, step = send.name) => ({
    name: 'email', conclusion, steps: [{ name: step, conclusion: outcome }],
  });
  assert.equal(sent([job('failure', 'success')]), 1);
  assert.equal(sent([job('cancelled', 'success')]), 1);
  assert.equal(sent([job('success', 'success')]), 1);
  assert.equal(sent([job('failure', 'failure'), job('failure', 'skipped')]), 0);
  assert.equal(sent([job('failure', 'success', 'Build the report'), { name: 'analyze', conclusion: 'success' }]), 0);
  assert.equal(sent([]), 0);
  assert.match(gate, /jobs\?filter=all/);
});

// BRO-9749: cron-redispatch starts the Monday run on time and GitHub's own late start follows hours later.
// The checked-in gate, run with a fake gh that applies the real --jq to these runs.
test('traffic gate: a late cron after a replacement never sends the week twice', (t) => {
  const root = makeTmpDir(t, 'traffic-gate-');
  // macOS date has no -d; the gate only asks for '5 days ago' (BRO-8077).
  if (spawnSync('date', ['-u', '-d', '5 days ago']).status !== 0) {
    fs.writeFileSync(path.join(root, 'date'), '#!/bin/bash\n[[ "$1 $2 $3" == "-u -d 5 days ago" ]] || exit 9\nexec /bin/date -u -v-5d "$4"\n', { mode: 0o700 });
  }
  const script = yaml.load(read('analyze-traffic-sources.yml')).jobs.gate.steps.find((s) => s.id === 'g').run;
  const gate = (event, redispatched, runs, sent) => {
    fs.writeFileSync(path.join(root, 'runs.json'), JSON.stringify({ workflow_runs: runs }));
    fs.writeFileSync(path.join(root, 'jobs.json'), JSON.stringify({ jobs: [{ name: 'email', conclusion: sent ? 'success' : 'failure', steps: [] }] }));
    fs.writeFileSync(path.join(root, 'gh'), `#!/bin/bash\n[[ "$2" == */jobs* ]] && f=jobs.json || f=runs.json\n[[ "$2" == *event=schedule* ]] && exit 9\njq -r "$4" "${root}/$f"\n`, { mode: 0o700 });
    const out = path.join(root, 'out'); fs.writeFileSync(out, '');
    const text = script.replaceAll('${{ github.event_name }}', event).replaceAll('${{ github.repository }}', 'o/r').replaceAll('${{ github.run_id }}', '1');
    assert.doesNotMatch(text, /\$\{\{/);
    const r = spawnSync('bash', ['-e', '-c', text], { encoding: 'utf8', env: { PATH: `${root}:${process.env.PATH}`, GITHUB_OUTPUT: out, REPLACEMENT: redispatched } });
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(out, 'utf8').trim();
  };
  const replacement = { id: 2, status: 'completed', event: 'workflow_dispatch', display_title: 'Analyze Traffic Sources' };
  const manual = { id: 3, status: 'completed', event: 'workflow_dispatch', display_title: 'Analyze Traffic Sources (manual)' };
  const cron = { id: 4, status: 'completed', event: 'schedule', display_title: 'Analyze Traffic Sources' };
  const self = { ...cron, id: 1, status: 'in_progress' };
  assert.equal(gate('schedule', '', [self, replacement], true), 'skip=true', 'late cron after a replacement that sent');
  assert.equal(gate('schedule', '', [self, replacement], false), 'skip=false', 'the replacement did not send, so the cron does');
  assert.equal(gate('schedule', '', [self, { ...replacement, status: 'in_progress' }], false), 'skip=true', 'still going');
  assert.equal(gate('workflow_dispatch', 'true', [self, cron], true), 'skip=true', 'replacement after a cron that sent');
  assert.equal(gate('workflow_dispatch', 'true', [self, manual], true), 'skip=false', 'a preview or manual run never counts');
  assert.equal(gate('workflow_dispatch', 'false', [self, cron], true), 'skip=false', 'a manual run always goes');
  assert.match(read('analyze-traffic-sources.yml'), /^run-name: .*github\.event_name == 'schedule' \|\| inputs\.redispatched == 'true'\) && 'Analyze Traffic Sources' \|\| 'Analyze Traffic Sources \(manual\)'/m);
});
