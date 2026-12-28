// BRO-4745: Codex must run under the same guards, checklists and reach as Claude.
// These tests fail when the Codex side drifts from the Claude side.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const adapter = require('../../scripts/codex/hook-adapter.js');
const { diffSkills, renderSkills } = require('../../scripts/codex/sync-skills.js');
const { mergeToml, unmergeToml, mergeHooks } = require('../../scripts/codex/install.js');
// End-to-end runs use only the repo's hooks and a private shadow dir, so a
// developer's own ~/.claude hooks never run inside the test.
const ISOLATED_ENV = { ...process.env, CODEX_HOOK_ADAPTER_USER_SETTINGS: '/nonexistent/settings.json',
  CODEX_HOOK_ADAPTER_SHADOW_DIR: mkdtempSync(join(tmpdir(), 'codex-shadow-test-')),
  // A fresh HOME too: the repo's guard copies skip themselves when ~/.claude/hooks has the master
  // copy (BRO-4238), so on a Mac with ~/.claude the isolated run had no guard and failed locally.
  HOME: mkdtempSync(join(tmpdir(), 'codex-parity-home-')) };
const settings = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'));
const codexHooks = JSON.parse(readFileSync(join(ROOT, '.codex', 'hooks.json'), 'utf8'));

// Codex 0.160 hook events (learn.chatgpt.com/docs/hooks).
const CODEX_EVENTS = new Set(['SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'PreToolUse',
  'PermissionRequest', 'PostToolUse', 'PreCompact', 'PostCompact', 'UserPromptSubmit', 'Stop', 'Interrupt']);

test('every Claude hook event Codex supports is routed to the adapter', () => {
  for (const event of Object.keys(settings.hooks || {})) {
    if (!CODEX_EVENTS.has(event)) continue;
    const groups = codexHooks.hooks[event] || [];
    const routed = groups.some((g) => (g.hooks || []).some((h) => h.command.includes('scripts/codex/hook-adapter.js') && h.command.includes(`--event ${event}`)));
    assert.ok(routed, `.codex/hooks.json has no adapter entry for ${event}`);
  }
});

test('committed .agents/skills match the Claude sources (run scripts/codex/sync-skills.js)', () => {
  const { stale, extra } = diffSkills(ROOT);
  assert.deepEqual({ stale, extra }, { stale: [], extra: [] });
  const names = [...renderSkills(ROOT).keys()].filter((k) => k.endsWith('/SKILL.md')).map((k) => k.split('/')[0]);
  for (const must of ['ship-check', 'did-it-work', 'what-else', 'wrap-up', 'visual-qa']) assert.ok(names.includes(must), must);
});

test('interactive Codex gets the release reminder after existing hooks, never in the runner (BRO-9929)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Exercise the actual adapter without running a real bootstrap or sending a prompt.
  function start(root, source, event = 'SessionStart', command = 'echo existing-context') {
    const script = 'scripts/codex/hook-adapter.js';
    mkdirSync(join(root, 'scripts/codex'), { recursive: true });
    mkdirSync(join(root, '.claude'), { recursive: true });
    copyFileSync(join(ROOT, script), join(root, script));
    const hooks = [{ type: 'command', command }];
    writeFileSync(join(root, '.claude/settings.json'), JSON.stringify({ hooks: { [event]: [{ hooks }] } }));
    const result = spawnSync(process.execPath, [script, '--event', event], {
      cwd: root, env: ISOLATED_ENV, encoding: 'utf8', input: JSON.stringify({ source, cwd: root }),
    });
    assert.equal(result.status, 0, result.stderr);
    if (!result.stdout.trim()) return '';
    const output = JSON.parse(result.stdout);
    return output.decision || output.hookSpecificOutput.additionalContext;
  }
  for (const source of ['startup', 'resume', 'compact', 'clear', 'fork']) {
    const text = start(dir, source);
    assert.match(text, /existing-context[\s\S]*AGENTS\.md/);
    assert.match(text, /land\/<name>/);
    assert.match(text, /verify production/i);
    assert.match(text, /what changed.*still running.*owner needs to do.*nothing.*verdict/i);
    assert.match(text, /tested or live/i);
    assert.match(text, /DECISION NEEDED.*affected page.*impact.*options.*tradeoffs.*recommendation.*default/i);
    assert.match(text, /screenshot inline for each visual choice.*one reply/i);
    assert.equal(text.split('Keep owner updates').length, 2);
    assert.doesNotMatch(text, /Create PR|ignore Claude|ask the owner to/i);
  }
  assert.equal(start(dir, 'startup', 'SessionStart', 'exit 2'), 'block');
  assert.equal(start(dir, '', 'UserPromptSubmit'), 'existing-context');
  const { slotNames } = require('../../scripts/lib/codex-runner.js');
  for (const slot of [0, 1, 2, 3, 4, 10]) {
    const text = start(join(dir, 'site-1/.claude/worktrees', slotNames(slot).wt), 'startup');
    assert.doesNotMatch(text, /Interactive Codex|land\/<name>|Keep owner updates|DECISION NEEDED/);
    // Numbered slots currently run the normal hooks. Suppress only the reminder.
    assert.equal(text, slot === 0 ? '' : 'existing-context');
  }
  for (const name of ['site-1', 'codex-runner-1', '.claude/worktrees/codex-runner-preview',
    '.claude/worktrees/not-codex-runner-1', '.claude/worktrees/codex-runner-0']) {
    assert.match(start(join(dir, name), 'startup'), /Interactive Codex/);
  }
});

test('owner decisions still have context if project hooks are unavailable (BRO-10031)', () => {
  const guide = readFileSync(join(ROOT, 'AGENTS.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(guide, /outcome .*work left.*owner action.*even if none.*verdict/);
  assert.match(guide, /where, impact.*options.*recommendation.*default/);
  assert.match(guide, /each visual choice inline.*screenshot.*one reply/);
});

test('apply_patch becomes one Claude Edit/Write event per file', () => {
  const patch = '*** Begin Patch\n*** Add File: a/new.js\n+one\n+two\n*** Update File: b/old.js\n@@\n-x\n+y\n*** Delete File: c/gone.js\n*** End Patch';
  const evs = adapter.toClaudeToolEvents('apply_patch', { command: patch });
  assert.deepEqual(evs.map((e) => [e.tool_name, e.tool_input.file_path]), [['Write', 'a/new.js'], ['Edit', 'b/old.js'], ['Edit', 'c/gone.js']]);
  assert.equal(evs[0].tool_input.content, 'one\ntwo');
  assert.equal(evs[1].tool_input.new_string, 'y');
  // A move reports both the source and the destination.
  const mv = adapter.toClaudeToolEvents('apply_patch', { command: '*** Begin Patch\n*** Update File: x.js\n*** Move to: y.js\n*** End Patch' });
  assert.deepEqual(mv.map((e) => e.tool_input.file_path), ['x.js', 'y.js']);
  assert.deepEqual(adapter.toClaudeToolEvents('Bash', { command: 'ls' }), [{ tool_name: 'Bash', tool_input: { command: 'ls' } }]);
  // Relative patch paths resolve against the session cwd, as Claude's Edit/Write carry absolute paths.
  const abs = adapter.toClaudeToolEvents('apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n*** Update File: /abs/b.ts\n*** End Patch' }, '/repo/wt');
  assert.deepEqual(abs.map((e) => e.tool_input.file_path), ['/repo/wt/src/a.ts', '/abs/b.ts']);
});

test('user-level and project Claude hooks both run, identical commands once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-parity-'));
  const user = join(dir, 'user.json');
  const proj = join(dir, 'proj.json');
  writeFileSync(user, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'user-only.sh' }, { type: 'command', command: 'shared.sh' }] }] } }));
  writeFileSync(proj, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'shared.sh' }, { type: 'command', command: 'proj-only.sh' }] }] } }));
  const merged = adapter.loadSettings([user, join(dir, 'missing.json'), proj]);
  assert.deepEqual(adapter.claudeHooksFor(merged, 'Stop').map((h) => h.command), ['user-only.sh', 'shared.sh', 'proj-only.sh']);
});

test('a pending call is shown at PreToolUse but only persisted with its result', () => {
  const payload = { tool_use_id: 'c1', tool_response: 'ok' };
  const evs = [{ tool_name: 'Edit', tool_input: { file_path: '/x' } }];
  assert.deepEqual(adapter.toolRows(payload, evs, false).map((r) => r.kind), ['tool_use']);
  assert.deepEqual(adapter.toolRows(payload, evs, true).map((r) => r.kind), ['tool_use', 'tool_result']);
});

test('Claude matchers apply to the translated tool name', () => {
  assert.ok(adapter.matcherMatches('Bash|Edit|Write|NotebookEdit', 'Edit'));
  assert.ok(!adapter.matcherMatches('Bash', 'apply_patch'));
  assert.ok(adapter.matcherMatches('', 'anything'));
  assert.ok(adapter.matcherMatches('startup|clear|compact|resume', 'startup'));
  const pre = adapter.claudeHooksFor(settings, 'PreToolUse', 'Bash').map((h) => h.command);
  assert.ok(pre.some((c) => c.includes('block-resend-broadcasts.sh')));
  assert.ok(pre.some((c) => c.includes('worktree-enforce.sh')));
});

test('blocking output is recognised in every form Claude hooks use', () => {
  assert.ok(adapter.blockingOutput({ status: 2, stderr: 'no' }));
  assert.ok(adapter.blockingOutput({ status: 0, stdout: '{"decision":"block","reason":"r"}' }));
  assert.ok(adapter.blockingOutput({ status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"deny","permissionDecisionReason":"r"}}' }));
  assert.equal(adapter.blockingOutput({ status: 0, stdout: '{"systemMessage":"fyi"}' }), null);
  assert.equal(adapter.blockingOutput({ status: 1, stderr: 'crash' }), null); // non-blocking error, as in Claude
});

test('shadow transcript is Claude-shaped and time-ordered', () => {
  const lines = adapter.buildShadowLines(
    [{ ts: '2026-01-01T00:00:01Z', role: 'user', text: 'do it', id: 'm1' }, { ts: '2026-01-01T00:00:05Z', role: 'assistant', text: 'done', id: 'm2' }],
    [{ kind: 'tool_use', ts: '2026-01-01T00:00:02Z', id: 't1', name: 'Bash', input: { command: 'ls' } },
      { kind: 'tool_result', ts: '2026-01-01T00:00:03Z', id: 't1', content: 'a' }],
    'final words');
  assert.deepEqual(lines.map((l) => l.type), ['user', 'assistant', 'user', 'assistant', 'assistant']);
  assert.equal(lines[1].message.content[0].type, 'tool_use');
  assert.equal(lines[2].message.content[0].tool_use_id, 't1');
  assert.equal(lines[4].message.content[0].text, 'final words');
});

test('the adapter blocks a direct broadcast call end to end through the real Claude hook', () => {
  const host = ['api', 'resend', 'com'].join('.') + '/broad' + 'casts';
  const payload = { session_id: 'codex-parity-test', cwd: ROOT, hook_event_name: 'PreToolUse', tool_name: 'Bash',
    tool_input: { command: `echo https://${host}/x/send` }, tool_use_id: 't', transcript_path: '/nonexistent' };
  const res = spawnSync('node', [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', 'PreToolUse'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 120000, env: ISOLATED_ENV });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /BROADCAST GUARD/);
});

test('runner profile: session gates are skipped, safety guards still run', () => {
  assert.equal(adapter.isRunnerProfile('/repo/.claude/worktrees/codex-runner'), true);
  assert.equal(adapter.isRunnerProfile('/repo'), false);
  assert.equal(adapter.isRunnerProfile('/repo/.claude/worktrees/codex-harness-fixes'), false);
  assert.equal(adapter.isRunnerProfile('/elsewhere/codex-runner'), false);
  const hook = (cmd) => ({ command: `H="$R/.claude/hooks/${cmd}"; bash "$H"` });
  for (const ev of ['Stop', 'SessionStart', 'PreCompact', 'UserPromptSubmit']) assert.equal(adapter.runnerSkipsHook(ev, hook('verify-edits.sh')), true, ev);
  assert.equal(adapter.runnerSkipsHook('PreToolUse', hook('pre-push-review-gate.sh')), true);
  // What a runner attempt still gets from the real settings: every tool guard but the push/merge gates.
  const kept = adapter.claudeHooksFor(settings, 'PreToolUse', 'Bash').filter((h) => !adapter.runnerSkipsHook('PreToolUse', h)).map((h) => h.command);
  for (const g of ['block-resend-broadcasts.sh', 'worktree-enforce.sh', 'infra-plan-review-gate.sh', 'check-skill-redaction.sh']) {
    assert.ok(kept.some((c) => c.includes(g)), `${g} still runs for the runner`);
  }
  for (const g of ['pre-push-review-gate.sh', 'pre-push-visual-gate.sh', 'pre-push-land-preflight.sh', 'pre-merge-review-gate.sh']) {
    assert.ok(!kept.some((c) => c.includes(g)), `${g} skipped for the runner`);
  }
  // The default reads the adapter's own location, so it matches wherever this test runs
  // (the runner's land checks run it from the runner worktree itself).
  assert.equal(adapter.isRunnerProfile(), adapter.isRunnerProfile(ROOT));
});

test('an apply_patch the adapter cannot read is refused, not waved through', () => {
  const payload = { session_id: 'codex-parity-test', cwd: ROOT, hook_event_name: 'PreToolUse', tool_name: 'apply_patch',
    tool_input: { command: 'not a patch' }, tool_use_id: 't2', transcript_path: '/nonexistent' };
  const res = spawnSync('node', [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', 'PreToolUse'], { input: JSON.stringify(payload), encoding: 'utf8', timeout: 60000, env: ISOLATED_ENV });
  assert.equal(JSON.parse(res.stdout.trim()).hookSpecificOutput.permissionDecision, 'deny');
  // A bare-string envelope is still read.
  assert.equal(adapter.toClaudeToolEvents('apply_patch', '*** Begin Patch\n*** Add File: x.js\n+a\n*** End Patch', '/r').length, 1);
});

test('a guard that leaves a background child behind still resolves on time', async () => {
  const t0 = Date.now();
  const res = await adapter.runHook({ command: '(setsid sleep 8 &) ; exit 0' }, {}, process.env, ROOT, 3000);
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0}ms`);
  assert.equal(res.status, 0);
  const slow = await adapter.runHook({ command: 'sleep 8' }, {}, process.env, ROOT, 1000);
  assert.equal(slow.timedOut, true);
});

test('failed calls are marked is_error, as Claude marks them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-parity-'));
  const rollout = join(dir, 'rollout.jsonl');
  writeFileSync(rollout, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { id: 'exec-1', status: 'failed', exit_code: 2 } } }) + '\n');
  assert.equal(adapter.callFailed({ tool_use_id: 'exec-1', transcript_path: rollout, tool_response: 'ls: nope' }), true);
  assert.equal(adapter.callFailed({ tool_use_id: 'exec-9', transcript_path: rollout, tool_response: 'ok' }), undefined);
  assert.equal(adapter.callFailed({ tool_response: 'Exit code: 0\nOutput:\nSuccess.' }), false);
  const rows = adapter.toolRows({ tool_use_id: 'exec-1', tool_response: 'x' }, [{ tool_name: 'Bash', tool_input: {} }], true, true);
  const line = adapter.buildShadowLines([], rows, '').find((l) => l.message.content[0].type === 'tool_result');
  assert.equal(line.message.content[0].is_error, true);
  // Calls without an id still get distinct keys.
  const a = adapter.toolRows({ turn_id: 't', tool_name: 'Bash', tool_input: { command: 'a' } }, [{ tool_name: 'Bash', tool_input: {} }], false)[0].key;
  const b = adapter.toolRows({ turn_id: 't', tool_name: 'Bash', tool_input: { command: 'b' } }, [{ tool_name: 'Bash', tool_input: {} }], false)[0].key;
  assert.notEqual(a, b);
  assert.ok(adapter.blockingOutput({ status: 0, stdout: '{"hookSpecificOutput":{"permissionDecision":"ask"}}' }));
});

test('install merges into ~/.codex without clobbering hand-set values', () => {
  const repoToml = 'web_search = "live"\n\n[sandbox_workspace_write]\nnetwork_access = true\n';
  const original = '[projects."/x"]\ntrust_level = "trusted"\n';
  const fresh = mergeToml(original, repoToml);
  assert.match(fresh.text, /^web_search = "live" # bro-4745[^\n]*\n/);
  assert.match(fresh.text, /\[sandbox_workspace_write\] # bro-4745[^\n]*\nnetwork_access = true # bro-4745/);
  assert.equal(mergeToml(fresh.text, repoToml).text, fresh.text); // idempotent
  assert.equal(unmergeToml(fresh.text), original); // uninstall takes back exactly what was added
  // An existing table, with a trailing comment and indentation, gets the key, not a second header.
  const commented = mergeToml('web_search = "live"\n  [sandbox_workspace_write] # mine\nwritable_roots = []\n', repoToml);
  assert.equal(commented.text.match(/\[sandbox_workspace_write\]/g).length, 1);
  assert.match(commented.text, /# mine\nnetwork_access = true # bro-4745/);
  assert.equal(unmergeToml(commented.text), 'web_search = "live"\n  [sandbox_workspace_write] # mine\nwritable_roots = []\n');
  const handSet = mergeToml('web_search = "cached"\n', repoToml);
  assert.equal(handSet.conflicts.length, 1);
  assert.match(handSet.text, /web_search = "cached"/);
  // A table set inline or with dotted keys is left alone (adding [t] would break the file).
  for (const home of ['sandbox_workspace_write.network_access = false\n', 'sandbox_workspace_write = { network_access = false }\n']) {
    const r = mergeToml(home, repoToml);
    assert.ok(!r.text.includes('[sandbox_workspace_write]'), home);
    assert.ok(r.conflicts.some((c) => c.startsWith('[sandbox_workspace_write]')), home);
  }
  const merged = mergeHooks({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'mine.sh' }] }] } }, codexHooks);
  assert.ok(merged.hooks.Stop.some((g) => g.hooks.some((h) => h.command === 'mine.sh')));
  assert.equal(JSON.stringify(mergeHooks(merged, codexHooks)), JSON.stringify(merged)); // re-install replaces ours only
});

// BRO-7636: the unattended runner skips the push gates, so each one needs a named replacement, and a
// UI diff must not be able to reach a land/ push. These fail when the fix is reverted.
const runnerSrc = readFileSync(join(ROOT, 'scripts/codex/daily-runner.js'), 'utf8');
const runnerLib = require('../../scripts/lib/codex-runner.js');

test('the unattended runner preview flags protected files and visual changes in the same submission', () => {
  const { classify, describe } = require('../../scripts/codex/review-paths.js');
  const result = classify([
    '.github/workflows/report.yml', '.github/actions/café/action.yml',
    'scripts/lib/codex-trust-ladder.js', 'src/app/show/[slug]/page.tsx', 'scripts/util.js',
  ]);
  assert.deepEqual(result, { total: 5, protected: 3, visual: 1 });
  const note = describe(result);
  assert.match(note, /maintainer/);
  assert.match(note, /visual-qa/);
  assert.doesNotMatch(note, /report\.yml|café|page\.tsx/);
});

test('the PR preview checks both sides of renames, untracked files and staged edits without quoting names', () => {
  const { changedFiles, classify } = require('../../scripts/codex/review-paths.js');
  const commands = [];
  const files = changedFiles(null, args => {
    commands.push(args);
    if (args.includes('--unmerged')) return '';
    if (args.includes('--others')) return 'src/app/é x.tsx\0new\nfile.mjs\0';
    assert.ok(args.includes('--no-renames') && args.includes('-z'));
    return args.includes('--cached') ? '.github/workflows/a.yml\0moved.yml\0' : 'moved.yml\0';
  });
  assert.deepEqual(classify(files), { total: 4, protected: 1, visual: 1 });
  assert.ok(commands.some(args => args.includes('--others') && args.includes('--exclude-standard') && args.includes('-z')));
});

test('the PR preview compares committed changes from the merge base and fails closed if unavailable', () => {
  const { changedFiles } = require('../../scripts/codex/review-paths.js');
  const head = '1'.repeat(40), common = '2'.repeat(40);
  let compared = false;
  changedFiles('origin/main', args => {
    if (args[0] === 'rev-parse') return head + '\n';
    if (args[0] === 'merge-base') {
      assert.ok(args.includes('HEAD') && args.includes(head));
      return common + '\n';
    }
    if (args.includes('--cached')) compared = args.includes(common);
    return '';
  });
  assert.ok(compared);
  assert.throws(() => changedFiles('origin/main', () => ''));
  assert.throws(() => changedFiles(null, () => { throw new Error('git unavailable'); }));
  assert.throws(() => changedFiles(null, args => args.includes('--unmerged') ? 'conflicted\0' : ''));
});

test('a clear path preview still calls for review and an empty checkout has nothing to submit', () => {
  const { classify, describe } = require('../../scripts/codex/review-paths.js');
  const result = classify(['scripts/lib/a.js', 'tests/unit/synthetic.test.mjs']);
  assert.deepEqual(result, { total: 2, protected: 0, visual: 0 });
  assert.match(describe(result), /review|other checks/i);
  assert.match(describe(classify([])), /no changes/i);
});

test('every Claude hook the runner skips names a replacement that exists in the runner', () => {
  assert.deepEqual([...adapter.RUNNER_SKIPPED_TOOL_HOOKS].sort(), Object.keys(adapter.RUNNER_HOOK_REPLACEMENTS).sort());
  for (const [hook, sym] of Object.entries(adapter.RUNNER_HOOK_REPLACEMENTS)) {
    assert.ok(new RegExp(`\\b${sym}\\b`).test(runnerSrc), `${hook}: replacement ${sym} not found in daily-runner.js`);
  }
});

test('a UI diff is held, a data or script diff is not, and the runner holds no UI regex of its own', () => {
  const held = runnerLib.uiApprovalBlock(['src/components/BrowseListClient.tsx', 'data/shows.json']);
  assert.deepEqual(held.files, ['src/components/BrowseListClient.tsx']);
  assert.match(held.note, /visual-approval\.js request/);
  assert.match(runnerLib.uiApprovalBlock(['src/app/globals.css'], { pr: true }).note, /\/visual-qa/);
  assert.ok(runnerLib.uiApprovalBlock(['tailwind.config.js']));
  assert.equal(runnerLib.uiApprovalBlock(['scripts/a.js', 'data/shows.json', 'src/lib/scoring.ts']), null);
  // Reuses autonomous-checks.js isUiDiff: no third copy of the UI path regex.
  assert.ok(!/tsx\|jsx/.test(readFileSync(join(ROOT, 'scripts/lib/codex-runner.js'), 'utf8')));
  assert.ok(!/tsx\|jsx/.test(runnerSrc));
  assert.equal(runnerLib.classifyBounce({ uiApproval: true }), 'ui-approval');
});

test('every land/ push in the runner is preceded by landPreflight, which holds UI diffs before the sandbox', () => {
  const pushes = runnerSrc.match(/HEAD:refs\/heads\/\$\{ref\}/g) || [];
  const gates = runnerSrc.match(/await landPreflight\(ref\)/g) || [];
  assert.ok(pushes.length >= 2);
  assert.equal(gates.length, pushes.length, 'a land push without a landPreflight call');
  const body = runnerSrc.slice(runnerSrc.indexOf('async function landPreflight'));
  assert.ok(body.indexOf('R.uiApprovalBlock') > 0 && body.indexOf('R.uiApprovalBlock') < body.indexOf('requireSandbox()'));
  // The card loop and the PR path hold UI diffs before spending the review.
  // BRO-9942: the card loop's hold check is heldChange (UI and automation holds), which asks the same uiApprovalBlock.
  assert.ok(runnerSrc.indexOf('(held = heldChange(id))') > 0 && runnerSrc.lastIndexOf('(held = heldChange(id))') < runnerSrc.indexOf('runCheck(card, body, report'));
  assert.match(runnerSrc, /function heldChange\(id\) \{\n  const names = changedNames\(\);\n  const ui = R\.uiApprovalBlock\(names, \{ holdRef: UH\.uiHoldRef\(id\) \}\);/);
  assert.ok(runnerSrc.indexOf('uiHold({ pr: true })') < runnerSrc.indexOf("runCheck(card, body, note"));
});

test('src/ diffs run the site build before the Claude check, in card and PR mode', () => {
  assert.equal(runnerLib.siteBuildNeeded(['src/lib/a.ts']), true);
  assert.equal(runnerLib.siteBuildNeeded(['scripts/a.js', 'data/x.json']), false);
  assert.match(runnerLib.buildFailureNote('boom'), /npm run build/);
  const first = runnerSrc.indexOf('siteBuildFailure()');
  assert.ok(first > 0 && runnerSrc.split('throwIfDisk(siteBuildFailure()').length - 1 === 3, 'card loop (twice) and PR path');
  assert.ok(runnerSrc.indexOf('buildFail = throwIfDisk(siteBuildFailure()') < runnerSrc.indexOf('runCheck(card, body, report'));
  assert.ok(runnerSrc.lastIndexOf('siteBuildFailure()') < runnerSrc.indexOf("runCheck(card, body, note"));
  assert.match(runnerSrc, /BUILD_ENV/); // the Sanity vars /blog needs
  // Under the land mutex and judged against fresh main, so an OOM or a red main is not charged to Codex.
  const fn = runnerSrc.slice(runnerSrc.indexOf('function siteBuildFailure'));
  assert.ok(fn.slice(0, 700).includes('withLandMutex') && fn.slice(0, 700).includes('buildIn(BASE_WT)'));
});

test('both prompts carry the rule-21 learning step', () => {
  const run = readFileSync(join(ROOT, 'scripts/codex/runner-prompt.md'), 'utf8');
  const chk = readFileSync(join(ROOT, 'scripts/codex/check-prompt.md'), 'utf8');
  for (const [name, txt] of [['runner-prompt', run], ['check-prompt', chk]]) assert.match(txt, /RULE21/, name);
  assert.match(run, /whole repo/);
  assert.match(run, /CLASS-GUARD/);
  assert.match(run, /fails with your fix reverted/);
  assert.match(chk, /class guard/);
  assert.match(chk, /SHIP-WITH-FIXES/);
});

// BRO-7639: a held UI change is handed to the Claude worker (marker -> pick.uiHold) and its ref is swept.
const uiHoldLib = require('../../scripts/lib/codex-ui-hold.js');

test('a UI-held card gets the CODEX-UI-HOLD hand-off line that the worker picker reads back', () => {
  const ref = uiHoldLib.uiHoldRef('BRO-123');
  assert.equal(ref, 'codex-ui-hold/bro-123');
  const why = runnerLib.uiApprovalBlock(['src/components/BrowseListClient.tsx'], { holdRef: ref }).note;
  const body = runnerLib.bounceTodoNote({ bounceClass: runnerLib.classifyBounce({ uiApproval: true }), holdRef: ref, why, summary: 'findings' });
  // Still a Codex bounce of class ui-approval, so Codex does not take it again.
  assert.ok(runnerLib.isCodexBounce(body));
  assert.equal(runnerLib.bounceClassOf(body), 'ui-approval');
  const nowIso = '2026-11-25T12:00:00Z';
  const hold = uiHoldLib.uiHoldFromComments([{ body: 'unrelated comment', createdAt: nowIso }, { body, createdAt: nowIso }]);
  assert.equal(hold.ref, ref);
  assert.match(hold.instructions, /git fetch origin codex-ui-hold\/bro-123/);
  assert.match(hold.instructions, /\/visual-qa/);
  assert.match(hold.instructions, /visual-approval\.js request/);
  // No ref pushed (or not a UI hold): no marker, so the picker reports no uiHold.
  const plain = runnerLib.bounceTodoNote({ bounceClass: 'codex-miss', holdRef: null, why: 'x', summary: 'y' });
  assert.equal(uiHoldLib.uiHoldFromComments([{ body: plain, createdAt: nowIso }]), null);
  assert.equal(uiHoldLib.uiHoldFromComments(undefined), null);
  // A pre-marker note names the ref only in prose (the BRO-7636 wording): still found.
  assert.equal(uiHoldLib.uiHoldFromComments([{ body: "Codex's commit is on the ref codex-ui-hold/bro-7560 (git fetch origin codex-ui-hold/bro-7560).", createdAt: nowIso }]).ref, 'codex-ui-hold/bro-7560');
  // The runner writes this note on the Todo bounce and the picker prints the marker.
  assert.match(runnerSrc, /R\.bounceTodoNote\(\{ bounceClass, holdRef: uiHeldRef/);
  assert.match(readFileSync(join(ROOT, 'scripts/cloud-worker-pick.js'), 'utf8'), /uiHoldFromComments\(pick\.comments/);
  // --pr mode: the PR comment carries the same instruction.
  assert.match(runnerLib.uiApprovalBlock(['src/app/globals.css'], { pr: true }).note, /gh pr checkout[\s\S]*visual-approval\.js request/);
});

test('stale or Done codex-ui-hold refs are swept, fresh and in-use ones are kept', () => {
  const now = Date.parse('2026-11-25T12:00:00Z');
  const daysAgo = (d) => new Date(now - d * 86400000).toISOString();
  const decide = (p) => uiHoldLib.decideUiHoldRefPrune({ now, ...p });
  assert.deepEqual(decide({ tipCommittedAt: daysAgo(3), cardStateType: 'completed' }), { prune: true, reason: 'ui-hold-card-done' });
  assert.equal(decide({ tipCommittedAt: daysAgo(3), cardStateType: 'canceled' }).prune, true);
  assert.equal(decide({ tipCommittedAt: daysAgo(uiHoldLib.UI_HOLD_MAX_AGE_DAYS + 1), cardStateType: 'unstarted' }).reason, 'ui-hold-stale');
  assert.equal(decide({ tipCommittedAt: daysAgo(uiHoldLib.UI_HOLD_MAX_AGE_DAYS + 1), cardStateType: null, cardLookupFailed: true }).reason, 'card-unreadable');
  assert.ok(require('../../scripts/lib/cloud-worker-pick.js').landRefCardNumber('land/bro-7639-x') === 7639);
  assert.match(readFileSync(join(ROOT, 'scripts/prune-stale-land-refs.js'), 'utf8'), /replace\(\/\^codex-ui-hold/);
  // Kept: fresh, card still open, a worker on it, or the date unreadable.
  assert.equal(decide({ tipCommittedAt: daysAgo(0.2), cardStateType: 'completed' }).reason, 'too-young');
  assert.equal(decide({ tipCommittedAt: daysAgo(5), cardStateType: 'unstarted' }).reason, 'ui-hold-recent');
  assert.equal(decide({ tipCommittedAt: daysAgo(5), cardStateType: 'completed', cardLookupFailed: true }).reason, 'card-unreadable');
  assert.equal(decide({ tipCommittedAt: daysAgo(uiHoldLib.UI_HOLD_MAX_AGE_DAYS + 1), cardStateType: 'started' }).reason, 'ui-hold-card-in-progress');
  assert.equal(decide({ tipCommittedAt: null }).reason, 'tip-date-unreadable');
  // The daily land-ref prune is the sweeper: it lists codex-ui-hold refs and decides them with this function.
  const pruneSrc = readFileSync(join(ROOT, 'scripts/prune-stale-land-refs.js'), 'utf8');
  assert.match(pruneSrc, /matching-refs\/heads\/\$\{UI_HOLD_PREFIX/);
  assert.match(pruneSrc, /decideUiHoldRefPrune\(/);
});

// Run the real adapter against synthetic events. No command from the payload is executed.
test('only explicitly mandatory hook failures refuse the tool and redact partial output', async () => {
  const strict = { onFailure: 'block' };
  for (const failure of [
    { status: 1, stdout: '{"systemMessage":"partial"}', stderr: 'private' },
    { status: null, stderr: 'private' },
    { status: null, timedOut: true, stdout: 'partial' },
    await adapter.runHook({ command: 'true' }, {}, {}, '/nonexistent/codex-missing-cwd', 1000),
  ]) {
    assert.equal(adapter.blockingOutput(failure, {}), null);
    const refusal = adapter.blockingOutput(failure, strict);
    assert.ok(refusal?.reason);
    assert.doesNotMatch(refusal.reason, /private|partial|ENOENT|spawn/);
  }
  assert.equal(adapter.blockingOutput({ status: 0, stdout: 'ok' }, strict), null);
  assert.equal(adapter.blockingOutput({ status: 2, stderr: 'denied' }, strict).reason, 'denied');
  assert.equal(adapter.blockingOutput({ status: 2, stderr: 'denied' }, {}).reason, 'denied');
  assert.doesNotMatch(adapter.blockingOutput({ status: 2, timedOut: true, stdout: 'partial' }, strict).reason, /partial/);
  assert.equal(adapter.blockingOutput({ status: 0, stdout: '{"decision":"block","reason":"stop"}' }, strict).reason, 'stop');
  const timed = await adapter.runHook({ command: 'echo private; sleep 8' }, {}, { PATH: process.env.PATH }, ROOT, 1000);
  assert.equal(timed.timedOut, true);
  assert.equal(timed.status, null);
  assert.match(adapter.blockingOutput(timed, strict).reason, /timed out/);
});

test('identical hooks keep the mandatory policy and shortest timeout in either settings order', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'guard-merge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = [join(dir, 'user'), join(dir, 'project')];
  const def = (matcher, meta) => ({ matcher, hooks: [{ type: 'command', command: 'true', ...meta }] });
  for (const [user, project, expected] of [
    [{}, { onFailure: 'block', timeout: 120 }, 60],
    [{ timeout: 10 }, { onFailure: 'block', timeout: 20 }, 10],
    [{ timeout: 90 }, { onFailure: 'block', timeout: 40 }, 40],
  ]) {
    for (const [i, meta] of [user, project].entries()) {
      writeFileSync(paths[i], JSON.stringify({ hooks: {
        PreToolUse: [def('Edit', meta), def('Read', {})], PostToolUse: [def('Edit', {})],
      } }));
    }
    for (const order of [paths, [...paths].reverse()]) {
      const settings = adapter.loadSettings(order);
      const hooks = adapter.claudeHooksFor(settings, 'PreToolUse', 'Edit');
      assert.equal(hooks.length, 1);
      assert.equal(hooks[0].onFailure, 'block');
      assert.equal(hooks[0].timeout, expected);
      assert.equal(adapter.claudeHooksFor(settings, 'PreToolUse', 'Read')[0].onFailure, undefined);
      assert.equal(adapter.claudeHooksFor(settings, 'PostToolUse', 'Edit')[0].onFailure, undefined);
    }
  }
});

test('both profiles enforce the project GitHub failure policy even with an advisory user copy', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const root of [dir, join(dir, '.claude/worktrees/codex-runner')]) {
    const file = join(root, 'scripts/codex/hook-adapter.js');
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(ROOT, 'scripts/codex/hook-adapter.js'), file);
    mkdirSync(join(root, '.claude'), { recursive: true });
    const user = join(root, 'user.json');
    const matcher = 'mcp__github__create_or_update_file';
    const write = (target, hooks) => writeFileSync(target, JSON.stringify({ hooks: { PreToolUse: [{ matcher, hooks }] } }));
    const hook = { type: 'command', command: 'printf x >> called; echo private >&2; exit 1' };
    write(user, [{ type: 'command', command: 'exit 1' }, hook]);
    write(join(root, '.claude/settings.json'), [{ ...hook, onFailure: 'block', timeout: 60 }]);
    const payload = { cwd: root, tool_name: 'mcp__codex_apps__github_update_file', tool_input: { repository_full_name: 'org/repo' } };
    const res = spawnSync(process.execPath, [file, '--event', 'PreToolUse'], {
      cwd: root, input: JSON.stringify(payload), encoding: 'utf8', timeout: 5000,
      env: { PATH: process.env.PATH, CODEX_HOOK_ADAPTER_USER_SETTINGS: user, CODEX_HOOK_ADAPTER_SHADOW_DIR: root },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(readFileSync(join(root, 'called'), 'utf8'), 'x');
    assert.doesNotMatch(res.stdout + res.stderr, /private/);
    assert.equal(JSON.parse(res.stdout).hookSpecificOutput?.permissionDecision, 'deny');
  }
});

function preTool(tool_name, tool_input, env = {}) {
  const payload = { session_id: 'codex-parity', cwd: ROOT, hook_event_name: 'PreToolUse',
    tool_name, tool_input, transcript_path: '/nonexistent' };
  const res = spawnSync(process.execPath, [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', 'PreToolUse'], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 30000,
    env: { ...ISOLATED_ENV, LAND_ENFORCE_OFF: '', PR_GUARD_OFF: '', ...env },
  });
  assert.equal(res.status, 0, res.stderr);
  return JSON.parse(res.stdout.trim() || '{}').hookSpecificOutput || {};
}

test('Codex GitHub connector writes reach the same main and PR guard as Claude', () => {
  const call = (op, fields) => preTool('mcp__codex_apps__github_' + op, {
    repository_full_name: 'ThomasPryor/Broadwayscore', ...fields,
  });
  for (const [op, fields] of [
    ['create_file', {}], ['update_file', { branch: null }], ['delete_file', { branch: 'main' }],
    ['update_ref', { branch_name: 'refs/heads/main' }], ['create_branch', { branch_name: 'main' }],
    ['enable_auto_merge', {}], ['create_pull_request', {}], ['merge_pull_request', {}],
    ['enable_pr_auto_merge', {}], ['create_or_update_file', {}], ['push_files', { branch: 'main' }],
  ]) {
    const out = call(op, fields);
    assert.equal(out.permissionDecision, 'deny', op);
    assert.match(out.permissionDecisionReason, /BRO-(4238|5915)/, op);
  }
  assert.equal(call('update_file', { branch: 'feature/test', path: 'README.md' }).permissionDecision, undefined);
  assert.equal(call('delete_file', { repository_full_name: 'other/Broadwayscore' }).permissionDecision, undefined);
  assert.equal(call('get_file', {}).permissionDecision, undefined);
  assert.equal(call('create_branch', { branch_name: '   ' }).permissionDecision, 'deny');
  for (const repository_full_name of ['Broadwayscore', '/repo', 'org/repo/extra', '', ['org/repo'], null]) {
    assert.equal(call('update_ref', { repository_full_name, branch_name: 'main' }).permissionDecision, 'deny');
  }
  assert.equal(call('update_ref', { branch_name: 'refs/heads/land/bro-123-example' }).permissionDecision, undefined);
  const input = Object.freeze({ repository_full_name: 'org/repo', branch: 'topic', content: 'keep', path: 'test.md' });
  const [translated] = adapter.toClaudeToolEvents('mcp__codex_apps__github_update_file', input);
  assert.deepEqual(translated.tool_input, { ...input, owner: 'org', repo: 'repo' });
  assert.equal(adapter.toClaudeToolEvents('mcp__codex_apps__github_fetch_file', input)[0].tool_input, input);
});

test('native guards still see connector, image and agent calls once alongside Claude guards', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-native-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const user = join(dir, 'settings.json');
  const log = join(dir, 'seen');
  const calls = [
    ['mcp__codex_apps__github_update_file', { repository_full_name: 'ThomasPryor/Broadwayscore', branch: 'land/bro-1-check' }, 'mcp__github__create_or_update_file'],
    ['view_image', { path: 'sheet.png' }, 'Read'],
    ['spawn_agent', { message: 'review' }, 'Agent'],
  ];
  const match = calls.map(c => c[0]).join('|');
  const translated = calls.map(c => c[2]).join('|');
  for (const event of ['PreToolUse', 'PostToolUse']) {
    const hooks = [match, '*', match + '|' + translated, translated].map((matcher, i) => ({ matcher, hooks: [{
      type: 'command', command: `jq -c '[${i},.tool_name,.tool_input]' >> "$SEEN"` + (i === 0 ? '; exit 2' : ''),
    }] }));
    writeFileSync(user, JSON.stringify({ hooks: { [event]: hooks } }));
    for (const [name, input, mapped] of calls) {
      writeFileSync(log, '');
      const result = spawnSync(process.execPath, [join(ROOT, 'scripts/codex/hook-adapter.js'), '--event', event], {
        input: JSON.stringify({ cwd: dir, session_id: 'native', tool_name: name, tool_input: input }),
        env: { ...ISOLATED_ENV, SEEN: log, CODEX_HOOK_ADAPTER_USER_SETTINGS: user, CODEX_HOOK_ADAPTER_SHADOW_DIR: dir },
        encoding: 'utf8', timeout: 15000,
      });
      assert.equal(result.status, 0, result.stderr);
      const lines = readFileSync(log, 'utf8').trim().split('\n').map(x => JSON.parse(x)).sort((a, b) => a[0] - b[0]);
      assert.deepEqual(lines.map(line => line[0]), [0, 1, 2, 3]);
      assert.deepEqual(lines[0], [0, name, input]);
      assert.equal(lines[3][1], mapped);
      const out = JSON.parse(result.stdout);
      if (event === 'PreToolUse') assert.equal(out.hookSpecificOutput.permissionDecision, 'deny');
      else assert.equal(out.decision, 'block');
    }
  }
});

test('interactive and runner calls stay refused when the mandatory guard cannot be loaded', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-missing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const root of [dir, join(dir, '.claude/worktrees/codex-runner')]) {
    const file = join(root, 'scripts/codex/hook-adapter.js');
    mkdirSync(dirname(file), { recursive: true });
    copyFileSync(join(ROOT, 'scripts/codex/hook-adapter.js'), file);
    mkdirSync(join(root, '.claude'), { recursive: true });
    const config = join(root, '.claude/settings.json');
    const payload = JSON.stringify({ cwd: root, tool_name: 'mcp__codex_apps__github_update_ref',
      tool_input: { repository_full_name: 'ThomasPryor/Broadwayscore', branch_name: 'main' } });
    const denied = input => {
      const r = spawnSync(process.execPath, [file, '--event', 'PreToolUse'], { input, cwd: root, env: ISOLATED_ENV, encoding: 'utf8', timeout: 5000 });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, 'deny');
    };
    denied(payload);
    for (const text of ['{', '{}', '{"hooks":{}}', '{"hooks":[]}', '{"hooks":{"PreToolUse":true}}', JSON.stringify(settings)]) {
      writeFileSync(config, text);
      denied(payload);
    }
    denied('{');
    denied('{}');
  }
});

test('Stop refuses an unusable evidence directory and a missing settings file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-stop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'scripts/codex/hook-adapter.js');
  mkdirSync(dirname(file), { recursive: true });
  copyFileSync(join(ROOT, 'scripts/codex/hook-adapter.js'), file);
  mkdirSync(join(dir, '.claude'));
  function call(event) {
    const r = spawnSync(process.execPath, [file, '--event', event], { cwd: dir, encoding: 'utf8', timeout: 5000,
      input: JSON.stringify({ cwd: dir, tool_name: 'view_image', tool_input: { path: 'example.png' } }),
      env: { ...ISOLATED_ENV, CODEX_HOOK_ADAPTER_SHADOW_DIR: file } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).decision, 'block');
  }
  call('PostToolUse');
  call('Stop');
  writeFileSync(join(dir, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
  call('Stop');
});

test('SessionStart never installs global hooks and leaves explicit checks and standalone installation intact', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'codex-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const install = (event, ...args) => spawnSync(process.execPath, [join(ROOT, 'scripts/codex/install.js'), ...args], {
    env: { ...ISOLATED_ENV, CODEX_HOME: home, CODEX_HOOK_ADAPTER: '1', CODEX_HOOK_EVENT: event },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(install('SessionStart').status, 0);
  assert.equal(install('SessionStart', '--verbose').status, 0);
  assert.equal(install('SessionStart', '--uninstall').status, 0);
  assert.deepEqual(readdirSync(home), []);
  assert.equal(install('SessionStart', '--check').status, 1);
  assert.equal(install('').status, 0);
  assert.deepEqual(readdirSync(home).sort(), ['config.toml', 'hooks.json']);
  assert.equal(install('SessionStart', '--check').status, 0);
  assert.equal(install('').status, 0);
  assert.equal(install('', '--check').status, 0);
});

test('the CLI probe distinguishes file presence, trust, disabling, collisions and stale configuration', () => {
  const { evaluate } = require('../../scripts/codex/verify-runtime.js');
  const group = codexHooks.hooks.PreToolUse[0];
  const expected = { hooks: { PreToolUse: [group] } };
  const trusted = { command: group.hooks[0].command, eventName: 'preToolUse', handlerType: 'command',
    matcher: '*', enabled: true, async: false, trustStatus: 'trusted', timeoutSec: group.hooks[0].timeout };
  const skill = { name: 'ship-check', enabled: true, scope: 'repo', path: join(ROOT,'.agents/skills/ship-check/SKILL.md') };
  const config = { web_search: 'live', sandbox_workspace_write: { network_access: true } };
  const inspect = (hooks, s = skill, c = config) => evaluate({ hooks: { hooks, errors: [] },
    skills: { skills: [s], errors: [] }, config: c }, expected, [skill.name], ROOT);
  assert.deepEqual(inspect([trusted]), []);
  assert.deepEqual(inspect([{ ...trusted, trustStatus: 'managed' }]), []);
  for (const changed of [{ trustStatus: 'untrusted' }, { trustStatus: 'modified' }, { enabled: false },
    { command: 'echo other' }, { matcher: 'Bash' }, { async: true }, { timeoutSec: 1 }]) assert.ok(inspect([{ ...trusted, ...changed }]).length);
  assert.ok(inspect([]).length);
  assert.ok(inspect([trusted, trusted]).length);
  assert.deepEqual(inspect([trusted, { ...trusted, matcher: 'Read' }]), []);
  assert.ok(inspect([trusted], { ...skill, scope: 'user' }).length);
  assert.equal(inspect([trusted], skill, {}).length, 2);
  assert.match(evaluate({}, expected, [], ROOT)[0], /incompatible/);
  assert.match(evaluate({ hooks: { hooks: [] }, skills: {}, config }, expected, [], ROOT)[0], /incompatible/);
});

test('iOS can see actual contact sheet reads and reviewer launches in the shadow transcript', () => {
  assert.deepEqual(adapter.toClaudeToolEvents('view_image', { path: 'sheet.png' }, '/work'),
    [{ tool_name: 'Read', tool_input: { file_path: '/work/sheet.png' } }]);
  assert.deepEqual(adapter.toClaudeToolEvents('spawn_agent', { message: 'review', agent_type: 'reviewer' }),
    [{ tool_name: 'Agent', tool_input: { prompt: 'review', subagent_type: 'reviewer' } }]);
  assert.equal(adapter.toClaudeToolEvents('spawn_agent', {})[0].tool_name, 'spawn_agent');
  assert.equal(adapter.toClaudeToolEvents('spawn_agent', { message: 'review' })[0].tool_input.subagent_type, 'general-purpose');
});

// BRO-10027. The adapter decides "runner profile" from its own location (isRunnerProfile), and the
// Codex runner's land checks run this file from .claude/worktrees/codex-runner. Spawned straight
// from ROOT, this test took the runner branch there (no debug line) and failed, which turned back
// six unrelated cards in one day. So it reaches the adapter through a path of each shape, and
// asserts what each shape must do. tests/unit/codex-recurring-rejections.test.mjs pins the class.
test('a Codex prompt does not go to the Claude owner-message spool or debug log', (t) => {
  const shapes = mkdtempSync(join(tmpdir(), 'codex-prompt-shapes-'));
  t.after(() => rmSync(shapes, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  mkdirSync(join(shapes, '.claude', 'worktrees'), { recursive: true });
  const roots = { session: join(shapes, 'session'), runner: join(shapes, '.claude', 'worktrees', 'codex-runner') };
  for (const root of Object.values(roots)) symlinkSync(ROOT, root, 'dir');
  const prompt = (root) => {
    const spool = mkdtempSync(join(tmpdir(), 'codex-prompt-'));
    t.after(() => rmSync(spool, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
    const log = join(spool, 'debug');
    // --preserve-symlinks(-main): the adapter must see the path it was started from, as Codex starts it.
    const res = spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', join(root, 'scripts/codex/hook-adapter.js'), '--event', 'UserPromptSubmit'], {
      input: JSON.stringify({ session_id: 'example', prompt: 'Please review the season page.', cwd: ROOT }),
      env: { ...ISOLATED_ENV, OWNER_VOICE_SPOOL_DIR: spool, OWNER_VOICE_DISABLED: '', OWNER_VOICE_NO_SINK: '1', CODEX_HOOK_ADAPTER_LOG: log },
      encoding: 'utf8', timeout: 30000,
    });
    assert.equal(res.status, 0, res.stderr);
    return { spool, log };
  };
  const session = prompt(roots.session);
  assert.deepEqual(readdirSync(session.spool), ['debug']);
  assert.deepEqual(JSON.parse(readFileSync(session.log, 'utf8')), { hook_event_name: 'UserPromptSubmit' });
  // A runner attempt: nothing runs for a prompt, so nothing is written at all.
  assert.deepEqual(readdirSync(prompt(roots.runner).spool), []);
});

// BRO-10040. Check what the real command receives after settings merge.
// A stale variable from the launching shell must never decide this.
test('only an identified interactive Stop runs the extra owner checks', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'owner-stop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const command = settings.hooks.Stop[0].hooks[0].command;
  assert.match(command, /\.claude\/hooks\/verify-edits\.sh/);
  const user = join(dir, 'user.json');
  const observer = { type: 'command', command: 'printf "%s" "$BSC_CODEX_OWNER_STOP" > other' };
  // The duplicate has to receive the right flag even when the user copy wins.
  const hooks = [{ type: 'command', command }];
  function run(name, expected, { event = 'Stop', data = {}, inherited = '1', real = false, wildcard = false } = {}) {
    const root = join(dir, name);
    const script = 'scripts/codex/hook-adapter.js';
    // A user group with a different selector is a separate command object.
    const group = { matcher: wildcard ? '*' : '', hooks: [observer, ...hooks] };
    writeFileSync(user, JSON.stringify({ hooks: { Stop: [group] } }));
    const guard = '.claude/hooks/verify-edits.sh';
    mkdirSync(join(root, 'scripts/codex'), { recursive: true });
    mkdirSync(join(root, '.claude/hooks'), { recursive: true });
    symlinkSync(join(ROOT, script), join(root, script), 'file');
    writeFileSync(join(root, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks }] } }));
    if (real) {
      copyFileSync(join(ROOT, guard), join(root, guard));
      mkdirSync(join(root, 'scripts/lib'));
      for (const f of ['owner-steps-stop.mjs', 'owner-steps.js', 'card-close-ask.js', 'is-main-module.mjs']) {
        copyFileSync(join(ROOT, 'scripts/lib', f), join(root, 'scripts/lib', f));
      }
    } else writeFileSync(join(root, guard), 'printf "%s" "$BSC_CODEX_OWNER_STOP" >> seen\n');
    const env = {
      PATH: process.env.PATH, HOME: dir, TMPDIR: dir, BSC_CODEX_OWNER_STOP: inherited,
      CODEX_HOOK_ADAPTER_USER_SETTINGS: user, CODEX_HOOK_ADAPTER_SHADOW_DIR: join(dir, 'shadow'),
    };
    const input = JSON.stringify({ hook_event_name: 'Stop', cwd: root, session_id: 'read_only-1',
      last_assistant_message: 'You need to: move the Linear card to Done.', ...data });
    const res = spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', join(root, script), ...(event ? ['--event', event] : [])],
      { cwd: root, env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(res.status, 0, res.stderr);
    if (expected === null) {
      assert.equal(res.stdout, '');
      assert.ok(!readdirSync(root).some((f) => ['other', 'seen'].includes(f)));
      return;
    }
    assert.equal(readFileSync(join(root, 'other'), 'utf8'), '0');
    if (real) {
      const result = JSON.parse(res.stdout || '{}');
      assert.equal(result.decision, 'block');
      assert.match(result.reason, /VE:OWNERSTEPS/);
    } else assert.equal(readFileSync(join(root, 'seen'), 'utf8').split('').sort().join(''), expected, name);
  }
  run('interactive', '1', { inherited: '0' });
  run('actual', '1', { real: true });
  run('different-selectors', '01', { wildcard: true });
  run('fallback', '0', { event: '' });
  run('mismatch', '0', { data: { hook_event_name: 'PreCompact' } });
  for (const [i, session_id] of [undefined, '', false, 'a/b', 'a'.repeat(129)].entries()) {
    run('invalid-' + i, '0', { data: { session_id, BSC_CODEX_OWNER_STOP: '1' } });
  }
  run('.claude/worktrees/codex-runner-2', '0');
  run('.claude/worktrees/codex-runner', null);
});

test('Codex recap trusts the source of each part, never the words the owner pasted', async (t) => {
  const { walkTranscript } = await import('../../scripts/lib/transcript-scan.mjs');
  const { sessionRecapDecision, ownerMessageCount } = await import('../../scripts/lib/session-recap-stop.mjs');
  const root = mkdtempSync(join(tmpdir(), 'recap-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = 'scripts/codex/hook-adapter.js';
  mkdirSync(join(root, 'scripts/codex'), { recursive: true });
  mkdirSync(join(root, '.claude'));
  symlinkSync(join(ROOT, file), join(root, file), 'file');
  writeFileSync(join(root, '.claude/settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] } }));
  const setup = '# AGENTS.md instructions for /demo\n\n<INSTRUCTIONS>\nfixture\n</INSTRUCTIONS>';
  const extra = '<environment_context>\nfixture\n</environment_context>';
  const feedback = '<hook_prompt>\nPlease correct this answer.\n</hook_prompt>';
  const user = { type: 'user' };
  const agents = { type: 'agents_md' };
  const env = { type: 'harness', hook: false };
  const hook = { type: 'harness', hook: true };
  const row = (parts, sources) => ({ type: 'response_item', payload: {
    type: 'message', role: 'user', content: parts.map(text => ({ type: 'input_text', text })),
    internal_chat_message_metadata_passthrough: sources && {
      content_item_metadata: sources.map(provenance => ({ provenance })),
    },
  } });
  // The CLI emits each requested skill after the question as a separate user-role item.
  const skill = { type: 'skills' };
  const first = '<skill>\n<name>ship-check</name>\n<path>/example/ship-check/SKILL.md</path>\nCheck the release.\n</skill>';
  const second = '<skill>\n<name>what-else</name>\n<path>/example/related/SKILL.md</path>\n# Related\n\nCheck other cases.\n</skill>';
  const question = row(['Check this change with $ship-check and $what-else.'], [user]);
  const instructions = [row([first], [skill]), row([second], [skill])];
  // The body is raw Markdown. Outer whitespace and LF or CRLF are allowed.
  const formatted = [
    row(['  ' + first + '\n  '], [skill]),
    row([first.replaceAll('\n', '\r\n')], [skill]),
    row([first.replace('\n', '\r\n')], [skill]),
    row([second.replace('# Related', '<name>example</name>\n<path>sample</path>')], [skill]),
  ];
  const pasted = row([first], [user]);
  const wrongType = row([first], [skill]);
  wrongType.payload.content[0].type = 'output_text';
  const rows = [
    row([setup], [agents]), row([setup, extra], [agents, env]), row([feedback], [hook]),
    row([setup], [user]), row([setup + '\n' + extra], [user]), row([feedback], [user]),
    row([setup, extra], [agents, user]), row([setup, extra], [agents]),
    row([feedback]), row([feedback], [null]), row([feedback], [{ type: 'unknown' }]),
    pasted, row([first]), row([first], [{ type: 'skill' }]), row([first], [null]),
    row([first, second], [skill, user]), row([first, second], [skill, skill]),
    row([first, second], [skill]), row([first], [skill, skill]), wrongType,
    row(['Please review this.'], [skill]), row(['<skill>unfinished'], [skill]), row(['end</skill>'], [skill]),
    row([first + '\n' + second], [skill]), row([first.replace('Check the release.', second)], [skill]),
    row([first.replace('Check the release.', '  ')], [skill]), row(['<skill>plain text</skill>'], [skill]),
    row([first.replace('<name>ship-check</name>\n', '')], [skill]),
    row([first.replace('<path>/example/ship-check/SKILL.md</path>\n', '')], [skill]),
    row([first.replace('ship-check</name>', '  </name>')], [skill]),
    row([first.replace('/example/ship-check/SKILL.md', ' ')], [skill]),
    row(['extra\n' + first], [skill]), row([first + '\nextra'], [skill]),
    row([first.replaceAll('\n', '\r')], [skill]), row([first.replace('\n', '\r')], [skill]),
    row([first + ' trailing content'], [skill]), row([first.replace('</skill>', '</skill>\n</skill>')], [skill]),
    row([first.replace('Check the release.', 'Check\rthe release.')], [skill]),
    row([first.replace('ship-check', 'ship\rcheck')], [skill]),
    row([first.replace('/example/', '/exam\rple/')], [skill]),
    row([first.replace('\n</skill>', '\r</skill>')], [skill]),
    row([first.replace('</name>\n', '</name>\r')], [skill]),
    row([first.replace('</path>\n', '</path>\r')], [skill]),
    ...formatted, question, ...instructions,
  ];
  const path = join(root, 'rollout.jsonl');
  writeFileSync(path, rows.map(r => JSON.stringify(r)).join('\n'));
  const input = JSON.stringify({ hook_event_name: 'Stop', transcript_path: path, session_id: 'fixture', cwd: root });
  const res = spawnSync(process.execPath, ['--preserve-symlinks', '--preserve-symlinks-main', join(root, file), '--event', 'Stop'], {
    cwd: root, input, encoding: 'utf8', timeout: 15000,
    env: { PATH: process.env.PATH, HOME: root, CODEX_HOOK_ADAPTER_SHADOW_DIR: root },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout, '');
  const events = walkTranscript(join(root, 'fixture.jsonl'));
  assert.deepEqual(events.map(e => e.text), rows.map(r => r.payload.content.map(c => c.text).join('\n')));
  const check = items => sessionRecapDecision({
    events: items, lastMessage: 'SAFE TO ARCHIVE — Finished the check.',
    env: { CODEX_HOOK_ADAPTER: '1', CODEX_HOOK_EVENT: 'Stop', BSC_CODEX_OWNER_STOP: '1' },
  }).decision;
  const two = events.slice(3, 5);
  const questionIndex = rows.length - instructions.length - 1;
  for (const [i, event] of events.entries()) {
    const isSetup = i < 3 || (i >= questionIndex - formatted.length && i !== questionIndex);
    assert.equal(event.bscRecapContext === true, isSetup, 'recap flag for source ' + i);
    assert.equal(check([...two, event]), isSetup ? 'allow' : 'block', 'source ' + i);
  }

  const oneRequest = events.slice(questionIndex);
  assert.equal(check(oneRequest), 'allow', 'one question can load two skills');
  assert.equal(ownerMessageCount(oneRequest.filter(e => !e.bscRecapContext)), 1);
  assert.equal(check([...two, ...oneRequest]), 'block', 'three genuine questions still need a recap');
  const land = [
    { kind: 'assistant_tool_use', id: 'push', name: 'Bash', input: { command: 'git push origin HEAD:refs/heads/land/x' } },
    { kind: 'tool_result', tool_use_id: 'push', content: 'ok', isError: false },
  ];
  assert.equal(check([...oneRequest, ...land]), 'block', 'landing work still requires a recap');
  await t.test('a pasted skill wrapper with user provenance stays an owner message', () => {
    const event = events[rows.indexOf(pasted)];
    assert.notEqual(event.bscRecapContext, true);
    assert.equal(check([...two, event]), 'block');
  });
});
