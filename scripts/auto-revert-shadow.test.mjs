// BRO-7114: auto-revert shadow log + report. Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const {
  buildShadowLog, mergeShadowLogs, summarizeShadow, summaryMarkdown, utcDaysBetween,
  unknownPredecessorRows, snapshotGaps, pruneCommitCache,
} = require('./auto-revert-shadow-log.js');
const { readLogsFromDir, downloadArtifacts } = require('./auto-revert-shadow-report.js');
const { replay } = require('./lib/auto-revert-replay.js');
const yaml = require('js-yaml');

const DAY = 86400000;
const iso = (d) => new Date(Date.UTC(2026, 11, 1) + d * DAY).toISOString();
const row = (redSha, extra = {}) => ({ redSha, greenSha: 'g', at: iso(0), reason: 'awaiting-confirm', confirmVia: 'none', candidate: 'c1', ...extra });
const snap = (d, rows = []) => buildShadowLog({ rows }, { generatedAt: iso(d), hours: 12 });
// One snapshot per day for `days` days: long enough and gap-free.
const daily = (days, extraRows = {}) => Array.from({ length: days + 1 }, (_, d) => snap(d, extraRows[d] || []));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ar-shadow-test-'));

test('buildShadowLog maps the replay reason to the confirm re-run result', () => {
  const log = buildShadowLog({ rows: [
    row('a', { reason: 'confirmed-breaking-landing', outcome: 'true-breakage', confirmVia: 'rerun-attempt-2' }),
    row('b', { reason: 'not-confirmed' }),
    row('c', { reason: 'awaiting-confirm', ifConfirmed: 'other-fix' }),
    row('d', { reason: 'multiple-landings', candidate: null }),
  ] }, { generatedAt: iso(1), hours: 12 });
  assert.deepEqual(log.rows.map((r) => [r.confirm, r.wouldRevert]), [['failure', true], ['success', false], [null, false], [null, false]]);
  assert.match(summaryMarkdown(log), /\| a \| confirmed-breaking-landing \| failure \|/);
});

test('real replay output feeds buildShadowLog (end to end, no network)', () => {
  const runs = [
    { sha: 'g0', time: iso(0), conclusion: 'success', attempt: 1 },
    { sha: 'r1', time: iso(0.1), conclusion: 'failure', attempt: 1 },
    { sha: 'r1', time: iso(0.1), conclusion: 'failure', attempt: 2 },
    { sha: 'g2', time: iso(0.2), conclusion: 'success', attempt: 1 },
  ];
  const commits = {
    'g0>r1': [{ sha: 'r1', subject: 'feat: x', authorName: 'Dev', files: ['src/a.ts'] }],
    'r1>g2': [{ sha: 'g2', subject: 'data: bot', authorName: 'github-actions[bot]', files: ['data/shows.json'] }],
  };
  const log = buildShadowLog(replay(runs, (a, b) => commits[`${a.sha}>${b.sha}`] || []), { generatedAt: iso(1), hours: 12 });
  assert.equal(log.rows[0].confirm, 'failure');
  assert.equal(log.rows[0].outcome, 'false-revert');
  // A confirmed would-revert that turned out false is exit 1, even over a long clean window.
  assert.equal(summarizeShadow([...daily(14), log]).exitCode, 1);
});

test('mergeShadowLogs: newest row per red sha wins (a later pass reads the confirm result)', () => {
  const m = mergeShadowLogs([snap(2, [row('a', { reason: 'not-confirmed' })]), snap(1, [row('a')])]);
  assert.equal(m.rows.length, 1);
  assert.equal(m.rows[0].reason, 'not-confirmed');
});

test('summarizeShadow: 0 when 14+ gap-free clean days, 2 under 14 days or empty', () => {
  const ok = summarizeShadow(daily(14, { 3: [row('t', { reason: 'confirmed-breaking-landing', outcome: 'true-breakage' })] }));
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.daysCovered, 14);
  assert.equal(summarizeShadow(daily(10)).exitCode, 2);
  assert.equal(summarizeShadow([]).exitCode, 2);
});

test('fix (2) gap: a silence over 36h between snapshots is inconclusive', () => {
  const logs = daily(16).filter((_, d) => d !== 5 && d !== 6); // 72h hole
  assert.equal(snapshotGaps(logs).length, 1);
  const s = summarizeShadow(logs);
  assert.equal(s.gaps[0].hours, 72);
  assert.equal(s.exitCode, 2);
});

test('fix (2)+(a): awaiting-confirm, ifConfirmed (any), still-red and fix-window-unknown are unresolved, never false', () => {
  const cases = [
    row('a1', { reason: 'awaiting-confirm' }),
    row('a2', { reason: 'awaiting-confirm', ifConfirmed: 'false-revert' }),
    row('a3', { reason: 'awaiting-confirm', ifConfirmed: 'still-red' }),
    row('a4', { reason: 'confirmed-breaking-landing', outcome: 'fix-window-unknown' }),
    row('a5', { reason: 'confirmed-breaking-landing', outcome: 'still-red' }),
  ];
  for (const r of cases) {
    const s = summarizeShadow([...daily(14), snap(14.5, [buildShadowLog({ rows: [r] }, { generatedAt: iso(14.5), hours: 12 }).rows[0]])]);
    assert.equal(s.exitCode, 2, `${r.redSha} should be inconclusive`);
    assert.equal(s.falseReverts, 0, `${r.redSha} is not a false revert`);
  }
});

test('fix (2) corrupt: a torn snapshot file is counted and makes the window inconclusive', () => {
  const dir = tmp();
  daily(14).forEach((l, i) => fs.writeFileSync(path.join(dir, `${i}.json`), JSON.stringify(l)));
  assert.equal(summarizeShadow(readLogsFromDir(dir)).exitCode, 0);
  fs.mkdirSync(path.join(dir, '999'));
  fs.writeFileSync(path.join(dir, '999', 'auto-revert-shadow.json'), '{');
  const s = summarizeShadow(readLogsFromDir(dir));
  assert.equal(s.corrupt, 1);
  assert.equal(s.exitCode, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('fix (3) unknown-predecessor: a red with no earlier verdict in the buffer is an explicit row', () => {
  const since = Date.parse(iso(0));
  const runs = [
    { sha: 'r1aaaaaaaaa', time: iso(0.1), conclusion: 'failure', attempt: 1 },
    { sha: 'g2', time: iso(0.2), conclusion: 'success', attempt: 1 },
  ];
  const rows = unknownPredecessorRows(runs, since);
  assert.deepEqual(rows.map((r) => [r.redSha, r.reason]), [['r1aaaaaaa', 'unknown-predecessor']]);
  assert.equal(replay(runs, () => []).rows.length, 0, 'the replay alone would log nothing');
  assert.deepEqual(unknownPredecessorRows([{ sha: 'g', time: iso(0.05), conclusion: 'success', attempt: 1 }, ...runs], since), []);
  assert.deepEqual(unknownPredecessorRows(runs, Date.parse(iso(0.15))), [], 'outside the look-back');
  const s = summarizeShadow([...daily(14), snap(14.5, buildShadowLog({ rows }, { generatedAt: iso(14.5), hours: 12 }).rows)]);
  assert.equal(s.unknownPredecessor, 1);
  assert.equal(s.exitCode, 2);
  // A later snapshot's unknown-predecessor never hides the known row an earlier one logged.
  const m = mergeShadowLogs([snap(1, [row('r1aaaaaaa', { reason: 'not-confirmed' })]), snap(1.4, rows)]);
  assert.equal(m.rows[0].reason, 'not-confirmed');
});

test('fix (b) downloadArtifacts: paginates on raw page size and reports failed unzip', () => {
  const pages = { 1: { raw: 100, ids: [1, 2] }, 2: { raw: 3, ids: [3] } };
  const calls = [];
  const exec = (cmd, args) => {
    calls.push([cmd, ...args].join(' '));
    if (cmd === 'gh' && /artifacts\?name=/.test(args[1])) return JSON.stringify(pages[/&page=(\d+)/.exec(args[1])[1]]);
    if (cmd === 'gh') return Buffer.from('zip');
    if (cmd === 'unzip') throw Object.assign(new Error('spawnSync unzip ENOENT'), { code: 'ENOENT' });
    throw new Error('unexpected');
  };
  const d = downloadArtifacts(exec);
  assert.equal(calls.filter((c) => /artifacts\?name=/.test(c)).length, 2, 'a full page with expired ones filtered must not end the walk');
  assert.equal(d.count, 3);
  assert.equal(d.failed.length, 3);
  assert.match(d.failed[0].error, /ENOENT/);
  fs.rmSync(d.dir, { recursive: true, force: true });
});

test('fix (d) pruneCommitCache keeps only the last 14 days of commit pages and their file lists', () => {
  const now = Date.parse('2026-12-21T00:00:00Z');
  const sha = (c) => c.repeat(40);
  const cache = {
    [`repos/x/commits?sha=${sha('a')}&since=2026-12-20T00:00:00.000Z&per_page=100&page=1 q`]: [{ sha: sha('b') }],
    [`repos/x/commits?sha=${sha('c')}&since=2026-11-01T00:00:00.000Z&per_page=100&page=1 q`]: [{ sha: sha('d') }],
    [`repos/x/commits/${sha('b')} [.files[].filename]`]: ['src/a.ts'],
    [`repos/x/commits/${sha('d')} [.files[].filename]`]: ['src/b.ts'],
  };
  const out = pruneCommitCache(cache, now);
  assert.equal(Object.keys(out).length, 2);
  assert.ok(Object.keys(out).every((k) => !k.includes(sha('c')) && !k.includes(sha('d'))));
});

test('utcDaysBetween covers every UTC date the look-back touches', () => {
  assert.deepEqual(utcDaysBetween(Date.parse('2026-12-20T20:00:00Z'), Date.parse('2026-12-21T09:00:00Z')), ['2026-12-20', '2026-12-21']);
  assert.deepEqual(utcDaysBetween(Date.parse('2026-12-21T01:00:00Z'), Date.parse('2026-12-21T09:00:00Z')), ['2026-12-21']);
});

// fix (c): main() is telemetry. A stub `gh` on PATH stands in for the API.
function runCli(args, { env = {}, ghScript = 'echo \'{"total":0,"runs":[]}\'' } = {}) {
  const bin = tmp();
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/sh\n${ghScript}\n`, { mode: 0o755 });
  const r = spawnSync(process.execPath, [path.join(HERE, 'auto-revert-shadow-log.js'), ...args], {
    encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GITHUB_STEP_SUMMARY: '', AUTO_REVERT_DISABLED: '', ...env },
  });
  fs.rmSync(bin, { recursive: true, force: true });
  return r;
}

test('fix (c) main: kill switch exits 0 and writes nothing', () => {
  const out = path.join(tmp(), 'o.json');
  const r = runCli(['--out', out], { env: { AUTO_REVERT_DISABLED: 'true' } });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /kill switch/);
  assert.equal(fs.existsSync(out), false);
});

test('fix (c) main: bad --hours exits 0 with a warning and writes nothing', () => {
  const out = path.join(tmp(), 'o.json');
  const r = runCli(['--hours', 'abc', '--out', out]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::.*bad --hours/);
  assert.equal(fs.existsSync(out), false);
});

test('fix (c) main: --out is written as a valid snapshot', () => {
  const out = path.join(tmp(), 'o.json');
  const r = runCli(['--hours', '6', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const log = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(log.schema, 'auto-revert-shadow/v1');
  assert.equal(log.hours, 6);
  assert.deepEqual(log.rows, []);
});

test('fix (c) main: an API failure still exits 0 with a warning', () => {
  const out = path.join(tmp(), 'o.json');
  const r = runCli(['--out', out], { ghScript: 'echo boom >&2; exit 1' });
  assert.equal(r.status, 0);
  assert.match(r.stdout, /::warning::auto-revert shadow log failed/);
  assert.equal(fs.existsSync(out), false);
});

test('fix (1)+(a) workflow: shadow log is its own job, never holds the rerun group, runs on red completions and the schedule', () => {
  const wf = yaml.load(fs.readFileSync(path.join(HERE, '..', '.github', 'workflows', 'main-infra-rerun.yml'), 'utf8'));
  const rerun = wf.jobs.rerun;
  assert.ok(!rerun.steps.some((s) => /shadow/i.test(`${s.name || ''} ${s.run || ''}`)), 'no shadow step in the rerun job');
  const job = wf.jobs['shadow-log'];
  assert.ok(job, 'shadow-log job exists');
  assert.deepEqual(job.needs, ['rerun']);
  assert.notEqual(job.concurrency.group, rerun.concurrency.group);
  assert.deepEqual(job.permissions, { actions: 'read', contents: 'read' });
  assert.match(job.if, /always\(\)/);
  assert.match(job.if, /AUTO_REVERT_DISABLED != 'true'/);
  assert.match(job.if, /event_name == 'workflow_run'/);
  assert.match(job.if, /event_name == 'schedule'/);
  for (const s of job.steps) assert.equal(s['continue-on-error'], true, `step ${s.name || s.uses} must be continue-on-error`);
  const cache = job.steps.find((s) => String(s.uses || '').startsWith('actions/cache@'));
  assert.ok(cache && cache['continue-on-error'] === true, 'cache restore must be continue-on-error');
  assert.ok(!JSON.stringify(wf).includes('AUTO_REVERT_MODE'), 'never arms');
});

test('fix (3) main: a red whose predecessor is outside the buffer is logged as unknown-predecessor', () => {
  const out = path.join(tmp(), 'o.json');
  const run = { id: 1, sha: 'f'.repeat(40), time: new Date(Date.now() - 3600000).toISOString(), conclusion: 'failure', attempt: 1 };
  const r = runCli(['--hours', '12', '--out', out], { ghScript: `echo '${JSON.stringify({ total: 1, runs: [run] })}'` });
  assert.equal(r.status, 0, r.stderr);
  const log = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(log.rows.map((x) => [x.redSha, x.reason]), [['fffffffff', 'unknown-predecessor']]);
});
