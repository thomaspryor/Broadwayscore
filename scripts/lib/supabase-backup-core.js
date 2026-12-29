'use strict';
// Pure helpers for the Supabase -> R2 backup (BRO-5884). No network, no fs, so
// tests require() the real functions (CLAUDE.md §15).

// Base tables (relkind r/p) in public with their primary-key columns, in key order.
const TABLES_SQL = `
select c.relname as t,
  (select string_agg(a.attname, ',' order by k.ord)
     from pg_index i
     cross join lateral unnest(i.indkey::int[]) with ordinality as k(attnum, ord)
     join pg_attribute a on a.attrelid = i.indrelid and a.attnum = k.attnum
    where i.indrelid = c.oid and i.indisprimary) as pk
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r','p')
order by 1`;

const PAGE_SIZE = 1000; // PostgREST max-rows default on Supabase

function parseTableRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new Error('table list is empty or malformed');
  return rows.map((r) => {
    if (!r.t || !/^[a-z_][a-z0-9_]*$/.test(r.t)) throw new Error(`unexpected table name: ${JSON.stringify(r.t)}`);
    if (!r.pk) throw new Error(`table ${r.t} has no primary key; keyset paging impossible, refusing to skip it`);
    return { name: r.t, pk: r.pk.split(',') };
  });
}

function q(v) { return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

// PostgREST filter for "key tuple strictly greater than lastRow's", e.g. for pk [a,b]:
// or=(a.gt."x",and(a.eq."x",b.gt."y")). Returns null for the first page.
function keysetParams(pk, lastRow) {
  if (!lastRow) return null;
  if (pk.length === 1) return { [pk[0]]: `gt.${lastRow[pk[0]]}` };
  const alts = [];
  for (let i = 0; i < pk.length; i++) {
    const eqs = pk.slice(0, i).map((c) => `${c}.eq.${q(lastRow[c])}`);
    const gt = `${pk[i]}.gt.${q(lastRow[pk[i]])}`;
    alts.push(eqs.length ? `and(${[...eqs, gt].join(',')})` : gt);
  }
  return { or: `(${alts.join(',')})` };
}

// Drift allowed between backup time and verify time (live writes / deletes).
function countTolerance(n) { return Math.max(5, Math.ceil(n * 0.02)); }

// exported/live: { name: count }. Returns list of problems (empty = ok).
function compareCounts(exported, live) {
  const problems = [];
  for (const [name, n] of Object.entries(exported)) {
    if (!(name in live)) { problems.push(`${name}: missing in live`); continue; }
    if (n === 0 && live[name] > 0) { problems.push(`${name}: backup is empty but live has ${live[name]} rows`); continue; }
    if (Math.abs(live[name] - n) > countTolerance(n)) problems.push(`${name}: backup ${n} vs live ${live[name]}`);
  }
  for (const name of Object.keys(live)) if (!(name in exported)) problems.push(`${name}: live table absent from backup`);
  return problems;
}

// Project ref from https://<ref>.supabase.co (null when the URL is not a supabase host).
function projectRefFromUrl(u) {
  try { const m = new URL(u).hostname.toLowerCase().match(/^([a-z0-9]+)\.supabase\.co$/); return m ? m[1] : null; } catch { return null; }
}

// Read-only catalog query through the Management API.
async function catalogQuery(ref, token, query) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/database/query`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, read_only: true }),
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`catalog query HTTP ${res.status}`);
  return res.json();
}

// List of tables + PKs. Shared by the exporter and the verifier.
async function listTables(ref, token) {
  return parseTableRows(await catalogQuery(ref, token, TABLES_SQL));
}

// BRO-9944. Every storage bucket is either copied or skipped for a stated reason, so a new
// one cannot be missed silently (Supabase's own database backups never include files).
const BUCKETS = {
  'diary-photos': 'copy', // readers' private photos, no other copy exists
  'critic-photos': 'copy', // uploaded by critics, no other copy exists
  'social-cards': 'rebuilt by the social jobs',
  'social-briefs': 'rebuilt by the social jobs',
  'social-videos': 'rebuilt by the social jobs',
  'live-scores': 'rebuilt from reviews.json',
  'show-refresh': 'rebuilt by the show refresh lane',
};
const unlistedBuckets = (names) => names.filter((n) => !Object.hasOwn(BUCKETS, n));
const copiedBuckets = (names) => names.filter((n) => BUCKETS[n] === 'copy');

const OBJECTS_SQL = `select bucket_id b, name n, coalesce((metadata->>'size')::bigint, -1) s from storage.objects where bucket_id in (${
  copiedBuckets(Object.keys(BUCKETS)).map((b) => `'${b}'`).join(', ')}) order by 1, 2`;

const COVERAGE_NOTE = 'Covers every public base table (all columns) and auth.users records (id, email, phone, metadata, timestamps, identities). Also the public schema as SQL (schema/) and the files of the buckets marked copy (files/). Excludes password hashes, MFA factors, sessions, other buckets and edge function code (in the repo).';

// BRO-9944: sign-in settings (providers, allowed addresses, sign-in emails) live only in the
// Supabase dashboard, not in the database. Secrets are left out and listed by name: they are
// re-entered by hand on a rebuild.
const SETTING_SECRET = /secret|_pass$|_key$|_api_key|auth_token|access_key|private|test_otp/i;
function splitSignInSettings(config) {
  // Null for these means a partial answer: the live site cannot sign anyone in without them.
  if (['site_url', 'uri_allow_list', 'mailer_templates_magic_link_content', 'smtp_host'].some((k) => typeof config?.[k] !== 'string' || !config[k])) throw new Error('unexpected sign-in settings answer');
  const settings = {}; const leftOut = [];
  for (const [k, v] of Object.entries(config)) {
    if (!SETTING_SECRET.test(k)) settings[k] = v;
    // A secret may come back masked as empty, so one whose service is on is named anyway.
    else if ((v !== null && v !== '' && v !== false) || k === 'smtp_pass' || config[k.replace(/_secret$/, '_enabled')] === true) leftOut.push(k);
  }
  return { settings, leftOut };
}
async function signInSettings(ref, token) {
  const res = await fetch(`https://api.supabase.com/v1/projects/${ref}/config/auth`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error(`sign-in settings: HTTP ${res.status}`);
  // A JSON error quotes the answer, which holds secrets: never pass it on.
  const config = await res.json().catch(() => { throw new Error('sign-in settings: unreadable answer'); });
  return splitSignInSettings(config);
}

module.exports = { splitSignInSettings, signInSettings, TABLES_SQL, PAGE_SIZE, parseTableRows, keysetParams, countTolerance, compareCounts, projectRefFromUrl, listTables, catalogQuery,
  BUCKETS, unlistedBuckets, copiedBuckets, OBJECTS_SQL, COVERAGE_NOTE };
