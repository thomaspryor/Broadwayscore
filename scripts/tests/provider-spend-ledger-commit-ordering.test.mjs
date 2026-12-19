/**
 * provider-spend-ledger-commit-ordering.test.mjs — BRO-3317 acceptance.
 *
 * data/audit/provider-spend-daily.jsonl (+ provider-spend-snapshot.json +
 * scraper-spend-daily-agg.jsonl) sat frozen at 2026-09-04 for 11 days. Root
 * cause, confirmed via live run 34857395085 (2026-09-14): "Provider spend
 * reconciliation" writes these files uncommitted; "Commit acceptance
 * recheck ledger" (which runs next) calls push-with-retry.sh, and that
 * script's last-resort fallback (rebase AND merge both fail) does
 * `git reset --hard origin/main`, silently discarding the still-uncommitted
 * write before any later step gets a chance to commit it. The fix: a
 * dedicated commit step landing IMMEDIATELY after the write, before any
 * other step in the job can trigger that fallback.
 *
 * Same line-based step walker as scripts/tests/recheck-ledger-persistence.test.mjs
 * (BRO-386, the near-identical prior fix for this same job) — reads the REAL
 * .github/workflows/data-health-check.yml text, no fixture, no restated
 * logic (CLAUDE.md rule 15's spirit applied to a workflow file). A future
 * edit that re-merges these files into a later bulk commit, or reorders the
 * steps so another commit checkpoint sits between the write and this step,
 * fails this test.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WORKFLOW_PATH = path.join(REPO, '.github', 'workflows', 'data-health-check.yml');
const raw = fs.readFileSync(WORKFLOW_PATH, 'utf8');
const lines = raw.split('\n');

// `steps:` entries in this file are `      - name: ...` (6-space indent).
function parseSteps(allLines) {
  const stepStarts = [];
  for (let i = 0; i < allLines.length; i++) {
    const m = allLines[i].match(/^ {6}- name:\s*(.+?)\s*$/);
    if (m) stepStarts.push({ name: m[1].replace(/^['"]|['"]$/g, ''), startLine: i });
  }
  return stepStarts.map((s, idx) => {
    const endLine = idx + 1 < stepStarts.length ? stepStarts[idx + 1].startLine : allLines.length;
    return { ...s, bodyText: allLines.slice(s.startLine, endLine).join('\n') };
  });
}

const steps = parseSteps(lines);
const STEP_NAME = 'Commit provider spend ledger (apiFallbackSafe)';
const LEDGER_FILES = [
  'data/audit/provider-spend-daily.jsonl',
  'data/audit/provider-spend-snapshot.json',
  'data/audit/scraper-spend-daily-agg.jsonl',
];

test('BRO-3317: data-health-check.yml has a dedicated provider-spend ledger commit step', () => {
  const step = steps.find((s) => s.name === STEP_NAME);
  assert.ok(step, `expected a step named "${STEP_NAME}"`);
});

test('BRO-3317: the ledger-commit step stages all 3 provider-spend files and pushes via push-with-retry.sh', () => {
  const step = steps.find((s) => s.name === STEP_NAME);
  assert.ok(step);
  for (const file of LEDGER_FILES) {
    assert.match(step.bodyText, new RegExp(`git add ${file.replace(/\./g, '\\.')}`),
      `expected the step to stage ${file}`);
  }
  assert.match(step.bodyText, /push-with-retry\.sh/);
});

test('BRO-3317: the ledger-commit step runs directly after "Provider spend reconciliation", before any other step', () => {
  const writeStep = steps.find((s) => s.name === 'Provider spend reconciliation');
  const commitStep = steps.find((s) => s.name === STEP_NAME);
  assert.ok(writeStep && commitStep);
  const writeIdx = steps.indexOf(writeStep);
  const commitIdx = steps.indexOf(commitStep);
  assert.equal(commitIdx, writeIdx + 1,
    'the commit must be the VERY NEXT step after the write — any intervening step ' +
    'that calls push-with-retry.sh (directly or via its own commit) can trigger the ' +
    'hard-reset fallback that caused this bug, so nothing may sit between them');
});

test('BRO-3317: no later commit step in this job still stages the provider-spend files (no double-staging drift)', () => {
  const commitStep = steps.find((s) => s.name === STEP_NAME);
  assert.ok(commitStep);
  const commitIdx = steps.indexOf(commitStep);
  const laterSteps = steps.slice(commitIdx + 1);
  for (const file of LEDGER_FILES) {
    const offenders = laterSteps.filter((s) => new RegExp(`git add ${file.replace(/\./g, '\\.')}`).test(s.bodyText));
    assert.equal(offenders.length, 0,
      `${file} must only be staged by "${STEP_NAME}" — found it also staged in: ${offenders.map((s) => s.name).join(', ')}`);
  }
});

test('BRO-3317: the ledger-commit step runs with if: always() (upstream reconciliation step uses continue-on-error)', () => {
  const step = steps.find((s) => s.name === STEP_NAME);
  assert.ok(step);
  assert.match(step.bodyText, /if:\s*always\(\)/,
    'every sibling apiFallbackSafe/apiFallbackMerge commit step in this job runs unconditionally — a crash in the write step must not skip committing whatever DID get written');
});

// ── BRO-8758: a local run must not write the CI-single-writer aggregates, and
// a dirty local copy origin moved must not block the Mac's code sync. ───────
import { createRequire } from 'node:module';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
const require = createRequire(import.meta.url);
const { ledgerWriteMode } = require('../lib/provider-spend-core.js');
const { providerSpendLedgerResult } = require('../health-check.js');

test('BRO-8758: outside GitHub Actions a bare run is read-only', () => {
  assert.deepEqual(ledgerWriteMode({ argv: ['node', 'x'], env: {} }), { write: false, reason: 'local-read-only' });
  assert.deepEqual(ledgerWriteMode({ argv: ['node', 'x'], env: { GITHUB_ACTIONS: 'false' } }).write, false);
});

test('BRO-8758: CI writes; --write-local opts in locally; --dry-run always wins', () => {
  assert.deepEqual(ledgerWriteMode({ argv: [], env: { GITHUB_ACTIONS: 'true' } }), { write: true, reason: 'ci' });
  assert.deepEqual(ledgerWriteMode({ argv: ['--write-local'], env: {} }), { write: true, reason: 'write-local' });
  assert.equal(ledgerWriteMode({ argv: ['--dry-run'], env: { GITHUB_ACTIONS: 'true' } }).write, false);
  assert.equal(ledgerWriteMode({ argv: ['--dry-run', '--write-local'], env: {} }).write, false);
});

test('BRO-8758: check-provider-spend.js derives DRY_RUN from ledgerWriteMode, not --dry-run alone', () => {
  const src = fs.readFileSync(path.join(REPO, 'scripts', 'check-provider-spend.js'), 'utf8');
  assert.match(src, /ledgerWriteMode\(\{ argv: process\.argv, env: process\.env \}\)/);
  assert.doesNotMatch(src, /const DRY_RUN = process\.argv\.includes\('--dry-run'\)/);
});

test('BRO-8758: the health-check hint never suggests a bare (writing) run', () => {
  const res = providerSpendLedgerResult(null);
  assert.equal(res.hint, 'node scripts/check-provider-spend.js --dry-run');
});

test('BRO-8758: dirty provider-spend-daily.jsonl + origin moved it -> sync fast-forwards', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bro8758-'));
  try {
    const origin = path.join(tmp, 'o'); const clone = path.join(tmp, 'c'); const via = path.join(tmp, 'v');
    const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, ...a], { stdio: 'pipe' }).toString().trim();
    execFileSync('git', ['init', '-q', '--bare', origin]);
    execFileSync('git', ['init', '-q', '-b', 'main', clone]);
    git(clone, 'config', 'user.email', 't@t.t'); git(clone, 'config', 'user.name', 't');
    const ledger = 'data/audit/provider-spend-daily.jsonl';
    fs.mkdirSync(path.join(clone, 'data', 'audit'), { recursive: true });
    fs.writeFileSync(path.join(clone, ledger), '{"day":"2026-12-01"}\n');
    git(clone, 'add', '-A'); git(clone, 'commit', '-q', '-m', 'init');
    git(clone, 'remote', 'add', 'origin', origin); git(clone, 'push', '-q', 'origin', 'main');
    execFileSync('git', ['clone', '-q', '-b', 'main', origin, via]);
    git(via, 'config', 'user.email', 'ci@ci.ci'); git(via, 'config', 'user.name', 'ci');
    fs.appendFileSync(path.join(via, ledger), '{"day":"2026-12-02","ci":true}\n');
    git(via, 'commit', '-q', '-am', 'ci'); git(via, 'push', '-q', 'origin', 'main');
    fs.appendFileSync(path.join(clone, ledger), '{"day":"2026-12-02","local":true}\n');
    const r = spawnSync('bash', [path.join(REPO, 'scripts', 'lib', 'sync-audit-checkout.sh'), clone],
      { env: { ...process.env, SYNC_TAG: 'bro8758' }, encoding: 'utf8' });
    assert.equal(r.status, 0, `sync refused:\n${r.stdout}\n${r.stderr}`);
    assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
    assert.equal(git(clone, 'status', '--porcelain'), '');
    assert.match(fs.readFileSync(path.join(clone, ledger), 'utf8'), /"ci":true/);
    const bakDir = path.join(clone, '.git', 'sync-ledger-backups');
    const baks = fs.readdirSync(bakDir).filter((n) => n.startsWith('data%audit%provider-spend-daily.jsonl.') && n.endsWith('.discarded'));
    assert.equal(baks.length, 1, `expected one backup, got ${baks}`);
    assert.match(fs.readFileSync(path.join(bakDir, baks[0]), 'utf8'), /"local":true/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
