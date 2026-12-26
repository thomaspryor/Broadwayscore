/**
 * Guard: cmux new-workspace launches of "claude" must carry
 * --dangerously-skip-permissions (task #1306, 2026-08-12 incident — a
 * hand-rolled `cmux new-workspace --command "claude --model X <seed>"`
 * omitted the flag, causing permission-prompt stalls and 2 cross-session
 * messages that expired undelivered).
 *
 * Requires the real function per CLAUDE.md rule 15 — no copied logic.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  evaluateCmuxLaunch,
  firstTokenBasename,
  splitSegments,
} from '../../scripts/lib/cmux-launch-guard.js';

describe('cmux-launch-guard: evaluateCmuxLaunch', () => {
  test('blocks the exact incident command (no flag)', () => {
    const cmd = 'cmux new-workspace --name x --cwd ~/Broadwayscore --command "claude --model claude-fable-5 seed text" --focus true';
    const r = evaluateCmuxLaunch(cmd);
    assert.strictEqual(r.block, true);
    assert.match(r.reason, /starts a new claude session by hand/);
    assert.match(r.reason, /launch-claude-tab\.js/);
  });

  test('BRO-8969: a hand-typed NEW session is blocked even with the bypass flag (canonical launcher only)', () => {
    const cmd = 'cmux new-workspace --command "claude --model claude-fable-5 --dangerously-skip-permissions seed text" --focus true';
    const r = evaluateCmuxLaunch(cmd);
    assert.strictEqual(r.block, true);
    assert.match(r.reason, /launch-claude-tab\.js/);
  });

  test('blocks single-quoted --command value', () => {
    const cmd = "cmux new-workspace --command 'claude --model sonnet seed' --focus true";
    const r = evaluateCmuxLaunch(cmd);
    assert.strictEqual(r.block, true);
  });

  test('allows when --command is absent (plain terminal / workspace-action)', () => {
    assert.strictEqual(evaluateCmuxLaunch('cmux ~/Broadwayscore').block, false);
    assert.strictEqual(
      evaluateCmuxLaunch('cmux workspace-action --action rename --title "🤖⚡ Infra·foo"').block,
      false
    );
  });

  test('allows non-claude launchers (codex/opencode/omo/claude-teams)', () => {
    for (const bin of ['codex', 'opencode', 'omo', 'claude-teams', 'claude-code-guide']) {
      const cmd = `cmux new-workspace --command "${bin} --model sonnet seed" --focus true`;
      assert.strictEqual(evaluateCmuxLaunch(cmd).block, false, `expected ${bin} to be allowed`);
    }
  });

  test('allows non-interactive claude subcommands (no --model)', () => {
    for (const inner of ['claude doctor', 'claude mcp serve', 'claude --version', 'claude --print "x"']) {
      const cmd = `cmux new-workspace --command "${inner}" --focus true`;
      assert.strictEqual(evaluateCmuxLaunch(cmd).block, false, `expected "${inner}" to be allowed`);
    }
  });

  test('env-var-prefixed claude invocation without the flag still blocks', () => {
    const cmd = 'cmux new-workspace --command "ANTHROPIC_API_KEY=x claude --model sonnet seed" --focus true';
    assert.strictEqual(evaluateCmuxLaunch(cmd).block, true);
  });

  test('recurses one level into a bash-wrapper file missing the flag', () => {
    const files = {
      '/tmp/bsc-cmd-123.sh': '#!/bin/bash\nclaude --model sonnet "$(cat /tmp/seed.txt)"\n',
    };
    const cmd = 'cmux new-workspace --command " bash /tmp/bsc-cmd-123.sh" --focus true';
    const r = evaluateCmuxLaunch(cmd, { readFile: (p) => files[p] || null });
    assert.strictEqual(r.block, true);
  });

  test('BRO-8969: bash-wrapper file WITH the flag is still a hand-rolled new session (blocked)', () => {
    const files = {
      '/tmp/bsc-cmd-123.sh': '#!/bin/bash\nclaude --model sonnet --dangerously-skip-permissions "$(cat /tmp/seed.txt)"\n',
    };
    const cmd = 'cmux new-workspace --command " bash /tmp/bsc-cmd-123.sh" --focus true';
    const r = evaluateCmuxLaunch(cmd, { readFile: (p) => files[p] || null });
    assert.strictEqual(r.block, true);
  });

  test('missing/unreadable wrapper file fails open (no block)', () => {
    const cmd = 'cmux new-workspace --command " bash /tmp/does-not-exist.sh" --focus true';
    const r = evaluateCmuxLaunch(cmd, { readFile: () => null });
    assert.strictEqual(r.block, false);
  });

  test('no escape hatch — a bypass-shaped env var prefix does not skip the check', () => {
    // 2026-08-12: verified empirically that PreToolUse hooks fire identically
    // under --dangerously-skip-permissions (worktree-enforce.sh blocked a
    // scratch write from this very session while running bypass). Bypass
    // mode disables permission PROMPTS, not hook guardrails — so there is no
    // legitimate reason to ever omit the flag, and this guard has no escape.
    const cmd = 'CMUX_LAUNCH_UNSAFE_OK=1 cmux new-workspace --command "claude --model sonnet seed" --focus true';
    assert.strictEqual(evaluateCmuxLaunch(cmd).block, true);
  });
});

describe('cmux-launch-guard: BRO-8969 every hand-typed claude tab launch', () => {
  test('the 2026-12-08 incident: a launch WITHOUT --model is blocked', () => {
    for (const inner of ['claude', 'claude "fix the thing"', 'claude --dangerously-skip-permissions "seed"', 'cd ~/Broadwayscore && claude']) {
      const r = evaluateCmuxLaunch(`cmux new-workspace --name t --cwd ~/Broadwayscore --command "${inner.replace(/"/g, '\\"')}"`);
      assert.strictEqual(r.block, true, inner);
      assert.match(r.reason, /launch-claude-tab\.js/);
    }
  });

  test('re-opening an existing session with bypass stays allowed (closed-tab restore recipe)', () => {
    for (const inner of ['claude --resume 1234-abcd --dangerously-skip-permissions', 'claude -r 1234 --dangerously-skip-permissions', 'claude --continue --dangerously-skip-permissions']) {
      assert.strictEqual(evaluateCmuxLaunch(`cmux new-workspace --command "${inner}"`).block, false, inner);
    }
  });

  test('a resume WITHOUT bypass is blocked', () => {
    const r = evaluateCmuxLaunch('cmux new-workspace --command "claude --resume 1234-abcd"');
    assert.strictEqual(r.block, true);
    assert.match(r.reason, /without --dangerously-skip-permissions/);
  });

  test('typing claude into an existing tab with cmux send is blocked; ordinary send text is not', () => {
    assert.strictEqual(evaluateCmuxLaunch('cmux send --workspace workspace:12 "claude --model sonnet\\n"').block, true);
    assert.strictEqual(evaluateCmuxLaunch("cmux send --workspace workspace:12 'claude\\n'").block, true);
    assert.strictEqual(evaluateCmuxLaunch('cmux send --workspace workspace:12 "please re-run the tests\\n"').block, false);
    assert.strictEqual(evaluateCmuxLaunch('cmux send --workspace workspace:12 "claude --resume abc --dangerously-skip-permissions\\n"').block, false);
  });

  test('sh -c / bash -lc indirection is scanned', () => {
    assert.strictEqual(evaluateCmuxLaunch(`cmux new-workspace --command "bash -lc 'claude --model opus seed'"`).block, true);
    assert.strictEqual(evaluateCmuxLaunch(`cmux new-workspace --command "bash -lc 'npm test'"`).block, false);
  });

  test('the canonical launcher command itself is never blocked (cmux runs inside node)', () => {
    assert.strictEqual(evaluateCmuxLaunch('node scripts/launch-claude-tab.js --title "x" --seed "claude please do y"').block, false);
    assert.strictEqual(evaluateCmuxLaunch('node scripts/linear-next.js --id BRO-1 --tab').block, false);
  });

  test('non-interactive claude in a tab stays allowed', () => {
    for (const inner of ['claude -p "x"', 'claude --version', 'claude doctor', 'claude mcp list']) {
      assert.strictEqual(evaluateCmuxLaunch(`cmux new-workspace --command "${inner.replace(/"/g, '\\"')}"`).block, false, inner);
    }
  });
});

describe('cmux-launch-guard: helpers', () => {
  test('firstTokenBasename resolves a path token to its basename', () => {
    assert.strictEqual(firstTokenBasename('/usr/local/bin/claude --model sonnet'), 'claude');
  });

  test('firstTokenBasename does not treat claude-teams as claude', () => {
    assert.strictEqual(firstTokenBasename('claude-teams start'), 'claude-teams');
  });

  test('splitSegments splits on ; && || | and newline', () => {
    assert.deepStrictEqual(
      splitSegments('a; b && c || d | e\nf').map((s) => s.trim()),
      ['a', 'b', 'c', 'd', 'e', 'f']
    );
  });
});

describe('cmux-launch-guard: BRO-8969 ship-check — every cmux send is checked', () => {
  test('a benign first send does not hide a claude launch in a second send', () => {
    assert.strictEqual(evaluateCmuxLaunch('cmux send --workspace workspace:1 "ls\\n"; cmux send --workspace workspace:1 "claude --model sonnet\\n"').block, true);
  });
  test('a new-workspace running a plain shell does not hide a later cmux send of claude', () => {
    assert.strictEqual(evaluateCmuxLaunch('cmux new-workspace --command "bash" && cmux send --workspace workspace:9 "claude\\n"').block, true);
  });
});
