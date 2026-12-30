'use strict';

// Executed only inside a disposable, offline container. No remote driver,
// login credentials or durable database. PGlite runs PostgreSQL in WASM.
// Auth IDs and Storage names model references, not the provider APIs.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const sql = require('./hosted-snapshot-sql');
const { STEPS } = require('./supabase-schema-snapshot');

const PROVIDER = `
create role anon;
create role authenticated;
create role service_role bypassrls;
create role supabase_storage_admin;
create schema extensions;
create schema auth;
create schema storage;
create schema offline;
create table auth.users(id uuid primary key);
create table auth.sessions(id uuid primary key);
create table auth.identities(id uuid primary key);
create function auth.uid() returns uuid language sql stable as
  'select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid';
create function auth.role() returns text language sql stable as
  'select current_setting(''request.jwt.claims'',true)::jsonb->>''role''';
create function storage.foldername(name text) returns text[] language sql immutable as
  'select (string_to_array(name,''/''))[1:array_length(string_to_array(name,''/''),1)-1]';
create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text references storage.buckets,
  name text, owner uuid, owner_id text, unique(bucket_id, name));
alter table storage.objects enable row level security;
alter table storage.buckets enable row level security;
grant usage on schema auth,storage to anon, authenticated, service_role;
grant all on all tables in schema storage to anon, authenticated, service_role;
grant usage on schema public to public;
create table offline.media(bucket text, name text, bytes bytea, primary key(bucket, name),
  foreign key(bucket, name) references storage.objects(bucket_id, name));
set search_path=public,extensions;`;

// Database identities are restored verbatim. The export has no high-water
// marks, so position each sequence after the largest surviving value.
const position = `do $position$
declare col record; highest bigint;
begin
  for col in select table_name,column_name from information_schema.columns
    where table_schema='public' and is_identity='YES' loop
    execute format('select max(%I) from public.%I',col.column_name,col.table_name) into highest;
    if highest is not null then
      perform setval(pg_get_serial_sequence(format('public.%I',col.table_name),col.column_name),highest,true);
    end if;
  end loop;
end $position$;`;

function check(ok) { if (!ok) throw new Error('rehearsal mismatch'); }
function compatible(pre) {
  const network = /^create extension if not exists pg_net with schema extensions;$/gm;
  check((pre.match(network) || []).length === 1);
  return pre.replace(network, '');
}

async function scalar(db, statement, params) {
  const { rows } = await db.query(statement, params);
  check(rows.length === 1);
  return rows[0].v;
}

async function loadTable(db, dir, { name, count }) {
  check(/^[a-z][a-z0-9_]+$/.test(name) && name !== 'money_welcome_kick_config');
  const table = 'public."' + name + '"';
  const columns = await scalar(db,
    "select array_agg(attname::text) as v from pg_attribute where attrelid=$1::regclass and attnum>0 and not attisdropped", [table]);
  const lines = fs.readFileSync(path.join(dir, name + '.ndjson'), 'utf8').split(/\r?\n/).filter(s => s.trim());
  check(lines.length === count && columns?.length);
  // Keep numbers in their original lexical form until PostgreSQL casts them.
  // jsonb_populate_recordset alone would silently omit an unexpected key.
  const records = 'jsonb_populate_recordset(null::' + table + ', $1::jsonb)';
  // Compare what was actually stored against raw JSON numbers. Recasting
  // both sides to the table type would conceal numeric scale truncation.
  // Normalize only zoned timestamps, with explicit offsets and at most
  // PostgreSQL's six fractional digits. An absent timezone is ambiguous.
  const zones = (await db.query(`select attname::text as name from pg_attribute
    where attrelid=$1::regclass and attnum>0 and not attisdropped
    and atttypid='timestamptz'::regtype`, [table])).rows;
  await db.exec('create temporary table expected_rows (j jsonb not null)');
  for (let i = 0; i < count; i += 200) {
    const data = '[' + lines.slice(i, i + 200).join(',') + ']';
    check(await scalar(db, `select bool_and(jsonb_typeof(j)='object' and j ?& $2::text[]
      and j - $2::text[] = '{}'::jsonb) v from jsonb_array_elements($1::jsonb) j`, [data, columns]));
    await db.query('insert into expected_rows select value from jsonb_array_elements($1::jsonb)', [data]);
    await db.query('insert into ' + table + ' overriding system value select * from ' + records, [data]);
  }
  for (const { name: col } of zones) {
    const pattern = '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$';
    check(await scalar(db, 'select not exists(select from expected_rows where (j ->> $1::text) !~ $2) v', [col, pattern]));
    await db.query(`update expected_rows set j=jsonb_set(j,array[$1::text],
      to_jsonb((j ->> $1::text)::timestamptz)) where j ->> $1::text is not null`, [col]);
  }
  check(await scalar(db, `with stored as (select to_jsonb(t) j from ${table} t)
    select not exists ((select j from expected_rows except all select j from stored)
      union all (select j from stored except all select j from expected_rows)) v`));
  await db.exec('drop table pg_temp.expected_rows');
  const n = await scalar(db, 'select count(*)::int as v from ' + table);
  check(n === count);
  return n;
}

async function verifyImages(db, dir, images) {
  let unlinked = 0;
  for (const [i, { bucket, name, hash, linked }] of images.entries()) {
    const bytes = fs.readFileSync(path.join(dir, i + '.jpg'));
    await db.query('insert into storage.objects(bucket_id,name) values ($1,$2)', [bucket, name]);
    await db.query('insert into offline.media values ($1,$2,$3)', [bucket, name, bytes]);
    const value = await scalar(db, 'select bytes v from offline.media where bucket=$1 and name=$2', [bucket, name]);
    check(Buffer.from(value).equals(bytes) && createHash('sha256').update(value).digest('hex') === hash);
    if (!linked) unlinked++;
  }
  const n = await scalar(db, 'select count(*)::int v from offline.media');
  check(n === images.length);
  return [n, unlinked];
}

// Recount original catalog entries before applying the stricter rehearsal
// grants. Neither these checks nor the subsequent probes test remote APIs.
async function verifyCatalog(db, counts) {
  for (const [kind, query] of STEPS) {
    const n = await scalar(db, 'select count(*)::int v from (' + query + ') entries');
    // The only removed extension is the single pg_net statement in compatible().
    // Triggers are installed and recounted only after all rows have been loaded.
    let expected = counts[kind];
    if (kind === 'extensions') expected--;
    if (kind === 'triggers') expected = 0;
    check(n === expected);
  }
}

// The rehearsal adds stricter anonymous policies. First verify that the
// export itself protects the diary bucket, even without that extra lock.
// Check the exported diary paths as well as a marker: a rule can match just
// one folder. Roll back before loading application rows or restoring triggers.
const originalDiary = `do $check$ begin
  if not exists (select from storage.buckets where id='diary-photos' and public is false)
    then raise exception 'diary bucket'; end if;
end $check$;
insert into storage.objects (bucket_id,name) values
  ('diary-photos','11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333.jpg') on conflict do nothing;
set local role anon;
set local request.jwt.claims = '{"role":"anon"}';
do $check$ begin
  if current_user <> 'anon' or not row_security_active('storage.objects')
    or auth.role() is distinct from 'anon' or auth.uid() is not null
    or exists(select from storage.objects where bucket_id='diary-photos')
    then raise exception 'diary policy'; end if;
end $check$;
rollback;`;

async function checkDiaryPaths(db, images) {
  const names = images.filter(photo => photo.bucket === 'diary-photos').map(photo => photo.name);
  check(names.length > 0);
  await db.exec('begin;');
  const inserted = await scalar(db, `with added as (
    insert into storage.objects (bucket_id, name)
    select 'diary-photos', unnest($1::text[]) returning 1)
    select count(*)::int v from added`, [names]);
  check(inserted === names.length);
  await db.exec(originalDiary);
  return inserted;
}

async function replay(db, dir, mark) {
  const input = JSON.parse(fs.readFileSync(path.join(dir, 'input.json'), 'utf8'));
  const { tables, ids, images, counts, pre, post } = input;
  mark('roles');
  await db.exec(PROVIDER);
  await db.exec(sql.EMPTY);
  mark('schema');
  await db.exec(compatible(pre));
  mark('grants');
  await verifyCatalog(db, counts);
  mark('exported diary');
  const expected = await checkDiaryPaths(db, images);
  await db.exec(sql.lock);
  await db.exec(sql.structure(counts, false));
  mark('synthetic access');
  await db.exec(sql.privacy({ synthetic: true }));
  mark('identities');
  const users = await scalar(db, `with ids as (select unnest($1::uuid[]) as id),
    added as (insert into auth.users select * from ids returning id)
    select count(*)::int v from added join ids using(id)`, [ids]);
  check(users === ids.length);
  mark('rows');
  let records = 0;
  for (const table of tables) records += await loadTable(db, dir, table);
  mark('sequences');
  await db.exec(position);
  mark('media');
  const [files, unlinked] = await verifyImages(db, dir, images);
  mark('permissions');
  await db.exec(sql.privacy({ expected }));
  mark('triggers');
  await db.exec(sql.finish({ counts, post }));
  mark('final access');
  await db.exec(sql.structure(counts, true));
  await db.exec(sql.privacy({ expected }));
  return [users, tables.length, records, files, unlinked, counts.policies, counts.triggers, counts.functions];
}

async function main() {
  let stage = 'startup';
  try {
    const { PGlite } = require('@electric-sql/pglite');
    const { pgcrypto } = require('@electric-sql/pglite/contrib/pgcrypto');
    const { uuid_ossp } = require('@electric-sql/pglite/contrib/uuid_ossp');
    const db = new PGlite({ extensions: { pgcrypto, 'uuid-ossp': uuid_ossp } });
    let result;
    try {
      result = await replay(db, '/input', s => { stage = s; });
      stage = 'shutdown';
    } finally {
      await db.close();
    }
    process.stdout.write(JSON.stringify(result));
  } catch {
    process.stdout.write(JSON.stringify({ failed: stage }));
    process.exitCode = 1;
  }
}

module.exports = { compatible, loadTable, replay, originalDiary, checkDiaryPaths };
if (require.main === module) main();
