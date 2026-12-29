// BRO-10284: the VERIFY command on "a Mac job lost its Claude key" cards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../scripts/check-launchd-claude-key.js', import.meta.url));

function run(args, { failing } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'claude-key-check-'));
  try {
    if (failing) {
      const dir = join(home, '.config', 'claude', '.unhealed');
      mkdirSync(dir, { recursive: true });
      for (const label of failing) writeFileSync(join(dir, label), '');
    }
    return spawnSync(process.execPath, [SCRIPT, ...args], {
      env: { ...process.env, CLAUDE_KEY_CHECK_TEST_HOME: home },
    }).status;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('a job with a failure on record is still failing', () => {
  assert.equal(run(['--label=com.example.a'], { failing: ['com.example.a'] }), 1);
});
test('a healthy job passes, even when a similarly named job is failing', () => {
  assert.equal(run(['--label=com.example.a'], { failing: ['com.example.a-health'] }), 0);
});
test('a machine without the records cannot pass', () => {
  assert.equal(run(['--label=com.example.a']), 3);
});
test('a missing or unsafe label is refused', () => {
  assert.equal(run([], { failing: [] }), 2);
  assert.equal(run(['--label=../token'], { failing: [] }), 2);
});
test('the throwaway HOME the verify runner sets is ignored', () => {
  const env = { ...process.env, HOME: '/nonexistent-home' };
  delete env.CLAUDE_KEY_CHECK_TEST_HOME;
  const r = spawnSync(process.execPath, [SCRIPT, '--label=com.example.a'], { env, encoding: 'utf8' });
  if (r.status === 3) assert.ok(r.stderr.includes(join(userInfo().homedir, '.config')), r.stderr);
  else assert.equal(r.status, 0, r.stderr); // the owner's Mac, where the records exist
});
