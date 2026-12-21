/**
 * scheduled-task-health.test.mjs — BRO-9416. Requires the real classifier (CLAUDE.md §15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { classifyTask, classifyAll, formatReport, maxCronGapMs } = require('./scheduled-task-health.js');

const NOW = Date.parse('2026-12-15T12:00:00Z');
const ago = (h) => new Date(NOW - h * 3600e3).toISOString();
const codes = (r) => r.findings.map((f) => f.code);

test('healthy recurring task is ok', () => {
  const r = classifyTask({ id: 't1', name: 'daily', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'SUCCEEDED', fired_at: ago(4) } }, NOW);
  assert.equal(r.verdict, 'ok');
});

test('(a) FAILED last run is flagged', () => {
  const r = classifyTask({ id: 't2', name: 'x', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'FAILED', fired_at: ago(4) } }, NOW);
  assert.deepEqual(codes(r), ['FAILED']);
});

test('(b) recurring task silent for more than 2x interval is stale', () => {
  const r = classifyTask({ id: 't3', name: 'daily', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'SUCCEEDED', fired_at: ago(50) } }, NOW);
  assert.deepEqual(codes(r), ['STALE_RECURRING']);
  const ok = classifyTask({ id: 't3b', name: 'daily', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'SUCCEEDED', fired_at: ago(40) } }, NOW);
  assert.equal(ok.verdict, 'ok');
});

test('(b) weekday cron may be silent across a weekend', () => {
  assert.equal(maxCronGapMs('0 9 * * 1-5'), 72 * 3600e3);
  const r = classifyTask({ id: 't4', name: 'wk', enabled: true, cron_expression: 'CRON_TZ=America/Los_Angeles 0 9 * * 1-5', last_run: { status: 'SUCCEEDED', fired_at: ago(70) } }, NOW);
  assert.equal(r.verdict, 'ok');
});

test('cron gap: hourly and weekly', () => {
  assert.equal(maxCronGapMs('0 * * * *'), 3600e3);
  assert.equal(maxCronGapMs('30 6 * * 1'), 7 * 24 * 3600e3);
  assert.equal(maxCronGapMs('*/15 * * * *'), 15 * 60e3);
  assert.equal(maxCronGapMs('nonsense'), null);
});

test('(c) one-shot more than 3h late with no fire is flagged; within grace or fired is not', () => {
  const late = classifyTask({ id: 't5', name: 'check-in', enabled: true, run_once_at: ago(5) }, NOW);
  assert.deepEqual(codes(late), ['ONE_SHOT_MISSED']);
  assert.equal(classifyTask({ id: 't6', name: 'c', enabled: true, run_once_at: ago(2) }, NOW).verdict, 'ok');
  assert.equal(classifyTask({ id: 't7', name: 'c', enabled: true, run_once_at: ago(5), last_run: { status: 'SUCCEEDED', fired_at: ago(5) } }, NOW).verdict, 'ok');
  assert.equal(classifyTask({ id: 't7b', name: 'c', enabled: true, run_once_at: ago(30), last_fired_at: ago(30) }, NOW).verdict, 'ok');
});

test('(d) archived persistent session target is flagged', () => {
  const r = classifyTask({ id: 't8', name: 'p', enabled: true, run_once_at: ago(-5), persistent_session_id: 'session_abc' }, NOW, { archivedSessions: new Set(['session_abc']) });
  assert.deepEqual(codes(r), ['ARCHIVED_TARGET']);
  assert.equal(classifyTask({ id: 't9', name: 'p', enabled: true, run_once_at: ago(-5), persistent_session_id: 'session_ok' }, NOW, { archivedSessions: ['session_abc'] }).verdict, 'ok');
});

test('disabled tasks are skipped, even if failed', () => {
  const r = classifyTask({ id: 't10', name: 'off', enabled: false, last_run: { status: 'FAILED' } }, NOW);
  assert.equal(r.verdict, 'skipped');
});

test('a task can hit several checks; report lists verdicts and summary', () => {
  const res = classifyAll([
    { id: 'a', name: 'bad', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'FAILED', fired_at: ago(100) }, persistent_session_id: 's1' },
    { id: 'b', name: 'good', enabled: true, cron_expression: '0 8 * * *', last_run: { status: 'SUCCEEDED', fired_at: ago(2) } },
  ], NOW, { archivedSessions: ['s1'] });
  assert.deepEqual(codes(res[0]), ['FAILED', 'STALE_RECURRING', 'ARCHIVED_TARGET']);
  const text = formatReport(res);
  assert.match(text, /UNHEALTHY a bad/);
  assert.match(text, /OK\s+b good/);
  assert.match(text, /2 tasks, 1 unhealthy/);
});

test('live list_triggers shape: ROUTINE_RUN_STATUS_* enums, empty cron on one-shots, last_fired_at', () => {
  const live = [
    { id: 'l1', name: 'daily', enabled: true, cron_expression: 'CRON_TZ=America/New_York 47 7 * * *', last_fired_at: ago(3), last_run: { status: 'ROUTINE_RUN_STATUS_SUCCEEDED', fired_at: ago(3) } },
    { id: 'l2', name: 'broken', enabled: true, cron_expression: 'CRON_TZ=America/New_York 47 7 * * *', last_fired_at: ago(3), last_run: { status: 'ROUTINE_RUN_STATUS_FAILED', fired_at: ago(3) } },
    { id: 'l3', name: 'pending one-shot', enabled: true, cron_expression: '', run_once_at: ago(-20), persistent_session_id: 'session_x' },
    { id: 'l4', name: 'missed one-shot', enabled: true, cron_expression: '', run_once_at: ago(9) },
  ];
  const res = classifyAll(live, NOW, { archivedSessions: [] });
  assert.deepEqual(res.map((r) => r.verdict), ['ok', 'unhealthy', 'ok', 'unhealthy']);
  assert.deepEqual(codes(res[1]), ['FAILED']);
  assert.deepEqual(codes(res[3]), ['ONE_SHOT_MISSED']);
});

test('malformed cron fields are rejected, not read as odd sets', () => {
  for (const bad of ['61 * * * *', '5-1 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '*/0 * * * *'])
    assert.equal(maxCronGapMs(bad), null, bad);
  assert.equal(maxCronGapMs('0 9 * * 7'), 7 * 24 * 3600e3);
  const r = classifyTask({ id: 'u', name: 'u', enabled: true, cron_expression: '61 * * * *', last_fired_at: ago(1) }, NOW);
  assert.deepEqual(codes(r), ['UNPARSEABLE_CRON']);
});

test('named days and months parse; single-fire cron has a gap; never-fired needs created_at', () => {
  assert.equal(maxCronGapMs('0 9 * * MON-FRI'), 72 * 3600e3);
  assert.notEqual(maxCronGapMs('0 0 1 JAN *'), null);
  assert.notEqual(maxCronGapMs('0 0 29 2 *'), null);
  const t = { id: 'n', name: 'n', enabled: true, cron_expression: '0 9 * * *' };
  assert.deepEqual(codes(classifyTask(t, NOW)), ['NEVER_FIRED_UNKNOWN_AGE']);
  assert.deepEqual(codes(classifyTask({ ...t, created_at: ago(100) }, NOW)), ['STALE_RECURRING']);
  assert.equal(classifyTask({ ...t, created_at: ago(5) }, NOW).verdict, 'ok');
});

test('CLI: bad or empty input exits 2, never 0 or a health verdict', async () => {
  const { spawnSync } = await import('node:child_process');
  const run = (input) => spawnSync('node', [new URL('../scheduled-task-health.js', import.meta.url).pathname], { input, encoding: 'utf8' });
  assert.equal(run('').status, 2);
  assert.equal(run('{}').status, 2);
  assert.equal(run('{"data":null}').status, 2);
  assert.equal(run('{"triggers":[{"id":"a","enabled":true}],"archived":"abc"}').status, 2);
  assert.equal(run('[{"id":"a","name":"x","enabled":true}]').status, 0);
  assert.equal(run('{"data":[{"id":"a","name":"x","enabled":true,"persistent_session_id":"s"}],"archived":["s"]}').status, 1);
});
