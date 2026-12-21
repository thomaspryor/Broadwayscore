// BRO-7114: auto-revert shadow log + report. Requires the real functions (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildShadowLog, mergeShadowLogs, summarizeShadow, summaryMarkdown, utcDaysBetween } = require('./auto-revert-shadow-log.js');
const { readLogsFromDir } = require('./auto-revert-shadow-report.js');
const { replay } = require('./lib/auto-revert-replay.js');

const DAY = 86400000;
const iso = (d) => new Date(Date.UTC(2026, 11, 1) + d * DAY).toISOString();
const row = (redSha, extra = {}) => ({ redSha, greenSha: 'g', at: iso(0), reason: 'awaiting-confirm', confirmVia: 'none', candidate: 'c1', ...extra });

test('buildShadowLog maps the replay reason to the confirm re-run result', () => {
  const log = buildShadowLog({ rows: [
    row('a', { reason: 'confirmed-breaking-landing', outcome: 'true-breakage', confirmVia: 'rerun-attempt-2' }),
    row('b', { reason: 'not-confirmed' }),
    row('c', { reason: 'awaiting-confirm', ifConfirmed: 'other-fix' }),
    row('d', { reason: 'multiple-landings', candidate: null }),
  ] }, { generatedAt: iso(1), hours: 12 });
  assert.deepEqual(log.rows.map((r) => [r.confirm, r.wouldRevert]), [['failure', true], ['success', false], [null, false], [null, false]]);
  assert.equal(log.rows[0].outcome, 'true-breakage');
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
  assert.equal(log.rows.length, 1);
  assert.equal(log.rows[0].confirm, 'failure');
  assert.equal(log.rows[0].outcome, 'false-revert');
});

test('mergeShadowLogs keeps the newest row per red sha regardless of file order', () => {
  const early = buildShadowLog({ rows: [row('a')] }, { generatedAt: iso(1), hours: 12 });
  const late = buildShadowLog({ rows: [row('a', { reason: 'not-confirmed' })] }, { generatedAt: iso(2), hours: 12 });
  const m = mergeShadowLogs([late, early, { junk: true }, null]);
  assert.equal(m.logs.length, 2);
  assert.equal(m.rows.length, 1);
  assert.equal(m.rows[0].reason, 'not-confirmed');
});

test('summarizeShadow: exit 2 under 14 days, 0 when long and clean, 1 on any would-be false revert', () => {
  const clean = (d) => buildShadowLog({ rows: [row(`s${d}`, { reason: 'confirmed-breaking-landing', outcome: 'true-breakage' })] }, { generatedAt: iso(d), hours: 12 });
  assert.equal(summarizeShadow([clean(0), clean(10)]).exitCode, 2);
  const ok = summarizeShadow([clean(0), clean(14)]);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.daysCovered, 14);
  assert.equal(ok.trueBreakages, 2);
  const bad = buildShadowLog({ rows: [row('x', { ifConfirmed: 'false-revert' })] }, { generatedAt: iso(5), hours: 12 });
  const s = summarizeShadow([clean(0), bad, clean(20)]);
  assert.equal(s.exitCode, 1);
  assert.equal(s.ifConfirmedFalse, 1);
  // A false revert wins over a short window.
  assert.equal(summarizeShadow([bad]).exitCode, 1);
  assert.equal(summarizeShadow([]).exitCode, 2);
});

test('readLogsFromDir reads nested artifact folders and skips torn files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ar-shadow-test-'));
  fs.mkdirSync(path.join(dir, '123'));
  fs.writeFileSync(path.join(dir, '123', 'auto-revert-shadow.json'), JSON.stringify(buildShadowLog({ rows: [row('a')] }, { generatedAt: iso(1), hours: 12 })));
  fs.writeFileSync(path.join(dir, 'torn.json'), '{');
  assert.equal(readLogsFromDir(dir).length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('utcDaysBetween covers every UTC date the look-back touches', () => {
  assert.deepEqual(utcDaysBetween(Date.parse('2026-12-20T20:00:00Z'), Date.parse('2026-12-21T09:00:00Z')), ['2026-12-20', '2026-12-21']);
  assert.deepEqual(utcDaysBetween(Date.parse('2026-12-21T01:00:00Z'), Date.parse('2026-12-21T09:00:00Z')), ['2026-12-21']);
});

test('summarizeShadow: an unread window or a never-resolved would-revert is inconclusive (exit 2)', () => {
  const a = buildShadowLog({ rows: [] }, { generatedAt: iso(0), hours: 12 });
  const open = buildShadowLog({ rows: [row('r', { reason: 'confirmed-breaking-landing' })] }, { generatedAt: iso(15), hours: 12 });
  const s = summarizeShadow([a, open]);
  assert.equal(s.unresolved, 1);
  assert.equal(s.exitCode, 2);
  const lost = buildShadowLog({ rows: [row('w', { reason: 'window-unknown', candidate: null })] }, { generatedAt: iso(15), hours: 12 });
  assert.equal(summarizeShadow([a, lost]).exitCode, 2);
});
