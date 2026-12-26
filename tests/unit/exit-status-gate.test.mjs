// tests/unit/exit-status-gate.test.mjs
//
// BRO-4057: exit-status-gate.sh Gate O kept a session "owning" children that
// never existed. ~/.claude/hooks/lib/transcript.py dispatch_result_is_refusal()
// only knew the dispatchers' "REFUSING to dispatch" phrase, so these never
// counted as refused:
//   - cmux-launch.js's own '[cmux-launch] REFUSING launch "<title>": ...'
//   - a dead cmux socket ('Failed to connect to socket ... Connection refused')
//   - a multi-line `node -e '...launchCmuxSession(...)...'` (split into
//     several segments and rejected as "more than one dispatch")
// The fix must stay fail-safe: generic socket errors, loops and any result
// showing a launch are never a refusal.
//
// The hook lives outside this repo (~/.claude, shared across projects), so
// this calls the real Python function. The fixture-level suite is
// ~/.claude/hooks/tests/lib-gate-state/run.sh. Uses os.userInfo().homedir,
// not os.homedir(), because sandboxed re-verifies point $HOME at a temp dir
// (see scripts/lib/exit-status-gate-taskref.test.mjs). Skips where the hooks
// are absent (CI runners).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LIB = path.join(os.userInfo().homedir, '.claude', 'hooks', 'lib');
const HAVE = existsSync(path.join(LIB, 'transcript.py'));

const CMUX_ONE = "node scripts/lib/cmux-launch.js --title 'BRO-3419 x' 2>&1 | tail -5";
const NODE_E = "cd ~/Broadwayscore && node -e '\n"
  + 'const { launchCmuxSession } = require("./scripts/lib/cmux-launch");\n'
  + 'const r = launchCmuxSession({ title: "BRO-3419 x", prompt: "go" });\n'
  + "console.log(r.ok);\n' 2>&1 | tail -20";
const CMUX_REFUSAL = '[cmux-launch] REFUSING launch "BRO-3419 x": claude auth preflight failed';
const SOCKET_DEAD = 'Error: Failed to connect to socket at /Users/x/.local/state/cmux/cmux.sock (Connection refused, errno 61)';
const CREATED = '[cmux-launch] workspace:42 created — waiting up to 30s';

const CASES = [
  // [label, cmd, result, expected]
  ['cmux-launch explicit refusal', CMUX_ONE, CMUX_REFUSAL, true],
  ['dead cmux socket, nothing created', CMUX_ONE, SOCKET_DEAD, true],
  ['multi-line node -e refusal is one segment', NODE_E, CMUX_REFUSAL, true],
  ['multi-line node -e dead socket', NODE_E, SOCKET_DEAD, true],
  ['successful launch', CMUX_ONE, CREATED, false],
  ['socket error after a workspace was created', CMUX_ONE, `${CREATED}\n${SOCKET_DEAD}`, false],
  ['generic ECONNREFUSED is not a refusal', CMUX_ONE, 'Error: connect ECONNREFUSED 127.0.0.1:5432', false],
  ['generic socket closed is not a refusal', CMUX_ONE, 'Socket closed', false],
  ['socket error other than connection refused', CMUX_ONE, 'Failed to connect to socket /tmp/x (Permission denied)', false],
  ['REFUSING launch without the [cmux-launch] prefix', CMUX_ONE, 'REFUSING launch of the rocket', false],
  ['shell loop around one launcher call', 'for t in a b; do node scripts/lib/cmux-launch.js --title $t; done', CMUX_REFUSAL, false],
  ['node -e with a launched result object', NODE_E, `${CMUX_REFUSAL}\n{"ok":true,"workspace":"workspace:42"}`, false],
  ['node -e with two launch call sites', NODE_E.replace('console.log(r.ok);', 'launchCmuxSession({ title: "B" });'), CMUX_REFUSAL, false],
  ['legacy dispatcher refusal still detected', 'node scripts/linear-next.js --id BRO-1 2>&1 | tail -3', '[linear-next] REFUSING to dispatch BRO-1: no verify', true],
];

test('dispatch_result_is_refusal handles cmux-launch refusals fail-safe (BRO-4057)', { skip: !HAVE && 'no ~/.claude/hooks on this machine' }, () => {
  const py = `
import sys, json
sys.path.insert(0, ${JSON.stringify(LIB)})
import transcript as T
cases = json.load(sys.stdin)
print(json.dumps([T.dispatch_result_is_refusal(c, r) for _, c, r, _ in cases]))
`;
  const r = spawnSync('python3', ['-c', py], { input: JSON.stringify(CASES), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout.trim().split('\n').pop());
  CASES.forEach(([label, , , expected], i) => assert.equal(got[i], expected, label));
});
