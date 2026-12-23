// BRO-9570: the push hook must finish storing approval before a restart can
// discard its processes and gitignored ledger. Exercise its real mint function
// and durable helper with repository UI source and a local bare origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import durable from './visual-approval-durable.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HELPER = join(ROOT, 'scripts/lib/visual-approval-durable.js');
const HOOK = join(ROOT, '.claude/hooks/pre-push-visual-gate.sh');
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(env, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], {
  env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
}).trim();

function fixture(t, uiFile) {
  const root = mkdtempSync(join(tmpdir(), 'bro9570-mint-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  git(root, 'init', '-q', '--bare', '-b', 'main', origin);
  // Global config is disabled above, so the bare remote needs its own guards.
  git(origin, 'config', 'gc.auto', '0');
  git(origin, 'config', 'gc.autoDetach', 'false');
  git(origin, 'config', 'maintenance.auto', 'false');
  git(origin, 'config', 'receive.autogc', 'false');
  git(root, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'gc.auto', '0');
  writeFileSync(join(repo, 'README.md'), 'Approval persistence fixture\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'base');
  git(repo, 'remote', 'add', 'origin', origin);
  git(repo, 'push', '-q', 'origin', 'main');
  git(repo, 'checkout', '-qb', 'ui');
  mkdirSync(dirname(join(repo, uiFile)), { recursive: true });
  writeFileSync(join(repo, uiFile), readFileSync(join(ROOT, uiFile)));
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'real UI source');
  const id = durable.uiPatchId(repo);
  assert.ok(id);
  return { root, origin, repo, uiFile, id };
}

async function waitFor(file) {
  for (let i = 0; i < 500; i++) {
    if (existsSync(file)) return;
    await delay(10);
  }
  assert.fail(`mint process did not reach ${file}`);
}

async function mintThroughHook(f, verdictId, { pause = false } = {}) {
  // Extract, never reimplement, the production shell function. The node shim
  // only synchronizes process scheduling; it executes the real durable CLI.
  const body = readFileSync(HOOK, 'utf8').match(/^_mint_durable\(\) \{\n[\s\S]*?^\}/m)?.[0];
  assert.ok(body, 'the hook must still define its durable writer');
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'node'), `#!/usr/bin/env bash
touch "$BRO9570_STARTED"
while [ ! -f "$BRO9570_RELEASE" ]; do sleep 0.01; done
"$BRO9570_NODE" "$@"
result=$?
touch "$BRO9570_FINISHED"
exit "$result"
`, { mode: 0o755 });
  const verdict = join(f.root, 'verdict.json');
  writeFileSync(verdict, JSON.stringify({ uiPatchId: verdictId }));
  const started = join(f.root, 'started');
  const release = join(f.root, 'release');
  const finished = join(f.root, 'finished');
  if (!pause) writeFileSync(release, '');
  const child = spawn('bash', ['-c', `${body}\n_mint_durable`], {
    cwd: f.repo, stdio: 'ignore', env: {
      ...env, PATH: `${bin}:${env.PATH}`, _DUR: HELPER, VERDICT_PATH: verdict,
      SESSION_ROOT: f.repo, DIFF_REF: 'HEAD', BRO9570_NODE: process.execPath,
      BRO9570_STARTED: started, BRO9570_RELEASE: release, BRO9570_FINISHED: finished,
    },
  });
  const closed = once(child, 'close');
  try {
    await waitFor(started);
    if (pause) {
      await delay(100);
      assert.equal(child.exitCode, null, 'hook returned before the durable approval writer completed');
    }
  } finally {
    writeFileSync(release, '');
    await closed;
    await waitFor(finished);
  }
  return child.exitCode;
}

for (const [label, uiFile, followup] of [
  ['approved /biz source', 'src/app/biz/page.tsx', false],
  ['test-only follow-up to approved homepage', 'src/app/page.tsx', true],
]) {
  test(`hook waits for durable approval: ${label}`, async (t) => {
    const f = fixture(t, uiFile);
    if (followup) {
      writeFileSync(join(f.repo, 'README.md'), 'Non-UI follow-up\n');
      git(f.repo, 'commit', '-qam', 'non-UI follow-up');
      assert.equal(durable.uiPatchId(f.repo), f.id);
    }
    assert.equal(await mintThroughHook(f, f.id, { pause: true }), 0);
    assert.ok(git(f.repo, 'for-each-ref', '--format=%(refname)', durable.LOCAL_PREFIX));
    const marker = git(f.origin, 'for-each-ref', '--format=%(refname)', durable.PREFIX);
    assert.ok(marker, 'origin approval is stored before the hook returns');

    // A cold clone has neither the old process, local approval refs, nor the
    // ignored ledger/verdict. It must recover the exact approved diff on origin.
    const recovered = join(f.root, 'recovered');
    git(f.root, 'clone', '-q', f.origin, recovered);
    git(recovered, 'checkout', '-q', '--detach', marker.replace('refs/heads/', 'origin/'));
    assert.equal(existsSync(join(recovered, '.claude/visual-qa')), false);
    assert.equal(git(recovered, 'for-each-ref', '--format=%(refname)', durable.LOCAL_PREFIX), '');
    execFileSync(process.execPath, [HELPER, 'check', `--repo=${recovered}`], { env, timeout: 10000 });
  });
}

test('a UI change after approval cannot mint the earlier verdict', async (t) => {
  const f = fixture(t, 'src/components/show-cards/ScoreBadge.tsx');
  writeFileSync(join(f.repo, f.uiFile), readFileSync(join(f.repo, f.uiFile), 'utf8') + '\n');
  git(f.repo, 'commit', '-qam', 'UI changed after approval');
  assert.notEqual(durable.uiPatchId(f.repo), f.id);
  await mintThroughHook(f, f.id);
  assert.equal(git(f.repo, 'for-each-ref', '--format=%(refname)', durable.LOCAL_PREFIX), '');
  assert.equal(git(f.origin, 'for-each-ref', '--format=%(refname)', durable.PREFIX), '');
});
