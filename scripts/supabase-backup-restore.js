#!/usr/bin/env node
// BRO-5884. Manual import of a decrypted, trusted backup. This is not a
// database snapshot, a Storage restore, or a way to preserve auth credentials.
// Use only a freshly provisioned, offline staging project. Disable outbound
// integrations and user triggers BEFORE loading historical data. In particular,
// a live signup kick can send mail, and insert triggers can remint share tokens
// or replace timestamps. Reapply the protections before allowing connections.
//
// Rebuild order on a blank project (rehearsed Dec 29 2026, BRO-9944): run schema/pre.sql from
// the archive, run this import, run schema/post.sql (triggers), then upload files/<bucket>/<path>
// to the same storage paths (each path part is percent-encoded on disk; decode it). pre.sql also creates the buckets and their access rules.
// Last, put back the settings in sign-in-settings.json (dashboard, Authentication) and re-enter the secrets it names under leftOut.
//
// Default is a network-free dry run. A table subset never pulls in more tables.
// Existing parents must already be present on the target. PostgREST commits
// each request separately. After any partial failure start from a fresh target.
'use strict';

const { isDeepStrictEqual } = require('node:util');
const { hasHelpFlag } = require('./lib/cli-help');
const { projectRefFromUrl } = require('./lib/supabase-backup-core');
const { AUTH, CONFIG, authPayload, authMatches, RestoreError, ensure, prepareRestore, keys, rowKey,
  indexRows, checkParents, mayRegenerate } = require('./lib/supabase-restore-plan');

const usage = [
  'Usage: node scripts/supabase-backup-restore.js <dir> --target-url https://<ref>.supabase.co',
  '  [--tables a,b] [--include-auth] [--skip-kick-config] [--apply] [--allow-prod]',
  'Dry run by default. --apply needs SUPABASE_PROJECT_REF (source) and RESTORE_SERVICE_ROLE_KEY (target).',
  'Only use an empty, isolated target with triggers, outbound calls and sign-in disabled.',
  'Keep the target offline throughout verification. --allow-prod is only for rebuilding the named, empty source.',
  'Keep production integration secrets out of a scratch project with --skip-kick-config.',
  'Auth restores IDs and custom metadata. Relink providers separately. Passwords, MFA and sessions are not restored.',
  'The target service role must see and insert the selected tables and see each required parent.',
  'REST writes are not atomic. Discard a partial target before trying again.',
].join('\n');

// secret-optional: SUPABASE_PROJECT_REF importing the readback helpers and dry runs need no source reference. Only CLI --apply reads it and fails closed below.
function options(argv) {
  const flags = new Map();
  let dir;
  const bool = ['--include-auth', '--apply', '--allow-prod', '--skip-kick-config'];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    ensure(!flags.has(arg), 'repeated option');
    if (bool.includes(arg)) flags.set(arg, true);
    else if (['--target-url', '--tables'].includes(arg)) {
      const value = argv[++i];
      ensure(value && !value.startsWith('-'), 'missing option value');
      flags.set(arg, value);
    } else {
      ensure(arg && !arg.startsWith('-') && !dir, 'unknown option or extra argument');
      dir = arg;
    }
  }
  const raw = flags.get('--target-url');
  ensure(dir && raw, usage);
  const ref = projectRefFromUrl(raw);
  const url = 'https://' + ref + '.supabase.co';
  ensure(ref && [url, url + '/'].includes(raw.toLowerCase()), 'use only the HTTPS project origin');
  const apply = flags.has('--apply');
  const only = flags.get('--tables')?.split(',');
  ensure(!only || only.every(name => name && name.trim() === name), 'use comma-separated table names without spaces');
  if (apply) {
    const prod = process.env.SUPABASE_PROJECT_REF?.trim().toLowerCase();
    ensure(prod && /^[a-z0-9]+$/.test(prod), 'a valid SUPABASE_PROJECT_REF is required');
    ensure(ref !== prod || flags.has('--allow-prod'), 'refusing --apply to the production project');
    ensure(ref === prod || !flags.has('--allow-prod'), 'production override does not match the named project');
    ensure(process.env.RESTORE_SERVICE_ROLE_KEY?.trim(), '--apply needs RESTORE_SERVICE_ROLE_KEY');
  }
  return {
    dir, url, apply, includeAuth: flags.has('--include-auth'),
    only, skipConfig: flags.has('--skip-kick-config'),
  };
}

function client(origin, key, send = fetch) {
  return async (path, body, prefer) => {
    const headers = { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    if (prefer) headers.Prefer = prefer;
    const res = await send(origin + path, {
      method: body ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(60000),
      body: body && JSON.stringify(body),
    });
    const result = await res.json().catch(() => null);
    return { status: res.status, ok: res.ok, result };
  };
}

async function getPage(request, name, offset, limit, select) {
  const auth = name === AUTH;
  const columns = keys(name).concat(name === 'reviews' ? ['user_id'] : []);
  const path = auth
    ? '/auth/v1/admin/users?page=' + (offset + 1) + '&per_page=' + limit
    : '/rest/v1/' + name + '?select=' + (select || columns.join(',')) + '&order=' +
      keys(name).map(k => k + '.asc').join(',') + '&offset=' + offset + '&limit=' + limit;
  const { ok, status, result } = await request(path);
  const rows = auth ? result?.users : result;
  ensure(ok && Array.isArray(rows) && rows.length <= limit, name + ' cannot verify target (HTTP ' + status + ')');
  return rows;
}

class OccupiedTarget extends RestoreError {}

async function preflightTarget(request, plan) {
  // Selected destinations must be empty, including ALWAYS identity tables.
  // A second import into a populated target would duplicate the generated rows.
  const empty = new Set(plan.tables.map(t => t.name));
  if (plan.users) empty.add(AUTH);
  if (plan.indexes.get('money_scorecard_signups')?.size) empty.add(CONFIG);
  for (const name of empty) {
    // Ask for the exported columns even on an empty destination. A missing
    // column or grant then fails here, before the first account is created.
    const first = plan.tables.find(t => t.name === name)?.rows[0];
    const page = await getPage(request, name, 0, 1, first && Object.keys(first).join(','));
    if (page.length) throw new OccupiedTarget(name === CONFIG ? 'remove the signup integration from the isolated target first'
      : name + ' must be empty on a fresh target');
  }
  for (const name of plan.external) {
    const entries = new Map();
    for (let offset = 0; ;) {
      const page = await getPage(request, name, offset, 500);
      if (!page.length) break;
      for (const row of page) {
        const key = rowKey(name, row);
        ensure(!entries.has(key), name + ' ambiguous target parent');
        entries.set(key, name === 'reviews' ? { user_id: row.user_id } : true);
      }
      offset += name === AUTH ? 1 : page.length;
    }
    plan.indexes.set(name, entries);
  }
  checkParents(plan);
}

async function restoreAuth(request, users) {
  for (const [i, u] of users.entries()) {
    const { ok, status, result } = await request('/auth/v1/admin/users', authPayload(u));
    // An "already registered" response cannot establish who owns the record.
    ensure(ok && authMatches(u, result), 'auth row ' + (i + 1) + ' identity or account state not confirmed (HTTP ' + status + ')');
  }
}

function withoutId({ id, ...rest }) { return rest; }

function verifyBatch(name, sent, received, regenerated, at) {
  ensure(Array.isArray(received) && received.length === sent.length, at + ' unexpected response count');
  let returned;
  try {
    returned = indexRows(name, received, sent.length);
  } catch (err) {
    if (err instanceof RestoreError) throw new RestoreError(at + ': ' + err.message);
    throw err;
  }
  if (regenerated) {
    // PostgREST does not promise response order. Compare full row multisets
    // ignoring ONLY the explicitly regenerated, unreferenced identity.
    const sorted = rows => rows.map(row =>
      JSON.stringify(Object.entries(withoutId(row)).sort(([a], [b]) => a.localeCompare(b)))).sort();
    ensure(isDeepStrictEqual(sorted(received), sorted(sent)), at + ' log contents changed');
  } else {
    for (const row of sent) {
      ensure(isDeepStrictEqual(returned.get(rowKey(name, row)), row), at + ' key or value changed, check triggers');
    }
  }
  return returned;
}

async function restoreTable(request, { name, rows }, report = console.log) {
  const endpoint = '/rest/v1/' + name;
  let regenerated = false;
  const generatedRows = new Map();
  for (let i = 0; i < rows.length; i += 500) {
    const batch = rows.slice(i, i + 500);
    const at = name + ' batch at row ' + (i + 1);
    // A normal insert into a checked empty table must never overwrite a row
    // inserted since preflight. Return the stored data to check for rewrites.
    let res;
    if (!regenerated) {
      res = await request(endpoint, batch, 'return=representation');
      if (i === 0 && !res.ok && res.status === 400 && res.result?.code === '428C9' && mayRegenerate(name)) {
        regenerated = true;
        report('table ' + name + ' regenerating unreferenced log IDs');
      }
    }
    if (regenerated) res = await request(endpoint, batch.map(withoutId), 'return=representation');
    ensure(res.ok, at + ' rejected (HTTP ' + res.status + ')');
    const stored = verifyBatch(name, batch, res.result, regenerated, at);
    if (regenerated) {
      for (const [key, value] of stored) {
        ensure(!generatedRows.has(key), at + ' duplicate generated identity');
        generatedRows.set(key, value);
      }
    }
  }
  return regenerated ? generatedRows : null;
}

// Verify after all writes. A later trigger can change an earlier row even
// when the INSERT representation was exact. Do not count an omitted row or
// accept a duplicate, unknown key or regenerated log ID that has changed.
async function verifyRestored(request, name, expected) {
  const remaining = new Map(expected);
  for (let offset = 0; ; ) {
    const rows = await getPage(request, name, offset, 500, '*');
    if (!rows.length) break;
    for (const row of rows) {
      const key = row && rowKey(name, row);
      const wanted = remaining.get(key);
      ensure(wanted && (name === AUTH ? authMatches(wanted, row) : isDeepStrictEqual(wanted, row)),
        name + ' read-back has an unexpected, duplicate or changed row');
      remaining.delete(key);
    }
    offset += name === AUTH ? 1 : rows.length;
  }
  ensure(!remaining.size, name + ' read-back missing rows');
}

// Shared with the manual hosted snapshot check after target isolation and preflight.
// The caller must discard this target if any step fails.
async function importAndReadBack(request, plan, report = console.log) {
  if (plan.users) await restoreAuth(request, plan.users);
  for (const table of plan.tables) {
    const generated = await restoreTable(request, table, report);
    if (generated) plan.indexes.set(table.name, generated);
  }
  if (plan.users) await verifyRestored(request, AUTH, plan.indexes.get(AUTH));
  for (const { name } of plan.tables) await verifyRestored(request, name, plan.indexes.get(name));
}

async function main() {
  const argv = process.argv.slice(2);
  if (hasHelpFlag(argv)) return console.log(usage);
  let opt;
  try { opt = options(argv); }
  catch (e) {
    console.error(e instanceof RestoreError ? e.message : usage);
    process.exitCode = 2;
    return;
  }
  let writing = false;
  try {
    const plan = prepareRestore(opt);
    console.log(opt.apply ? 'APPLY preflight' : 'DRY RUN');
    if (plan.users) console.log('auth users: ' + plan.users.length);
    for (const table of plan.tables) console.log('table ' + table.name + ': ' + table.rows.length + ' rows');
    if (plan.external.size) console.log('Required on target first: ' + [...plan.external].join(', '));
    if (plan.skipped) console.log('Integration configuration excluded. Recreate separately with staging settings.');
    const config = plan.indexes.get(CONFIG)?.size;
    if (config) console.log('Private integration configuration present. Exclude it with --skip-kick-config.');
    if (!opt.apply) return console.log('Dry run only. No target access or writes.');
    ensure(!config, 'exclude the integration configuration before loading historical rows');
    const request = client(opt.url, process.env.RESTORE_SERVICE_ROLE_KEY);
    await preflightTarget(request, plan);
    writing = true;
    await importAndReadBack(request, plan);
    console.log('Selected rows verified by read-back. Verify access, storage and sequence state separately.');
  } catch (err) {
    console.error('Restore failed:', err instanceof RestoreError ? err.message : 'request or archive error');
    if (writing) console.error('Partial writes possible. Discard this target and retry on a fresh empty one.');
    process.exitCode = 1;
  }
}

if (require.main === module) main();
module.exports = { client, preflightTarget, importAndReadBack, OccupiedTarget };
