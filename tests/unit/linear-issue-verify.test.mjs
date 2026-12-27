// BRO-2845: ~/.claude/hooks/linear-issue-verify.sh writes the "reported"
// sentinel that linear-issue-required-stop.sh gates Stop on. Its terminal-state
// allowlist omitted `Duplicate`, so a session that closed its card with
// `linear-brain.js update BRO-N --state Duplicate` was blocked at Stop.
//
// Runs the REAL hook with PostToolUse JSON on stdin. The hook lives in ~/.claude
// (a separate repo, absent on CI runners), so when it or jq is missing this
// skips LOUDLY rather than passing green (BRO-2312 precedent).
//
// BRO-2857: the hook keeps no state-name list. linear-brain.js prints
// `__LINEAR_REPORTED__=BRO-N` (state TYPE based) after a terminal write; the
// hook greps that marker. So cases below feed marker-bearing / marker-less stderr.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { spawnSyncStdinFile } from '../helpers/spawn-stdin-file.mjs';

const HOOK = path.join(homedir(), '.claude/hooks/linear-issue-verify.sh');
const TERMINAL_NAMES = ['Done', 'Canceled', 'Duplicate'];

function haveJq() {
  try { execFileSync('jq', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

function runHook(sessionId, state, { marker = true, command } = {}) {
  const sentinel = `/tmp/linear-issue-reported-${sessionId}`;
  rmSync(sentinel, { force: true });
  const input = JSON.stringify({
    session_id: sessionId,
    tool_input: { command: command ?? 'node scripts/linear-brain.js update BRO-9999 --state ' + state },
    // linear-brain.js prints ISSUE-UPDATED on stderr (scripts/linear-brain.js).
    tool_response: { stdout: '{}', stderr: `ISSUE-UPDATED: BRO-9999 — state=${state} — commented` + (marker ? '\n__LINEAR_REPORTED__=BRO-9999' : '') },
  });
  try {
    const r = spawnSyncStdinFile('bash', [HOOK], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const wrote = existsSync(sentinel);
    return { wrote, body: wrote ? readFileSync(sentinel, 'utf8').trim() : null };
  } finally {
    rmSync(sentinel, { force: true });
  }
}

for (const state of [...TERMINAL_NAMES, 'In Progress', 'Paused']) {
  test(`linear-issue-verify hook: state=${state}`, (t) => {
    if (!existsSync(HOOK) || !haveJq()) {
      console.warn(`SKIP: ${HOOK} or jq not present (expected on CI — ~/.claude is a separate repo)`);
      t.skip('hook or jq not present on this machine');
      return;
    }
    const sid = `test-bro2845-${process.pid}-${state.replace(/\W/g, '')}`;
    const nonTerminal = state === 'In Progress' || state === 'Paused';
    const { wrote, body } = runHook(sid, state, { marker: !nonTerminal });
    if (nonTerminal) {
      assert.equal(wrote, false, 'a non-terminal state move (no marker) must not count as a report');
    } else {
      assert.equal(wrote, true, `${state} close must write the reported sentinel`);
      assert.equal(body, 'BRO-9999');
    }
  });
}

test('linear-issue-verify hook: path fragment in command never becomes the sentinel id', (t) => {
  if (!existsSync(HOOK) || !haveJq()) { t.skip('hook or jq not present on this machine'); return; }
  const sid = `test-bro2857-path-${process.pid}`;
  const { wrote } = runHook(sid, 'In Progress', {
    marker: false,
    command: 'node scripts/linear-brain.js update BRO-9999 --state "In Progress" --notes-file /tmp/claude-501/x.md',
  });
  assert.equal(wrote, false, 'no marker => no sentinel, even though the command contains claude-501');
});

test('linear-issue-verify hook: marker must start a line (echoed text cannot forge a report)', (t) => {
  if (!existsSync(HOOK) || !haveJq()) { t.skip('hook or jq not present on this machine'); return; }
  const sid = `test-bro2857-forge-${process.pid}`;
  const sentinel = `/tmp/linear-issue-reported-${sid}`;
  rmSync(sentinel, { force: true });
  const input = JSON.stringify({
    session_id: sid,
    tool_input: { command: 'node scripts/linear-brain.js update BRO-9999 --comment x' },
    tool_response: { stdout: '{}', stderr: 'echo __LINEAR_REPORTED__=BRO-9999' },
  });
  try {
    const r = spawnSyncStdinFile('bash', [HOOK], { input, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(sentinel), false);
  } finally { rmSync(sentinel, { force: true }); }
});

// Always runs (no ~/.claude needed): the emitting half of the contract. The hook
// trusts this marker, so it must exist for every terminal TYPE and for no other.
// Also keeps this file from being all-skipped on machines without the hook.
import { createRequire } from 'node:module';
const { reportedMarker, TERMINAL_STATE_TYPES } = createRequire(import.meta.url)('../../scripts/lib/linear-state-types.js');
test('reportedMarker: emitted for every terminal state type, never for open types', () => {
  for (const type of TERMINAL_STATE_TYPES) assert.equal(reportedMarker('BRO-9999', type), '__LINEAR_REPORTED__=BRO-9999');
  for (const type of ['started', 'unstarted', 'backlog', undefined]) assert.equal(reportedMarker('BRO-9999', type), '');
  assert.ok(TERMINAL_STATE_TYPES.includes('duplicate'));
});
