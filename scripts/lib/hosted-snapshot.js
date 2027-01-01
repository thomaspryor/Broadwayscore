'use strict';

// One manual, pinned rehearsal. Do not use this to restore a production database.
// All logs use fixed stages and counts. Never log raw errors, paths, SQL, keys or records.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const drill = require('./backup-drill');
const core = require('./supabase-backup-core');
const { encodedPath } = require('./supabase-backup-files');
const { STEPS } = require('./supabase-schema-snapshot');
const { prepareRestore, unplannedTables, CONFIG, AUTH, rowKey } = require('./supabase-restore-plan');

function requireCheck(ok) {
  if (!ok) throw new Error('snapshot check failed');
}

const PROJECT_REF = /^[a-z0-9]{20}$/;
const DRILL_PREFIX = 'restore-drill-snapshot-';
const MAX_AGE_MS = 6 * 3600000;

// A preview branch inherits the live site's functions and replays its migrations, so it can
// never pass the blank and isolation checks below. Only one separate project, made for this
// exact backup, is accepted. Every field is required: a changed API answer must refuse.
function checkProject(live, projects, branches, expected, now) {
  requireCheck(PROJECT_REF.test(live || '') && Array.isArray(projects) && Array.isArray(branches));
  const source = projects.filter(p => p?.ref === live);
  const drills = projects.filter(p => typeof p?.name === 'string' && p.name.startsWith(DRILL_PREFIX));
  requireCheck(source.length === 1 && drills.length === 1);
  const [home] = source, [p] = drills;
  requireCheck(p.name === expected && PROJECT_REF.test(p.ref || '') && p.id === p.ref && p.ref !== live &&
    projects.filter(x => x?.ref === p.ref).length === 1);
  requireCheck(!branches.some(b => b?.project_ref === p.ref));
  for (const field of ['organization_id', 'region']) {
    requireCheck(typeof home[field] === 'string' && home[field] && p[field] === home[field]);
  }
  const age = now - Date.parse(p.created_at);
  requireCheck(p.status === 'ACTIVE_HEALTHY' && age >= 0 && age < MAX_AGE_MS);
  return p.ref;
}

function regular(file) {
  const stat = fs.lstatSync(file);
  requireCheck(stat.isFile() && stat.nlink === 1 && fs.realpathSync(file) === file);
}

function walk(dir, visit, relative = '') {
  for (const name of fs.readdirSync(path.join(dir, relative))) {
    const rel = path.join(relative, name);
    const file = path.join(dir, rel);
    if (fs.lstatSync(file).isDirectory()) walk(dir, visit, rel);
    else { regular(file); visit(rel); }
  }
}

function photoList(dir, plan) {
  const files = new Map();
  walk(dir, rel => {
    const [bucket, ...parts] = rel.split('/');
    const name = parts.map(decodeURIComponent).join('/');
    requireCheck(core.copiedBuckets([bucket]).length === 1 && !/[\\\0-\x1f]/.test(name) &&
      encodedPath(name) === parts.join('/') && name.toLowerCase().match(/\.jpe?g$/));
    const file = path.join(dir, rel);
    const data = fs.readFileSync(file);
    requireCheck(data.length >= 4 && data[0] === 255 && data[1] === 216 && data[2] === 255);
    if (bucket === 'diary-photos') requireCheck(plan.indexes.get(AUTH).has(rowKey(AUTH, { id: name.split('/')[0] })));
    files.set(bucket + '/' + name, { file, rel, linked: false });
  });
  function linked(bucket, name) {
    const obj = files.get(bucket + '/' + name);
    requireCheck(obj);
    obj.linked = true;
  }
  for (const row of plan.indexes.get('user_review_photos').values()) {
    requireCheck(row.storage_path.split('/')[0] === row.user_id);
    linked('diary-photos', row.storage_path);
  }
  for (const row of plan.indexes.get('critic_profiles').values()) {
    if (row.photo_path != null) linked('critic-photos', row.photo_path);
  }
  return [...files.values()];
}

async function checkArchive({ dir, selector, env }) {
  const pin = /^snapshot:(daily\/(\d{4}-\d\d-\d\d)\/run-(\d+-\d+)):([0-9a-f]{64})$/.exec(selector);
  requireCheck(pin && env.DAILY_PREFIX === pin[1] && path.isAbsolute(env.RUNNER_TEMP));
  const root = path.join(fs.realpathSync(env.RUNNER_TEMP), 'drill', 'supabase');
  requireCheck(dir === path.join(root, 'data') && fs.realpathSync(dir) === dir);
  const encrypted = path.join(root, 'supabase-data.tar.gz.gpg');
  regular(encrypted);
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(encrypted)) hash.update(chunk);
  requireCheck(hash.digest('hex') === pin[4]);
  const outer = path.join(root, 'BACKUP_MANIFEST.json');
  regular(outer);
  const contents = new Set();
  walk(dir, rel => contents.add(rel));
  const read = file => fs.readFileSync(path.join(dir, file), 'utf8');
  const manifest = JSON.parse(read('BACKUP_MANIFEST.json'));
  const { schema, buckets, sign_in, files } = manifest;
  const counts = schema.counts;
  requireCheck(manifest.created.slice(0, 10) === pin[2] && !schema.error && !sign_in.error &&
    Array.isArray(schema.unsupported) && !schema.unsupported.length && !unplannedTables(manifest.tables).length);
  requireCheck(STEPS.every(([k]) => Number.isSafeInteger(counts[k]) && counts[k] >= 0) &&
    counts.tables === Object.keys(manifest.tables).length && counts.tables === counts.row_security &&
    counts.triggers > 0 && counts.policies > 0 && counts.functions > 0 &&
    counts.buckets === buckets.length && isDeepStrictEqual([...buckets].sort(), Object.keys(core.BUCKETS).sort()));
  requireCheck(!drill.recountExport(dir, outer).problems.length);
  const settings = JSON.parse(read('sign-in-settings.json'));
  requireCheck(Array.isArray(settings.leftOut) && settings.leftOut.length === sign_in.left_out &&
    isDeepStrictEqual(core.splitSignInSettings(settings.settings).settings, settings.settings));
  // Check the full plan, including the archive we deliberately exclude, before touching the project.
  const full = prepareRestore({ dir, includeAuth: true });
  requireCheck(!full.external.size);
  const plan = prepareRestore({ dir, includeAuth: true, skipConfig: true });
  requireCheck(plan.skipped && !plan.external.size && !plan.indexes.has(CONFIG));
  const photos = photoList(path.join(dir, 'files'), plan);
  requireCheck(photos.length === files.saved && photos.length > 0);
  // tar --compare checks each archived file, including permissions, but does
  // not detect extra files. Only the files declared by this export may exist.
  const expected = ['auth_users.ndjson', 'BACKUP_MANIFEST.json', 'sign-in-settings.json', 'schema/pre.sql', 'schema/post.sql',
    ...Object.keys(manifest.tables).map(name => 'tables/' + name + '.ndjson'),
    ...photos.map(photo => 'files/' + photo.rel)];
  requireCheck(contents.size === expected.length && expected.every(rel => contents.has(rel)));
  const pre = read('schema/pre.sql'), post = read('schema/post.sql');
  requireCheck(pre.startsWith('set check_function_bodies = off;\n') && post.trim().length > 0);
  const expectedFlags = Object.keys(settings.settings).filter(k => switches.test(k));
  requireCheck(['external_email_enabled', 'external_phone_enabled', 'external_google_enabled',
    'external_anonymous_users_enabled', 'hook_after_user_created_enabled', 'hook_send_email_enabled',
    'hook_send_sms_enabled', 'hook_before_user_created_enabled'].every(k => expectedFlags.includes(k)));
  return { plan, pre, post, counts, photos, expectedFlags, settingsCount: sign_in.saved, projectName: DRILL_PREFIX + pin[3] };
}


const restore = require('../supabase-backup-restore');
const sql = require('./hosted-snapshot-sql');

// Credentials stay attached to one transport. Only target discovery reads the account or the parent.
async function call(url, token, send, method = 'GET', body) {
  const response = await send('https://api.supabase.com/v1/projects' + url, {
    method, body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(60000), redirect: 'error',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  });
  requireCheck(response.ok);
  return response.json();
}

function management(ref, token, send) {
  requireCheck(PROJECT_REF.test(ref) && token);
  return (endpoint, method, body) => call('/' + ref + '/' + endpoint, token, send, method, body);
}

// Newer projects have one secret key in place of the legacy service_role key.
function serviceKey(keys) {
  requireCheck(Array.isArray(keys));
  const legacy = keys.filter(k => k?.name === 'service_role');
  const found = legacy.length ? legacy : keys.filter(k => k?.type === 'secret');
  requireCheck(found.length === 1 && typeof found[0].api_key === 'string' && /^[a-zA-Z0-9._-]+$/.test(found[0].api_key));
  return found[0].api_key;
}

const authOff = {
  disable_signup: true, external_email_enabled: false, external_phone_enabled: false,
  external_anonymous_users_enabled: false, hook_send_email_enabled: false, hook_send_sms_enabled: false,
  hook_before_user_created_enabled: false, saml_enabled: false, site_url: 'https://restore.invalid',
};
const switches = /^(external_|hook_|mailer_notifications_|mfa_phone_|security_manual_linking_|passkey_|oauth_server_|custom_oauth_).*enabled$/;

async function idle(api) {
  // A ready project may still have migrations or seed work in flight.
  const runs = await api('actions?limit=20');
  requireCheck(Array.isArray(runs) && runs.length < 20 &&
    runs.every(run => Array.isArray(run.run_steps) && run.run_steps.length &&
      run.run_steps.every(step => step.status === 'EXITED')));
}

async function isolated(api, flags) {
  await idle(api);
  const config = await api('config/auth');
  requireCheck(Object.entries(authOff).every(([key, v]) => config[key] === v) && !config.uri_allow_list);
  requireCheck(flags.every(k => config[k] === false));
  for (const [key, v] of Object.entries(config)) {
    if (switches.test(key)) requireCheck(v === false);
  }
  requireCheck(!config.smtp_host && !config.sms_provider);
  for (const endpoint of ['config/auth/third-party-auth', 'functions']) {
    const list = await api(endpoint);
    requireCheck(Array.isArray(list) && !list.length);
  }
  const custom = await api('custom-hostname');
  const vanity = await api('vanity-subdomain');
  requireCheck(custom.status === '1_not_started' && !custom.custom_hostname && !custom.data?.result?.hostname &&
    vanity.status === 'not-used' && !vanity.custom_domain);
}

async function lockSignIn(api, flags) {
  const current = await api('config/auth');
  // A disposable project must not have inherited mail or messaging credentials.
  requireCheck(!current.smtp_host && !current.sms_provider && !current.smtp_user);
  requireCheck(flags.every(k => Object.hasOwn(current, k)));
  const patch = { ...authOff, uri_allow_list: '' };
  for (const [k, v] of Object.entries(current)) {
    if (switches.test(k) && v !== false) patch[k] = false;
  }
  await api('config/auth', 'PATCH', patch);
  await isolated(api, flags);
}

// GoTrue can lag behind the Management API. Never import on the strength of the PATCH alone.
async function signInOff(request, pause) {
  for (let attempt = 0; ; attempt++) {
    const { ok, result } = await request('/auth/v1/settings');
    const ext = result?.external;
    if (ok && result.disable_signup === true && ext?.email === false && ext.phone === false &&
        Object.values(ext).every(v => v === false)) return;
    requireCheck(attempt < 10);
    await pause(3000);
  }
}

async function copyPhotos(photos, origin, key, send) {
  const headers = { apikey: key, Authorization: 'Bearer ' + key };
  for (const { file, rel } of photos) {
    const data = fs.readFileSync(file);
    const base = origin + '/storage/v1/object/';
    const response = await send(base + rel, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'image/jpeg', 'x-upsert': 'false' },
      body: data, signal: AbortSignal.timeout(60000), redirect: 'error',
    });
    requireCheck(response.ok);
    await response.arrayBuffer();
    const download = await send(base + 'authenticated/' + rel, {
      headers, signal: AbortSignal.timeout(60000), redirect: 'error',
    });
    requireCheck(download.ok && data.equals(Buffer.from(await download.arrayBuffer())));
  }
}

async function runSnapshot({ dir, selector, env = process.env, send = fetch, now = Date.now,
  log = console.log, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let stage = 'archive';
  try {
    requireCheck(env.GITHUB_ACTIONS === 'true' && env.GITHUB_REF === 'refs/heads/main' &&
      env.GITHUB_EVENT_NAME === 'workflow_dispatch');
    const archive = await checkArchive({ dir, selector, env });
    const { plan, photos, counts, settingsCount, projectName } = archive;
    log(`Snapshot verified: ${counts.tables} tables, ${settingsCount} sign-in settings (inventory only)`);
    stage = 'project';
    const prod = env.SUPABASE_PROJECT_REF?.trim(), token = env.SUPABASE_ACCESS_TOKEN;
    const parent = management(prod, token, send);
    const discover = async () => checkProject(prod, await call('', token, send), await parent('branches'), projectName, now());
    const target = await discover();
    const api = management(target, token, send);
    const origin = 'https://' + target + '.supabase.co';
    const execute = async statement => {
      const rows = await api('database/query', 'POST', { query: statement + '\nselect true as drill_ok;' });
      requireCheck(Array.isArray(rows) && rows.length === 1 && rows[0].drill_ok === true);
    };
    // Read the key first: failing after the schema is written would use up the blank project.
    stage = 'target key';
    const key = serviceKey(await api('api-keys?reveal=true'));
    log('::add-mask::' + key);
    stage = 'empty database';
    await idle(api);
    await execute(sql.EMPTY);
    stage = 'disable sign-in and confirm isolation';
    await lockSignIn(api, archive.expectedFlags);
    stage = 'private schema';
    await execute(sql.setup(archive));
    stage = 'synthetic access';
    await execute(sql.privacy({ synthetic: true }));
    await execute(sql.structure(counts, false));
    const request = restore.client(origin, key, send);
    stage = 'schema ready';
    // A newly created relation can take several seconds to appear in PostgREST.
    // Retry only a cache miss on this read, never any write.
    for (let attempt = 0; ; attempt++) {
      const check = await request('/rest/v1/profiles?select=id&limit=1');
      if (check.ok && Array.isArray(check.result) && check.result.length === 0) break;
      requireCheck(attempt < 12 && check.result?.code === 'PGRST205');
      await pause(2500);
    }
    stage = 'preflight';
    await restore.preflightTarget(request, plan);
    requireCheck(await discover() === target);
    await isolated(api, archive.expectedFlags);
    await signInOff(request, pause);
    await execute(sql.structure(counts, false));
    log('Project, private schema and synthetic access verified. Importing once.');
    stage = 'rows and readback';
    await restore.importAndReadBack(request, plan, () => {});
    stage = 'occupied target';
    let refused = false;
    try { await restore.preflightTarget(request, plan); } catch (err) { refused = err instanceof restore.OccupiedTarget; }
    requireCheck(refused);
    log(`Verified ${plan.users.length} accounts and ${plan.tables.length} tables by readback. Integration settings excluded. Occupied target refused without writes.`);
    stage = 'pre-upload isolation';
    requireCheck(await discover() === target);
    await isolated(api, archive.expectedFlags);
    await signInOff(request, pause);
    await execute(sql.structure(counts, false));
    stage = 'photo bytes';
    await copyPhotos(photos, origin, key, send);
    stage = 'restored access';
    const expected = photos.filter(f => f.rel.startsWith('diary-photos/')).length;
    await execute(sql.privacy({ expected }));
    log(`Verified ${photos.length} photos byte for byte, ${photos.filter(f => !f.linked).length} unlinked. Owner, unrelated and anonymous checks passed.`);
    stage = 'triggers and sequences';
    await execute(sql.finish(archive));
    stage = 'final isolation';
    await execute(sql.structure(counts, true));
    await isolated(api, archive.expectedFlags);
    await signInOff(request, pause);
    await execute(sql.privacy({ expected }));
    log(`Verified ${counts.triggers} triggers and checked identity sequences. External sign-in was not tested.`);
  } catch {
    throw new Error('snapshot rehearsal stopped at ' + stage);
  } finally {
    log('Delete the temporary project and independently confirm its absence, including on failure.');
  }
}

module.exports = { runSnapshot, checkArchive, checkProject };
