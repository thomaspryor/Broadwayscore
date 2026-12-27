// scripts/lib/exit-status-gate-taskref.test.mjs
//
// Acceptance test for card #1153 (owner escalation 2026-08-09, second
// escalation on this ID class after workspaces/2026-07-31): the exit-status
// Stop hook (~/.claude/hooks/exit-status-gate.sh) already blocks a bare
// "workspace:150" reference unless a quoted title sits nearby (Gate W). It
// did nothing for "task #1152" / "card #1152" / "issue #1152" / bare
// "#1152" — a DIFFERENT numeric namespace the owner's Notion board can't
// resolve any better than the cmux sidebar can resolve a bare workspace
// number. Gate T closes that gap.
//
// This hook lives outside the repo at ~/.claude/hooks/ (shared across every
// project on the machine, not just Broadwayscore — CLAUDE.md rule 18), so
// there is no pure function to require() the way CLAUDE.md rule 15 prefers.
// Instead this spawns the REAL hook script with a crafted Stop-event stdin
// payload, the same integration-test shape run.sh already uses for this
// hook family at ~/.claude/hooks/tests/exit-status-gate/ (see that directory
// for the canonical fixture-based suite this test complements, not
// replaces).
//
// HOOK_PATH deliberately uses os.userInfo().homedir, NOT os.homedir(): this
// project's own close-time verify (scripts/lib/autonomous-checks.js
// checksEnv()) re-runs a card's acceptance command with $HOME pointed at a
// throwaway temp dir (secret-free sandbox) — os.homedir() follows that fake
// $HOME and silently can't find the real hook, failing every case here.
// os.userInfo().homedir reads the real account home via getpwuid regardless
// of $HOME, so this test resolves the same hook whether run by a developer
// or by that sandboxed re-verify (confirmed: HOME=/tmp override changes
// os.homedir() but not os.userInfo().homedir).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import os from 'node:os';

const REAL_HOME = os.userInfo().homedir;
const HOOK_PATH = path.join(REAL_HOME, '.claude', 'hooks', 'exit-status-gate.sh');
// The hook's own python3 subprocess ALSO resolves its lib/ imports via
// os.path.expanduser('~'), which follows $HOME — so a sandboxed caller
// (checksEnv() above) must have the REAL HOME threaded through the whole
// bash→python3 chain, not just used to locate this script.
// BRO-4162: this spawns via the CURRENT process's full env (`...process.env`
// below), which inherits ESG_HEADLESS=1 whenever the test itself is run by a
// headless bsc-runner.js job (scripts/lib/bsc-runner.js, BRO-3442) — that
// silently forced Gate H's headless rules onto every Gate T case here (none
// of which exercise headless behavior), producing 3 false failures. Reset it
// so the gate's cwd/env-independent default (non-headless) applies unless a
// specific case opts in via extraEnv.
//
// BRO-3949: the same inherit-everything env also let REAL ambient machine state
// leak into the hook: the live dispatch ledger (Gate O/P read
// Broadwayscore/data/audit/dispatch-ledger.jsonl and block "this session
// dispatched 1152, it owns them until they land"), the live cmux workspace
// list (Gate P/W), the real ~/.claude/tasks dir, and the shared log dir. On a
// machine with concurrent sessions those are never in the state the fixtures
// assume, so land.js's merged-tree-tests gate flaked and refused landings.
// hookEnv() points every one of those seams at a private empty sandbox.
// Built per call (not at import) so the regression test below can dirty
// process.env first and prove the sandbox still wins.
function makeSandbox() {
  const dir = mkdtempSync(path.join(tmpdir(), 'esg-taskref-sbx-'));
  const ledger = path.join(dir, 'dispatch-ledger.jsonl');
  writeFileSync(ledger, '');
  const tasks = path.join(dir, 'tasks');
  mkdirSync(tasks, { recursive: true });
  return { dir, ledger, tasks };
}

function hookEnv(sbx) {
  const env = {
    ...process.env, HOME: REAL_HOME, ESG_HEADLESS: '',
    ESG_DISPATCH_LEDGER: sbx.ledger,
    ESG_TASKS_DIR: sbx.tasks,
    CLAUDE_LOG_DIR: path.join(sbx.dir, 'logs'),
    // No cmux binary: Gate P degrades to skip, Gate W adds no title hints.
    CMUX_BIN: path.join(sbx.dir, 'no-cmux'),
    DISPATCH_WATCHDOG_DISABLED: '',
    // Gate L counts the invoking tab's other live background shells (BRO-3235).
    ESG_LIVE_SHELLS: '0',
  };
  // Seams the hook honors when merely SET (even to ''), so they must be absent,
  // not blanked: ESG_LIVE_TITLES='' means "cmux reachable, zero workspaces" and
  // makes Gate P block; a set ESG_WT_STATUS fires Gate C's worktree footer rule.
  for (const k of ['ESG_LIVE_TITLES', 'ESG_WT_STATUS', 'ESG_WT_DETAIL']) delete env[k];
  return env;
}

// The hook lives in the owner's PRIVATE ~/.claude repo, which a CI runner does
// not check out — spawnSync('bash', [missing path]) exits 127, and every case
// below read that as "the gate failed to block", turning main red for a reason
// that has nothing to do with the repo (observed on run 31400031919, 6 failures,
// all `expected block (exit 2), got 127`). This file sits in scripts/lib/, which
// test.yml auto-globs, so it runs in CI whether or not it can possibly pass.
// Skip honestly when the hook is absent rather than assert against a missing
// binary: a skipped test says "not verifiable here", a failing one lies about
// the gate being broken.
const HOOK_PRESENT = existsSync(HOOK_PATH);
const skipIfNoHook = HOOK_PRESENT
  ? false
  : `exit-status-gate.sh not present at ${HOOK_PATH} — hooks live in the private ~/.claude repo, absent on CI runners`;

function runGate(lastAssistantMessage, extraEnv = {}) {
  const sbx = makeSandbox();
  const dir = sbx.dir;
  const transcriptPath = path.join(dir, 'transcript.jsonl');
  // A minimal real user turn — enough for the hook's transcript walker to
  // establish turn boundaries; Gate T's scan runs unconditionally (like
  // Gate W), so no tool_use/edit is required to exercise it.
  writeFileSync(transcriptPath, JSON.stringify({
    type: 'user', isSidechain: false,
    message: { role: 'user', content: 'dispatch the fix' },
  }) + '\n');
  const input = JSON.stringify({
    transcript_path: transcriptPath,
    stop_hook_active: false,
    last_assistant_message: lastAssistantMessage,
  });
  try {
    const result = spawnSyncStdinFile('bash', [HOOK_PATH], {
      input, encoding: 'utf8', env: { ...hookEnv(sbx), ...extraEnv },
    });
    return { status: result.status, stderr: result.stderr || '' };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const NO_TITLE_MSG = [
  'Wrapped up.',
  '',
  'DISPATCHED: workspace:257 ("Data·Some Title") — dispatched task #1152, see #1144',
  '',
  // Gate O v2 (hook 2026-09-16/09-22): a session that DISPATCHED something may not
  // end CLOSE ME without a LANDED: line — this fixture is about Gate T (titles),
  // so it stays KEEP OPEN and supervising, which Gate O accepts.
  'THIS SESSION: KEEP OPEN — supervising workspace:257 ("Data·Some Title") until task #1152 lands',
].join('\n');

const TITLED_MSG = [
  'Wrapped up.',
  '',
  'DISPATCHED: workspace:257 ("Data·Some Title") — dispatched task #1152 ("P0: exit-status-gate Gate W misses TASK/CARD numbers"), see #1144 ("A DEAD dispatch marks its own task completed")',
  '',
  'THIS SESSION: KEEP OPEN — supervising workspace:257 ("Data·Some Title") until task #1152 ("P0: exit-status-gate Gate W misses TASK/CARD numbers") lands',
].join('\n');

test('Gate T BLOCKS a final message with "task #1152" and no nearby title', { skip: skipIfNoHook }, () => {
  const { status, stderr } = runGate(NO_TITLE_MSG);
  assert.equal(status, 2, `expected block (exit 2), got ${status}\nstderr:\n${stderr}`);
  assert.match(stderr, /Gate T: bare task\/card\/issue number/i);
});

test('Gate T PASSES the same message once a quoted title is added on that line', { skip: skipIfNoHook }, () => {
  const { status, stderr } = runGate(TITLED_MSG);
  assert.equal(status, 0, `expected pass (exit 0), got ${status}\nstderr:\n${stderr}`);
});

test('Gate T ignores ordinal prose ("Step #3") with no task keyword', { skip: skipIfNoHook }, () => {
  const { status } = runGate('Here is the plan: Step #3 handles the schema migration.');
  assert.equal(status, 0);
});

test('Gate T ignores enumeration refs ("issue #1 of 5")', { skip: skipIfNoHook }, () => {
  const { status } = runGate('Progress note: issue #1 of 5 sub-tasks is done.');
  assert.equal(status, 0);
});

test('Gate T exempts EXECUTED: lines (they quote a literal verification command)', { skip: skipIfNoHook }, () => {
  const msg = [
    'Fixed and verified.',
    '',
    'EXECUTED: gh issue view #1152 — confirmed it’s still open',
    '',
    'THIS SESSION: CLOSE ME — fix shipped and verified on main',
  ].join('\n');
  const { status } = runGate(msg);
  assert.equal(status, 0);
});

test('Gate T surfaces a title for a task that only exists under archive/ (task-store-archive.js layout)', { skip: skipIfNoHook }, () => {
  // task-store-archive.js moves (not copies) tasks completed >24h ago out of
  // ~/.claude/tasks/<slug>/<id>.json into a sibling archive/<id>.json — the
  // hook's title-hint lookup must check both, or every reference to an
  // older completed task silently loses its hint.
  const dir = mkdtempSync(path.join(tmpdir(), 'esg-taskref-archive-'));
  const archiveDir = path.join(dir, 'archive');
  try {
    mkdirSync(archiveDir, { recursive: true });
    writeFileSync(path.join(archiveDir, '9991.json'), JSON.stringify({
      id: '9991', subject: 'Archived task title for gate T lookup test',
    }));
    const { status, stderr } = runGate(
      'Follow-up needed on #9991 before closing.', { ESG_TASKS_DIR: dir });
    assert.equal(status, 2);
    assert.match(stderr, /Archived task title for gate T lookup test/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('BRO-3949: ambient hook seam env (live titles, worktree status, tasks dir) cannot leak into the gate', { skip: skipIfNoHook }, () => {
  // Each of these, inherited from the machine/parent process, changes the hook's
  // verdict: ESG_LIVE_TITLES='' makes Gate P block TITLED_MSG's DISPATCHED claim
  // (zero live workspaces), ESG_WT_STATUS fires Gate C, ESG_TASKS_DIR changes
  // Gate T's title hints. hookEnv() must strip/override all of them, which is
  // what keeps land.js's merged-tree-tests gate deterministic under a busy shared
  // machine. Mutation-checked: dropping any one override fails this test.
  const dirty = mkdtempSync(path.join(tmpdir(), 'esg-taskref-dirty-'));
  const ambient = {
    ESG_LIVE_TITLES: '',
    ESG_WT_STATUS: 'unmerged',
    ESG_WT_DETAIL: 'WORKTREE: 3 unmerged commit(s) vs main + 2 uncommitted file(s) — choose KEEP worktree',
    ESG_TASKS_DIR: dirty,
  };
  const saved = {};
  try {
    writeFileSync(path.join(dirty, '9992.json'), JSON.stringify({
      id: '9992', subject: 'AMBIENT-LEAK-MARKER title that must stay invisible',
    }));
    for (const [k, v] of Object.entries(ambient)) { saved[k] = process.env[k]; process.env[k] = v; }
    const pass = runGate(TITLED_MSG);
    assert.equal(pass.status, 0, `ambient seam env leaked into the gate (exit ${pass.status})\nstderr:\n${pass.stderr}`);
    const block = runGate('Follow-up needed on #9992 before closing.');
    assert.equal(block.status, 2);
    assert.doesNotMatch(block.stderr, /AMBIENT-LEAK-MARKER/, 'ambient ESG_TASKS_DIR leaked into the gate');
  } finally {
    for (const k of Object.keys(ambient)) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    rmSync(dirty, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-3235 class guard: a test that spawns the real gate with this process's env
// must pin ESG_LIVE_SHELLS, or it fails only when run from a cmux tab that has
// another background shell alive (Gate L counts it). The hook suites under
// ~/.claude have their own guard, tests/hermetic-gate-env/run.sh.
function spawnsGateUnpinned(source) {
  const code = source.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '');
  return /['"/]exit-status-gate\.sh['"`]/.test(code)
    && /\b(?:spawn|exec)\w*\(\s*['"`]bash\b/.test(code)
    && !/ESG_LIVE_SHELLS/.test(code);
}

test('every repo test that spawns exit-status-gate.sh pins ESG_LIVE_SHELLS', () => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const files = execFileSync('git', ['ls-files', 'scripts/*.test.mjs', 'tests/*.test.mjs'],
    { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);
  const sources = files.filter((f) => existsSync(path.join(root, f)))
    .map((f) => [f, readFileSync(path.join(root, f), 'utf8')]);
  assert.deepEqual(sources.filter(([, s]) => spawnsGateUnpinned(s)).map(([f]) => f), []);
  // No env option inherits everything; execFile and a bare process.env leak too.
  for (const call of ["spawn('bash', [H])", 'execFileSync("bash", [H], { env: process.env })']) {
    assert.ok(spawnsGateUnpinned(`const H = path.join(h, 'exit-status-gate.sh');\n${call}`), call);
  }
  // The scan must recognise the two known spawners once their pin is removed.
  const unpinned = sources.filter(([, s]) => spawnsGateUnpinned(s.replaceAll('ESG_LIVE_SHELLS', 'X'))).map(([f]) => f);
  for (const f of ['scripts/lib/exit-status-gate-taskref.test.mjs', 'scripts/tests/dispatch-claim-requires-workspace.test.mjs']) {
    assert.ok(unpinned.includes(f), `scan no longer recognises ${f}`);
  }
});
