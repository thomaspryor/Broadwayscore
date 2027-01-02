// BRO-10222 locked acceptance command. BRO-10228 already shipped the pre-post check;
// BRO-10283 also made the quoted recap question readable after the owner taps it.
// Keep those fixes and exercise the actual hook in project and multi-repo sessions.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';
import { cardRefusal } from './go-live-card-gate.mjs';
import { visualCardAnswer } from './transcript-scan.mjs';

const require = createRequire(import.meta.url);
const { buildSettings, buildThreadHooks } = require('../install-home-claude-config.js');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SETTINGS = JSON.parse(readFileSync(join(ROOT, '.claude/settings.json'), 'utf8'));
const TOOL = 'mcp__hearthbot__request_decision';
const card = (question, label) => ({ question, options: [{ label }, { label: 'Change something first' }] });
// Historical inputs from the Dec 29 incidents, also recorded in go-live-card-gate.test.mjs.
const LONDON = card('Put West End theaters in the Stats tracker live on site and app?', 'Make both live');
const RECAP = card('Put the "My 2026 in theater" picture live on the website and app?', 'Yes, both');
const TRIP = card('Put the trip planner live on the website and iPhone app?', 'Yes, put it live');
const SCREENS = card('Put these screens live?', 'Ship it');
const NON_VISUAL = card('Put the database migration live on the site?', 'Yes');
const SHOT = { kind: 'assistant_tool_use', id: 'shot', name: 'mcp__hearthbot__post_message', input: {
  attached_outputs: [{ kind: 'file', ref: '/mnt/project-files/fixture/screens.png' }],
} };

test('historical cards follow the current strict reader before they reach the owner', () => {
  for (const toolInput of [LONDON, RECAP, TRIP, SCREENS]) {
    const readable = visualCardAnswer(toolInput.question, toolInput.options[0].label);
    const why = cardRefusal({ toolInput, events: [SHOT] });
    assert.equal(Boolean(why), !readable, toolInput.question);
    if (!readable) {
      assert.match(why, /Put these screens live\?/);
      assert.match(why, /Ship it/);
    }
  }
  assert.equal(visualCardAnswer(LONDON.question, 'Make both live'), false);
  assert.equal(visualCardAnswer(RECAP.question, 'Yes, both'), true, 'already fixed by BRO-10228, not a reason to ask again');
  assert.equal(visualCardAnswer(SCREENS.question, 'Ship it'), true);
});

test('non-visual cards are left alone and unreadable cards are checked without shown UI', () => {
  for (const question of [NON_VISUAL.question, 'Spend $400 on ads?', 'Run the data backfill?', 'Which button color?']) {
    assert.equal(cardRefusal({ toolInput: card(question, 'Yes'), events: [SHOT] }), null);
  }
  assert.match(cardRefusal({ toolInput: LONDON, events: [] }), /BRO-10228/);
});

function decisionCommand(settings) {
  const hook = settings.hooks.PreToolUse
    .filter((group) => new RegExp(`^(?:${group.matcher})$`).test(TOOL))
    .flatMap((group) => group.hooks)
    .find((entry) => entry.type === 'command' && entry.command.includes('worktree-enforce.sh'));
  assert.ok(hook, 'request_decision must reach the worktree hook that runs the wording check');
  return hook.command;
}

for (const mode of ['project', 'multi-repo', 'multi-repo thread']) {
  test(`${mode}: the registered PreToolUse hook blocks unreadable cards and lets other cards pass`, () => {
    const dir = mkdtempSync(join(tmpdir(), 'visual-card-wording-'));
    try {
      const repo = join(dir, 'Broadwayscore');
      const app = join(dir, 'app');
      const home = join(dir, 'home');
      const env = { PATH: process.env.PATH, HOME: home, TMPDIR: dir,
        GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        CLAUDE_CODE_ENTRYPOINT: 'remote_projects', CLAUDE_PROJECT_DIR: mode === 'project' ? repo : dir,
        CODE_SYNC_DISABLED: '1' };
      for (const path of [repo, app, home]) mkdirSync(path, { recursive: true });
      // Isolate the runner's git checks and freshness marker from the real checkout.
      for (const path of [repo, app]) execFileSync('git', ['init', '-q', path], { env, stdio: 'pipe' });
      writeFileSync(join(repo, '.git/bsc-refresh'), 'fixture');
      mkdirSync(join(repo, '.claude/hooks/lib'), { recursive: true });
      for (const path of ['worktree-enforce.sh', 'lib/home-hook-runner.sh']) {
        copyFileSync(join(ROOT, '.claude/hooks', path), join(repo, '.claude/hooks', path));
      }
      symlinkSync(join(ROOT, 'scripts'), join(repo, 'scripts'), 'dir');
      const transcript = join(dir, 'transcript.jsonl');
      writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: SHOT.id, name: SHOT.name, input: SHOT.input },
      ] } }) + '\n');
      const settings = mode === 'project' ? SETTINGS : mode === 'multi-repo'
        ? buildSettings(SETTINGS, dir).settings : { hooks: buildThreadHooks(SETTINGS, dir) };
      const command = decisionCommand(settings);
      const cwd = mode === 'project' ? repo : app;
      for (const [toolInput, status] of [[LONDON, 2], [TRIP, 2], [RECAP, 0], [SCREENS, 0], [NON_VISUAL, 0]]) {
        const result = spawnSyncStdinFile('bash', ['-c', command], { cwd, env, encoding: 'utf8', timeout: 15000,
          input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: TOOL, tool_input: toolInput, cwd,
            transcript_path: transcript, session_id: 'visual-card-wording-fixture' }),
        });
        assert.ifError(result.error);
        assert.equal(result.status, status, `${toolInput.question}\n${result.stdout}\n${result.stderr}`);
        if (status === 2) {
          assert.match(result.stderr, /BLOCKED \(go-live card/);
          assert.match(result.stderr, /Put these screens live\?/);
          assert.match(result.stderr, /Ship it/);
        } else {
          assert.equal(result.stderr, '', 'passing must not be a fail-open error');
          assert.equal(result.stdout, '', 'passing must not be a missing-hook notice');
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  });
}
