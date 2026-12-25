// Every copy of .env holds live credentials and this repo is public (BRO-9927).
// Fails if .gitignore stops covering a suffix a session might invent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ignored = (file) => {
  const r = spawnSync('git', ['check-ignore', '-q', '--no-index', file], { cwd: ROOT });
  assert.ok(r.status === 0 || r.status === 1, `git check-ignore failed (${r.status}) for ${file}`);
  return r.status === 0;
};

test('.env and any copy of it are ignored', () => {
  for (const f of ['.env', '.env.tmp', '.env.new', '.env.old', '.env.local', '.env.production.local',
    '.env.bak-20260809-quotefix', '.env.backup', '.env.some-suffix-nobody-planned', 'scripts/.env.tmp']) {
    assert.ok(ignored(f), `${f} is not ignored: a broad git add would publish live keys`);
  }
});

test('example env files stay committable', () => {
  assert.equal(ignored('.env.sanity.example'), false);
});
