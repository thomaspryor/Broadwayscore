// Keep the disposable restore's transaction boundaries even when the saved
// catalog changes. The separate, opt-in hosted drill executes the SQL itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sql from './hosted-snapshot-sql.js';

const archive = {
  pre: 'create table public.example (id int);',
  post: 'create trigger example_trigger after insert on public.example execute function f();',
  counts: { tables: 3, functions: 4, triggers: 5, policies: 6, buckets: 2 },
};

function ordered(statement, ...parts) {
  let start = 0;
  for (const part of parts) {
    const at = statement.indexOf(part, start);
    assert.ok(at >= 0, 'missing or misplaced: ' + part);
    start = at + part.length;
  }
}

test('the empty check covers identities, storage and outbound work before any DDL', () => {
  for (const guard of ['auth.users', 'auth.identities', 'auth.sessions', 'storage.buckets', 'storage.objects',
    'pg_policies', 'pg_event_trigger', 'pg_subscription', 'pg_publication_tables', 'pg_foreign_server',
    'net.http_request_queue', 'pg_cron', 'supabase_storage_admin']) assert.ok(sql.EMPTY.includes(guard), guard);
  assert.doesNotMatch(sql.EMPTY, /\b(insert\s+into|update|truncate|delete\s+from|drop\s+(table|schema)|alter)\b/i);
});

test('a public bucket or grant cannot be committed between schema and lockdown', () => {
  const setup = sql.setup(archive);
  ordered(setup, 'begin;', sql.EMPTY, archive.pre, 'set public=false', 'revoke all on schema public',
    'snapshot_no_anon_objects', 'snapshot_no_anon_buckets', sql.structure(archive.counts, false),
    "notify pgrst, 'reload schema'", 'commit;');
  assert.equal(setup.match(/\bcommit;/gi).length, 1);
  assert.ok(!setup.includes(archive.post));
  assert.match(setup, /pg_policies[^\n]+<> 8/); // two additional restrictions
  assert.match(setup, /has_any_column_privilege/);
});

test('only the synthetic trial inserts dummy objects, and both role trials roll back', () => {
  const before = sql.privacy({ synthetic: true });
  const after = sql.privacy({ expected: 17 });
  assert.match(before, /insert into storage.objects/);
  assert.doesNotMatch(after, /\b(insert\s+into|update|truncate|delete\s+from|drop\s+(table|schema)|alter)\b/i);
  assert.match(after, /from expected_objects\) <> 17/);
  for (const trial of [before, after]) {
    ordered(trial, 'begin;', 'set local role anon;', 'reset role;', 'set local role authenticated;',
      'union all select', 'auth.uid()', 'critic-photos', 'user_review_photos', 'diary-photos', 'rollback;');
    assert.ok(trial.endsWith('rollback;'));
  }
});

test('only the final transaction installs triggers, then checks identity sequences without advancing them', () => {
  const after = sql.finish(archive);
  ordered(after, 'begin;', sql.structure(archive.counts, false), archive.post,
    sql.structure(archive.counts, true), 'last_value,is_called', 'identity behind', 'commit;');
  assert.equal(after.match(/\bcommit;/gi).length, 1);
  assert.doesNotMatch(after, /\b(nextval|setval)\b/i);
  for (const installed of [true, false]) {
    const s = sql.structure(archive.counts, installed);
    assert.ok(s.includes(') <> ' + (installed ? 5 : 0) + "\n    or exists(select from pg_trigger"));
    assert.match(s, /exists\(select from public.money_welcome_kick_config\)/);
    assert.match(s, /exists\(select from auth.sessions\)/);
  }
});
