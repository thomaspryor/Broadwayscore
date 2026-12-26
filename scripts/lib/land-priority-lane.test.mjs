// BRO-9336: priority lane for opening-night / plan-only / pending-fix lands, the lock released before the ledger push,
// the ledger push bounded, and the admit step's park bypass kept in step with PRIORITY_LANE_RE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yml = readFileSync(path.join(ROOT, '.github/workflows/land.yml'), 'utf8');
const { isPriorityLaneBranch, isMainRedBranch, PRIORITY_LANE_RE } = require('./land-main-red.js');
const { pickStrandedCandidates } = require('./land-queue-backoff.js');
const { ticketName, parseTicket } = require('./land-mutex.js');

test('priority lane matches main-red and the three anchored prefixes only', () => {
  for (const b of ['land/main-red-fix', 'land/opening-night-fix-x', 'land/plan-only-bro-1', 'land/pending-fix-2', 'land/OPENING-NIGHT-FIX-y']) {
    assert.equal(isPriorityLaneBranch(b), true, b);
  }
  for (const b of ['land/opening-night-guards-2026-09-29', 'land/my-plan-only-x', 'land/pending-fixes', 'claude/plan-only-x', '', undefined]) {
    assert.equal(isPriorityLaneBranch(b), false, String(b));
  }
  assert.equal(isMainRedBranch('land/opening-night-fix-x'), false, 'trains keep main-red-only rules');
});

test('priority-lane tickets sort ahead of normal ones', () => {
  const pri = ticketName({ mainRed: isPriorityLaneBranch('land/plan-only-a'), enqueuedAt: 2000, runId: 1, attempt: 1 });
  const norm = ticketName({ mainRed: isPriorityLaneBranch('land/other'), enqueuedAt: 1000, runId: 2, attempt: 1 });
  assert.ok(pri < norm, `${pri} < ${norm}`);
  assert.ok(parseTicket(pri));
});

test('the parked-run sweep resumes priority lane runs first', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const mk = (b, min) => ({ status: 'completed', conclusion: 'cancelled', head_branch: b, head_sha: b, created_at: new Date(now - min * 60000).toISOString(), run_attempt: 1 });
  const runs = [mk('land/old-normal', 50), mk('land/pending-fix-x', 5)];
  const refs = { 'land/old-normal': 'land/old-normal', 'land/pending-fix-x': 'land/pending-fix-x' };
  assert.equal(pickStrandedCandidates(runs, { refs, now })[0].head_branch, 'land/pending-fix-x');
});

test('land.yml: admit bypass lists exactly the priority prefixes', () => {
  const m = yml.match(/case "\$lower" in\s+(land\/[^)]*)\)/);
  assert.ok(m, 'admit case present');
  const prefixes = m[1].split('|').map((s) => s.trim());
  assert.deepEqual(prefixes, ['land/*main-red*', 'land/opening-night-fix-*', 'land/plan-only-*', 'land/pending-fix-*']);
  assert.match(PRIORITY_LANE_RE.source, /opening-night-fix\|plan-only\|pending-fix/);
});

test('land.yml: hold cap env wired, mutex released BEFORE the ledger push, ledger push bounded', () => {
  assert.match(yml, /LAND_HOLD_CAP_MIN: \$\{\{ vars\.LAND_HOLD_CAP_MIN \}\}/);
  const rel = yml.indexOf('- name: Release the landing mutex');
  const led = yml.indexOf('- name: Commit alert-router ledger changes');
  assert.ok(rel > 0 && led > 0 && rel < led, 'release precedes ledger commit');
  const ledBlock = yml.slice(led, led + 2500);
  assert.match(ledBlock, /timeout -k 10 240 bash scripts\/lib\/push-with-retry\.sh/);
  assert.match(ledBlock, /rm -f \.git\/index\.lock/);
});
