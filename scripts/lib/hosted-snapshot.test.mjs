// The complete hosted path must work without a real key, database, storage or email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const { runSnapshot, checkProject, checkArchive } = require('./hosted-snapshot');
const core = require('./supabase-backup-core');
const { keys } = require('./supabase-restore-plan');
const { STEPS } = require('./supabase-schema-snapshot');
const now = Date.parse('2026-12-29T14:00:00Z');
const parent = 'a'.repeat(20), target = 'b'.repeat(20);
const owner = '00000000-0000-4000-8000-000000000001';
const photo = owner + '/example.jpg';
const user = { id: owner, email: 'fixture@example.invalid' };
const live = { id: parent, ref: parent, organization_id: 'org', region: 'us-west-2', name: 'live',
  created_at: '2026-01-28T00:00:00Z', status: 'ACTIVE_HEALTHY' };
const project = { ...live, id: target, ref: target, name: 'restore-drill-snapshot-12345-1',
  created_at: new Date(now - 300000).toISOString() };
const prefix = 'daily/2026-12-29/run-12345-1';
const bytes = Buffer.from([255, 216, 255, 217]);

test('only one recent, ready, separate project made for the pinned export is accepted', () => {
  const check = (list, branches = []) => checkProject(parent, list, branches, project.name, now);
  const main = { name: 'main', project_ref: parent };
  assert.equal(check([live, project]), target);
  assert.equal(check([project, live], [main]), target);
  for (const fault of [{ ref: parent, id: parent }, { ref: 'bad', id: 'bad' }, { ref: undefined, id: undefined }, { id: 'c'.repeat(20) },
    { organization_id: 'other' }, { organization_id: undefined }, { region: 'eu-west-1' },
    { name: 'restore-drill-snapshot-12345-2' }, { name: 'live' }, { name: undefined },
    { status: 'COMING_UP' }, { status: undefined }, { created_at: undefined },
    { created_at: new Date(now - 6 * 3600000).toISOString() }, { created_at: '2030-03-03' }]) {
    assert.throws(() => check([live, { ...project, ...fault }]), JSON.stringify(fault));
  }
  const other = { ...project, ref: 'c'.repeat(20), id: 'c'.repeat(20) };
  for (const bad of [null, {}, [], [live], [project], [live, live, project], [live, project, project], [live, project, other],
    [live, project, { ...other, name: 'restore-drill-snapshot-9-9' }], [live, project, { ...project, name: 'other' }]]) {
    assert.throws(() => check(bad));
  }
  // A changed answer that drops the same field from both projects must not match by absence.
  for (const field of ['organization_id', 'region']) {
    assert.throws(() => check([{ ...live, [field]: undefined }, { ...project, [field]: undefined }]));
  }
  for (const branches of [null, {}, [{ project_ref: target }], [main, { project_ref: target }]]) {
    assert.throws(() => check([live, project], branches));
  }
  for (const ref of [undefined, '', target]) assert.throws(() => checkProject(ref, [live, project], [], project.name, now));
});

function fixture(t) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'snapshot-check-')));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const base = path.join(temp, 'drill', 'supabase'), dir = path.join(base, 'data');
  function write(name, value) {
    const f = path.resolve(dir, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value));
  }
  const tables = {
    profiles: [{ id: owner }], reviews: [{ id: owner, user_id: owner }],
    user_review_photos: [{ id: owner, user_id: owner, review_id: owner, storage_path: photo }],
    critic_profiles: [], money_welcome_kick_config: [{ id: true, url: 'fake-integration' }],
  };
  const buckets = Object.keys(core.BUCKETS), settings = {
    external_email_enabled: true, external_phone_enabled: false, external_google_enabled: true,
    external_anonymous_users_enabled: false, hook_after_user_created_enabled: false,
    hook_send_email_enabled: false, hook_send_sms_enabled: false, hook_before_user_created_enabled: false,
    site_url: 'https://fixture.invalid', uri_allow_list: 'https://fixture.invalid/**',
    mailer_templates_magic_link_content: 'example', smtp_host: 'fixture.invalid',
  };
  const manifest = {
    created: new Date(now - 3600000).toISOString(), tables: {}, buckets, auth_users: 1,
    sign_in: { saved: Object.keys(settings).length, left_out: 1 },
    files: { saved: 1, bytes: bytes.length, failed: {}, deleted: 0 },
    schema: { unsupported: [], counts: { ...Object.fromEntries(STEPS.map(([k]) => [k, 0])),
      tables: Object.keys(tables).length, row_security: Object.keys(tables).length, policies: 1,
      functions: 1, triggers: 1, buckets: buckets.length } },
  };
  for (const [name, rows] of Object.entries(tables)) {
    manifest.tables[name] = { rows: rows.length, pk: keys(name) };
    write(`tables/${name}.ndjson`, rows.map(r => JSON.stringify(r) + '\n').join(''));
  }
  write('auth_users.ndjson', JSON.stringify(user) + '\n');
  write('schema/pre.sql', ['set check_function_bodies = off;', ...Object.keys(tables).map(k =>
    `create table public.${k} (id uuid);`)].join('\n') + '\n');
  write('schema/post.sql', 'CREATE TRIGGER t BEFORE INSERT ON public.profiles FOR EACH ROW EXECUTE FUNCTION f();\n');
  write('sign-in-settings.json', { settings, leftOut: ['smtp_pass'] });
  write('files/diary-photos/' + photo, bytes);
  function save() {
    write('BACKUP_MANIFEST.json', manifest);
    write('../BACKUP_MANIFEST.json', manifest);
  }
  save();
  write('../supabase-data.tar.gz.gpg', 'fixture');
  const sha = createHash('sha256').update('fixture').digest('hex');
  const selector = 'snapshot:' + prefix + ':' + sha;
  const env = {
    GITHUB_ACTIONS: 'true', GITHUB_REF: 'refs/heads/main', GITHUB_EVENT_NAME: 'workflow_dispatch',
    RUNNER_TEMP: temp, DAILY_PREFIX: prefix, SUPABASE_PROJECT_REF: parent, SUPABASE_ACCESS_TOKEN: 'fake-token',
  };
  return { env, dir, selector, write, save, manifest, settings };
}

test('only a complete matching snapshot, a parseable inventory and the original files are accepted', async t => {
  const good = fixture(t);
  const archive = await checkArchive(good);
  assert.equal(archive.plan.tables.length, 4);
  assert.equal(archive.photos[0].linked, true);
  assert.equal(archive.projectName, project.name);
  assert.equal(archive.settingsCount, Object.keys(good.settings).length);
  for (const fault of [
    f => { f.env.DAILY_PREFIX = 'daily/2026-12-29/run-12345-2'; },
    f => { f.selector += 'bad'; },
    f => { f.dir = path.dirname(f.dir); },
    f => { f.write('../supabase-data.tar.gz.gpg', 'corrupted'); },
    f => { f.manifest.schema.unsupported = ['not captured']; f.save(); },
    f => { f.manifest.schema.counts.triggers++; f.save(); },
    f => { f.manifest.buckets.push('new'); f.save(); },
    f => { f.write('../BACKUP_MANIFEST.json', {}); },
    f => { f.write('sign-in-settings.json', { settings: { ...f.settings, smtp_pass: 'fixture' }, leftOut: [] }); },
    f => { f.write('files/diary-photos/' + photo, Buffer.alloc(bytes.length)); },
    f => { fs.renameSync(path.join(f.dir, 'files/diary-photos/' + photo), path.join(f.dir, 'files/diary-photos/' + owner, 'other.jpg')); },
    f => { f.write('unlisted', 'unexpected'); },
    f => { f.write('tables/another.ndjson', ''); },
    f => { fs.unlinkSync(path.join(f.dir, 'schema/post.sql')); },
    f => { fs.symlinkSync(f.dir, path.join(f.dir, 'link')); },
    f => { fs.linkSync(path.join(f.dir, 'schema/pre.sql'), path.join(f.dir, 'copy')); },
    f => { fs.renameSync(path.join(f.dir, 'files/diary-photos/' + photo), path.join(f.dir, 'files/diary-photos/' + owner, '%2F.jpg')); },
  ]) {
    const f = fixture(t);
    fault(f);
    await assert.rejects(checkArchive(f), String(fault));
  }
});

test('historical photos with no active reference are counted separately and retained', async t => {
  const f = fixture(t);
  f.manifest.files.saved++;
  f.manifest.files.bytes += bytes.length;
  f.write('files/diary-photos/' + owner + '/prior.jpg', bytes);
  f.save();
  const result = await checkArchive(f);
  assert.deepEqual(result.photos.map(p => p.linked).sort(), [false, true]);
});

function rehearsal(t, fault = '') {
  const f = fixture(t);
  const records = {}, logs = [], trace = [];
  let config = {
    ...f.settings, smtp_host: null, disable_signup: false, external_google_enabled: true, hook_send_email_enabled: true, uri_allow_list: 'https://fixture.invalid',
    ...(fault === 'smtp' && { smtp_host: 'configured.invalid' }),
  };
  let seeded = false;
  let cache = 0;
  const ok = (body, status = 200) => new Response(Buffer.isBuffer(body) ? body : JSON.stringify(body), { status });
  const api = async (url, options) => {
    const u = new URL(url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(u.protocol, 'https:');
    const method = options.method || 'GET';
    const endpoint = u.pathname + u.search;
    if (u.hostname === 'api.supabase.com') {
      assert.equal(options.headers.Authorization, 'Bearer fake-token');
      if (endpoint === '/v1/projects/' + parent + '/branches') {
        assert.equal(method, 'GET');
        trace.push('discovery');
        return ok(fault === 'branch' ? [{ project_ref: target }] : []);
      }
      if (endpoint === '/v1/projects') {
        assert.equal(method, 'GET');
        const wrong = fault === 'wrong' || (fault === 'changed' && trace.includes('discovery'));
        return ok([live, wrong ? { ...project, organization_id: 'other' } : project]);
      }
      const prefix = '/v1/projects/' + target + '/';
      assert.ok(endpoint.startsWith(prefix));
      const name = endpoint.slice(prefix.length);
      const body = options.body && JSON.parse(options.body);
      if (name === 'database/query') {
        assert.equal(method, 'POST');
        const q = body.query;
        assert.doesNotMatch(q, /fake-integration|fixture@example|fake-token/);
        let part = 'isolation';
        if (q.includes('target occupied')) part = 'empty';
        if (q.includes('set check_function_bodies')) part = 'setup';
        if (q.includes('set local role anon')) part = seeded ? 'access' : 'synthetic';
        if (q.includes('identity behind')) part = 'triggers';
        trace.push(part);
        if (fault === part) return ok({ message: 'fake-sensitive-path' }, 400);
        return ok([{ drill_ok: fault !== 'answer' }]);
      }
      trace.push(method + ' ' + name);
      if (name === 'actions?limit=20') return ok([{ run_steps: [{ status: fault === 'seeding' ? 'RUNNING' : 'EXITED' }] }]);
      if (name === 'config/auth') {
        if (method === 'PATCH' && fault !== 'ignored') config = { ...config, ...body };
        if (fault === 'missing') delete config.external_google_enabled;
        if (fault === 'null') config.hook_after_user_created_enabled = null;
        return ok(fault === 'hook' ? { ...config, hook_send_email_enabled: true } : config);
      }
      if (name === 'config/auth/third-party-auth' || name === 'functions') return ok(fault === name ? [{}] : []);
      if (name === 'custom-hostname') return ok({ status: fault === 'alias' ? '5_services_reconfigured' : '1_not_started' });
      if (name === 'vanity-subdomain') return ok({ status: 'not-used' });
      if (name === 'api-keys?reveal=true') return ok(fault === 'no key' ? [{ name: 'anon', type: 'legacy', api_key: 'public' }]
        : fault === 'two keys' ? [{ name: 'a', type: 'secret', api_key: 'mock-key' }, { name: 'b', type: 'secret', api_key: 'x' }]
          : fault === 'new key' ? [{ name: 'default', type: 'publishable', api_key: 'public' }, { name: 'default', type: 'secret', api_key: 'mock-key' }]
            : [{ name: 'service_role', api_key: 'mock-key' }]);
      throw new Error('unexpected request');
    }
    assert.equal(u.host, target + '.supabase.co');
    assert.equal(options.headers.Authorization, 'Bearer mock-key');
    assert.equal(options.headers.apikey, 'mock-key');
    if (endpoint.startsWith('/storage/v1/object/')) {
      trace.push(method + ' photo');
      if (method === 'POST') {
        assert.equal(endpoint, '/storage/v1/object/diary-photos/' + photo);
        assert.equal(options.headers['x-upsert'], 'false');
        assert.deepEqual(options.body, bytes);
        return ok({}, fault === 'upload' ? 409 : 200);
      }
      assert.equal(endpoint, '/storage/v1/object/authenticated/diary-photos/' + photo);
      return ok(fault === 'changed photo' ? Buffer.alloc(bytes.length, 4) : bytes);
    }
    if (endpoint === '/auth/v1/settings') {
      trace.push('GET sign-in');
      return ok({ disable_signup: true, external: { email: false, phone: false, google: fault === 'runtime' } });
    }
    const auth = u.pathname === '/auth/v1/admin/users';
    const table = u.pathname.split('/').at(-1);
    assert.ok(auth || u.pathname.startsWith('/rest/v1/'));
    trace.push(method + ' ' + table);
    if (method === 'GET') {
      if (endpoint.endsWith('profiles?select=id&limit=1') && (!cache++ || fault === 'cache')) return ok({ code: 'PGRST205' }, 404);
      if (table === 'profiles' && fault === 'dirty') return ok([{ id: owner }]);
      const offset = auth ? Number(u.searchParams.get('page')) - 1 : Number(u.searchParams.get('offset'));
      const values = offset ? [] : records[table] || [];
      if (seeded && fault === 'readback' && table === 'reviews') return ok([]);
      if (seeded && fault === 'repeat timeout' && u.searchParams.get('limit') === '1') throw new Error('fake-sensitive-path');
      return ok(auth ? { users: values } : values);
    }
    assert.equal(method, 'POST');
    assert.notEqual(table, 'money_welcome_kick_config');
    assert.equal(records[table], undefined);
    const rows = JSON.parse(options.body);
    if (auth) {
      assert.deepEqual(Object.keys(rows).sort(), ['email', 'email_confirm', 'id', 'phone_confirm']);
      assert.ok(!seeded);
      seeded = true;
    }
    if (fault === 'timeout' && table === 'reviews') throw new Error('fake-sensitive-path');
    records[table] = auth ? [rows] : rows;
    return ok(rows, 201);
  };
  const run = () => runSnapshot({ ...f, send: api, now: () => now, pause: async () => {}, log: s => logs.push(s) });
  t.after(() => {
    assert.doesNotMatch(logs.filter(x => x !== '::add-mask::mock-key').join('\n'),
      /mock-key|fake-|@|\.jpg|00000000-|aaaaaaaaaa|bbbbbbbbbb/);
    assert.match(logs.at(-1), /confirm its absence/);
    assert.ok(trace.filter(s => s === 'POST users').length <= 1);
  });
  return { run, logs, trace, f };
}

test('complete rehearsal checks schema, auth, one import, readback, bytes, RLS and triggers in order', async t => {
  const { run, logs, trace } = rehearsal(t);
  await run();
  const order = ['discovery','GET api-keys?reveal=true','empty','PATCH config/auth','setup','synthetic','GET profiles',
    'discovery','GET config/auth','GET sign-in','POST users','POST reviews','GET reviews','POST photo','GET photo','access','triggers','access'];
  let i = 0;
  for (const part of trace) if (part === order[i]) i++;
  assert.equal(i, order.length);
  assert.ok(logs.some(s => s.includes('1 photos byte for byte, 0 unlinked')));
  assert.equal(logs.filter(s => s.startsWith('::add-mask::')).length, 1);
});

test('a project with only the newer secret key restores, and a missing key stops before any write', async t => {
  await rehearsal(t, 'new key').run();
  const { run, trace } = rehearsal(t, 'no key');
  await assert.rejects(run(), /stopped at target key/);
  assert.ok(!trace.some(s => /^(POST|PATCH) |^(empty|setup)$/.test(s)));
});

test('wrong or unverified destinations and config drift never receive a record', async t => {
  for (const fault of ['wrong','branch','changed','no key','two keys','empty','answer','smtp','hook','ignored','alias','functions',
    'config/auth/third-party-auth','seeding','missing','null','runtime','setup','synthetic','cache','dirty']) {
    const { run, trace } = rehearsal(t, fault);
    await assert.rejects(run(), /^Error: snapshot rehearsal stopped at [a-z -]+$/, fault);
    assert.ok(!trace.some(s => s.startsWith('POST ')), fault);
  }
  for (const [k, v] of [['GITHUB_EVENT_NAME','push'],['GITHUB_REF','refs/heads/test'],['GITHUB_ACTIONS','']]) {
    const { run, trace, f } = rehearsal(t);
    f.env[k] = v;
    await assert.rejects(run(), /stopped at archive/);
    assert.deepEqual(trace, []);
  }
});

test('a partial import, inconclusive refusal, changed byte or broken access never counts as success', async t => {
  for (const [fault, stage] of [
    ['timeout','rows and readback'], ['readback','rows and readback'], ['repeat timeout','occupied target'],
    ['upload','photo bytes'], ['changed photo','photo bytes'], ['access','restored access'], ['triggers','triggers and sequences'],
  ]) {
    const { run, logs, trace } = rehearsal(t, fault);
    await assert.rejects(run(), { message: 'snapshot rehearsal stopped at ' + stage }, fault);
    assert.equal(trace.filter(s => s === 'POST users').length, 1, fault);
    assert.ok(!logs.some(line => line.includes('triggers and checked')));
  }
});

test('only the manual hosted step receives project access and it refuses either missing value', async t => {
  const workflow = fs.readFileSync(path.join(import.meta.dirname, '../../.github/workflows/backup-restore-drill.yml'), 'utf8');
  const steps = workflow.split(/^      - /m);
  const hosted = steps.find(step => step.includes('run: node scripts/backup-restore-drill.js hosted '));
  assert.ok(hosted);
  assert.ok(hosted.includes("if: inputs.hosted_target != ''"));
  for (const name of ['SUPABASE_PROJECT_REF', 'SUPABASE_ACCESS_TOKEN']) {
    assert.deepEqual(steps.filter(step => step.includes('secrets.' + name)), [hosted]);
    assert.ok(hosted.includes(name + ': ${{ secrets.' + name + ' }}'));
    const { f, run, trace } = rehearsal(t);
    delete f.env[name];
    await assert.rejects(run(), /stopped at project/);
    assert.deepEqual(trace, []);
  }
});

test('the offline test stages IDs and application bytes without auth records, secrets or integration settings', async t => {
  const { stage } = require('./offline-snapshot');
  const f = fixture(t);
  const staged = path.join(f.env.RUNNER_TEMP, 'drill/replay');
  const env = { ...f.env, HOSTED_TARGET: f.selector.replace('snapshot:', 'offline:') };
  await assert.rejects(stage({ ...env, GITHUB_EVENT_NAME: 'schedule' }));
  await assert.rejects(stage({ ...env, GITHUB_REF: 'refs/heads/elsewhere' }));
  await assert.rejects(stage({ ...env, HOSTED_TARGET: f.selector }));
  await assert.rejects(stage({ ...env, HOSTED_TARGET: env.HOSTED_TARGET.slice(0, -1) }));
  assert.ok(!fs.existsSync(staged));
  await stage(env);
  const input = JSON.parse(fs.readFileSync(path.join(staged, 'input.json')));
  assert.deepEqual(input.ids, [owner]);
  assert.deepEqual(fs.readdirSync(staged).sort(), ['0.jpg', 'critic_profiles.ndjson', 'input.json',
    'profiles.ndjson', 'reviews.ndjson', 'user_review_photos.ndjson']);
  assert.deepEqual(fs.readFileSync(path.join(staged, '0.jpg')), bytes);
  for (const file of fs.readdirSync(staged)) {
    const data = fs.readFileSync(path.join(staged, file), 'utf8');
    for (const marker of [user.email, 'fake-token', 'fake-integration', 'smtp_host', 'fixture.invalid']) {
      assert.ok(!data.includes(marker));
    }
  }
  await assert.rejects(stage(env)); // no reuse after a failed or interrupted test
});

test('only the fixed aggregate receipt with matching values can confirm a rehearsal', async t => {
  const { stage, report } = require('./offline-snapshot');
  const f = fixture(t), root = path.join(f.env.RUNNER_TEMP, 'drill');
  await stage({ ...f.env, HOSTED_TARGET: f.selector.replace('snapshot:', 'offline:') });
  const { expected } = JSON.parse(fs.readFileSync(path.join(root, 'expected.json')));
  const logs = [], errors = [];
  t.mock.method(console, 'log', s => logs.push(s));
  t.mock.method(console, 'error', s => errors.push(s));
  for (const bad of [null, {}, { failed: 'unsanitized' }, { failed: 'roles' },
    ['unsanitized', ...expected.slice(1)], expected.slice(1), [...expected, 1], [8, ...expected.slice(1)]]) {
    fs.writeFileSync(path.join(root, 'result'), JSON.stringify(bad));
    assert.throws(() => report(root, '0'));
  }
  assert.equal(logs.length, 0);
  assert.deepEqual(errors, ['Offline database check stopped at roles']);
  fs.writeFileSync(path.join(root, 'result'), JSON.stringify(expected));
  // The database may have finished writing just before a timeout or cleanup error.
  for (const status of ['1', '124', '137', '', undefined]) {
    assert.throws(() => report(root, status));
  }
  assert.equal(logs.length, 0);
  report(root, '0');
  assert.match(logs.join(' '), /No hosted sign-in/);
});

test('actual network extension statement alone can be omitted and table names must be reviewed', async () => {
  const { compatible, loadTable } = require('./offline-restore-db');
  const network = 'create extension if not exists pg_net with schema extensions;';
  assert.equal(compatible(network + '\nnext;'), '\nnext;');
  assert.throws(() => compatible(network.replace('pg_net', 'another')));
  assert.throws(() => compatible(network + '\n' + network));
  for (const name of ['money_welcome_kick_config', '../auth', 'arbitrary";', 'bad-name']) {
    await assert.rejects(loadTable({}, '', { name }), /rehearsal mismatch/);
  }
});

test('manual offline mode pins the input and engine and cannot reach hosted credentials or notifications', () => {
  const workflow = fs.readFileSync(path.join(import.meta.dirname, '../../.github/workflows/backup-restore-drill.yml'), 'utf8');
  const parts = workflow.split(/^      - /m);
  const hosted = parts.find(s => s.startsWith('name: Import into the temporary branch'));
  const local = parts.find(s => s.startsWith('name: Restore application rows'));
  const prepare = parts.find(s => s.startsWith('name: Prepare isolated database'));
  const archive = parts.find(s => s.startsWith('name: Restore daily Supabase'));
  const cleanup = parts.find(s => s.startsWith('name: Remove decrypted data'));
  const alert = parts.find(s => s.startsWith('name: Notify on failure'));
  assert.ok(parts.indexOf(prepare) < parts.indexOf(archive) && parts.indexOf(archive) < parts.indexOf(local));
  assert.ok(archive.indexOf('HOSTED_TARGET="snapshot:') > 0 &&
    archive.indexOf('HOSTED_TARGET="snapshot:') < archive.indexOf('digest=$(sha256sum') &&
    archive.indexOf('Snapshot differs') < archive.indexOf('--decrypt'));
  for (const step of [hosted, alert]) assert.ok(step.includes("!startsWith(inputs.hosted_target, 'offline:')"));
  for (const step of [local, prepare]) {
    assert.ok(step.includes("if: startsWith(inputs.hosted_target, 'offline:')"));
    assert.doesNotMatch(step, /secrets\.|continue-on-error|upload-artifact/);
  }
  assert.ok(prepare.indexOf('sha256sum -c') > 0 && prepare.indexOf('sha256sum -c') < prepare.indexOf('tar -xzf'));
  assert.match(archive, /set -euo pipefail/);
  assert.match(local, /offline-snapshot\.js report "\$status"/);
  assert.match(cleanup, /if: always\(\)/);
  const erase = cleanup.indexOf('rm -rf "$RUNNER_TEMP/drill"');
  assert.ok(erase > 0 && cleanup.indexOf('offline-replay.sh clean') < erase);
  assert.ok(cleanup.lastIndexOf('offline-replay.sh clean') > erase);
  const shell = fs.readFileSync(path.join(import.meta.dirname, 'offline-replay.sh'), 'utf8');
  for (const flag of ['--network=none', '--cap-drop=ALL', 'no-new-privileges', '--read-only',
    '--log-driver=none', '--memory-swap=3g', '--pull=never', '--pids-limit=64', '/input:ro', "trap 'clean || exit 1' EXIT"]) {
    assert.ok(shell.includes(flag), flag);
  }
  assert.match(shell, /debian@sha256:[0-9a-f]{64}/);
  const { replay, originalDiary } = require('./offline-restore-db');
  const sequence = replay.toString();
  assert.ok(sequence.indexOf('checkDiaryPaths(db, images)') > sequence.indexOf('verifyCatalog(db, counts)') &&
    sequence.indexOf('checkDiaryPaths(db, images)') < sequence.indexOf('db.exec(sql.lock)'));
  assert.match(originalDiary, /bucket_id='diary-photos'/);
  assert.match(originalDiary, /set local role anon;/);
  // A rule using auth.role() needs the same claim as an anonymous API read.
  assert.match(originalDiary, /request\.jwt\.claims.*"role":"anon"/);
  assert.match(originalDiary, /auth\.role\(\) is distinct from 'anon' or auth\.uid\(\) is not null/);
  assert.match(originalDiary, /'[a-f0-9-]{36}\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.jpg'/);
  assert.match(originalDiary, /rollback;$/);
  assert.doesNotMatch(originalDiary, /snapshot_no_anon|set public=false/);
  assert.doesNotMatch(shell, /--privileged|--env-file|docker\.sock|--volume "\$dir:/);
});

test('anonymous check includes each exported diary path before the extra lock, even unlinked photos', async () => {
  const { originalDiary, checkDiaryPaths } = require('./offline-restore-db');
  const photos = [
    { bucket: 'diary-photos', name: "first/one's.jpg", linked: false },
    { bucket: 'critic-photos', name: 'critic/portrait.jpg' },
    { bucket: 'diary-photos', name: 'second/other.jpg', linked: true },
  ];
  const calls = [];
  let inserted = 2;
  const db = {
    async exec(statement) { calls.push(statement); },
    async query(statement, values) {
      calls.push('insert');
      assert.match(statement, /insert into storage\.objects/);
      assert.match(statement, /unnest\(\$1::text\[\]\)/);
      assert.ok(!statement.includes(photos[0].name));
      assert.deepEqual(values, [[photos[0].name, photos[2].name]]);
      return { rows: [{ v: inserted }] };
    },
  };
  assert.equal(await checkDiaryPaths(db, photos), 2);
  assert.deepEqual(calls, ['begin;', 'insert', originalDiary]);
  await assert.rejects(checkDiaryPaths(db, [photos[1]]), /rehearsal mismatch/);
  inserted = 1;
  await assert.rejects(checkDiaryPaths(db, photos), /rehearsal mismatch/);
  assert.equal(calls.at(-1), 'insert');
});

test('cleanup can find its labelled database after cancellation and refuses an unconfirmed cleanup', t => {
  const temp = fs.mkdtempSync(path.join(tmpdir(), 'offline-clean-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'drill'), script = path.join(import.meta.dirname, 'offline-replay.sh');
  const tag = '00000000-0000-4000-8000-000000000011', id = 'a'.repeat(64);
  fs.mkdirSync(dir);
  const tagfile = path.join(temp, 'offline-replay.label');
  fs.writeFileSync(tagfile, tag);
  const stub = path.join(temp, 'docker');
  fs.writeFileSync(stub, `#!/bin/bash
set -eu
if [[ "$1" == ps ]]; then
  [[ "$*" == *"label=scorecard.compatibility.rehearsal=${tag}"* ]] || exit 6
  if [[ ! -f "$RUNNER_TEMP/removed" || "$STUCK" == yes ]]; then echo ${id}; fi
elif [[ "$*" == "rm -f ${id}" ]]; then
  touch "$RUNNER_TEMP/removed"
else exit 7; fi
`, { mode: 0o700 });
  const run = stuck => spawnSync('bash', [script, 'clean'], {
    env: { PATH: temp + ':/usr/bin:/bin', RUNNER_TEMP: temp, STUCK: stuck }, timeout: 5000,
  }).status;
  assert.notEqual(run('yes'), 0);
  fs.rmdirSync(dir); // The workflow always erases the decrypted data before retrying.
  assert.ok(fs.existsSync(tagfile));
  assert.ok(fs.existsSync(path.join(temp, 'removed')));
  fs.unlinkSync(path.join(temp, 'removed'));
  assert.equal(run('no'), 0);
  assert.ok(fs.existsSync(path.join(temp, 'removed')));
  assert.ok(!fs.existsSync(tagfile));
  assert.equal(run('no'), 0);
});
