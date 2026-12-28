// BRO-8077: the merge gate routes by scripts/lib/command-repo.mjs. A checkout that lacks it (lagging main)
// must still recognise a merge in another repo, not evaluate it against this one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { spawnSyncStdinFile } from '../../tests/helpers/spawn-stdin-file.mjs';

const hook = path.join(import.meta.dirname, '../../.claude/hooks/pre-merge-review-gate.sh');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate-routing-'));
  const guarded = path.join(root, 'guarded');
  const other = path.join(root, 'other');
  for (const dir of [guarded, other]) execFileSync('git', ['init', '-q', dir]);
  fs.mkdirSync(path.join(guarded, 'scripts/lib'), { recursive: true });
  fs.writeFileSync(path.join(guarded, 'scripts/lib/transcript-scan.mjs'),
    'console.log(process.argv.includes("--query=push-ingress") ? JSON.stringify({ isPush: true }) : "{}");');
  // Stub decision layer: everything that reaches it is refused.
  fs.writeFileSync(path.join(guarded, 'scripts/lib/review-gate.mjs'), 'console.log(JSON.stringify({ allowed: false }));');
  fs.writeFileSync(path.join(root, 'transcript.jsonl'), '{}\n');
  return { root, guarded, other };
}

function run({ root, guarded }, command, script = hook) {
  return spawnSyncStdinFile('bash', [script], {
    cwd: guarded,
    env: { ...process.env, HOME: root, CLAUDE_LOG_DIR: root, REVIEW_GATE_DISABLE: '' },
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, transcript_path: path.join(root, 'transcript.jsonl'), session_id: 's' }),
    encoding: 'utf8',
    timeout: 20000,
  });
}

test('without command-repo.mjs a merge in the guarded repo is still refused', () => {
  const f = fixture();
  try { assert.equal(run(f, 'git checkout main && git merge topic').status, 2); }
  finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('without command-repo.mjs a merge in another repo is left alone', () => {
  const f = fixture();
  try {
    for (const command of [`cd ${f.other} && git checkout main && git merge topic`, `git -C ${f.other} merge topic`]) {
      const r = run(f, command);
      assert.equal(r.status, 0, `${command}: ${r.stderr}`);
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('without command-repo.mjs a second cd back into the guarded repo is still refused', () => {
  const f = fixture();
  try { assert.equal(run(f, `cd ${f.other} && cd ${f.guarded} && git checkout main && git merge topic`).status, 2); }
  finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('push gate without command-repo.mjs exempts only a push that is in another repo', () => {
  const f = fixture();
  const push = path.join(import.meta.dirname, '../../.claude/hooks/pre-push-review-gate.sh');
  try {
    const elsewhere = run(f, `cd ${f.other} && git push origin HEAD:main`, push);
    assert.equal(elsewhere.status, 0, elsewhere.stderr);
    for (const command of ['git push origin HEAD:main', `cd ${f.other} && cd ${f.guarded} && git push origin HEAD:main`]) {
      assert.equal(run(f, command, push).status, 2, command);
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 5 }); }
});
