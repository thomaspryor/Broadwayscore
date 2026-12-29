// Runs tests/sql/diary-refiles.test.sql against a throwaway local Postgres:
// moving a diary entry to the page that covers it (BRO-10189). Without Postgres it
// skips locally and fails on CI, like fantasy-entries-sql.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));

function hasPostgres() {
  if (process.env.PG_BIN) return existsSync(join(process.env.PG_BIN, 'initdb'));
  if (spawnSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf-8' }).status === 0) return true;
  const base = '/usr/lib/postgresql';
  return existsSync(base) && readdirSync(base).some((v) => existsSync(join(base, v, 'bin/initdb')));
}

test('a diary entry moves once, whole, and with a record', (t) => {
  if (!hasPostgres()) {
    if (process.env.CI) assert.fail('no PostgreSQL server binaries on this CI runner; the SQL tests did not run');
    t.skip('no local PostgreSQL server binaries (set PG_BIN to run)');
    return;
  }
  const r = spawnSync('bash', [
    'scripts/test-plan-shares-sql.sh',
    'tests/fixtures/diary-refiles-base.sql',
    'supabase/migrations/20261229_diary_refiles.sql',
    'tests/sql/diary-refiles.test.sql',
  ], { cwd: root, encoding: 'utf-8', timeout: 240_000 });
  const out = `${r.stdout}\n${r.stderr}`;
  assert.equal(r.status, 0, `harness failed:\n${out.slice(-3000)}`);
  assert.match(out, /diary refiles: all assertions passed/);
});
