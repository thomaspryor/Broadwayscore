'use strict';

// Only the manual disposable-project drill uses this SQL. Never issue it to the source.
// The two files come from the digest-pinned, decrypted export of our own catalog.
// Keep role changes local to a transaction. No caller-supplied identifiers, no row output.
const triggers = `from pg_trigger t join pg_class c on c.oid=t.tgrelid
  where not t.tgisinternal and c.relnamespace in ('public'::regnamespace,'auth'::regnamespace)`;

const noJobs = `
  -- Let the platform maintain its own tables and PostgREST cache. No custom
  -- handler may observe a DDL event or a file insert in this rehearsal.
  if exists(select from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_proc f on f.oid=t.tgfoid
    where not t.tgisinternal and c.relnamespace='storage'::regnamespace
      and (f.pronamespace<>'storage'::regnamespace or pg_get_userbyid(f.proowner)<>'supabase_storage_admin'))
    or exists(select from pg_event_trigger e join pg_proc f on f.oid=e.evtfoid
      where pg_get_userbyid(f.proowner)<>'supabase_admin' or f.pronamespace<>'extensions'::regnamespace)
    then raise exception 'unexpected handler'; end if;
  if exists(select from pg_subscription)
     or exists(select from pg_foreign_server)
     or exists(select from pg_publication_tables where schemaname='public')
     or exists(select from pg_extension where extname='pg_cron') then
    raise exception 'unexpected job or integration';
  end if;
  if to_regclass('net.http_request_queue') is not null then
    if exists(select from net.http_request_queue) then raise exception 'outbound work'; end if;
  end if;`;

const blank = `
  if exists(select from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p','S','v','m','f'))
    or exists(select from pg_proc p where pronamespace='public'::regnamespace and not exists
      (select from pg_depend where classid='pg_proc'::regclass and objid=p.oid and deptype='e'))
    or exists(select from auth.users) or exists(select from auth.identities) or exists(select from auth.sessions)
    or exists(select from storage.buckets) or exists(select from storage.objects)
    or exists(select from pg_policies where schemaname in ('public','storage'))
    or exists(select ${triggers}) then raise exception 'target occupied'; end if;
  ${noJobs}`;

const EMPTY = `do $drill$ begin ${blank} end $drill$;`;

// Public critic artwork is private here too. Other copied data must have no public grants,
// even if a source view or security definer routine normally makes a subset public.
const lock = `
update storage.buckets set public=false;
revoke all on schema public from public, anon;
grant usage on schema public to authenticated, service_role;
revoke all on all tables in schema public from public, anon;
revoke all on all sequences in schema public from public, anon;
revoke all on all routines in schema public from public, anon;
create policy snapshot_no_anon_objects on storage.objects as restrictive for all to anon using (false) with check (false);
create policy snapshot_no_anon_buckets on storage.buckets as restrictive for all to anon using (false) with check (false);`;

function structure(counts, installed) {
  return `do $drill$
begin
  ${noJobs}
  if exists(select from storage.buckets where public is not false)
    or (select count(*) from storage.buckets) <> ${counts.buckets}
    or (select count(*) from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p') and relrowsecurity) <> ${counts.tables}
    or (select count(*) from pg_class where relnamespace='public'::regnamespace and relkind in ('r','p')) <> ${counts.tables}
    or (select count(*) from pg_class where oid in ('storage.buckets'::regclass,'storage.objects'::regclass) and relrowsecurity) <> 2
    or (select count(*) from pg_policies where schemaname in ('public','storage')) <> ${counts.policies + 2}
    or (select count(*) from pg_proc p where pronamespace='public'::regnamespace and prokind in ('f','p') and not exists
      (select from pg_depend where classid='pg_proc'::regclass and objid=p.oid and deptype='e')) <> ${counts.functions}
    or (select count(*) ${triggers}) <> ${installed ? counts.triggers : 0}
    or exists(select ${triggers} and t.tgenabled <> 'O')
    or exists(select from public.money_welcome_kick_config)
    or exists(select from auth.sessions) then raise exception 'schema mismatch'; end if;
  if has_schema_privilege('anon','public','USAGE')
    or exists(select from pg_class c where relnamespace='public'::regnamespace and relkind in ('r','p','v') and
      (has_table_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       or has_any_column_privilege('anon',c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))
    or exists(select from pg_class c where relnamespace='public'::regnamespace and relkind='S'
      and case when c.relkind='S' then has_sequence_privilege('anon',c.oid,'USAGE,SELECT,UPDATE') else false end)
    or exists(select from pg_proc p where pronamespace='public'::regnamespace and has_function_privilege('anon',p.oid,'EXECUTE'))
    then raise exception 'anonymous access'; end if;
end $drill$;`;
}

function setup({ pre, counts }) {
  return `begin;
${EMPTY}
${pre}
${lock}
${structure(counts, false)}
notify pgrst, 'reload schema';
commit;`;
}

// Check the actual recovered policies, first on a throwaway path (before any accounts),
// then for every recovered diary object. The session sees only its own directory.
// The names stay in a database-local temporary table which is never returned.
function privacy({ synthetic, expected }) {
  return `begin;
${synthetic ? `insert into storage.objects (bucket_id,name) values
  ('diary-photos','11111111-1111-4111-8111-111111111111/example.jpg'),
  ('diary-photos','22222222-2222-4222-8222-222222222222/example.jpg'),
  ('critic-photos','example/portrait.jpg');` : ''}
create temporary table expected_objects on commit drop as
  select names.principal, names.n,
    (select count(*) from public.user_review_photos p where p.user_id::text=names.principal) linked
    from (select split_part(name,'/',1) principal, count(*) n from storage.objects
      where bucket_id='diary-photos' group by 1) names;
grant select on expected_objects to authenticated;
do $drill$ begin
  if (select coalesce(sum(n),0) from expected_objects) <> ${synthetic ? 2 : expected}
    then raise exception 'file count mismatch'; end if;
end $drill$;
set local role anon;
do $drill$ begin
  if current_user <> 'anon' or exists(select from storage.objects) or exists(select from storage.buckets)
    then raise exception 'anonymous visibility'; end if;
end $drill$;
reset role;
set local role authenticated;
do $drill$
declare who record;
begin
  if current_user <> 'authenticated' or not row_security_active('storage.objects') then raise exception 'inactive policy'; end if;
  for who in select * from expected_objects union all select '00000000-0000-4000-8000-000000000000',0,0 loop
    perform set_config('request.jwt.claim.sub',who.principal,true);
    perform set_config('request.jwt.claims',json_build_object('sub',who.principal,'role','authenticated')::text,true);
    if auth.uid()::text is distinct from who.principal
      or exists(select from storage.objects where bucket_id='critic-photos')
      or (select count(*) from public.user_review_photos) <> who.linked
      or exists(select from public.user_review_photos where user_id::text<>who.principal)
      or (select count(*) from storage.objects where bucket_id='diary-photos') <> who.n
      or exists(select from storage.objects where bucket_id='diary-photos' and split_part(name,'/',1)<>who.principal)
      then raise exception 'diary visibility'; end if;
  end loop;
end $drill$;
rollback;`;
}

// Inspect the sequence, never advance it to make the check pass.
const SEQUENCES = `do $drill$
declare col record; top_id bigint; current_id bigint; called boolean;
begin
  for col in select table_name,column_name from information_schema.columns
    where table_schema='public' and is_identity='YES' loop
    execute format('select max(%I) from public.%I',col.column_name,col.table_name) into top_id;
    execute format('select last_value,is_called from %s',pg_get_serial_sequence(format('public.%I',col.table_name),col.column_name)::regclass)
      into current_id, called;
    if top_id is not null and (current_id<top_id or (current_id=top_id and not called)) then raise exception 'identity behind'; end if;
  end loop;
end $drill$;`;

function finish({ post, counts }) {
  return `begin;
${structure(counts, false)}
${post}
${structure(counts, true)}
${SEQUENCES}
commit;`;
}

module.exports = { EMPTY, lock, setup, structure, privacy, finish };
